import { describe, expect, it } from 'vitest'
import { DIRECTOR_EMOTION_TAGS, parseDirectorResponse } from '@dsh-novel/server/services/tts/director/schema.js'
import { PROTAGONIST_I_ENTITY_ID } from '@dsh-novel/shared/wire.js'

/** Task 3 下半：去围栏 → JSON.parse → 顶层/逐条严格校验；非法条目单条丢弃，绝不整批崩溃。 */

const ids = new Set(['ch2:p0:f0', 'ch2:p1:f0', 'ch2:p2:f0'])
const entityIds = new Set(['global:林三', 'global:苏晴', PROTAGONIST_I_ENTITY_ID])

function parse(raw: string, validIds: ReadonlySet<string> = ids) {
  return parseDirectorResponse(raw, validIds, entityIds)
}

describe('parseDirectorResponse：量纲上限', () => {
  it('补丁 / 别名超批只收前 N 条，超出计入丢弃数', () => {
    const manyIds = new Set(Array.from({ length: 300 }, (_, index) => `ch2:p${index}:f0`))
    const raw = JSON.stringify({
      fragmentPatches: Array.from({ length: 300 }, (_, index) => ({
        fragmentId: `ch2:p${index}:f0`,
        emotionTag: 'sad',
        confidence: 0.95,
      })),
      aliasSuggestions: Array.from({ length: 60 }, (_, index) => ({ a: `甲${index}`, b: `乙${index}` })),
    })
    const result = parse(raw, manyIds)
    expect(result?.patches).toHaveLength(200)
    expect(result?.droppedPatches).toBe(100)
    expect(result?.aliases).toHaveLength(50)
    expect(result?.droppedAliases).toBe(10)
  })
})

describe('DIRECTOR_EMOTION_TAGS', () => {
  it('恰好是线上契约的 10 个固定情绪标签', () => {
    expect([...DIRECTOR_EMOTION_TAGS].sort()).toEqual([
      'angry',
      'excited',
      'fear',
      'happy',
      'neutral',
      'sad',
      'sarcastic',
      'serious',
      'tender',
      'whisper',
    ])
  })
})

describe('围栏与顶层形状', () => {
  it('剥掉 ```json 围栏后照常解析', () => {
    const result = parse(
      '```json\n{"fragmentPatches":[{"fragmentId":"ch2:p0:f0","speakerId":"global:林三","confidence":0.9}]}\n```',
    )
    expect(result?.patches).toEqual([{ fragmentId: 'ch2:p0:f0', speakerId: 'global:林三', confidence: 0.9 }])
  })

  it('剥掉无语言标记的 ``` 围栏；前后散文与 <think> 思考块也能提取平衡 JSON 对象', () => {
    const result = parse('这是回执：\n```\n{"fragmentPatches":[]}\n```\n以上。')
    expect(result?.patches).toEqual([])

    const withThink = parse(
      '<think>先想一想 {"ignored": true}</think>\n结果如下：\n{"genderUpdates":[{"entityId":"global:林三","gender":"male"}]}\n完成。',
    )
    expect(withThink?.genderUpdates).toEqual([{ entityId: 'global:林三', gender: 'male' }])

    // 宿主模型的思考块还有 <thinking> 拼法：同样只剥完整的块。
    const withThinking = parse('<thinking>draft {"ignored": true}</thinking>\n{"fragmentPatches":[]}')
    expect(withThinking?.patches).toEqual([])
  })

  it('未闭合思考块或两个顶层对象一律回 null：歧义不猜', () => {
    expect(parse(['<', 'think', '>只想到一半 {"fragmentPatches":[]}'].join(''))).toBeNull()
    expect(parse('{"fragmentPatches":[]}\n{"fragmentPatches":[]}')).toBeNull()
    expect(parse('前置 {"a":1} 后置 {"b":2}')).toBeNull()
  })

  it('非法 JSON / 顶层数组 / null / 标量一律回 null', () => {
    for (const raw of ['not json', '[]', 'null', '"text"', '42']) {
      expect(parse(raw), raw).toBeNull()
    }
    expect(parse('')).toBeNull()
  })

  it('缺各族键时按空批返回', () => {
    expect(parse('{}')).toEqual({
      patches: [],
      aliases: [],
      newEntities: [],
      excludeEntities: [],
      genderUpdates: [],
      droppedPatches: 0,
      droppedAliases: 0,
      droppedNewEntities: 0,
      droppedExcludes: 0,
      droppedGenderUpdates: 0,
    })
  })
})

describe('fragmentPatches 逐条校验', () => {
  it('过滤幻觉 fragmentId：只留当前章的片', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.9 },
          { fragmentId: 'ch9:p0:f0', speakerName: '霍去病', confidence: 0.9 },
        ],
      }),
    )
    expect(result?.patches.map((p) => p.fragmentId)).toEqual(['ch2:p0:f0'])
    expect(result?.droppedPatches).toBe(1)
  })

  it('过滤 10 枚举之外的 emotionTag；patch 仍可用其说话人建议', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [{ fragmentId: 'ch2:p1:f0', speakerName: '苏晴', emotionTag: 'smug', confidence: 0.88 }],
      }),
    )
    expect(result?.patches).toEqual([{ fragmentId: 'ch2:p1:f0', speakerName: '苏晴', confidence: 0.88 }])
  })

  it('confidence 必须是 [0,1] 有限数；缺失 / 越界 / NaN 都单条丢弃', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 1.01 },
          { fragmentId: 'ch2:p1:f0', speakerName: '苏晴', confidence: -0.1 },
          { fragmentId: 'ch2:p2:f0', speakerName: '苏晴' },
          { fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.5, emotionTag: 'sad' },
        ],
      }),
    )
    expect(result?.patches).toEqual([
      { fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.5, emotionTag: 'sad' },
    ])
    expect(result?.droppedPatches).toBe(3)
  })

  it('speakerId 不在当前实体表时丢掉 id，保留合法 speakerName', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerId: 'global:幻觉人', speakerName: '林三', confidence: 0.9 },
        ],
      }),
    )
    expect(result?.patches).toEqual([{ fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.9 }])
  })

  it('speakerId 与 speakerName 都非法 → 单条丢弃；控制字符 / 超长名字不算安全串', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerId: 'global:幻觉人', confidence: 0.9 },
          { fragmentId: 'ch2:p1:f0', speakerName: '林\u0000三', confidence: 0.9 },
          { fragmentId: 'ch2:p2:f0', speakerName: '长'.repeat(41), confidence: 0.9 },
          { fragmentId: 'ch2:p2:f0', speakerId: 'global:苏晴', speakerName: '  苏晴  ', confidence: 0.9 },
        ],
      }),
    )
    expect(result?.patches).toEqual([
      { fragmentId: 'ch2:p2:f0', speakerId: 'global:苏晴', speakerName: '苏晴', confidence: 0.9 },
    ])
    expect(result?.droppedPatches).toBe(3)
  })

  it('同一 fragmentId 重复条目只留第一条', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.9 },
          { fragmentId: 'ch2:p0:f0', speakerName: '苏晴', confidence: 0.9 },
        ],
      }),
    )
    expect(result?.patches).toEqual([{ fragmentId: 'ch2:p0:f0', speakerName: '林三', confidence: 0.9 }])
    expect(result?.droppedPatches).toBe(1)
  })

  it('非对象条目 / fragmentId 非字符串都单独丢弃', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [null, 'x', { fragmentId: 42, speakerName: '林三', confidence: 0.9 }],
      }),
    )
    expect(result).toEqual({
      patches: [],
      aliases: [],
      newEntities: [],
      excludeEntities: [],
      genderUpdates: [],
      droppedPatches: 3,
      droppedAliases: 0,
      droppedNewEntities: 0,
      droppedExcludes: 0,
      droppedGenderUpdates: 0,
    })
  })

  it('允许通过 __narrator__ 将误标对话退回旁白', () => {
    const result = parse(
      JSON.stringify({
        fragmentPatches: [{ fragmentId: 'ch2:p0:f0', speakerId: '__narrator__', confidence: 0.9 }],
      }),
    )
    expect(result?.patches).toEqual([{ fragmentId: 'ch2:p0:f0', speakerId: '__narrator__', confidence: 0.9 }])
  })
})

describe('aliasSuggestions 逐条校验', () => {
  it('只收长度 2 的合法别名对，且禁止指向旁白', () => {
    const result = parse(
      JSON.stringify({
        aliasSuggestions: [
          { a: '林三', b: '三哥' },
          { a: '__narrator__', b: '旁白' },
          { a: '林三' },
          { a: '', b: '三哥' },
          { a: '林\u0000三', b: '三哥' },
          { a: '长'.repeat(41), b: '三哥' },
          { a: '林三', b: '林三' },
          { a: '林三', b: '三哥', c: '多余' },
        ],
      }),
    )
    expect(result?.aliases).toEqual([{ a: '林三', b: '三哥' }])
    expect(result?.droppedAliases).toBe(7)
  })

  it('aliasSuggestions 不是数组时整族按空批计', () => {
    const result = parse(JSON.stringify({ aliasSuggestions: 'nope' }))
    expect(result?.aliases).toEqual([])
  })
})

describe('newEntities 与 excludeEntities 逐条校验', () => {
  it('合法 newEntities 解锁同批 fragmentPatches 里的 speakerId；非法 / 重复 / 旁白 / 原型键丢弃', () => {
    const result = parse(
      JSON.stringify({
        newEntities: [
          { name: '药老', gender: 'male', ageHint: 'elder' },
          { name: '药老', gender: 'female' },
          { name: '__narrator__' },
          { name: '我' },
          { name: '__proto__' },
          { name: '', gender: 'male' },
          { name: '紫妍', gender: 'invalid', ageHint: 'bogus' },
        ],
        fragmentPatches: [
          { fragmentId: 'ch2:p0:f0', speakerId: 'global:药老', speakerName: '药老', confidence: 0.92 },
          { fragmentId: 'ch2:p1:f0', speakerId: 'global:未声明', confidence: 0.9 },
        ],
      }),
    )
    expect(result?.newEntities).toEqual([{ name: '药老', gender: 'male', ageHint: 'elder' }, { name: '紫妍' }])
    expect(result?.droppedNewEntities).toBe(5)
    expect(result?.patches).toEqual([
      { fragmentId: 'ch2:p0:f0', speakerId: 'global:药老', speakerName: '药老', confidence: 0.92 },
    ])
    expect(result?.droppedPatches).toBe(1)
  })

  it('excludeEntities 只收目录内已有实体（裸名可归一到 global:），旁白 / 我 / 未知 / 重复丢弃并计上限', () => {
    const valid = new Set(['global:林三', 'global:龙圣城', 'ch2:黑衣人', PROTAGONIST_I_ENTITY_ID])
    const result = parseDirectorResponse(
      JSON.stringify({
        excludeEntities: [
          '龙圣城',
          'global:龙圣城',
          'ch2:黑衣人',
          '__narrator__',
          PROTAGONIST_I_ENTITY_ID,
          '我',
          '不存在',
          '__proto__',
        ],
      }),
      ids,
      valid,
    )
    expect(result?.excludeEntities).toEqual(['global:龙圣城', 'ch2:黑衣人'])
    expect(result?.droppedExcludes).toBe(6)

    const manyIds = new Set(Array.from({ length: 60 }, (_, i) => `global:词${i}`))
    const capped = parseDirectorResponse(
      JSON.stringify({
        excludeEntities: Array.from({ length: 60 }, (_, i) => `global:词${i}`),
      }),
      ids,
      manyIds,
    )
    expect(capped?.excludeEntities).toHaveLength(50)
    expect(capped?.droppedExcludes).toBe(10)
  })

  it('genderUpdates 校验：只收目录或本批新增实体，旁白/非法性别/未知/重复丢弃', () => {
    const result = parse(
      JSON.stringify({
        newEntities: [{ name: '药老' }],
        genderUpdates: [
          { entityId: 'global:林三', gender: 'male' },
          { entityId: 'global:林三', gender: 'female' },
          { entityId: '苏晴', gender: 'female' },
          { entityId: 'global:药老', gender: 'male' },
          { entityId: '__narrator__', gender: 'male' },
          { entityId: 'global:不存在', gender: 'female' },
          { entityId: 'global:林三', gender: 'unknown' },
        ],
      }),
    )
    expect(result?.genderUpdates).toEqual([
      { entityId: 'global:林三', gender: 'male' },
      { entityId: 'global:苏晴', gender: 'female' },
      { entityId: 'global:药老', gender: 'male' },
    ])
    expect(result?.droppedGenderUpdates).toBe(4)
  })

  it('genderUpdates 上限 60：超出的条目逐条丢弃并计数', () => {
    const many = Array.from({ length: 62 }, (_, i) => `global:角色${i}`)
    const result = parseDirectorResponse(
      JSON.stringify({
        genderUpdates: many.map((id) => ({ entityId: id, gender: 'female' })),
      }),
      ids,
      new Set(many),
    )
    expect(result?.genderUpdates).toHaveLength(60)
    expect(result?.droppedGenderUpdates).toBe(2)
  })
})
