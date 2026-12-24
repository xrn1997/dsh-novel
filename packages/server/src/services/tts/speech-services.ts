import type { default as TextToSpeech, SynthesisFailureCode } from '@deepseek-ai/dsh-text-to-speech'
import { HOST_TTS_SERVICE_ID } from '@dsh-novel/shared/wire.js'
import type { HostSpeechHealth } from '@dsh-novel/shared/wire.js'
import { TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import { wavBytesOf } from './drama-audio.js'
import { profileOf } from './profile.js'
import { abortReasonOf, guardSynthesis } from './tts-cancel.js'
import { assertAudioContentType } from './tts-request.js'
import type { SpeechEngine } from './speech-registry.js'
import type { TtsSynthesisPlan } from './tts.js'
import { catalogVoice, voiceScope, countVoicesForLanguage } from './voice-presets.js'

export type ServiceReader = (name: 'textToSpeech' | 'speechSynthesis') => unknown

function throwUnavailable(reason: string): never {
  throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', reason)
}
function throwInvalidAudio(): never {
  throw new TtsSynthesisError('TTS_BAD_RESPONSE', '朗读音频为空、格式无效或超过大小上限')
}
function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReasonOf(signal)
}
const FAILURE_CLASS_ENTRIES = {
  'sign-in-required': { code: 'TTS_ENGINE_UNAVAILABLE', summary: '宿主语音供应商需要重新登录' },
  'api-key-invalid': { code: 'TTS_ENGINE_UNAVAILABLE', summary: '宿主语音供应商 API Key 无效' },
  'quota-exceeded': { code: 'TTS_ENGINE_UNAVAILABLE', summary: '宿主语音供应商额度或余额已用尽' },
  'service-unavailable': { code: 'TTS_ENGINE_UNAVAILABLE', summary: '宿主语音供应商暂不可用' },
  'rate-limited': { code: 'TTS_UPSTREAM', summary: '宿主语音供应商触发限流，请稍后重试' },
  timeout: { code: 'TTS_UPSTREAM', summary: '宿主语音供应商合成超时' },
  'text-rejected': { code: 'TTS_UPSTREAM', summary: '宿主语音供应商拒收当前文本' },
  'service-error': { code: 'TTS_UPSTREAM', summary: '宿主语音供应商合成失败' },
} as const satisfies Record<
  SynthesisFailureCode,
  { readonly code: 'TTS_ENGINE_UNAVAILABLE' | 'TTS_UPSTREAM'; readonly summary: string }
>
const FAILURE_CLASS = new Map<
  string,
  { readonly code: 'TTS_ENGINE_UNAVAILABLE' | 'TTS_UPSTREAM'; readonly summary: string }
>(Object.entries(FAILURE_CLASS_ENTRIES))

function speechSynthesisErrorOf(e: unknown): TtsSynthesisError {
  if (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string') {
    const rawCode = e.code
    const entry = FAILURE_CLASS.get(rawCode)
    if (entry !== undefined) {
      const detail = messageOf(e).trim()
      const suffix = detail === '' || detail === rawCode ? '' : `：${detail}`
      return new TtsSynthesisError(entry.code, `${entry.summary}（${rawCode}）${suffix}`)
    }
  }
  return new TtsSynthesisError('TTS_UPSTREAM', messageOf(e))
}

function plan(
  identity: unknown[],
  limit: number,
  run: (signal: AbortSignal) => Promise<{ bytes: Buffer; type: string }>,
): TtsSynthesisPlan {
  return {
    identity: JSON.stringify(identity),
    async produce(signal) {
      try {
        const { bytes, type } = await guardSynthesis(signal, run)
        if (bytes.length > limit) throwInvalidAudio()
        return { bytes, mediaType: assertAudioContentType(bytes, type), appliedRate: 1 }
      } catch (e) {
        checkAborted(signal)
        if (e instanceof TtsSynthesisError) throw e
        throw speechSynthesisErrorOf(e)
      }
    },
  }
}

function pcm(data: Buffer, sampleRate: number, channels = 1) {
  const blockAlign = channels * 2
  if (
    !Number.isInteger(sampleRate) ||
    sampleRate < 1 ||
    sampleRate > 384000 ||
    ![1, 2].includes(channels) ||
    !data.length ||
    data.length % blockAlign !== 0
  )
    throwInvalidAudio()
  return { bytes: wavBytesOf({ channels, sampleRate, bitsPerSample: 16, blockAlign }, data), type: 'audio/wav' }
}

// 宿主只允许使用当前选中的供应商。按 UTF-16 上限分段，整段成功后才封装单声道 PCM。
type HostService = Pick<TextToSpeech, 'resolve' | 'synthesize' | 'snapshot'>
type HostProvider = ReturnType<HostService['snapshot']>['providers'][number]

/** 「这一源此刻不能合成」的具名理由：需登录 / 配置坏了 / 音频格式不支持 / 没有字数上限是四种修法，
 *  `healthReason` 只留原因码或短诊断原文（交给客户端文案包外层），`detail` 带可读中文供 `plan()` 抛错。 */
function unreadyOf(provider: HostProvider): { healthReason?: string; detail: string } | null {
  // 宿主类型只声明三态；按 `unknown` 读，收的是「未来宿主回了别的阶段」这个运行时事实，
  // 而不是拿类型当保证——读不出来的阶段宁可具名拒绝，也不当成就绪。
  const availability: unknown = provider.availability
  const record = (availability !== null && typeof availability === 'object' ? availability : {}) as {
    phase?: unknown
    reason?: unknown
    message?: unknown
  }
  if (record.phase === 'unavailable') {
    const code = String(record.reason)
    return {
      healthReason: code,
      detail: `宿主语音供应商未就绪（${code}）：需在宿主设置里完成登录或配置凭据`,
    }
  }
  if (record.phase === 'failed') {
    const msg = String(record.message)
    return {
      healthReason: msg,
      detail: `宿主语音供应商配置不可用：${msg}`,
    }
  }
  if (record.phase === undefined) {
    return { detail: '宿主语音供应商未声明可用性' }
  }
  if (record.phase !== 'ready') {
    const phase = typeof record.phase === 'string' ? record.phase : undefined
    return {
      ...(phase === undefined ? {} : { healthReason: phase }),
      detail: `宿主语音供应商未就绪（${phase ?? '未知'}）`,
    }
  }
  // 宿主类型现在只声明 pcm-s16le；按 `unknown` 读的理由同上——pcm() 拼不出别的格式，宁可具名拒绝。
  const encoding: unknown = provider.audio.encoding
  if (encoding !== 'pcm-s16le') {
    const reason = `unsupported-encoding:${String(encoding)}`
    return {
      healthReason: reason,
      detail: `宿主语音供应商的音频格式不支持（${reason}）：需 pcm-s16le 才能无损拼接`,
    }
  }
  if (!(provider.maxCharacters > 0)) {
    const reason = 'invalid-max-characters'
    return {
      healthReason: reason,
      detail: `宿主语音供应商未声明单次字数上限（${reason}）`,
    }
  }
  return null
}

/** 缺席与未就绪也是**可解析的源**：健康读数随引擎一起交出去，清单、起播与合成各取一格，
 *  不在这一层把三种修法折成同一句失败（`ADR-0083`）。 */
function stalledEngine(health: HostSpeechHealth, reason: string): SpeechEngine {
  return {
    health,
    scope: HOST_TTS_SERVICE_ID,
    source: { id: HOST_TTS_SERVICE_ID, kind: 'service' },
    plan() {
      throw new TtsSynthesisError(health.state === 'absent' ? 'TTS_ENGINE_MISSING' : 'TTS_ENGINE_UNAVAILABLE', reason)
    },
  }
}

function hostEngine(service: HostService): SpeechEngine {
  const { providers, selected } = service.snapshot()
  const provider = providers.find((p) => p.id === selected)
  if (!provider)
    return stalledEngine(
      selected ? { state: 'not-ready', reason: selected } : { state: 'not-ready' },
      `宿主未选定可用的语音供应商：${selected}`,
    )
  const unready = unreadyOf(provider)
  if (unready !== null) {
    return stalledEngine(
      {
        state: 'not-ready',
        ...(unready.healthReason === undefined ? {} : { reason: unready.healthReason }),
      },
      unready.detail,
    )
  }
  const voices = provider.voices.map((id) => ({ id, name: id }))
  const castingVoices = voices.map((voice) => catalogVoice(selected, voice))
  return {
    health: { state: 'ready' },
    scope: voiceScope(HOST_TTS_SERVICE_ID, selected),
    source: {
      id: HOST_TTS_SERVICE_ID,
      kind: 'service',
      voices,
      profile: profileOf({ kind: 'service', voiceCount: countVoicesForLanguage(castingVoices, 'zh') }),
    },
    castingVoices,
    plan(req, limit) {
      // 宿主只认自己目录里的音色；目录换过之后存档里的旧 id 必须退回供应商缺省，否则 `resolve` 在这里抛普通
      // Error，合成面认不出种类就只能按 500 报，旁白兜底也跟着失效。
      const voice = req.voice !== undefined && provider.voices.includes(req.voice) ? req.voice : provider.voice
      let specs: ReturnType<TextToSpeech['resolve']>[]
      try {
        specs = []
        for (let start = 0; start < req.text.length; ) {
          let end = Math.min(req.text.length, start + provider.maxCharacters)
          if (end < req.text.length && /[\uD800-\uDBFF]/.test(req.text.charAt(end - 1))) end--
          if (end <= start) throwUnavailable('宿主语音单次字数上限过小')
          const spec = service.resolve({ text: req.text.slice(start, end), voice })
          if (spec.provider.info.id !== selected) throwUnavailable('宿主语音供应商已变化')
          specs.push(spec)
          start = end
        }
      } catch (e) {
        // 计划期的宿主读数失败也只算这一源不可用：落成 500 会让一段失败冒充服务端故障，降级链也随之断掉。
        if (e instanceof TtsSynthesisError) throw e
        throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', `宿主语音计划失败：${messageOf(e)}`)
      }
      const { sampleRate } = provider.audio
      return plan([selected, voice, sampleRate, provider.maxCharacters], limit, async (signal) => {
        let size = 0
        const chunks: Buffer[] = []
        for (const spec of specs) {
          checkAborted(signal)
          const before = size
          for await (const chunk of service.synthesize(spec, signal)) {
            checkAborted(signal)
            size += chunk.byteLength
            if (size + 44 > limit) throwInvalidAudio()
            if (chunk.length) chunks.push(Buffer.from(chunk))
          }
          if (size === before || size % 2) throwInvalidAudio()
        }
        return pcm(Buffer.concat(chunks, size), sampleRate)
      })
    },
  }
}

export function readSpeechEngine(read: ServiceReader, signal?: AbortSignal): SpeechEngine {
  try {
    checkAborted(signal)
    const service = read('textToSpeech')
    if (service == null) return stalledEngine({ state: 'absent' }, '朗读服务缺席：' + HOST_TTS_SERVICE_ID)
    return hostEngine(service as HostService)
  } catch (e) {
    checkAborted(signal)
    if (e instanceof TtsSynthesisError) throw e
    // 可选服务的读数失败只影响这一源，且「读不出」不等于「不在场」——按未就绪报（`ADR-0083`）。
    const raw = messageOf(e).trim()
    log.warn('朗读服务读数失败', HOST_TTS_SERVICE_ID, raw)
    return stalledEngine(
      raw === '' ? { state: 'not-ready' } : { state: 'not-ready', reason: raw },
      `朗读服务读数失败（${HOST_TTS_SERVICE_ID}）${raw === '' ? '' : `：${raw}`}`,
    )
  }
}
