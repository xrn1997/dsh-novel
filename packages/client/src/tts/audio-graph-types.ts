import { ttsAudioUrl } from '@dsh-novel/shared/wire.js'
/** WebAudio 分片播放图的窄镜像、分片形状与可注入默认实现。 */
// ── AudioContext / Audio 的窄镜像（只收本层真正消费的面）────────────────────

export interface AudioBufferLike {
  readonly duration: number
}

export interface AudioParamLike {
  value: number
}

export interface AudioNodeLike {
  connect(dest: AudioNodeLike): void
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike
}

export interface AudioBufferSourceLike extends AudioNodeLike {
  buffer: AudioBufferLike | null
  readonly playbackRate: AudioParamLike
  onended: (() => void) | null
  start(when?: number, offset?: number): void
  stop(when?: number): void
  /** 收口路径断开与 master 的连接；测试桩可缺席（语义上等价于节点自然断开）。 */
  disconnect?(): void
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

export interface ScheduledEntry {
  fragment: FragmentSchedule
  source: AudioBufferSourceLike
  startTime: number
  duration: number
  offsetSec: number
  /** 本片起播时的有效倍率（片回执倍率 × 当前实时倍率缩放）。 */
  rate: number
  timerCancel: (() => void) | null
}

export interface PausedPosition {
  fragmentIndex: number
  offsetSec: number
}

/** 进度轮询窗口：与旧 `<audio>` 的 timeupdate 同量级，不按帧推 store。 */
export const PROGRESS_TICK_MS = 250

/** 单片取字节 / 解码的超时：悬挂请求只把那一片交给兜底，不许卡死整章排期与章末推进。 */
export const AUDIO_LOAD_TIMEOUT_MS = 15_000
export const AUDIO_DECODE_TIMEOUT_MS = 15_000

/** 进程内已解码 AudioBuffer 的容量上限：跨章 `stop()` 全清，章内有界 LRU 防长章 OOM。 */
export const MAX_DECODED_BUFFERS = 32

export function defaultAfter(ms: number, cb: () => void): () => void {
  const handle = setTimeout(cb, ms)
  return () => {
    clearTimeout(handle)
  }
}

export function defaultLoadAudio(key: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  return fetch(ttsAudioUrl(key), signal === undefined ? undefined : { signal }).then(async (response) => {
    if (!response.ok) throw new Error(`audio fetch failed (HTTP ${response.status})`)
    return response.arrayBuffer()
  })
}

/** 给一个 Promise 加超时；到点先触发 `onTimeout`（通常是 abort 底层请求），再拒绝。 */
export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`audio timeout (${ms}ms)`))
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

export function defaultContext(): AudioContextLike | null {
  // DOM 的 lib 声明把 AudioContext 写成恒在场；运行时（旧浏览器 / 非浏览器宿主）可以真的没有。
  const Ctor = (globalThis as { AudioContext?: new () => unknown }).AudioContext
  if (Ctor === undefined) return null
  try {
    return new Ctor() as AudioContextLike
  } catch {
    return null
  }
}
