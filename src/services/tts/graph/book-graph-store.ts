import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BookIdentity, TtsMode, TtsTitleRewriteSuggestion } from '../../../shared/wire.js'
import { isTtsMode, NARRATOR_ENTITY_ID } from '../../../shared/wire.js'
import { normalizeBookIdentityParts } from '../../../shared/book-identity.js'
import { log } from '../../http/log.js'
import { writeFileAtomic } from '../../cache/storage.js'
import type { EntityAgeHint, EntityConstraint, ResolvedEntity } from '../planner/types.js'
import {
  computePageRank,
  detectCommunitiesLouvain,
  isChapterScopedEntityId,
  selectMainCast,
  updateCooccurrence,
} from './cooccurrence.js'
import type { CooccurrenceEdge, CooccurrenceTurn } from './cooccurrence.js'

/**
 * 角色图谱的磁盘账本：一本跨源书一条 `<dataDir>/tts-graph/<storageKey>.json`。
 *
 * 三条不变量：
 * ① **身份是主语**：强身份（`identity.key !== null`）跨源共用一条账；弱身份（占位作者 / 空书名）
 *    按 `bookKey` 的局部哈希建 `book-<16 hex>`，两种来源各有各的账，绝不因为同名而焊死。
 * ② **用户约束一条不丢**：`constraints` append-only，超过 500 条时只压 `rule` / `director`
 *    （按 `createdAt` 保留最新），`source: 'user'` 无条件全留——用户的纠错比磁盘预算重要。
 * ③ **坏文件不许炸播放**：解析失败 / `schemaVersion` 认不出 → 原文件改名 `<file>.corrupt.<ts>`、
 *    留 error 日志，然后回一张干净空图；调用方照常起播，下一次写入自然修复。
 *
 * 写入走 `writeFileAtomic`（同文件串行 rename，`ADR-0013`），且每个 storageKey 再包一层
 * read-modify-write 队列：并发两章合并实体时不会互相覆盖。
 */

export const BOOK_GRAPH_SCHEMA_VERSION = 1
export const TTS_GRAPH_DIR = 'tts-graph'
/** 约束条数上限：超过才压缩，且压缩只裁非 user 约束。 */
export const MAX_STORED_CONSTRAINTS = 500

/**
 * 社团划分的步长：累计新记录章数达到这一档才在**后台非阻塞周期**跑一次 Louvain。
 * 这是热路径的唯一约定——`GET /tts/plan` 只读预存的 `communityId`，绝不在请求内做聚类。
 */
export const COMMUNITY_UPDATE_CHAPTERS = 5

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
  narratorVoiceId?: string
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
  narratorVoiceId?: string
  preferredMode?: TtsMode
}

const NARRATOR_ID = NARRATOR_ENTITY_ID

/** 存储键：强身份就是 identityKey；弱身份走 bookKey 的局部哈希（与来源无关的那部分不参与）。 */
export function storageKeyOf(identity: BookIdentity, bookKey: string): string {
  if (identity.key !== null) return identity.key
  return `book-${createHash('sha256').update(bookKey).digest('hex').slice(0, 16)}`
}

function clampGender(score: number): number {
  if (!Number.isFinite(score)) return 0
  return Math.max(-1, Math.min(1, score))
}

function isStoredEntity(value: unknown): value is StoredEntityRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entity = value as Partial<StoredEntityRecord>
  return typeof entity.entityId === 'string'
    && typeof entity.displayName === 'string'
    && Array.isArray(entity.aliases)
    && entity.aliases.every((alias) => typeof alias === 'string')
    && typeof entity.mentionCount === 'number'
    && Number.isFinite(entity.mentionCount)
    && typeof entity.dialogueCount === 'number'
    && Number.isFinite(entity.dialogueCount)
    && typeof entity.genderScore === 'number'
    && Number.isFinite(entity.genderScore)
}

const AGE_HINTS: readonly EntityAgeHint[] = ['child', 'teen', 'adult', 'elder', 'unknown']

function isAgeHint(value: unknown): value is EntityAgeHint {
  return typeof value === 'string' && (AGE_HINTS as readonly string[]).includes(value)
}

function isConstraint(value: unknown): value is EntityConstraint {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const constraint = value as Partial<EntityConstraint>
  return typeof constraint.id === 'string'
    && typeof constraint.kind === 'string'
    && typeof constraint.a === 'string'
    && (constraint.source === 'rule' || constraint.source === 'user' || constraint.source === 'director')
    && typeof constraint.createdAt === 'number'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 共现边的磁盘形状：坏边只剪自己（派生缓存的一格坏了不拖垮整张图）。 */
function isCooccurrenceEdge(value: unknown): value is CooccurrenceEdge {
  if (!isPlainRecord(value)) return false
  return typeof value.a === 'string' && value.a !== ''
    && typeof value.b === 'string' && value.b !== ''
    && value.a !== value.b
    && typeof value.weight === 'number' && Number.isFinite(value.weight) && value.weight > 0
}

/** 社团号：非负整数；认不出按缺席（下一次后台划分自然补齐）。 */
function communityIdOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

/** 落盘前的约束归一：JSON 装不下 `Infinity`，user 约束的权重在读写两端按 source 恢复。 */
function normalizeConstraint(constraint: EntityConstraint): EntityConstraint {
  const rawWeight = (constraint as { weight?: unknown }).weight
  const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight)
    ? rawWeight
    : constraint.source === 'user' ? Number.POSITIVE_INFINITY : 0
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
  return [...users, ...others.slice(0, keepOthers)]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** 只由规则线索累出的性别合分：缺席不是中性——新章零线索不稀释旧方向；两侧都有证据才取加权均值。
 *  证据条数区分「男女抵消」与「本章没线索」：5 男 5 女会向 0 稀释，而不是当作缺席。 */
function mergeGenderScore(
  previousScore: number,
  previousEvidence: number,
  incomingScore: number,
  incomingEvidence: number,
): number {
  const incoming = clampGender(incomingScore)
  if (incomingEvidence <= 0) return clampGender(previousScore)
  if (previousEvidence <= 0) return incoming
  return clampGender(
    (previousScore * previousEvidence + incoming * incomingEvidence) / (previousEvidence + incomingEvidence),
  )
}

/** 旧记录没有证据条数时的兼容权重：非零方向按提及数计，零分按没有证据计。 */
function storedGenderEvidence(record: StoredEntityRecord): number {
  return record.genderMentions ?? (record.genderScore !== 0 ? Math.max(1, record.mentionCount) : 0)
}

/** 本次合并带来的规则证据条数：只有规则解析出的实体才带 `ruleGenderScore`；导演新实体的方向先验不算证据。 */
function incomingGenderEvidence(incoming: ResolvedEntity): number {
  if (incoming.ruleGenderScore === undefined) return 0
  return incoming.ruleGenderMentions
    ?? (incoming.ruleGenderScore !== 0 ? Math.max(1, incoming.mentionCount) : 0)
}

/** 一条实体合并进历史：计数相加、别名并集、性别按规则分与证据条数累积（投影覆盖不落库，删约束才能回到原样）。 */
function mergeEntity(previous: StoredEntityRecord | undefined, incoming: ResolvedEntity): StoredEntityRecord {
  const incomingScore = clampGender(incoming.ruleGenderScore ?? incoming.genderScore)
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
    ageHint: previous.ageHint === 'unknown' && incoming.ageHint !== 'unknown'
      ? incoming.ageHint
      : previous.ageHint,
  }
}

/**
 * 重新排位：全局历史里 `0.5 × 归一化 mentionCount + 0.5 × PageRank 中心度` 前
 * `min(3, 常驻角色数)` 名是 MAIN；章内临时角色恒 EXTRA；其余 SUPPORTING。
 *
 * 两把锁缺一不可——只看提及数会漏掉「书末才登场但与主角团紧密同台」的核心角色；
 * 只看 PageRank 会让单章话多的新反派把全书主角挤出前三条。
 */
function rankEntities(entities: Record<string, StoredEntityRecord>, cooccurrence: readonly CooccurrenceEdge[]): void {
  const values = Object.values(entities)
  const global = values.filter((entity) => !isChapterScopedEntityId(entity.entityId))
  const centrality = computePageRank(global.map((entity) => entity.entityId), cooccurrence)
  const main = new Set(selectMainCast(
    global.map((entity) => ({
      entityId: entity.entityId,
      mentionCount: entity.mentionCount,
      dialogueCount: entity.dialogueCount,
    })),
    centrality,
    Math.min(3, global.length),
  ))
  for (const entity of values) {
    if (isChapterScopedEntityId(entity.entityId)) entity.roleTier = 'extra'
    else entity.roleTier = main.has(entity.entityId) ? 'main' : 'supporting'
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key)
}

function ownRecordValue<T>(record: Record<string, T>, key: string): T | undefined {
  if (isForbiddenKey(key) || !Object.hasOwn(record, key)) return undefined
  return record[key]
}

function cleanIdentityOf(storageKey: string): BookIdentity {
  return {
    key: /^[0-9a-f]{64}$/u.test(storageKey) ? storageKey : null,
    title: '',
    author: '',
    schemaVersion: 1,
  }
}

function emptyRecord(storageKey: string, identity: BookIdentity): BookGraphRecord {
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
function parseRecord(raw: unknown, storageKey: string): BookGraphRecord | null {
  if (!isPlainRecord(raw)) return null
  if (raw.schemaVersion !== BOOK_GRAPH_SCHEMA_VERSION) return null
  if (!isPlainRecord(raw.entities)) return null
  if (!Array.isArray(raw.constraints)) return null
  const entities: Record<string, StoredEntityRecord> = {}
  for (const [key, value] of Object.entries(raw.entities)) {
    if (isForbiddenKey(key)) continue
    if (!isStoredEntity(value)) return null
    const locked = isPlainRecord(value.lockedVoicesByEngine)
      ? Object.fromEntries(Object.entries(value.lockedVoicesByEngine)
        .filter((entry): entry is [string, string] => !isForbiddenKey(entry[0]) && typeof entry[1] === 'string'))
      : undefined
    const communityId = communityIdOf(value.communityId)
    entities[key] = {
      entityId: value.entityId,
      displayName: value.displayName,
      aliases: [...value.aliases],
      mentionCount: value.mentionCount,
      dialogueCount: value.dialogueCount,
      genderScore: clampGender(value.genderScore),
      ...(typeof value.genderMentions === 'number'
        && Number.isFinite(value.genderMentions) && value.genderMentions >= 0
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
  const pending = typeof raw.pendingCommunityChapters === 'number'
    && Number.isFinite(raw.pendingCommunityChapters) && raw.pendingCommunityChapters >= 0
    ? Math.trunc(raw.pendingCommunityChapters)
    : 0
  const recordedChapterHashes = isPlainRecord(raw.recordedChapterHashes)
    ? Object.fromEntries(Object.entries(raw.recordedChapterHashes)
      .filter((entry): entry is [string, string] =>
        /^\d+$/u.test(entry[0]) && typeof entry[1] === 'string'))
    : undefined
  const identityRaw = isPlainRecord(raw.identity) ? raw.identity : null
  const identity: BookIdentity = identityRaw === null
    ? cleanIdentityOf(storageKey)
    : {
        key: identityRaw.key === null || typeof identityRaw.key === 'string' ? identityRaw.key : null,
        title: typeof identityRaw.title === 'string' ? identityRaw.title : '',
        author: typeof identityRaw.author === 'string' ? identityRaw.author : '',
        schemaVersion: typeof identityRaw.schemaVersion === 'number' ? identityRaw.schemaVersion : 1,
      }
  const revision = typeof raw.graphRevision === 'number' && Number.isFinite(raw.graphRevision) && raw.graphRevision >= 0
    ? Math.trunc(raw.graphRevision)
    : 0
  return {
    schemaVersion: BOOK_GRAPH_SCHEMA_VERSION,
    storageKey,
    identity,
    graphRevision: revision,
    ...(typeof raw.narratorVoiceId === 'string' ? { narratorVoiceId: raw.narratorVoiceId } : {}),
    ...(isTtsMode(raw.preferredMode) ? { preferredMode: raw.preferredMode } : {}),
    entities,
    constraints,
    ...(cooccurrence.length === 0 ? {} : { cooccurrence }),
    ...(pending === 0 ? {} : { pendingCommunityChapters: pending }),
    ...(recordedChapterHashes === undefined
      || Object.keys(recordedChapterHashes).length === 0
      ? {}
      : { recordedChapterHashes }),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
  }
}

export class BookGraphStore {
  /** `null` = 直装缝没给数据根：只走内存，不碰真实磁盘（生产 `ReadingService.create` 恒给 dir）。 */
  private readonly dir: string | null
  private readonly cache = new Map<string, BookGraphRecord>()
  /** 每个 storageKey 一条 read-modify-write 链：并发记录两章不互相覆盖。 */
  private readonly chains = new Map<string, Promise<void>>()
  /** 每个 storageKey 在飞的后台社团划分（`flushCommunityJobs` 等齐）。 */
  private readonly communityJobs = new Map<string, Promise<void>>()
  /** 已排程但尚未开跑的 storageKey：避免同一档里连续两章各排一份。 */
  private readonly communityScheduled = new Set<string>()
  /** 每本书的删除代数：`deleteGraph` 递增它，让尚未落地的后台社团任务不再把已删文件写回盘。 */
  private readonly deleteEpochs = new Map<string, number>()
  /** 卸载闸：插件卸载后，旧实例不得再排程或回写（同数据根重建的新实例不应被旧任务覆盖）。 */
  private disposed = false

  constructor(dir: string | null) {
    this.dir = dir === null ? null : path.join(dir, TTS_GRAPH_DIR)
  }

  /** 存储根（测试与删书钩子只读；`null` = 未挂磁盘）。 */
  get rootDir(): string | null {
    return this.dir
  }

  /** 卸载闸：停止排程并让在途后台任务与后续写回失效（宿主卸载 → 同数据根重建的隔离）。 */
  dispose(): void {
    this.disposed = true
    this.communityScheduled.clear()
  }

  /** 异步边界后重新读闸：`dispose` 可能在迁移的 await 之间发生，方法调用不会被提前窄化。 */
  private isDisposed(): boolean {
    return this.disposed
  }

  fileOf(storageKey: string): string {
    if (this.dir === null) throw new Error('BookGraphStore 未挂磁盘：fileOf 不可用')
    return path.join(this.dir, `${storageKey}.json`)
  }

  /** 写前重读：只看当前（缓存或磁盘）图，不建空图、不落盘；读不出回 `null`。
   *  导演在 LLM 往返之后、写约束之前重查用户锁用——请求起飞时的快照不能当写盘时的现状。 */
  async peekRecord(storageKey: string): Promise<BookGraphRecord | null> {
    try {
      return await this.withKey(storageKey, async () => {
        const cached = this.cache.get(storageKey)
        if (cached !== undefined) return this.clone(cached)
        const record = await this.readRecord(storageKey)
        if (record === null) return null
        this.cache.set(storageKey, record)
        return this.clone(record)
      })
    } catch (e) {
      log.error('写前重读角色图谱失败（本次沿用请求起飞时的快照约束）：', e)
      return null
    }
  }

  /** 读一张图；没有就建一张干净空图。坏文件在这里自愈（隔离 + 回空图），绝不抛出。 */
  async loadOrCreate(identity: BookIdentity, bookKey: string): Promise<BookGraphRecord> {
    const storageKey = storageKeyOf(identity, bookKey)
    try {
      return await this.withKey(storageKey, async () => {
        const record = await this.ensureRecord(storageKey)
        // 占位身份（recordChapterEntities 先于 loadOrCreate）在拿到真实身份时补全；强身份键只认同一把。
        // 只改内存：读不落盘——坏文件隔离后读口不该顺手把一份干净图写成「已修复」的假象。
        if (record.identity.title === '' && identity.title !== '') record.identity = identity
        return this.clone(record)
      })
    } catch (e) {
      // IO / 权限读失败：本次只让调用方拿到一张**不缓存、不落盘**的空图（听书照常起播），
      // 绝不能用空图去覆盖磁盘上可能完好的实体、约束与音色锁。写动词仍会如实抛给调用方。
      log.error('角色图谱读取失败（本次按空图读，不覆盖磁盘；写入会如实报错）：', e)
      return this.clone(emptyRecord(storageKey, identity))
    }
  }

  /**
   * 改名候选：同作者下归一化书名存在前缀 / 包含关系的其它图谱，只读提示，**不静默合并**。
   *
   * 弱身份（`key === null` / 占位作者）不参与：拿占位作者跨源匹配，会把互不相干的书提示成
   * 同一本。扫描磁盘时单文件读失败只跳过该条（提示坏了不该让选角视图失败），不向上抛。
   */
  async findTitleRewriteCandidates(identity: BookIdentity): Promise<TtsTitleRewriteSuggestion[]> {
    const current = normalizeBookIdentityParts(identity.title, identity.author)
    if (identity.key === null || current === null) return []
    const records = new Map<string, BookGraphRecord>()
    for (const [key, record] of this.cache) records.set(key, record)
    if (this.dir !== null) {
      let files: string[]
      try {
        files = await fs.readdir(this.dir)
      } catch (e) {
        log.warn('改名候选扫描失败（本次只回内存图谱）：', e)
        files = []
      }
      for (const file of files) {
        if (!file.endsWith('.json') || file.includes('.corrupt.')) continue
        const key = file.slice(0, -'.json'.length)
        if (key === identity.key || records.has(key)) continue
        try {
          const record = await this.readRecord(key)
          if (record !== null) records.set(key, record)
        } catch (e) {
          log.warn(`改名候选读取失败（跳过 ${key}）：`, e)
        }
      }
    }
    const out: TtsTitleRewriteSuggestion[] = []
    for (const record of records.values()) {
      if (record.storageKey === identity.key) continue
      const parts = normalizeBookIdentityParts(record.identity.title, record.identity.author)
      if (parts === null || parts.normalizedAuthor !== current.normalizedAuthor) continue
      if (parts.normalizedTitle === current.normalizedTitle) continue
      if (!parts.normalizedTitle.includes(current.normalizedTitle)
        && !current.normalizedTitle.includes(parts.normalizedTitle)) continue
      out.push({
        storageKey: record.storageKey,
        title: record.identity.title,
        author: record.identity.author,
      })
    }
    return out.sort((a, b) => a.title.localeCompare(b.title))
  }

  /**
   * 记录一章的实体历史：计数累积、别名并集、共现边并集、PageRank + mentionCount 重排 roleTier，
   * **不动 graphRevision**。章记录不是用户纠错：它不参与计划键，否则同一章第二次读计划永远命中不了缓存。
   *
   * **按章去重**：`chapter` 给了 `{ index, textHash }` 时，同一章同一正文哈希重复记录（换引擎 / 重启 /
   * 计划键失效后的重读）不再翻倍提及数与共现权重，也不占「5 章」步长；正文改了（哈希变）才算新记录。
   * 调用方不传时保持旧口径（逐次累计），供单测与无章身份的直调。
   *
   * **社团划分不在本调用里**：新章让 `pendingCommunityChapters` 累加，达到 `COMMUNITY_UPDATE_CHAPTERS`
   * 才在本函数**返回之后**排一个 `setTimeout(0)` 后台任务（热路径只排程、不聚类）。测试与
   * `flush` 用 `flushCommunityJobs()` 等它收敛。
   */
  async recordChapterEntities(
    storageKey: string,
    resolvedEntities: readonly ResolvedEntity[],
    constraints: readonly EntityConstraint[] = [],
    chapterFragments: readonly CooccurrenceTurn[] = [],
    chapter?: { index: number; textHash: string },
  ): Promise<BookGraphRecord> {
    const done = await this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const chapterKey = chapter === undefined ? null : String(chapter.index)
      const alreadyRecorded = chapter !== undefined && chapterKey !== null
        && record.recordedChapterHashes?.[chapterKey] === chapter.textHash
      if (!alreadyRecorded) {
        for (const entity of resolvedEntities) {
          if (entity.entityId === NARRATOR_ID || isForbiddenKey(entity.entityId)) continue
          const previous = ownRecordValue(record.entities, entity.entityId)
          record.entities[entity.entityId] = mergeEntity(previous, entity)
        }
        if (chapterFragments.length > 0) {
          const merged = updateCooccurrence(record.cooccurrence ?? [], chapterFragments)
          if (merged.length > 0) record.cooccurrence = merged
        }
        rankEntities(record.entities, record.cooccurrence ?? [])
        if (chapter !== undefined && chapterKey !== null) {
          record.recordedChapterHashes = {
            ...(record.recordedChapterHashes ?? {}),
            [chapterKey]: chapter.textHash,
          }
        }
        record.pendingCommunityChapters = (record.pendingCommunityChapters ?? 0) + 1
      }
      const hasConstraints = constraints.length > 0
      if (hasConstraints) {
        const byId = new Map(record.constraints.map((c) => [c.id, c]))
        for (const constraint of constraints) byId.set(constraint.id, normalizeConstraint(constraint))
        record.constraints = compressConstraints([...byId.values()])
      }
      if (!alreadyRecorded || hasConstraints) {
        record.updatedAt = Date.now()
        await this.persist(record)
      }
      return {
        snapshot: this.clone(record),
        due: !alreadyRecorded
          && (record.pendingCommunityChapters ?? 0) >= COMMUNITY_UPDATE_CHAPTERS,
      }
    })
    // 排程放在 withKey 之外：调用方拿到返回时后台任务一定还没跑，热路径延迟不包含聚类。
    if (done.due) this.scheduleCommunities(storageKey)
    return done.snapshot
  }

  /** 更新本书的选角偏好（旁白音色 / 模式）；空串 narratorVoiceId = 清掉该偏好。递增 graphRevision。 */
  async updateCastingPrefs(storageKey: string, patch: CastingPrefsPatch): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      let changed = false
      if (patch.narratorVoiceId !== undefined) {
        const voice = patch.narratorVoiceId.trim()
        if (voice === '') {
          if (record.narratorVoiceId !== undefined) { delete record.narratorVoiceId; changed = true }
        } else if (record.narratorVoiceId !== voice) {
          record.narratorVoiceId = voice
          changed = true
        }
      }
      if (patch.preferredMode !== undefined && record.preferredMode !== patch.preferredMode) {
        record.preferredMode = patch.preferredMode
        changed = true
      }
      if (changed) {
        record.graphRevision += 1
        record.updatedAt = Date.now()
        await this.persist(record)
      }
      return this.clone(record)
    })
  }

  /** 追加一条约束（同 id 覆盖）；递增 graphRevision。 */
  async appendConstraint(storageKey: string, constraint: EntityConstraint): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const byId = new Map(record.constraints.map((c) => [c.id, c]))
      byId.set(constraint.id, normalizeConstraint(constraint))
      record.constraints = compressConstraints([...byId.values()])
      record.graphRevision += 1
      record.updatedAt = Date.now()
      await this.persist(record)
      return this.clone(record)
    })
  }

  /**
   * 导演补丁的原子合并写口：**同一把锁内一次性落盘新增实体与导演约束（`source: 'director'` / `weight: 10`），
   * `bumpRevision` 至多递增 1**。
   *
   * 为什么不拆成两次写入：一次「AI 整理」同时带新实体与约束时，拆成两笔会刷出两轮磁盘写与
   * `graphRevision +2`，且第二笔失败会留下半更新图谱。
   */
  async applyDirectorBatch(
    storageKey: string,
    batch: {
      entities?: readonly ResolvedEntity[]
      constraints?: readonly EntityConstraint[]
    },
    opts?: { bumpRevision?: boolean },
  ): Promise<BookGraphRecord> {
    const entities = batch.entities ?? []
    const constraints = batch.constraints ?? []
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      if (entities.length === 0 && constraints.length === 0) return this.clone(record)
      const next = this.clone(record)
      const entitiesChanged = entities.length > 0 && applyDirectorEntitiesTo(next, entities)
      const constraintsChanged = constraints.length > 0 && applyDirectorConstraintsTo(next, constraints)
      if (!entitiesChanged && !constraintsChanged) return this.clone(record)
      if (entitiesChanged) rankEntities(next.entities, next.cooccurrence ?? [])
      if (opts?.bumpRevision === true) next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
    })
  }

  /**
   * 导演补丁的专用写口：**只写 `source: 'director'` / `weight: 10`**。
   * 后台异步导演调用时 `bumpRevision` 缺省为 false——换 revision 会当场作废在播章的计划键
   * （客户端拿到的旧 `planKey` 永远失效），这正好是「零阻塞、渐进修补」要避免的；
   * 仅当用户显式触发「AI 整理演员表」时才允许 `bumpRevision: true` 使旧章计划重放生效。
   *
   * 与用户约束的关系是单向的：同一 id 上已有 `source: 'user'` 时**原样保留**、导演这条静默
   * 丢弃；调用方递进来的 source / weight 一律不信，在写口重新盖成 director / 10。
   */
  async appendDirectorConstraints(
    storageKey: string,
    constraints: readonly EntityConstraint[],
    opts?: { bumpRevision?: boolean },
  ): Promise<BookGraphRecord> {
    return this.applyDirectorBatch(storageKey, { constraints }, opts)
  }

  /**
   * 导演新发现实体的写入接口：规则抽取漏掉的角色（如特殊别名、冷僻姓氏或外文名）可由导演补充入图。
   * 已存在条目绝不覆盖原有音色锁与累积计数，只补充缺失的别名或未知性别/年龄先验。
   */
  async appendDirectorEntities(
    storageKey: string,
    entities: readonly ResolvedEntity[],
    opts?: { bumpRevision?: boolean },
  ): Promise<BookGraphRecord> {
    return this.applyDirectorBatch(storageKey, { entities }, opts)
  }

  /** 精确撤销一条约束；不存在时原样返回（不递增 revision）。 */
  async removeConstraint(storageKey: string, constraintId: string): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const next = record.constraints.filter((c) => c.id !== constraintId)
      if (next.length !== record.constraints.length) {
        record.constraints = next
        record.graphRevision += 1
        record.updatedAt = Date.now()
        await this.persist(record)
      }
      return this.clone(record)
    })
  }

  /** 回滚一条导演约束（只删 `source: 'director'` 的同 id 条目）：用户约束绝不能被顾问层回滚误删。 */
  async removeDirectorConstraint(storageKey: string, constraintId: string): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const target = record.constraints.find((constraint) => constraint.id === constraintId)
      if (target === undefined || target.source !== 'director') return this.clone(record)
      record.constraints = record.constraints.filter((constraint) => constraint.id !== constraintId)
      record.graphRevision += 1
      record.updatedAt = Date.now()
      await this.persist(record)
      return this.clone(record)
    })
  }

  /** 单引擎音色锁：`voiceId: null` 删掉该引擎这一把，**不动其它引擎的锁**；变化才递增 revision。 */
  async setEntityVoiceLock(
    storageKey: string,
    entityId: string,
    engineId: string,
    voiceId: string | null,
  ): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      if (isForbiddenKey(entityId) || isForbiddenKey(engineId)) return this.clone(record)
      const entity = ownRecordValue(record.entities, entityId)
      if (entity !== undefined) {
        const locks: Record<string, string> = {}
        if (entity.lockedVoicesByEngine !== undefined) {
          for (const [k, v] of Object.entries(entity.lockedVoicesByEngine)) {
            if (!isForbiddenKey(k)) locks[k] = v
          }
        }
        const had = Object.hasOwn(locks, engineId)
        let changed = false
        if (voiceId === null) {
          if (had) {
            Reflect.deleteProperty(locks, engineId)
            changed = true
          }
        } else if (locks[engineId] !== voiceId) {
          locks[engineId] = voiceId
          changed = true
        }
        if (changed) {
          if (Object.keys(locks).length === 0) delete entity.lockedVoicesByEngine
          else entity.lockedVoicesByEngine = locks
          record.graphRevision += 1
          record.updatedAt = Date.now()
          await this.persist(record)
        }
      }
      return this.clone(record)
    })
  }

  /** 删除一本书的图谱（文件 + 内存缓存）；走每键串行链并作废排队的后台社团任务，防止写回复活。 */
  async deleteGraph(storageKey: string): Promise<void> {
    this.deleteEpochs.set(storageKey, (this.deleteEpochs.get(storageKey) ?? 0) + 1)
    this.communityScheduled.delete(storageKey)
    await this.withKey(storageKey, async () => {
      this.cache.delete(storageKey)
      if (this.dir === null) return
      await fs.rm(this.fileOf(storageKey), { force: true })
    })
  }

  /**
   * 身份换轨（改书名 / 作者）：把旧键的图谱并到新键。
   *
   * 计划键含身份串，换轨后不可复用（由门面失效）；**用户的人工纠错与音色锁必须活下来**，
   * 所以图谱是合并而不是丢弃：约束按 id 并集（同 id 保留目标），实体目标缺则整条搬、
   * 两边都有时只补目标缺的引擎锁（不搬历史计数，避免同一本书的提及数翻倍）。
   * `dropSource = true`（旧键已无其它架位引用）时，合并成功后删掉旧文件。
   */
  async migrateIdentity(opts: {
    fromStorageKey: string
    toStorageKey: string
    targetIdentity: BookIdentity
    dropSource: boolean
  }): Promise<void> {
    if (opts.fromStorageKey === opts.toStorageKey || this.disposed) return
    const source = this.cache.get(opts.fromStorageKey) ?? await this.readRecord(opts.fromStorageKey)
    if (source === null) return
    await this.withKey(opts.toStorageKey, async () => {
      const target = await this.ensureRecord(opts.toStorageKey)
      if (target.identity.title === '') target.identity = opts.targetIdentity
      const byId = new Map(target.constraints.map((constraint) => [constraint.id, constraint]))
      for (const constraint of source.constraints) {
        if (!byId.has(constraint.id)) byId.set(constraint.id, normalizeConstraint(constraint))
      }
      target.constraints = compressConstraints([...byId.values()])
      for (const [id, entity] of Object.entries(source.entities)) {
        const existing = ownRecordValue(target.entities, id)
        if (existing === undefined) {
          target.entities[id] = {
            ...entity,
            aliases: [...entity.aliases],
            ...(entity.lockedVoicesByEngine === undefined
              ? {}
              : { lockedVoicesByEngine: { ...entity.lockedVoicesByEngine } }),
          }
          continue
        }
        if (entity.lockedVoicesByEngine !== undefined) {
          existing.lockedVoicesByEngine = {
            ...entity.lockedVoicesByEngine,
            ...(existing.lockedVoicesByEngine ?? {}),
          }
        }
      }
      if (target.narratorVoiceId === undefined && source.narratorVoiceId !== undefined) {
        target.narratorVoiceId = source.narratorVoiceId
      }
      if (target.preferredMode === undefined && source.preferredMode !== undefined) {
        target.preferredMode = source.preferredMode
      }
      if ((target.cooccurrence ?? []).length === 0 && source.cooccurrence !== undefined) {
        target.cooccurrence = source.cooccurrence.map((edge) => ({ ...edge }))
      }
      if (target.recordedChapterHashes === undefined && source.recordedChapterHashes !== undefined) {
        target.recordedChapterHashes = { ...source.recordedChapterHashes }
      }
      target.graphRevision = Math.max(target.graphRevision, source.graphRevision) + 1
      target.updatedAt = Date.now()
      await this.persist(target)
    })
    if (opts.dropSource && !this.isDisposed()) {
      // 删源也走源键的串行链并作废排程：另一条架位若正在 recordChapterEntities(源键)，
      // 链外删除会被它读到旧快照后写回，旧图谱复活并与新键分裂。
      this.deleteEpochs.set(opts.fromStorageKey, (this.deleteEpochs.get(opts.fromStorageKey) ?? 0) + 1)
      this.communityScheduled.delete(opts.fromStorageKey)
      await this.withKey(opts.fromStorageKey, async () => {
        this.cache.delete(opts.fromStorageKey)
        if (this.dir !== null) await fs.rm(this.fileOf(opts.fromStorageKey), { force: true })
      })
    }
  }

  /**
   * 等齐后台社团划分（测试、`flush` 与删书前的收口）。新记录若在等待期间再次达到步长，
   * 循环会把新排的那份也等掉——返回时 `communityJobs` 一定为空。
   */
  async flushCommunityJobs(): Promise<void> {
    for (;;) {
      const pending = [...this.communityJobs.values()]
      if (pending.length === 0) return
      await Promise.all(pending)
    }
  }

  /** 排一次非阻塞的社团划分：`setTimeout(0)` 把聚类推到当前请求的微任务之后，热路径只付排程成本。 */
  private scheduleCommunities(storageKey: string): void {
    if (this.disposed || this.communityScheduled.has(storageKey)) return
    this.communityScheduled.add(storageKey)
    const epoch = this.deleteEpochs.get(storageKey) ?? 0
    const job = new Promise<void>((resolve) => { setTimeout(resolve, 0) })
      .then(() => this.refreshCommunities(storageKey, epoch))
      .catch((e: unknown) => {
        // 派生字段坏了不该炸播放：保留 pending，下一次累计到步长再试。
        log.warn(`角色图谱社团划分失败（下一次累计到步长再试）：${storageKey}`, e)
      })
      .finally(() => {
        this.communityScheduled.delete(storageKey)
        this.communityJobs.delete(storageKey)
      })
    this.communityJobs.set(storageKey, job)
  }

  /**
   * 后台重算 `communityId`：Louvain 只读共现边，写派生字段，**不动 graphRevision**
   * （聚类改变音色复用偏好，但不该让在播章的计划键当场失效）。
   */
  private async refreshCommunities(storageKey: string, epoch: number): Promise<void> {
    // 卸载后不再回写：排程发生在 dispose 之前的任务也只留痕、不落盘
    if (this.disposed) return
    await this.withKey(storageKey, async () => {
      if ((this.deleteEpochs.get(storageKey) ?? 0) !== epoch) return
      const record = await this.ensureRecord(storageKey)
      const nodes = Object.keys(record.entities).filter((id) => !isChapterScopedEntityId(id))
      const known = new Set(nodes)
      const edges = (record.cooccurrence ?? []).filter((edge) => known.has(edge.a) && known.has(edge.b))
      const communities = edges.length === 0 ? null : detectCommunitiesLouvain(nodes, edges)
      let changed = false
      for (const [id, entity] of Object.entries(record.entities)) {
        const next = communities === null || isChapterScopedEntityId(id)
          ? undefined
          : communities.get(id)
        if (next === undefined) {
          if (entity.communityId !== undefined) {
            delete entity.communityId
            changed = true
          }
        } else if (entity.communityId !== next) {
          entity.communityId = next
          changed = true
        }
      }
      if ((record.pendingCommunityChapters ?? 0) !== 0) {
        record.pendingCommunityChapters = 0
        changed = true
      }
      if (changed) {
        record.updatedAt = Date.now()
        await this.persist(record)
      }
    })
  }

  // ── 内部 ────────────────────────────────────────────────────────────────

  private clone(record: BookGraphRecord): BookGraphRecord {
    const entities: Record<string, StoredEntityRecord> = {}
    for (const [key, entity] of Object.entries(record.entities)) {
      const locks = entity.lockedVoicesByEngine
      entities[key] = {
        ...entity,
        aliases: [...entity.aliases],
        ...(locks === undefined ? {} : { lockedVoicesByEngine: { ...locks } }),
      }
    }
    return {
      schemaVersion: BOOK_GRAPH_SCHEMA_VERSION,
      storageKey: record.storageKey,
      identity: { ...record.identity },
      graphRevision: record.graphRevision,
      ...(record.narratorVoiceId === undefined ? {} : { narratorVoiceId: record.narratorVoiceId }),
      ...(record.preferredMode === undefined ? {} : { preferredMode: record.preferredMode }),
      entities,
      constraints: record.constraints.map((constraint) => ({ ...constraint })),
      ...(record.cooccurrence === undefined
        ? {}
        : { cooccurrence: record.cooccurrence.map((edge) => ({ ...edge })) }),
      ...(record.pendingCommunityChapters === undefined
        ? {}
        : { pendingCommunityChapters: record.pendingCommunityChapters }),
      ...(record.recordedChapterHashes === undefined
        ? {}
        : { recordedChapterHashes: { ...record.recordedChapterHashes } }),
      updatedAt: record.updatedAt,
    }
  }

  private async withKey<T>(storageKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(storageKey) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(fn)
    const tail = run.then(() => undefined, () => undefined)
    this.chains.set(storageKey, tail)
    try {
      return await run
    } finally {
      if (this.chains.get(storageKey) === tail) this.chains.delete(storageKey)
    }
  }

  private async ensureRecord(storageKey: string): Promise<BookGraphRecord> {
    const cached = this.cache.get(storageKey)
    if (cached !== undefined) return cached
    const record = await this.readRecord(storageKey) ?? emptyRecord(storageKey, cleanIdentityOf(storageKey))
    this.cache.set(storageKey, record)
    return record
  }

  private async readRecord(storageKey: string): Promise<BookGraphRecord | null> {
    if (this.dir === null) return null
    const file = this.fileOf(storageKey)
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      // 权限 / IO 错误不冒充「没有这张图」：向上抛，写动词据此拒写；读口（loadOrCreate）兜成不缓存的空图。
      throw e
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      await this.quarantine(file, e)
      return null
    }
    const record = parseRecord(parsed, storageKey)
    if (record === null) {
      await this.quarantine(file, new Error('schemaVersion 或字段形状认不出'))
      return null
    }
    return record
  }

  /** 坏文件隔离：改名 `.corrupt.<ts>`；改名失败也只 warn（文件留在原地不炸播放）。 */
  private async quarantine(file: string, cause: unknown): Promise<void> {
    const target = `${file}.corrupt.${Date.now()}`
    try {
      await fs.rename(file, target)
      log.error(`角色图谱损坏，已隔离为 ${path.basename(target)} 并回退到干净图谱：`, cause)
    } catch (e) {
      log.error(`角色图谱损坏且隔离失败（继续按干净图谱读）：${file}`, cause, e)
    }
  }

  private async persist(record: BookGraphRecord): Promise<void> {
    if (this.disposed) return
    if (this.dir !== null) {
      await fs.mkdir(this.dir, { recursive: true })
      await writeFileAtomic(this.fileOf(record.storageKey), JSON.stringify(record, null, 2))
    }
    this.cache.set(record.storageKey, record)
  }
}

function applyDirectorConstraintsTo(record: BookGraphRecord, constraints: readonly EntityConstraint[]): boolean {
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

function applyDirectorEntitiesTo(record: BookGraphRecord, entities: readonly ResolvedEntity[]): boolean {
  let changed = false
  for (const incoming of entities) {
    if (incoming.entityId === NARRATOR_ID || isForbiddenKey(incoming.entityId)) continue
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
    const incomingScore = clampGender(incoming.ruleGenderScore ?? incoming.genderScore)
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