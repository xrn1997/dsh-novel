import { log } from '../http/log.js'
import { BookNotOnShelfError, InvalidRequestError } from '../http/errors.js'
import type { Shelf } from '../local/shelf.js'
import type { PlanStore } from '../tts/plan-store.js'
import type { BookGraphStore } from '../tts/graph/book-graph-store.js'
import { storageKeyOf } from '../tts/graph/book-graph-store.js'
import { identityOf } from '../tts/book-identity.js'
import type { ChapterCarryState } from '../tts/planner/types.js'
import type { BookIdentity, ShelfBook } from '@dsh-novel/shared/wire.js'

function storageKeyOfBook(book: ShelfBook): string {
  return storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey)
}

/**
 * 书籍身份的派生状态协调器：跨章 carry、角色图谱与章计划的迁移 / 清理、在途迁移账与收尾 flush 都归它。
 * 写书与删书都只经这一处改派生状态——删书不再漏掉 `chapterCarry` 的逐出（`ADR-0131`）。
 */
export class BookDerivedStateCoordinator {
  private readonly chapterCarry = new Map<string, ChapterCarryState>()
  private readonly identityChanges = new WeakMap<ShelfBook, symbol>()
  private readonly pendingIdentityMigrations = new Set<Promise<void>>()
  private readonly identityMigrationChains = new Map<string, Promise<void>>()
  private readonly shelf: Shelf
  private readonly planStore: PlanStore
  private readonly graphStore: BookGraphStore

  constructor(deps: { shelf: Shelf; planStore: PlanStore; graphStore: BookGraphStore }) {
    this.shelf = deps.shelf
    this.planStore = deps.planStore
    this.graphStore = deps.graphStore
  }

  /** 进度更新沿用原架位，删除再加会换对象。身份迁移还要单独留记号，改回原名也不能恢复旧任务。 */
  guard(book: ShelfBook): () => void {
    const revision = this.identityChanges.get(book)
    const sourceId = book.sourceId
    return () => {
      if (this.shelf.get(book.bookKey) !== book) throw new BookNotOnShelfError(book.bookKey)
      if (this.identityChanges.get(book) !== revision || book.sourceId !== sourceId) {
        throw new InvalidRequestError('书籍身份已变更，请重新请求')
      }
    }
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
    this.planStore.invalidateBook(oldStorageKey)
    this.planStore.invalidateBook(newStorageKey)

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
      this.planStore.invalidateBook(newStorageKey)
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

  /** 收尾落盘：等齐在途身份迁移，再等章计划 / 书图写链与后台社团划分落定。 */
  async flush(): Promise<void> {
    await Promise.all([...this.pendingIdentityMigrations])
    await Promise.all([this.planStore.flush(), this.graphStore.flushChains(), this.graphStore.flushCommunityJobs()])
  }
}
