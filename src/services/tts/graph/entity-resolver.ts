import { normalizeEntityName } from '../planner/mention.js'
import {
  isNarratorSpeaker, isProtagonistSpeaker, NARRATOR_DISPLAY_NAME, PROTAGONIST_DISPLAY_NAME,
} from '../../../shared/wire.js'
import {
  NARRATOR_ENTITY_ID,
  PROTAGONIST_I_ENTITY_ID,
  type EntityAgeHint,
  type EntityConstraint,
  type MentionRecord,
  type PlanFragmentDraft,
  type ResolvedEntity,
} from '../planner/types.js'

/**
 * 实体图谱：命名空间隔离 + **每次从头重放**的并查集。
 *
 * 不用增量状态，是因为用户约束必须能精确撤销：删掉一条 `alias` 再调一次 `resolveEntities`，
 * 连通分量、别名表与片段说话人映射要 100% 回到撤销前。重放比「撤销日志」便宜，也不会漏掉
 * 级联合并的副作用。
 *
 * 命名空间是硬边界：`global:<名>` 与 `ch<章号>:<名>` 只有在用户显式 `alias('ch1:黑衣人',
 * 'ch10:黑衣人')` 时才 union；两个同名章内角色绝不因字符串相同自动合并。`not-same` 是互斥
 * 禁止集，任何一条冲突都能挡住低优先级 alias（user 级 not-same 尤其如此）。
 */

// ── 键 ──────────────────────────────────────────────────────────────────

/** 全局实体 `global:<归一化名>`；章内临时角色 `ch<章号>:<归一化标签>`。 */
export function namespaceKeyOf(name: string, namespace: 'global' | 'chapter', chapterIndex: number): string {
  const normalized = normalizeEntityName(name)
  return namespace === 'global' ? `global:${normalized}` : `ch${chapterIndex}:${normalized}`
}

/** 约束里的名字可以写全键、裸名或 `我`/`narrator`；统一折成规范键再重放。 */
function canonicalKey(raw: string): string {
  const trimmed = raw.trim()
  if (isNarratorSpeaker(trimmed)) return NARRATOR_ENTITY_ID
  if (isProtagonistSpeaker(trimmed)) return PROTAGONIST_I_ENTITY_ID
  if (trimmed.startsWith('global:')) return `global:${normalizeEntityName(trimmed.slice('global:'.length))}`
  const chapter = /^ch0*(\d+):(.*)$/u.exec(trimmed)
  if (chapter !== null) {
    const index = Number(chapter[1])
    return `ch${index}:${normalizeEntityName(chapter[2] ?? '')}`
  }
  if (trimmed.startsWith('__')) return trimmed
  const normalized = normalizeEntityName(trimmed)
  return normalized === '' ? trimmed : `global:${normalized}`
}

function keyOfMention(mention: MentionRecord, chapterIndex: number): string {
  if (isProtagonistSpeaker(mention.normalizedKey)) return PROTAGONIST_I_ENTITY_ID
  return mention.namespace === 'global'
    ? `global:${normalizeEntityName(mention.normalizedKey)}`
    : `ch${chapterIndex}:${normalizeEntityName(mention.normalizedKey)}`
}

function displayOfKey(key: string): string {
  if (key === NARRATOR_ENTITY_ID) return NARRATOR_DISPLAY_NAME
  if (key === PROTAGONIST_I_ENTITY_ID) return PROTAGONIST_DISPLAY_NAME
  if (key.startsWith('global:')) return key.slice('global:'.length)
  const chapter = /^ch\d+:(.*)$/u.exec(key)
  return chapter?.[1] ?? key
}

function namespaceOfKey(key: string): 'global' | 'chapter' {
  return /^ch\d+:/u.test(key) ? 'chapter' : 'global'
}

// ── 并查集 ──────────────────────────────────────────────────────────────

class UnionFind {
  private readonly parent = new Map<string, string>()

  ensure(key: string): void {
    if (!this.parent.has(key)) this.parent.set(key, key)
  }

  find(key: string): string {
    const parent = this.parent.get(key)
    if (parent === undefined) {
      this.parent.set(key, key)
      return key
    }
    if (parent === key) return key
    const root = this.find(parent)
    this.parent.set(key, root)
    return root
  }

  union(a: string, b: string): void {
    const rootA = this.find(a)
    const rootB = this.find(b)
    if (rootA !== rootB) this.parent.set(rootB, rootA)
  }

  keys(): string[] {
    return [...this.parent.keys()]
  }
}

// ── 约束重放 ────────────────────────────────────────────────────────────

interface AliasEdge {
  a: string
  b: string
  source: EntityConstraint['source']
  weight: number
  createdAt: number
  id: string
}

interface Override {
  key: string
  value: string
  source: EntityConstraint['source']
  createdAt: number
  id: string
}

function priorityOf(source: EntityConstraint['source']): number {
  if (source === 'user') return Number.POSITIVE_INFINITY
  if (source === 'director') return 10
  return 1
}

function compareAliases(a: AliasEdge, b: AliasEdge): number {
  const priorityA = priorityOf(a.source)
  const priorityB = priorityOf(b.source)
  if (priorityA !== priorityB) return priorityB - priorityA
  return b.weight - a.weight
    || a.createdAt - b.createdAt
    || a.id.localeCompare(b.id)
}

interface Pair {
  a: string
  b: string
}

function conflictsBetween(pairs: readonly Pair[], uf: UnionFind, rootA: string, rootB: string): boolean {
  return pairs.some((pair) => {
    const a = uf.find(pair.a)
    const b = uf.find(pair.b)
    return (a === rootA && b === rootB) || (a === rootB && b === rootA)
  })
}

function genderScoreOf(mentions: readonly MentionRecord[], override: string | undefined): number {
  if (override === 'male') return -100
  if (override === 'female') return 100
  let score = 0
  for (const mention of mentions) {
    if (mention.genderHint === 'female') score += 1
    else if (mention.genderHint === 'male') score -= 1
  }
  return score
}

const AGE_HINTS: readonly EntityAgeHint[] = ['child', 'teen', 'adult', 'elder', 'unknown']

function isAgeHint(value: string): value is EntityAgeHint {
  return (AGE_HINTS as readonly string[]).includes(value)
}

function ageHintOf(mentions: readonly MentionRecord[], override: string | undefined): EntityAgeHint {
  if (override !== undefined && isAgeHint(override)) return override
  const counts = new Map<EntityAgeHint, number>()
  for (const mention of mentions) {
    if (mention.ageHint === 'unknown') continue
    counts.set(mention.ageHint, (counts.get(mention.ageHint) ?? 0) + 1)
  }
  let best: { age: EntityAgeHint; count: number } | undefined
  for (const age of AGE_HINTS) {
    const count = counts.get(age) ?? 0
    if (count > 0 && (best === undefined || count > best.count)) best = { age, count }
  }
  return best?.age ?? 'unknown'
}

// ── 入口 ────────────────────────────────────────────────────────────────

function inferChapterIndex(
  fragments: readonly PlanFragmentDraft[],
  constraints: readonly EntityConstraint[],
): number {
  for (const fragment of fragments) {
    const match = /^ch(\d+):/u.exec(fragment.id)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  for (const constraint of constraints) {
    if (constraint.chapterIndex !== undefined) return constraint.chapterIndex
  }
  return 0
}

/**
 * 从提及 + 约束 + 已归因片段重放实体图谱，并把片段的 `speakerEntityId` 重写到 representative。
 * 每调用一次都从空并查集开始——同输入恒等，删除约束即精确撤销。
 */
export function resolveEntities(
  mentions: readonly MentionRecord[],
  constraints: readonly EntityConstraint[],
  fragments: readonly PlanFragmentDraft[],
  chapterIndex: number = inferChapterIndex(fragments, constraints),
): {
  entities: ResolvedEntity[]
  fragments: PlanFragmentDraft[]
  representativeOf: (rawId: string) => string
} {
  const uf = new UnionFind()
  const mentionsByNode = new Map<string, MentionRecord[]>()
  const dialoguesByNode = new Map<string, number>()

  const ensure = (key: string): void => {
    uf.ensure(key)
  }

  for (const mention of mentions) {
    const key = keyOfMention(mention, chapterIndex)
    ensure(key)
    const own = mentionsByNode.get(key)
    if (own === undefined) mentionsByNode.set(key, [mention])
    else own.push(mention)
  }

  const conflicts: Pair[] = []
  const aliases: AliasEdge[] = []
  const genderOverrides: Override[] = []
  const ageOverrides: Override[] = []

  for (const constraint of constraints) {
    const a = canonicalKey(constraint.a)
    ensure(a)
    const b = constraint.b === undefined ? undefined : canonicalKey(constraint.b)
    if (b !== undefined) ensure(b)
    if (constraint.kind === 'not-same' && b !== undefined) conflicts.push({ a, b })
    if (constraint.kind === 'alias' && b !== undefined) {
      aliases.push({
        a,
        b,
        source: constraint.source,
        weight: constraint.weight,
        createdAt: constraint.createdAt,
        id: constraint.id,
      })
    }
    if (constraint.kind === 'gender') {
      genderOverrides.push({
        key: a,
        value: constraint.value ?? constraint.a,
        source: constraint.source,
        createdAt: constraint.createdAt,
        id: constraint.id,
      })
    }
    if (constraint.kind === 'age') {
      ageOverrides.push({
        key: a,
        value: constraint.value ?? constraint.a,
        source: constraint.source,
        createdAt: constraint.createdAt,
        id: constraint.id,
      })
    }
  }

  for (const fragment of fragments) {
    const key = canonicalKey(fragment.speakerEntityId)
    ensure(key)
    if (fragment.kind !== 'narration') {
      dialoguesByNode.set(key, (dialoguesByNode.get(key) ?? 0) + 1)
    }
  }

  aliases.sort(compareAliases)
  for (const edge of aliases) {
    const rootA = uf.find(edge.a)
    const rootB = uf.find(edge.b)
    if (rootA === rootB) continue
    if (conflictsBetween(conflicts, uf, rootA, rootB)) continue
    uf.union(edge.a, edge.b)
  }

  const components = new Map<string, string[]>()
  for (const key of uf.keys()) {
    const root = uf.find(key)
    const list = components.get(root)
    if (list === undefined) components.set(root, [key])
    else list.push(key)
  }

  const latestOverride = (
    overrides: readonly Override[],
    root: string,
  ): string | undefined => {
    const own = overrides
      .filter((o) => uf.find(o.key) === root)
      .sort((a, b) => {
        const priorityA = priorityOf(a.source)
        const priorityB = priorityOf(b.source)
        if (priorityA !== priorityB) return priorityB - priorityA
        return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
      })
    return own[0]?.value
  }

  const entityOf = (nodes: readonly string[], root: string): ResolvedEntity => {
    const ranked = [...nodes].sort((a, b) => {
      const special = (key: string): number => key === NARRATOR_ENTITY_ID || key === PROTAGONIST_I_ENTITY_ID
        ? 3
        : key.startsWith('global:') ? 2 : 1
      return special(b) - special(a)
        || (mentionsByNode.get(b)?.length ?? 0) - (mentionsByNode.get(a)?.length ?? 0)
        || displayOfKey(b).length - displayOfKey(a).length
        || a.localeCompare(b)
    })
    const representative = ranked[0] ?? NARRATOR_ENTITY_ID
    const allMentions = nodes.flatMap((key) => mentionsByNode.get(key) ?? [])
    const aliasesList = [...new Set(nodes.map(displayOfKey))].sort((a, b) => a.localeCompare(b))
    return {
      entityId: representative,
      displayName: displayOfKey(representative),
      aliases: aliasesList,
      namespace: namespaceOfKey(representative),
      mentionCount: allMentions.length,
      dialogueCount: nodes.reduce((sum, key) => sum + (dialoguesByNode.get(key) ?? 0), 0),
      genderScore: genderScoreOf(allMentions, latestOverride(genderOverrides, root)),
      ageHint: ageHintOf(allMentions, latestOverride(ageOverrides, root)),
    }
  }

  const entities: ResolvedEntity[] = []
  const representativeByRoot = new Map<string, string>()
  for (const [root, nodes] of components) {
    const entity = entityOf(nodes, root)
    entities.push(entity)
    representativeByRoot.set(root, entity.entityId)
  }
  entities.sort((a, b) => a.entityId.localeCompare(b.entityId))

  const representativeOf = (rawId: string): string => {
    const key = canonicalKey(rawId)
    const root = uf.find(key)
    return representativeByRoot.get(root) ?? key
  }

  const remapped = fragments.map((fragment): PlanFragmentDraft => {
    const representative = representativeOf(fragment.speakerEntityId)
    return {
      ...fragment,
      speakerEntityId: representative,
      speakerDisplayName: displayOfKey(representative),
    }
  })

  return { entities, fragments: remapped, representativeOf }
}