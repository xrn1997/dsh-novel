import { describe, expect, it } from 'vitest'
import {
  namespaceKeyOf,
  resolveEntities,
} from '../../../../src/services/tts/graph/entity-resolver.js'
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
    expect(entity?.genderScore).toBeLessThan(0)
    expect(entity?.ageHint).toBe('elder')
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