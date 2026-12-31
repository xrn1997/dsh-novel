import { Readable } from 'node:stream'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AddBookInput } from '@dsh-novel/server/services/local/shelf.js'
import { LocalNotMountedError } from '@dsh-novel/server/services/http/errors.js'
import { LocalLifecycle } from '@dsh-novel/server/services/local/local-lifecycle.js'
import type { LocalLifecycleCopies, LocalLifecycleShelf } from '@dsh-novel/server/services/local/local-lifecycle.js'
import type { LocalImportResult, LocalResource } from '@dsh-novel/server/services/local/localbooks.js'
import { LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  LocalImportWarning,
  ShelfBook,
  ShelfMetaField,
  ShelfMetaPatch,
} from '@dsh-novel/shared/wire.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { must } from '../../../support/fixture.js'
import { deferred, tick } from '../../../support/async.js'

/**
 * 本地书生命周期的直测：**假 adapter** 驱动，失败注入就是让假副本库的 `remove` 拒绝。
 * 这里钉的是「副本 ⇄ 架位」的联合不变量，不是 `LocalBooks` / `Shelf` 各自的实现
 * （那两个的钉子住 `tests/services/local/localbooks.test.ts` 与 `tests/services/local/shelf.test.ts`）。
 */

/** 假架位：语义照 `Shelf` 的合同，但不落盘——本用例只看生命周期怎么调它。 */
class FakeShelf implements LocalLifecycleShelf {
  books: ShelfBook[] = []
  readonly added: AddBookInput[] = []
  /** 入架失败注入：导入用例要证「发布成功、入架失败 → 回收本次副本」 */
  failAdd = false

  add(input: AddBookInput): ShelfBook {
    this.added.push(input)
    if (this.failAdd) throw new Error('模拟入架失败')
    const existing = this.get(input.bookKey)
    if (existing !== undefined) {
      this.books = this.books.map((b) => (b.bookKey === input.bookKey ? mergeMeta(b, input) : b))
      return must(this.get(input.bookKey), '假架位里刚更新的条目')
    }
    const book: ShelfBook = {
      sourceId: input.sourceId,
      bookKey: input.bookKey,
      title: input.title,
      addedAt: 1,
      progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
    }
    this.books.push(mergeMeta(book, input))
    return must(this.get(input.bookKey), '假架位里刚插入的条目')
  }

  get(bookKey: string): ShelfBook | undefined {
    return this.books.find((b) => b.bookKey === bookKey)
  }

  list(): ShelfBook[] {
    return this.books
  }

  update(bookKey: string, patch: ShelfMetaPatch): ShelfBook | null {
    const book = this.get(bookKey)
    if (book === undefined) return null
    this.books = this.books.map((b) => (b.bookKey === bookKey ? mergeMeta(b, patch) : b))
    return must(this.get(bookKey), '假架位里刚打补丁的条目')
  }

  remove(bookKey: string): boolean {
    return this.removeMany([bookKey]).length === 1
  }

  removeMany(bookKeys: readonly string[]): ShelfBook[] {
    const want = new Set(bookKeys)
    const gone = this.books.filter((b) => want.has(b.bookKey))
    this.books = this.books.filter((b) => !want.has(b.bookKey))
    return gone
  }
}

/** 把一份元数据 patch 的**带值键**并进书架条目（缺席/null = 保值，与 Shelf 同一口径）。 */
function mergeMeta(book: ShelfBook, patch: ShelfMetaPatch): ShelfBook {
  const next: ShelfBook = { ...book }
  for (const key of Object.keys(patch) as ShelfMetaField[]) {
    const value = patch[key]
    if (value === null || value === undefined) continue
    Object.assign(next, { [key]: value })
  }
  return next
}

interface FakeCopiesOptions {
  /** 副本删失败注入：三个删入口都要证「失败即抛、架位保留」 */
  removeFails?: boolean
  /** 每本书的章数读面：给数字 = 读得到，给 Error = 读不到（补数跳过那条） */
  chapterCounts?: Record<string, number | Error>
  importResult?: Partial<LocalImportResult>
}

/** 假副本库：只实现生命周期用到的六个动词，调用面留痕供断言。 */
function makeCopies(opts: FakeCopiesOptions = {}): { copies: LocalLifecycleCopies; removed: string[] } {
  const removed: string[] = []
  const copies: LocalLifecycleCopies = {
    async import(): Promise<LocalImportResult> {
      return {
        bookKey: 'local:11111111-1111-4111-8111-111111111111',
        title: '导入书',
        chapterCount: 2,
        format: 'epub',
        encoding: null,
        warnings: [],
        book: { author: '作者', coverUrl: '/novel-api/local/resource?id=x&resourceId=r0' },
        ...opts.importResult,
      }
    },
    async remove(bookKey: string): Promise<boolean> {
      removed.push(bookKey)
      if (opts.removeFails === true) throw new Error('模拟副本删失败')
      return true
    },
    async chapterCount(bookKey: string): Promise<number> {
      const count = opts.chapterCounts?.[bookKey]
      if (count === undefined) throw new Error('本地 meta 读不到')
      if (count instanceof Error) throw count
      return count
    },
    async getSupplement(_bookKey: string, documentId: string): Promise<ChapterContent> {
      return { kind: 'text', text: `补充文档:${documentId}` }
    },
    async getResource(): Promise<LocalResource> {
      return { mediaType: 'image/png', bytes: 3, stream: Readable.from([Buffer.alloc(3)]) }
    },
    async getOriginal() {
      return {
        fileName: '书.txt',
        mediaType: 'application/octet-stream',
        bytes: 3,
        stream: Readable.from([Buffer.alloc(3)]),
      }
    },
    async getImportWarnings(): Promise<LocalImportWarning[]> {
      return [{ code: 'epub-degraded-anchor', resource: null, message: '导入说明' }]
    },
  }
  return { copies, removed }
}

/** 架位上的一条本地书（补数用例的起点）：故意可以缺 totalChapters，模拟旧版本落下的条目。 */
function localRow(bookKey: string, extra: Partial<ShelfBook> = {}): ShelfBook {
  return {
    sourceId: LOCAL_SOURCE_ID,
    bookKey,
    title: '本地书',
    addedAt: 1,
    progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
    ...extra,
  }
}

describe('LocalLifecycle · 导入即落架', () => {
  it.each(['import', 'single', 'batch', 'local'])('卸载等已受理的 %s 写完副本和架位，拒绝新写入', async (kind) => {
    const shelf = new FakeShelf()
    const { copies } = makeCopies()
    const receipt = await copies.import(Buffer.from('x'), '原件.epub')
    const key = receipt.bookKey
    const started = deferred<undefined>()
    const release = deferred<undefined>()
    const wait = async () => {
      started.resolve(undefined)
      await release.promise
    }
    const books = new LocalLifecycle({
      shelf,
      copies: {
        ...copies,
        async import() {
          await wait()
          return receipt
        },
        async remove() {
          await wait()
          return true
        },
      },
    })
    if (kind !== 'import') shelf.books.push(localRow(key))
    const pending =
      kind === 'import'
        ? books.importBook(Buffer.from('x'), '原件.epub')
        : kind === 'single'
          ? books.removeBook(key)
          : kind === 'batch'
            ? books.removeBooks([key])
            : books.removeLocalBook(key)
    await started.promise
    let closed = 0
    const closing = [books.dispose(), books.dispose()].map((task) => task.then(() => ++closed))
    await tick()
    const whileWriting = closed
    release.resolve(undefined)
    await Promise.all([pending, ...closing])
    expect(whileWriting).toBe(0)
    expect(closed).toBe(2)
    expect(shelf.get(key) !== undefined).toBe(kind === 'import')
    await expect(books.importBook(Buffer.from('x'), '迟到.epub')).rejects.toThrow(/卸载/)
    await expect(books.removeBooks([key])).rejects.toThrow(/卸载/)
    await expect(books.removeBook(key)).rejects.toThrow(/卸载/)
    await expect(books.removeLocalBook(key)).rejects.toThrow(/卸载/)
  })

  it('副本发布成功后入架：书目字段走既有 SHELF_META，章数由 chapterCount 投影；回执带格式/编码/告警', async () => {
    const shelf = new FakeShelf()
    const { copies } = makeCopies()
    const lifecycle = new LocalLifecycle({ copies, shelf })

    const receipt = await lifecycle.importBook(Buffer.from('x'), '样本.epub')

    expect(shelf.added).toEqual([
      {
        sourceId: LOCAL_SOURCE_ID,
        bookKey: 'local:11111111-1111-4111-8111-111111111111',
        title: '导入书',
        author: '作者',
        coverUrl: '/novel-api/local/resource?id=x&resourceId=r0',
        totalChapters: 2,
      },
    ])
    expect(receipt).toMatchObject({
      sourceId: LOCAL_SOURCE_ID,
      bookKey: 'local:11111111-1111-4111-8111-111111111111',
      title: '导入书',
      author: '作者',
      totalChapters: 2,
      chapterCount: 2,
      format: 'epub',
      encoding: null,
      warnings: [],
    })
  })

  it('副本发布失败：架位不动、不触发回收（发布失败的清理归副本库，本层没有副本可收）', async () => {
    const shelf = new FakeShelf()
    const fake = makeCopies()
    const failing: LocalLifecycleCopies = {
      ...fake.copies,
      async import(): Promise<LocalImportResult> {
        throw new Error('模拟发布失败')
      },
    }
    const lifecycle = new LocalLifecycle({ copies: failing, shelf })

    await expect(lifecycle.importBook(Buffer.from('x'), '样本.epub')).rejects.toThrow('模拟发布失败')
    expect(shelf.added).toEqual([])
    expect(shelf.list()).toEqual([])
    expect(fake.removed).toEqual([])
  })

  it('入架失败：回收本次副本后原样抛错（不留「长得像书但没人认识」的副本）', async () => {
    const shelf = new FakeShelf()
    shelf.failAdd = true
    const { copies, removed } = makeCopies()
    const lifecycle = new LocalLifecycle({ copies, shelf })

    await expect(lifecycle.importBook(Buffer.from('x'), '样本.epub')).rejects.toThrow('模拟入架失败')
    expect(removed).toEqual(['local:11111111-1111-4111-8111-111111111111'])
    expect(shelf.list()).toEqual([])
  })
})

describe('LocalLifecycle · 三个删入口共用「先副本、失败则架位保留」', () => {
  it('副本删失败：单删 / 批删 / 本地删三个入口各自抛出，架位都还在、可重试', async () => {
    const shelf = new FakeShelf()
    shelf.books = [
      localRow('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
      localRow('local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
    ]
    const { copies, removed } = makeCopies({ removeFails: true })
    const lifecycle = new LocalLifecycle({ copies, shelf })

    await expect(lifecycle.removeBook('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).rejects.toThrow('模拟副本删失败')
    await expect(lifecycle.removeBooks(['local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])).rejects.toThrow(
      '模拟副本删失败',
    )
    await expect(lifecycle.removeLocalBook('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).rejects.toThrow(
      '模拟副本删失败',
    )
    // 三条入口各试过一次；反过来（先移架位再删副本）会留下任何入口都找不到的磁盘孤儿
    expect(removed).toEqual([
      'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ])
    expect(shelf.list().map((b) => b.bookKey)).toEqual([
      'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    ])
  })

  it('副本删成功后移架位；重试一次即删干净（架位与副本同一份判断，不靠第二次猜）', async () => {
    const shelf = new FakeShelf()
    shelf.books = [localRow('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')]
    const { copies } = makeCopies({ removeFails: true })
    const lifecycle = new LocalLifecycle({ copies, shelf })
    await expect(lifecycle.removeBook('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).rejects.toThrow()

    const retry = makeCopies()
    const retrying = new LocalLifecycle({ copies: retry.copies, shelf })
    expect(await retrying.removeBook('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toEqual({ removed: true })
    expect(retry.removed).toEqual(['local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
    expect(shelf.list()).toEqual([])
  })

  it('只对本地键与真在架的键动磁盘：幽灵本地键、在线键都跳过；本地删点名磁盘，不在架也清副本', async () => {
    const shelf = new FakeShelf()
    shelf.books = [
      localRow('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
      {
        sourceId: 's1',
        bookKey: 'https://s.com/book/1',
        title: '在线书',
        addedAt: 1,
        progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
      },
    ]
    const { copies, removed } = makeCopies()
    const lifecycle = new LocalLifecycle({ copies, shelf })

    // 幽灵本地键（不在架）不该去动磁盘；在线键不是本地书
    expect(await lifecycle.removeBook('local:cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toEqual({ removed: false })
    expect(await lifecycle.removeBook('https://s.com/book/1')).toEqual({ removed: true })
    expect(removed).toEqual([])
    expect(shelf.list().map((b) => b.bookKey)).toEqual(['local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])

    // 本地删：即使不在架也清副本（它点名的是磁盘上的书），架位有就一起移走
    const offShelf = 'local:dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    expect(await lifecycle.removeLocalBook(offShelf)).toEqual({ removed: true })
    expect(removed).toEqual([offShelf])
  })
})

describe('LocalLifecycle · 删书后的连带清理钩子', () => {
  it('三个删入口都把「被删条目 + 剩余书架」交给 onBooksRemoved', async () => {
    const shelf = new FakeShelf()
    const localA = localRow('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const onlineB: ShelfBook = {
      sourceId: 's1',
      bookKey: 'https://s.com/book/1',
      title: '在线书',
      addedAt: 1,
      progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
    }
    shelf.books = [localA, onlineB]
    const calls: Array<{ removed: readonly ShelfBook[]; remaining: readonly ShelfBook[] }> = []
    const lifecycle = new LocalLifecycle({
      copies: makeCopies().copies,
      shelf,
      onBooksRemoved: async (removed, remaining) => {
        calls.push({ removed, remaining })
      },
    })

    expect(await lifecycle.removeBook(localA.bookKey)).toEqual({ removed: true })
    expect(calls[0]?.removed.map((b) => b.bookKey)).toEqual([localA.bookKey])
    expect(calls[0]?.remaining.map((b) => b.bookKey)).toEqual([onlineB.bookKey])

    expect(await lifecycle.removeBooks([onlineB.bookKey])).toEqual({ removed: 1 })
    expect(calls[1]?.removed.map((b) => b.bookKey)).toEqual([onlineB.bookKey])
    expect(calls[1]?.remaining).toEqual([])

    // 本地删：点名磁盘上的书，架位在就一并移走并通知
    const localC = localRow('local:cccccccc-cccc-4ccc-8ccc-cccccccccccc')
    shelf.books = [localC]
    expect(await lifecycle.removeLocalBook(localC.bookKey)).toEqual({ removed: true })
    expect(calls[2]?.removed.map((b) => b.bookKey)).toEqual([localC.bookKey])
    expect(calls[2]?.remaining).toEqual([])
  })

  it('钩子失败只留痕：删书本身照常完成（磁盘清理不该把书架回滚）', async () => {
    const shelf = new FakeShelf()
    const row = localRow('local:dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    shelf.books = [row]
    const lifecycle = new LocalLifecycle({
      copies: makeCopies().copies,
      shelf,
      onBooksRemoved: async () => {
        throw new Error('模拟清理失败')
      },
    })
    expect(await lifecycle.removeBook(row.bookKey)).toEqual({ removed: true })
    expect(shelf.list()).toEqual([])
  })
})

/** 在数据根写一张图谱 + 一份章计划文件：删书钩子的「连带删」以这两个路径为证据。 */
async function seedTtsStorage(
  dir: string,
  identity: ReturnType<typeof identityOf>,
  bookKey: string,
): Promise<{ storageKey: string; graphFile: string; planDir: string; planFile: string }> {
  const storageKey = storageKeyOf(identity, bookKey)
  const store = new BookGraphStore(dir)
  await store.loadOrCreate(identity, bookKey)
  await store.recordChapterEntities(storageKey, [
    {
      entityId: 'global:苏晴',
      displayName: '苏晴',
      aliases: ['苏晴'],
      namespace: 'global',
      mentionCount: 3,
      dialogueCount: 2,
      genderScore: 1,
      ageHint: 'adult',
    },
  ])
  const graphFile = path.join(dir, 'tts-graph', `${storageKey}.json`)
  const planDir = path.join(dir, 'tts-plans', storageKey)
  const planFile = path.join(planDir, 'plan-1.json')
  await fs.mkdir(planDir, { recursive: true })
  await fs.writeFile(planFile, '{}', 'utf8')
  return { storageKey, graphFile, planDir, planFile }
}

const exists = async (file: string): Promise<boolean> =>
  fs.access(file).then(
    () => true,
    () => false,
  )

describe('删书最后引用：多源同书删 1 条留共享图谱，删最后 1 条连带清 tts-graph 与 tts-plans', () => {
  /** 两个来源的同名同作者书：identityKey 相同、bookKey 不同。 */
  async function shelfWithTwoSources(svc: ReadingService): Promise<{ first: string; second: string }> {
    const first = 'https://a.example/book/1'
    const second = 'https://b.example/book/1'
    svc.shelf.add(first, { sourceId: 'source-a', title: '共享之书', author: '某作者' })
    svc.shelf.add(second, { sourceId: 'source-b', title: '共享之书', author: '某作者' })
    return { first, second }
  }

  it('单删第一条：图谱与计划原地保留；单删最后一条：两棵目录一并清掉', async () => {
    const dir = await makeTempDir('novel-last-ref-')
    const svc = trackService(await ReadingService.create({ dir }))
    const { first, second } = await shelfWithTwoSources(svc)
    const seeded = await seedTtsStorage(dir, identityOf('共享之书', '某作者'), first)

    expect(await svc.shelf.removeBook(first)).toEqual({ removed: true })
    expect(await exists(seeded.graphFile), '另一来源还在架：共享图谱必须保留').toBe(true)
    expect(await exists(seeded.planFile), '计划缓存同根：也必须保留').toBe(true)

    expect(await svc.shelf.removeBook(second)).toEqual({ removed: true })
    expect(await exists(seeded.graphFile), '书架已无引用：图谱连删').toBe(false)
    expect(await exists(seeded.planDir), '书架已无引用：计划目录连删').toBe(false)
    await svc.flush()
  })

  it('批量删同样按「删完之后的剩余书架」判：还剩一条就留，删到最后才清', async () => {
    const dir = await makeTempDir('novel-last-ref-')
    const svc = trackService(await ReadingService.create({ dir }))
    const { first, second } = await shelfWithTwoSources(svc)
    const seeded = await seedTtsStorage(dir, identityOf('共享之书', '某作者'), first)

    expect(await svc.shelf.removeBooks([first])).toEqual({ removed: 1 })
    expect(await exists(seeded.graphFile)).toBe(true)
    expect(await svc.shelf.removeBooks([second])).toEqual({ removed: 1 })
    expect(await exists(seeded.graphFile)).toBe(false)
    expect(await exists(seeded.planDir)).toBe(false)
    await svc.flush()
  })

  it('本地删 bookKey 也走同一判据：引用清零才清图谱', async () => {
    const dir = await makeTempDir('novel-last-ref-')
    const svc = trackService(await ReadingService.create({ dir }))
    const localKey = 'local:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    svc.shelf.add(localKey, { sourceId: LOCAL_SOURCE_ID, title: '共享之书', author: '某作者' })
    const seeded = await seedTtsStorage(dir, identityOf('共享之书', '某作者'), localKey)

    expect(await svc.local.removeLocalBook(localKey)).toEqual({ removed: true })
    expect(await exists(seeded.graphFile)).toBe(false)
    await svc.flush()
  })

  it('弱身份同书不同源：各自 book-<hash> 建账，删一本不碰另一本的图', async () => {
    const dir = await makeTempDir('novel-last-ref-')
    const svc = trackService(await ReadingService.create({ dir }))
    const first = 'https://a.example/book/weak'
    const second = 'https://b.example/book/weak'
    svc.shelf.add(first, { sourceId: 'source-a', title: '无主之书', author: '佚名' })
    svc.shelf.add(second, { sourceId: 'source-b', title: '无主之书', author: '佚名' })
    const weak = identityOf('无主之书', '佚名')
    const firstKey = storageKeyOf(weak, first)
    const secondKey = storageKeyOf(weak, second)
    expect(firstKey).not.toBe(secondKey)
    const seeded = await seedTtsStorage(dir, weak, first)
    const other = await seedTtsStorage(dir, weak, second)
    const secondFile = other.graphFile

    expect(await svc.shelf.removeBook(first)).toEqual({ removed: true })
    expect(await exists(seeded.graphFile)).toBe(false)
    expect(await exists(secondFile), '弱身份按 bookKey 建账：另一源的图不在半径里').toBe(true)
    await svc.flush()
  })
})

describe('LocalLifecycle · 启动补章数', () => {
  it('只补缺 totalChapters 的本地条目：已有值不覆盖，副本读不到跳过，非本地条目不动', async () => {
    const shelf = new FakeShelf()
    shelf.books = [
      localRow('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
      localRow('local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { totalChapters: 99 }),
      localRow('local:cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
      {
        sourceId: 's1',
        bookKey: 'https://s.com/book/1',
        title: '在线书',
        addedAt: 1,
        progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
      },
    ]
    const { copies } = makeCopies({
      chapterCounts: {
        'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': 7,
        'local:cccccccc-cccc-4ccc-8ccc-cccccccccccc': new Error('元数据损坏'),
      },
    })
    const lifecycle = new LocalLifecycle({ copies, shelf })

    await lifecycle.backfillChapterCounts()

    const totalOf = (key: string): number | undefined => shelf.get(key)?.totalChapters
    expect(totalOf('local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).toBe(7)
    expect(totalOf('local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')).toBe(99)
    // 补数不是校验：读不到副本就跳过，不替书架判那份副本还在不在
    expect(totalOf('local:cccccccc-cccc-4ccc-8ccc-cccccccccccc')).toBeUndefined()
    expect(totalOf('https://s.com/book/1')).toBeUndefined()
  })
})

describe('LocalLifecycle · 三个本地读口与缺席语义', () => {
  it('补充文档 / 资源 / 导入告警只委托副本适配器', async () => {
    const lifecycle = new LocalLifecycle({ copies: makeCopies().copies, shelf: new FakeShelf() })
    expect(await lifecycle.getSupplement('local:x', 'd2')).toEqual({ kind: 'text', text: '补充文档:d2' })
    const resource = await lifecycle.getResource('local:x', 'r0')
    expect(resource.mediaType).toBe('image/png')
    expect(resource.bytes).toBe(3)
    expect((await lifecycle.getImportWarnings('local:x')).map((w) => w.code)).toEqual(['epub-degraded-anchor'])
  })

  it('副本库缺席：本地书动词按既有错误语义落 LocalNotMountedError；删在线书照旧', async () => {
    const shelf = new FakeShelf()
    shelf.books = [
      {
        sourceId: 's1',
        bookKey: 'https://s.com/book/1',
        title: '在线书',
        addedAt: 1,
        progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
      },
    ]
    const lifecycle = new LocalLifecycle({ copies: null, shelf })

    await expect(lifecycle.importBook(Buffer.from('x'), 'x.txt')).rejects.toBeInstanceOf(LocalNotMountedError)
    // 三个读口是同步委托（与既有门面签名一致）：缺席在调用点同步抛出，路由层仍按 async 臂兜住
    expect(() => lifecycle.getSupplement('local:x', 'd0')).toThrow(LocalNotMountedError)
    expect(() => lifecycle.getResource('local:x', 'r0')).toThrow(LocalNotMountedError)
    expect(() => lifecycle.getImportWarnings('local:x')).toThrow(LocalNotMountedError)
    await expect(lifecycle.removeLocalBook('local:x')).rejects.toBeInstanceOf(LocalNotMountedError)
    // 没有副本库不影响删在线书（副本连删只是本地键那一段）
    expect(await lifecycle.removeBook('https://s.com/book/1')).toEqual({ removed: true })
  })
})
