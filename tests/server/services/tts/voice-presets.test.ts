import { catalogVoice, withVoicePreset } from '@dsh-novel/server/services/tts/voice-presets.js'
import { describe, expect, it } from 'vitest'
import {
  countVoicesForLanguage,
  inferVoiceLanguage,
  lookupVoicePreset,
} from '@dsh-novel/server/services/tts/voice-presets.js'

/**
 * 预置音色静态画像表：防男女错配的第一道兜底。表覆盖服务包声明的全部预置 id——
 * 小米 8（`TTS_VOICES`）/ Breeze 30（`BREEZE_VOICE_PRESETS`）/ DeepSeek 2（`DEEPSEEK_VOICES`），
 * 逐 id 从 `node_modules/dsh-xiaomi-tts/lib/types/{models,providers}.d.ts` 核过（不是凭记忆手敲）。
 *
 * 语种判别是 `V_zh` 计数的唯一输入：预置表命中的按表；未入表的按「含汉字 → zh / 纯 ASCII → en /
 * 其余 → unknown」。unknown 在计数时**保守保留**——自定义音色不能被我们猜的语言误杀。
 */

/** 小米 8 个预置（宿主 capabilities 的 voice id 就是显示名，见 host 的 `s.map(e => ({ id: e, name: e }))`）。 */
const XIAOMI_IDS = ['冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean'] as const

/** Breeze 30 个 `voc_*`（顺序与 `BREEZE_VOICE_PRESETS` 一致）。 */
const BREEZE_IDS = [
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
] as const

const DEEPSEEK_IDS = ['stella', 'tide'] as const

const ALL_IDS = [...XIAOMI_IDS, ...BREEZE_IDS, ...DEEPSEEK_IDS]

describe('lookupVoicePreset：覆盖度与特征值域', () => {
  it('40 条预置 id（8 + 30 + 2）一条不漏', () => {
    expect(ALL_IDS).toHaveLength(40)
    const missing = ALL_IDS.filter((id) => lookupVoicePreset(id) === undefined)
    expect(missing, '预置表缺 id').toEqual([])
  })

  it('每条特征都落在合法闭区间，来源恒为 builtin-preset', () => {
    for (const id of ALL_IDS) {
      const entry = lookupVoicePreset(id)
      if (entry === undefined) throw new Error(`预置表缺 id：${id}`)
      expect(entry.features.featureSource, `${id} 的特征来源`).toBe('builtin-preset')
      expect(entry.features.gender, `${id}.gender`).toBeGreaterThanOrEqual(-1)
      expect(entry.features.gender, `${id}.gender`).toBeLessThanOrEqual(1)
      expect(entry.features.age, `${id}.age`).toBeGreaterThanOrEqual(0)
      expect(entry.features.age, `${id}.age`).toBeLessThanOrEqual(1)
      expect(entry.features.warmth, `${id}.warmth`).toBeGreaterThanOrEqual(-1)
      expect(entry.features.warmth, `${id}.warmth`).toBeLessThanOrEqual(1)
      expect(entry.features.energy, `${id}.energy`).toBeGreaterThanOrEqual(0)
      expect(entry.features.energy, `${id}.energy`).toBeLessThanOrEqual(1)
      expect(['zh', 'en'], `${id} 的预置语种`).toContain(entry.language)
    }
  })

  it('未入表的 id 返回 undefined（不编一条中性画像）', () => {
    expect(lookupVoicePreset('custom_01')).toBeUndefined()
  })

  it('不存在的 id 之外，空串也不命中', () => {
    expect(lookupVoicePreset('')).toBeUndefined()
  })
})

describe('性别/年龄方向：防男女错配', () => {
  it('小米女声 gender > 0，男声 gender < 0', () => {
    for (const id of ['冰糖', '茉莉', 'Mia', 'Chloe']) {
      expect(lookupVoicePreset(id)?.features.gender, `${id} 应为女声`).toBeGreaterThan(0)
    }
    for (const id of ['苏打', '白桦', 'Milo', 'Dean']) {
      expect(lookupVoicePreset(id)?.features.gender, `${id} 应为男声`).toBeLessThan(0)
    }
  })

  it('苏打是少年、白桦是熟男：年龄有可辨的次序', () => {
    const suda = lookupVoicePreset('苏打')?.features.age
    const baihua = lookupVoicePreset('白桦')?.features.age
    if (suda === undefined || baihua === undefined) throw new Error('预置表缺苏打/白桦')
    expect(suda).toBeLessThan(baihua)
  })

  it('Breeze 男声代表 gender < 0', () => {
    for (const id of ['voc_reys5un5t4ed', 'voc_ytteeuvt48pm', 'voc_2b358584ukkb', 'voc_9zyu28uzmjsk']) {
      expect(lookupVoicePreset(id)?.features.gender, `${id} 应为男声`).toBeLessThan(0)
    }
  })

  it('Breeze 女声代表 gender > 0', () => {
    for (const id of ['voc_rh6e8hdbraz6', 'voc_b86bfwct4cjn', 'voc_7jsxftc2rm3n', 'voc_nmea5hnwvwcu']) {
      expect(lookupVoicePreset(id)?.features.gender, `${id} 应为女声`).toBeGreaterThan(0)
    }
  })
})

describe('inferVoiceLanguage：预置优先，未入表按名字启发', () => {
  it('预置 id 直接返表内语种（不受 ASCII 拼写影响）', () => {
    expect(inferVoiceLanguage({ id: '冰糖' })).toBe('zh')
    expect(inferVoiceLanguage({ id: 'Mia' })).toBe('en')
    expect(inferVoiceLanguage(withVoicePreset({ id: 'voc_rh6e8hdbraz6', name: 'voc_rh6e8hdbraz6' }))).toBe('zh')
    // DeepSeek 的 stella/tide 是汉语朗读音色（宿主里是中文朗读链路，spec 给的是 zh 下的 T1）
    expect(inferVoiceLanguage(withVoicePreset({ id: 'stella', name: 'stella' }))).toBe('zh')
    expect(inferVoiceLanguage({ id: 'stella' })).toBe('en')
    expect(catalogVoice('external:another', { id: 'stella', name: 'Stella' }).features).toBeUndefined()
    expect(catalogVoice('external:deepseek', { id: 'stella', name: 'Stella' }).features).toBeDefined()
    expect(catalogVoice('deepseek-tts', { id: 'stella', name: 'Stella' }).presetLanguage).toBe('zh')
    expect(catalogVoice('deepseek-tts', { id: 'stella', name: 'Stella' }).features).toBeDefined()
    expect(catalogVoice('xiaomi-mimo-tts', { id: 'Mia', name: 'Mia' }).features).toBeDefined()
    expect(
      catalogVoice('xiaomi-mimo-tts-breeze', { id: 'voc_rh6e8hdbraz6', name: 'voc_rh6e8hdbraz6' }).features,
    ).toBeDefined()
    expect(catalogVoice(undefined, { id: '冰糖', name: '冰糖' }).features).toBeUndefined()
    expect(catalogVoice('unknown-provider', { id: '冰糖', name: '冰糖' }).features).toBeUndefined()
  })

  it('未入表的纯中文名判 zh（id 无关）', () => {
    expect(inferVoiceLanguage({ id: 'custom_01', name: '温柔女声' })).toBe('zh')
    // 自定义 id 是 ASCII、name 含汉字：按 name 判 zh——误判成 en 会在 V_zh 里被静默杀掉
    expect(inferVoiceLanguage({ id: 'female_0033_b', name: '知性女声' })).toBe('zh')
  })

  it('未入表的纯 ASCII（id 与 name 都是）判 en', () => {
    expect(inferVoiceLanguage({ id: 'custom_01' })).toBe('en')
    expect(inferVoiceLanguage({ id: 'custom_01', name: 'custom_01' })).toBe('en')
    expect(inferVoiceLanguage({ id: 'female_0033_b', name: 'Narrator' })).toBe('en')
  })

  it('既非汉字也非 ASCII 的未知语种判 unknown（不硬塞进中文池）', () => {
    expect(inferVoiceLanguage({ id: 'voice_ä', name: 'ひらがな' })).toBe('unknown')
    expect(inferVoiceLanguage({ id: 'Голос' })).toBe('unknown')
  })
})

describe('countVoicesForLanguage：V_zh 的计数口径', () => {
  const xiaomiVoices = XIAOMI_IDS.map((id) => ({ id, name: id }))

  it('小米 8 个预置：zh 下 4、en 下 4', () => {
    expect(countVoicesForLanguage(xiaomiVoices, 'zh')).toBe(4)
    expect(countVoicesForLanguage(xiaomiVoices, 'en')).toBe(4)
  })

  it('unknown 语种保守保留：自定义中文名音色计入 zh 池，不会被误杀', () => {
    const voices = [
      { id: 'custom_01', name: '温柔女声' },
      { id: 'female_0033_b', name: '知性女声' },
      { id: 'mystery_voice', name: 'ひらがな' },
    ]
    // 前两条是 zh；第三条 unknown 也保留 → 3
    expect(countVoicesForLanguage(voices, 'zh')).toBe(3)
  })

  it('明确非目标语种被排除', () => {
    const voices = [{ id: '冰糖' }, { id: 'Mia' }, { id: 'custom_01', name: '温柔女声' }]
    expect(countVoicesForLanguage(voices, 'zh')).toBe(2)
    expect(countVoicesForLanguage(voices, 'en')).toBe(1)
  })

  it('空表是 0（空集合不抛）', () => {
    expect(countVoicesForLanguage([], 'zh')).toBe(0)
  })
})
