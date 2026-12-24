import { NARRATOR_ENTITY_ID } from '@dsh-novel/shared/wire.js'
import type {
  DirectorModelCatalog,
  SynthesisRequest,
  SynthesisReceipt,
  TtsSourcesView,
} from '@dsh-novel/shared/wire.js'
import type { FetchedPage, Fetcher } from '../http/fetcher.js'
import { decodeBody } from '../http/fetcher.js'
import { TRUSTED_EGRESS } from '../http/egress.js'
import { TtsEnginesDegradedError, TtsNotMountedError, TtsSynthesisError, redactOutboundError } from '../http/errors.js'
import { log } from '../http/log.js'
import type { ValueSource } from '../sources/value-source.js'
import { ttsCacheKey, type TtsAudioCache, type AudioResource } from './tts-cache.js'
import { abortReasonOf, SpeechConfigurationChanged } from './tts-cancel.js'
import type { TtsEngineRegistry } from './tts-engines.js'
import type { ServiceReader } from './speech-services.js'
import { SpeechRegistry } from './speech-registry.js'
export interface TtsServiceDeps {
  /** 段音频缓存：实例由装配处注入（数据根与容量上限是组合根的事实，与 `PageCache` 同一处装配）。 */
  cache: TtsAudioCache
  engines: TtsEngineRegistry
  fetcher: Fetcher
  jsTimeoutMs: ValueSource<number>
  /** cordis 服务读数：**每次用到时重查**（服务可能动态卸装）；缺席 = 该源当前不可用。 */
  readService?: ServiceReader
}

/**
 * 一次合成的计划：**identity 与 produce 同住一处**。identity 是缓存键「实际请求」那一位，由知道请求内容的那一支
 * 产出（HTTP 是求值后的 method/url/body，cordis 是服务身份 + 音色 + 语速；headers 不入键，`ADR-0069`）；produce
 * 才碰引擎出字节。分开手拼就会漂移——键说请求没变、produce 却发了别的请求。命中路径只读 identity、不执行 produce。
 */
export interface TtsSynthesisPlan {
  /** 缓存键的「实际请求」那一位（材料与产生它的请求在同侧产出） */
  identity: string
  /** 未命中才执行：出音频字节、mediaType 与 `appliedRate`（这份字节里引擎自己应用了多少语速，1 = 原速）。
   *  `signal` = 合并槽的取消位：等待方全员退场才中止，不替没人听的段落把整段念完。 */
  produce(signal: AbortSignal | undefined): Promise<{ bytes: Buffer; mediaType: string; appliedRate: number }>
}

/** 原始异常 → 可读消息（上游错误只借它的原话，不外泄它的类型） */
function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 播放端还要补的倍率 = 用户要的 ÷ 这份字节里引擎真做的那档（乘回去按千分位收浮点尾巴）。判据是**字节的应用量**，不是「第一次请求时的能力」：同一段字节会被不同倍率重放，补速必须跟着这次的请求走。 */
function residualOf(requested: number, applied: number): number {
  return Math.round((requested / applied) * 1000) / 1000
}

/** 降级日志里的原因截断：上游错误页可能很长，日志只留可行动的那一截。 */
const DEGRADED_REASON_LOG_MAX = 240

/**
 * 上游错误是否**可归因于单片参数**（音色 / 指令 / 模型）——不变量 7 的唯一判据。
 * 鉴权、额度、断网与 5xx 是整源不可用，降级重试只会白花钱；400/422 与明确的参数/音色/指令
 * 拒收才允许剥参重试。判据读 `TtsSynthesisError` 的 code 与消息，原始异常类型不外泄。
 */
function isDegradableSynthesisError(e: unknown): boolean {
  if (!(e instanceof TtsSynthesisError)) return false
  if (e.code === 'TTS_ENGINE_MISSING' || e.code === 'TTS_ENGINE_UNAVAILABLE' || e.code === 'TTS_BAD_RESPONSE') {
    return false
  }
  const msg = e.message.toLowerCase()
  if (/(^|\D)(401|403|429)(\D|$)/.test(msg)) return false
  // 5xx 是整源不可用，不是「这一片的参数被拒」；上游文案里带 voice / invalid 之类词也不许据此重试。
  if (/(^|\D)5\d\d(\D|$)/.test(msg)) return false
  if (
    /鉴权|额度|余额|限流|超时|quota|unauthenticated|unauthorized|forbidden|rate[- ]?limit|timeout|service-error|text-rejected/.test(
      msg,
    )
  )
    return false
  return (
    /(^|\D)(400|422)(\D|$)/.test(msg) || /voice|instruction|speaker|model|音色|指令|参数|不支持|not support/.test(msg)
  )
}

/** 请求里有没有角色音色（分片请求才带非旁白 speakerId；旁白 / 整段请求不带）。 */
function hasRoleVoice(p: SynthesisRequest): boolean {
  return p.speakerId !== undefined && p.speakerId !== NARRATOR_ENTITY_ID && p.voice !== undefined
}

/** 本次请求有没有可剥离的角色参数（无自定义音色且无指令时，降级重试与首发等价）。 */
function canDegrade(p: SynthesisRequest): boolean {
  const hasInstruction = p.instruction !== undefined && p.instruction.trim() !== ''
  const hasVoiceDesign = p.voiceDesignPrompt !== undefined && p.voiceDesignPrompt.trim() !== ''
  return (
    hasInstruction ||
    hasVoiceDesign ||
    hasRoleVoice(p) ||
    (p.fallbackVoice !== undefined && p.voice !== p.fallbackVoice)
  )
}

/** 在途合成槽（按缓存键合并并发请求）：所有等待方共用一发 `produce`，各自按自己的请求语速算补速，
 *  只有全部等待方都取消时才真正中止上游（单方取消只自己退场，`ADR-0082`）。 */
interface InFlightSynthesis {
  ctrl: AbortController
  waiters: number
  promise: Promise<{ key: string; appliedRate: number }>
}

export class TtsService {
  private readonly deps: TtsServiceDeps
  private readonly inFlight = new Map<string, InFlightSynthesis>()
  private readonly registry: SpeechRegistry
  constructor(deps: TtsServiceDeps) {
    this.registry = new SpeechRegistry(deps)
    this.deps = deps
  }

  /** 卸载收尾：先中止全部在途合并槽（等待方各自 reject），再等它们收口；之后不会再有迟到的写缓存。 */
  dispose(): Promise<void> {
    const jobs = [...this.inFlight.values()]
    this.inFlight.clear()
    for (const job of jobs) job.ctrl.abort(new Error('插件已卸载'))
    return Promise.allSettled(jobs.map((job) => job.promise)).then(() => undefined)
  }

  /** 引擎源清单 + 宿主朗读服务健康：管理面与播放器的引擎选择面同读这一份。 */
  sourcesView(): Promise<TtsSourcesView> {
    return this.registry.sourcesView()
  }

  /** 一个源此刻的目录、选角范围与画像：缺席 / 未就绪用具名错误报，不折成空目录。 */
  planningSource(engineId: string): ReturnType<SpeechRegistry['planningSource']> {
    return this.registry.planningSource(engineId)
  }

  /**
   * 合成一段：解析引擎 → 造计划 → 查缓存 → 命中即回执；未命中经 `coalescedProduce` 合并同键在途请求、出字节入缓存。失败只抛给调用方。
   * `opts.signal` 每一跳之前先问一次（已取消就一个请求都不发），并经合并槽下传给 produce——跳段 / 停止 / 断连靠它掐掉没人等的在途合成。
   */
  async synthesize(p: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt> {
    const signal = opts?.signal
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    try {
      return await this.synthesizeOnce(p, signal)
    } catch (firstErr) {
      // 不变量 7：只有「可剥离的单片参数」+「上游拒收这一类参数」才进入旁白兜底；
      // 取消、鉴权、额度、断网、5xx 与没有可剥前提的请求一律原样上抛。
      if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
      if (!canDegrade(p) || !isDegradableSynthesisError(firstErr)) throw firstErr
      const fallbackVoice = p.fallbackVoice
      // 降级要把**角色参数**剥干净：有旁白音色就切过去；没有旁白音色（用户没选）时省略 voice，
      // 让上游用它的缺省旁白音色——保留被拒的角色 voice 等于拿同一个参数再撞一次。
      const voice = fallbackVoice !== undefined ? fallbackVoice : hasRoleVoice(p) ? undefined : p.voice
      const retry: SynthesisRequest = {
        engineId: p.engineId,
        text: p.text,
        rate: p.rate,
        ...(voice === undefined ? {} : { voice }),
        ...(p.speakerId === undefined ? {} : { speakerId: p.speakerId }),
        ...(p.format === undefined ? {} : { format: p.format }),
      }
      const reason = messageOf(firstErr)
      log.warn(
        `朗读分片降级（speaker=${p.speakerId ?? '(未标注)'}，voice=${p.voice ?? '(缺省)'}）：` +
          (reason.length > DEGRADED_REASON_LOG_MAX ? `${reason.slice(0, DEGRADED_REASON_LOG_MAX)}…` : reason),
      )
      const receipt = await this.synthesizeOnce(retry, signal)
      const degraded = {
        reason,
        fellBackToNarrator: true,
        ...(fallbackVoice === undefined ? {} : { usedVoice: fallbackVoice }),
      }
      // 不把分片降级黄标写入共享缓存侧车，避免直调同一旁白参数时污染原本成功的缓存槽位。
      return { ...receipt, degraded }
    }
  }

  /** 一次「按给定请求」的合成：解析引擎 → 计划 → 缓存 → 合并 produce。降级重试复用这一条。 */
  private async synthesizeOnce(p: SynthesisRequest, signal: AbortSignal | undefined): Promise<SynthesisReceipt> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.synthesizeAttempt(p, signal)
      } catch (e) {
        if (signal?.aborted) throw abortReasonOf(signal)
        if (!(e instanceof SpeechConfigurationChanged)) throw e
        if (attempt > 0) throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', '宿主朗读配置连续变化，请稍后重试')
        // 重读服务并重新查缓存，不能在旧键下重试合成。
      }
    }
  }

  private async synthesizeAttempt(p: SynthesisRequest, signal: AbortSignal | undefined): Promise<SynthesisReceipt> {
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    const plan = await this.registry.plan(p, signal)
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    const key = ttsCacheKey({ engineId: p.engineId, request: plan.identity, text: p.text })
    // 命中只读侧车（`appliedRate` 是这份字节的事实）：打不开流，也不拿「引擎此刻能做什么」重算。
    const cached = await this.deps.cache.meta(key)
    // 补速按**这次请求**算，不按第一次写进侧车的那一格：模板不消费语速时键与 rate 无关，同一份字节会被不同倍率重放。
    if (cached !== null) {
      return {
        key,
        playbackRate: residualOf(p.rate, cached.appliedRate),
        ...(cached.degraded === undefined ? {} : { degraded: cached.degraded }),
      }
    }
    // 查缓存的窗口里被取消：磁盘上的字节是既定事实，但没必要再为一段没人听的内容发一次合成
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    const synthesized = await this.coalescedProduce(key, plan, signal)
    // 首合不另 pin：刚写入的条目按 mtime 本来就不参与本轮淘汰（ADR-0068）；pin 全量条目会让上限在 TTL 窗口内失效
    return { key: synthesized.key, playbackRate: residualOf(p.rate, synthesized.appliedRate) }
  }

  /** 按缓存键合并同键在途合成（预取与主播放撞车时只发一发上游）；只有所有等待方都退场才真正 abort 上游。 */
  private async coalescedProduce(
    key: string,
    plan: TtsSynthesisPlan,
    signal: AbortSignal | undefined,
  ): Promise<{ key: string; appliedRate: number }> {
    // 循环重查：多个新调用方同时等待旧槽收口且旧槽 reject 时，先醒来的一方已建好新槽，后醒来者必须合并加入而非覆盖。
    let job: InFlightSynthesis | undefined
    for (;;) {
      job = this.inFlight.get(key)
      if (job === undefined || !job.ctrl.signal.aborted) break
      // 上一轮已被所有等待方放弃：它可能仍在写缓存。等它收口，成功就复用同一份结果，失败才起第二轮；
      // 但新调用方自己的取消必须立刻生效——不能挂在旧槽收口上，也不把成功回执交给已取消的一方。
      const stale = job
      try {
        if (signal === undefined) return await stale.promise
        if (signal.aborted) throw abortReasonOf(signal)
        const caller = signal
        return await new Promise<{ key: string; appliedRate: number }>((resolve, reject) => {
          const onAbort = (): void => {
            reject(abortReasonOf(caller))
          }
          caller.addEventListener('abort', onAbort, { once: true })
          stale.promise.then(
            (value) => {
              caller.removeEventListener('abort', onAbort)
              resolve(value)
            },
            (error: unknown) => {
              caller.removeEventListener('abort', onAbort)
              reject(error instanceof Error ? error : new Error(String(error)))
            },
          )
        })
      } catch {
        if (signal?.aborted === true) throw abortReasonOf(signal)
        if (this.inFlight.get(key) === stale) this.inFlight.delete(key)
      }
    }
    if (job === undefined) {
      const ctrl = new AbortController()
      const promise = (async (): Promise<{ key: string; appliedRate: number }> => {
        const audio = await plan.produce(ctrl.signal)
        await this.deps.cache.put(key, audio.bytes, audio.mediaType, audio.appliedRate)
        return { key, appliedRate: audio.appliedRate }
      })()
      const created: InFlightSynthesis = { ctrl, waiters: 0, promise }
      this.inFlight.set(key, created)
      // 无人等的那一侧失败由等待方 race 各自接走：finally 会透传原拒绝，必须在末尾收口以免悬成未处理拒绝。
      void promise
        .finally(() => {
          if (this.inFlight.get(key) === created) this.inFlight.delete(key)
        })
        .catch(() => undefined)
      job = created
    }
    job.waiters += 1
    let released = false
    const release = (abortReason?: Error): void => {
      if (released) return
      released = true
      job.waiters -= 1
      // 只 abort 上游，条目留到 promise 真正收口再删：否则缓存写临界区会与新请求并发交错。
      if (job.waiters === 0 && abortReason !== undefined) job.ctrl.abort(abortReason)
    }
    if (signal === undefined) {
      try {
        return await job.promise
      } finally {
        release()
      }
    }
    let onAbort: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
      const abort = (): void => {
        const reason = abortReasonOf(signal)
        release(reason)
        reject(reason)
      }
      if (signal.aborted) {
        abort()
        return
      }
      onAbort = abort
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([job.promise, cancelled])
    } finally {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      release()
    }
  }

  /**
   * 音频读口（路由层凭合成回执的 key 取字节）；未知/非法 key → null（404，不是空音频）。
   *
   * pin 的生命周期就是这一次读取：打开前 pin、流结束 / 关闭 / 出错时释放。缓存命中时
   * `synthesize` 不再自己 pin（否则每次命中都把键续期满 TTL，淘汰永远轮不到它）；预排窗口
   * 由 `openAudio` 这一处引用计数保护，调用方取消（流被销毁）也会走 `close` 释放。
   */
  async openAudio(key: string): Promise<AudioResource | null> {
    const release = this.deps.cache.pin(key)
    let resource: AudioResource | null
    try {
      resource = await this.deps.cache.open(key)
    } catch (e) {
      release()
      throw e
    }
    if (resource === null) {
      release()
      return null
    }
    let finished = false
    const done = (): void => {
      if (finished) return
      finished = true
      release()
    }
    resource.stream.once('end', done)
    resource.stream.once('close', done)
    resource.stream.once('error', done)
    return resource
  }

  /**
   * 整段字节读口（整章有声剧导出用）：与 `openAudio` 同一份缓存，但把流读全。
   * 拼接必须拿到完整字节（格式头 + data 长度要一次算准），流式读口仍归 `openAudio`。
   */
  async readAudio(key: string): Promise<{ bytes: Buffer; mediaType: string } | null> {
    const resource = await this.openAudio(key)
    if (resource === null) return null
    const chunks: Uint8Array[] = []
    for await (const chunk of resource.stream as AsyncIterable<Uint8Array>) chunks.push(chunk)
    return { bytes: Buffer.concat(chunks), mediaType: resource.mediaType }
  }
}

/** 听书面装配产物：合成服务与引擎注册表成对交付。 */
export interface TtsParts {
  service: TtsService
  engines: TtsEngineRegistry
}

/** 订阅文本的大小上限（5 MiB）：订阅是「应当很小」的读口，超大响应按失败处理而不是吃满内存。 */
const TTS_SUBSCRIPTION_MAX_BYTES = 5 * 1024 * 1024

/** 订阅导入是 trusted 出站：允许比源抓取的 15s 缺省更慢，但仍要有界。 */
const TTS_SUBSCRIPTION_TIMEOUT_MS = 30_000

/** 听书面缺席的落点：503 Unavailable，不影响阅读面。 */
export function requireTtsParts(tts: TtsParts | null): TtsParts {
  if (tts === null) throw new TtsNotMountedError()
  return tts
}

/** 订阅动词的闸：判据只有注册表的 `degradedReason` 一处。 */
export function requireEnginesOf(tts: TtsParts | null): TtsEngineRegistry {
  const { engines } = requireTtsParts(tts)
  const reason = engines.degradedReason
  if (reason !== undefined) throw new TtsEnginesDegradedError(reason)
  return engines
}

/** 配置页的模型目录读面：宿主 llm 缺席时给出不可用的稳定形状。 */
export function directorModelsOf(
  reader: (() => Promise<DirectorModelCatalog>) | undefined,
): Promise<DirectorModelCatalog> {
  if (reader === undefined) return Promise.resolve({ available: false, providers: [], failedProviders: 0 })
  return reader()
}

/** 从 URL 拉取订阅 JSON 并导入朗读引擎（trusted 出站；错误里的落地地址先脱敏）。 */
export async function importTtsEnginesFromUrl(
  engines: TtsEngineRegistry,
  fetcher: Fetcher,
  url: string,
): Promise<import('@dsh-novel/shared/wire.js').TtsEngineImportReceipt> {
  let page: FetchedPage
  try {
    page = await fetcher.fetchPage(url, {
      maxBytes: TTS_SUBSCRIPTION_MAX_BYTES,
      egress: TRUSTED_EGRESS,
      timeoutMs: TTS_SUBSCRIPTION_TIMEOUT_MS,
    })
  } catch (e) {
    throw redactOutboundError(e, url)
  }
  let text: string
  try {
    text = decodeBody(page)
  } catch (e) {
    // 解码失败原话嵌的是落地地址（重定向后的那一跳），同样可能带订阅 token
    throw redactOutboundError(e, page.finalUrl)
  }
  return await engines.importJson(text)
}
