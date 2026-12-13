import { createHash } from 'node:crypto'
import type { TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import type { HttpTtsEngine } from '../types.js'
import { ruleCarriesSpeechRate, ruleCarriesSpeechVoice } from './tts-request.js'
import { countVoicesForLanguage } from './voice-presets.js'

/**
 * 能力分档：**闸门**。T0 只走单声整段；T1 才允许角色块切分与多音色；T2 才允许逐片语气指令。
 *
 * 唯一判据主人：所有输入都是**可读能力位**（各适配器的归一能力位 / 订阅投影 / 静态常量），纯函数、不碰网络。
 * 能力边界：
 * - `browser:local` **固定 T0**——系统语音再多也不能进 AudioContext 预排（无音频字节、段内切 voiceURI 会吞事件）；
 * - VoiceDesign 无稳定音色 id（`voices: []`）→ T0，只进整章导出，不进逐片。
 *
 * `profileFingerprint` 进章计划缓存键：能力位变 → 指纹变，旧计划自然失效。
 */

export type ProfileInput =
  | {
      kind: 'service'
      voiceCount: number
      instructions?: boolean | readonly string[]
      hasVoiceDesign?: boolean
      hasAudioTags?: boolean
      hasServerRate?: boolean
    }
  | { kind: 'builtin'; voiceCount?: number; targetLang?: 'zh' | 'en' }
  | { kind: 'browser'; voices?: readonly { id: string; name?: string }[]; targetLang?: 'zh' | 'en' }
  | { kind: 'http'; engine: Pick<HttpTtsEngine, 'url' | 'voices'>; targetLang?: 'zh' | 'en' }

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
    case 'service': {
      const ids = typeof input.instructions === 'object' ? input.instructions : undefined
      const instructionKind = ids?.length ? 'enum' : input.instructions === true ? 'free' : 'none'
      return {
        tier: input.voiceCount < 2 ? 'T0' : instructionKind === 'none' ? 'T1' : 'T2',
        voiceCountSameLang: input.voiceCount,
        instructionKind,
        ...(ids?.length ? { instructionEnumIds: [...ids] } : {}),
        hasAudioTags: input.hasAudioTags ?? false,
        hasServerRate: input.hasServerRate ?? false,
        hasVoiceDesign: input.hasVoiceDesign ?? false,
      }
    }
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
  }
}

/** 能力位 → 画像（含确定性指纹）。纯函数：同输入恒等，不读时钟、不读环境。 */
export function profileOf(input: ProfileInput): TtsSourceProfile {
  const body = baseOf(input)
  return { ...body, profileFingerprint: profileFingerprintOf(body) }
}
