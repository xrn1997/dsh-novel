import { randomUUID } from 'node:crypto'
import type {
  SpeechAudio,
  SpeechCapabilities,
  SpeechSynthesisOptions,
  SpeechSynthesisService,
} from 'dsh-xiaomi-tts/host-api'
import { CORDIS_TTS_ENGINE_ID } from '@dsh-novel/shared/wire.js'
import type { HostSpeechHealth, SynthesisRequest, TtsSourceProfile, TtsVoice } from '@dsh-novel/shared/wire.js'
import { TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import { abortReasonOf, guardSynthesis } from './tts-cancel.js'
import { assertAudioContentType } from './tts-request.js'
import { countVoicesForLanguage, catalogVoice, voiceScope } from './voice-presets.js'
import { profileOf } from './profile.js'
import { SpeechConfigurationChanged } from './tts-cancel.js'
import type { SpeechEngine } from './speech-registry.js'
import type { TtsSynthesisPlan } from './tts.js'
import type { ServiceReader } from './speech-services.js'

/**
 * 可选消费宿主 `speechSynthesis` 服务的一跳适配器：宿主私有契约 → `SpeechEngine` 缝（目录 / 作用域 / 计划与合成）。
 * 源操作帧、三态健康读数、快照 LRU 与缓存身份都收在本文件；合成面只认 `SpeechEngine`，不再有中间归一形状。
 *
 * 边界：服务包的类型只经 type-only import 进来（devDependency）——运行时零依赖，服务缺席时插件照样装载
 * （`ctx.get` 返回 undefined 走缺席分支）。手抄一份窄镜像就是给同一契约造第二个主人，它变了不会有任何东西变红。
 *
 * 字段映射（以服务包 `SpeechRequest` 为准）：`text`→`text`；`voice`→`voice`（缺席 = 用服务保存的选择）；
 * `rate`→`voiceRate`：**只发当前有效供应商所选模型声明支持的那一档**——能力位为 false 或读不出 provider/模型时
 * 整字段缺席（不发 1 冒充），支持时按宿主契约夹到 0.5–2；`format` 不传（服务按配置给 WAV/MP3）；
 * `voiceDesignPrompt`→同名：**只有当前画像 `hasVoiceDesign === true` 才发**（整章导出的唯一解锁点）；
 * `signal` 每次现造一只（见 `guardSynthesis`），调用方的取消位与本地死线汇成一条。
 */

/**
 * 宿主 `voiceRate` 的值域 0.5–2：出处是服务包的公开契约（`open-api.md` 与类型声明里的能力位）。**这是宿主契约的翻译侧**：
 * 插件语速 0.5–3 与它不是同一份域，`rate → voiceRate` 的夹取只住本文件，别在别处再夹一次。
 */
const HOST_VOICE_RATE = { min: 0.5, max: 2 } as const

/** **有效供应商**的唯一解读者：外部接管优先，回落到保存的内置配置（`currentProvider()` 才是「这次合成会交给谁」，
 *  `capabilities().provider` 只是保存值）。音色表、语速能力位、就绪态三格全按它取。方法是可选的，缺席才信 capabilities。 */
function effectiveProviderId(svc: SpeechSynthesisService, caps: SpeechCapabilities): string {
  return svc.currentProvider?.() ?? caps.provider
}

/**
 * capabilities 的哪一格是「音色表」：**有效供应商所选模型**的 voices。不 flatten 全体供应商：`synthesize` 不显式给
 * provider/model 时服务用的正是这份选择，列别的模型的音色会让用户选到发不出去的 id。所选模型不在清单里就照实没有
 * 音色表——缺席不是空表，UI 不渲染音色行。
 */
function voicesOf(svc: SpeechSynthesisService, caps: SpeechCapabilities): TtsVoice[] {
  const provider = caps.providers.find((p) => p.id === effectiveProviderId(svc, caps))
  if (provider === undefined) return []
  const model = provider.models.find((m) => m.id === provider.selectedModel)
  if (model === undefined) return []
  return model.voices.map((v) => ({
    id: v.id,
    name: v.name,
    ...(v.language === undefined ? {} : { language: v.language }),
    ...(v.gender === undefined ? {} : { gender: v.gender }),
    ...(v.ageGroup === undefined ? {} : { ageGroup: v.ageGroup }),
  }))
}

/** 这一源**此刻能不能合成**：读有效供应商那格的 `ready`（本地校验读数，不等于上游额度已验证）。读不出按不可用处理——
 *  源清单承诺「列出的都在此刻可用」；原因码原样带。 */
function readinessOf(
  svc: SpeechSynthesisService,
  caps: SpeechCapabilities,
): { ready: boolean; unavailableReason?: string } {
  const provider = caps.providers.find((p) => p.id === effectiveProviderId(svc, caps))
  if (provider === undefined) return { ready: false }
  return provider.ready
    ? { ready: true }
    : {
        ready: false,
        ...(provider.unavailableReason === undefined ? {} : { unavailableReason: provider.unavailableReason }),
      }
}

/**
 * 当前有效供应商所选模型是否接受服务端语速。有效供应商取**外部接管优先**（`currentProvider` 在宿主侧先看外部接管、再回
 * 保存配置；旧宿主没有这个方法，缺席才信 `capabilities().provider`）。能力位读不出按不支持处理——缺失不是「支持」。
 * 外部接管一律不支持：宿主契约把 `voiceRate` 归 `external-option-unsupported`，发过去只会让整条请求 400。
 */
function voiceRateSupported(svc: SpeechSynthesisService, caps: SpeechCapabilities): boolean {
  const providerId = effectiveProviderId(svc, caps)
  if (providerId.startsWith('external:')) return false
  const provider = caps.providers.find((p) => p.id === providerId)
  if (provider === undefined) return false
  const model = provider.models.find((m) => m.id === provider.selectedModel)
  return model?.voiceRate === true
}

/** `rate` → `voiceRate` 的唯一映射：不支持或缺 `rate` → 缺席（不是发 1——那会把插件缺省语速冒充成用户指定的参数）；
 *  支持才发并在宿主值域上夹取——插件滑杆 0.5–3 是用户可选的域，夹到边界比整段失败更接近意图。 */
function voiceRateOf(
  svc: SpeechSynthesisService,
  caps: SpeechCapabilities,
  rate: number | undefined,
): number | undefined {
  if (rate === undefined || !voiceRateSupported(svc, caps)) return undefined
  return Math.min(HOST_VOICE_RATE.max, Math.max(HOST_VOICE_RATE.min, rate))
}

/**
 * 音色兜底守卫：非 `customVoice` 且当前模型已声明非空音色表时，只转发目录内存在的音色 id；
 * 目录外旧 id（常见于旧书切换供应商后的 `ShelfBook.listen.voice` 残留）丢弃并退回服务默认选择，
 * 避免上游按未知音色直接报 400。`customVoice: true` 或未声明音色表时原样透传。
 */
function effectiveVoiceOf(
  svc: SpeechSynthesisService,
  caps: SpeechCapabilities,
  voice: string | undefined,
): string | undefined {
  if (voice === undefined) return undefined
  const providerId = effectiveProviderId(svc, caps)
  if (providerId.startsWith('external:')) {
    const engineModels = caps.engine?.models ?? []
    const modelId = caps.engine?.selection?.model ?? effectiveModelId(caps, providerId)
    const extModel = engineModels.find((m) => m.id === modelId) ?? engineModels[0]
    const extVoices = extModel?.voices ?? []
    return extVoices.length === 0 || extVoices.some((v) => v.id === voice) ? voice : undefined
  }
  const provider = caps.providers.find((p) => p.id === providerId)
  const model = provider?.models.find((m) => m.id === provider.selectedModel)
  if (model === undefined || model.customVoice || model.voices.length === 0) return voice
  return model.voices.some((v) => v.id === voice) ? voice : undefined
}

/**
 * cordis 支的缓存键材料（`TtsSynthesisPlan.identity` 的那一位）。**键材料与 rate→voiceRate 映射同侧**：取的是映射的
 * 输入（原始音色与语速），服务换口径时这里必须跟着看。本支没有 URL，用服务身份串当哨兵顶上（它不可能是 http(s) 地址）。
 *
 * 键收**原始 rate + voice + instruction + model/provider + 服务身份，不掺 capabilities**：能力位是服务端此刻的能力，
 * 不是这次请求的内容；服务缺席时已缓存段仍必须命中（缓存先于 getter，`ADR-0077` 的半径）。代价是键可能比实际请求
 * 多算——多算只多占缓存、不改变正确性。键从 3 元扩到 6 元时，存量段缓存会整体 miss 一次，这是换键的正常代价。
 *
 * 取参数不取结果（`ADR-0069`）；headers 与本支无关，HTTP 支那一位同样不收 headers。
 */
export function cordisCacheIdentity(req: {
  voice?: string
  rate: number
  instruction?: string
  voiceDesignPrompt?: string
  format?: 'wav' | 'mp3'
  model?: string
  provider?: string
}): string {
  const base: unknown[] = [
    CORDIS_TTS_ENGINE_ID,
    req.voice ?? null,
    req.rate,
    req.instruction ?? null,
    req.model ?? null,
    req.provider ?? null,
  ]
  // 只有真带提示词的请求才追加这一格：不带提示词的请求键保持原样，不会因为这次扩展多出一格
  if (req.voiceDesignPrompt !== undefined) base.push(req.voiceDesignPrompt)
  // 容器格式进键：同一段文字要 WAV 与要 MP3 是两份不同字节，混用会让拼接读到另一种容器。
  if (req.format !== undefined) base.push(req.format)
  return JSON.stringify(base)
}

/** 有效供应商的所选模型 id：缓存身份里的 `model` 取它；读不出就缺席（不猜第一个模型）。 */
function effectiveModelId(caps: SpeechCapabilities, providerId: string): string | undefined {
  const provider = caps.providers.find((p) => p.id === providerId)
  return provider?.selectedModel ?? caps.engine?.selection?.model
}

/**
 * 语气指令的**唯一闸门**：`none` 永不发；`free` 原样发；`enum` 只发命中 `instructionEnumIds` 的 id。
 * 外部适配器对枚举外文本会整条 400，这层丢掉比让上游拒收更接近用户意图（不变量 7 的前置防线）。
 */
function speechInstructionOf(profile: TtsSourceProfile, instruction: string | undefined): string | undefined {
  if (instruction === undefined || instruction.trim() === '') return undefined
  if (profile.instructionKind === 'free') return instruction
  if (profile.instructionKind === 'enum') {
    return profile.instructionEnumIds?.includes(instruction) === true ? instruction : undefined
  }
  return undefined
}

/** cordis 支：有效供应商所选模型的能力位。找不到供应商/模型按 T0 兜底——缺读不是能力。 */
export function cordisProfile(input: {
  capabilities: SpeechCapabilities
  effectiveProviderId: string
  targetLang?: 'zh' | 'en'
}): TtsSourceProfile {
  const { capabilities, effectiveProviderId } = input
  const provider = capabilities.providers.find((p) => p.id === effectiveProviderId)
  const model = provider?.models.find((m) => m.id === provider.selectedModel)
  const voiceCountSameLang = countVoicesForLanguage(
    (model?.voices ?? []).map((v) => catalogVoice(effectiveProviderId, v)),
    input.targetLang ?? 'zh',
  )
  const external = effectiveProviderId.startsWith('external:')
  // 外部适配器的模型清单不在 providers[] 里，读 capabilities.engine：优先当前选中模型，其次本供应商所选模型，
  // 都没有时按首个声明模型——枚举位宁可按声明读，不许漏成自由文本。
  const engineModels = capabilities.engine?.models ?? []
  const extModel = external
    ? (engineModels.find((m) => m.id === (capabilities.engine?.selection?.model ?? model?.id)) ?? engineModels[0])
    : undefined
  const ids = extModel?.instructions?.map((x) => x.id)
  const instructions = ids?.length ? ids : model?.speechInstruction === true || extModel?.speechInstruction === true
  const hasVoiceDesign = model?.voiceDesign === true
  return profileOf({
    kind: 'service',
    voiceCount: voiceCountSameLang,
    instructions,
    hasVoiceDesign,
    hasAudioTags: model?.audioTags === true,
    hasServerRate: !external && model?.voiceRate === true,
  })
}

function rethrowSpeechError(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (error.code === 'speech-engine-changed') throw new SpeechConfigurationChanged()
    if (error.code === 'external-option-unsupported') throw new Error('不支持的朗读参数')
  }
  throw error
}

// 外部供应商的指纹仅在同一实例内可比较。
const externalScopes = new WeakMap<SpeechSynthesisService, string>()

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 宿主语音服务的一次读数：**缺席**（没装）与**在场但读不出**（装了却读不出自己的状态）是两件事（`ADR-0083`）。 */
type SpeechReadout =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'service'; service: SpeechSynthesisService; caps: SpeechCapabilities }

interface PreparedSnapshot {
  instance: SpeechSynthesisService
  synthesize: (
    req: SynthesisRequest,
    opts?: { signal?: AbortSignal },
  ) => Promise<{
    data: Buffer
    contentType?: string
    appliedRate: number
  }>
}

/**
 * 宿主 `cordis:speechSynthesis` 的一跳适配器：每次 `resolve()` 重查服务（中途卸装 → 本次缺席），
 * 一次读数只取一份 `capabilities()` 快照；快照 LRU 与外部供应商作用域住实例里，跨次合成复用。
 */
export class CordisSpeechEngine {
  private readonly read: ServiceReader | undefined
  private readonly snapshots = new Map<string, string>()
  private lastIdentity: { provider?: string; model?: string } = {}

  constructor(read: ServiceReader | undefined) {
    this.read = read
  }

  /** 解析本次源行：三态健康读数、作用域、音色表、能力画像与计划器同出一份 capabilities 快照。 */
  resolve(): SpeechEngine {
    const readout = this.speechReadout()
    const service = readout.kind === 'service' ? readout.service : undefined
    const caps = readout.kind === 'service' ? readout.caps : undefined
    const provider = service === undefined || caps === undefined ? undefined : effectiveProviderId(service, caps)
    const model = caps === undefined ? undefined : effectiveModelId(caps, provider ?? '')
    const voices = service === undefined || caps === undefined ? [] : voicesOf(service, caps)
    const readiness = service === undefined || caps === undefined ? { ready: false } : readinessOf(service, caps)
    const profile =
      service === undefined || caps === undefined
        ? undefined
        : cordisProfile({ capabilities: caps, effectiveProviderId: provider ?? '' })
    const health: HostSpeechHealth =
      readout.kind === 'absent'
        ? { state: 'absent' }
        : readout.kind === 'service' && readiness.ready
          ? { state: 'ready' }
          : {
              state: 'not-ready',
              ...(readout.kind === 'service' && readiness.unavailableReason !== undefined
                ? { reason: readiness.unavailableReason }
                : {}),
            }
    return {
      health,
      scope: voiceScope(CORDIS_TTS_ENGINE_ID, provider, model),
      source: {
        id: CORDIS_TTS_ENGINE_ID,
        kind: 'cordis',
        ...(profile === undefined ? {} : { profile }),
        ...(voices.length === 0 ? {} : { voices }),
      },
      castingVoices: voices.map((v) => catalogVoice(provider, v)),
      plan: (req) => this.planCordis(req, readout),
    }
  }

  /** 宿主语音服务的可选读数：读数抛错只算这一源未就绪（不冒充缺席，也不拖垮整个清单）。 */
  private speechReadout(): SpeechReadout {
    if (this.read === undefined) return { kind: 'absent' }
    try {
      const raw = this.read('speechSynthesis')
      if (raw === undefined || raw === null) return { kind: 'absent' }
      const service = raw as SpeechSynthesisService
      return { kind: 'service', service, caps: service.capabilities() }
    } catch (e) {
      log.warn('宿主朗读服务读数失败，本次按未就绪处理：', e)
      return { kind: 'unreadable' }
    }
  }

  /** 选项映射（唯一一处）：音色兜底、voiceRate 夹取、指令闸门、VoiceDesign 能力闸与格式。 */
  private optionsOf(
    svc: SpeechSynthesisService,
    caps: SpeechCapabilities,
    profile: TtsSourceProfile,
    req: {
      voice?: string
      rate?: number
      instruction?: string
      voiceDesignPrompt?: string
      format?: 'wav' | 'mp3'
    },
  ): SpeechSynthesisOptions {
    const voice = effectiveVoiceOf(svc, caps, req.voice)
    const voiceRate = voiceRateOf(svc, caps, req.rate)
    const instruction = speechInstructionOf(profile, req.instruction)
    const voiceDesignPrompt = profile.hasVoiceDesign ? req.voiceDesignPrompt : undefined
    return {
      ...(voice === undefined ? {} : { voice }),
      ...(voiceRate === undefined ? {} : { voiceRate }),
      ...(instruction === undefined ? {} : { speechInstruction: instruction }),
      ...(voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt }),
      ...(req.format === undefined ? {} : { format: req.format }),
    }
  }

  /** 在查缓存与合并请求之前解析有效配置：有快照能力时先取快照（消费一次性指纹），否则按 legacy 键。 */
  private planCordis(req: SynthesisRequest, readout: SpeechReadout): TtsSynthesisPlan {
    if (readout.kind === 'service') {
      const provider = effectiveProviderId(readout.service, readout.caps)
      const model = effectiveModelId(readout.caps, provider)
      this.lastIdentity = { provider, ...(model === undefined ? {} : { model }) }
    }
    const legacy = cordisCacheIdentity({ ...req, ...this.lastIdentity })
    if (
      readout.kind === 'service' &&
      readinessOf(readout.service, readout.caps).ready &&
      typeof readout.service.prepareSynthesis === 'function'
    ) {
      const service = readout.service
      const profile = cordisProfile({
        capabilities: readout.caps,
        effectiveProviderId: effectiveProviderId(service, readout.caps),
      })
      const options = this.optionsOf(service, readout.caps, profile, req)
      try {
        let snapshot: ReturnType<SpeechSynthesisService['prepareSynthesis']>
        try {
          snapshot = service.prepareSynthesis(options)
        } catch (e) {
          rethrowSpeechError(e)
        }
        let scope: string | undefined
        if (snapshot.provider.startsWith('external:')) {
          scope = externalScopes.get(service) ?? randomUUID()
          externalScopes.set(service, scope)
        }
        const identity = JSON.stringify(['snapshot', scope, snapshot.configFingerprint])
        this.snapshots.delete(legacy)
        if (this.snapshots.size >= 256) {
          const oldest = this.snapshots.keys().next()
          if (!oldest.done) this.snapshots.delete(oldest.value)
        }
        this.snapshots.set(legacy, identity)
        const prepared: PreparedSnapshot = {
          instance: service,
          synthesize: (innerReq, opts) =>
            this.synthesizeWith(service, options, innerReq, opts, snapshot.configFingerprint),
        }
        return { identity, produce: (signal) => this.synthesizeCordis(req, signal, prepared) }
      } catch (e) {
        if (e instanceof SpeechConfigurationChanged || e instanceof TtsSynthesisError) throw e
        throw new TtsSynthesisError('TTS_UPSTREAM', `朗读服务准备失败：${messageOf(e)}`)
      }
    }
    if (readout.kind === 'service' && readinessOf(readout.service, readout.caps).ready) this.snapshots.clear()
    const identity = this.snapshots.get(legacy) ?? legacy
    return { identity, produce: (signal) => this.synthesizeCordis(req, signal) }
  }

  private async synthesizeWith(
    svc: SpeechSynthesisService,
    options: SpeechSynthesisOptions,
    req: SynthesisRequest,
    opts: { signal?: AbortSignal } | undefined,
    expectedFingerprint?: string,
  ): Promise<{ data: Buffer; contentType?: string; appliedRate: number }> {
    const audio: SpeechAudio = await guardSynthesis(opts?.signal, (signal) =>
      svc.synthesize({
        text: req.text,
        ...options,
        ...(expectedFingerprint === undefined ? {} : { expectedConfigFingerprint: expectedFingerprint }),
        signal,
      }),
    ).catch((error: unknown) => {
      if (opts?.signal?.aborted === true) throw abortReasonOf(opts.signal)
      rethrowSpeechError(error)
    })
    // appliedRate = 服务端真发出去的那档（未发 voiceRate = 原速 1）。
    return { data: audio.data, contentType: audio.contentType, appliedRate: options.voiceRate ?? 1 }
  }

  /** 托管合成的唯一出口：produce 时重查宿主服务，缺席 / 不可读 / 未就绪各自具名；实例切换交回重规划；取消原样交回；其余包 TTS_UPSTREAM。 */
  private async synthesizeCordis(
    p: SynthesisRequest,
    signal: AbortSignal | undefined,
    prepared?: PreparedSnapshot,
  ): Promise<{ bytes: Buffer; mediaType: string; appliedRate: number }> {
    const readout = this.speechReadout()
    if (readout.kind === 'absent') {
      throw new TtsSynthesisError('TTS_ENGINE_MISSING', `朗读服务缺席：${CORDIS_TTS_ENGINE_ID}`)
    }
    if (readout.kind === 'unreadable') {
      throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', '宿主朗读服务读数失败，暂时不可用：到该插件里检查配置')
    }
    const service = readout.service
    const readiness = readinessOf(service, readout.caps)
    if (!readiness.ready) {
      const reason = readiness.unavailableReason
      throw new TtsSynthesisError(
        'TTS_ENGINE_UNAVAILABLE',
        `宿主朗读服务未就绪${reason === undefined ? '' : `（${reason}）`}：到该插件里配好供应商再来`,
      )
    }
    let result: { data: Buffer; contentType?: string; appliedRate: number }
    try {
      if (prepared !== undefined ? prepared.instance !== service : typeof service.prepareSynthesis === 'function') {
        throw new SpeechConfigurationChanged()
      }
      if (prepared === undefined) {
        const caps = readout.caps
        const profile = cordisProfile({
          capabilities: caps,
          effectiveProviderId: effectiveProviderId(service, caps),
        })
        const options = this.optionsOf(service, caps, profile, p)
        result = await this.synthesizeWith(service, options, p, { ...(signal === undefined ? {} : { signal }) })
      } else {
        result = await prepared.synthesize(p, { ...(signal === undefined ? {} : { signal }) })
      }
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
      appliedRate: result.appliedRate,
    }
  }
}
