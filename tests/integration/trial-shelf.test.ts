import { describe, it, expect, vi } from 'vitest'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { ReaderSession } from '../../packages/client/src/reader/reader-session.js'
import { ReaderScene } from '../../packages/client/src/reader/reader-scene.js'
import { zhTranslate } from '../../packages/client/src/copy/index.js'
import { makeTempDir } from '../temp-dir.js'
import { fakePort } from '../client/reader/reader-fakes.js'
import { deferred } from '../support/async.js'

const bookKey = 'https://reader.invalid/book/1'
const chapters = [0, 1, 2].map((i) => ({ name: String(i), url: `${bookKey}/chapter/${i}` }))

describe('试读后入架', () => {
  it.each(['入架', '补写进度', '继续翻页'])('%s 期间试读位置变化，只处理同一次打开的最新位置', async (stage) => {
    const entered = deferred<undefined>()
    const pause = deferred<undefined>()
    const wait = async () => {
      entered.resolve(undefined)
      await pause.promise
    }
    const saves: Array<[number, number]> = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters, items: [] }),
        fetchChapter: async () => ({ kind: 'text', text: '正文' }),
        fetchShelf: async () => [],
        saveProgress: async (i, ratio) => {
          saves.push([i, ratio])
          if (stage !== '入架' && saves.length === 1) await wait()
        },
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      fakePort(),
    )
    const navigate = vi.fn()
    const scene = new ReaderScene({
      session,
      bookKey,
      sourceId: 'src',
      title: '试读',
      tocLength: () => chapters.length,
      navigate,
      pushOk: vi.fn(),
      t: zhTranslate,
      addSeat: async () => {
        if (stage === '入架') await wait()
        return { ok: true, bookKey }
      },
    })
    session.setPaged(true)
    await session.open('src', bookKey)
    session.reportPosition(1, 0.25)
    scene.exitToShelf()
    const joining = scene.joinAndBack()
    await entered.promise
    if (stage !== '继续翻页') await session.open('src', bookKey + '/other')
    session.reportPosition(2, 0.5)
    pause.resolve(undefined)
    await joining
    try {
      if (stage === '继续翻页') {
        expect(saves).toEqual([
          [1, 0.25],
          [2, 0.5],
        ])
        expect(session.onShelf).toBe('on')
        expect(navigate).toHaveBeenCalledTimes(1)
      } else {
        expect(saves).toEqual(stage === '入架' ? [] : [[1, 0.25]])
        expect(session.onShelf).toBe('off')
        expect(navigate).not.toHaveBeenCalled()
      }
    } finally {
      session.dispose()
    }
  })

  it('防抖窗口过去后入架，磁盘重开恢复到试读章和章内比例，普通重复加架不抹进度', async () => {
    const dir = await makeTempDir()
    let shelf = await Shelf.load(dir)
    const saves = vi.fn(async (index: number, ratio: number) => {
      if (!shelf.updateProgress(bookKey, index, ratio)) throw new Error('NOT_ON_SHELF')
    })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters, items: [] }),
        fetchChapter: async () => ({ kind: 'text', text: '正文' }),
        fetchShelf: async () => shelf.list(),
        saveProgress: saves,
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      fakePort(),
      10,
    )
    const navigate = vi.fn()
    const scene = new ReaderScene({
      session,
      bookKey,
      sourceId: 'src',
      title: '试读',
      tocLength: () => chapters.length,
      navigate,
      addSeat: async ({ url, sourceId, title }) => {
        shelf.add({ bookKey: url, sourceId, title })
        return { ok: true, bookKey: url }
      },
      pushOk: vi.fn(),
      t: zhTranslate,
    })
    session.setPaged(true)
    await session.open('src', bookKey)
    try {
      vi.useFakeTimers()
      session.reportPosition(2, 0.35)
      await vi.advanceTimersByTimeAsync(50)
    } finally {
      vi.useRealTimers()
    }
    scene.exitToShelf()
    await scene.joinAndBack()
    expect(navigate).toHaveBeenCalledWith({ name: 'shelf' })
    session.dispose()
    shelf.add({ bookKey, sourceId: 'src', title: '重复加入' })
    await shelf.flush()
    shelf = await Shelf.load(dir)
    await session.open('src', bookKey)
    expect(session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0.35 })
    expect(saves).toHaveBeenCalledTimes(1)
    session.dispose()
  })
})
