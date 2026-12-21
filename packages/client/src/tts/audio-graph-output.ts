/**
 * 分片音频图。公开面只有「排一片 / 暂停 / 续播 / 停 / 释放 + 音量倍率」，高层的低水位合成
 * 调度住 `FragmentPlayer`（同文件下半部），会话不直接碰 `AudioBufferSourceNode`。
 */

import { ttsAudioUrl } from '@dsh-novel/shared/wire.js'
import {
  AUDIO_DECODE_TIMEOUT_MS,
  AUDIO_LOAD_TIMEOUT_MS,
  MAX_DECODED_BUFFERS,
  PROGRESS_TICK_MS,
  defaultAfter,
  defaultContext,
  defaultLoadAudio,
  withTimeout,
} from './audio-graph-types.js'
import type {
  AudioBufferLike,
  AudioContextLike,
  AudioGraphDeps,
  AudioGraphHandlers,
  FragmentSchedule,
  GainNodeLike,
  GraphAudioElement,
  PausedPosition,
  ScheduledEntry,
} from './audio-graph-types.js'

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
      const abortOnStop = (): void => {
        controller.abort()
      }
      stopSignal.addEventListener('abort', abortOnStop)
      try {
        const bytes = await withTimeout(
          (this.deps.loadAudio ?? defaultLoadAudio)(fragment.key, controller.signal),
          AUDIO_LOAD_TIMEOUT_MS,
          () => {
            controller.abort()
          },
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
    // 中止暂停前的在途取字节：否则排期链（`scheduleChain`）队头会卡在那发 loadAudio 上直到 15s 超时，
    // 续播后的新排期全部排在它后面，播完当前片即陷入十余秒静默。
    this.loadAbort?.abort()
    this.loadAbort = null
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
      // 按旧的实际倍率结算到当前时刻，暂停和下次调速从此处继续计时。
      const played = Math.max(0, now - keeper.startTime) * keeper.rate
      keeper.offsetSec = Math.min(keeper.duration, keeper.offsetSec + played)
      keeper.startTime = Math.max(now, keeper.startTime)
      const remaining = keeper.duration - keeper.offsetSec
      keeper.rate = (keeper.fragment.playbackRate ?? 1) * next
      keeper.source.playbackRate.value = keeper.rate
      cursor = keeper.startTime + remaining / keeper.rate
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
        cursor = Math.max(cursor, entry.startTime + (entry.duration - entry.offsetSec) / entry.rate)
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
    entry.source.onended = null
    try {
      entry.source.stop()
    } catch {
      // 尚未到点 / 已结束的源再 stop 会抛：换倍率是收口路径，不让它变成新错误
    }
    entry.source.disconnect?.()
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

  private startDecoded(fragment: FragmentSchedule, buffer: AudioBufferLike, offsetSec: number, gen: number): void {
    const context = this.ensureContext()
    if (context === null || gen !== this.generation) return
    const rate = (fragment.playbackRate ?? 1) * this.playbackRate
    const gapMs = this.lastFragment === null ? 0 : this.lastFragment.pauseAfterMs + fragment.pauseBeforeMs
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
      fragment,
      source,
      startTime: startAt,
      duration: buffer.duration,
      offsetSec,
      rate,
      timerCancel: null,
    }
    this.scheduled.add(entry)
    this.lastFragment = fragment
    // 续播从 offset 起：后一片要在**剩余时长**之后，而不是整片时长之后。
    this.nextStartSec = startAt + Math.max(0, buffer.duration - offsetSec) / rate
    source.onended = () => {
      this.sourceEnded(entry, gen)
    }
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
      const elapsed = Math.max(
        0,
        Math.min(entry.duration, (context.currentTime - entry.startTime) * entry.rate + entry.offsetSec),
      )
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
    entry.source.onended = null
    entry.source.disconnect?.()
    // 已播完的片不再被续播 / 重排引用：立刻放掉解码缓冲，别让整章 PCM 滞留到 32 格上限或下一次 stop。
    this.decoded.delete(entry.fragment.key)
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
      if (entry.startTime <= now && now < entry.startTime + (entry.duration - entry.offsetSec) / entry.rate) {
        return entry
      }
    }
    return null
  }

  private teardownNodes(): void {
    this.stopProgress()
    for (const entry of this.scheduled) {
      entry.timerCancel?.()
      entry.source.onended = null
      try {
        entry.source.stop()
      } catch {
        // 已结束的源再 stop 会抛 InvalidStateError：收口路径吞掉，别让一次停止变成新错误
      }
      entry.source.disconnect?.()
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
