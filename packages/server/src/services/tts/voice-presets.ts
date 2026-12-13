import type { TtsVoice, TtsVoiceFeatureVector } from '@dsh-novel/shared/wire.js'

/**
 * 预置音色的**静态画像表**：主角色的性别/年龄/温度/能量先验，用来防男女错配（选角的第一层拟合）。
 *
 * 覆盖宿主语音服务声明的全部预置 id，逐条对过宿主发布物（不凭记忆）：
 * - 小米 8（`TTS_VOICE_PRESETS`）：宿主 capabilities 的 voice id 就是显示名（`s.map(e => ({ id: e, name: e }))`），
 *   所以键是 `冰糖`…`Dean`，不是 `bingtang` 那族内部 id；
 * - Breeze 30（`BREEZE_VOICE_PRESETS`，`voc_*`）；
 * - DeepSeek 2（`DEEPSEEK_VOICES`：`stella` / `tide`）。
 *
 * 画像值是**先验**不是事实：`featureSource: 'builtin-preset'` 明示来源，用户纠错可覆盖成 `'user'`。
 * 区间约定：gender / warmth ∈ [-1, 1]（0 = 中性），age / energy ∈ [0, 1]。
 */

export type VoicePresetLanguage = NonNullable<TtsVoice['language']> | 'unknown'

export interface VoicePresetEntry {
  language: 'zh' | 'en'
  features: TtsVoiceFeatureVector
}

/** 一条预置：`featureSource` 恒为 `builtin-preset`（表内没有第二种来路）。 */
function preset(language: 'zh' | 'en', gender: number, age: number, warmth: number, energy: number): VoicePresetEntry {
  return { language, features: { gender, age, warmth, energy, featureSource: 'builtin-preset' } }
}

/** id → 画像。用 Map 而不是对象字面量：`noUncheckedIndexedAccess` 下对象索引天然是 `T | undefined`，
 *  Map 的 `get` 语义更直白，也不必防 `__proto__` 这类原型键。 */
const VOICE_PRESETS: ReadonlyMap<string, VoicePresetEntry> = new Map<string, VoicePresetEntry>([
  // ── 小米 MiMo 8（4 中 + 4 英）──────────────────────────────────────────
  ['冰糖', preset('zh', 0.85, 0.18, 0.55, 0.85)], // 活泼少女
  ['茉莉', preset('zh', 0.7, 0.38, 0.6, 0.35)], // 知性女声
  ['苏打', preset('zh', -0.6, 0.2, 0.55, 0.8)], // 阳光少年
  ['白桦', preset('zh', -0.85, 0.72, 0.45, 0.3)], // 成熟男声
  ['Mia', preset('en', 0.85, 0.2, 0.5, 0.8)], // Lively girl
  ['Chloe', preset('en', 0.7, 0.35, 0.5, 0.55)], // Witty Grace
  ['Milo', preset('en', -0.6, 0.2, 0.5, 0.8)], // Sunny boy
  ['Dean', preset('en', -0.85, 0.6, 0.6, 0.3)], // Steady Gentle

  // ── Breeze 30（全中文）─────────────────────────────────────────────────
  ['voc_rh6e8hdbraz6', preset('zh', 0.9, 0.15, 0.7, 0.9)], // 哈基米娘
  ['voc_b86bfwct4cjn', preset('zh', 0.7, 0.35, 0.6, 0.5)], // 香农小姐
  ['voc_8yud7hz7c9q2', preset('zh', 0.4, 0.25, 0.7, 0.3)], // 大肥鱼（迷糊版）
  ['voc_u3nxkd5578wc', preset('zh', 0.4, 0.25, 0.5, 0.7)], // 大肥鱼（机灵版）
  ['voc_reys5un5t4ed', preset('zh', -0.75, 0.55, 0.35, 0.25)], // 深思先生
  ['voc_pczdutjax3bc', preset('zh', -0.2, 0.45, 0.2, 0.3)], // 实录观察者
  ['voc_ytteeuvt48pm', preset('zh', -0.8, 0.7, 0.55, 0.25)], // 岁月回声
  ['voc_mmbkawdhpk29', preset('zh', 0.15, 0.4, 0.5, 0.35)], // 晨光记录员
  ['voc_dzumjsqzf948', preset('zh', 0.3, 0.5, 0.4, 0.3)], // 素言叙事
  ['voc_3n4rhszjst3f', preset('zh', 0.25, 0.45, 0.55, 0.35)], // 青衿师语
  ['voc_zbggdxky3yu3', preset('zh', -0.3, 0.5, 0.15, 0.2)], // 深夜观察者
  ['voc_xb3zjqcmwp44', preset('zh', 0.1, 0.4, 0.45, 0.5)], // 晨曦讲解员
  ['voc_ynfyjw6yrv7p', preset('zh', 0.2, 0.55, 0.4, 0.4)], // 雅致述评人
  ['voc_vhv3b2252en7', preset('zh', -0.1, 0.4, 0.35, 0.45)], // 星海引路人
  ['voc_tzneby749yja', preset('zh', 0.6, 0.2, 0.55, 0.75)], // 灵动汐语
  ['voc_nmea5hnwvwcu', preset('zh', 0.55, 0.5, 0.4, 0.3)], // 幽兰语者
  ['voc_t2kpg5h4ebah', preset('zh', -0.35, 0.35, 0.2, 0.8)], // 热点快评员
  ['voc_rye44d226x46', preset('zh', -0.15, 0.55, 0.35, 0.45)], // 雅韵谈锋
  ['voc_kvzxd25fpshp', preset('zh', 0.6, 0.3, 0.65, 0.4)], // 晨露花语
  ['voc_chsmgh7pkufq', preset('zh', 0.65, 0.18, 0.6, 0.85)], // 元气茶香
  ['voc_7jsxftc2rm3n', preset('zh', 0.6, 0.2, 0.5, 0.55)], // 墨香少女
  ['voc_csdwmam68z4k', preset('zh', -0.35, 0.25, 0.35, 0.85)], // 疾风信使
  ['voc_shetwnrd3q3q', preset('zh', 0.25, 0.6, 0.55, 0.2)], // 静谧流年
  ['voc_2z7zu82z2eu3', preset('zh', 0.3, 0.4, 0.5, 0.35)], // 林间漫语者
  ['voc_wuwu3ckdfe4q', preset('zh', 0.05, 0.45, 0.3, 0.5)], // 云端播报员
  ['voc_yu7t5b4tx7c7', preset('zh', 0.35, 0.5, 0.7, 0.2)], // 深夜树洞
  ['voc_9zyu28uzmjsk', preset('zh', -0.55, 0.6, 0.45, 0.4)], // 八方馆掌柜
  ['voc_2b358584ukkb', preset('zh', -0.5, 0.18, 0.5, 0.95)], // 晨曦热血少年
  ['voc_ge466ug83952', preset('zh', -0.05, 0.35, 0.15, 0.55)], // 智械管家
  ['voc_f3zbgr88pz5m', preset('zh', 0.4, 0.45, 0.55, 0.2)], // 月夜低语者

  // ── DeepSeek 2（宿主的中文朗读链路；语种记 zh，否则 V_zh=0 会把 spec 的 T1 误降成 T0）──
  ['stella', preset('zh', 0.55, 0.35, 0.5, 0.5)],
  ['tide', preset('zh', -0.35, 0.45, 0.35, 0.4)],
])

/**
 * 预置 id → 画像；未入表返回 `undefined`（调用方按「未知音色」处理，不编一条中性画像冒充预置）。
 */
export function lookupVoicePreset(voiceId: string): VoicePresetEntry | undefined {
  return VOICE_PRESETS.get(voiceId)
}

/** 目录音色 + 仅属于该目录的预置画像。只有声明归属的适配器才附加画像，跨服务重名不继承。 */
export interface CastingVoice extends TtsVoice {
  presetLanguage?: 'zh' | 'en'
  features?: TtsVoiceFeatureVector
}
export function withVoicePreset(voice: TtsVoice): CastingVoice {
  const entry = lookupVoicePreset(voice.id)
  return entry ? { presetLanguage: entry.language, ...voice, features: entry.features } : voice
}

export type PresetOwner = 'xiaomi' | 'breeze' | 'deepseek'

/** 供应商 id → 预置归属的显式映射：收窄 `dsh-xiaomi-tts`（短名 / `external:*`）与宿主 `ctx.textToSpeech` 的供应商 id。 */
const PROVIDER_PRESET_OWNERS: ReadonlyMap<string, PresetOwner> = new Map<string, PresetOwner>([
  ['xiaomi', 'xiaomi'],
  ['xiaomi-mimo-tts', 'xiaomi'],
  ['breeze', 'breeze'],
  ['xiaomi-mimo-tts-breeze', 'breeze'],
  ['deepseek', 'deepseek'],
  ['deepseek-tts', 'deepseek'],
])

/** 预置 id 的归属：`voc_*` 是 Breeze、`stella`/`tide` 是 DeepSeek，其余预置是小米。这张归属表跟着
 *  上面的画像表走（同一条注释里记明来源），不在调用点猜品牌。 */
export function presetOwnerOf(voiceId: string): PresetOwner | undefined {
  if (lookupVoicePreset(voiceId) === undefined) return undefined
  if (voiceId.startsWith('voc_')) return 'breeze'
  if (voiceId === 'stella' || voiceId === 'tide') return 'deepseek'
  return 'xiaomi'
}

/** 供应商 id → 预置归属：先剥可选 `external:` 前缀，再查显式归属表。 */
export function presetOwnerForProvider(provider: string): PresetOwner | undefined {
  const normalized = provider.startsWith('external:') ? provider.slice('external:'.length) : provider
  return PROVIDER_PRESET_OWNERS.get(normalized)
}

/** 预置 id 只在提供它的目录内有意义：供应商对不上就不附加画像。 */
export function catalogVoice(provider: string | undefined, voice: TtsVoice): CastingVoice {
  if (provider === undefined) return voice
  const owner = presetOwnerForProvider(provider)
  return owner !== undefined && presetOwnerOf(voice.id) === owner ? withVoicePreset(voice) : voice
}

/** 汉字（CJK 统一表意文字）：名字里带汉字即可确定按汉语供声。 */
const CHINESE = /[\u4e00-\u9fff]/

/** 可打印 ASCII：纯 ASCII 名单按英文供声。 */
const ASCII_PRINTABLE = /^[\x20-\x7e]+$/

/**
 * 音色语种：优先读目录声明，缺席时按 id + 名字启发（含汉字 → zh；纯 ASCII → en；其余 → unknown）。
 * 名字优先于 id 的语义已经包含在合并串里——`female_0033_b` 挂 `知性女声` 必须判 zh，否则自定义中文音色
 * 会被 `V_zh` 静默杀掉。
 */
export function inferVoiceLanguage(
  voice: Pick<CastingVoice, 'id' | 'language' | 'presetLanguage'> & { name?: string },
): VoicePresetLanguage {
  if (voice.language !== undefined) return voice.language
  if (voice.presetLanguage) return voice.presetLanguage
  const text = `${voice.id} ${voice.name ?? ''}`.trim()
  if (text === '') return 'unknown'
  if (CHINESE.test(text)) return 'zh'
  if (ASCII_PRINTABLE.test(text)) return 'en'
  return 'unknown'
}

/**
 * 同语种音色数（`V_zh`）：**目标语种与 unknown 都计入**——未知语种是保守保留，宁可多算一个也不把
 * 自定义音色误杀出池（少算会把 T1/T2 误降成 T0）。
 */
export function countVoicesForLanguage(
  voices: readonly (Pick<CastingVoice, 'id' | 'language' | 'presetLanguage'> & { name?: string })[],
  targetLang: 'zh' | 'en',
): number {
  return voices.filter((voice) => {
    const lang = inferVoiceLanguage(voice)
    return lang === targetLang || lang === 'unknown'
  }).length
}

/** 音色归属只看引擎、供应商和模型；语速、默认音色、合成指纹不改变锁。 */
export function voiceScope(id: string, provider?: string, model?: string): string {
  return provider === undefined && model === undefined ? id : JSON.stringify([id, provider, model])
}
