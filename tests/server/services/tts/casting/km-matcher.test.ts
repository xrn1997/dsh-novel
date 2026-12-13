import { withVoicePreset } from '@dsh-novel/server/services/tts/voice-presets.js'
import { describe, expect, it } from 'vitest'
import { canUseKmMatching, matchVoicesKm } from '@dsh-novel/server/services/tts/casting/km-matcher.js'
import type { KmPairableEntity } from '@dsh-novel/server/services/tts/casting/km-matcher.js'
import type { TtsVoice } from '@dsh-novel/shared/wire.js'

/**
 * 受门槛保护的 KM 选角：门槛是两道与——目录性别/年龄或预置画像覆盖 >= 50% 且可配对实体 >= 2；
 * KM 本身是 O(N^3) 最小代价二分图匹配，实体多于音色时只前 N 个进匹配。
 */

const VOICES: TtsVoice[] = [
  { id: '冰糖', name: '冰糖' },
  { id: '苏打', name: '苏打' },
  { id: '茉莉', name: '茉莉' },
  { id: '白桦', name: '白桦' },
].map(withVoicePreset)

function entity(entityId: string, over: Partial<KmPairableEntity> = {}): KmPairableEntity {
  return { entityId, genderScore: 1, ageHint: 'adult', ...over }
}

describe('canUseKmMatching · 两道门槛', () => {
  it('预置覆盖恰 50%（2 枚预置 + 2 枚自定义）且两个可配对实体 → 放行', () => {
    const half: TtsVoice[] = [
      VOICES[0] as TtsVoice,
      VOICES[1] as TtsVoice,
      { id: 'custom-a', name: 'custom' },
      { id: 'custom-b', name: 'custom' },
    ]
    expect(canUseKmMatching(half, [entity('e1'), entity('e2', { genderScore: -1 })])).toBe(true)
  })

  it('预置覆盖低于 50% → 退回 静态贪心', () => {
    const pool = [VOICES[0], { id: 'custom-a', name: 'custom' }, { id: 'custom-b', name: 'custom' }].filter(
      (voice): voice is TtsVoice => voice !== undefined,
    )
    expect(canUseKmMatching(pool, [entity('e1'), entity('e2')])).toBe(false)
  })

  it('可配对实体少于 2（无性别也无年龄先验）→ 退回 静态贪心', () => {
    const unknown = entity('e1', { genderScore: 0, ageHint: 'unknown' })
    const known = entity('e2')
    expect(canUseKmMatching(VOICES, [unknown, known])).toBe(false)
    expect(canUseKmMatching(VOICES, [known])).toBe(false)
  })

  it('空音色池 → 不放行；未入预置表的自定义音色不计入覆盖', () => {
    expect(canUseKmMatching([], [entity('e1'), entity('e2')])).toBe(false)
    const customOnly: TtsVoice[] = [{ id: 'custom', name: '自定义' }]
    expect(canUseKmMatching(customOnly, [entity('e1'), entity('e2')])).toBe(false)
  })

  it('目录显式声明 gender / ageGroup 计入画像覆盖；裸预置 id 不再自动计入', () => {
    const declared: TtsVoice[] = [
      { id: 'c1', name: '女声', gender: 'female' },
      { id: 'c2', name: '男声', ageGroup: 'adult' },
      { id: 'c3', name: '未知一' },
      { id: 'c4', name: '未知二' },
    ]
    expect(canUseKmMatching(declared, [entity('e1'), entity('e2', { genderScore: -1 })])).toBe(true)

    const barePresets: TtsVoice[] = [
      { id: '冰糖', name: '冰糖' },
      { id: '苏打', name: '苏打' },
    ]
    expect(canUseKmMatching(barePresets, [entity('e1'), entity('e2', { genderScore: -1 })])).toBe(false)
  })
})

describe('matchVoicesKm · 最小代价匹配', () => {
  const entities = [{ entityId: 'e1' }, { entityId: 'e2' }]

  it('方阵：交叉代价高 → 取对角最优指派', () => {
    const assignment = matchVoicesKm(entities, VOICES.slice(0, 2), [
      [10, 1],
      [1, 10],
    ])
    expect(assignment).toEqual([
      { entityId: 'e1', voiceId: '苏打' },
      { entityId: 'e2', voiceId: '冰糖' },
    ])
  })

  it('矩形（实体少于音色）：只在可用列里取全局最小总代价', () => {
    const assignment = matchVoicesKm(entities, VOICES.slice(0, 3), [
      [5, 1, 9],
      [9, 1, 0],
    ])
    expect(assignment).toEqual([
      { entityId: 'e1', voiceId: '苏打' },
      { entityId: 'e2', voiceId: '茉莉' },
    ])
  })

  it('实体多于音色：只前 freeVoices.length 个实体进 KM，其余不返回（调用方回落 LRU）', () => {
    const three = [...entities, { entityId: 'e3' }]
    const assignment = matchVoicesKm(three, VOICES.slice(0, 2), [
      [0, 9],
      [9, 0],
      [1, 1],
    ])
    expect(assignment.map((item) => item.entityId)).toEqual(['e1', 'e2'])
  })

  it('空输入返回空；平局也给出完整唯一指派（确定）', () => {
    expect(matchVoicesKm([], VOICES, [])).toEqual([])
    expect(matchVoicesKm(entities, [], [[], []])).toEqual([])
    expect(
      matchVoicesKm(entities, VOICES.slice(0, 2), [
        [0, 0],
        [0, 0],
      ]),
    ).toEqual([
      { entityId: 'e1', voiceId: '冰糖' },
      { entityId: 'e2', voiceId: '苏打' },
    ])
  })

  it('代价矩阵维度与实体/音色数不符 → 响抛（编程错误不静默猜）', () => {
    expect(() => matchVoicesKm(entities, VOICES.slice(0, 2), [[1, 2]])).toThrow(/矩阵/)
    expect(() =>
      matchVoicesKm(entities, VOICES.slice(0, 2), [
        [1, 2, 3],
        [4, 5, 6],
      ]),
    ).toThrow(/矩阵/)
  })
})
