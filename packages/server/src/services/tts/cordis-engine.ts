import { CORDIS_TTS_ENGINE_ID } from '@dsh-novel/shared/wire.js'
import type { SynthesisRequest, TtsVoice, TtsSourceProfile, HostSpeechHealth } from '@dsh-novel/shared/wire.js'
import { TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import { abortReasonOf, SpeechConfigurationChanged } from './tts-cancel.js'
import { cordisCacheIdentity } from './tts-cordis.js'
import { assertAudioContentType } from './tts-request.js'
import { catalogVoice, voiceScope } from './voice-presets.js'
import type { SpeechEngine } from './speech-registry.js'
import type { TtsSynthesisPlan } from './tts.js'
/**
 * 插件自有的语音合成归一形状：只认「文本 + 音色 + 语速 → 音频字节 + contentType」。适配器（cordis 服务的私有
 * 契约 → 这一份）住 `tts-cordis.ts`；本文件不 import 外部包，换服务/换契约只改适配器。
 */
export interface NormalizedSpeechSynthesis {
  instance?: object
  prepare?(req: Parameters<NormalizedSpeechSynthesis['synthesize']>[0]): PreparedSpeech
  /** 源声明的音色表；缺席 = 该源没有音色列表（UI 不渲染音色行） */
  voices?: TtsVoice[]
  /** 能力分档（`profileOf` 的产物）；缺席 = 未知（旧适配器/手写替身），消费方按 T0 处理。适配器在场时必带。 */
  profile?: TtsSourceProfile
  /** 有效供应商 id（缓存身份的一部分）：缺席 = 读不出，按 null 入键。 */
  provider?: string
  /** 有效供应商的所选模型 id（缓存身份的一部分）：缺席 = 读不出，按 null 入键。 */
  model?: string
  /** 此刻能不能合成（服务方对自己配置的本地校验读数）：为假时这一源不进清单，合成按 `TTS_ENGINE_UNAVAILABLE` 具名失败。 */
  ready: boolean
  /** 未就绪的原因码（服务方原话）；`ready` 为真或读数缺席时不带 */
  unavailableReason?: string
  /** `opts.signal` = 调用方的取消位：先经合并槽转交（同键在途只发一发上游，最后一员退场才中止），
   *  适配器再把这一发与自己的死线汇成一条交给服务，取消即终止上游。 */
  synthesize(
    req: {
      text: string
      voice?: string
      rate?: number
      /** 语气指令：适配器必须按 `profile.instructionKind` 决定发不发（enum 只发命中 id）。 */
      instruction?: string
      /** 角色声线提示词：只有 `profile.hasVoiceDesign` 的整章导出会填；逐片流式永远是缺席。 */
      voiceDesignPrompt?: string
      /** 容器格式：只有整章导出固定要 WAV 时会填；逐片流式缺席（沿用宿主默认）。 */
      format?: 'wav' | 'mp3'
    },
    opts?: { signal?: AbortSignal },
  ): Promise<{ data: Buffer; contentType?: string; appliedRate: number }>
}

interface PreparedSpeech {
  instance: object
  identity: string
  synthesize: NormalizedSpeechSynthesis['synthesize']
}

/** 宿主语音服务的一次读数：**缺席**（没装）与**在场但读不出**（装了却读不出自己的状态）是两件事，修法完全不同（`ADR-0083`）。后者按未就绪处理，不冒充缺席。 */
type SpeechReadout =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'service'; service: NormalizedSpeechSynthesis }

function messageOf(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
export class CordisEngine {
  private readonly read: () => NormalizedSpeechSynthesis | undefined
  private readonly snapshots = new Map<string, string>()
  private lastCordisIdentity: { provider?: string; model?: string } = {}
  constructor(read: () => NormalizedSpeechSynthesis | undefined) {
    this.read = read
  }
  resolve(): SpeechEngine {
    const readout = this.speechReadout()
    const service = readout.kind === 'service' ? readout.service : undefined
    const health: HostSpeechHealth =
      readout.kind === 'absent'
        ? { state: 'absent' }
        : service?.ready
          ? { state: 'ready' }
          : {
              state: 'not-ready',
              ...(service?.unavailableReason === undefined ? {} : { reason: service.unavailableReason }),
            }
    return {
      health,
      scope: voiceScope(CORDIS_TTS_ENGINE_ID, service?.provider, service?.model),
      source: {
        id: CORDIS_TTS_ENGINE_ID,
        kind: 'cordis',
        ...(service?.profile ? { profile: service.profile } : {}),
        ...(service?.voices ? { voices: service.voices } : {}),
      },
      castingVoices: (service?.voices ?? []).map((v) => catalogVoice(service?.provider, v)),
      plan: (p) => this.planCordis(p, readout),
    }
  }
  /** 宿主语音服务的可选读数。服务中途卸装是约定；读数本身抛错也只算**这一源**不可用——不能让一个可选服务的失败
   *  把内置 / 浏览器源的清单一起打成 500。但「读不出」不等于「不在场」，按未就绪报（`ADR-0083`）。 */
  private speechReadout(): SpeechReadout {
    try {
      const service = this.read()
      return service === undefined ? { kind: 'absent' } : { kind: 'service', service }
    } catch (e) {
      log.warn('宿主朗读服务读数失败，本次按未就绪处理：', e)
      return { kind: 'unreadable' }
    }
  }

  /** 在查缓存与合并在途请求之前解析有效配置。 */
  private planCordis(p: SynthesisRequest, readout: SpeechReadout): TtsSynthesisPlan {
    if (readout.kind === 'service') {
      this.lastCordisIdentity = {
        ...(readout.service.provider === undefined ? {} : { provider: readout.service.provider }),
        ...(readout.service.model === undefined ? {} : { model: readout.service.model }),
      }
    }
    const legacy = cordisCacheIdentity({ ...p, ...this.lastCordisIdentity })
    if (readout.kind === 'service' && readout.service.ready && readout.service.prepare) {
      try {
        const snapshot = readout.service.prepare(p)
        this.snapshots.delete(legacy)
        if (this.snapshots.size >= 256) {
          const oldest = this.snapshots.keys().next()
          if (!oldest.done) this.snapshots.delete(oldest.value)
        }
        this.snapshots.set(legacy, snapshot.identity)
        return { identity: snapshot.identity, produce: (signal) => this.synthesizeCordis(p, signal, snapshot) }
      } catch (e) {
        if (e instanceof SpeechConfigurationChanged || e instanceof TtsSynthesisError) throw e
        throw new TtsSynthesisError('TTS_UPSTREAM', `朗读服务准备失败：${messageOf(e)}`)
      }
    }
    if (readout.kind === 'service' && readout.service.ready) this.snapshots.clear()
    return {
      identity: this.snapshots.get(legacy) ?? legacy,
      produce: (signal) => this.synthesizeCordis(p, signal),
    }
  }

  /** cordis 支：getter 每次重查（中途卸装 → 本次缺席）；字节与 HTTP 响应过同一条「必须是音频」判据，共用同一份缓存。
   *  取消位交给适配器的 `guardSynthesis`，这一层只分流、不另造取消径。 */
  private async synthesizeCordis(
    p: SynthesisRequest,
    signal: AbortSignal | undefined,
    snapshot?: PreparedSpeech,
  ): Promise<{ bytes: Buffer; mediaType: string; appliedRate: number }> {
    const readout = this.speechReadout()
    if (readout.kind === 'absent') {
      throw new TtsSynthesisError('TTS_ENGINE_MISSING', `朗读服务缺席：${CORDIS_TTS_ENGINE_ID}`)
    }
    if (readout.kind === 'unreadable') {
      // 在场读不出：不是「没这个引擎」（400），是此刻不可用（503）——与未就绪同一档，不拿注定失败的上游请求当报错。
      throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', '宿主朗读服务读数失败，暂时不可用：到该插件里检查配置')
    }
    const service = readout.service
    if (!service.ready) {
      // 服务自报还没配好（缺密钥、音色不齐…）：先把原因码上屏，再谈合成——原因码原样带（服务方的稳定码）。
      const reason = service.unavailableReason
      throw new TtsSynthesisError(
        'TTS_ENGINE_UNAVAILABLE',
        `宿主朗读服务未就绪${reason === undefined ? '' : `（${reason}）`}：到该插件里配好供应商再来`,
      )
    }
    let result: { data: Buffer; contentType?: string; appliedRate: number }
    try {
      if (snapshot ? snapshot.instance !== service.instance : service.prepare !== undefined)
        throw new SpeechConfigurationChanged()
      result = await (snapshot ?? service).synthesize(
        {
          text: p.text,
          ...(p.voice === undefined ? {} : { voice: p.voice }),
          rate: p.rate,
          ...(p.instruction === undefined ? {} : { instruction: p.instruction }),
          ...(p.voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt: p.voiceDesignPrompt }),
          ...(p.format === undefined ? {} : { format: p.format }),
        },
        { ...(signal === undefined ? {} : { signal }) },
      )
    } catch (e) {
      if (e instanceof SpeechConfigurationChanged) throw e
      // 取消不是上游失败（`ADR-0082` 决定 5）：包成 TTS_UPSTREAM 会把一次作废记成引擎连败的证据。
      if (signal !== undefined && signal.aborted) throw abortReasonOf(signal)
      if (e instanceof TtsSynthesisError) throw e
      throw new TtsSynthesisError('TTS_UPSTREAM', `朗读服务合成失败：${messageOf(e)}`)
    }
    return {
      bytes: result.data,
      mediaType: assertAudioContentType(result.data, result.contentType ?? ''),
      // 适配器报「服务端真发出去的那一档」（没发 voiceRate = 原速 1）：差额由合成面按请求算
      appliedRate: result.appliedRate,
    }
  }
}
