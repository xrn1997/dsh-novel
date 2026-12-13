import { describe, expect, it } from 'vitest'
import type {
  ExternalSpeechModel,
  SpeechCapabilities,
  SpeechEngineState,
  SpeechModelCapabilities,
  SpeechProviderCapabilities,
  SpeechProviderId,
} from 'dsh-xiaomi-tts/host-api'
import { profileFingerprintOf, profileOf } from '@dsh-novel/server/services/tts/profile.js'
import type { TtsSourceProfile } from '@dsh-novel/shared/wire.js'

/**
 * 能力分档的假体穷举。分档是**闸门**：T0 不许出角色块、T2 才允许逐片指令；判据全在可读能力位上，
 * 不碰网络也不碰宿主服务实例。九个假体各自钉一条来路（内置 / 浏览器直出 / HttpTTS / 小米 / VoiceDesign /
 * Breeze / 豆包复刻 / 外部 DeepSeek / 外部枚举），外加指纹不变量。
 *
 * `browser:local` 固定 T0 与外部枚举位是两条最贵的红线：前者防「系统语音多就进多声」，后者防
 * 向只收枚举 id 的外部适配器发自由文本（会 400）。
 */

// ── 假体 ────────────────────────────────────────────────────────────────

/** 模型能力位：未点名的位一律「不支持」——缺读不是「支持」。 */
function model(over: Partial<SpeechModelCapabilities> & { id: string }): SpeechModelCapabilities {
  return {
    voices: [],
    customVoice: false,
    voiceDesign: false,
    speechInstruction: false,
    audioTags: false,
    voiceRate: false,
    streaming: true,
    duplex: false,
    ...over,
  }
}

function provider(over: Partial<SpeechProviderCapabilities> & { id: SpeechProviderId }): SpeechProviderCapabilities {
  return {
    configured: true,
    ready: true,
    selectedModel: '',
    selectedVoice: '',
    maxTextLength: 1000,
    models: [],
    ...over,
  }
}

function capabilities(providers: SpeechProviderCapabilities[], engine?: SpeechEngineState): SpeechCapabilities {
  return { provider: 'xiaomi', formats: ['wav', 'mp3'], providers, ...(engine === undefined ? {} : { engine }) }
}

/** 小米 8 个预置：宿主 capabilities 的 voice id 就是显示名（4 中 + 4 英）。 */
const XIAOMI_VOICES = ['冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean'].map((id) => ({ id, name: id }))

/** Breeze 30 个 `voc_*`（语种由预置表给，name 只作展示）。 */
const BREEZE_VOICES = [
  'voc_rh6e8hdbraz6',
  'voc_b86bfwct4cjn',
  'voc_8yud7hz7c9q2',
  'voc_u3nxkd5578wc',
  'voc_reys5un5t4ed',
  'voc_pczdutjax3bc',
  'voc_ytteeuvt48pm',
  'voc_mmbkawdhpk29',
  'voc_dzumjsqzf948',
  'voc_3n4rhszjst3f',
  'voc_zbggdxky3yu3',
  'voc_xb3zjqcmwp44',
  'voc_ynfyjw6yrv7p',
  'voc_vhv3b2252en7',
  'voc_tzneby749yja',
  'voc_nmea5hnwvwcu',
  'voc_t2kpg5h4ebah',
  'voc_rye44d226x46',
  'voc_kvzxd25fpshp',
  'voc_chsmgh7pkufq',
  'voc_7jsxftc2rm3n',
  'voc_csdwmam68z4k',
  'voc_shetwnrd3q3q',
  'voc_2z7zu82z2eu3',
  'voc_wuwu3ckdfe4q',
  'voc_yu7t5b4tx7c7',
  'voc_9zyu28uzmjsk',
  'voc_2b358584ukkb',
  'voc_ge466ug83952',
  'voc_f3zbgr88pz5m',
].map((id) => ({ id, name: id }))

const ZH_VOICES = [
  { id: 'v1', name: '温柔女声' },
  { id: 'v2', name: '知性女声' },
]

/** 外部适配器模型（`ExternalSpeechModel`）：`instructions` 存在即枚举位。 */
function externalModel(over: Partial<ExternalSpeechModel> & { id: string }): ExternalSpeechModel {
  return { name: over.id, voices: ZH_VOICES, ...over }
}

/** 外部接管的 engine 读数：`selection.model` 是此刻选中的模型（缺省 = 宿主没报选择）。 */
function externalEngine(models: ExternalSpeechModel[], selectionModel?: string): SpeechEngineState {
  return {
    provider: 'external:senseaudio',
    revision: 1,
    name: 'SenseAudio',
    ready: true,
    formats: ['mp3', 'wav'],
    maxTextLength: 3000,
    streaming: true,
    models,
    ...(selectionModel === undefined ? {} : { selection: { model: selectionModel, voice: 'v1' } }),
  }
}

// ── 九个假体 ────────────────────────────────────────────────────────────

describe('profileOf：内置与浏览器直出', () => {
  it('1. 内置百度：T0，只有一条缺省音色，没有任何指令/标签/语速位', () => {
    const p = profileOf({ kind: 'builtin' })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(1)
    expect(p.instructionKind).toBe('none')
    expect(p.hasAudioTags).toBe(false)
    expect(p.hasServerRate).toBe(false)
    expect(p.hasVoiceDesign).toBe(false)
    expect('instructionEnumIds' in p, '非 enum 不许带枚举清单').toBe(false)
    expect(p.profileFingerprint).toMatch(/^[0-9a-f]{16}$/)
  })

  it('2. browser:local 传入 3 个中文音色：仍固定 T0（系统语音再多也不进多声）', () => {
    const voices = [...ZH_VOICES, { id: 'v3', name: '沉稳男声' }]
    const p = profileOf({ kind: 'browser', voices, targetLang: 'zh' })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(3)
    expect(p.instructionKind).toBe('none')
    expect(p.hasServerRate).toBe(false)
    expect(p.hasVoiceDesign).toBe(false)
  })
})

describe('profileOf：HttpTTS 订阅', () => {
  it('3a. 2 个中文音色 + url 含 speakVoice → T1', () => {
    const p = profileOf({
      kind: 'http',
      engine: {
        url: 'https://x.test/tts?text={{speakText}}&voice={{speakVoice}}&spd={{speakSpeed}}',
        voices: ZH_VOICES,
      },
      targetLang: 'zh',
    })
    expect(p.tier).toBe('T1')
    expect(p.voiceCountSameLang).toBe(2)
    expect(p.instructionKind).toBe('none')
    expect(p.hasServerRate, '规则里出现 speakSpeed 即引擎自己念语速').toBe(true)
  })

  it('3b. 同 2 个音色但 url 不含 speakVoice → T0（音色发不出去，多声是假控件）', () => {
    const p = profileOf({
      kind: 'http',
      engine: { url: 'https://x.test/tts?text={{speakText}}', voices: ZH_VOICES },
      targetLang: 'zh',
    })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(2)
    expect(p.hasServerRate).toBe(false)
  })

  it('3c. 消费 speakVoice 但只有 1 个同语种音色 → T0（V_zh 不足 2）', () => {
    const p = profileOf({
      kind: 'http',
      engine: { url: 'https://x.test/tts?voice={{speakVoice}}', voices: ZH_VOICES.slice(0, 1) },
      targetLang: 'zh',
    })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(1)
  })
})

describe('profileOf：cordis 内置供应商', () => {
  it('4. 小米 mimo-v2.5-tts（8 音色 / 4 中 4 英 / 有指令）→ zh 下 T2，V_zh=4，free', () => {
    const caps = capabilities([
      provider({
        id: 'xiaomi',
        selectedModel: 'mimo-v2.5-tts',
        models: [
          model({
            id: 'mimo-v2.5-tts',
            voices: XIAOMI_VOICES,
            speechInstruction: true,
            audioTags: true,
          }),
        ],
      }),
    ])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'xiaomi', targetLang: 'zh' })
    expect(p.tier).toBe('T2')
    expect(p.voiceCountSameLang).toBe(4)
    expect(p.instructionKind).toBe('free')
    expect(p.hasAudioTags).toBe(true)
    expect(p.hasServerRate).toBe(false)
    expect(p.hasVoiceDesign).toBe(false)
  })

  it('5. 小米 VoiceDesign（voices: []、voiceDesign: true）→ T0，hasVoiceDesign: true（无稳定音色 id 不进逐片）', () => {
    const caps = capabilities([
      provider({
        id: 'xiaomi',
        selectedModel: 'mimo-v2.5-tts-voicedesign',
        models: [
          model({
            id: 'mimo-v2.5-tts-voicedesign',
            voices: [],
            voiceDesign: true,
            speechInstruction: true,
          }),
        ],
      }),
    ])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'xiaomi', targetLang: 'zh' })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(0)
    expect(p.hasVoiceDesign).toBe(true)
  })

  it('6. Breeze breeze-tts-2（30 音色 / voiceRate / 有指令）→ T2，V_zh=30，hasServerRate', () => {
    const caps = capabilities([
      provider({
        id: 'breeze',
        selectedModel: 'breeze-tts-2',
        models: [
          model({
            id: 'breeze-tts-2',
            voices: BREEZE_VOICES,
            voiceRate: true,
            speechInstruction: true,
          }),
        ],
      }),
    ])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'breeze', targetLang: 'zh' })
    expect(p.tier).toBe('T2')
    expect(p.voiceCountSameLang).toBe(30)
    expect(p.hasServerRate).toBe(true)
    expect(p.instructionKind).toBe('free')
  })

  it('7a. 豆包复刻 seed-icl-2.0（无音色、无指令）→ T0', () => {
    const caps = capabilities([
      provider({
        id: 'doubao',
        selectedModel: 'seed-icl-2.0',
        models: [model({ id: 'seed-icl-2.0', voices: [], voiceRate: true, speechInstruction: false })],
      }),
    ])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'doubao', targetLang: 'zh' })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(0)
    expect(p.instructionKind).toBe('none')
  })

  it('7b. 复刻模型配了 2 个自定义音色、无指令 → T1（多声但没有指令位）', () => {
    const caps = capabilities([
      provider({
        id: 'doubao',
        selectedModel: 'seed-icl-2.0',
        models: [model({ id: 'seed-icl-2.0', voices: ZH_VOICES, voiceRate: true, speechInstruction: false })],
      }),
    ])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'doubao', targetLang: 'zh' })
    expect(p.tier).toBe('T1')
    expect(p.voiceCountSameLang).toBe(2)
    expect(p.instructionKind).toBe('none')
  })

  it('8. 外部 DeepSeek deepseek-tts（stella / tide、无指令）→ zh 下 T1，instructionKind none', () => {
    const caps = capabilities([
      provider({
        id: 'external:deepseek',
        selectedModel: 'deepseek-tts',
        models: [
          model({
            id: 'deepseek-tts',
            voices: [
              { id: 'stella', name: 'Stella' },
              { id: 'tide', name: 'Tide' },
            ],
            speechInstruction: false,
          }),
        ],
      }),
    ])
    const p = profileOf({
      kind: 'cordis',
      capabilities: caps,
      effectiveProviderId: 'external:deepseek',
      targetLang: 'zh',
    })
    expect(p.tier).toBe('T1')
    expect(p.voiceCountSameLang).toBe(2)
    expect(p.instructionKind).toBe('none')
  })

  it('有效供应商或所选模型缺席 → T0 兜底（缺读不是能力）', () => {
    const caps = capabilities([])
    const p = profileOf({ kind: 'cordis', capabilities: caps, effectiveProviderId: 'xiaomi', targetLang: 'zh' })
    expect(p.tier).toBe('T0')
    expect(p.voiceCountSameLang).toBe(0)
    expect(p.instructionKind).toBe('none')
    expect(p.hasServerRate).toBe(false)
  })
})

describe('profileOf：外部适配器（external:*）', () => {
  it('9. external:senseaudio 带 instructions 枚举 → T2 / enum + 枚举 id；voiceRate 被压为 false', () => {
    const ext = externalModel({
      id: 'sense-tts',
      instructions: [
        { id: 'angry', name: '愤怒' },
        { id: 'calm', name: '平静' },
      ],
    })
    const caps: SpeechCapabilities = {
      provider: 'doubao',
      formats: ['wav', 'mp3'],
      // 外部接管时 capabilities().provider 仍是保存值；有效供应商由 currentProvider() 给（这里直接传参）
      providers: [
        provider({
          id: 'external:senseaudio',
          selectedModel: 'sense-tts',
          models: [
            model({
              id: 'sense-tts',
              voices: ZH_VOICES,
              speechInstruction: true,
              voiceRate: true,
            }),
          ],
        }),
      ],
      engine: externalEngine([ext], 'sense-tts'),
    }
    const p = profileOf({
      kind: 'cordis',
      capabilities: caps,
      effectiveProviderId: 'external:senseaudio',
      targetLang: 'zh',
    })
    expect(p.tier).toBe('T2')
    expect(p.instructionKind).toBe('enum')
    expect(p.instructionEnumIds).toEqual(['angry', 'calm'])
    expect(p.hasServerRate, '外部接管禁发 voiceRate，能力位再真也不许报').toBe(false)
  })

  it('external 无 instructions 但有 speechInstruction → free', () => {
    const ext = externalModel({ id: 'sense-tts', speechInstruction: true })
    const caps: SpeechCapabilities = {
      provider: 'doubao',
      formats: ['wav', 'mp3'],
      providers: [
        provider({
          id: 'external:senseaudio',
          selectedModel: 'sense-tts',
          models: [model({ id: 'sense-tts', voices: ZH_VOICES, speechInstruction: true })],
        }),
      ],
      engine: externalEngine([ext], 'sense-tts'),
    }
    const p = profileOf({
      kind: 'cordis',
      capabilities: caps,
      effectiveProviderId: 'external:senseaudio',
      targetLang: 'zh',
    })
    expect(p.instructionKind).toBe('free')
    expect(p.tier).toBe('T2')
  })

  it('external 无 selection 时按首个声明模型取枚举', () => {
    const first = externalModel({ id: 'alpha-model', instructions: [{ id: 'soft', name: '轻柔' }] })
    const second = externalModel({ id: 'beta-model', instructions: [{ id: 'loud', name: '激昂' }] })
    const caps: SpeechCapabilities = {
      provider: 'doubao',
      formats: ['wav', 'mp3'],
      providers: [
        provider({
          id: 'external:senseaudio',
          selectedModel: 'sense-tts',
          models: [model({ id: 'sense-tts', voices: ZH_VOICES, speechInstruction: true })],
        }),
      ],
      engine: externalEngine([first, second]),
    }
    const p = profileOf({
      kind: 'cordis',
      capabilities: caps,
      effectiveProviderId: 'external:senseaudio',
      targetLang: 'zh',
    })
    expect(p.instructionKind).toBe('enum')
    expect(p.instructionEnumIds).toEqual(['soft'])
    expect(p.tier).toBe('T2')
  })

  it('external 的 engine 模型按 selection.model 取；枚举为空数组不算枚举', () => {
    const ext = externalModel({ id: 'other-model', instructions: [], speechInstruction: false })
    const caps: SpeechCapabilities = {
      provider: 'doubao',
      formats: ['wav', 'mp3'],
      providers: [
        provider({
          id: 'external:senseaudio',
          selectedModel: 'sense-tts',
          models: [model({ id: 'sense-tts', voices: ZH_VOICES, speechInstruction: false })],
        }),
      ],
      engine: externalEngine([ext], 'other-model'),
    }
    const p = profileOf({
      kind: 'cordis',
      capabilities: caps,
      effectiveProviderId: 'external:senseaudio',
      targetLang: 'zh',
    })
    expect(p.instructionKind).toBe('none')
    expect('instructionEnumIds' in p).toBe(false)
  })
})

describe('profileFingerprintOf：确定性与敏感性', () => {
  const baseline = (): TtsSourceProfile => profileOf({ kind: 'builtin' })

  it('同输入多次调用指纹恒等（指纹不许掺时间/进程状态）', () => {
    const p = baseline()
    const { profileFingerprint, ...rest } = p
    expect(profileFingerprintOf(rest)).toBe(profileFingerprint)
  })

  it('指纹是 16 位小写 hex', () => {
    expect(baseline().profileFingerprint).toMatch(/^[0-9a-f]{16}$/)
  })

  it('枚举增减 1 项 → 指纹变', () => {
    const make = (ids: string[]): TtsSourceProfile => {
      const caps: SpeechCapabilities = {
        provider: 'doubao',
        formats: ['mp3'],
        providers: [
          provider({
            id: 'external:senseaudio',
            selectedModel: 'sense-tts',
            models: [model({ id: 'sense-tts', voices: ZH_VOICES, speechInstruction: true })],
          }),
        ],
        engine: externalEngine(
          [externalModel({ id: 'sense-tts', instructions: ids.map((id) => ({ id, name: id })) })],
          'sense-tts',
        ),
      }
      return profileOf({
        kind: 'cordis',
        capabilities: caps,
        effectiveProviderId: 'external:senseaudio',
        targetLang: 'zh',
      })
    }
    const one = make(['angry'])
    const two = make(['angry', 'calm'])
    expect(one.instructionEnumIds).toEqual(['angry'])
    expect(two.instructionEnumIds).toEqual(['angry', 'calm'])
    expect(two.profileFingerprint).not.toBe(one.profileFingerprint)
  })

  it('同语种音色数变化 → 指纹变', () => {
    const four = profileOf({ kind: 'browser', voices: XIAOMI_VOICES.slice(0, 4) })
    const five = profileOf({
      kind: 'browser',
      voices: [...XIAOMI_VOICES.slice(0, 4), { id: 'custom_zh', name: '温柔女声' }],
    })
    expect(four.voiceCountSameLang).toBe(4)
    expect(five.voiceCountSameLang).toBe(5)
    expect(five.profileFingerprint).not.toBe(four.profileFingerprint)
  })

  it('枚举清单顺序不影响指纹（排序拷贝）', () => {
    const payload = {
      tier: 'T2' as const,
      voiceCountSameLang: 2,
      instructionKind: 'enum' as const,
      instructionEnumIds: ['calm', 'angry'],
      hasAudioTags: false,
      hasServerRate: false,
      hasVoiceDesign: false,
    }
    const reversed = { ...payload, instructionEnumIds: ['angry', 'calm'] }
    expect(profileFingerprintOf(payload)).toBe(profileFingerprintOf(reversed))
  })

  it('分档/能力位变化 → 指纹变', () => {
    expect(baseline().tier).toBe('T0')
    const fingerprint = profileFingerprintOf({
      tier: 'T1',
      voiceCountSameLang: 1,
      instructionKind: 'none',
      hasAudioTags: false,
      hasServerRate: false,
      hasVoiceDesign: false,
    })
    expect(fingerprint).not.toBe(baseline().profileFingerprint)
  })
})
