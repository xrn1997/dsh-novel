import { withVoicePreset } from '@dsh-novel/server/services/tts/voice-presets.js'
import { describe, expect, it } from 'vitest'
import type { TtsVoice } from '@dsh-novel/shared/wire.js'
import type { PlanFragmentDraft, ResolvedEntity } from '@dsh-novel/server/services/tts/planner/types.js'
import {
  CAST_WINDOW_SIZE,
  ConflictWindowState,
  SlotCaster,
} from '@dsh-novel/server/services/tts/casting/slot-caster.js'
import type { StoredEntityRecord } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { must } from '../../../../support/fixture.js'

/**
 * 选角引擎的红线：
 * ① 同语种池（zh/unknown）优先、池空仅回退未声明语种的音色；旁白音色在池够用时移出角色候选；
 * ② 静态画像拟合：性别方向明显相反重罚，年龄档中小罚；
 * ③ mentionCount 主角保护：全局历史提及高、对白少的角色仍要拿到优先音色槽；
 * ④ 6 轮滑窗防冲突着色 + 显式 collisionBudgetExceeded + EXTRA 按 LRU 复用；
 * ⑤ 分引擎锁定：锁定只在写它的引擎上生效，切引擎不删旧锁。
 */

const ZH_VOICES: TtsVoice[] = [
  { id: '冰糖', name: '冰糖' },
  { id: '茉莉', name: '茉莉' },
  { id: '苏打', name: '苏打' },
  { id: '白桦', name: '白桦' },
]

const EN_VOICES: TtsVoice[] = [
  { id: 'Mia', name: 'Mia' },
  { id: 'Dean', name: 'Dean' },
]

function voiceOf(id: string, name = id): TtsVoice {
  return { id, name }
}

function entityOf(entityId: string, over: Partial<ResolvedEntity> = {}): ResolvedEntity {
  return {
    entityId,
    displayName: entityId.replace(/^global:/u, ''),
    aliases: [entityId],
    namespace: entityId.startsWith('ch') ? 'chapter' : 'global',
    mentionCount: 1,
    dialogueCount: 1,
    genderScore: 0,
    ageHint: 'unknown',
    ...over,
  }
}

function storedOf(over: Partial<StoredEntityRecord> = {}): StoredEntityRecord {
  return {
    entityId: 'global:x',
    displayName: 'x',
    aliases: [],
    mentionCount: 1,
    dialogueCount: 1,
    genderScore: 0,
    ageHint: 'unknown',
    roleTier: 'supporting',
    ...over,
  }
}

/** 一句对白（只带选角关心的字段；`speakerEntityId` 是归因结果）。 */
function fragOf(
  speakerEntityId: string,
  index: number,
  kind: PlanFragmentDraft['kind'] = 'dialogue',
): PlanFragmentDraft {
  return {
    id: `ch0:p${index}:f0`,
    paragraphIndex: index,
    fragmentIndex: 0,
    charStart: 0,
    charEnd: 4,
    text: `第${index}句。`,
    kind,
    hasOpenQuote: kind !== 'narration',
    hasCloseQuote: kind !== 'narration',
    speakerEntityId,
    speakerDisplayName: speakerEntityId.replace(/^global:/u, ''),
    confidence: 1,
    attributionSource: 'explicit-verb',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 150,
    isLowConfidence: false,
  }
}

function castOf(input: Parameters<SlotCaster['cast']>[0]): ReturnType<SlotCaster['cast']> {
  return new SlotCaster().cast({ ...input, availableVoices: input.availableVoices.map(withVoicePreset) })
}

function castItem(result: ReturnType<SlotCaster['cast']>, speakerId: string) {
  return must(
    result.castSummary.find((item) => item.speakerId === speakerId),
    `cast item ${speakerId}`,
  )
}

describe('SlotCaster · 同语种池与旁白让位', () => {
  it('目录语言排除玲子，按性别与年龄匹配未入预置表的中文音色', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [
        { id: 'jp', name: '玲子', language: 'ja', gender: 'female', ageGroup: 'elder' },
        { id: 'm', name: '男声', language: 'zh', gender: 'male', ageGroup: 'elder' },
        { id: 'young', name: '少女', language: 'zh', gender: 'female', ageGroup: 'teen' },
        { id: 'f', name: '老奶奶', language: 'zh', gender: 'female', ageGroup: 'elder' },
      ],
      entities: [entityOf('global:祖母', { genderScore: 1, ageHint: 'elder' })],
      storedEntities: {},
      fragments: [fragOf('global:祖母', 0)],
    })
    expect(castItem(result, 'global:祖母').voiceId).toBe('f')
  })

  it('目标语种 zh：英文音色不进池；池全空仅回退未声明语种（不强塞显式异语种）', () => {
    const zhOnly = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [...ZH_VOICES, ...EN_VOICES],
      entities: [entityOf('global:林远', { genderScore: -1 })],
      storedEntities: {},
      fragments: [fragOf('global:林远', 0)],
    })
    expect(['冰糖', '茉莉', '苏打', '白桦']).toContain(castItem(zhOnly, 'global:林远').voiceId)

    const fallback = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: EN_VOICES,
      entities: [entityOf('global:林远', { genderScore: -1 })],
      storedEntities: {},
      fragments: [fragOf('global:林远', 0)],
    })
    expect(['Mia', 'Dean']).toContain(castItem(fallback, 'global:林远').voiceId)

    const explicitForeignOnly = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [
        { id: 'ja-1', name: '玲子', language: 'ja', gender: 'female' },
        { id: 'en-1', name: 'Tom', language: 'en', gender: 'male' },
      ],
      entities: [entityOf('global:林远', { genderScore: -1 })],
      storedEntities: {},
      fragments: [fragOf('global:林远', 0)],
    })
    expect(castItem(explicitForeignOnly, 'global:林远').voiceId).toBeUndefined()
  })

  it('池里至少两枚音色时把旁白移出角色候选；池只剩旁白一枚时不剔（否则角色全哑）', () => {
    const rich = castOf({
      engineId: 'e',
      narratorVoiceId: '冰糖',
      availableVoices: ZH_VOICES,
      entities: [entityOf('global:苏晴', { genderScore: 1 })],
      storedEntities: {},
      fragments: [fragOf('global:苏晴', 0)],
    })
    expect(castItem(rich, 'global:苏晴').voiceId).not.toBe('冰糖')

    const lonely = castOf({
      engineId: 'e',
      narratorVoiceId: '冰糖',
      availableVoices: [voiceOf('冰糖')],
      entities: [entityOf('global:苏晴', { genderScore: 1 })],
      storedEntities: {},
      fragments: [fragOf('global:苏晴', 0)],
    })
    expect(castItem(lonely, 'global:苏晴').voiceId).toBe('冰糖')
  })
})

describe('SlotCaster · 静态画像拟合', () => {
  it('性别方向明显相反的音色被重罚：女角色拿女声、男角色拿男声', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打')],
      entities: [entityOf('global:苏晴', { genderScore: 1 }), entityOf('global:林远', { genderScore: -1 })],
      storedEntities: {},
      fragments: [fragOf('global:苏晴', 0), fragOf('global:林远', 1)],
    })
    expect(castItem(result, 'global:苏晴').voiceId).toBe('冰糖')
    expect(castItem(result, 'global:林远').voiceId).toBe('苏打')
  })

  it('未入预置表的自定义音色保持中性基线：性别未知的角色照常分到它', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('mystery', 'Mystery')],
      entities: [entityOf('global:路人')],
      storedEntities: {},
      fragments: [fragOf('global:路人', 0)],
    })
    expect(castItem(result, 'global:路人').voiceId).toBe('mystery')
  })

  it('本章没有性别证据时回退全局历史 genderScore（不被单章未知冲成中性）', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('Dean'), voiceOf('Mia')],
      targetLang: 'en',
      entities: [entityOf('global:苏晴', { genderScore: 0 })],
      storedEntities: {
        'global:苏晴': storedOf({ entityId: 'global:苏晴', genderScore: 1 }),
      },
      fragments: [fragOf('global:苏晴', 0)],
    })
    expect(castItem(result, 'global:苏晴').voiceId, '历史线索是女声 → 拿女声').toBe('Mia')
  })

  it('用户显式未知是中性，不按“没有证据”回退全局历史', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('Dean'), voiceOf('Mia')],
      targetLang: 'en',
      entities: [entityOf('global:苏晴', { genderScore: 0, genderOverride: 'unknown' })],
      storedEntities: {
        'global:苏晴': storedOf({ entityId: 'global:苏晴', genderScore: 1 }),
      },
      fragments: [fragOf('global:苏晴', 0)],
    })
    expect(castItem(result, 'global:苏晴').voiceId, '显式未知不得被历史女声吞掉').toBe('Dean')
  })

  it('本章年龄未知时回退全局历史 ageHint（老年/孩童线索不被单章未知抹掉）', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      // ASCII id 排序（voc_b86… < voc_rh6…）会先拿 .35 岁那支；回退 ageHint 后才轮到 .15 岁那支
      availableVoices: [voiceOf('voc_b86bfwct4cjn'), voiceOf('voc_rh6e8hdbraz6')],
      entities: [entityOf('global:孩童', { genderScore: 0, ageHint: 'unknown' })],
      storedEntities: {
        'global:孩童': storedOf({ entityId: 'global:孩童', ageHint: 'child' }),
      },
      fragments: [fragOf('global:孩童', 0)],
    })
    expect(castItem(result, 'global:孩童').voiceId).toBe('voc_rh6e8hdbraz6')
  })
})

describe('SlotCaster · mentionCount 主角保护', () => {
  it('全局历史提及高但对白少的主角仍拿到优先音色槽（不被单章对白数挤掉）', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打')],
      entities: [
        // 本章只有旁白提到他、一句对白都没有
        entityOf('global:林远', { mentionCount: 1, dialogueCount: 0, genderScore: -1 }),
        entityOf('global:龙套', { mentionCount: 2, dialogueCount: 3, genderScore: 1 }),
        entityOf('ch0:黑衣人', { mentionCount: 1, dialogueCount: 2, genderScore: -1 }),
      ],
      storedEntities: {
        'global:林远': storedOf({
          entityId: 'global:林远',
          mentionCount: 900,
          dialogueCount: 2,
          genderScore: -1,
          roleTier: 'main',
        }),
      },
      fragments: [fragOf('global:龙套', 0), fragOf('ch0:黑衣人', 1), fragOf('global:龙套', 2)],
    })
    const lead = castItem(result, 'global:林远')
    expect(lead.mentionCount, 'summary 报全局历史提及数').toBe(900)
    expect(lead.voiceId, '主角保护：即使本章零对白也要有音色槽').toBeDefined()
    // 两个主要角色（林远 / 龙套）音色不同；章内临时角色按 LRU 复用
    expect(lead.voiceId).not.toBe(castItem(result, 'global:龙套').voiceId)
    expect(result.collisionBudgetExceeded).toBe(true)
  })
})

describe('SlotCaster · 滑窗防冲突与显式碰撞预算', () => {
  it('活跃说话人数 >= 同语种音色数 → collisionBudgetExceeded；未超预算时 false', () => {
    const twoVoices = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打')],
      entities: [
        entityOf('global:甲', { genderScore: 1 }),
        entityOf('global:乙', { genderScore: -1 }),
        entityOf('global:丙'),
      ],
      storedEntities: {},
      fragments: [fragOf('global:甲', 0), fragOf('global:乙', 1), fragOf('global:丙', 2)],
    })
    expect(twoVoices.collisionBudgetExceeded).toBe(true)

    const threeVoices = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打'), voiceOf('茉莉'), voiceOf('白桦')],
      entities: [
        entityOf('global:甲', { genderScore: 1 }),
        entityOf('global:乙', { genderScore: -1 }),
        entityOf('global:丙'),
      ],
      storedEntities: {},
      fragments: [fragOf('global:甲', 0), fragOf('global:乙', 1), fragOf('global:丙', 2)],
    })
    expect(threeVoices.collisionBudgetExceeded).toBe(false)
    const ids = threeVoices.castSummary.map((item) => item.voiceId)
    expect(new Set(ids).size, '池够用时三个角色各拿一个不同音色').toBe(3)
  })

  it('旁白不占槽：纯旁白章 cast 后滑窗为空', () => {
    const caster = new SlotCaster()
    caster.cast({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖')],
      entities: [],
      storedEntities: {},
      fragments: [{ ...fragOf('__narrator__', 0), kind: 'narration', speakerEntityId: '__narrator__' }],
      chapterIndex: 1,
    })
    expect(caster.window.size).toBe(0)
  })

  it('滑窗只记对白（旁白不占槽）：6 轮后最老一条被挤出', () => {
    const window = new ConflictWindowState()
    expect(CAST_WINDOW_SIZE).toBe(6)
    for (let i = 0; i < 7; i += 1) window.record(`speaker-${i}`, `voice-${i}`, 0)
    expect(window.size).toBe(6)
    expect(window.recent()[0]?.speakerId).toBe('speaker-1')
    // 自己用过的音色不算「别人的近期音色」
    window.record('speaker-1', 'solo-voice', 0)
    expect(window.voicesUsedByOthers('speaker-1').has('solo-voice')).toBe(false)
    expect(window.voicesUsedByOthers('speaker-1').has('voice-2'), '别人用过的仍算冲突').toBe(true)
  })

  it('非连续跳章清空滑窗；连续下一章与同章重排都保留', () => {
    const window = new ConflictWindowState()
    window.record('a', 'v1', 1)
    window.record('a', 'v1', 2)
    expect(window.size, '连续章保留').toBe(2)
    window.enterChapter(5)
    expect(window.size, '跳章清空').toBe(0)
    window.record('a', 'v1', 5)
    window.record('a', 'v1', 5)
    expect(window.size, '同章重排保留').toBe(2)
  })

  it('跨章连续时主角保持同一音色（不会每章换声）', () => {
    const caster = new SlotCaster()
    const base = {
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('茉莉')],
      entities: [entityOf('global:苏晴', { genderScore: 1 })],
      storedEntities: {},
      fragments: [fragOf('global:苏晴', 0)],
    }
    const first = caster.cast({ ...base, chapterIndex: 1 })
    const second = caster.cast({ ...base, chapterIndex: 2 })
    expect(castItem(second, 'global:苏晴').voiceId).toBe(castItem(first, 'global:苏晴').voiceId)
  })

  it('没显式给章号时从片段 id 推断：跳章仍清空滑窗（调用方不必记得传 chapterIndex）', () => {
    const caster = new SlotCaster()
    const at = (chapter: number): PlanFragmentDraft => ({
      ...fragOf('global:苏晴', 0),
      id: `ch${chapter}:p0:f0`,
    })
    const input = {
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('茉莉')],
      entities: [entityOf('global:苏晴', { genderScore: 1 })],
      storedEntities: {},
    }
    caster.cast({ ...input, fragments: [at(1)] })
    caster.cast({ ...input, fragments: [at(2)] })
    expect(caster.window.size, '连续章保留').toBe(2)
    caster.cast({ ...input, fragments: [at(5)] })
    expect(caster.window.size, '跳章清空后只留本章这一条').toBe(1)
  })

  it('reset 与跳章都清掉 LRU 的 lastUse：不把上一段 / 上一本书的账带进新章', () => {
    const window = new ConflictWindowState()
    window.record('a', 'v1', 1)
    expect(window.lastUsedAt('v1')).toBeGreaterThan(0)
    window.reset()
    expect(window.lastUsedAt('v1')).toBe(0)

    window.record('a', 'v2', 1)
    window.enterChapter(5)
    expect(window.lastUsedAt('v2')).toBe(0)
  })

  it('计划命中缓存时 observe 补记本章对白；同章重复命中不重复记账', () => {
    const caster = new SlotCaster()
    const result = caster.cast({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('茉莉')],
      entities: [entityOf('global:苏晴', { genderScore: 1 })],
      storedEntities: {},
      fragments: [fragOf('global:苏晴', 0)],
      chapterIndex: 3,
    })
    expect(caster.window.size).toBe(1)

    const fresh = new SlotCaster()
    fresh.observe(result.fragments, 3)
    expect(fresh.window.size).toBe(1)
    expect(fresh.window.recent()[0]?.speakerId).toBe('global:苏晴')
    fresh.observe(result.fragments, 3)
    expect(fresh.window.size, '同章重复命中不再记账').toBe(1)
  })
})

describe('SlotCaster · 分引擎音色锁定', () => {
  const stored: Record<string, StoredEntityRecord> = {
    'global:林远': storedOf({
      entityId: 'global:林远',
      mentionCount: 50,
      genderScore: -1,
      roleTier: 'main',
      lockedVoicesByEngine: { 'dsh-xiaomi-tts': '白桦' },
    }),
  }

  it('锁定引擎上直接采用锁定音色并标 locked', () => {
    const result = castOf({
      engineId: 'dsh-xiaomi-tts',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打'), voiceOf('白桦')],
      entities: [entityOf('global:林远', { genderScore: -1 })],
      storedEntities: stored,
      fragments: [fragOf('global:林远', 0)],
    })
    const item = castItem(result, 'global:林远')
    expect(item.voiceId).toBe('白桦')
    expect(item.locked).toBe(true)
    expect(item.lockMissingOnEngine).toBeUndefined()
  })

  it('换到没有这支音色的引擎：正常适配并标 lockMissingOnEngine，旧引擎的锁不被改写', () => {
    const result = castOf({
      engineId: 'http:other',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打')],
      entities: [entityOf('global:林远', { genderScore: -1 })],
      storedEntities: stored,
      fragments: [fragOf('global:林远', 0)],
    })
    const item = castItem(result, 'global:林远')
    expect(item.voiceId).toBe('苏打')
    expect(item.locked).not.toBe(true)
    expect(item.lockMissingOnEngine).toBe(true)
    // SlotCaster 只读 stored：旧引擎的锁定原样保留
    expect(stored['global:林远']?.lockedVoicesByEngine?.['dsh-xiaomi-tts']).toBe('白桦')
  })
})
describe('SlotCaster · 门槛受控 KM 与社区复用', () => {
  it('预置覆盖足且两个可配对实体 → 走 KM；用户锁定音色先冻结，不进匹配池', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打'), voiceOf('茉莉'), voiceOf('白桦')],
      entities: [
        entityOf('global:甲', { genderScore: 1 }),
        entityOf('global:乙', { genderScore: -1 }),
        entityOf('global:丙', { genderScore: 1 }),
      ],
      storedEntities: {
        'global:甲': storedOf({
          entityId: 'global:甲',
          genderScore: 1,
          lockedVoicesByEngine: { e: '茉莉' },
        }),
      },
      fragments: [fragOf('global:甲', 0), fragOf('global:乙', 1), fragOf('global:丙', 2)],
    })
    expect(result.strategy).toBe('km')
    expect(castItem(result, 'global:甲').voiceId, '锁定音色原样保留').toBe('茉莉')
    expect(castItem(result, 'global:甲').locked).toBe(true)
    expect(castItem(result, 'global:乙').voiceId).not.toBe('茉莉')
    expect(castItem(result, 'global:丙').voiceId).not.toBe('茉莉')
  })

  it('预置画像覆盖不足 50% → 退回 静态贪心', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('自定义甲'), voiceOf('自定义乙'), voiceOf('自定义丙')],
      entities: [entityOf('global:甲', { genderScore: 1 }), entityOf('global:乙', { genderScore: -1 })],
      storedEntities: {},
      fragments: [fragOf('global:甲', 0), fragOf('global:乙', 1)],
    })
    expect(result.strategy).toBe('greedy')
    expect(castItem(result, 'global:甲').voiceId).toBeDefined()
    expect(castItem(result, 'global:乙').voiceId).toBeDefined()
  })

  it('实体多于音色：KM 只覆盖前 N 个高权重实体，其余不虚构音色', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打')],
      entities: [
        entityOf('global:甲', { genderScore: 1, mentionCount: 10 }),
        entityOf('global:乙', { genderScore: -1, mentionCount: 9 }),
        entityOf('global:丙', { genderScore: 1, mentionCount: 8 }),
      ],
      storedEntities: {},
      fragments: [fragOf('global:甲', 0), fragOf('global:乙', 1), fragOf('global:丙', 2)],
    })
    expect(result.strategy).toBe('km')
    const assigned = result.castSummary.filter((item) => item.voiceId !== undefined)
    expect(assigned).toHaveLength(2)
    expect(new Set(assigned.map((item) => item.voiceId)).size).toBe(2)
    expect(castItem(result, 'global:丙').voiceId).toBeUndefined()
  })

  it('同社区近期音色避让：不同社区久未同台的那一支优先复用', () => {
    const caster = new SlotCaster()
    caster.window.record('global:旧甲', '冰糖', 0, 1)
    caster.window.record('global:旧乙', '茉莉', 0, 2)
    const result = caster.cast({
      engineId: 'e',
      narratorVoiceId: '',
      availableVoices: [voiceOf('冰糖'), voiceOf('茉莉')],
      entities: [entityOf('global:丙', { genderScore: 1, ageHint: 'child' })],
      storedEntities: {
        'global:丙': storedOf({ entityId: 'global:丙', genderScore: 1, ageHint: 'child', communityId: 1 }),
      },
      fragments: [fragOf('global:丙', 0)],
      chapterIndex: 1,
    })
    // 画像上「冰糖」更贴孩童女声，但它与丙同属社区 1（旧甲用过）；「茉莉」来自社区 2，优先跨阵营复用
    expect(castItem(result, 'global:丙').voiceId).toBe('茉莉')
    expect(caster.window.recent().every((entry) => entry.communityId !== undefined)).toBe(true)
  })

  it('book-graph 中 stored.roleTier === main 即使本章 mentionCount 较低仍保住 MAIN 槽', () => {
    const result = castOf({
      engineId: 'e',
      narratorVoiceId: 'v0',
      availableVoices: [voiceOf('冰糖'), voiceOf('苏打'), voiceOf('茉莉')],
      entities: [
        entityOf('global:hero', { mentionCount: 1, dialogueCount: 1 }),
        entityOf('global:passer', { mentionCount: 5, dialogueCount: 5 }),
        entityOf('global:side', { mentionCount: 4, dialogueCount: 4 }),
      ],
      storedEntities: {
        'global:hero': storedOf({ entityId: 'global:hero', mentionCount: 50, dialogueCount: 40, roleTier: 'main' }),
        'global:passer': storedOf({ entityId: 'global:passer', mentionCount: 5, dialogueCount: 5, roleTier: 'extra' }),
      },
      fragments: [fragOf('global:hero', 0), fragOf('global:passer', 1), fragOf('global:side', 2)],
    })
    expect(castItem(result, 'global:hero').voiceId).toBeDefined()
    expect(result.castSummary[0]?.speakerId).toBe('global:hero')
  })
})
