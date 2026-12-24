import { describe, expect, it, vi } from 'vitest'
import { BookDerivedStateCoordinator } from '@dsh-novel/server/services/reading/book-derived-state.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import { storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import type { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import type { PlanStore } from '@dsh-novel/server/services/tts/plan-store.js'
import type { BookGraphStore } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import type { ChapterCarryState } from '@dsh-novel/server/services/tts/planner/types.js'
import type { ShelfBook } from '@dsh-novel/shared/wire.js'

/** 一本书在书架上的最小投影（协调器只读 bookKey/title/author 算 storageKey）。 */
function book(over: { bookKey: string; title: string; author?: string | null }): ShelfBook {
  return { ...over, author: over.author ?? null } as ShelfBook
}

function storageKeyOfBook(b: ShelfBook): string {
  return storageKeyOf(identityOf(b.title, b.author ?? null), b.bookKey)
}

function make(remaining: ShelfBook[] = []) {
  const planStore = {
    invalidateBook: vi.fn(),
    deleteBookPlans: vi.fn(async () => undefined),
    flush: vi.fn(async () => undefined),
  }
  const graphStore = {
    migrateIdentity: vi.fn(async () => undefined),
    deleteGraph: vi.fn(async () => undefined),
    flushChains: vi.fn(async () => undefined),
    flushCommunityJobs: vi.fn(async () => undefined),
  }
  const shelf = { list: () => remaining } as unknown as Shelf
  const coordinator = new BookDerivedStateCoordinator({
    shelf,
    planStore: planStore as unknown as PlanStore,
    graphStore: graphStore as unknown as BookGraphStore,
  })
  return { coordinator, planStore, graphStore, remaining }
}

const carryOf = (chapter: number): ChapterCarryState => ({ activeChapterIndex: chapter }) as ChapterCarryState

describe('BookDerivedStateCoordinator', () => {
  it('删书：剩余书架不再引用同一 storageKey 时逐出 chapterCarry、图谱与计划；共享键保留', async () => {
    const kept = book({ bookKey: 'k-shared', title: '共享之书', author: '作者甲' })
    const doomed = book({ bookKey: 'k-only', title: '独有之书', author: '作者乙' })
    const { coordinator, planStore, graphStore, remaining } = make([kept])
    coordinator.setCarry(storageKeyOfBook(doomed), carryOf(2))
    coordinator.setCarry(storageKeyOfBook(kept), carryOf(1))
    // 被删的副本与仍在架上的条目共享 storageKey：派生状态保留
    const sharedTwin = book({ bookKey: 'k-shared-2', title: '共享之书', author: '作者甲' })

    await coordinator.onBooksRemoved([doomed, sharedTwin], remaining)

    expect(coordinator.carryOf(storageKeyOfBook(doomed))).toBeUndefined()
    expect(coordinator.carryOf(storageKeyOfBook(kept))).toEqual(carryOf(1))
    expect(graphStore.deleteGraph).not.toHaveBeenCalledWith(storageKeyOfBook(sharedTwin))
    expect(graphStore.deleteGraph).toHaveBeenCalledWith(storageKeyOfBook(doomed))
    expect(graphStore.deleteGraph).not.toHaveBeenCalledWith(storageKeyOfBook(kept))
    expect(planStore.deleteBookPlans).toHaveBeenCalledWith(storageKeyOfBook(doomed))
    expect(planStore.deleteBookPlans).toHaveBeenCalledTimes(1)
  })

  it('删书清理失败（图谱删失败）：carry 已逐出且计划清理照常尝试，不向删书回传失败', async () => {
    const doomed = book({ bookKey: 'k-fail', title: '清不掉的书', author: '作者丙' })
    const { coordinator, planStore, graphStore } = make()
    graphStore.deleteGraph.mockRejectedValueOnce(new Error('EACCES'))
    coordinator.setCarry(storageKeyOfBook(doomed), carryOf(4))

    await expect(coordinator.onBooksRemoved([doomed], [])).resolves.toBeUndefined()
    expect(coordinator.carryOf(storageKeyOfBook(doomed))).toBeUndefined()
    expect(planStore.deleteBookPlans).toHaveBeenCalledWith(storageKeyOfBook(doomed))
  })

  it('身份迁移：carry 挪位、旧新计划都失效、图谱迁移入在途账且 flush 等齐', async () => {
    const before = book({ bookKey: 'k1', title: '旧书名', author: '某作者' })
    const after = book({ bookKey: 'k1', title: '新书名', author: '某作者' })
    const oldSeat = book({ bookKey: 'k2', title: '旧书名', author: '某作者' })
    const { coordinator, planStore, graphStore, remaining } = make([oldSeat])
    const oldKey = storageKeyOfBook(before)
    const newKey = storageKeyOfBook(after)
    coordinator.setCarry(oldKey, carryOf(5))

    coordinator.migrateIdentity(identityOf(before.title, before.author), after)
    expect(coordinator.carryOf(oldKey)).toBeUndefined()
    expect(coordinator.carryOf(newKey)).toEqual(carryOf(5))
    expect(planStore.invalidateBook).toHaveBeenCalledWith(oldKey)
    expect(planStore.invalidateBook).toHaveBeenCalledWith(newKey)
    await coordinator.flush()
    expect(graphStore.migrateIdentity).toHaveBeenCalledWith({
      fromStorageKey: oldKey,
      toStorageKey: newKey,
      targetIdentity: identityOf(after.title, after.author),
      dropSource: false,
    })
    expect(remaining).toEqual([oldSeat])
    expect(planStore.flush).toHaveBeenCalled()
    expect(graphStore.flushChains).toHaveBeenCalled()
    expect(graphStore.flushCommunityJobs).toHaveBeenCalled()
  })
})
