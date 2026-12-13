/** 角色图谱的持久化形状、读盘校验与合并判据（存储本体只做生命周期与 IO）。 */
import { createHash } from 'node:crypto'
import { clampGenderScore } from '@dsh-novel/shared/cast-gender.js'
import { NARRATOR_ENTITY_ID, isTtsMode } from '@dsh-novel/shared/wire.js'
import type { BookIdentity, TtsMode } from '@dsh-novel/shared/wire.js'
import { isAgeHint } from '../planner/types.js'
import type { EntityAgeHint, EntityConstraint, ResolvedEntity } from '../planner/types.js'
import type { CooccurrenceEdge } from './cooccurrence.js'
import { computePageRank, isChapterScopedEntityId, selectMainCast } from './cooccurrence.js'

export const BOOK_GRAPH_SCHEMA_VERSION = 1
export const TTS_GRAPH_DIR = 'tts-graph'
/** 约束条数上限：超过才压缩，且压缩只裁非 user 约束。 */
export const MAX_STORED_CONSTRAINTS = 500

/**
 * 社团划分的步长：累计新记录章数达到这一档才在**后台非阻塞周期**跑一次 Louvain。
 * 这是热路径的唯一约定——`GET /tts/plan` 只读预存的 `communityId`，绝不在请求内做聚类。
 */
export const COMMUNITY_UPDATE_CHAPTERS = 5

/** 一次读盘的三类失败显式分开：缺文件、坏文件、IO/权限。调用方按自己的失败半径各取一支，
 *  不再用 `null` 同时表示「没有」与「读坏了」。 */
export type ReadOutcome =
  | { kind: 'ok'; record: BookGraphRecord }
  | { kind: 'missing' }
  | { kind: 'corrupt' }
  | { kind: 'io'; error: unknown }

/** 持久化的角色条目：跨章累积的全局历史，不是某一章的投影。 */
export interface StoredEntityRecord {
  entityId: string
  displayName: string
  aliases: string[]
  /** 全书累积提及数（`StoredEntityRecord` 存在的意义：主角保护看这格，不看单章对白）。 */
  mentionCount: number
  dialogueCount: number
  /** 性别先验：正=女性线索，负=男性线索，绝对值越大证据越强。常规按规则提及线索累积；
   *  导演发现的新实体可带模型方向先验（无规则分时取它）；显式覆盖（约束）只在读期叠加。 */
  genderScore: number
  /** 规则性别的证据条数（男女线索都算）；缺席 = 旧记录或导演新实体的模型先验。 */
  genderMentions?: number
  ageHint: EntityAgeHint
  /** 选角层级：MAIN 优先锁槽并长期复用；EXTRA 是章内临时角色。 */
  roleTier: 'main' | 'supporting' | 'extra'
  /** Louvain 社团号（派生字段；累计 5 章后由后台任务写，热路径只读）。缺席 = 尚未划分。 */
  communityId?: number
  /** 分引擎音色锁：键是 `engineId`；切引擎不删旧引擎的锁。 */
  lockedVoicesByEngine?: Record<string, string>
}

/** 一条书级图谱记录（磁盘形状 = 内存形状；约束里的 `Infinity` 在读写边界归一）。 */
export interface BookGraphRecord {
  schemaVersion: typeof BOOK_GRAPH_SCHEMA_VERSION
  storageKey: string
  identity: BookIdentity
  graphRevision: number
  /** 旧版全书旁白留到首个匹配的音色目录认领。 */
  narratorVoiceId?: string
  narratorVoicesByEngine?: Record<string, string>
  preferredMode?: TtsMode
  entities: Record<string, StoredEntityRecord>
  constraints: EntityConstraint[]
  /** 全书共现边（派生字段；append-only 累积，每章并一次）。 */
  cooccurrence?: CooccurrenceEdge[]
  /** 自上次社团划分以来的新记录章数；达到 `COMMUNITY_UPDATE_CHAPTERS` 排一次后台任务。 */
  pendingCommunityChapters?: number
  /** 已记录过的章：`章号 → 正文哈希`。同章重复读取（换引擎、重启、计划键失效）不再翻倍计数。 */
  recordedChapterHashes?: Record<string, string>
  updatedAt: number
}

/** 头像锁的写入口：`voiceId: null` 表示删掉该引擎上的这一把锁。 */
export interface CastingPrefsPatch {
  voiceScope?: string
  narratorVoiceId?: string
  preferredMode?: TtsMode
}

/** 存储键：强身份就是 identityKey；弱身份走 bookKey 的局部哈希（与来源无关的那部分不参与）。 */
export function storageKeyOf(identity: BookIdentity, bookKey: string): string {
  if (identity.key !== null) return identity.key
  return `book-${createHash('sha256').update(bookKey).digest('hex').slice(0, 16)}`
}

export function isStoredEntity(value: unknown): value is StoredEntityRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entity = value as Partial<StoredEntityRecord>
  return (
    typeof entity.entityId === 'string' &&
    typeof entity.displayName === 'string' &&
    Array.isArray(entity.aliases) &&
    entity.aliases.every((alias) => typeof alias === 'string') &&
    typeof entity.mentionCount === 'number' &&
    Number.isSafeInteger(entity.mentionCount) &&
    entity.mentionCount >= 0 &&
    typeof entity.dialogueCount === 'number' &&
    Number.isSafeInteger(entity.dialogueCount) &&
    entity.dialogueCount >= 0 &&
    typeof entity.genderScore === 'number' &&
    Number.isFinite(entity.genderScore)
  )
}

export function isConstraint(value: unknown): value is EntityConstraint {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const constraint = value as Partial<EntityConstraint>
  return (
    typeof constraint.id === 'string' &&
    typeof constraint.kind === 'string' &&
    ['alias', 'not-same', 'gender', 'age', 'speaker-override', 'exclude-entity'].includes(constraint.kind) &&
    (constraint.b === undefined || typeof constraint.b === 'string') &&
    (constraint.value === undefined || typeof constraint.value === 'string') &&
    (constraint.fragmentId === undefined || typeof constraint.fragmentId === 'string') &&
    (constraint.chapterIndex === undefined ||
      (Number.isSafeInteger(constraint.chapterIndex) && constraint.chapterIndex >= 0)) &&
    typeof constraint.a === 'string' &&
    (constraint.source === 'rule' || constraint.source === 'user' || constraint.source === 'director') &&
    Number.isFinite(constraint.createdAt)
  )
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 共现边的磁盘形状：坏边只剪自己（派生缓存的一格坏了不拖垮整张图）。 */
export function isCooccurrenceEdge(value: unknown): value is CooccurrenceEdge {
  if (!isPlainRecord(value)) return false
  return (
    typeof value.a === 'string' &&
    value.a !== '' &&
    typeof value.b === 'string' &&
    value.b !== '' &&
    value.a !== value.b &&
    typeof value.weight === 'number' &&
    Number.isFinite(value.weight) &&
    value.weight > 0
  )
}

/** 社团号：非负整数；认不出按缺席（下一次后台划分自然补齐）。 */
export function communityIdOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/** 落盘前的约束归一：JSON 装不下 `Infinity`，user 约束的权重在读写两端按 source 恢复。 */
export function normalizeConstraint(constraint: EntityConstraint): EntityConstraint {
  const rawWeight = (constraint as { weight?: unknown }).weight
  const weight =
    typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? rawWeight
      : constraint.source === 'user'
        ? Number.POSITIVE_INFINITY
        : 0
  return {
    id: constraint.id,
    kind: constraint.kind,
    a: constraint.a,
    ...(constraint.b === undefined ? {} : { b: constraint.b }),
    ...(constraint.value === undefined ? {} : { value: constraint.value }),
    source: constraint.source,
    weight,
    ...(constraint.chapterIndex === undefined ? {} : { chapterIndex: constraint.chapterIndex }),
    ...(constraint.fragmentId === undefined ? {} : { fragmentId: constraint.fragmentId }),
    createdAt: constraint.createdAt,
  }
}

/** 压缩：超上限才动，user 全留，非 user 按创建时刻取最新；重放序按 createdAt 升序稳定。 */
export function compressConstraints(constraints: readonly EntityConstraint[]): EntityConstraint[] {
  if (constraints.length <= MAX_STORED_CONSTRAINTS) {
    return [...constraints].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  }
  const users = constraints.filter((c) => c.source === 'user')
  const others = constraints
    .filter((c) => c.source !== 'user')
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  const keepOthers = Math.max(0, MAX_STORED_CONSTRAINTS - users.length)
  return [...users, ...others.slice(0, keepOthers)].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  )
}

/** 只由规则线索累出的性别合分：缺席不是中性——新章零线索不稀释旧方向；两侧都有证据才取加权均值。
 *  证据条数区分「男女抵消」与「本章没线索」：5 男 5 女会向 0 稀释，而不是当作缺席。 */
export function mergeGenderScore(
  previousScore: number,
  previousEvidence: number,
  incomingScore: number,
  incomingEvidence: number,
): number {
  const incoming = clampGenderScore(incomingScore)
  if (incomingEvidence <= 0) return clampGenderScore(previousScore)
  if (previousEvidence <= 0) return incoming
  return clampGenderScore(
    (previousScore * previousEvidence + incoming * incomingEvidence) / (previousEvidence + incomingEvidence),
  )
}

/** 旧记录没有证据条数时的兼容权重：非零方向按提及数计，零分按没有证据计。 */
export function storedGenderEvidence(record: StoredEntityRecord): number {
  return record.genderMentions ?? (record.genderScore !== 0 ? Math.max(1, record.mentionCount) : 0)
}

/** 本次合并带来的规则证据条数：只有规则解析出的实体才带 `ruleGenderScore`；导演新实体的方向先验不算证据。 */
export function incomingGenderEvidence(incoming: ResolvedEntity): number {
  if (incoming.ruleGenderScore === undefined) return 0
  return incoming.ruleGenderMentions ?? (incoming.ruleGenderScore !== 0 ? Math.max(1, incoming.mentionCount) : 0)
}

/** 一条实体合并进历史：计数相加、别名并集、性别按规则分与证据条数累积（投影覆盖不落库，删约束才能回到原样）。 */
export function mergeEntity(previous: StoredEntityRecord | undefined, incoming: ResolvedEntity): StoredEntityRecord {
  const incomingScore = clampGenderScore(incoming.ruleGenderScore ?? incoming.genderScore)
  const incomingEvidence = incomingGenderEvidence(incoming)
  if (previous === undefined) {
    return {
      entityId: incoming.entityId,
      displayName: incoming.displayName,
      aliases: [...new Set(incoming.aliases)],
      mentionCount: incoming.mentionCount,
      dialogueCount: incoming.dialogueCount,
      genderScore: incomingScore,
      genderMentions: incomingEvidence,
      ageHint: incoming.ageHint,
      roleTier: 'supporting',
    }
  }
  const previousEvidence = storedGenderEvidence(previous)
  return {
    ...previous,
    displayName: previous.displayName === '' ? incoming.displayName : previous.displayName,
    aliases: [...new Set([...previous.aliases, ...incoming.aliases])],
    mentionCount: previous.mentionCount + incoming.mentionCount,
    dialogueCount: previous.dialogueCount + incoming.dialogueCount,
    genderScore: mergeGenderScore(previous.genderScore, previousEvidence, incomingScore, incomingEvidence),
    genderMentions: previousEvidence + incomingEvidence,
    ageHint: previous.ageHint === 'unknown' && incoming.ageHint !== 'unknown' ? incoming.ageHint : previous.ageHint,
  }
}

/**
 * 重新排位：全局历史里 `0.5 × 归一化 mentionCount + 0.5 × PageRank 中心度` 前
 * `min(3, 常驻角色数)` 名是 MAIN；章内临时角色恒 EXTRA；其余 SUPPORTING。
 *
 * 两把锁缺一不可——只看提及数会漏掉「书末才登场但与主角团紧密同台」的核心角色；
 * 只看 PageRank 会让单章话多的新反派把全书主角挤出前三条。
 */
export function rankEntities(
  entities: Record<string, StoredEntityRecord>,
  cooccurrence: readonly CooccurrenceEdge[],
): void {
  const values = Object.values(entities)
  const global = values.filter((entity) => !isChapterScopedEntityId(entity.entityId))
  const centrality = computePageRank(
    global.map((entity) => entity.entityId),
    cooccurrence,
  )
  const main = new Set(
    selectMainCast(
      global.map((entity) => ({
        entityId: entity.entityId,
        mentionCount: entity.mentionCount,
        dialogueCount: entity.dialogueCount,
      })),
      centrality,
      Math.min(3, global.length),
    ),
  )
  for (const entity of values) {
    if (isChapterScopedEntityId(entity.entityId)) entity.roleTier = 'extra'
    else entity.roleTier = main.has(entity.entityId) ? 'main' : 'supporting'
  }
}

export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key)
}

export function ownRecordValue<T>(record: Record<string, T>, key: string): T | undefined {
  if (isForbiddenKey(key) || !Object.hasOwn(record, key)) return undefined
  return record[key]
}

export function cleanIdentityOf(storageKey: string): BookIdentity {
  return {
    key: /^[0-9a-f]{64}$/u.test(storageKey) ? storageKey : null,
    title: '',
    author: '',
    schemaVersion: 1,
  }
}

export function emptyRecord(storageKey: string, identity: BookIdentity): BookGraphRecord {
  return {
    schemaVersion: BOOK_GRAPH_SCHEMA_VERSION,
    storageKey,
    identity,
    graphRevision: 0,
    entities: {},
    constraints: [],
    updatedAt: Date.now(),
  }
}

/** 把磁盘 JSON 收成一条合法记录；结构认不出回 `null`（调用方按坏文件处理）。 */
export function parseRecord(raw: unknown, storageKey: string): BookGraphRecord | null {
  if (!isPlainRecord(raw)) return null
  if (raw.schemaVersion !== BOOK_GRAPH_SCHEMA_VERSION) return null
  if (!isPlainRecord(raw.entities)) return null
  if (!Array.isArray(raw.constraints)) return null
  const entities: Record<string, StoredEntityRecord> = {}
  for (const [key, value] of Object.entries(raw.entities)) {
    if (isForbiddenKey(key)) continue
    if (!isStoredEntity(value)) return null
    const locked = isPlainRecord(value.lockedVoicesByEngine)
      ? Object.fromEntries(
          Object.entries(value.lockedVoicesByEngine).filter(
            (entry): entry is [string, string] => !isForbiddenKey(entry[0]) && typeof entry[1] === 'string',
          ),
        )
      : undefined
    const communityId = communityIdOf(value.communityId)
    entities[key] = {
      entityId: value.entityId,
      displayName: value.displayName,
      aliases: [...value.aliases],
      mentionCount: value.mentionCount,
      dialogueCount: value.dialogueCount,
      genderScore: clampGenderScore(value.genderScore),
      ...(typeof value.genderMentions === 'number' && Number.isFinite(value.genderMentions) && value.genderMentions >= 0
        ? { genderMentions: Math.trunc(value.genderMentions) }
        : {}),
      ageHint: isAgeHint(value.ageHint) ? value.ageHint : 'unknown',
      roleTier: value.roleTier === 'main' || value.roleTier === 'extra' ? value.roleTier : 'supporting',
      ...(communityId === undefined ? {} : { communityId }),
      ...(locked === undefined || Object.keys(locked).length === 0 ? {} : { lockedVoicesByEngine: locked }),
    }
  }
  const constraints = raw.constraints.filter(isConstraint).map(normalizeConstraint)
  const cooccurrence = Array.isArray(raw.cooccurrence) ? raw.cooccurrence.filter(isCooccurrenceEdge) : []
  const pending =
    typeof raw.pendingCommunityChapters === 'number' &&
    Number.isFinite(raw.pendingCommunityChapters) &&
    raw.pendingCommunityChapters >= 0
      ? Math.trunc(raw.pendingCommunityChapters)
      : 0
  const recordedChapterHashes = isPlainRecord(raw.recordedChapterHashes)
    ? Object.fromEntries(
        Object.entries(raw.recordedChapterHashes).filter(
          (entry): entry is [string, string] => /^\d+$/u.test(entry[0]) && typeof entry[1] === 'string',
        ),
      )
    : undefined
  const identityRaw = isPlainRecord(raw.identity) ? raw.identity : null
  const identity: BookIdentity =
    identityRaw === null
      ? cleanIdentityOf(storageKey)
      : {
          key: identityRaw.key === null || typeof identityRaw.key === 'string' ? identityRaw.key : null,
          title: typeof identityRaw.title === 'string' ? identityRaw.title : '',
          author: typeof identityRaw.author === 'string' ? identityRaw.author : '',
          schemaVersion: typeof identityRaw.schemaVersion === 'number' ? identityRaw.schemaVersion : 1,
        }
  const revision =
    typeof raw.graphRevision === 'number' && Number.isFinite(raw.graphRevision) && raw.graphRevision >= 0
      ? Math.trunc(raw.graphRevision)
      : 0
  // 过滤后可能一条不剩：空表不建键，否则「没有分引擎记录」会被下游读成「有记录但本目录没选」。
  const narratorVoices = isPlainRecord(raw.narratorVoicesByEngine)
    ? Object.fromEntries(
        Object.entries(raw.narratorVoicesByEngine).filter(
          (pair): pair is [string, string] =>
            !isForbiddenKey(pair[0]) && typeof pair[1] === 'string' && pair[1].length > 0,
        ),
      )
    : undefined
  return {
    schemaVersion: BOOK_GRAPH_SCHEMA_VERSION,
    storageKey,
    identity,
    graphRevision: revision,
    ...(narratorVoices === undefined || Object.keys(narratorVoices).length === 0
      ? {}
      : { narratorVoicesByEngine: narratorVoices }),
    ...(typeof raw.narratorVoiceId === 'string' ? { narratorVoiceId: raw.narratorVoiceId } : {}),
    ...(isTtsMode(raw.preferredMode) ? { preferredMode: raw.preferredMode } : {}),
    entities,
    constraints,
    ...(cooccurrence.length === 0 ? {} : { cooccurrence }),
    ...(pending === 0 ? {} : { pendingCommunityChapters: pending }),
    ...(recordedChapterHashes === undefined || Object.keys(recordedChapterHashes).length === 0
      ? {}
      : { recordedChapterHashes }),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}

export function applyDirectorConstraintsTo(record: BookGraphRecord, constraints: readonly EntityConstraint[]): boolean {
  const byId = new Map(record.constraints.map((c) => [c.id, c]))
  let changed = false
  for (const constraint of constraints) {
    const existing = byId.get(constraint.id)
    if (existing?.source === 'user') continue
    byId.set(constraint.id, normalizeConstraint({ ...constraint, source: 'director', weight: 10 }))
    changed = true
  }
  if (!changed) return false
  record.constraints = compressConstraints([...byId.values()])
  return true
}

export function applyDirectorEntitiesTo(record: BookGraphRecord, entities: readonly ResolvedEntity[]): boolean {
  let changed = false
  for (const incoming of entities) {
    if (incoming.entityId === NARRATOR_ENTITY_ID || isForbiddenKey(incoming.entityId)) continue
    const existing = ownRecordValue(record.entities, incoming.entityId)
    if (existing === undefined) {
      record.entities[incoming.entityId] = mergeEntity(undefined, incoming)
      changed = true
      continue
    }
    const mergedAliases = [...new Set([...existing.aliases, ...incoming.aliases])]
    if (mergedAliases.length !== existing.aliases.length) {
      existing.aliases = mergedAliases
      changed = true
    }
    const incomingScore = clampGenderScore(incoming.ruleGenderScore ?? incoming.genderScore)
    if (existing.genderScore === 0 && storedGenderEvidence(existing) === 0 && incomingScore !== 0) {
      existing.genderScore = incomingScore
      changed = true
    }
    if (existing.ageHint === 'unknown' && incoming.ageHint !== 'unknown') {
      existing.ageHint = incoming.ageHint
      changed = true
    }
    if (existing.dialogueCount < incoming.dialogueCount) {
      existing.dialogueCount = incoming.dialogueCount
      changed = true
    }
  }
  return changed
}
