import { normalizeEntityName, stripTitleSuffix } from '../planner/mention.js'
import {
  isNarratorSpeaker,
  isProtagonistSpeaker,
  NARRATOR_DISPLAY_NAME,
  PROTAGONIST_DISPLAY_NAME,
} from '@dsh-novel/shared/wire.js'
import {
  NARRATOR_ENTITY_ID,
  PROTAGONIST_I_ENTITY_ID,
  type EntityAgeHint,
  type EntityConstraint,
  type EntityGender,
  type EntityOverride,
  type MentionRecord,
  type PlanFragmentDraft,
  type ResolvedEntity,
} from '../planner/types.js'
import { AGE_HINTS, isAgeHint } from '../planner/types.js'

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
export function canonicalKey(raw: string): string {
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

function collectProtectedSeeds(constraints: readonly EntityConstraint[], lockedIds?: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>()
  if (lockedIds !== undefined) {
    for (const raw of lockedIds) keys.add(canonicalKey(raw))
  }
  for (const constraint of constraints) {
    if (constraint.source !== 'user' || constraint.kind === 'exclude-entity') continue
    keys.add(canonicalKey(constraint.a))
    if (constraint.b !== undefined) keys.add(canonicalKey(constraint.b))
    if (constraint.kind === 'speaker-override' && constraint.value !== undefined) {
      keys.add(canonicalKey(constraint.value))
    }
  }
  return keys
}

interface EntityEquivalence {
  uf: UnionFind
  genderOverrides: Override[]
  ageOverrides: Override[]
}

/**
 * 重放等价类图谱：约束里的 `alias` / `not-same` 与已知键集合上的 `X` ↔ `X+称谓` 派生边
 * 同住这一处，供规划重放、保护集判断与视图剔除共用。
 */
function buildEntityEquivalence(
  constraints: readonly EntityConstraint[],
  extraKeys?: Iterable<string>,
): EntityEquivalence {
  const uf = new UnionFind()
  if (extraKeys !== undefined) {
    for (const raw of extraKeys) uf.ensure(canonicalKey(raw))
  }

  const conflicts: Pair[] = []
  const aliases: AliasEdge[] = []
  const genderOverrides: Override[] = []
  const ageOverrides: Override[] = []

  for (const constraint of constraints) {
    const a = canonicalKey(constraint.a)
    uf.ensure(a)
    const b = constraint.b === undefined ? undefined : canonicalKey(constraint.b)
    if (b !== undefined) uf.ensure(b)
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

  // 同命名空间下 `X` 与 `X+称谓` 自动并成同一人：规则级、最低优先级，`not-same` 仍能阻断。
  const knownKeys = new Set(uf.keys())
  for (const key of knownKeys) {
    if (key === NARRATOR_ENTITY_ID || key === PROTAGONIST_I_ENTITY_ID) continue
    const name = displayOfKey(key)
    const baseName = stripTitleSuffix(name)
    if (baseName === name) continue
    const base = key.slice(0, key.length - (name.length - baseName.length))
    if (!knownKeys.has(base)) continue
    aliases.push({
      a: base,
      b: key,
      source: 'rule',
      weight: 1,
      createdAt: 0,
      id: `auto-title:${base}:${key}`,
    })
  }

  aliases.sort(compareAliases)
  for (const edge of aliases) {
    const rootA = uf.find(edge.a)
    const rootB = uf.find(edge.b)
    if (rootA === rootB) continue
    if (conflictsBetween(conflicts, uf, rootA, rootB)) continue
    uf.union(edge.a, edge.b)
  }

  return { uf, genderOverrides, ageOverrides }
}

/** 用户约束与音色锁保护到的规范键（按连通分量展开）：解析器、选角视图与导演写口共用。
 *  命名空间是硬边界——`ch3:黑衣人` 上的用户约束不保护 `ch7:黑衣人`（`ADR-0135` 的「只认实体键」）。 */
export function userProtectedKeys(
  constraints: readonly EntityConstraint[],
  lockedIds?: ReadonlySet<string>,
  knownKeys?: Iterable<string>,
): Set<string> {
  const seeds = collectProtectedSeeds(constraints, lockedIds)
  const { uf } = buildEntityEquivalence(constraints, [...seeds, ...(knownKeys ?? [])])
  const protectedRoots = new Set<string>()
  for (const seed of seeds) protectedRoots.add(uf.find(seed))
  const keys = new Set<string>()
  for (const key of uf.keys()) {
    if (protectedRoots.has(uf.find(key))) keys.add(key)
  }
  return keys
}

/**
 * 判定「不是角色」的规范键集合：解析器、选角视图与导演共用这一处判据。
 * 剔除按**连通分量**生效（含 `alias` 与 `X` ↔ `X+称谓` 派生边）——整条分量都不再是角色，台词退回旁白。
 *
 * 优先级（`ADR-0132` / `ADR-0138`）：用户显式锁定的音色（`userProtectedIds`）或
 * 用户约束引用的角色优先于导演级 `exclude-entity`；用户级 `exclude-entity` 始终生效。
 */
export function excludedEntityIds(
  constraints: readonly EntityConstraint[],
  userProtectedIds?: ReadonlySet<string>,
  knownKeys?: Iterable<string>,
): Set<string> {
  const seeds = collectProtectedSeeds(constraints, userProtectedIds)
  const { uf } = buildEntityEquivalence(constraints, [...seeds, ...(knownKeys ?? [])])
  return excludedFromGraph(constraints, seeds, uf)
}

function excludedFromGraph(
  constraints: readonly EntityConstraint[],
  seeds: ReadonlySet<string>,
  uf: UnionFind,
): Set<string> {
  const protectedRoots = new Set<string>()
  for (const seed of seeds) protectedRoots.add(uf.find(seed))
  const specialRoots = new Set<string>()
  for (const key of uf.keys()) {
    if (isNarratorSpeaker(key) || isProtagonistSpeaker(key)) specialRoots.add(uf.find(key))
  }
  const excludedRoots = new Set<string>()
  for (const constraint of constraints) {
    if (constraint.kind !== 'exclude-entity') continue
    const key = canonicalKey(constraint.a)
    if (isNarratorSpeaker(key) || isProtagonistSpeaker(key)) continue
    const root = uf.find(key)
    if (specialRoots.has(root)) continue
    if (constraint.source === 'user' || !protectedRoots.has(root)) excludedRoots.add(root)
  }
  const ids = new Set<string>()
  for (const key of uf.keys()) {
    if (!isNarratorSpeaker(key) && !isProtagonistSpeaker(key) && excludedRoots.has(uf.find(key))) {
      ids.add(key)
    }
  }
  return ids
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
  return b.weight - a.weight || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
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

/** 显式性别的覆盖权重：必须压过规则提及的累计票；视图再经 `shared/cast-gender.ts` 归一成 ±1。 */
const GENDER_OVERRIDE_MAGNITUDE = 100

function genderScoreOf(mentions: readonly MentionRecord[], override: string | undefined): number {
  if (override === 'male') return -GENDER_OVERRIDE_MAGNITUDE
  if (override === 'female') return GENDER_OVERRIDE_MAGNITUDE
  if (override === 'unknown') return 0
  let score = 0
  for (const mention of mentions) {
    if (mention.genderHint === 'female') score += 1
    else if (mention.genderHint === 'male') score -= 1
  }
  return score
}

/** 规则提及里真正投过性别票的条数：5 男 5 女也是 10 条证据，不是「本章没线索」。 */
function genderEvidenceCountOf(mentions: readonly MentionRecord[]): number {
  let count = 0
  for (const mention of mentions) {
    if (mention.genderHint === 'female' || mention.genderHint === 'male') count += 1
  }
  return count
}

function selectLatestOverride(uf: UnionFind, overrides: readonly Override[], root: string): string | undefined {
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

/**
 * 视图与导演名册共用的有效性别/年龄覆盖查询：按连通分量（含 `alias` 与 `X+称谓`）展开，
 * 并沿用 `user > director > rule` 的同一优先级。
 */
export function effectiveEntityOverrideLookup(
  constraints: readonly EntityConstraint[],
  knownKeys?: Iterable<string>,
): (entityId: string) => EntityOverride {
  const { uf, genderOverrides, ageOverrides } = buildEntityEquivalence(constraints, knownKeys)
  const cache = new Map<string, EntityOverride>()
  return (entityId: string): EntityOverride => {
    const root = uf.find(canonicalKey(entityId))
    const hit = cache.get(root)
    if (hit !== undefined) return hit
    const rawGender = selectLatestOverride(uf, genderOverrides, root)
    const rawAge = selectLatestOverride(uf, ageOverrides, root)
    const out: EntityOverride = {
      ...(rawGender === 'male' || rawGender === 'female' || rawGender === 'unknown' ? { gender: rawGender } : {}),
      ...(rawAge !== undefined && isAgeHint(rawAge) ? { age: rawAge } : {}),
    }
    cache.set(root, out)
    return out
  }
}

/** 用户性别锁的 lookup：同一 alias 分量视为同一实体键（用户已表态同一人），`global` / `ch` 仍由并查集硬隔离。
 *  `knownKeys` 必须带全图谱实体键：缺它时 `X` ↔ `X+称谓` 派生边建不出来，锁在变体键上就挡不住基名。 */
export function userGenderLockLookup(
  constraints: readonly EntityConstraint[],
  knownKeys?: Iterable<string>,
): (entityId: string) => boolean {
  const userGenderKeys = constraints
    .filter((constraint) => constraint.source === 'user' && constraint.kind === 'gender')
    .filter(
      (constraint) => constraint.value === 'male' || constraint.value === 'female' || constraint.value === 'unknown',
    )
    .map((constraint) => canonicalKey(constraint.a))
  if (userGenderKeys.length === 0) return () => false
  const { uf } = buildEntityEquivalence(constraints, knownKeys)
  const roots = new Set(userGenderKeys.map((key) => uf.find(key)))
  return (entityId: string): boolean => roots.has(uf.find(canonicalKey(entityId)))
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

function inferChapterIndex(fragments: readonly PlanFragmentDraft[], constraints: readonly EntityConstraint[]): number {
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
  userProtectedIds?: ReadonlySet<string>,
): {
  entities: ResolvedEntity[]
  fragments: PlanFragmentDraft[]
  representativeOf: (rawId: string) => string
} {
  const mentionsByNode = new Map<string, MentionRecord[]>()
  const dialoguesByNode = new Map<string, number>()
  const chapterKeys: string[] = []

  for (const mention of mentions) {
    const key = keyOfMention(mention, chapterIndex)
    chapterKeys.push(key)
    const own = mentionsByNode.get(key)
    if (own === undefined) mentionsByNode.set(key, [mention])
    else own.push(mention)
  }

  for (const fragment of fragments) {
    const key = canonicalKey(fragment.speakerEntityId)
    chapterKeys.push(key)
    if (fragment.kind !== 'narration') {
      dialoguesByNode.set(key, (dialoguesByNode.get(key) ?? 0) + 1)
    }
  }

  const { uf, genderOverrides, ageOverrides } = buildEntityEquivalence(constraints, chapterKeys)

  const components = new Map<string, string[]>()
  for (const key of uf.keys()) {
    const root = uf.find(key)
    const list = components.get(root)
    if (list === undefined) components.set(root, [key])
    else list.push(key)
  }

  const entityOf = (nodes: readonly string[], root: string): ResolvedEntity => {
    const ranked = [...nodes].sort((a, b) => {
      const special = (key: string): number =>
        key === NARRATOR_ENTITY_ID || key === PROTAGONIST_I_ENTITY_ID ? 3 : key.startsWith('global:') ? 2 : 1
      return (
        special(b) - special(a) ||
        (mentionsByNode.get(b)?.length ?? 0) - (mentionsByNode.get(a)?.length ?? 0) ||
        displayOfKey(b).length - displayOfKey(a).length ||
        a.localeCompare(b)
      )
    })
    const representative = ranked[0] ?? NARRATOR_ENTITY_ID
    const allMentions = nodes.flatMap((key) => mentionsByNode.get(key) ?? [])
    const aliasesList = [...new Set(nodes.map(displayOfKey))].sort((a, b) => a.localeCompare(b))
    const rawGenderOverride = selectLatestOverride(uf, genderOverrides, root)
    const genderOverride: EntityGender | undefined =
      rawGenderOverride === 'male' || rawGenderOverride === 'female' || rawGenderOverride === 'unknown'
        ? rawGenderOverride
        : undefined
    return {
      entityId: representative,
      displayName: displayOfKey(representative),
      aliases: aliasesList,
      namespace: namespaceOfKey(representative),
      mentionCount: allMentions.length,
      dialogueCount: nodes.reduce((sum, key) => sum + (dialoguesByNode.get(key) ?? 0), 0),
      genderScore: genderScoreOf(allMentions, rawGenderOverride),
      ruleGenderScore: genderScoreOf(allMentions, undefined),
      ruleGenderMentions: genderEvidenceCountOf(allMentions),
      ...(genderOverride === undefined ? {} : { genderOverride }),
      ageHint: ageHintOf(allMentions, selectLatestOverride(uf, ageOverrides, root)),
    }
  }

  const representativeByRoot = new Map<string, string>()
  const entityByRoot = new Map<string, ResolvedEntity>()
  for (const [root, nodes] of components) {
    const entity = entityOf(nodes, root)
    entityByRoot.set(root, entity)
    representativeByRoot.set(root, entity.entityId)
  }

  // 剔除与保护都按**连通分量**展开：锁挂在非代表键上、或用户删的是非代表键/称谓变体时，
  // 都必须作用到整条分量（`ADR-0135` / `ADR-0138` / `ADR-0140`）。
  const excluded = excludedFromGraph(constraints, collectProtectedSeeds(constraints, userProtectedIds), uf)
  const entities: ResolvedEntity[] = [...entityByRoot.values()].filter((entity) => !excluded.has(entity.entityId))
  entities.sort((a, b) => a.entityId.localeCompare(b.entityId))

  const representativeOf = (rawId: string): string => {
    const key = canonicalKey(rawId)
    const root = uf.find(key)
    const representative = representativeByRoot.get(root) ?? key
    return excluded.has(representative) ? NARRATOR_ENTITY_ID : representative
  }

  const remapped = fragments.map((fragment): PlanFragmentDraft => {
    const representative = representativeOf(fragment.speakerEntityId)
    const fellBack = representative === NARRATOR_ENTITY_ID && fragment.speakerEntityId !== NARRATOR_ENTITY_ID
    return {
      ...fragment,
      speakerEntityId: representative,
      speakerDisplayName: displayOfKey(representative),
      ...(fellBack ? { attributionSource: 'fallback-narrator' as const } : {}),
    }
  })

  return { entities, fragments: remapped, representativeOf }
}
