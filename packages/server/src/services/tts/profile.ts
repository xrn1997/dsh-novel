import { createHash } from 'node:crypto'
import type { SpeechCapabilities } from 'dsh-xiaomi-tts/host-api'
import type { TtsEngineTier, TtsInstructionKind, TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import type { HttpTtsEngine } from '../types.js'
import { ruleCarriesSpeechRate, ruleCarriesSpeechVoice } from './tts-request.js'
import { countVoicesForLanguage } from './voice-presets.js'

/**
 * 能力分档：**闸门**。T0 只走单声整段；T1 才允许角色块切分与多音色；T2 才允许逐片语气指令。
 *
 * 唯一判据主人：所有输入都是**可读能力位**（宿主 capabilities / 订阅投影 / 静态常量），纯函数、不碰网络。
 * 三个最贵的红线：
 * ① `browser:local` **固定 T0**——系统语音再多也不能进 AudioContext 预排（无音频字节、段内切 voiceURI 会吞事件）；
 * ② VoiceDesign 无稳定音色 id（`voices: []`）→ T0，只进整章导出，不进逐片；
 * ③ 外部适配器（`external:*`）有 `instructions[]` 枚举时必须记 `enum` 并带 id 清单——传枚举外自由文本会 400；
 *    外部接管禁发 `voiceRate`，故 `hasServerRate` 恒 false（能力位为真也不许报）。
 *
 * `profileFingerprint` 进章计划缓存键：能力位变 → 指纹变，旧计划自然失效。
 */

export type ProfileInput =
  | { kind: 'builtin'; voiceCount?: number; targetLang?: 'zh' | 'en' }
  | { kind: 'browser'; voices?: readonly { id: string; name?: string }[]; targetLang?: 'zh' | 'en' }
  | { kind: 'http'; engine: Pick<HttpTtsEngine, 'url' | 'voices'>; targetLang?: 'zh' | 'en' }
  | { kind: 'cordis'; capabilities: SpeechCapabilities; effectiveProviderId: string; targetLang?: 'zh' | 'en' }

/** 指纹之外的画像体（`profileOf` 先算这半边，再把指纹盖上）。 */
type ProfileBody = Omit<TtsSourceProfile, 'profileFingerprint'>

/** 缺省朗读语种：本仓面向中文网文；显式传 `en` 的调用点自己负责。 */
const DEFAULT_TARGET_LANG = 'zh' as const

function langOf(input: { targetLang?: 'zh' | 'en' }): 'zh' | 'en' {
  return input.targetLang ?? DEFAULT_TARGET_LANG
}

/**
 * 稳定 JSON 序列化 → SHA-256 前 16 位 hex（64 bit）。字段顺序按数组写死（不赌对象键序），
 * 枚举清单排序拷贝（声明顺序不同但集合相同 → 同一份能力）；指纹只进缓存键，不承载语义。
 */
export function profileFingerprintOf(p: ProfileBody): string {
  const canonical = JSON.stringify([
    p.tier,
    p.voiceCountSameLang,
    p.instructionKind,
    [...(p.instructionEnumIds ?? [])].sort(),
    p.hasAudioTags,
    p.hasServerRate,
    p.hasVoiceDesign,
  ])
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

function baseOf(input: ProfileInput): ProfileBody {
  switch (input.kind) {
    case 'builtin':
      // 内置百度：一个缺省音色、模板不消费音色/语速以外的能力位；不改它的合成规则。
      return {
        tier: 'T0',
        voiceCountSameLang: input.voiceCount ?? 1,
        instructionKind: 'none',
        hasAudioTags: false,
        hasServerRate: false,
        hasVoiceDesign: false,
      }
    case 'browser': {
      // 固定 T0：浏览器直出没有音频字节，多音色也进不了逐片排期。
      const voices = input.voices ?? []
      return {
        tier: 'T0',
        voiceCountSameLang: countVoicesForLanguage(voices, langOf(input)),
        instructionKind: 'none',
        hasAudioTags: false,
        hasServerRate: false,
        hasVoiceDesign: false,
      }
    }
    case 'http': {
      const voiceCountSameLang = countVoicesForLanguage(input.engine.voices ?? [], langOf(input))
      return {
        tier: ruleCarriesSpeechVoice(input.engine) && voiceCountSameLang >= 2 ? 'T1' : 'T0',
        voiceCountSameLang,
        instructionKind: 'none',
        hasAudioTags: false,
        hasServerRate: ruleCarriesSpeechRate(input.engine),
        hasVoiceDesign: false,
      }
    }
    case 'cordis':
      return cordisBaseOf(input)
  }
}

/** cordis 支：有效供应商所选模型的能力位。找不到供应商/模型按 T0 兜底——缺读不是能力。 */
function cordisBaseOf(input: Extract<ProfileInput, { kind: 'cordis' }>): ProfileBody {
  const { capabilities, effectiveProviderId } = input
  const provider = capabilities.providers.find((p) => p.id === effectiveProviderId)
  const model = provider?.models.find((m) => m.id === provider.selectedModel)
  const voiceCountSameLang = countVoicesForLanguage(model?.voices ?? [], langOf(input))
  const external = effectiveProviderId.startsWith('external:')
  // 外部适配器的模型清单不在 providers[] 里，读 capabilities.engine：优先当前选中模型，其次本供应商所选模型，
  // 都没有时按首个声明模型——枚举位宁可按声明读，不许漏成自由文本。
  const engineModels = capabilities.engine?.models ?? []
  const extModel = external
    ? (engineModels.find((m) => m.id === (capabilities.engine?.selection?.model ?? model?.id)) ?? engineModels[0])
    : undefined
  let instructionKind: TtsInstructionKind = 'none'
  let instructionEnumIds: string[] | undefined
  if (external) {
    const ids = extModel?.instructions?.map((x) => x.id)
    if (ids !== undefined && ids.length > 0) {
      instructionKind = 'enum'
      instructionEnumIds = ids
    } else if (model?.speechInstruction === true || extModel?.speechInstruction === true) {
      instructionKind = 'free'
    }
  } else if (model?.speechInstruction === true) {
    instructionKind = 'free'
  }
  const hasVoiceDesign = model?.voiceDesign === true
  const supportsPerRequestVoice = voiceCountSameLang >= 2 && !(hasVoiceDesign && voiceCountSameLang === 0)
  let tier: TtsEngineTier = 'T0'
  if (!(hasVoiceDesign && voiceCountSameLang === 0) && supportsPerRequestVoice) {
    tier = instructionKind === 'none' ? 'T1' : 'T2'
  }
  return {
    tier,
    voiceCountSameLang,
    instructionKind,
    ...(instructionEnumIds === undefined ? {} : { instructionEnumIds }),
    hasAudioTags: model?.audioTags === true,
    // 外部接管一律不发 voiceRate（宿主契约 `external-option-unsupported`，发了整条 400）
    hasServerRate: !external && model?.voiceRate === true,
    hasVoiceDesign,
  }
}

/** 能力位 → 画像（含确定性指纹）。纯函数：同输入恒等，不读时钟、不读环境。 */
export function profileOf(input: ProfileInput): TtsSourceProfile {
  const body = baseOf(input)
  return { ...body, profileFingerprint: profileFingerprintOf(body) }
}
