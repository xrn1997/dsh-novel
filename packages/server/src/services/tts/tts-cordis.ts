import { randomUUID } from 'node:crypto'
import type { SpeechCapabilities, SpeechSynthesisService } from 'dsh-xiaomi-tts/host-api'
import { CORDIS_TTS_ENGINE_ID } from '@dsh-novel/shared/wire.js'
import type { TtsSourceProfile, TtsVoice } from '@dsh-novel/shared/wire.js'
import { countVoicesForLanguage, catalogVoice } from './voice-presets.js'
import { profileOf } from './profile.js'
import { guardSynthesis, SpeechConfigurationChanged } from './tts-cancel.js'
import type { NormalizedSpeechSynthesis } from './cordis-engine.js'

/**
 * 可选消费宿主 `speechSynthesis` 服务的适配器：把宿主契约翻成插件自有的 `NormalizedSpeechSynthesis`（住 `cordis-engine.ts`）。
 * 合成面只认归一形状；这份私有契约的翻译全在本文件，换服务/换契约不动合成链。本支的缓存键材料
 * `cordisCacheIdentity` 也住这里——它与字段映射同侧。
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

/** 服务 → 归一形状。`voices` 在归一化时读一次 `capabilities()`（本地读数，不发上游请求）；服务对象本身不被缓存——
 *  组合根 getter 每次重查并重新调用本函数。每一发都带取消位；`appliedRate` 报的是**这次真发出去的那档**（没发 voiceRate
 *  = 原速 1），补速算术归合成面。 */
export function normalizeSpeechSynthesis(svc: SpeechSynthesisService): NormalizedSpeechSynthesis {
  const caps = svc.capabilities()
  const voices = voicesOf(svc, caps)
  function optionsOf(req: Parameters<NormalizedSpeechSynthesis['synthesize']>[0]) {
    const live = svc.capabilities()
    const liveProvider = effectiveProviderId(svc, live)
    const liveProfile = cordisProfile({
      capabilities: live,
      effectiveProviderId: liveProvider,
    })
    const voice = effectiveVoiceOf(svc, live, req.voice)
    const voiceRate = voiceRateOf(svc, live, req.rate)
    const instruction = speechInstructionOf(liveProfile, req.instruction)
    // VoiceDesign 是能力闸：只有当前模型真的声明了 voiceDesign 才发；逐片流式从不填这一格。
    const voiceDesignPrompt = liveProfile.hasVoiceDesign ? req.voiceDesignPrompt : undefined
    return {
      ...(voice === undefined ? {} : { voice }),
      ...(voiceRate === undefined ? {} : { voiceRate }),
      ...(instruction === undefined ? {} : { speechInstruction: instruction }),
      ...(voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt }),
      ...(req.format === undefined ? {} : { format: req.format }),
    }
  }
  function bindOptions(
    options: ReturnType<typeof optionsOf>,
    fingerprint?: string,
  ): NormalizedSpeechSynthesis['synthesize'] {
    return async (req, opts) => {
      const audio = await guardSynthesis(opts?.signal, (signal) =>
        svc.synthesize({
          text: req.text,
          ...options,
          ...(fingerprint === undefined ? {} : { expectedConfigFingerprint: fingerprint }),
          signal,
        }),
      ).catch(rethrowSpeechError)
      return {
        data: audio.data,
        contentType: audio.contentType,
        appliedRate: options.voiceRate ?? 1,
      }
    }
  }
  const readiness = readinessOf(svc, caps)
  // 能力分档与音色表同一份读数（`capabilities()` 的这次快照）：分档不许与清单各说一套。
  const profile = cordisProfile({
    capabilities: caps,
    effectiveProviderId: effectiveProviderId(svc, caps),
  })
  const provider = effectiveProviderId(svc, caps)
  const model = effectiveModelId(caps, provider)
  return {
    ...readiness,
    ...(voices.length === 0 ? {} : { voices }),
    profile,
    provider,
    ...(model === undefined ? {} : { model }),
    ...(typeof svc.prepareSynthesis !== 'function'
      ? {}
      : {
          instance: svc,
          prepare(req: Parameters<NormalizedSpeechSynthesis['synthesize']>[0]) {
            const options = optionsOf(req)
            let snapshot: ReturnType<SpeechSynthesisService['prepareSynthesis']>
            try {
              snapshot = svc.prepareSynthesis(options)
            } catch (e) {
              return rethrowSpeechError(e)
            }
            let scope: string | undefined
            if (snapshot.provider.startsWith('external:')) {
              scope = externalScopes.get(svc) ?? randomUUID()
              externalScopes.set(svc, scope)
            }
            return {
              instance: svc,
              synthesize: bindOptions(options, snapshot.configFingerprint),
              identity: JSON.stringify(['snapshot', scope, snapshot.configFingerprint]),
            }
          },
        }),
    async synthesize(req, opts) {
      return bindOptions(optionsOf(req))(req, opts)
    },
  }
}
