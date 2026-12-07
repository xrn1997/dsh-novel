import { describe, expect, it } from 'vitest'
import {
  effectiveEntityOverrideLookup,
  excludedEntityIds,
  namespaceKeyOf,
  resolveEntities,
  userProtectedKeys,
} from '../../../../src/services/tts/graph/entity-resolver.js'
import { NARRATOR_ENTITY_ID } from '../../../../src/services/tts/planner/types.js'
import type {
  EntityConstraint,
  MentionRecord,
  PlanFragmentDraft,
  ResolvedEntity,
} from '../../../../src/services/tts/planner/types.js'

/**
 * 实体图谱的钉子：命名空间隔离（`global:*` vs `chXX:*`）+ 可重放并查集。
 * 用户约束必须能**精确撤销**——删掉一条 alias 再跑，连通分量与别名表要 100% 回到撤销前；
 * 这正是「并查集每次从头重放」而不是增量改状态的直接可测后果。
 */

function mention(
  name: string,
  over: Partial<MentionRecord> = {},
): MentionRecord {
  return {
    surface: name,
    normalizedKey: name,
    namespace: 'global',
    paragraphIndex: 0,
    charOffset: 0,
    inQuote: false,
    roleHint: 'none',
    genderHint: 'unknown',
    ageHint: 'unknown',
    contextWeight: 0.5,
    ...over,
  }
}

function draft(speakerEntityId: string, over: Partial<PlanFragmentDraft> = {}): PlanFragmentDraft {
  const text = over.text ?? '对白'
  const charStart = over.charStart ?? 0
  return {
    id: over.id ?? `ch1:p0:f${over.fragmentIndex ?? 0}`,
    paragraphIndex: over.paragraphIndex ?? 0,
    fragmentIndex: over.fragmentIndex ?? 0,
    charStart,
    charEnd: charStart + text.length,
    text,
    kind: over.kind ?? 'dialogue',
    hasOpenQuote: false,
    hasCloseQuote: false,
    speakerEntityId,
    speakerDisplayName: over.speakerDisplayName ?? speakerEntityId.replace(/^global:/u, ''),
    confidence: over.confidence ?? 0.9,
    attributionSource: over.attributionSource ?? 'explicit-verb',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 0,
    isLowConfidence: false,
    ...over,
  }
}

function constraint(
  kind: EntityConstraint['kind'],
  a: string,
  b: string | undefined,
  source: EntityConstraint['source'],
  extra: Partial<EntityConstraint> = {},
): EntityConstraint {
  return {
    id: `${kind}-${a}-${b ?? ''}-${source}`,
    kind,
    a,
    source,
    weight: 1,
    createdAt: 1,
    ...(b === undefined ? {} : { b }),
    ...extra,
  }
}

function aliasesOf(entity: ResolvedEntity): string[] {
  return [...entity.aliases].sort()
}

function snapshot(entities: readonly ResolvedEntity[]): { id: string; aliases: string[] }[] {
  return entities
    .map((e) => ({ id: e.entityId, aliases: aliasesOf(e) }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

describe('namespaceKeyOf', () => {
  it('全局走 global:<归一化名>，章内临时角色走 ch<章号>:<标签>', () => {
    expect(namespaceKeyOf(' 苏晴 ', 'global', 1)).toBe('global:苏晴')
    expect(namespaceKeyOf('黑衣 人', 'chapter', 1)).toBe('ch1:黑衣人')
    expect(namespaceKeyOf('黑衣人', 'chapter', 10)).toBe('ch10:黑衣人')
  })
})

describe('resolveEntities：命名空间隔离', () => {
  it('ch1:黑衣人与 ch10:黑衣人 不合并（除非用户显式 alias）', () => {
    const fragments = [
      draft('ch1:黑衣人', { id: 'ch1:p0:f1' }),
      draft('ch10:黑衣人', { id: 'ch10:p0:f1' }),
    ]
    const separate = resolveEntities([], [], fragments, 1)
    expect(separate.entities.filter((e) => e.displayName === '黑衣人')).toHaveLength(2)

    const merged = resolveEntities(
      [],
      [constraint('alias', 'ch1:黑衣人', 'ch10:黑衣人', 'user')],
      fragments,
      1,
    )
    expect(merged.entities.filter((e) => e.displayName === '黑衣人')).toHaveLength(1)
  })

  it('同名但一个 global、一个章内角色，不隐式合并', () => {
    const mentions = [
      mention('黑衣人', { namespace: 'chapter' }),
      mention('黑衣人', { namespace: 'global', paragraphIndex: 1 }),
    ]
    const fragments = [draft('ch1:黑衣人'), draft('global:黑衣人', { id: 'ch1:p1:f1' })]
    const { entities } = resolveEntities(mentions, [], fragments, 1)
    const black = entities.filter((e) => e.displayName === '黑衣人')
    expect(black).toHaveLength(2)
    expect(new Set(black.map((e) => e.entityId))).toEqual(new Set(['ch1:黑衣人', 'global:黑衣人']))
  })
})

describe('resolveEntities：2–4 字姓名禁前缀合并', () => {
  it('林明远与林明哲不因前缀相同合并', () => {
    const mentions = [mention('林明远'), mention('林明哲', { paragraphIndex: 1 })]
    const fragments = [
      draft('global:林明远', { id: 'ch1:p0:f1' }),
      draft('global:林明哲', { id: 'ch1:p1:f1' }),
    ]
    const { entities } = resolveEntities(mentions, [], fragments, 1)
    expect(entities.filter((e) => e.entityId === 'global:林明远')).toHaveLength(1)
    expect(entities.filter((e) => e.entityId === 'global:林明哲')).toHaveLength(1)
    expect(entities).toHaveLength(2)
  })
})

describe('resolveEntities：可重放 alias 与精确撤销', () => {
  const mentions = [mention('老林'), mention('林明远', { paragraphIndex: 1 })]
  const fragments = [
    draft('global:老林', { id: 'ch1:p0:f1' }),
    draft('global:林明远', { id: 'ch1:p1:f1' }),
  ]
  const alias: EntityConstraint = constraint('alias', 'global:老林', 'global:林明远', 'user', { id: 'user-alias-1' })

  it('加入 user alias 后合并，representative 优先全名', () => {
    const merged = resolveEntities(mentions, [alias], fragments, 1)
    expect(merged.entities).toHaveLength(1)
    const entity = merged.entities[0]
    expect(entity?.entityId).toBe('global:林明远')
    expect(entity?.displayName).toBe('林明远')
    expect(aliasesOf(entity as ResolvedEntity)).toEqual(['林明远', '老林'])
    expect(merged.fragments.map((f) => f.speakerEntityId)).toEqual(['global:林明远', 'global:林明远'])
    expect(merged.fragments.map((f) => f.speakerDisplayName)).toEqual(['林明远', '林明远'])
  })

  it('删掉 alias 重跑：连通分量与别名表 100% 回到基线', () => {
    const baseline = resolveEntities(mentions, [], fragments, 1)
    const withAlias = resolveEntities(mentions, [alias], fragments, 1)
    const undone = resolveEntities(mentions, [], fragments, 1)
    expect(withAlias.entities).toHaveLength(1)
    expect(baseline.entities).toHaveLength(2)
    // 先证明 alias 真的改变了图：否则拿两个空约束结果自比，撤销断言恒真
    expect(snapshot(withAlias.entities), 'alias 必须生效').not.toEqual(snapshot(baseline.entities))
    expect(undone.entities.some((entity) => entity.entityId === 'global:老林'), '撤销后两条实体各自回来').toBe(true)
    expect(snapshot(undone.entities)).toEqual(snapshot(baseline.entities))
    expect(undone.fragments.map((f) => f.speakerEntityId)).toEqual(baseline.fragments.map((f) => f.speakerEntityId))
  })

  it('同一约束清单重复调用结果恒等（重放确定性）', () => {
    const a = resolveEntities(mentions, [alias], fragments, 1)
    const b = resolveEntities(mentions, [alias], fragments, 1)
    expect(snapshot(b.entities)).toEqual(snapshot(a.entities))
    expect(b.fragments).toEqual(a.fragments)
  })
})

describe('resolveEntities：not-same 阻断', () => {
  it('user 级 not-same 阻断 director 级 alias', () => {
    const mentions = [mention('林明远'), mention('林明哲', { paragraphIndex: 1 })]
    const fragments = [
      draft('global:林明远', { id: 'ch1:p0:f1' }),
      draft('global:林明哲', { id: 'ch1:p1:f1' }),
    ]
    const constraints = [
      constraint('not-same', 'global:林明远', 'global:林明哲', 'user'),
      constraint('alias', 'global:林明远', 'global:林明哲', 'director'),
    ]
    const { entities } = resolveEntities(mentions, constraints, fragments, 1)
    expect(entities).toHaveLength(2)
  })

  it('没有 not-same 时 director alias 正常合并', () => {
    const mentions = [mention('林明远'), mention('林明哲', { paragraphIndex: 1 })]
    const fragments = [
      draft('global:林明远', { id: 'ch1:p0:f1' }),
      draft('global:林明哲', { id: 'ch1:p1:f1' }),
    ]
    const { entities } = resolveEntities(
      mentions,
      [constraint('alias', 'global:林明远', 'global:林明哲', 'director')],
      fragments,
      1,
    )
    expect(entities).toHaveLength(1)
  })
})

describe('resolveEntities：性别/年龄覆写与计数', () => {
  it('gender/age 约束覆盖提及线索', () => {
    const mentions = [mention('苏晴', { genderHint: 'female', ageHint: 'teen' })]
    const fragments = [draft('global:苏晴')]
    const constraints: EntityConstraint[] = [
      constraint('gender', 'global:苏晴', undefined, 'user', { value: 'male' }),
      constraint('age', 'global:苏晴', undefined, 'user', { value: 'elder' }),
    ]
    const { entities } = resolveEntities(mentions, constraints, fragments, 1)
    const entity = entities[0]
    expect(entity?.genderScore).toBe(-100)
    expect(entity?.ruleGenderScore, '累积分只留规则线索，覆盖不落库').toBe(1)
    expect(entity?.genderOverride).toBe('male')
    expect(entity?.ageHint).toBe('elder')
  })

  it('显式 unknown 覆盖与「本章无证据」不折叠：投影分归零、规则分仍留', () => {
    const mentions = [mention('苏晴', { genderHint: 'female' })]
    const fragments = [draft('global:苏晴')]
    const constraints: EntityConstraint[] = [
      constraint('gender', 'global:苏晴', undefined, 'user', { value: 'unknown' }),
    ]
    const { entities } = resolveEntities(mentions, constraints, fragments, 1)
    expect(entities[0]?.genderScore).toBe(0)
    expect(entities[0]?.ruleGenderScore).toBe(1)
    expect(entities[0]?.ruleGenderMentions).toBe(1)
    expect(entities[0]?.genderOverride).toBe('unknown')
  })

  it('男女线索正好抵消也留下证据条数：0 分不是「本章没线索」', () => {
    const mentions = [
      ...Array.from({ length: 5 }, (_, i) => mention('苏晴', { genderHint: 'female', paragraphIndex: i })),
      ...Array.from({ length: 5 }, (_, i) => mention('苏晴', { genderHint: 'male', paragraphIndex: i + 5 })),
    ]
    const { entities } = resolveEntities(mentions, [], [draft('global:苏晴')], 1)
    expect(entities[0]?.ruleGenderScore).toBe(0)
    expect(entities[0]?.ruleGenderMentions, '5 男 5 女 = 10 条证据，不是缺席').toBe(10)
  })

  it('mentionCount / dialogueCount 统计同一连通分量', () => {
    const mentions = [mention('苏晴'), mention('苏晴', { paragraphIndex: 1 })]
    const fragments = [
      draft('global:苏晴', { id: 'ch1:p0:f1' }),
      draft('global:苏晴', { id: 'ch1:p0:f2', kind: 'inner-monologue' }),
      draft('__narrator__', { id: 'ch1:p1:f1', kind: 'narration', attributionSource: 'fallback-narrator' }),
    ]
    const { entities } = resolveEntities(mentions, [], fragments, 1)
    const su = entities.find((e) => e.entityId === 'global:苏晴')
    expect(su?.mentionCount).toBe(2)
    expect(su?.dialogueCount).toBe(2)
  })
})

describe('resolveEntities：同章称谓自动合并', () => {
  it('同章的 X 与 X+称谓 并成一人；not-same 可以阻断', () => {
    const mentions = [mention('王林'), mention('王林师兄')]
    const fragments = [
      draft('global:王林', { id: 'ch1:p0:f1' }),
      draft('global:王林师兄', { id: 'ch1:p0:f2' }),
    ]
    const auto = resolveEntities(mentions, [], fragments, 1)
    expect(auto.entities).toHaveLength(1)
    expect(auto.entities[0]?.aliases).toEqual(['王林', '王林师兄'])

    const blocked = resolveEntities(
      mentions,
      [constraint('not-same', 'global:王林', 'global:王林师兄', 'user')],
      fragments,
      1,
    )
    expect(blocked.entities).toHaveLength(2)
  })
})

describe('resolveEntities：exclude-entity 剔除与精确撤销', () => {
  it('标非角色后实体消失、台词退回旁白；删掉约束 100% 回到原样', () => {
    const mentions = [mention('计划先'), mention('叶尘')]
    const fragments = [
      draft('global:计划先', { id: 'ch1:p0:f1' }),
      draft('global:叶尘', { id: 'ch1:p1:f1' }),
    ]
    const base = resolveEntities(mentions, [], fragments, 1)
    expect(base.entities.map((e) => e.entityId)).toContain('global:计划先')
    expect(base.fragments[0]?.speakerEntityId).toBe('global:计划先')

    const cut = resolveEntities(
      mentions,
      [constraint('exclude-entity', 'global:计划先', undefined, 'user')],
      fragments,
      1,
    )
    expect(cut.entities.map((e) => e.entityId)).not.toContain('global:计划先')
    expect(cut.fragments[0]?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(cut.fragments[0]?.attributionSource).toBe('fallback-narrator')
    expect(cut.fragments[1]?.speakerEntityId).toBe('global:叶尘')
    expect(cut.representativeOf('global:计划先')).toBe(NARRATOR_ENTITY_ID)

    const restored = resolveEntities(mentions, [], fragments, 1)
    expect(snapshot(restored.entities)).toEqual(snapshot(base.entities))
    expect(restored.fragments).toEqual(base.fragments)
  })

  it('剔除按代表键生效：整条 alias 连通分量一起消失', () => {
    const mentions = [mention('林远'), mention('林远师兄')]
    const fragments = [draft('global:林远师兄')]
    const alias = constraint('alias', 'global:林远', 'global:林远师兄', 'user')
    const merged = resolveEntities(mentions, [alias], fragments, 1)
    expect(merged.entities).toHaveLength(1)
    const representative = merged.entities[0]?.entityId

    const cut = resolveEntities(mentions, [
      alias,
      constraint('exclude-entity', representative ?? '', undefined, 'user'),
    ], fragments, 1)
    expect(cut.entities).toHaveLength(0)
    expect(cut.fragments[0]?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
  })

  it('导演级 exclude-entity 软剔除有效且可撤销，但 user 约束与音色锁恒胜导演', () => {
    const dirExcludeGhost = constraint('exclude-entity', 'global:龙圣城', undefined, 'director')
    const dirExcludeLocked = constraint('exclude-entity', 'global:苏晴', undefined, 'director')
    const dirExcludeUserRef = constraint('exclude-entity', 'global:林三', undefined, 'director')
    const userAlias = constraint('alias', 'global:林三', 'global:三哥', 'user')

    const excluded = excludedEntityIds(
      [dirExcludeGhost, dirExcludeLocked, dirExcludeUserRef, userAlias],
      new Set(['global:苏晴']),
    )
    expect(excluded.has('global:龙圣城')).toBe(true)
    expect(excluded.has('global:苏晴'), '用户锁定音色的角色不受导演 exclude 影响').toBe(false)
    expect(excluded.has('global:林三'), '用户约束引用的角色不受导演 exclude 影响').toBe(false)

    // 用户自己的 exclude 仍能覆盖一切
    const userOverride = excludedEntityIds(
      [dirExcludeLocked, constraint('exclude-entity', 'global:苏晴', undefined, 'user')],
      new Set(['global:苏晴']),
    )
    expect(userOverride.has('global:苏晴')).toBe(true)
  })

  it('重放与视图同一判据：导演 exclude 不剔除用户锁了音色的实体', () => {
    const mentions = [mention('苏晴')]
    const fragments = [draft('global:苏晴')]
    const dirExclude = constraint('exclude-entity', 'global:苏晴', undefined, 'director')

    const unprotected = resolveEntities(mentions, [dirExclude], fragments, 1)
    expect(unprotected.entities).toHaveLength(0)
    expect(unprotected.fragments[0]?.attributionSource).toBe('fallback-narrator')

    const protectedRun = resolveEntities(
      mentions, [dirExclude], fragments, 1, new Set(['global:苏晴']),
    )
    expect(protectedRun.entities.map((e) => e.entityId)).toContain('global:苏晴')
    expect(protectedRun.fragments[0]?.speakerEntityId).toBe('global:苏晴')
  })

  it('锁挂在非代表键上时，导演 exclude 代表键仍不剔除整条分量', () => {
    const mentions = [mention('王林'), mention('王林师兄')]
    const fragments = [draft('global:王林')]
    // 同章称谓派生边把两条并成一个分量；代表键取更长的显示名 `王林师兄`
    const dirExclude = constraint('exclude-entity', 'global:王林师兄', undefined, 'director')

    const protectedRun = resolveEntities(
      mentions, [dirExclude], fragments, 1, new Set(['global:王林']),
    )
    expect(protectedRun.entities).toHaveLength(1)
    expect(protectedRun.entities[0]?.entityId).toBe('global:王林师兄')
    expect(protectedRun.fragments[0]?.speakerEntityId).toBe('global:王林师兄')
  })

  it('用户删的是非代表键时，整条分量一起剔除、台词退回旁白', () => {
    const mentions = [mention('王林'), mention('王林师兄')]
    const fragments = [draft('global:王林')]

    const cut = resolveEntities(
      mentions,
      [constraint('exclude-entity', 'global:王林', undefined, 'user')],
      fragments,
      1,
    )
    expect(cut.entities).toHaveLength(0)
    expect(cut.fragments[0]?.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
    expect(cut.representativeOf('global:王林')).toBe(NARRATOR_ENTITY_ID)
  })
})

describe('视图与解析器共用称谓等价类（knownKeys 传播剔除与保护）', () => {
  it('excludedEntityIds 在已知键上派生称谓边：标「王林师兄」非角色同时剔除「王林」', () => {
    const known = ['global:王林', 'global:王林师兄', 'global:苏晴']
    const excludeTitle = constraint('exclude-entity', 'global:王林师兄', undefined, 'user')

    const excluded = excludedEntityIds([excludeTitle], undefined, known)
    expect(excluded.has('global:王林师兄')).toBe(true)
    expect(excluded.has('global:王林'), '同分量根名必须同步剔除，不能留到视图里').toBe(true)
    expect(excluded.has('global:苏晴')).toBe(false)

    // not-same 阻断称谓派生边：此时只剔除被点的那一个
    const split = excludedEntityIds(
      [excludeTitle, constraint('not-same', 'global:王林', 'global:王林师兄', 'user')],
      undefined,
      known,
    )
    expect(split.has('global:王林师兄')).toBe(true)
    expect(split.has('global:王林')).toBe(false)
  })

  it('锁音色在「王林」上时，导演剔除「王林师兄」同时被挡住，userProtectedKeys 覆盖整条分量', () => {
    const known = ['global:王林', 'global:王林师兄']
    const dirExclude = constraint('exclude-entity', 'global:王林师兄', undefined, 'director')
    const locked = new Set(['global:王林'])

    expect(userProtectedKeys([dirExclude], locked, known)).toEqual(new Set(['global:王林', 'global:王林师兄']))
    expect(excludedEntityIds([dirExclude], locked, known).size).toBe(0)
  })

  it('用户性别约束也算表态：导演 exclude-entity 被挡在保护集外', () => {
    const known = ['global:林三']
    const userGender = constraint('gender', 'global:林三', undefined, 'user', { value: 'male' })
    const dirExclude = constraint('exclude-entity', 'global:林三', undefined, 'director')

    expect(userProtectedKeys([userGender], new Set(), known)).toEqual(new Set(['global:林三']))
    expect(excludedEntityIds([userGender, dirExclude], new Set(), known).size).toBe(0)
  })

  it('effectiveEntityOverrideLookup 沿用 user > director 优先级并沿称谓/别名分量传播', () => {
    const known = ['global:王林', 'global:王林师兄', 'global:苏晴']
    const dirMale = constraint('gender', 'global:王林', undefined, 'director', { value: 'male' })
    const userFemale = constraint('gender', 'global:王林师兄', undefined, 'user', { value: 'female' })
    const dirUnknown = constraint('gender', 'global:苏晴', undefined, 'director', { value: 'unknown' })

    const overrideOf = effectiveEntityOverrideLookup([dirMale, userFemale, dirUnknown], known)
    expect(overrideOf('global:王林').gender).toBe('female')
    expect(overrideOf('global:王林师兄').gender).toBe('female')
    expect(overrideOf('global:苏晴').gender).toBe('unknown')
  })
})