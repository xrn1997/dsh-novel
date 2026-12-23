import { promises as fs } from 'node:fs'
import path from 'node:path'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/shared/wire.js'
import type { BookIdentity, TtsTitleRewriteSuggestion } from '@dsh-novel/shared/wire.js'
import { normalizeBookIdentityParts } from '@dsh-novel/shared/book-identity.js'
import { log } from '../../http/log.js'
import { writeFileAtomic } from '../../cache/storage.js'
import type { EntityConstraint, ResolvedEntity } from '../planner/types.js'
import { detectCommunitiesLouvain, isChapterScopedEntityId, updateCooccurrence } from './cooccurrence.js'
import type { CooccurrenceTurn } from './cooccurrence.js'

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

import {
  BOOK_GRAPH_SCHEMA_VERSION,
  COMMUNITY_UPDATE_CHAPTERS,
  TTS_GRAPH_DIR,
  applyDirectorConstraintsTo,
  applyDirectorEntitiesTo,
  cleanIdentityOf,
  compressConstraints,
  emptyRecord,
  isForbiddenKey,
  mergeEntity,
  normalizeConstraint,
  ownRecordValue,
  parseRecord,
  rankEntities,
  storageKeyOf,
} from './book-graph-record.js'
import type { BookGraphRecord, CastingPrefsPatch, ReadOutcome, StoredEntityRecord } from './book-graph-record.js'

export * from './book-graph-record.js'

export class BookGraphStore {
  /** `null` = 直装缝没给数据根：只走内存，不碰真实磁盘（生产 `ReadingService.create` 恒给 dir）。 */
  private readonly dir: string | null
  private readonly cache = new Map<string, BookGraphRecord>()
  private readonly identityIndex = new Map<string, { mtimeMs: number; size: number; identity: BookIdentity }>()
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
        const outcome = await this.readRecordOutcome(storageKey)
        if (outcome.kind !== 'ok') return null
        this.cache.set(storageKey, outcome.record)
        return this.clone(outcome.record)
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
  /** 改名候选：同作者下归一化书名存在前缀 / 包含关系的其它图谱，只读提示，**不静默合并**；弱身份不参与，单文件读失败跳过。 */
  async findTitleRewriteCandidates(identity: BookIdentity): Promise<TtsTitleRewriteSuggestion[]> {
    const current = normalizeBookIdentityParts(identity.title, identity.author)
    if (identity.key === null || current === null) return []
    const records = new Map<string, { storageKey: string; identity: BookIdentity }>()
    for (const [key, record] of this.cache)
      records.set(key, { storageKey: record.storageKey, identity: record.identity })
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
          const stat = await fs.stat(path.join(this.dir, file))
          const cached = this.identityIndex.get(key)
          if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
            records.set(key, { storageKey: key, identity: cached.identity })
            continue
          }
          const outcome = await this.readRecordOutcome(key)
          if (outcome.kind === 'ok') {
            records.set(key, { storageKey: outcome.record.storageKey, identity: outcome.record.identity })
            if (this.identityIndex.size >= 512) this.identityIndex.clear()
            this.identityIndex.set(key, {
              mtimeMs: stat.mtimeMs,
              size: stat.size,
              identity: outcome.record.identity,
            })
          } else if (outcome.kind === 'io') {
            log.warn(`改名候选读取失败（跳过 ${key}）：`, outcome.error)
          }
        } catch {
          // 跳过单文件 stat / 读失败
        }
      }
    }
    const out: TtsTitleRewriteSuggestion[] = []
    for (const record of records.values()) {
      if (record.storageKey === identity.key) continue
      const parts = normalizeBookIdentityParts(record.identity.title, record.identity.author)
      if (parts === null || parts.normalizedAuthor !== current.normalizedAuthor) continue
      if (parts.normalizedTitle === current.normalizedTitle) continue
      if (
        !parts.normalizedTitle.includes(current.normalizedTitle) &&
        !current.normalizedTitle.includes(parts.normalizedTitle)
      )
        continue
      out.push({ storageKey: record.storageKey, title: record.identity.title, author: record.identity.author })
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
    chapter?: { index: number; textHash: string; onRecorded?: (changed: boolean) => void },
  ): Promise<BookGraphRecord> {
    const done = await this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const chapterKey = chapter === undefined ? null : String(chapter.index)
      const alreadyRecorded =
        chapter !== undefined && chapterKey !== null && record.recordedChapterHashes?.[chapterKey] === chapter.textHash
      const hasConstraints = constraints.length > 0
      if (alreadyRecorded && !hasConstraints) return { snapshot: this.clone(record), due: false, changed: false }
      // 写前克隆：落盘失败时内存缓存仍持原记录，不留下幽灵提及数 / 共现边 / 已录哈希。
      const next = this.clone(record)
      let due = false
      if (!alreadyRecorded) {
        for (const entity of resolvedEntities) {
          if (entity.entityId === NARRATOR_ENTITY_ID || isForbiddenKey(entity.entityId)) continue
          const previous = ownRecordValue(next.entities, entity.entityId)
          next.entities[entity.entityId] = mergeEntity(previous, entity)
        }
        // 章内临时角色（ch<N>:…）不进共现：PageRank / Louvain 只吃全局实体；旧边里的同类节点顺手清掉。
        const turns = chapterFragments.filter((turn) => !isChapterScopedEntityId(turn.speakerEntityId))
        const previousEdges = next.cooccurrence ?? []
        const globalEdges = previousEdges.filter(
          (edge) => !isChapterScopedEntityId(edge.a) && !isChapterScopedEntityId(edge.b),
        )
        if (turns.length > 0 || globalEdges.length !== previousEdges.length) {
          const merged = updateCooccurrence(globalEdges, turns)
          if (merged.length > 0) next.cooccurrence = merged
          else if (globalEdges.length !== previousEdges.length) delete next.cooccurrence
        }
        rankEntities(next.entities, next.cooccurrence ?? [])
        if (chapter !== undefined && chapterKey !== null) {
          next.recordedChapterHashes = {
            ...(next.recordedChapterHashes ?? {}),
            [chapterKey]: chapter.textHash,
          }
        }
        next.pendingCommunityChapters = (next.pendingCommunityChapters ?? 0) + 1
        due = next.pendingCommunityChapters >= COMMUNITY_UPDATE_CHAPTERS
      }
      if (hasConstraints) {
        const byId = new Map(next.constraints.map((c) => [c.id, c]))
        for (const constraint of constraints) byId.set(constraint.id, normalizeConstraint(constraint))
        next.constraints = compressConstraints([...byId.values()])
      }
      next.updatedAt = Date.now()
      await this.persist(next)
      return { snapshot: this.clone(next), due, changed: !alreadyRecorded }
    })
    chapter?.onRecorded?.(done.changed)
    // 排程放在 withKey 之外：调用方拿到返回时后台任务一定还没跑，热路径延迟不包含聚类。
    if (done.due) this.scheduleCommunities(storageKey)
    return done.snapshot
  }

  /** 旧图没有模型信息。只认领当前目录实际提供的音色；队列内重查，防止两个引擎同时认领。
   *  `scope === null`（源缺席 / 未就绪）或目录为空时无可认领对象，原样返回——不凭空造作用域。 */
  async loadCasting(
    identity: BookIdentity,
    bookKey: string,
    engineId: string,
    scope: string | null,
    voices: readonly { id: string }[],
  ): Promise<BookGraphRecord> {
    const graph = await this.loadOrCreate(identity, bookKey)
    if (scope === null || voices.length === 0 || isForbiddenKey(scope) || isForbiddenKey(engineId)) return graph
    const ids = new Set(voices.map((v) => v.id))
    const migrate = (record: BookGraphRecord) => {
      let changed = false
      if (
        record.narratorVoiceId &&
        ids.has(record.narratorVoiceId) &&
        !Object.hasOwn(record.narratorVoicesByEngine ?? {}, scope)
      ) {
        record.narratorVoicesByEngine = { ...record.narratorVoicesByEngine, [scope]: record.narratorVoiceId }
        delete record.narratorVoiceId
        changed = true
      }
      if (scope !== engineId)
        for (const entity of Object.values(record.entities)) {
          const locks = entity.lockedVoicesByEngine
          if (!locks || !Object.hasOwn(locks, engineId) || Object.hasOwn(locks, scope)) continue
          const legacy = locks[engineId]
          if (legacy && ids.has(legacy)) {
            locks[scope] = legacy
            Reflect.deleteProperty(locks, engineId)
            changed = true
          }
        }
      return changed
    }
    if (!migrate(graph)) return graph
    return this.withKey(graph.storageKey, async () => {
      const record = await this.ensureRecord(graph.storageKey)
      const next = this.clone(record)
      if (!migrate(next)) return next
      next.graphRevision++
      next.updatedAt = Date.now()
      try {
        await this.persist(next)
      } catch (e) {
        // 读路径按需迁移写盘失败时不能污染内存缓存，也不把只读查询打成 500。
        log.warn(`角色图谱音色作用域迁移写盘失败（本次沿用临时视图）：${graph.storageKey}`, e)
        return next
      }
      return this.clone(next)
    })
  }

  /** 更新本书的选角偏好（旁白音色 / 模式）；空串 narratorVoiceId = 清掉该偏好。递增 graphRevision。 */
  async updateCastingPrefs(storageKey: string, patch: CastingPrefsPatch): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      // 写前克隆：落盘失败时缓存不留半更新状态。
      const next = this.clone(record)
      let changed = false
      if (patch.narratorVoiceId !== undefined) {
        const voice = patch.narratorVoiceId.trim()
        if (patch.voiceScope !== undefined) {
          const scope = patch.voiceScope
          if (!isForbiddenKey(scope)) {
            const map = { ...next.narratorVoicesByEngine }
            if (voice === '' && Object.hasOwn(map, scope)) {
              Reflect.deleteProperty(map, scope)
              changed = true
            }
            if (voice !== '' && map[scope] !== voice) {
              map[scope] = voice
              changed = true
            }
            if (Object.keys(map).length) next.narratorVoicesByEngine = map
            else delete next.narratorVoicesByEngine
          }
        } else if (voice === '') {
          if (next.narratorVoiceId !== undefined) {
            delete next.narratorVoiceId
            changed = true
          }
        } else if (next.narratorVoiceId !== voice) {
          next.narratorVoiceId = voice
          changed = true
        }
      }
      if (patch.preferredMode !== undefined && next.preferredMode !== patch.preferredMode) {
        next.preferredMode = patch.preferredMode
        changed = true
      }
      if (!changed) return this.clone(record)
      next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
    })
  }

  /** 追加一条约束（同 id 覆盖）；递增 graphRevision。 */
  async appendConstraint(storageKey: string, constraint: EntityConstraint): Promise<BookGraphRecord> {
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const next = this.clone(record)
      const byId = new Map(next.constraints.map((c) => [c.id, c]))
      byId.set(constraint.id, normalizeConstraint(constraint))
      next.constraints = compressConstraints([...byId.values()])
      next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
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
      const constraints = record.constraints.filter((c) => c.id !== constraintId)
      if (constraints.length === record.constraints.length) return this.clone(record)
      const next = this.clone(record)
      next.constraints = constraints
      next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
    })
  }

  /** 回滚导演约束（只删 `source: 'director'` 的同 id 条目）：用户约束绝不能被顾问层回滚误删。
   *  同一次写盘、`graphRevision` 只加一次（20 条回滚不再写 20 次盘、涨 20 次版本）。 */
  async removeDirectorConstraints(storageKey: string, ids: readonly string[]): Promise<BookGraphRecord> {
    const wanted = new Set(ids)
    return this.withKey(storageKey, async () => {
      const record = await this.ensureRecord(storageKey)
      const remaining =
        wanted.size === 0
          ? record.constraints
          : record.constraints.filter((constraint) => !(constraint.source === 'director' && wanted.has(constraint.id)))
      if (remaining.length === record.constraints.length) return this.clone(record)
      const next = this.clone(record)
      next.constraints = remaining
      next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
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
      const currentEntity = ownRecordValue(record.entities, entityId)
      if (currentEntity === undefined) return this.clone(record)
      const next = this.clone(record)
      const entity = ownRecordValue(next.entities, entityId)
      if (entity === undefined) return this.clone(record)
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
      if (!changed) return this.clone(record)
      if (Object.keys(locks).length === 0) delete entity.lockedVoicesByEngine
      else entity.lockedVoicesByEngine = locks
      next.graphRevision += 1
      next.updatedAt = Date.now()
      await this.persist(next)
      return this.clone(next)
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
    const source = await this.withKey(opts.fromStorageKey, async () => {
      const existing = this.cache.get(opts.fromStorageKey) ?? (await this.readRecordForWrite(opts.fromStorageKey))
      return existing === null ? null : this.clone(existing)
    })
    if (source === null || this.isDisposed()) return
    await this.withKey(opts.toStorageKey, async () => {
      const current = await this.ensureRecord(opts.toStorageKey)
      // 写前克隆：落盘失败时缓存不留半合并状态。
      const target = this.clone(current)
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
      if (source.narratorVoicesByEngine)
        target.narratorVoicesByEngine = { ...source.narratorVoicesByEngine, ...target.narratorVoicesByEngine }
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

  /** 等齐全部书图写链（`ReadingService.flush` 与卸载交接用；与 `flushCommunityJobs` 分开：那是后台社团划分）。 */
  async flushChains(): Promise<void> {
    for (;;) {
      const pending = [...this.chains.values()]
      if (pending.length === 0) return
      await Promise.allSettled(pending)
    }
  }

  /** 排一次非阻塞的社团划分：`setTimeout(0)` 把聚类推到当前请求的微任务之后，热路径只付排程成本。 */
  private scheduleCommunities(storageKey: string): void {
    if (this.disposed || this.communityScheduled.has(storageKey)) return
    this.communityScheduled.add(storageKey)
    const epoch = this.deleteEpochs.get(storageKey) ?? 0
    const job = new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
      .then(() => this.refreshCommunities(storageKey, epoch))
      .catch((e: unknown) => {
        // 派生字段坏了不该炸播放：保留 pending，下一次累计到步长再试。
        log.warn(`角色图谱社团划分失败（下一次累计到步长再试）：${storageKey}`, e)
      })
      .finally(() => {
        this.communityScheduled.delete(storageKey)
        if (this.communityJobs.get(storageKey) === job) this.communityJobs.delete(storageKey)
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
      // 写前克隆：落盘失败时缓存保留原 pendingCommunityChapters 与旧社团，下一次累计到步长再试。
      const nextRecord = this.clone(record)
      let changed = false
      for (const [id, entity] of Object.entries(nextRecord.entities)) {
        const next = communities === null || isChapterScopedEntityId(id) ? undefined : communities.get(id)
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
      if ((nextRecord.pendingCommunityChapters ?? 0) !== 0) {
        nextRecord.pendingCommunityChapters = 0
        changed = true
      }
      if (changed) {
        nextRecord.updatedAt = Date.now()
        await this.persist(nextRecord)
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
      ...(record.narratorVoicesByEngine ? { narratorVoicesByEngine: { ...record.narratorVoicesByEngine } } : {}),
      ...(record.narratorVoiceId === undefined ? {} : { narratorVoiceId: record.narratorVoiceId }),
      ...(record.preferredMode === undefined ? {} : { preferredMode: record.preferredMode }),
      entities,
      constraints: record.constraints.map((constraint) => ({ ...constraint })),
      ...(record.cooccurrence === undefined ? {} : { cooccurrence: record.cooccurrence.map((edge) => ({ ...edge })) }),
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
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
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
    const outcome = await this.readRecordOutcome(storageKey)
    if (outcome.kind === 'io') throw outcome.error
    const record = outcome.kind === 'ok' ? outcome.record : emptyRecord(storageKey, cleanIdentityOf(storageKey))
    this.cache.set(storageKey, record)
    return record
  }

  /** 写路径要区分「没有」与「读不出来」：缺/坏都回 null，IO/权限如实抛。 */
  private async readRecordForWrite(storageKey: string): Promise<BookGraphRecord | null> {
    const outcome = await this.readRecordOutcome(storageKey)
    if (outcome.kind === 'io') throw outcome.error
    return outcome.kind === 'ok' ? outcome.record : null
  }

  private async readRecordOutcome(storageKey: string): Promise<ReadOutcome> {
    if (this.dir === null) return { kind: 'missing' }
    const file = this.fileOf(storageKey)
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      // 权限 / IO 错误不冒充「没有这张图」：向上抛，写动词据此拒写；读口（loadOrCreate）兜成不缓存的空图。
      return { kind: 'io', error: e }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (e) {
      await this.quarantine(file, e)
      return { kind: 'corrupt' }
    }
    const record = parseRecord(parsed, storageKey)
    if (record === null) {
      await this.quarantine(file, new Error('schemaVersion 或字段形状认不出'))
      return { kind: 'corrupt' }
    }
    return { kind: 'ok', record }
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
    const snapshot = this.clone(record)
    if (this.dir !== null) {
      await fs.mkdir(this.dir, { recursive: true })
      await writeFileAtomic(this.fileOf(snapshot.storageKey), JSON.stringify(snapshot))
    }
    this.cache.set(snapshot.storageKey, snapshot)
  }
}
