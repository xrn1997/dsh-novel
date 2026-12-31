import { randomUUID } from 'node:crypto'
import { log } from '../http/log.js'
import { BookNotOnShelfError, InvalidRequestError } from '../http/errors.js'
import type { Shelf } from '../local/shelf.js'
import type { PlanStore } from './plan-store.js'
import type { BookGraphStore } from './graph/book-graph-store.js'
import { storageKeyOf } from './graph/book-graph-store.js'
import { identityOf } from './book-identity.js'
import type { ChapterCarryState, EntityConstraint, ResolvedEntity } from './planner/types.js'
import type { CooccurrenceTurn } from './graph/cooccurrence.js'
import { canonicalKey } from './graph/entity-resolver.js'
import type { BookIdentity, ShelfBook, TtsCastPutBody, TtsCastConstraintBody } from '@dsh-novel/shared/wire.js'

function storageKeyOfBook(book: ShelfBook): string {
  return storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey)
}

/** 一次听书写操作的作用域：架位、身份、存储键与架位守卫一并交给调用方。
 *  `checked(await task)` 在读取结果的同一拍复核架位，避免校验与消费之间再让出一次执行权。 */
export interface BookScope {
  readonly shelfBook: ShelfBook
  readonly identity: BookIdentity
  readonly storageKey: string
  readonly check: () => void
  checked<T>(value: T): T
}

/**
 * 书籍级听书状态：跨章 carry、角色图谱与章计划的迁移 / 清理、在途迁移账、
 * 架位守卫与「写即失效计划」的统一入口都归它。书架与听书写路径改派生状态只经这一处。
 */
export class BookTtsState {
  private readonly chapterCarry = new Map<string, ChapterCarryState>()
  private readonly identityChanges = new WeakMap<ShelfBook, symbol>()
  private readonly pendingIdentityMigrations = new Set<Promise<void>>()
  private readonly identityMigrationChains = new Map<string, Promise<void>>()
  private readonly shelf: Shelf
  private readonly planStore: PlanStore
  private readonly graphStore: BookGraphStore
  private readonly signal: AbortSignal | undefined

  constructor(deps: { shelf: Shelf; planStore: PlanStore; graphStore: BookGraphStore; signal?: AbortSignal }) {
    this.signal = deps.signal
    this.shelf = deps.shelf
    this.planStore = deps.planStore
    this.graphStore = deps.graphStore
  }

  /** 进度更新沿用原架位，删除再加会换对象。身份迁移还要单独留记号，改回原名也不能恢复旧任务。 */
  private guard(book: ShelfBook): () => void {
    const revision = this.identityChanges.get(book)
    const sourceId = book.sourceId
    return () => {
      this.signal?.throwIfAborted()
      if (this.shelf.get(book.bookKey) !== book) throw new BookNotOnShelfError(book.bookKey)
      if (this.identityChanges.get(book) !== revision || book.sourceId !== sourceId) {
        throw new InvalidRequestError('书籍身份已变更，请重新请求')
      }
    }
  }

  /** 听书目标的作用域入口：书必须在架上；身份、存储键与守卫从同一份架位读数派生。 */
  bookOf(bookKey: string): BookScope {
    this.signal?.throwIfAborted()
    const shelfBook = this.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const storageKey = storageKeyOf(identity, bookKey)
    const check = this.guard(shelfBook)
    return {
      shelfBook,
      identity,
      storageKey,
      check,
      checked: <T>(value: T): T => {
        check()
        return value
      },
    }
  }

  /** 计划失效的唯一写口：身份迁移、删书与所有选角写都从这里失效，不再各自手调。 */
  private invalidateBook(storageKey: string, keepPlanKey?: string): void {
    this.planStore.invalidateBook(storageKey, keepPlanKey)
  }

  /** 落盘即失效。即使等待期间架位已移除，其它共享这部作品的架位也不能继续使用旧计划。 */
  async commitCastWrite<T>(scope: BookScope, write: () => Promise<T>): Promise<T> {
    scope.check()
    const result = await write()
    this.invalidateBook(scope.storageKey)
    scope.check()
    return result
  }

  /** 旁白与角色锁共用同一个音色目录。每次落盘独立失效，第二笔失败也不能留下第一笔的旧计划。 */
  async saveCast(book: BookScope, scope: string | null, p: TtsCastPutBody): Promise<void> {
    if (p.narratorVoiceId !== undefined || p.mode !== undefined) {
      await this.commitCastWrite(book, () =>
        this.graphStore.updateCastingPrefs(book.storageKey, {
          ...(scope !== null && p.narratorVoiceId !== undefined
            ? { narratorVoiceId: p.narratorVoiceId, voiceScope: scope }
            : {}),
          ...(p.mode === undefined ? {} : { preferredMode: p.mode }),
        }),
      )
    }
    const lock = p.voiceLock
    if (lock !== undefined && scope !== null) {
      await this.commitCastWrite(book, () =>
        this.graphStore.setEntityVoiceLock(book.storageKey, lock.entityId, scope, lock.voiceId),
      )
    }
  }

  async saveConstraint(book: BookScope, p: TtsCastConstraintBody): Promise<void> {
    if (p.action === 'remove') {
      await this.commitCastWrite(book, () => this.graphStore.removeConstraint(book.storageKey, p.constraintId))
      return
    }
    const input = p.constraint
    // 用户反复切换同一实体的性别时覆盖原行。
    const constraint: EntityConstraint = {
      id: p.constraintId ?? (input.kind === 'gender' ? `user:gender:${canonicalKey(input.a)}` : randomUUID()),
      ...input,
      source: 'user',
      weight: Number.POSITIVE_INFINITY,
      createdAt: Date.now(),
    }
    await this.commitCastWrite(book, () => this.graphStore.appendConstraint(book.storageKey, constraint))
  }

  /** 章实体入图不递增 graphRevision。全局提及数改变时只保留刚生成的计划，其它章复听时重排。 */
  async recordChapter(
    book: BookScope,
    chapter: {
      index: number
      textHash: string
      planKey: string
      entities: readonly ResolvedEntity[]
      fragments: readonly CooccurrenceTurn[]
    },
  ): Promise<void> {
    book.check()
    try {
      await this.graphStore.recordChapterEntities(book.storageKey, chapter.entities, [], chapter.fragments, {
        index: chapter.index,
        textHash: chapter.textHash,
        onRecorded: (changed) => {
          if (changed) this.invalidateBook(book.storageKey, chapter.planKey)
        },
      })
    } catch (e) {
      log.warn(`章实体写入角色图谱失败（本章照常播放）：${book.storageKey}`, e)
    }
    book.check()
  }

  /** 跨章连续性（ADR-0132）：按图谱存储键记录上一章的 `nextCarry`，只接相邻章。 */
  carryOf(storageKey: string): ChapterCarryState | undefined {
    return this.chapterCarry.get(storageKey)
  }

  setCarry(storageKey: string, carry: ChapterCarryState): void {
    this.chapterCarry.set(storageKey, carry)
  }

  clearCarry(): void {
    this.chapterCarry.clear()
  }

  /** 书名 / 作者变化 → 图谱存储键换轨 + carry 挪位 + 计划失效；异步迁移计入 flush。失败只 warn。 */
  migrateIdentity(oldIdentity: BookIdentity | null, after: ShelfBook): void {
    if (oldIdentity === null) return
    const newIdentity = identityOf(after.title, after.author ?? null)
    const oldStorageKey = storageKeyOf(oldIdentity, after.bookKey)
    const newStorageKey = storageKeyOf(newIdentity, after.bookKey)
    if (oldStorageKey === newStorageKey) return
    this.identityChanges.set(after, Symbol())

    const carry = this.chapterCarry.get(oldStorageKey)
    this.chapterCarry.delete(oldStorageKey)
    if (carry !== undefined) this.chapterCarry.set(newStorageKey, carry)
    // 计划键含身份串，换轨后旧计划不可复用；新键上若已赶在迁移前生成过计划，迁移完成后也要重来。
    this.invalidateBook(oldStorageKey)
    this.invalidateBook(newStorageKey)

    const prev = this.identityMigrationChains.get(after.bookKey) ?? Promise.resolve()
    const job = prev
      .catch(() => undefined)
      .then(() =>
        this.graphStore.migrateIdentity({
          fromStorageKey: oldStorageKey,
          toStorageKey: newStorageKey,
          targetIdentity: newIdentity,
          // 迁移期间原作品可能又被加回，删旧图之前按最新书架裁定。
          shouldDropSource: () => !this.shelf.list().some((book) => storageKeyOfBook(book) === oldStorageKey),
        }),
      )
      .catch((e: unknown) => {
        log.warn(`书名 / 作者变更后的图谱迁移失败（${oldStorageKey} → ${newStorageKey}，旧数据保留）：`, e)
      })
    this.identityMigrationChains.set(after.bookKey, job)
    this.pendingIdentityMigrations.add(job)
    void job.finally(() => {
      if (this.identityMigrationChains.get(after.bookKey) === job) {
        this.identityMigrationChains.delete(after.bookKey)
      }
      this.pendingIdentityMigrations.delete(job)
      this.invalidateBook(newStorageKey)
    })
  }

  /** 删书后的连带清理：剩余书架不再引用同一 storageKey 时，删图谱 / 计划 / carry；失败只 warn。 */
  async onBooksRemoved(removed: readonly ShelfBook[], remaining: readonly ShelfBook[]): Promise<void> {
    // 改名和删书可以紧邻发生。先等这些架位的迁移写完，防止删完目标图后又迁入。
    const moving = removed.flatMap((book) => this.identityMigrationChains.get(book.bookKey) ?? [])
    if (moving.length > 0) await Promise.all(moving)
    const stillReferenced = new Set((moving.length > 0 ? this.shelf.list() : remaining).map(storageKeyOfBook))
    // 整批先登记失效和按键排队的删除。逐本等待会让后面几本误删重加后的新记录。
    const cleanup: Promise<unknown>[] = []
    for (const storageKey of new Set(removed.map(storageKeyOfBook))) {
      if (stillReferenced.has(storageKey)) continue
      this.chapterCarry.delete(storageKey)
      // 同步失效内存计划再排图谱删除，后台导演不能在删图与失效之间写回。
      cleanup.push(
        this.planStore.deleteBookPlans(storageKey).catch((e: unknown) => {
          log.warn(`删书连带清理章计划缓存失败（删书本身已完成）：${storageKey}`, e)
        }),
        this.graphStore.deleteGraph(storageKey).catch((e: unknown) => {
          log.warn(`删书连带清理角色图谱失败（删书本身已完成）：${storageKey}`, e)
        }),
      )
    }
    await Promise.all(cleanup)
  }

  /** 封住图谱与计划存储的后台写入（卸载后旧实例不再动同数据根新实例的目录）。 */
  async disposeStores(): Promise<void> {
    this.graphStore.dispose()
    this.planStore.dispose()
    // 封闸只能阻止下一笔写入，已经进入文件系统的任务也必须在交接前退出。
    await Promise.all([this.graphStore.flushChains(), this.planStore.flush()])
  }

  /** 身份迁移和图谱落盘都可能追加计划清理，必须最后排空计划队列。 */
  async flush(): Promise<void> {
    await Promise.all([...this.pendingIdentityMigrations])
    await this.graphStore.flushChains()
    await this.graphStore.flushCommunityJobs()
    await this.planStore.flush()
  }
}
