import { describe, expect, it, vi } from 'vitest'
import { BookDerivedStateCoordinator } from '@dsh-novel/server/services/reading/book-derived-state.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { PlanStore } from '@dsh-novel/server/services/tts/plan-store.js'
import type { ChapterCarryState } from '@dsh-novel/server/services/tts/planner/types.js'
import type { ShelfBook } from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { chapterPlan } from '../../../support/shelf-fixture.js'

function carryOf(chapter: number): ChapterCarryState {
  return { activeChapterIndex: chapter, inQuote: false, lastSpeakerId: null, pingPongPair: null }
}

async function make() {
  const root = await makeTempDir()
  const shelf = trackService(await Shelf.load(root))
  const graphStore = new BookGraphStore(root)
  const planStore = new PlanStore()
  const coordinator = trackService(new BookDerivedStateCoordinator({ shelf, planStore, graphStore }))
  const add = (bookKey: string, title = bookKey) => shelf.add({ bookKey, sourceId: '源', title, author: '林明川' })
  const remove = (...keys: string[]) => coordinator.onBooksRemoved(shelf.removeMany(keys), shelf.list())
  async function prepare(book: ShelfBook) {
    const identity = identityOf(book.title, book.author)
    const key = storageKeyOf(identity, book.bookKey)
    await graphStore.loadOrCreate(identity, book.bookKey)
    await graphStore.updateCastingPrefs(key, { preferredMode: 'single' })
    planStore.set(chapterPlan({ planKey: key, bookKey: book.bookKey, identityKey: identity.key, storageKey: key }))
    coordinator.setCarry(key, carryOf(2))
    return key
  }
  return { shelf, graphStore, planStore, coordinator, add, prepare, remove }
}

describe('书架变动与听书派生状态', () => {
  it('批量移除只清理已无架位引用的作品', async () => {
    const { add, prepare, remove, graphStore, planStore, coordinator } = await make()
    const gone = await prepare(add('独本'))
    const shared = await prepare(add('在架', '共享之书'))
    add('副本', '共享之书')
    await remove('独本', '副本')
    expect(coordinator.carryOf(gone)).toBeUndefined()
    expect(planStore.get(gone)).toBeNull()
    expect(await graphStore.peekRecord(gone)).toBeNull()
    expect(coordinator.carryOf(shared)).toEqual(carryOf(2))
    expect(planStore.get(shared)?.bookKey).toBe('在架')
    expect((await graphStore.peekRecord(shared))?.preferredMode).toBe('single')
  })

  it('批量移除后立即重加第二本，旧批次不清除新偏好与跨章状态', async () => {
    const { add, prepare, remove, coordinator, graphStore } = await make()
    add('前篇')
    const key = await prepare(add('续集'))
    const pending = remove('前篇', '续集')
    add('续集')
    coordinator.setCarry(key, carryOf(7))
    await graphStore.updateCastingPrefs(key, { preferredMode: 'multi' })
    await pending
    expect(coordinator.carryOf(key)).toEqual(carryOf(7))
    expect((await graphStore.peekRecord(key))?.preferredMode).toBe('multi')
  })

  it('图谱无法删除时仍清理计划和跨章状态，不阻断移除', async () => {
    const { add, prepare, remove, coordinator, graphStore, planStore } = await make()
    const key = await prepare(add('无法删除'))
    vi.spyOn(graphStore, 'deleteGraph').mockRejectedValueOnce(new Error('EACCES'))
    await expect(remove('无法删除')).resolves.toBeUndefined()
    expect(coordinator.carryOf(key)).toBeUndefined()
    expect(planStore.get(key)).toBeNull()
  })

  it('改名后沿用偏好与跨章状态，旧计划失效，无引用的旧图在落盘后移除', async () => {
    const { add, prepare, shelf, coordinator, graphStore, planStore } = await make()
    const book = add('架位', '原作')
    const identity = identityOf(book.title, book.author)
    const before = await prepare(book)
    shelf.update(book.bookKey, { title: '修订版' })
    const after = storageKeyOf(identityOf(book.title, book.author), book.bookKey)
    coordinator.migrateIdentity(identity, book)
    await coordinator.flush()
    expect(coordinator.carryOf(before)).toBeUndefined()
    expect(coordinator.carryOf(after)).toEqual(carryOf(2))
    expect(planStore.get(before)).toBeNull()
    expect(await graphStore.peekRecord(before)).toBeNull()
    expect((await graphStore.peekRecord(after))?.preferredMode).toBe('single')
  })
})
