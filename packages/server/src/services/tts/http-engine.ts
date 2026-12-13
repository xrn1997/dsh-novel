import { TTS_DEFAULTS, TTS_RESERVED_ID_PREFIX, type SynthesisRequest } from '@dsh-novel/shared/wire.js'
import type { FetchedPage } from '../http/fetcher.js'
import { TRUSTED_EGRESS } from '../http/egress.js'
import { TtsSynthesisError, redactOutboundError } from '../http/errors.js'
import { fetchInitOf, type RequestPlan } from '../http/request.js'
import type { HttpTtsEngine } from '../types.js'
import { readValue } from '../sources/value-source.js'
import { abortReasonOf } from './tts-cancel.js'
import { assertAudioContentType, planTtsRequest, ruleCarriesSpeechRate } from './tts-request.js'
import { profileOf } from './profile.js'
import type { SpeechEngine } from './speech-registry.js'
import type { TtsServiceDeps, TtsSynthesisPlan } from './tts.js'
/**
 * 内置朗读引擎（恰一条）：免鉴权的公开合成口（GET，`spd` 只用 1–7 整数档），不需要凭据；`builtin:` 前缀是
 * 身份的一部分——合成面按前缀从这张表取，不落注册表、不可编辑。
 *
 * 语速映射：`speakSpeed = rate * 10 - 5`（rate 1 → 5）。端点只有 7 档，这里把「rate 1 → spd 5」钉在中点：
 * 慢速半段（0.5–1）用满 1–5，快速半段（1–3）用 5–7，滑杆两端都有可听变化。
 *
 * **这一条没有音色表**（`voices` 缺席 → 界面不渲染音色行）：`per` 被端点整个忽略——实测同一段文本在
 * `per=0/1/3/4` 下返回逐字节相同的 mp3，而 `spd=1/5/7` 字节数各不相同。摆一张选了不改变任何事的音色表
 * 就是假控件：换缓存键、重发上游请求，出声却一模一样。要换音色请用浏览器本地语音或订阅引擎。
 */
export const BUILTIN_TTS_ENGINES: readonly HttpTtsEngine[] = [
  {
    id: TTS_DEFAULTS.engineId,
    name: '百度',
    url: 'https://fanyi.baidu.com/gettts?lan=zh&text={{java.encodeURI(speakText)}}&spd={{String(Math.min(7, Math.max(1, speakSpeed <= 5 ? 1 + Math.round((speakSpeed / 5) * 4) : 5 + Math.round((speakSpeed - 5) / 20 * 2))))}}&source=web',
    contentType: 'audio/mpeg',
  },
]

/**
 * 单段合成响应的字节上限（8 MiB）。**这个数是唯一主人**。上限必须在**读进内存之前**生效（`maxBytes` 在流上
 * 边读边计）：坏端点回大二进制时，先 `arrayBuffer()` 再判等于先付内存再拒绝。超限按上游失败（502）报，带上限值。
 */
export const TTS_AUDIO_MAX_BYTES = 8 * 1024 * 1024

/** HTTP TTS 出站的总时限：引擎排队 + 合成可能远慢于源抓取的 15s 缺省；上限仍由 `maxBytes`
 *  与播放层的取消 signal 兜住，这里只把「长尾合成」从误杀里救出来。 */
export const TTS_FETCH_TIMEOUT_MS = 120_000

export class HttpSpeechEngine {
  private readonly deps: Pick<TtsServiceDeps, 'fetcher' | 'jsTimeoutMs'>
  constructor(deps: Pick<TtsServiceDeps, 'fetcher' | 'jsTimeoutMs'>) {
    this.deps = deps
  }
  resolve(engine: HttpTtsEngine): SpeechEngine {
    const builtin = engine.id.startsWith(TTS_RESERVED_ID_PREFIX)
    return {
      scope: engine.id,
      source: {
        id: engine.id,
        kind: builtin ? 'builtin' : 'http',
        ...(builtin ? {} : { name: engine.name }),
        ...(engine.voices === undefined ? {} : { voices: engine.voices }),
        profile: profileOf(builtin ? { kind: 'builtin' } : { kind: 'http', engine }),
      },
      plan: (req, _limit, signal) => this.planHttp(engine, req, signal),
    }
  }

  /** HTTP 支的计划：请求求值一次，键材料（求值后的 method/url/body）与 produce 在同一处产出——命中时只读键材料，不再求值。 */
  private async planHttp(engine: HttpTtsEngine, p: SynthesisRequest, signal?: AbortSignal): Promise<TtsSynthesisPlan> {
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    const plan = await planTtsRequest(
      engine,
      { text: p.text, rate: p.rate, ...(p.voice === undefined ? {} : { voice: p.voice }) },
      { fetcher: this.deps.fetcher, jsTimeoutMs: readValue(this.deps.jsTimeoutMs) },
    )
    if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
    // 语速归谁：规则里写了 `speakSpeed` 就是引擎自己念的，这份字节记作「引擎应用了请求的那一档」；没写就是原速，
    // 记 1 并把整段倍率交给播放端——否则滑杆就是个假控件。
    const appliedRate = ruleCarriesSpeechRate(engine) ? p.rate : 1
    return {
      identity: JSON.stringify([plan.method, plan.url, plan.body ?? null]),
      produce: async (signal) => ({
        ...(await this.fetchHttp(engine, plan, signal)),
        appliedRate,
      }),
    }
  }

  /** HTTP 支出站：计划已求值，这里只发请求并校验「响应必须是音频」。 */
  private async fetchHttp(
    engine: HttpTtsEngine,
    plan: RequestPlan,
    signal: AbortSignal | undefined,
  ): Promise<{ bytes: Buffer; mediaType: string }> {
    let page: FetchedPage
    try {
      // 上限随请求下传而不是读回来再量：fetchPage 在流上边读边计，超限即取消连接。
      page = await this.deps.fetcher.fetchPage(plan.url, {
        ...fetchInitOf(plan),
        egress: TRUSTED_EGRESS,
        maxBytes: TTS_AUDIO_MAX_BYTES,
        timeoutMs: TTS_FETCH_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (e) {
      if (e instanceof TtsSynthesisError) throw e
      // 取消不是上游失败：抓取层在取消时抛的就是 `signal.reason`，按同一份类型纪律交回——连败计数与错误信封都不该把作废当「引擎坏了」的证据。
      if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
      // 请求失败属「上游」那一档：原始异常类型不外泄，原话带上——用户要看得到「HTTP 500」「请求超时」「响应超过上限」
      // 这类可行动的原因。地址除外：模板能把登录态求值进 URL，先经 `redactOutboundError` 摘掉，只留状态/超时/上限事实。
      // 引擎名用实体自己的 `name`；服务端错误原文一律中文、由 `describeError` 原样上屏，不另做投影。
      const reason = redactOutboundError(e, plan.url)
      throw new TtsSynthesisError(
        'TTS_UPSTREAM',
        `朗读引擎请求失败（${engine.name}）：${reason instanceof Error ? reason.message : String(reason)}`,
      )
    }
    return {
      bytes: page.raw,
      mediaType: assertAudioContentType(page.raw, page.contentType ?? '', engine.contentType),
    }
  }
}
