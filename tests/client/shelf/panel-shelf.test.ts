import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ensurePanelShelf,
  loadPanelShelf,
  markPanelShelfLanded,
  panelShelf,
  shelfWrites,
  readPanelShelf,
  resetPanelShelf,
  setPanelShelfFilter,
  setPanelShelfKeyword,
} from '../../../packages/client/src/shelf/panel-shelf.js'
import type { ShelfEntry } from '@dsh-novel/shared/wire.js'
import { pick } from '../../support/fixture.js'
import { deferred } from '../../support/async.js'
import { addShelfSeat } from '../../../packages/client/src/shelf/shelf-model.js'

const entry = (bookKey: string, title = bookKey): ShelfEntry => ({
  bookKey,
  sourceId: 's1',
  sourceName: null,
  title,
  addedAt: 1,
  progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
})

const deps = (apiGet: (path: string) => Promise<ShelfEntry[]>) => ({ apiGet, describeError: String })

beforeEach(resetPanelShelf)

describe('panelShelf（面板期书架投影）', () => {
  it('load：成功覆写书架读取面，并把在架书 seeded 进落架账', async () => {
    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    expect(panelShelf.get().books).toEqual([entry('k1'), entry('k2')])
    expect([...panelShelf.get().landed]).toEqual(['k1', 'k2'])
    expect(panelShelf.get().error).toBeNull()
  })

  it('load 失败：books=[] + error，不伪装成空架；落架账保留', async () => {
    markPanelShelfLanded(['u1'])
    await loadPanelShelf(
      deps(async () => {
        throw new Error('x')
      }),
    )
    expect(panelShelf.get().books).toEqual([])
    expect(panelShelf.get().error).toBe('Error: x')
    expect(panelShelf.get().landed.has('u1')).toBe(true)
  })

  it('权威快照移除外部已删除的架位，只保留本次刷新期间重新确认的入架', async () => {
    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    const old = deferred<ShelfEntry[]>()
    const pending = loadPanelShelf(deps(() => old.promise))
    await addShelfSeat({ sourceId: 's1', title: '二', url: 'k2' }, { apiSend: vi.fn().mockResolvedValue(entry('k2')) })
    old.resolve([])
    await pending
    expect([...panelShelf.get().landed]).toEqual(['k2'])
    await loadPanelShelf(deps(async () => []))
    expect(panelShelf.get().landed.size).toBe(0)
  })

  it('进度只采纳服务端回执，不在列表里或还没取过书架就不补造', async () => {
    const progress = { chapterIndex: 2, offsetRatio: 0.5, updatedAt: 123 }
    const send = vi.fn().mockResolvedValue({ ...entry('k1'), progress })
    await shelfWrites.progress(send, 'k1', 2, 0.5)
    expect(panelShelf.get().books).toBeNull()

    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    await shelfWrites.progress(send, 'k1', 2, 0.5)
    const patched = panelShelf.get().books?.find((b) => b.bookKey === 'k1')
    expect(patched?.progress).toEqual(progress)
    expect(panelShelf.get().books?.find((b) => b.bookKey === 'k2')?.progress.chapterIndex).toBe(0)
    expect([...panelShelf.get().landed]).toEqual(['k1', 'k2'])

    await shelfWrites.progress(vi.fn().mockResolvedValue(entry('missing')), 'missing', 0, 0)
    expect(panelShelf.get().books?.map((b) => b.bookKey)).toEqual(['k1', 'k2'])
  })

  it('听书细节落盘后同一份投影跟着走（待机卡初值读它）；不在列表里或还没取过书架就不动', async () => {
    const listen = {
      chapterIndex: 4,
      paragraphIndex: 2,
      engineId: 'builtin:baidu',
      voice: null,
      rate: 1.5,
      volume: 0.7,
    }
    const send = vi.fn().mockResolvedValue({ ...entry('k1'), listen })
    await shelfWrites.listen(send, 'k1', listen)
    expect(panelShelf.get().books).toBeNull()

    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    await shelfWrites.listen(send, 'k1', listen)
    expect(panelShelf.get().books?.find((b) => b.bookKey === 'k1')?.listen).toEqual(listen)
    // 只改这一本：别的书的听书存档一格不动
    expect(panelShelf.get().books?.find((b) => b.bookKey === 'k2')?.listen).toBeUndefined()

    await shelfWrites.listen(vi.fn().mockResolvedValue({ ...entry('missing'), listen }), 'missing', listen)
    expect(panelShelf.get().books?.map((b) => b.bookKey)).toEqual(['k1', 'k2'])
  })

  it('筛选与关键字跨挂载保留', () => {
    setPanelShelfFilter('local')
    setPanelShelfKeyword('斗罗')
    expect(panelShelf.get().filter).toBe('local')
    expect(panelShelf.get().keyword).toBe('斗罗')
  })

  it('阅读恢复和听书待机卡保留刷新期间写成的字段，来源名和其他架位仍取列表', async () => {
    await loadPanelShelf(deps(async () => [entry('k1')]))
    const { promise, resolve } = deferred<ShelfEntry[]>()
    const api = deps(() => promise)
    const pending = loadPanelShelf(api)
    const restore = readPanelShelf(api, 'k1')
    const listen = { chapterIndex: 5, paragraphIndex: 2, engineId: null, voice: null, rate: 1.5, volume: 0.7 }
    const progress = { chapterIndex: 5, offsetRatio: 0.5, updatedAt: 12 }
    const send = vi
      .fn()
      .mockResolvedValueOnce({ ...entry('k1'), progress })
      .mockResolvedValueOnce({ ...entry('k1'), listen })
    await shelfWrites.progress(send, 'k1', 5, 0.5)
    await shelfWrites.listen(send, 'k1', listen)
    resolve([{ ...entry('k1'), sourceName: '新源名', listen: { ...listen, rate: 1 } }, entry('k2')])
    expect(await pending).toBe('ok')
    expect(await restore).toMatchObject([{ sourceName: '新源名', progress, listen }, entry('k2')])
    expect(panelShelf.get().books?.[0]?.listen?.rate).toBe(1.5)
    await loadPanelShelf(deps(async () => [entry('k1')]))
    expect(panelShelf.get().books).toEqual([entry('k1')])
  })

  it('入架入口统一记账，卸载前发出的迟到写入不污染新面板', async () => {
    const input = { sourceId: 's1', title: '一', url: 'k1' }
    const late = deferred<ShelfEntry>()
    const pending = addShelfSeat(input, { apiSend: vi.fn().mockReturnValue(late.promise) })
    resetPanelShelf()
    late.resolve(entry('k1'))
    expect(await pending).toEqual({ ok: true, bookKey: 'k1' })
    expect(panelShelf.get().landed.size).toBe(0)
    await addShelfSeat(input, { apiSend: vi.fn().mockResolvedValue(entry('k1')) })
    expect(panelShelf.get().landed.has('k1')).toBe(true)
  })

  it('首次加载期间只合并已成功的写入，失败和更早的迟到写入不覆盖它', async () => {
    const list = deferred<ShelfEntry[]>()
    const pending = loadPanelShelf(deps(() => list.promise))
    const late = deferred<ShelfEntry>()
    const progress = { chapterIndex: 4, offsetRatio: 0.125, updatedAt: 321 }
    const send = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ ...entry('k1'), progress })
      .mockRejectedValueOnce(new Error('未保存'))
    const first = shelfWrites.progress(send, 'k1', 0, 0)
    await shelfWrites.progress(send, 'k1', 4, 0.125)
    await expect(shelfWrites.progress(send, 'k1', 9, 0)).rejects.toThrow('未保存')
    late.resolve(entry('k1'))
    await first
    expect(panelShelf.get().books).toBeNull()
    list.resolve([entry('k1')])
    await pending
    expect(panelShelf.get().books).toEqual([{ ...entry('k1'), progress }])
  })

  it('markPanelShelfLanded 按地址去重', () => {
    markPanelShelfLanded(['u1', 'u1'])
    markPanelShelfLanded(['u1', 'u2'])
    expect([...panelShelf.get().landed]).toEqual(['u1', 'u2'])
  })

  it('删除成功同时清书架与落架账（删掉再加不会被旧账误标）', async () => {
    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    await shelfWrites.remove(vi.fn().mockResolvedValue({ removed: 1 }), 'k1')
    expect(panelShelf.get().books).toEqual([entry('k2')])
    expect([...panelShelf.get().landed]).toEqual(['k2'])
  })

  it.each(['先删回包', '先加回包'])('批量删除后立即重加其中一本，%s也保留新架位', async (order) => {
    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    const old = deferred<ShelfEntry>()
    const saving = shelfWrites.progress(vi.fn().mockReturnValue(old.promise), 'k1', 7, 0.5)
    const fresh = { ...entry('k1', '新书'), addedAt: 2 }
    const del = deferred<{ removed: number }>()
    const add = deferred<ShelfEntry>()
    const deleting = shelfWrites.remove(vi.fn().mockReturnValue(del.promise), new Set(['k1', 'k2']))
    const adding = addShelfSeat(
      { sourceId: 's1', title: '新书', url: 'k1' },
      { apiSend: vi.fn().mockReturnValue(add.promise) },
    )
    if (order === '先删回包') {
      del.resolve({ removed: 2 })
      await deleting
    }
    add.resolve(fresh)
    expect((await adding).ok).toBe(true)
    if (order === '先加回包') {
      del.resolve({ removed: 2 })
      await deleting
    }
    old.resolve({ ...entry('k1'), progress: { chapterIndex: 7, offsetRatio: 0.5, updatedAt: 1 } })
    await saving
    expect([...panelShelf.get().landed]).toEqual(['k1'])
    expect(
      await readPanelShelf(
        deps(async () => [fresh]),
        'k1',
      ),
    ).toEqual([fresh])
  })

  it('阅读器首次取书架期间加架，读取作废后要等新列表再判在架', async () => {
    const old = deferred<ShelfEntry[]>()
    const apiGet = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue([entry('k1')])
    const reading = readPanelShelf(deps(apiGet), 'k1')
    markPanelShelfLanded(['k1'])
    old.resolve([])
    expect(await reading).toEqual([entry('k1')])
  })

  it('删除作废在途读面：慢 GET 的删前快照不许把书带回来', async () => {
    await loadPanelShelf(deps(async () => [entry('k1'), entry('k2')]))
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          release = resolve
        }),
    )
    const pending = loadPanelShelf(deps(apiGet))
    await shelfWrites.remove(vi.fn().mockResolvedValue({ removed: 1 }), new Set(['k1']))
    release([entry('k1'), entry('k2')])
    await pending
    expect(panelShelf.get().books).toEqual([entry('k2')])
    expect([...panelShelf.get().landed]).toEqual(['k2'])
  })

  it('加架成功作废在途读面：加架前的快照不许落地', async () => {
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          release = resolve
        }),
    )
    const pending = loadPanelShelf(deps(apiGet))
    markPanelShelfLanded(['u1'])
    release([entry('k1')])
    await pending
    expect(panelShelf.get().books).toBeNull()
    expect([...panelShelf.get().landed]).toEqual(['u1'])
  })

  it('加架后的 ensure 重取：不拿加架前的在途快照答「不在架」', async () => {
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ShelfEntry[]>((resolve) => {
            release = resolve
          }),
      )
      .mockResolvedValueOnce([entry('k2')])
    const stale = loadPanelShelf(deps(apiGet))
    markPanelShelfLanded(['k2'])
    release([])
    await stale
    await ensurePanelShelf(deps(apiGet), 'k2')
    expect(panelShelf.get().books).toEqual([entry('k2')])
    expect(panelShelf.get().landed.has('k2')).toBe(true)
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('readPanelShelf：成功给当前列表，读面失败照实 reject（问不到 ≠ 不在架）', async () => {
    await loadPanelShelf(deps(async () => [entry('k1')]))
    expect(
      await readPanelShelf(
        deps(async () => [entry('k1')]),
        'k1',
      ),
    ).toEqual([entry('k1')])
    await expect(
      readPanelShelf(
        deps(async () => {
          throw new Error('x')
        }),
        'k2',
      ),
    ).rejects.toThrow('Error: x')
  })

  it('ensure：已有投影且覆盖当前书时不再发请求；缺这本书则重取', async () => {
    const apiGet = vi.fn(async () => [entry('k1')])
    await ensurePanelShelf(deps(apiGet), 'k1')
    await ensurePanelShelf(deps(apiGet), 'k1')
    expect(apiGet).toHaveBeenCalledTimes(1)
    await ensurePanelShelf(deps(apiGet), 'k2')
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('ensure：上次读面失败时重取，不把失败当成最终答案', async () => {
    let fail = true
    const apiGet = vi.fn(async () => {
      if (fail) throw new Error('x')
      return [entry('k1')]
    })
    await ensurePanelShelf(deps(apiGet), 'k1')
    expect(panelShelf.get().error).toBe('Error: x')
    fail = false
    await ensurePanelShelf(deps(apiGet), 'k1')
    expect(panelShelf.get().error).toBeNull()
    expect(panelShelf.get().books).toEqual([entry('k1')])
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('ensure：有在途刷新时等它落地，不拿旧投影答复（阅读器恢复进度要读新列表）', async () => {
    await loadPanelShelf(deps(async () => [entry('k1')]))
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          release = resolve
        }),
    )
    const pending = loadPanelShelf(deps(apiGet))
    let answeredWith: ShelfEntry[] | null | undefined
    const ensured = ensurePanelShelf(deps(apiGet), 'k1').then(() => {
      answeredWith = panelShelf.get().books
    })
    release([entry('k1'), entry('k2')])
    await Promise.all([pending, ensured])
    expect(answeredWith).toEqual([entry('k1'), entry('k2')])
    expect(apiGet).toHaveBeenCalledTimes(1)
  })

  it('ensure：在途刷新落地后仍缺当前书，重取一次再判', async () => {
    await loadPanelShelf(deps(async () => [entry('k1')]))
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ShelfEntry[]>((resolve) => {
            release = resolve
          }),
      )
      .mockResolvedValueOnce([entry('k2')])
    const pending = loadPanelShelf(deps(apiGet))
    const ensured = ensurePanelShelf(deps(apiGet), 'k2')
    release([entry('k1')])
    await Promise.all([pending, ensured])
    expect(panelShelf.get().books).toEqual([entry('k2')])
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('ensure 不带 bookKey：只问「这一面板读过书架吗」，读过就不付第二发（搜索页的落架基线）', async () => {
    const apiGet = vi.fn(async () => [entry('k1')])
    await ensurePanelShelf(deps(apiGet))
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect([...panelShelf.get().landed]).toEqual(['k1'])
    await ensurePanelShelf(deps(apiGet))
    expect(apiGet).toHaveBeenCalledTimes(1)
  })

  it('ensure 不带 bookKey：上一次读面失败要重取（「没问到」不是基线）', async () => {
    let fail = true
    const apiGet = vi.fn(async () => {
      if (fail) throw new Error('x')
      return [entry('k1')]
    })
    await ensurePanelShelf(deps(apiGet))
    expect(panelShelf.get().error).toBe('Error: x')
    fail = false
    await ensurePanelShelf(deps(apiGet))
    expect(panelShelf.get().books).toEqual([entry('k1')])
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('readPanelShelf：读面在途时面板被卸载，reject 而不是拿空架答「不在架」', async () => {
    const releases: Array<(list: ShelfEntry[]) => void> = []
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          releases.push(resolve)
        }),
    )
    const read = readPanelShelf(deps(apiGet), 'k1')
    resetPanelShelf()
    pick(releases, 0)([entry('k1')])
    await expect(read).rejects.toThrow('panel shelf projection unavailable')
  })

  it('阅读器并入刷新后卸载，旧读者不重发 GET 也不能借用新面板结果', async () => {
    const old = deferred<ShelfEntry[]>()
    const api = deps(() => old.promise)
    const pending = loadPanelShelf(api)
    const read = readPanelShelf(api, 'k1')
    resetPanelShelf()
    await loadPanelShelf(deps(async () => [entry('k2')]))
    old.resolve([entry('k1')])
    expect(await pending).toBe('stale')
    await expect(read).rejects.toThrow('panel shelf projection unavailable')
    expect(panelShelf.get().books).toEqual([entry('k2')])
  })

  it('并发 load：同一发在途，只发一次 GET', async () => {
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          release = resolve
        }),
    )
    const p1 = loadPanelShelf(deps(apiGet))
    const p2 = loadPanelShelf(deps(apiGet))
    expect(apiGet).toHaveBeenCalledTimes(1)
    release([entry('k1')])
    await Promise.all([p1, p2])
    expect(panelShelf.get().books).toEqual([entry('k1')])
  })

  it('reset 丢弃在途响应：面板卸载后旧请求不许回写', async () => {
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((resolve) => {
          release = resolve
        }),
    )
    const pending = loadPanelShelf(deps(apiGet))
    resetPanelShelf()
    release([entry('k1')])
    await pending
    expect(panelShelf.get().books).toBeNull()
    expect(panelShelf.get().landed.size).toBe(0)
  })
})

/**
 * 落点（`PanelShelfRead`）住在 `panel-shelf.ts`，视图不拿投影读数自己猜「这一发成没成」：
 * 被代际作废的那发提前 resolve 时，`panelShelf.get()` 里躺着的是**上一发**的读数——
 * 拿它当本轮成功，书架视图就会在错误的时机清掉封面失败表。
 */
describe('loadPanelShelf 的落点', () => {
  it('成功 = ok，读面失败 = failed，被作废 = stale', async () => {
    expect(await loadPanelShelf(deps(async () => [entry('k1')]))).toBe('ok')
    expect(
      await loadPanelShelf(
        deps(async () => {
          throw new Error('x')
        }),
      ),
    ).toBe('failed')
    let release!: (list: ShelfEntry[]) => void
    const pending = loadPanelShelf(
      deps(
        () =>
          new Promise<ShelfEntry[]>((r) => {
            release = r
          }),
      ),
    )
    resetPanelShelf()
    release([entry('k1')])
    expect(await pending).toBe('stale')
  })

  it('作废那发的 resolve 时刻，投影里的 error 仍是上一发留下的 null——所以判据不能取 store', async () => {
    await loadPanelShelf(deps(async () => [entry('k1')])) // 上一发成功：error === null
    let release!: (list: ShelfEntry[]) => void
    const pending = loadPanelShelf(
      deps(
        () =>
          new Promise<ShelfEntry[]>((r) => {
            release = r
          }),
      ),
    )
    markPanelShelfLanded(['u1']) // 加架作废这一发
    release([entry('k1')])
    expect(await pending).toBe('stale')
    expect(panelShelf.get().error, 'store 读数是别人的成功，不是这一发的落点').toBeNull()
  })

  it('并到同一发的调用方拿到同一个落点', async () => {
    let release!: (list: ShelfEntry[]) => void
    const apiGet = vi.fn(
      () =>
        new Promise<ShelfEntry[]>((r) => {
          release = r
        }),
    )
    const p1 = loadPanelShelf(deps(apiGet))
    const p2 = loadPanelShelf(deps(apiGet))
    release([entry('k1')])
    expect(await Promise.all([p1, p2])).toEqual(['ok', 'ok'])
  })
})
