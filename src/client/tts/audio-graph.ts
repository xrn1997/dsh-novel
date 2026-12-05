import { ttsAudioUrl } from '../../shared/wire.js'
import type { TtsPlanFragment } from '../../shared/wire.js'
import type {
  FragmentPlayback, FragmentPlaybackHandlers, FragmentPlaybackOptions, FragmentSynthesizer,
} from './output-contract.js'

/**
 * WebAudio 分片播放图：把合成好的字节解码成 `AudioBuffer`，按片间静音精确排期到同一时间轴，
 * 实现真正的无缝连接；单段 `decodeAudioData` 失败（SILK / 封装异常）原地降级为受控
 * `HTMLAudioElement`，整章状态机不炸。暂停只记内存 `(fragmentIndex, offsetSec)`，不落盘。
 *
 * 依赖全部注入（AudioContext、取字节、兜底元素、计时器）：浏览器半的生产装配住 `player.ts`，
 * 本层不直接摸全局，测试因此能用可控上下文钉住 `startTime` 与代际。
 */

// ── AudioContext / Audio 的窄镜像（只收本层真正消费的面）────────────────────

export interface AudioBufferLike { readonly duration: number }

export interface AudioParamLike { value: number }

export interface AudioNodeLike { connect(dest: AudioNodeLike): void }

export interface GainNodeLike extends AudioNodeLike { readonly gain: AudioParamLike }

export interface AudioBufferSourceLike extends AudioNodeLike {
  buffer: AudioBufferLike | null
  readonly playbackRate: AudioParamLike
  onended: (() => void) | null
  start(when?: number, offset?: number): void
  stop(when?: number): void
}

export interface AudioContextLike {
  readonly currentTime: number
  readonly destination: AudioNodeLike
  readonly state?: string
  createGain(): GainNodeLike
  createBufferSource(): AudioBufferSourceLike
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>
  resume?(): Promise<void>
  close?(): Promise<void>
}

export interface GraphAudioElement {
  src: string
  volume: number
  playbackRate: number
  currentTime: number
  readonly paused?: boolean
  readonly duration?: number
  onended: (() => void) | null
  onerror: (() => void) | null
  play(): unknown
  pause(): void
  removeAttribute(name: string): void
  load(): void
}

export interface AudioGraphDeps {
  /** 懒获取上下文：不支持 WebAudio 的环境返回 null，所有片段走 `<audio>` 兜底；缺省取全局 AudioContext。 */
  context?: () => AudioContextLike | null
  /** 取一段音频字节（缺省 `fetch(ttsAudioUrl(key)).arrayBuffer()`）；测试注入可挂起的实现。
   *  `signal` 在停止播放或单片超时时中止：悬挂请求不许卡死整章排期链。 */
  loadAudio?: (key: string, signal?: AbortSignal) => Promise<ArrayBuffer>
  /** 兜底 `<audio>` 的创建面；缺席 = 解码失败按 `onError` 上报。 */
  createAudioElement?: () => GraphAudioElement
  /** 计时器缝（进度轮询与延迟激活）；缺省 `setTimeout`。 */
  after?: (ms: number, cb: () => void) => () => void
}

// ── 分片与回调 ────────────────────────────────────────────────────────────

export interface FragmentSchedule {
  key: string
  fragmentIndex: number
  paragraphIndex: number
  pauseBeforeMs: number
  pauseAfterMs: number
  /** 这一片回执报出的残差补速（`ADR-0081`）；缺省按 1，避免服务端已按语速合成后再二次加速。 */
  playbackRate?: number
}

export interface AudioGraphHandlers {
  /** 某片真正进入播放窗口（排期时刻已到）：段落高亮只认 `paragraphIndex`。 */
  onFragmentActive?: (fragmentIndex: number, paragraphIndex: number) => void
  /** 当前片已出声的秒数与总秒数。 */
  onProgress?: (elapsedSec: number, durationSec: number) => void
  /** 所有已排期片播完且没有新的排期在途。 */
  onEnded?: () => void
  /** 取字节或兜底元素失败：单段失败，交给会话的失败半径。 */
  onError?: (fragmentIndex: number, error: unknown) => void
  /** 兜底 `<audio>` 已收口（播完 / 失败 / 被拒）：排期层可以继续往后排 WebAudio 片，绝不在它旁边叠音。 */
  onFallbackEnded?: () => void
}

interface ScheduledEntry {
  fragment: FragmentSchedule
  source: AudioBufferSourceLike
  startTime: number
  duration: number
  offsetSec: number
  /** 本片起播时的有效倍率（片回执倍率 × 当前实时倍率缩放）。 */
  rate: number
  timerCancel: (() => void) | null
}

interface PausedPosition { fragmentIndex: number; offsetSec: number }

/** 进度轮询窗口：与旧 `<audio>` 的 timeupdate 同量级，不按帧推 store。 */
const PROGRESS_TICK_MS = 250

/** 单片取字节 / 解码的超时：悬挂请求只把那一片交给兜底，不许卡死整章排期与章末推进。 */
export const AUDIO_LOAD_TIMEOUT_MS = 15_000
export const AUDIO_DECODE_TIMEOUT_MS = 15_000

/** 进程内已解码 AudioBuffer 的容量上限：跨章 `stop()` 全清，章内有界 LRU 防长章 OOM。 */
const MAX_DECODED_BUFFERS = 32

function defaultAfter(ms: number, cb: () => void): () => void {
  const handle = setTimeout(cb, ms)
  return () => { clearTimeout(handle) }
}

function defaultLoadAudio(key: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  return fetch(ttsAudioUrl(key), signal === undefined ? undefined : { signal }).then(async (response) => {
    if (!response.ok) throw new Error(`audio fetch failed (HTTP ${response.status})`)
    return response.arrayBuffer()
  })
}

/** 给一个 Promise 加超时；到点先触发 `onTimeout`（通常是 abort 底层请求），再拒绝。 */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`audio timeout (${ms}ms)`))
    }, ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function defaultContext(): AudioContextLike | null {
  // DOM 的 lib 声明把 AudioContext 写成恒在场；运行时（旧浏览器 / 非浏览器宿主）可以真的没有。
  const Ctor = (globalThis as { AudioContext?: new () => unknown }).AudioContext
  if (Ctor === undefined) return null
  try {
    return new Ctor() as AudioContextLike
  } catch {
    return null
  }
}

/**
 * 分片音频图。公开面只有「排一片 / 暂停 / 续播 / 停 / 释放 + 音量倍率」，高层的低水位合成
 * 调度住 `FragmentPlayer`（同文件下半部），会话不直接碰 `AudioBufferSourceNode`。
 */
export class AudioGraphOutput {
  private readonly deps: AudioGraphDeps
  private handlers: AudioGraphHandlers
  private readonly after: (ms: number, cb: () => void) => () => void
  private context: AudioContextLike | null | undefined
  private master: GainNodeLike | null = null
  private generation = 0
  private volume = 1
  private playbackRate = 1
  private nextStartSec = 0
  private lastFragment: FragmentSchedule | null = null
  private readonly scheduled = new Set<ScheduledEntry>()
  private active: ScheduledEntry | null = null
  private fallback: GraphAudioElement | null = null
  private fallbackFragment: FragmentSchedule | null = null
  /** 兜底元素的起播延时（AudioContext 时间轴上的未来时刻）：pause/stop 要能撤掉它。 */
  private fallbackTimerCancel: (() => void) | null = null
  private progressCancel: (() => void) | null = null
  private paused: PausedPosition | null = null
  private readonly decoded = new Map<string, AudioBufferLike>()
  private readonly meta = new Map<number, FragmentSchedule>()
  private pendingDecodes = 0
  /** 停止播放时中止在途取字节：新 run 用新的控制器，旧请求不许继续占着计数。 */
  private loadAbort: AbortController | null = null

  constructor(deps: AudioGraphDeps, handlers: AudioGraphHandlers = {}) {
    this.deps = deps
    this.handlers = handlers
    this.after = deps.after ?? defaultAfter
  }

  setHandlers(handlers: AudioGraphHandlers): void {
    this.handlers = handlers
  }

  get scheduledCount(): number {
    return this.scheduled.size
  }

  get activeFragmentIndex(): number | null {
    return this.active?.fragment.fragmentIndex ?? this.fallbackFragment?.fragmentIndex ?? null
  }

  /** 兜底 `<audio>` 此刻占着出声面：排期层要等它收口再排后续 WebAudio 片，避免两路同时出声。 */
  get fallbackActive(): boolean {
    return this.fallback !== null
  }

  /** 排一片：解码成功后按「上一片结束 + 两片静音」精确起播；解码失败原地降级 `<audio>`。
   *  返回 true = 确实排进了 WebAudio 或兜底元素；false = 异步等待期间被 pause/stop 作废。 */
  async scheduleFragment(fragment: FragmentSchedule): Promise<boolean> {
    const gen = this.generation
    this.meta.set(fragment.fragmentIndex, fragment)
    const context = this.ensureContext()
    if (context === null) {
      this.startFallback(fragment, 0, gen)
      return gen === this.generation
    }
    if (context.state === 'suspended' && context.resume !== undefined) {
      try {
        await context.resume()
      } catch {
        // 无手势上下文被拒时不把排期炸掉：继续按当前时间轴走或交给兜底。
      }
      if (gen !== this.generation) return false
    }
    let buffer = this.decoded.get(fragment.key)
    if (buffer === undefined) {
      this.pendingDecodes += 1
      const controller = new AbortController()
      const stopSignal = this.loadSignal()
      const abortOnStop = (): void => { controller.abort() }
      stopSignal.addEventListener('abort', abortOnStop)
      try {
        const bytes = await withTimeout(
          (this.deps.loadAudio ?? defaultLoadAudio)(fragment.key, controller.signal),
          AUDIO_LOAD_TIMEOUT_MS,
          () => { controller.abort() },
        )
        if (gen !== this.generation) return false
        buffer = await withTimeout(context.decodeAudioData(bytes), AUDIO_DECODE_TIMEOUT_MS)
        if (gen !== this.generation) return false
        this.rememberDecoded(fragment.key, buffer)
      } catch {
        if (gen !== this.generation) return false
        // 单段解码失败（SILK / 坏封装）不是整章失败：该片交 `<audio>`，后续片照旧走 WebAudio。
        // 没有兜底能力时才由 `startFallback` 上报为段失败。
        this.startFallback(fragment, 0, gen)
        return gen === this.generation
      } finally {
        stopSignal.removeEventListener('abort', abortOnStop)
        if (gen === this.generation) this.pendingDecodes -= 1
      }
    }
    this.startDecoded(fragment, buffer, 0, gen)
    return gen === this.generation
  }

  /** 暂停：记内存瞬时游标并立刻停掉所有已排期节点（代际抬升让迟到回调失效）。
   *  两片之间的空档也记游标：取「下一枚已排期但还没开口」的片，续播从它开头接，而不是重念上一句。 */
  pause(): PausedPosition | null {
    if (this.paused !== null && this.scheduled.size === 0 && this.fallback === null) {
      return this.paused
    }
    const context = this.context ?? null
    const entry = this.active ?? this.findActiveAt(context?.currentTime ?? 0)
    let position: PausedPosition | null = null
    if (entry !== null && context !== null) {
      const elapsed = (context.currentTime - entry.startTime) * entry.rate + entry.offsetSec
      position = {
        fragmentIndex: entry.fragment.fragmentIndex,
        offsetSec: Math.max(0, Math.min(entry.duration, elapsed)),
      }
    } else if (this.fallback !== null && this.fallbackFragment !== null) {
      position = {
        fragmentIndex: this.fallbackFragment.fragmentIndex,
        offsetSec: Math.max(0, this.fallback.currentTime),
      }
    } else if (context !== null) {
      const upcoming = this.findUpcoming(context.currentTime)
      if (upcoming !== null) position = { fragmentIndex: upcoming.fragment.fragmentIndex, offsetSec: 0 }
    }
    this.paused = position
    this.generation += 1
    // 旧代的在途解码迟到后不会回减计数（代际已变）；这里归零，否则章末判据永远差一笔。
    this.pendingDecodes = 0
    this.teardownNodes()
    return position
  }

  /** 空档里的下一枚已排期片（尚未到起播时刻，按起点最近者）。 */
  private findUpcoming(now: number): ScheduledEntry | null {
    let best: ScheduledEntry | null = null
    for (const entry of this.scheduled) {
      if (entry.startTime <= now) continue
      if (best === null || entry.startTime < best.startTime) best = entry
    }
    return best
  }

  /** 从暂停游标原地续播；没有游标 / 没有该片元数据返回 false。 */
  async resume(): Promise<boolean> {
    const position = this.paused
    if (position === null) return false
    const fragment = this.meta.get(position.fragmentIndex)
    if (fragment === undefined) return false
    this.paused = null
    const gen = this.generation
    const context = this.ensureContext()
    const buffer = this.decoded.get(fragment.key)
    if (context !== null && buffer !== undefined) {
      if (context.state === 'suspended' && context.resume !== undefined) {
        try {
          await context.resume()
        } catch {
          // 同排期路径：恢复失败仍尝试按时间轴起播。
        }
        if (gen !== this.generation) return false
      }
      this.startDecoded(fragment, buffer, position.offsetSec, gen)
      return true
    }
    if (this.deps.createAudioElement === undefined) return false
    this.startFallback(fragment, position.offsetSec, gen)
    return true
  }

  /** 用户停止 / 换章：抬代际、停所有节点与兜底元素，释放已解码 PCM 缓冲防跨章堆积。
   *  同时中止在途取字节并把悬挂计数归零：旧 run 的请求不许让章末推进永远等不到 `pendingDecodes === 0`。 */
  stop(): void {
    this.generation += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingDecodes = 0
    this.teardownNodes()
    this.paused = null
    this.meta.clear()
    this.decoded.clear()
  }

  dispose(): void {
    this.stop()
    const context = this.context
    this.context = undefined
    this.master = null
    if (context !== null && context !== undefined && context.close !== undefined) {
      void context.close().catch(() => undefined)
    }
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, volume))
    if (this.master !== null) this.master.gain.value = this.volume
    if (this.fallback !== null) this.fallback.volume = this.volume
  }

  /** 实时拖动倍率：已开口的节点只能改 `playbackRate`，**未开口的尾巴必须按新倍率重建**——
   *  原 `start(when)` 时刻是按旧倍率算的，调慢会与改长了的当前片叠音、调快会留静音缝。 */
  setPlaybackRate(rate: number): void {
    const next = rate > 0 ? rate : 1
    const previous = this.playbackRate
    this.playbackRate = next
    const context = this.context ?? null
    if (context === null || this.scheduled.size === 0) {
      if (this.fallback !== null) {
        this.fallback.playbackRate = (this.fallbackFragment?.playbackRate ?? 1) * next
      }
      return
    }
    const now = context.currentTime
    const ordered = [...this.scheduled].sort((a, b) => a.startTime - b.startTime)
    const started = ordered.filter((entry) => entry.startTime <= now + 0.001)
    const future = ordered.filter((entry) => entry.startTime > now + 0.001)
    // 只保留最后起播的那一枚（正在响的）；旧倍率下已经叠上的尾巴停掉
    const keeper = started.at(-1)
    for (const entry of started) if (entry !== keeper) this.stopScheduledEntry(entry)

    let cursor: number
    let prevPauseAfterMs = 0
    if (keeper !== undefined) {
      const played = Math.max(0, (now - keeper.startTime) * previous)
      const remaining = Math.max(0, keeper.duration - keeper.offsetSec - played)
      keeper.rate = (keeper.fragment.playbackRate ?? 1) * next
      keeper.source.playbackRate.value = keeper.rate
      cursor = now + remaining / keeper.rate
      prevPauseAfterMs = keeper.fragment.pauseAfterMs
    } else {
      cursor = now
    }

    let first = true
    for (const entry of future) {
      const fragment = entry.fragment
      const firstEntry = first && keeper === undefined && entry.startTime > now
      first = false
      // 解码缓存被 LRU 挤掉时，节点自己仍握着已解码的 buffer：用它按新游标重建。
      // 只改在放节点的倍率会把原起播时刻留在旧位——前片调慢变长时两片会叠音。
      const buffer = this.decoded.get(fragment.key) ?? entry.source.buffer ?? undefined
      if (buffer === undefined) {
        // 连节点也没有 buffer（理论上不可达）：保底不丢这一片，按新倍率保留原节点。
        entry.rate = (fragment.playbackRate ?? 1) * next
        entry.source.playbackRate.value = entry.rate
        cursor = Math.max(cursor, entry.startTime + entry.duration / entry.rate)
        prevPauseAfterMs = fragment.pauseAfterMs
        continue
      }
      this.stopScheduledEntry(entry)
      const startAt = firstEntry
        ? entry.startTime
        : Math.max(now, cursor + (prevPauseAfterMs + fragment.pauseBeforeMs) / 1000)
      const entryRate = (fragment.playbackRate ?? 1) * next
      this.startBufferAt(fragment, buffer, 0, startAt, entryRate, this.generation)
      cursor = startAt + buffer.duration / entryRate
      prevPauseAfterMs = fragment.pauseAfterMs
    }
    this.nextStartSec = cursor
    if (this.fallback !== null) {
      this.fallback.playbackRate = (this.fallbackFragment?.playbackRate ?? 1) * next
    }
  }

  /** 中止并移除一枚已排期节点；正在响的那枚顺手收起进度轮询。 */
  private stopScheduledEntry(entry: ScheduledEntry): void {
    entry.timerCancel?.()
    entry.timerCancel = null
    try {
      entry.source.stop()
    } catch {
      // 尚未到点 / 已结束的源再 stop 会抛：换倍率是收口路径，不让它变成新错误
    }
    this.scheduled.delete(entry)
    if (this.active === entry) {
      this.active = null
      this.stopProgress()
    }
  }

  private rememberDecoded(key: string, buffer: AudioBufferLike): void {
    this.decoded.delete(key)
    this.decoded.set(key, buffer)
    while (this.decoded.size > MAX_DECODED_BUFFERS) {
      const oldest = this.decoded.keys().next()
      if (oldest.done === true) break
      this.decoded.delete(oldest.value)
    }
  }

  // ── 内部：起播 / 降级 / 收口 ─────────────────────────────────────────────

  private ensureContext(): AudioContextLike | null {
    if (this.context !== undefined) return this.context
    try {
      this.context = (this.deps.context ?? defaultContext)()
    } catch {
      this.context = null
    }
    return this.context
  }

  /** 本轮取字节的停止信号：`stop()` 中止它并换新控制器，旧请求不拖住新 run。 */
  private loadSignal(): AbortSignal {
    if (this.loadAbort === null) this.loadAbort = new AbortController()
    return this.loadAbort.signal
  }

  private ensureMaster(context: AudioContextLike): GainNodeLike {
    if (this.master !== null) return this.master
    const master = context.createGain()
    master.gain.value = this.volume
    master.connect(context.destination)
    this.master = master
    return master
  }

  private startDecoded(
    fragment: FragmentSchedule, buffer: AudioBufferLike, offsetSec: number, gen: number,
  ): void {
    const context = this.ensureContext()
    if (context === null || gen !== this.generation) return
    const rate = (fragment.playbackRate ?? 1) * this.playbackRate
    const gapMs = this.lastFragment === null
      ? 0
      : this.lastFragment.pauseAfterMs + fragment.pauseBeforeMs
    const startAt = Math.max(context.currentTime, this.nextStartSec + gapMs / 1000)
    this.startBufferAt(fragment, buffer, offsetSec, startAt, rate, gen)
  }

  /** 在指定时间轴时刻起播一段已解码音频；`nextStartSec` 记为它的结束（后续排期与换倍率重建的锚）。 */
  private startBufferAt(
    fragment: FragmentSchedule,
    buffer: AudioBufferLike,
    offsetSec: number,
    startAt: number,
    rate: number,
    gen: number,
  ): void {
    const context = this.ensureContext()
    if (context === null || gen !== this.generation) return
    const source = context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = rate
    source.connect(this.ensureMaster(context))
    source.start(startAt, offsetSec)
    const entry: ScheduledEntry = {
      fragment, source, startTime: startAt, duration: buffer.duration, offsetSec, rate, timerCancel: null,
    }
    this.scheduled.add(entry)
    this.lastFragment = fragment
    // 续播从 offset 起：后一片要在**剩余时长**之后，而不是整片时长之后。
    this.nextStartSec = startAt + Math.max(0, buffer.duration - offsetSec) / rate
    source.onended = () => { this.sourceEnded(entry, gen) }
    if (startAt <= context.currentTime + 0.001) {
      this.activate(entry, gen)
    } else {
      entry.timerCancel = this.after((startAt - context.currentTime) * 1000, () => {
        this.activate(entry, gen)
      })
    }
  }

  /**
   * 兜底 `<audio>`：WebAudio 不可用或该片解码失败时接住这一段。
   * 兜底片有**自己的起播时刻**：解码失败常发生在预取期，前一片可能还在响，当场开口就是双声、
   * 高亮也会提前跳；起播时刻与 WebAudio 共用同一条 `lastFragment + nextStartSec` 链。
   */
  private startFallback(fragment: FragmentSchedule, offsetSec: number, gen: number): void {
    if (gen !== this.generation) return
    const create = this.deps.createAudioElement
    if (create === undefined) {
      this.handlers.onError?.(fragment.fragmentIndex, new Error('audio decode failed without <audio> fallback'))
      return
    }
    // 兜底元素同一时刻只该有一只在响：换片先把上一只（含尚未到点的延时）收掉，绝不双声。
    if (this.fallback !== null) this.clearFallback(this.fallback)
    const context = this.context ?? null
    const now = context?.currentTime ?? 0
    const gapMs = this.lastFragment === null ? 0 : this.lastFragment.pauseAfterMs + fragment.pauseBeforeMs
    // 续播时 `teardownNodes` 已把 `nextStartSec` 清 0：按当前时刻接上，不额外等一整段。
    const startAt = context === null ? now : Math.max(now, this.nextStartSec + gapMs / 1000)
    const element = create()
    element.src = ttsAudioUrl(fragment.key)
    element.volume = this.volume
    element.playbackRate = (fragment.playbackRate ?? 1) * this.playbackRate
    element.currentTime = offsetSec
    element.onended = () => {
      if (gen !== this.generation) return
      this.clearFallback(element)
      this.handlers.onProgress?.(element.duration ?? 0, element.duration ?? 0)
      this.handlers.onFallbackEnded?.()
      this.maybeEnded()
    }
    element.onerror = () => {
      if (gen !== this.generation) return
      this.clearFallback(element)
      this.handlers.onError?.(fragment.fragmentIndex, new Error('<audio> fallback playback failed'))
      this.handlers.onFallbackEnded?.()
      this.maybeEnded()
    }
    this.fallback = element
    this.fallbackFragment = fragment
    this.lastFragment = fragment
    const begin = (): void => {
      if (gen !== this.generation || this.fallback !== element) return
      this.fallbackTimerCancel = null
      this.handlers.onFragmentActive?.(fragment.fragmentIndex, fragment.paragraphIndex)
      try {
        void Promise.resolve(element.play()).catch((e: unknown) => {
          if (gen !== this.generation) return
          this.clearFallback(element)
          this.handlers.onError?.(fragment.fragmentIndex, e)
          this.handlers.onFallbackEnded?.()
          this.maybeEnded()
        })
      } catch (e) {
        this.clearFallback(element)
        this.handlers.onError?.(fragment.fragmentIndex, e)
        this.handlers.onFallbackEnded?.()
        this.maybeEnded()
      }
    }
    if (startAt <= now + 0.001) {
      begin()
      return
    }
    this.fallbackTimerCancel = this.after((startAt - now) * 1000, begin)
  }

  /** 兜底元素收口：撤延时、摘事件、断源，引用一并清掉；排期层只认 `fallbackActive` 这一把尺。 */
  private clearFallback(element: GraphAudioElement): void {
    if (this.fallback === element) {
      this.fallback = null
      this.fallbackFragment = null
      this.fallbackTimerCancel?.()
      this.fallbackTimerCancel = null
    }
    element.onended = null
    element.onerror = null
    element.pause()
    element.removeAttribute('src')
    element.load()
  }

  private activate(entry: ScheduledEntry, gen: number): void {
    if (gen !== this.generation) return
    this.active = entry
    this.handlers.onFragmentActive?.(entry.fragment.fragmentIndex, entry.fragment.paragraphIndex)
    this.startProgress(entry, gen)
  }

  private startProgress(entry: ScheduledEntry, gen: number): void {
    this.stopProgress()
    const tick = (): void => {
      if (gen !== this.generation || this.active !== entry) return
      const context = this.context ?? null
      if (context === null) return
      const elapsed = Math.max(0, Math.min(
        entry.duration,
        (context.currentTime - entry.startTime) * entry.rate + entry.offsetSec,
      ))
      this.handlers.onProgress?.(elapsed, entry.duration)
      this.progressCancel = this.after(PROGRESS_TICK_MS, tick)
    }
    tick()
  }

  private stopProgress(): void {
    this.progressCancel?.()
    this.progressCancel = null
  }

  private sourceEnded(entry: ScheduledEntry, gen: number): void {
    if (gen !== this.generation) return
    entry.timerCancel?.()
    this.scheduled.delete(entry)
    if (this.active === entry) {
      this.active = null
      this.stopProgress()
      this.handlers.onProgress?.(entry.duration, entry.duration)
    }
    this.maybeEnded()
  }

  private maybeEnded(): void {
    if (this.scheduled.size === 0 && this.fallback === null && this.pendingDecodes === 0) {
      this.handlers.onEnded?.()
    }
  }

  private findActiveAt(now: number): ScheduledEntry | null {
    for (const entry of this.scheduled) {
      if (entry.startTime <= now && now < entry.startTime + entry.duration / entry.rate) {
        return entry
      }
    }
    return null
  }

  private teardownNodes(): void {
    this.stopProgress()
    for (const entry of this.scheduled) {
      entry.timerCancel?.()
      try {
        entry.source.stop()
      } catch {
        // 已结束的源再 stop 会抛 InvalidStateError：收口路径吞掉，别让一次停止变成新错误
      }
    }
    this.scheduled.clear()
    this.active = null
    this.lastFragment = null
    this.nextStartSec = 0
    if (this.fallback !== null) {
      const element = this.fallback
      this.fallback = null
      this.fallbackFragment = null
      this.fallbackTimerCancel?.()
      this.fallbackTimerCancel = null
      element.onended = null
      element.onerror = null
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }
}

/**
 * 把新片单的尾部接进当前队列，`from` 之前的对象原样保留（已排期 / 合成在途 / 已合成）。
 * 长度不一致 = 服务端重切了片单，尾部索引不再对应，返回 null 让调用方走整章刷新。
 * `from` 已到末尾时整份保留（没有可换的尾部；不报错，只是无事发生）。
 */
export function replacePendingTail(
  current: readonly TtsPlanFragment[],
  incoming: readonly TtsPlanFragment[],
  from: number,
): readonly TtsPlanFragment[] | null {
  if (current.length !== incoming.length) return null
  const cut = Math.max(0, Math.min(from, current.length))
  if (cut >= current.length) return current
  return [...current.slice(0, cut), ...incoming.slice(cut)]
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
        const fragment = this.fragments[fragmentIndex]
        if (fragment !== undefined && !this.credited.has(fragmentIndex)) {
          this.credited.add(fragmentIndex)
          this.bufferedChars = Math.max(0, this.bufferedChars - fragment.text.length)
        }
        this.scheduledReceipts.delete(fragmentIndex)
        this.handlers?.onFragmentActive(fragmentIndex, paragraphIndex)
        this.pump()
      },
      onProgress: (position, duration) => {
        const index = this.graph.activeFragmentIndex
        if (index !== null) this.handlers?.onProgress(position, duration, index)
      },
      onError: (fragmentIndex, error) => { this.handlers?.onError(fragmentIndex, error) },
      onEnded: () => { this.endedNow() },
      onFallbackEnded: () => { this.flushSchedule(this.runId) },
    })
  }

  play(
    fragments: readonly TtsPlanFragment[],
    startIndex: number,
    synthesize: FragmentSynthesizer,
    handlers: FragmentPlaybackHandlers,
    options: FragmentPlaybackOptions,
  ): void {
    this.stop()
    this.runId += 1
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
    this.inFlight = 0
    this.bufferedChars = 0
    this.ended = false
    this.paused = false
    this.scheduleChain = Promise.resolve()
    this.receipts.clear()
    this.scheduledReceipts.clear()
    this.credited.clear()
    this.failed.clear()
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
    this.paused = false
    void this.graph.resume().then((resumed) => {
      if (this.paused) return
      // 没有可续游标（例如停图后暂存现场已清）：仍把已记下的回执排出去，别让续播变哑。
      if (!resumed) this.pump()
      this.flushSchedule(this.runId)
    }).catch(() => undefined)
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
   * 片单，调用方应走整章刷新而不是这里——返回 false 让它保持原计划。
   */
  replacePending(fragments: readonly TtsPlanFragment[]): boolean {
    const merged = replacePendingTail(this.fragments, fragments, this.nextRequest)
    if (merged === null) return false
    this.fragments = merged
    return true
  }

  /** 低水位：在途 ≤ 2 且预约缓冲不足 `FRAGMENT_BUFFER_CHARS` 时继续请求后续分片；暂停期间既不请求也不排期。 */
  private pump(): void {
    if (this.synthesize === null || this.handlers === null || this.ended || this.paused) return
    while (
      this.inFlight < FRAGMENT_SYNTH_CONCURRENCY
      && this.nextRequest < this.fragments.length
      && this.bufferedChars < FRAGMENT_BUFFER_CHARS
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
          this.inFlight = Math.max(0, this.inFlight - 1)
          if (run !== this.runId) return
          this.bufferedChars += fragment.text.length
          this.receipts.set(index, { key: receipt.key, playbackRate: receipt.playbackRate })
          if (receipt.degraded !== undefined) {
            this.handlers?.onDegraded(index, receipt.degraded)
          }
          this.flushSchedule(run)
          this.pump()
        },
        (error: unknown) => {
          this.inFlight = Math.max(0, this.inFlight - 1)
          if (run !== this.runId) return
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
    this.scheduleChain = this.scheduleChain
      .then(() => this.scheduleInOrder(run))
      .catch(() => undefined)
  }

  /** 方法读暂停闸：tsc 看不见 `await` 期间闭包改写的字段，直接读 `this.paused` 会被判恒 false。 */
  private pausedNow(): boolean {
    return this.paused
  }

  private async scheduleInOrder(run: number): Promise<void> {
    while (run === this.runId
      && !this.paused
      && !this.graph.fallbackActive
      && this.nextSchedule < this.fragments.length) {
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
        this.failed.add(index)
        this.nextSchedule += 1
        this.receipts.delete(index)
        this.handlers?.onError(index, error)
        continue
      }
      if (run !== this.runId || !scheduled) return
      this.receipts.delete(index)
      if ((this.graph.activeFragmentIndex ?? -1) < index) {
        this.scheduledReceipts.set(index, receipt)
      }
      this.nextSchedule += 1
      // 暂停发生在起播之后：这一片虽已算入 nextSchedule（游标已记），后续片留待续播再排。
      if (this.pausedNow()) return
    }
    if (run === this.runId) this.maybeEnded()
  }

  private endedNow(): void {
    this.maybeEnded()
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