import { promises as fs } from 'node:fs'
import path from 'node:path'
import { deferred, tick } from '../../../support/async.js'
import { describe, expect, it, vi } from 'vitest'
import { BookTtsState } from '@dsh-novel/server/services/tts/book-tts-state.js'
import { BookNotOnShelfError } from '@dsh-novel/server/services/http/errors.js'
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

async function make(onDisk = false) {
  const root = await makeTempDir()
  const shelf = trackService(await Shelf.load(root))
  const graphStore = new BookGraphStore(root)
  const planStore = new PlanStore(onDisk ? { dir: root } : {})
  const coordinator = trackService(new BookTtsState({ shelf, planStore, graphStore }))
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
  it('偏好写入期间原架位移除，拒绝旧回执并失效共享作品的旧计划', async () => {
    const { coordinator, add, prepare, remove, graphStore, planStore } = await make()
    const key = await prepare(add('原架位', '同一部书'))
    add('另一架位', '同一部书')
    const book = coordinator.bookOf('原架位')
    const writing = coordinator.commitCastWrite(book, () =>
      graphStore.updateCastingPrefs(key, { preferredMode: 'multi' }),
    )
    await remove('原架位')
    await expect(writing).rejects.toThrow(BookNotOnShelfError)
    expect((await graphStore.peekRecord(key))?.preferredMode).toBe('multi')
    expect(planStore.get(key)).toBeNull()
  })

  it('收尾等待图谱落盘后追加的计划目录清理，避免旧任务删掉新实例的计划', async () => {
    const { coordinator, add, prepare, planStore } = await make(true)
    await prepare(add('架位'))
    await coordinator.flush()
    const removing = deferred<undefined>()
    const release = deferred<undefined>()
    const rm = fs.rm
    const spy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (path.dirname(String(target)) === planStore.rootDir) {
        removing.resolve(undefined)
        await release.promise
      }
      await rm(target, options)
    })
    try {
      const writing = coordinator.saveCast(coordinator.bookOf('架位'), null, {
        bookKey: '架位',
        engine: 'http:test',
        mode: 'multi',
      })
      const flushing = coordinator.flush()
      await writing
      await removing.promise
      const early = await Promise.race([flushing.then(() => true), tick(50).then(() => false)])
      release.resolve(undefined)
      await flushing
      expect(early).toBe(false)
    } finally {
      release.resolve(undefined)
      spy.mockRestore()
      await coordinator.flush()
    }
  })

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
