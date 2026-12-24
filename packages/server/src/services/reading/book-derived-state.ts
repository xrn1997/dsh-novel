import { log } from '../http/log.js'
import type { Shelf } from '../local/shelf.js'
import type { PlanStore } from '../tts/plan-store.js'
import type { BookGraphStore } from '../tts/graph/book-graph-store.js'
import { storageKeyOf } from '../tts/graph/book-graph-store.js'
import { identityOf } from '../tts/book-identity.js'
import type { ChapterCarryState } from '../tts/planner/types.js'
import type { BookIdentity, ShelfBook } from '@dsh-novel/shared/wire.js'

/**
 * 书籍身份的派生状态协调器：跨章 carry、角色图谱与章计划的迁移 / 清理、在途迁移账与收尾 flush 都归它。
 * 写书与删书都只经这一处改派生状态——删书不再漏掉 `chapterCarry` 的逐出（`ADR-0131`）。
 */
export class BookDerivedStateCoordinator {
  private readonly chapterCarry = new Map<string, ChapterCarryState>()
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

    const carry = this.chapterCarry.get(oldStorageKey)
    this.chapterCarry.delete(oldStorageKey)
    if (carry !== undefined) this.chapterCarry.set(newStorageKey, carry)
    // 计划键含身份串，换轨后旧计划不可复用；新键上若已赶在迁移前生成过计划，迁移完成后也要重来。
    this.planStore.invalidateBook(oldStorageKey)
    this.planStore.invalidateBook(newStorageKey)

    const stillReferenced = this.shelf
      .list()
      .some(
        (book) =>
          book.bookKey !== after.bookKey &&
          storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey) === oldStorageKey,
      )
    const prev = this.identityMigrationChains.get(after.bookKey) ?? Promise.resolve()
    const job = prev
      .catch(() => undefined)
      .then(() =>
        this.graphStore.migrateIdentity({
          fromStorageKey: oldStorageKey,
          toStorageKey: newStorageKey,
          targetIdentity: newIdentity,
          dropSource: !stillReferenced,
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
    const storageKeyOfBook = (book: ShelfBook): string =>
      storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey)
    const stillReferenced = new Set(remaining.map(storageKeyOfBook))
    const handled = new Set<string>()
    for (const book of removed) {
      const storageKey = storageKeyOfBook(book)
      if (stillReferenced.has(storageKey) || handled.has(storageKey)) continue
      handled.add(storageKey)
      this.chapterCarry.delete(storageKey)
      try {
        await this.graphStore.deleteGraph(storageKey)
      } catch (e) {
        log.warn(`删书连带清理角色图谱失败（删书本身已完成）：${storageKey}`, e)
      }
      try {
        await this.planStore.deleteBookPlans(storageKey)
      } catch (e) {
        log.warn(`删书连带清理章计划缓存失败（删书本身已完成）：${storageKey}`, e)
      }
    }
  }

  /** 收尾落盘：等齐在途身份迁移，再等章计划 / 书图写链与后台社团划分落定。 */
  async flush(): Promise<void> {
    await Promise.all([...this.pendingIdentityMigrations])
    await Promise.all([this.planStore.flush(), this.graphStore.flushChains(), this.graphStore.flushCommunityJobs()])
  }
}
