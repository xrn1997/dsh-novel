import type { TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type {
  FragmentPlayback,
  FragmentPlaybackHandlers,
  FragmentPlaybackOptions,
  FragmentSynthesizer,
} from './output-contract.js'
import { AudioGraphOutput } from './audio-graph-output.js'
import type { AudioGraphDeps } from './audio-graph-types.js'

/**
 * 把新片单的尾部接进当前队列，`from` 之前的对象原样保留（已排期 / 合成在途 / 已合成）。
 * 长度不一致 = 服务端重切了片单，尾部索引不再对应，返回 null 让调用方走整章刷新。
 * `from` 已到末尾时整份保留（没有可换的尾部；不报错，只是无事发生）。
 */
export function replacePendingTail(
  current: readonly TtsPlanFragment[],
  incoming: readonly TtsPlanFragment[],
  from: number,
  retain?: (index: number) => boolean,
): readonly TtsPlanFragment[] | null {
  if (current.length !== incoming.length) return null
  const cut = Math.max(0, Math.min(from, current.length))
  if (cut >= current.length) return current
  return current.map((fragment, i) => (i < cut || retain?.(i) ? fragment : (incoming[i] ?? fragment)))
}

/** 低水位派发阈值（毫秒）：缓冲里待播的分片估计不足它时就继续预合成（约 15s 的听觉余量）。 */
export const FRAGMENT_DISPATCH_BELOW_MS = 15_000

/** 在途合成并发上限：预取与主播放撞车时最多两发，先到先排。 */
export const FRAGMENT_SYNTH_CONCURRENCY = 2

/** 中文 TTS 的粗估语速（字/秒）：只服务「缓冲够不够 15s」这一条判据，不参与排期时刻。 */
const FRAGMENT_CHARS_PER_SEC = 5

/** 预约缓冲的字符预算：由低水位阈值换算，避免两个数各写一份后漂移。 */
const FRAGMENT_BUFFER_CHARS = Math.ceil((FRAGMENT_DISPATCH_BELOW_MS / 1000) * FRAGMENT_CHARS_PER_SEC)

/**
 * 分片播放器（`FragmentPlayback` 的 WebAudio 实现）：低水位串行合成 + 音频图排期。
 * 会话只交「这一章的分片、从哪片起、怎么合成」；这里负责并发上限、degraded 回执透传与错误半径。
 */
export class AudioGraphPlayer implements FragmentPlayback {
  private readonly graph: AudioGraphOutput
  private fragments: readonly TtsPlanFragment[] = []
  private synthesize: FragmentSynthesizer | null = null
  private handlers: FragmentPlaybackHandlers | null = null
  private options: FragmentPlaybackOptions = { volume: 1, playbackRate: 1 }
  private runId = 0
  private abort: AbortController | null = null
  /** 暂停闸：暂停后不再发新合成、不再排新片；在途回执只记账，续播时再排。 */
  private paused = false
  /** 排期串行链：解码可并行，但起播必须按片序算 `nextStartSec`，否则后完成者会抢到前面的时间轴。 */
  private scheduleChain: Promise<void> = Promise.resolve()
  private nextRequest = 0
  private nextSchedule = 0
  private inFlight = 0
  private bufferedChars = 0
  private ended = false
  private readonly receipts = new Map<number, { key: string; playbackRate: number }>()
  /** 已交给图、但还没开口的片（片号 → 缓存键与补速）：暂停把图中已排期尾片停掉后要按它重建队列。 */
  private readonly scheduledReceipts = new Map<number, { key: string; playbackRate: number }>()
  /** 已扣过 `bufferedChars` 的片：续播重放同一片不许二次扣减。 */
  private readonly credited = new Set<number>()
  private readonly failed = new Set<number>()

  constructor(deps: AudioGraphDeps) {
    this.graph = new AudioGraphOutput(deps, {
      onFragmentActive: (fragmentIndex, paragraphIndex) => {
        this.releaseBuffer(fragmentIndex)
        this.handlers?.onFragmentActive(fragmentIndex, paragraphIndex)
        this.pump()
      },
      onProgress: (position, duration) => {
        const index = this.graph.activeFragmentIndex
        if (index !== null) this.handlers?.onProgress(position, duration, index)
      },
      onError: (fragmentIndex, error) => {
        this.releaseBuffer(fragmentIndex)
        this.handlers?.onError(fragmentIndex, error)
        this.pump()
      },
      onEnded: () => {
        this.maybeEnded()
      },
      onFallbackEnded: () => {
        this.flushSchedule(this.runId)
      },
    })
  }

  play(
    fragments: readonly TtsPlanFragment[],
    startIndex: number,
    synthesize: FragmentSynthesizer,
    handlers: FragmentPlaybackHandlers,
    options: FragmentPlaybackOptions,
  ): void {
    // `stop()` 已清掉上一场的全部运行态（runId 递增、回执/在途/计数一并复位），这里只摆这一场的现场。
    this.stop()
    this.fragments = fragments
    this.synthesize = synthesize
    this.handlers = handlers
    this.options = options
    this.abort = new AbortController()
    this.graph.setVolume(options.volume)
    this.graph.setPlaybackRate(options.playbackRate)
    const start = Math.max(0, Math.min(fragments.length - 1, Math.trunc(startIndex)))
    this.nextRequest = fragments.length === 0 ? 0 : start
    this.nextSchedule = this.nextRequest
    if (fragments.length === 0) {
      handlers.onEnded()
      return
    }
    this.pump()
  }

  pause(): boolean {
    const position = this.graph.pause()
    // 先挂闸再问图：图的 `pause()` 只停已排期节点；在途回执回来时本层必须自己拒绝新排期。
    this.paused = true
    // 图暂停时把「已排期但尚未开口」的尾片一并停掉（`teardownNodes`）；它们的回执已被本层消费，
    // 不搬回 `receipts` 就永远丢了。续播从暂停片之后按原键重排。
    if (position !== null) {
      const resumeIndex = position.fragmentIndex
      for (const [index, entry] of this.scheduledReceipts) {
        if (index <= resumeIndex) this.scheduledReceipts.delete(index)
        else this.receipts.set(index, entry)
      }
      if (this.nextSchedule > resumeIndex + 1) this.nextSchedule = resumeIndex + 1
    }
    return position !== null
  }

  resume(): void {
    const run = this.runId
    this.paused = false
    void this.graph
      .resume()
      .then((resumed) => {
        if (run !== this.runId || this.paused) return
        // 没有可续游标（例如停图后暂存现场已清）：仍把已记下的回执排出去，别让续播变哑。
        if (!resumed) this.pump()
        this.flushSchedule(run)
      })
      .catch(() => undefined)
  }

  stop(): void {
    this.runId += 1
    this.abort?.abort()
    this.abort = null
    this.synthesize = null
    this.handlers = null
    this.fragments = []
    this.receipts.clear()
    this.scheduledReceipts.clear()
    this.credited.clear()
    this.failed.clear()
    this.inFlight = 0
    this.bufferedChars = 0
    this.ended = false
    this.paused = false
    this.scheduleChain = Promise.resolve()
    this.graph.stop()
  }

  dispose(): void {
    this.stop()
    this.graph.dispose()
  }

  setVolume(volume: number): void {
    this.options = { ...this.options, volume }
    this.graph.setVolume(volume)
  }

  setPlaybackRate(rate: number): void {
    this.options = { ...this.options, playbackRate: rate }
    this.graph.setPlaybackRate(rate)
  }

  /**
   * 导演渐进修补：只换 `nextRequest` 之后的尾部。`nextRequest` 之前的片要么已排期、
   * 要么合成在途，**一律保持原对象**（不重复合成、不重排时间轴）。长度变了说明服务端重切了
   * 片单，返回 null 保持原计划。
   */
  replacePending(
    fragments: readonly TtsPlanFragment[],
    retain: (index: number) => boolean,
  ): readonly TtsPlanFragment[] | null {
    const merged = replacePendingTail(this.fragments, fragments, this.nextRequest, retain)
    if (merged !== null) this.fragments = merged
    return merged
  }

  /** 低水位：在途 ≤ 2 且预约缓冲不足 `FRAGMENT_BUFFER_CHARS` 时继续请求后续分片；暂停期间既不请求也不排期。 */
  private pump(): void {
    if (this.synthesize === null || this.handlers === null || this.ended || this.paused) return
    while (
      this.inFlight < FRAGMENT_SYNTH_CONCURRENCY &&
      this.nextRequest < this.fragments.length &&
      this.bufferedChars < FRAGMENT_BUFFER_CHARS
    ) {
      const index = this.nextRequest
      const fragment = this.fragments[index]
      if (fragment === undefined) break
      this.nextRequest += 1
      this.inFlight += 1
      const run = this.runId
      const signal = this.abort?.signal ?? new AbortController().signal
      void this.synthesize(fragment, index, signal).then(
        (receipt) => {
          if (run !== this.runId) return
          this.inFlight = Math.max(0, this.inFlight - 1)
          this.bufferedChars += fragment.text.length
          this.receipts.set(index, { key: receipt.key, playbackRate: receipt.playbackRate })
          if (receipt.degraded !== undefined) {
            this.handlers?.onDegraded(index, receipt.degraded)
          }
          this.flushSchedule(run)
          this.pump()
        },
        (error: unknown) => {
          if (run !== this.runId) return
          this.inFlight = Math.max(0, this.inFlight - 1)
          this.failed.add(index)
          this.handlers?.onError(index, error)
          this.flushSchedule(run)
          this.pump()
        },
      )
    }
  }

  /** 按片序排期：串成一条链，解码可并行、起播必须有序（否则后完成者会先占时间轴）。
   *  暂停 / 兜底 `<audio>` 占着出声面时先收手：回执留在 `receipts` 里，续播或兜底收口后再排。 */
  private flushSchedule(run: number): void {
    this.scheduleChain = this.scheduleChain.then(() => this.scheduleInOrder(run)).catch(() => undefined)
  }

  /** 方法读暂停闸：tsc 看不见 `await` 期间闭包改写的字段，直接读 `this.paused` 会被判恒 false。 */
  private pausedNow(): boolean {
    return this.paused
  }

  private async scheduleInOrder(run: number): Promise<void> {
    while (
      run === this.runId &&
      !this.paused &&
      !this.graph.fallbackActive &&
      this.nextSchedule < this.fragments.length
    ) {
      const index = this.nextSchedule
      if (this.failed.has(index)) {
        this.failed.delete(index)
        this.nextSchedule += 1
        continue
      }
      const receipt = this.receipts.get(index)
      const fragment = this.fragments[index]
      if (receipt === undefined || fragment === undefined) return
      let scheduled: boolean
      try {
        scheduled = await this.graph.scheduleFragment({
          key: receipt.key,
          playbackRate: receipt.playbackRate,
          fragmentIndex: index,
          paragraphIndex: fragment.paragraphIndex,
          pauseBeforeMs: fragment.pauseBeforeMs,
          pauseAfterMs: fragment.pauseAfterMs,
        })
      } catch (error: unknown) {
        if (run !== this.runId) return
        this.releaseBuffer(index)
        this.nextSchedule += 1
        this.receipts.delete(index)
        this.handlers?.onError(index, error)
        if (run === this.runId) this.pump()
        continue
      }
      if (run !== this.runId || !scheduled) return
      this.receipts.delete(index)
      if (!this.credited.has(index) && (this.graph.activeFragmentIndex ?? -1) < index) {
        this.scheduledReceipts.set(index, receipt)
      }
      this.nextSchedule += 1
      // 暂停发生在起播之后：这一片虽已算入 nextSchedule（游标已记），后续片留待续播再排。
      if (this.pausedNow()) return
    }
    if (run === this.runId) this.maybeEnded()
  }

  private releaseBuffer(index: number): void {
    this.scheduledReceipts.delete(index)
    const fragment = this.fragments[index]
    if (fragment === undefined || this.credited.has(index)) return
    this.credited.add(index)
    this.bufferedChars = Math.max(0, this.bufferedChars - fragment.text.length)
  }

  private maybeEnded(): void {
    if (this.ended) return
    if (this.nextSchedule < this.fragments.length) return
    if (this.inFlight > 0) return
    if (this.graph.scheduledCount > 0) return
    // 兜底 `<audio>` 还在响：它不是 WebAudio 的排期节点，但照样占着这一章的声音。
    if (this.graph.fallbackActive) return
    this.ended = true
    this.handlers?.onEnded()
  }
}
