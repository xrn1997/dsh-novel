import { NARRATOR_ENTITY_ID, TTS_RATE } from '@dsh-novel/shared/wire.js'
import type {
  RemoveReceipt,
  SynthesisRequest,
  SynthesisReceipt,
  TtsEngineImportReceipt,
  TtsEngineInput,
  TtsEnginePublic,
  TtsSourcesView,
} from '@dsh-novel/shared/wire.js'
import { PLAY_UNIT_MAX } from '@dsh-novel/shared/chapter-text.js'
import type { FetchedPage, Fetcher } from '../http/fetcher.js'
import { decodeBody } from '../http/fetcher.js'
import { TRUSTED_EGRESS } from '../http/egress.js'
import { InvalidRequestError, TtsEnginesDegradedError, TtsSynthesisError, redactOutboundError } from '../http/errors.js'
import { log } from '../http/log.js'
import type { ValueSource } from '../sources/value-source.js'
import { ttsCacheKey, type TtsAudioCache, type AudioResource } from './tts-cache.js'
import { abortReasonOf, checkAborted, SpeechConfigurationChanged } from './tts-cancel.js'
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

/** 合成值域与引擎可用性无关。即使语音服务缺席，非法请求也应先报参数错误。 */
export function assertSynthesisRequest(p: SynthesisRequest): void {
  if (!Number.isFinite(p.rate) || p.rate < TTS_RATE.min || p.rate > TTS_RATE.max) {
    throw new InvalidRequestError(`朗读语速需为 ${TTS_RATE.min}–${TTS_RATE.max} 之间的有限数`)
  }
  if (p.text.trim() === '') throw new InvalidRequestError('朗读文本不能为空')
  if (Array.from(p.text).length > PLAY_UNIT_MAX) {
    throw new InvalidRequestError(`朗读文本超过单段上限 ${PLAY_UNIT_MAX} 字（播放单元按段切分）`)
  }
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
  private readonly shutdown = new AbortController()
  private readonly pending = new Set<Promise<SynthesisReceipt>>()
  private readonly registry: SpeechRegistry
  constructor(deps: TtsServiceDeps) {
    this.registry = new SpeechRegistry(deps)
    this.deps = deps
  }

  /** 封闸后不会再开新槽。等齐受理的请求和已无人等待、仍在收尾的合并槽（含已开始的写入）。 */
  async dispose(): Promise<void> {
    this.shutdown.abort(new Error('插件已卸载'))
    await Promise.allSettled([...this.pending, ...Array.from(this.inFlight.values(), (job) => job.promise)])
  }

  /** 引擎源清单 + 宿主朗读服务健康：管理面与播放器的引擎选择面同读这一份。 */
  sourcesView(): Promise<TtsSourcesView> {
    return this.registry.sourcesView()
  }

  /** 一个源此刻的目录、选角范围与画像：缺席 / 未就绪用具名错误报，不折成空目录。 */
  planningSource(engineId: string): ReturnType<SpeechRegistry['planningSource']> {
    return this.registry.planningSource(engineId)
  }

  /** 订阅动词的闸：判据只有注册表的 `degradedReason` 一处。 */
  private requireEngines(): TtsEngineRegistry {
    const reason = this.deps.engines.degradedReason
    if (reason !== undefined) throw new TtsEnginesDegradedError(reason)
    return this.deps.engines
  }

  /** 订阅引擎清单（公共投影已剥凭据）；注册表损坏时点明原因。 */
  listEngines(): TtsEnginePublic[] {
    return this.requireEngines().list()
  }

  importEngines(json: string): Promise<TtsEngineImportReceipt> {
    return this.requireEngines().importJson(json)
  }

  /** 从 URL 拉取订阅 JSON 并导入朗读引擎（trusted 出站；错误里的落地地址先脱敏）。 */
  async importEnginesFromUrl(url: string): Promise<TtsEngineImportReceipt> {
    const engines = this.requireEngines()
    let page: FetchedPage
    try {
      page = await this.deps.fetcher.fetchPage(url, {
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
    return engines.importJson(text)
  }

  putEngine(id: string, input: TtsEngineInput): Promise<TtsEnginePublic> {
    return this.requireEngines().put(id, input)
  }

  async removeEngine(id: string): Promise<RemoveReceipt> {
    return { removed: await this.requireEngines().remove(id) }
  }

  flushEngines(): Promise<void> {
    return this.deps.engines.flush()
  }

  disposeEngines(): Promise<void> {
    return this.deps.engines.dispose()
  }

  /**
   * 合成一段：值域门（语速 / 非空 / 单段上限）住服务入口，其余照旧：解析引擎 → 造计划 → 查缓存 → 命中即回执；
   * 未命中经 `coalescedProduce` 合并同键在途请求、出字节入缓存。失败只抛给调用方。
   * `opts.signal` 每一跳之前先问一次（已取消就一个请求都不发），并经合并槽下传给 produce——跳段 / 停止 / 断连靠它掐掉没人等的在途合成。
   */
  async synthesize(p: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt> {
    assertSynthesisRequest(p)
    const stop = this.shutdown.signal
    checkAborted(stop)
    const signal = opts?.signal === undefined ? stop : AbortSignal.any([stop, opts.signal])
    // 先登记再读服务，目录、缓存、换键重试与降级共享同一条取消信号。
    const task = Promise.resolve().then(() => this.synthesizeWithFallback(p, signal))
    this.pending.add(task)
    try {
      return await task
    } finally {
      this.pending.delete(task)
    }
  }

  private async synthesizeWithFallback(p: SynthesisRequest, signal: AbortSignal): Promise<SynthesisReceipt> {
    try {
      return await this.synthesizeOnce(p, signal)
    } catch (firstErr) {
      // 不变量 7：只有「可剥离的单片参数」+「上游拒收这一类参数」才进入旁白兜底；
      // 取消、鉴权、额度、断网、5xx 与没有可剥前提的请求一律原样上抛。
      checkAborted(signal)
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
  private async synthesizeOnce(p: SynthesisRequest, signal: AbortSignal): Promise<SynthesisReceipt> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.synthesizeAttempt(p, signal)
      } catch (e) {
        checkAborted(signal)
        if (!(e instanceof SpeechConfigurationChanged)) throw e
        if (attempt > 0) throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', '宿主朗读配置连续变化，请稍后重试')
        // 重读服务并重新查缓存，不能在旧键下重试合成。
      }
    }
  }

  private async synthesizeAttempt(p: SynthesisRequest, signal: AbortSignal): Promise<SynthesisReceipt> {
    checkAborted(signal)
    const plan = await this.registry.plan(p, signal)
    checkAborted(signal)
    const key = ttsCacheKey({ engineId: p.engineId, request: plan.identity, text: p.text })
    // 命中只读侧车（`appliedRate` 是这份字节的事实）：打不开流，也不拿「引擎此刻能做什么」重算。
    const cached = await this.deps.cache.meta(key)
    checkAborted(signal)
    // 补速按**这次请求**算，不按第一次写进侧车的那一格：模板不消费语速时键与 rate 无关，同一份字节会被不同倍率重放。
    if (cached !== null) {
      return {
        key,
        playbackRate: residualOf(p.rate, cached.appliedRate),
        ...(cached.degraded === undefined ? {} : { degraded: cached.degraded }),
      }
    }
    const synthesized = await this.coalescedProduce(key, plan, signal)
    // 首合不另 pin：刚写入的条目按 mtime 本来就不参与本轮淘汰（ADR-0068）；pin 全量条目会让上限在 TTL 窗口内失效
    return { key: synthesized.key, playbackRate: residualOf(p.rate, synthesized.appliedRate) }
  }

  /** 按缓存键合并同键在途合成（预取与主播放撞车时只发一发上游）；只有所有等待方都退场才真正 abort 上游。 */
  private async coalescedProduce(
    key: string,
    plan: TtsSynthesisPlan,
    signal: AbortSignal,
  ): Promise<{ key: string; appliedRate: number }> {
    // 旧槽可能仍在写缓存。成功就复用，失败才重查；先醒来者开槽，后醒来者合并。
    for (;;) {
      checkAborted(signal)
      const job = this.inFlight.get(key) ?? this.startProduction(key, plan)
      const stale = job.ctrl.signal.aborted
      try {
        return await this.waitForProduction(job, signal)
      } catch (error) {
        checkAborted(signal)
        if (!stale) throw error
      }
    }
  }

  private startProduction(key: string, plan: TtsSynthesisPlan): InFlightSynthesis {
    const ctrl = new AbortController()
    // 槽和首个等待方都登记后才发上游，卸载或末位等待方退出可同步中止。
    const promise = Promise.resolve()
      .then(async () => {
        checkAborted(ctrl.signal)
        const audio = await plan.produce(ctrl.signal)
        checkAborted(ctrl.signal) // 上游可能忽略取消；一旦进入 put 则等原子写收尾。
        await this.deps.cache.put(key, audio.bytes, audio.mediaType, audio.appliedRate)
        return { key, appliedRate: audio.appliedRate }
      })
      .finally(() => {
        this.inFlight.delete(key)
      })
    const job = { ctrl, waiters: 0, promise }
    this.inFlight.set(key, job)
    return job
  }

  private async waitForProduction(
    job: InFlightSynthesis,
    signal: AbortSignal,
  ): Promise<{ key: string; appliedRate: number }> {
    job.waiters += 1
    let released = false
    const release = (abortReason?: Error): void => {
      if (released) return
      released = true
      job.waiters -= 1
      // 只 abort 上游，条目留到 promise 真正收口再删：否则缓存写临界区会与新请求并发交错。
      if (job.waiters === 0 && abortReason !== undefined) job.ctrl.abort(abortReason)
    }
    const cancelled = Promise.withResolvers<never>()
    const onAbort = (): void => {
      const reason = abortReasonOf(signal)
      release(reason)
      cancelled.reject(reason)
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([job.promise, cancelled.promise])
    } finally {
      signal.removeEventListener('abort', onAbort)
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

/** 订阅文本的大小上限（5 MiB）：订阅是「应当很小」的读口，超大响应按失败处理而不是吃满内存。 */
const TTS_SUBSCRIPTION_MAX_BYTES = 5 * 1024 * 1024

/** 订阅导入是 trusted 出站：允许比源抓取的 15s 缺省更慢，但仍要有界。 */
const TTS_SUBSCRIPTION_TIMEOUT_MS = 30_000
