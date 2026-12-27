import { afterEach, describe, expect, it, vi } from 'vitest'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import { ReaderSession } from '../../../packages/client/src/reader/reader-session.js'
import { ReaderScene } from '../../../packages/client/src/reader/reader-scene.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import type {
  ReaderSessionDeps,
  ReaderViewportFeed,
  VisibleNode,
} from '../../../packages/client/src/reader/reader-session.js'
import type { ChapterAnchor } from '../../../packages/client/src/reader/progress.js'
import { DEFAULT_PREFS, setPref } from '../../../packages/client/src/app/store.js'
import type { ChapterContent, ChapterEntry, LocalReading, NavigationItem, ShelfBook } from '@dsh-novel/shared/wire.js'
import { fakePort } from './reader-fakes.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { deferred, tick } from '../../support/async.js'
import { last, must, pick } from '../../support/fixture.js'

/**
 * 阅读会话的时序测试：在途槽、双帧恢复、切章强制存 vs 同章防抖存、哨兵预取、目录直达重试，
 * 全部在这里钉死——这些时序只管会话，视图不另存一份。
 */

const toc: ChapterEntry[] = [
  { name: '第一章', url: 'https://s.com/c/1' },
  { name: '第二章', url: 'https://s.com/c/2' },
  { name: '第三章', url: 'https://s.com/c/3' },
]

/** 文字章正文（会话不关心形态：它只搬 ChapterContent） */
const text = (i: number): ChapterContent => ({ kind: 'text', text: `正文${i}` })

/** 手动帧泵：`flush()` 按登记顺序跑掉挂起帧；`cancelled` 记 cancelFrame 收到的句柄 */
function makeFramePump(): {
  feed: ReaderViewportFeed
  pending: () => number
  flush: () => void
  cancelled: number[]
  refreshCount: () => number
} {
  const queue = new Map<number, () => void>()
  const cancelled: number[] = []
  let nextHandle = 1
  let refreshes = 0
  return {
    feed: {
      scheduleFrame: (cb) => {
        const h = nextHandle++
        queue.set(h, cb)
        return h
      },
      cancelFrame: (h) => {
        cancelled.push(h)
        queue.delete(h)
      },
      refreshPort: () => {
        refreshes++
      },
    },
    pending: () => queue.size,
    flush: () => {
      const cbs = [...queue.values()]
      queue.clear()
      for (const cb of cbs) cb()
    },
    cancelled,
    refreshCount: () => refreshes,
  }
}

interface FakeHarness {
  session: ReaderSession
  port: ReturnType<typeof fakePort>
  fetched: number[]
  saves: Array<[number, number]>
  totals: number[]
}

function makeSession(opts?: {
  shelf?: ShelfBook[] | Promise<ShelfBook[]>
  /** 书架读不到（抛）：在架读数必须停在 'unknown' 而不是假装「不在架上」 */
  shelfError?: boolean
  chapters?: Record<number, string | Promise<string>>
  /** 目录展示树（缺省 = 由线性目录派生的平面导航） */
  navigation?: NavigationItem[]
  local?: LocalReading
  failChapter?: number
  debounceMs?: number
  /** 视口帧调度（缺省不传 = 会话的立即执行缺省，与既有内联 deps 同口径） */
  viewport?: ReaderViewportFeed
  /** 顶条遮挡高度（缺省不传 = 0，与无顶条的挂载同口径） */
  topInset?: () => number
  /** 模式切换瞬间的旧模式位置读口（缺省 = 没有段落锚） */
  paragraphAt?: () => { index: number; paragraphIndex: number } | null
}): FakeHarness {
  const port = fakePort()
  const fetched: number[] = []
  const saves: Array<[number, number]> = []
  const totals: number[] = []
  const deps: ReaderSessionDeps = {
    fetchNavigation: async () => ({
      chapters: toc,
      items: opts?.navigation ?? planarNavigation(toc),
      ...(opts?.local && { local: opts.local }),
    }),
    fetchChapter: async (_s, _b, i) => {
      fetched.push(i)
      if (opts?.failChapter === i) throw new Error(`第 ${i} 章拉取失败`)
      const body = opts?.chapters?.[i] ?? `正文${i}`
      return { kind: 'text', text: typeof body === 'string' ? body : await body }
    },
    fetchShelf: async () => {
      if (opts?.shelfError) throw new Error('书架拉不到')
      // 保存策略用例默认使用在架但尚未阅读的书。试读显式传空架。
      return opts?.shelf ?? [shelfEntry({ bookKey: 'https://s.com/book/1', totalChapters: 3 })]
    },
    saveProgress: (i, r) => {
      saves.push([i, r])
    },
    saveTotalChapters: (n) => {
      totals.push(n)
    },
    afterFrames: (cb) => cb(), // 测试：同步落定
    // 缺省不建这个键：`ReaderSessionDeps.viewport` 是「缺席走缺省」的契约（`?? IMMEDIATE_VIEWPORT_FEED`），
    // 不拿显式 undefined 冒充缺席。
    ...(opts?.viewport === undefined ? {} : { viewport: opts.viewport }),
    ...(opts?.topInset === undefined ? {} : { topInset: opts.topInset }),
    ...(opts?.paragraphAt === undefined ? {} : { paragraphAt: opts.paragraphAt }),
  }
  return { session: new ReaderSession(deps, port, opts?.debounceMs ?? 20), port, fetched, saves, totals }
}

const shelfBook = (progress: ShelfBook['progress'], totalChapters?: number): ShelfBook => ({
  sourceId: 'src',
  bookKey: 'https://s.com/book/1',
  title: '斗罗',
  progress,
  addedAt: 0,
  ...(totalChapters === undefined ? {} : { totalChapters }),
})

describe('ReaderSession.open（目录 → 存档恢复 → 载后定位）', () => {
  it.each(['载入存档章时', '恢复首帧前', '恢复两帧之间'])('%s跳章，旧恢复不能拉回视口或改写进度', async (stage) => {
    const chapter = deferred<ChapterContent>()
    const frames: Array<() => void> = []
    const saves: Array<[number, number]> = []
    const port = fakePort({
      anchors: [
        { index: 0, start: 0, height: 400 },
        { index: 1, start: 400, height: 800 },
        { index: 2, start: 1600, height: 1600 },
      ],
      chapterOff: 1600,
    })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => (i === 1 ? chapter.promise : text(i)),
        fetchShelf: async () => [shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 5 })],
        saveProgress: (i, r) => {
          saves.push([i, r])
        },
        saveTotalChapters: () => {},
        afterFrames: (cb) => frames.push(cb),
      },
      port,
    )
    const opening = session.open('src', 'https://s.com/book/1')
    await tick()
    expect(session.state.loadingIdx).toBe(1)
    if (stage === '载入存档章时') {
      session.requestChapter(0) // 视口的补载请求没有主动跳章的优先权
      expect(session.state.loadingIdx).toBe(1)
    } else {
      chapter.resolve(text(1))
      await opening
      if (stage === '恢复两帧之间') must(frames.shift(), '恢复首帧')()
    }
    session.requestJump(2)
    if (stage === '载入存档章时') chapter.resolve(text(1))
    await opening
    await tick()
    session.afterRender()
    expect(port.top).toBe(1600)
    while (frames.length > 0) must(frames.shift(), '已排定的恢复帧')()
    session.feedViewport()
    expect(port.top).toBe(1600)
    expect(session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0 })
    expect(last(saves)).toEqual([2, 0])
    if (stage === '载入存档章时') expect(session.state.chapters[1]).toBeNull()
    port.top = 2000
    session.feedViewport()
    expect(session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0.25 })
    session.dispose()
  })

  it('存档章载入中从翻页切回滚动，正文挂载后恢复章内位置', async () => {
    const body = deferred<string>()
    const h = makeSession({
      shelf: [shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 5 })],
      chapters: { 1: body.promise },
    })
    h.session.setPaged(true)
    const opening = h.session.open('src', 'https://s.com/book/1')
    await tick()
    expect(h.session.state.loadingIdx).toBe(1)
    h.session.setPaged(false)
    h.session.scrollToSavedPosition()
    h.port.anchors = [{ index: 1, start: 0, height: 2400 }]
    body.resolve('存档章')
    await opening
    h.session.feedViewport()
    h.session.dispose()
    expect(h.port.top).toBe(1200)
    expect(h.saves).toEqual([])
  })

  it('翻页转滚动时存档章失败仍显示错误并可重试', async () => {
    const body = deferred<string>()
    const chapters = { 1: body.promise }
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 5 })], chapters })
    h.session.setPaged(true)
    const opening = h.session.open('src', 'https://s.com/book/1')
    await tick()
    h.session.setPaged(false)
    body.reject(new Error('存档章读取失败'))
    await opening
    expect(h.session.state.error?.message).toContain('存档章读取失败')
    chapters[1] = Promise.resolve('存档正文')
    h.port.anchors = [{ index: 1, start: 0, height: 2400 }]
    h.session.retry()
    await tick()
    expect(h.session.state.error).toBeNull()
    expect(h.session.state.chapters[1]).toMatchObject({ text: '存档正文' })
    h.session.feedViewport(true)
    h.session.dispose()
    expect(h.port.top).toBe(1200)
    expect(h.saves).toEqual([])
  })

  it('翻页连跳先载目标章，迟到存档只补在架信息并保存最后一次跳章', async () => {
    const shelf = deferred<ShelfBook[]>()
    const h = makeSession({ shelf: shelf.promise })
    h.session.setPaged(true)
    const opening = h.session.open('src', 'https://s.com/book/1')
    await Promise.resolve()
    expect(h.session.state.toc).toHaveLength(3)
    h.session.requestJump(0)
    h.session.requestJump(2)
    await tick()
    expect(h.session.state.chapters[2]).toEqual(text(2))
    expect(h.saves).toEqual([])
    shelf.resolve([shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 5 })])
    await opening
    expect(h.session.state.currentChapter).toBe(2)
    expect(h.session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0 })
    expect(h.fetched).toEqual([0, 2])
    expect(h.session.onShelf).toBe('on')
    expect(h.totals).toEqual([3])
    expect(h.saves).toEqual([[2, 0]])
  })

  it('存档在途时主动选择首章并切回滚动，试读只在入架后写这一章', async () => {
    const shelf = deferred<ShelfBook[]>()
    const h = makeSession({ shelf: shelf.promise })
    h.session.setPaged(true)
    const opening = h.session.open('src', 'https://s.com/book/1')
    await Promise.resolve()
    h.session.requestJump(0)
    h.session.setPaged(false)
    shelf.resolve([])
    await opening
    expect(h.session.onShelf).toBe('off')
    expect(h.saves).toEqual([])
    expect(h.fetched).toEqual([0])
    await h.session.joinShelf(async () => {})
    expect(h.saves).toEqual([[0, 0]])
  })

  it.each(['在架', '试读', '查询失败', '切书'])(
    '查架期间跳章后马上退出，按最后的在架结果处理进度（%s）',
    async (status) => {
      const shelf = deferred<ShelfBook[]>()
      const h = makeSession({ shelf: shelf.promise })
      const bookKey = 'https://s.com/book/1'
      const navigate = vi.fn(() => h.session.dispose())
      const scene = new ReaderScene({
        session: h.session,
        sourceId: 'src',
        bookKey,
        title: '斗罗',
        tocLength: () => 3,
        navigate,
        addSeat: async () => ({ ok: true, bookKey }),
        pushOk: vi.fn(),
        t: zhTranslate,
      })
      h.session.setPaged(true)
      const opening = h.session.open('src', bookKey)
      await Promise.resolve()
      h.session.requestJump(2)
      await tick()
      scene.exitToShelf()
      expect(navigate).not.toHaveBeenCalled()
      if (status === '切书') h.session.dispose()
      if (status === '查询失败') shelf.reject(new Error('架位未知'))
      else shelf.resolve(status === '试读' ? [] : [shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 1 })])
      await opening
      expect(scene.state.askShelf).toBe(status === '试读')
      if (status === '试读') {
        expect(h.saves).toEqual([])
        await scene.joinAndBack()
      }
      expect(h.saves).toEqual(status === '切书' ? [] : [[2, 0]])
      expect(navigate).toHaveBeenCalledTimes(status === '切书' ? 0 : 1)
    },
  )

  it('换书后旧档晚到不覆盖新书的恢复位置，也不补写上一本的跳章', async () => {
    const shelf = deferred<ShelfBook[]>()
    const h = makeSession({ shelf: shelf.promise })
    h.session.setPaged(true)
    const opening = h.session.open('src', 'old')
    await Promise.resolve()
    h.session.requestJump(2)
    const next = h.session.open('src', 'https://s.com/book/1')
    shelf.resolve([shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 5 })])
    await Promise.all([opening, next])
    expect(h.session.currentPosition).toEqual({ chapterIndex: 1, offsetRatio: 0.5 })
    expect(h.session.state.chapters[1]).toEqual(text(1))
    expect(h.saves).toEqual([])
  })
  it('无存档：从第 0 章开读', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.fetched).toEqual([0])
    expect(h.session.state.toc).toHaveLength(3)
  })

  // 在架读数三态（视图据此决定离开那一跳要不要问一句「要不要加入书架」）：它是存档查询的副产品，
  // 不是第二次请求。书架拉不到停在 'unknown'——**不知道不等于没有**，不许据此拦用户。
  it('在架读数：架上 / 不在架 / 书架拉不到', async () => {
    const on = makeSession({ shelf: [shelfBook({ chapterIndex: 0, offsetRatio: 0, updatedAt: 0 })] })
    await on.session.open('src', 'https://s.com/book/1')
    expect(on.session.onShelf).toBe('on')

    const off = makeSession({ shelf: [] })
    await off.session.open('src', 'https://s.com/book/1')
    expect(off.session.onShelf).toBe('off')

    const unknown = makeSession({ shelfError: true })
    await unknown.session.open('src', 'https://s.com/book/1')
    expect(unknown.session.onShelf).toBe('unknown') // 拉不到照样进得去，不阻断阅读
    expect(unknown.fetched).toEqual([0])
  })

  it('有存档：恢复到存档章 + 比例，双帧后按锚点落滚动位', async () => {
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 2, offsetRatio: 0.5, updatedAt: 0 })] })
    h.port.anchors = [{ index: 2, start: 2000, height: 2000 }]
    h.port.scrollH = 5000
    h.port.height = 1000
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.fetched).toEqual([2])
    // anchorTop(anchors, 2, 0.5, scrollH=5000, viewH=1000) = start 2000 + 0.5×**该章高度** 2000 = 3000
    // （跨度取章自己的渲染高度，与 locateChapter 同源；再夹在可滚动范围 scrollH-viewH=4000 内）
    expect(h.port.top).toBe(3000)
  })

  it('恢复落位让出顶条：段首落在条下方，读数按同一个「看得见的顶」算（不漂）', async () => {
    // 听书写的 progress 是「正在念的那段的段首」；裸 scrollTop 落位会把它正好藏进 40px 顶条里，
    // 用户要上划才看得见。恢复与读数吃同一个 topInset：落位减掉，读数再加上，比例不变。
    const h = makeSession({
      shelf: [shelfBook({ chapterIndex: 2, offsetRatio: 0.5, updatedAt: 0 })],
      topInset: () => 40,
    })
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
      { index: 2, start: 2000, height: 2000 },
    ]
    h.port.scrollH = 5000
    h.port.height = 1000
    await h.session.open('src', 'https://s.com/book/1')
    // anchorTop = 2000 + 0.5×2000 = 3000；减 40 = 2960（段首那行落在条下沿）
    expect(h.port.top).toBe(2960)
    // 落位后的视口读数按 2960 + 40 = 3000 再算：仍是 0.5，不产生第二笔写（否则每进一次漂一条条高）
    h.session.feedViewport()
    expect(h.saves).toEqual([])
  })

  it('目录跳章落位也让出顶条：目标停在条下方（与恢复同一条口径）', async () => {
    const h = makeSession({ topInset: () => 40 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 0
    h.session.requestJump(2)
    await new Promise((r) => setTimeout(r, 0)) // 拉完
    h.port.chapterOff = 300 // 章块在视口下 300px
    h.session.afterRender()
    expect(h.port.top).toBe(260) // 300 − 40：章首不藏在条后
    expect(h.session.pendingJump).toBeNull()
  })

  it('存档恢复比例 0：落位前旧视口不触发补载，落位对齐存档章顶', async () => {
    const port = fakePort()
    port.anchors = [{ index: 2, start: 2000, height: 2000 }]
    port.height = 1000
    port.scrollH = 8000
    port.top = 0
    const frames: Array<() => void> = []
    const fetched: number[] = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [shelfBook({ chapterIndex: 2, offsetRatio: 0, updatedAt: 0 })],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => {
          frames.push(cb)
        },
      },
      port,
    )
    await session.open('src', 'https://s.com/book/1')
    expect(fetched).toEqual([2])
    session.feedViewport() // 落位前的旧视口（top 仍是进入前的 0）
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched, '比例 0 的恢复也要等落位：旧视口不是补载证据').toEqual([2])
    while (frames.length > 0) must(frames.shift(), '待跑的双帧')() // 跑完双帧：落位
    expect(port.top, '比例 0 落位到存档章顶').toBe(2000)
    session.feedViewport() // 落位后的真实视口才开始判断补载
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched).toContain(1)
  })

  it('存档恢复的双帧落位之前，旧视口读数不许触发回溯补载', async () => {
    const port = fakePort()
    port.anchors = [{ index: 2, start: 2000, height: 2000 }]
    port.height = 1000
    port.scrollH = 8000
    port.top = 0
    const frames: Array<() => void> = []
    const fetched: number[] = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [shelfBook({ chapterIndex: 2, offsetRatio: 0.5, updatedAt: 0 })],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => {
          frames.push(cb)
        },
      },
      port,
    )
    await session.open('src', 'https://s.com/book/1')
    expect(fetched).toEqual([2])
    session.feedViewport() // 落位前的旧视口（top 仍是进入前的 0）
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched, '恢复落位前的旧视口不是补载证据').toEqual([2])
    while (frames.length > 0) must(frames.shift(), '待跑的双帧')() // 跑完双帧：落位
    expect(port.top).toBe(3000)
    session.feedViewport() // 落位后的真实视口才开始判断补载
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched).toContain(1)
  })

  it('空目录 + 有存档比例：恢复载入根本不发生，闸不许把会话钉在「等待落位」里', async () => {
    // 空目录 → 没有可恢复的章，`load` 直接返回、双帧落位永不发生。`restoring` 若照落真，
    // 此后每次视口读数都在 `handleViewportChange` 顶部被吞：预取、位置提交与补载全停，
    // 会话对滚动彻底失聪（且不报任何错）。
    const port = fakePort()
    let measures = 0
    port.measureAnchors = () => {
      measures++
      return port.anchors
    }
    const fetched: number[] = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: [], items: [] }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [shelfBook({ chapterIndex: 0, offsetRatio: 0.5, updatedAt: 0 })],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'https://s.com/book/1')
    expect(fetched, '空目录没有任何章可载').toEqual([])
    expect(session.state.currentChapter, '位置停在 0，不是越界夹出来的 -1').toBe(0)
    session.feedViewport(true)
    expect(measures, '视口读数照常处理（读被吞 = 会话已失聪）').toBe(1)
  })

  it('负下标存档（手改过的落盘元数据）：夹回第 0 章照常载入', async () => {
    // clamp 只朝「越界」一侧做就会把 -5 原样交给 `load`（早退 = 同样的空转）。两头都要夹。
    const port = fakePort()
    const fetched: number[] = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [shelfBook({ chapterIndex: -5, offsetRatio: 0.5, updatedAt: 0 })],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'https://s.com/book/1')
    expect(fetched).toEqual([0])
  })

  it('进书：目录一发布就来的预取不许抢走存档恢复的在途槽', async () => {
    // 视图侧事实：toc 一发布就 afterRender，此刻哨兵在视口顶 → 预取目标 = 第 0 章，
    // 而存档章要等 fetchShelf 回来才知道。在途槽若被预取抢走，open() 的恢复 load 会半路静默短路
    // ——用户侧症状就是「切走再回来变第一章」。
    const port = fakePort()
    const fetched: number[] = []
    let releaseShelf = (): void => {}
    const shelfPromise = new Promise<ShelfBook[]>((r) => {
      releaseShelf = () => r([shelfBook({ chapterIndex: 2, offsetRatio: 0, updatedAt: 0 })])
    })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        // 正文永不落地：正文走网络（一直挂在途），而书架是本地读、先回来——正是这个先后出的问题
        fetchChapter: (_s, _b, i) => {
          fetched.push(i)
          return new Promise<ChapterContent>(() => {})
        },
        fetchShelf: () => shelfPromise,
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    const opening = session.open('src', 'https://s.com/book/1')
    let primed = false
    const unsub = session.subscribe(() => {
      // 视图 shim：等价 ReaderView 的渲染后拍点 effect
      if (primed || session.state.toc === null) return
      primed = true
      port.sentinel = 0 // 哨兵在视口顶 = 预取区内
      session.afterRender()
    })
    await new Promise((r) => setTimeout(r, 0)) // 目录发布 + 预取该发生的都发生了
    expect(fetched).toEqual([]) // 回归：存档未落定不得预取
    releaseShelf()
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched).toEqual([2]) // 回归：恢复不得被在途槽挡下丢弃
    unsub()
    void opening // 正文永不落地：open 不收敛，只验发起
  })

  it('进书：第 0 章的章内位置也算进度（存档 (0, 0.9) 要落回章内，不许当成「无存档」）', async () => {
    // 判据口径：第 0 章里的位置同样是「读过」，存档有无不看 chapterIndex>0——否则读第 1 章的
    // 进度永远恢复不了，进书后的首次视口读数还会把存档抹平。
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 0, offsetRatio: 0.9, updatedAt: 1 })] })
    h.port.anchors = [{ index: 0, start: 0, height: 2000 }]
    h.port.scrollH = 3000
    h.port.height = 1000
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.fetched).toEqual([0])
    expect(h.port.top).toBeGreaterThan(0) // 回归：恢复不得整条被丢（落点在章顶）
  })

  it('进书：存档章越出目录（换源 / 目录变短 / 缓存重建）→ 落到最后一章，不许空白阅读器', async () => {
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 9, offsetRatio: 0.5, updatedAt: 1 })] })
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.fetched).toEqual([2]) // 目录 3 章：clamp 到 index 2
    expect(h.session.state.chapters[2]).toEqual(text(2))
    expect(h.session.state.error).toBeNull()
  })

  it('总章数回写：缺 totalChapters 才调；带则不调', async () => {
    const a = makeSession({ shelf: [shelfBook({ chapterIndex: 0, offsetRatio: 0, updatedAt: 0 })] })
    await a.session.open('src', 'https://s.com/book/1')
    expect(a.totals).toEqual([3])

    const b = makeSession({ shelf: [shelfBook({ chapterIndex: 0, offsetRatio: 0, updatedAt: 0 }, 3)] })
    await b.session.open('src', 'https://s.com/book/1')
    expect(b.totals).toEqual([])
  })

  it('目录拉失败 → error 进状态（视图渲染错误条）', async () => {
    const port = fakePort()
    const session = new ReaderSession(
      {
        fetchNavigation: async () => {
          throw new Error('站点挂了')
        },
        fetchChapter: async () => text(0),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'b')
    expect(session.state.error?.message).toContain('站点挂了')
  })
})

describe('ReaderSession.load（单在途槽）', () => {
  it('同章并发只拉一次（滚动风暴去重）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    await Promise.all([
      h.session.load(1),
      h.session.load(1),
      h.session.load(2), // 在途被占：这次直接短路
    ])
    expect(h.fetched).toEqual([1])
    expect(h.session.state.chapters[1]).toEqual(text(1))
  })

  it('拉取失败 → error 状态 + 在途槽释放（同一章还能再发请求）', async () => {
    const h = makeSession({ failChapter: 1 })
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    await h.session.load(1)
    expect(h.session.state.error?.message).toContain('第 1 章拉取失败')
    await h.session.load(1)
    expect(h.fetched).toEqual([1, 1]) // 槽已释放：请求确实又发出去了
  })
})

describe('ReaderSession 进度落盘策略', () => {
  it('切章强制存（不等防抖）；同章滚动防抖存', async () => {
    const h = makeSession({ debounceMs: 20 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
      { index: 2, start: 2000, height: 1000 },
    ]

    h.port.top = 1200 // 进入第 1 章
    h.session.feedViewport()
    expect(h.saves).toEqual([[1, 0.2]]) // 立即存

    h.port.top = 1500 // 同章内滚动
    h.session.feedViewport()
    expect(h.saves).toHaveLength(1) // 防抖：还没落

    await new Promise((r) => setTimeout(r, 40)) // 防抖窗口过
    expect(h.saves).toEqual([
      [1, 0.2],
      [1, 0.5],
    ])
  })

  it('切章强制存要作废同章防抖窗里的旧值（旧值迟到落盘 = 存档回退到上一章）', async () => {
    // 链路：同章滚动挂起防抖存 → 目录直达后面的章（跨章强制存）→ 旧值迟到落盘覆盖回旧章。
    // 用户侧症状：存档永远停在「跳章前的章」——正是这条迟到写。
    const h = makeSession({ debounceMs: 40 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
      { index: 2, start: 2000, height: 1000 },
      { index: 3, start: 3000, height: 1000 },
    ]
    h.port.top = 1500
    h.session.feedViewport() // 跨到第 1 章：强制存
    expect(h.saves).toEqual([[1, 0.5]])

    h.port.top = 1600
    h.session.feedViewport() // 同章滚动：挂防抖
    expect(h.saves).toHaveLength(1)

    h.port.top = 2500
    h.session.feedViewport() // 目录到第 2 章：跨章强制存
    expect(h.saves).toEqual([
      [1, 0.5],
      [2, 0.5],
    ])

    await new Promise((r) => setTimeout(r, 80)) // 防抖窗口过：旧值不该再落一次
    expect(h.saves).toEqual([
      [1, 0.5],
      [2, 0.5],
    ]) // 回归：防抖到期不得再落一笔被覆盖的旧值
  })

  it('dispose 把防抖窗口内的进度 flush 掉，不静默丢（离开阅读器即丢最后一段位置的回归钉）', async () => {
    const h = makeSession({ debounceMs: 5000 }) // 窗口拉长：让「未到期」成为确定前提
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
      { index: 2, start: 2000, height: 1000 },
    ]
    h.port.top = 1200
    h.session.feedViewport() // 切章：强制存
    h.port.top = 1500
    h.session.feedViewport() // 同章滚动：挂防抖
    expect(h.saves).toEqual([[1, 0.2]]) // 5s 未到，确实还没落
    h.session.dispose()
    expect(h.saves).toEqual([
      [1, 0.2],
      [1, 0.5],
    ]) // 退出即落盘：dispose 必须 flush，cancel 会丢这一笔
  })

  it('dispose 无待发进度 → 不造幽灵写口（flush 只在真有 pending 时发）', async () => {
    const h = makeSession({ debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.dispose()
    expect(h.saves).toEqual([])
  })

  it('同章滚动只量一次锚点；布局变化重测', async () => {
    const h = makeSession({ debounceMs: 5000 })
    const measure = vi.spyOn(h.port, 'measureAnchors')
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.top = 1200
    h.session.feedViewport()
    expect(measure).toHaveBeenCalledTimes(1)
    h.port.top = 1500
    h.session.feedViewport()
    expect(measure).toHaveBeenCalledTimes(1)
    h.session.feedViewport(true)
    expect(measure).toHaveBeenCalledTimes(2)
    h.session.dispose()
  })

  it('新章载入换了已载表：下一次滚动即使未标 layoutChanged 也重测锚点', async () => {
    const h = makeSession({ debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 1000 }]
    h.port.top = 10
    h.session.feedViewport() // 首次：已载表还没量过
    const measure = vi.spyOn(h.port, 'measureAnchors')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
    ]
    await h.session.load(1) // 新章载入 → 已载表换版本
    h.session.feedViewport() // 纯滚动：过期来自载入，不是滚动
    expect(measure).toHaveBeenCalledTimes(1)
    h.session.dispose()
  })

  it('提交之前来的那帧滚动，不吃掉渲染后拍点的重测', async () => {
    const h = makeSession({ debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.afterRender()
    const measure = vi.spyOn(h.port, 'measureAnchors')
    await h.session.load(1) // 到货：store 已写新表，React 还没提交
    h.session.feedViewport() // 这一帧量到的是还没有新章块的 DOM
    expect(measure).toHaveBeenCalledTimes(1)
    h.session.afterRender() // 提交后的拍点必须再量一次，否则锚点停在旧表
    expect(measure).toHaveBeenCalledTimes(2)
    h.session.feedViewport() // 之后纯滚动只读缓存
    expect(measure).toHaveBeenCalledTimes(2)
    h.session.dispose()
  })
})

describe('ReaderSession 预取与目录直达', () => {
  it('哨兵进预取区 → 拉下一未载章；读尽不动', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    h.port.sentinel = 500 // 视口高 1000 → 预取区内
    h.session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toEqual([1])

    // 全载完后不拉
    await h.session.load(2)
    h.fetched.length = 0
    h.session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toEqual([])
  })

  it('afterRender：一次完成落位与预取', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
    ]
    h.port.chapterOff = 0
    h.port.sentinel = 0
    h.session.requestJump(1)
    await new Promise((r) => setTimeout(r, 0))
    h.fetched.length = 0
    h.session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.session.pendingJump).toBeNull()
    expect(h.fetched).toEqual([2]) // 落位在第 1 章后，预取目标是第 2 章
  })

  it('cancelJump：清在途目标并按当前视口重记位置（接管不让未渲染章留档）', async () => {
    const h = makeSession({ debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.top = 0
    h.fetched.length = 0
    h.session.requestJump(2)
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
    expect(h.saves, '跳章选中即落盘').toEqual([[2, 0]])

    h.session.cancelJump()
    expect(h.session.pendingJump).toBeNull()
    expect(h.saves, '接管后位置回到当前视口，不留在没渲染过的章').toEqual([
      [2, 0],
      [0, 0],
    ])

    await new Promise((r) => setTimeout(r, 0)) // 目标章仍会到货
    expect(h.fetched).toEqual([2])
    h.port.chapterOff = 300
    h.session.afterRender()
    expect(h.port.top, '取消后不再落位').toBe(0)
  })

  it('目录直达：未载先拉；渲染落地后定位并清 pendingJump', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 0
    h.session.requestJump(2)
    expect(h.session.pendingJump).toMatchObject({ index: 2, anchorId: null })
    await new Promise((r) => setTimeout(r, 0)) // 拉完
    expect(h.session.state.chapters[2]).toEqual(text(2))

    h.port.chapterOff = 300 // 章块已在视口下 300px
    h.session.afterRender()
    expect(h.port.top).toBe(300)
    expect(h.session.pendingJump).toBeNull()
  })

  it('提交信号 domRevision：章节窗口换版与置待定位目标各 +1，清目标不推进', async () => {
    // 绑定的「这一帧要不要测量」只认这一格：漏推进 = 静默漏拍，多推进 = 白测量。
    // 三处写入：open（换书重建窗口）、publishChapters（章节窗口换版）与 setPendingJump（置目标）。
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    const opened = h.session.state.domRevision
    expect(opened, 'open 自身换版一次，目录发布与首章落地各再换版一次').toBe(3)

    h.port.anchors = [{ index: 0, start: 0, height: 1000 }]
    h.session.requestJump(1) // 置待定位目标 → +1
    expect(h.session.state.domRevision).toBe(opened + 1)
    await new Promise((r) => setTimeout(r, 0)) // 目标章到货 → publishChapters → +1
    const loaded = h.session.state.domRevision
    expect(loaded, '章节窗口换版要再推进一次').toBe(opened + 2)

    h.port.chapterOff = 0
    h.session.afterRender() // settleJump 清目标：测量自己的产物，不许再推进
    expect(h.session.pendingJump).toBeNull()
    expect(h.session.state.domRevision, '清目标不推进 DOM 版本').toBe(loaded)
  })

  it('重开复用同一实例：上一本挂起的待定位目标不带到下一本', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(2) // 第 3 章未载：目标挂起
    expect(h.session.pendingJump).toMatchObject({ index: 2 })

    await h.session.open('src', 'https://s.com/book/2') // 同一实例换书重开
    expect(h.session.pendingJump, '旧书的落位目标不许留到新书').toBeNull()
  })

  it('目录直达：选中的章立刻落盘（章还在途、视口没动就切走，回来必须还在那一章）', async () => {
    // 选定章之前，落盘只有两个入口：handleViewportChange（要视口真的滚过）与 dispose 的 flush
    // （只补发防抖窗里的待发值）。目录跳章两者都不占——症状就是目录选第 N 章后立刻切会话、回来仍在
    // 原处：正文确实取回来了，存档一个字节没动。
    const h = makeSession({ debounceMs: 5000 }) // 窗口拉长：证明这一笔不是防抖顺带落的
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.saves).toEqual([])
    h.session.requestJump(2) // 目录选第 3 章（未载 → 在途）
    expect(h.saves).toEqual([[2, 0]]) // 回归：导航意图必须当场落一笔
    await new Promise((r) => setTimeout(r, 0)) // 章到货
    h.session.dispose() // 用户此刻切走
    expect(h.saves).toEqual([[2, 0]]) // 那一笔就是最终存档
  })

  it('afterRender：章未渲染（targetOffset 给 null）不动、不清——下轮再试', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(2)
    h.port.chapterOff = null
    h.session.afterRender()
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
    expect(h.port.top).toBe(0)
  })

  it('倒退跳章：已载集裁到视口所在连续区间（正文顺序不许串章）', async () => {
    // 未载章不进 DOM，缺的章就会被跳过：跳 50 再跳回 10 后正文顺序断在中间——用户读完第 11 章
    // 紧接的是第 51 章。预取跟着视口走，不跟最大已载章（否则会取到 51）。
    const many: ChapterEntry[] = Array.from({ length: 60 }, (_, i) => ({
      name: `第${i + 1}章`,
      url: `https://s.com/c/${i}`,
    }))
    const port = fakePort()
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => text(i),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    await session.open('src', 'b')
    await new Promise((r) => setTimeout(r, 0))
    session.requestJump(50)
    await new Promise((r) => setTimeout(r, 0))
    session.requestJump(10)
    await new Promise((r) => setTimeout(r, 0))
    const loaded = session.state.chapters.map((c, i) => (c === null ? null : i)).filter((x) => x !== null)
    expect(loaded).toEqual([10]) // 回归：已载集只留视口所在的连续区间
    expect(session.state.currentChapter).toBe(10)
  })

  it('前章重排变短使落点越过顶条时重新对齐，保留章号且不写进度', async () => {
    const h = makeSession({ topInset: () => 40 })
    await h.session.open('src', 'https://s.com/book/1')
    await h.session.load(1)
    await h.session.load(2)
    h.port.height = 400
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 300 },
    ]
    h.port.chapterOff = 1000
    h.session.requestJump(1)
    h.session.afterRender()
    expect(h.port.top).toBe(960)
    h.saves.length = 0
    h.port.anchors = [
      { index: 0, start: 0, height: 600 },
      { index: 1, start: 600, height: 300 },
      { index: 2, start: 900, height: 1200 },
    ]
    h.session.feedViewport(true)
    h.session.feedViewport()
    expect(h.port.top).toBe(560)
    expect(h.session.state.currentChapter).toBe(1)
    h.session.dispose()
    expect(h.saves).toEqual([])
  })

  it.each(['目录', '听书定位', '浮窗返回'])('%s落在屏底短章，重测保留章段直到实际滚动', async (action) => {
    const h = makeSession({ topInset: () => 40 })
    try {
      await h.session.open('src', 'https://s.com/book/1')
      await h.session.load(1)
      h.port.height = 600
      h.port.scrollH = 1000
      h.port.anchors = [
        { index: 0, start: 0, height: 800 },
        { index: 1, start: 800, height: 200 },
      ]
      const set = h.port.setScrollTop.bind(h.port)
      h.port.setScrollTop = (px) => set(Math.min(400, px))
      h.port.chapterOff = 800
      h.port.paragraphOffs.set('1:2', { top: 900, height: 25 })
      if (action === '目录') h.session.requestJump(1)
      else h.session.reveal({ index: 1, paragraphIndex: 2 }, { mode: 'locate', write: action !== '浮窗返回' })
      h.session.afterRender()
      expect(h.port.top).toBe(400)
      h.session.feedViewport(true)
      h.session.feedViewport()
      const ratio = action === '目录' ? 0 : 0.5
      expect(h.session.currentPosition).toEqual({ chapterIndex: 1, offsetRatio: ratio })
      if (action === '浮窗返回') expect(h.saves).toEqual([])
      else expect(h.saves.at(-1)).toEqual([1, ratio])
      h.port.top = 360
      h.session.feedViewport()
      expect(h.saves.at(-1)).toEqual([0, 0.5])
    } finally {
      h.session.dispose()
    }
  })

  it('目录跳章在途时的视口读数不许推翻导航命令', async () => {
    // 这条序列：跳第 20 章后、正文还没到，一次视口读数把位置改回第 1 章——
    // 接着刚到的第 20 章被「窗口跟着视口走」裁掉，用户看到的还是第 1 章。
    // 在途期间视口读数只是「旧位置」的证据，不该压过用户刚下的导航命令。
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 1000 }] // 只有旧章在 DOM（新章在途）
    h.port.top = 100
    h.session.requestJump(2)
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
    h.session.feedViewport()
    expect(h.session.state.currentChapter).toBe(2) // 回归：视口读数不得推翻在途导航命令
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
  })

  it('在途窗口内目录直达：在途收工后补拉目标章（点击不静默消失）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    const inflight = h.session.load(1) // 占住在途槽
    h.session.requestJump(2) // 在途被占 → load 短路，只置 pendingJump
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
    expect(h.fetched).toEqual([1])
    await inflight
    await new Promise((r) => setTimeout(r, 0)) // settlePendingLoad 补拉
    expect(h.fetched).toContain(2)
    expect(h.session.state.chapters[2]).toEqual(text(2))
  })
})

describe('ReaderSession 默认防抖窗口', () => {
  it('生产默认 2s：滚动读数不当场落，到点才落（用例都显式传窗口，默认值只在这里钉）', async () => {
    const port = fakePort()
    const saves: Array<[number, number]> = []
    // 第三个参数不传 = 生产默认（2000ms）——所有别的用例都显式传窗口，改默认值无一物变红
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => text(i),
        fetchShelf: async () => [shelfEntry({ bookKey: 'https://s.com/book/1' })],
        saveProgress: (i, r) => {
          saves.push([i, r])
        },
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    // 只假造 setTimeout：微任务与 Date 留真（否则 await 会卡在假定时器上）
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await session.open('src', 'https://s.com/book/1')
      port.anchors = [{ index: 0, start: 0, height: 3000 }]
      port.top = 1500
      session.feedViewport() // 同章滚动 → scroll 原因 → 走防抖
      expect(saves).toEqual([]) // 连续量不当场落
      vi.advanceTimersByTime(1999)
      expect(saves).toEqual([])
      vi.advanceTimersByTime(1)
      expect(saves).toEqual([[0, 0.5]]) // 窗口就是 2000ms
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ReaderSession 跳章失败（位置回退 + 不自动重试）', () => {
  it('无滚动视口在途窗口内跳章：当前加载释放后补拉最新目标，不丢章', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.setPaged(true)
    h.fetched.length = 0
    const inflight = h.session.load(1)
    h.session.requestJump(2)
    expect(h.session.state.currentChapter).toBe(2)
    expect(h.fetched).toEqual([1])
    await inflight
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.fetched).toEqual([1, 2])
    expect(h.session.state.chapters[2]).toEqual(text(2))
  })

  it('模式切换迁移未结算跳章：摸鱼在载时退出仍补拉目标章', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.setPaged(true)
    h.fetched.length = 0
    const inflight = h.session.load(1)
    h.session.requestJump(2)
    h.session.setPaged(false)
    expect(h.session.pendingJump).toMatchObject({ index: 2 })
    await inflight
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.fetched).toEqual([1, 2])
    expect(h.session.state.chapters[2]).toEqual(text(2))
  })

  it('模式切换迁移未结算跳章：滚动在载时进入摸鱼仍补拉目标章', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.fetched.length = 0
    const inflight = h.session.load(1)
    h.session.requestJump(2)
    h.session.setPaged(true)
    await inflight
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.fetched).toEqual([1, 2])
    expect(h.session.state.chapters[2]).toEqual(text(2))
  })

  it('失败即把位置退回视口：未渲染的章不许留在存档里', async () => {
    // `requestJump` 是「选中即落盘」，所以那一刻存档已经写成第 2 章——而第 2 章从没渲染过。
    // 回归钉子：失败即把位置退回视口，存档不留未渲染的章——否则退出后照着它恢复，预取也一直瞄着它。
    const h = makeSession({ failChapter: 2, debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.top = 0
    h.fetched.length = 0
    h.session.requestJump(2)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toEqual([2])
    expect(h.session.state.error?.message).toContain('第 2 章拉取失败')
    expect(h.session.state.currentChapter).toBe(0) // 回归：失败章不得留在 currentChapter
    expect(h.saves).toEqual([
      [2, 0],
      [0, 0],
    ]) // 存档被纠正回视口章
  })

  it('失败章不被预取自动重试（等用户点重试，与 settlePendingLoad 同一条纪律）', async () => {
    const h = makeSession({ failChapter: 2 })
    await h.session.open('src', 'https://s.com/book/1')
    await h.session.load(1) // 视口章之后只剩第 2 章这个空洞
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.top = 0
    h.port.sentinel = 0 // 哨兵进预取区
    h.fetched.length = 0
    h.session.requestJump(2)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toEqual([2])
    h.session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toEqual([2]) // 回归：失败章等用户重试，预取不得自拉
  })
})

describe('ReaderSession 错误清除与重试', () => {
  it('两侧补载都失败时，重试成功后仍可重试另一侧', async () => {
    const options = { failChapter: 0 }
    const { session, port, fetched } = makeSession(options)
    await session.open('src', 'https://s.com/book/1', { chapterIndex: 1, offsetRatio: 0 })
    port.anchors = [{ index: 1, start: 0, height: 5000 }]
    port.sentinel = null
    session.feedViewport(true)
    await tick()
    options.failChapter = 2
    port.top = 4000
    port.sentinel = 1000
    session.feedViewport(true)
    await tick()
    expect(session.state.error?.message).toContain('第 2 章拉取失败')
    options.failChapter = -1
    session.retry()
    await tick()
    expect(session.state.error?.message).toContain('第 0 章拉取失败')
    session.retry()
    await tick()
    expect(fetched).toEqual([1, 0, 2, 2, 0])
    expect(session.state.error).toBeNull()
  })

  it.each([0, 2])('滚动补载第 %i 章失败，不阻断另一侧，也不丢失原来的重试目标', async (failed) => {
    const options = { failChapter: failed }
    const { session, port, fetched } = makeSession(options)
    await session.open('src', 'https://s.com/book/1', { chapterIndex: 1, offsetRatio: 0 })
    port.anchors = [{ index: 1, start: 0, height: 5000 }]
    port.sentinel = failed === 2 ? 1000 : null
    port.top = failed === 2 ? 4000 : 0
    session.feedViewport(true)
    await tick()
    expect(fetched).toEqual([1, failed])
    port.top = failed === 2 ? 0 : 4000
    port.sentinel = 5000 - port.top
    session.feedViewport(true)
    await tick()
    expect(fetched).toEqual([1, failed, 2 - failed])
    expect(session.state.error?.message).toContain(`第 ${failed} 章拉取失败`)
    options.failChapter = -1
    session.retry()
    await tick()
    expect(session.state.chapters[failed]).toEqual(text(failed))
    expect(session.state.error).toBeNull()
  })

  it('滚动跨章跳转失败后重试，重新挂载目标章并定位原锚点', async () => {
    const first = deferred<string>()
    const chapters: Record<number, string | Promise<string>> = { 2: first.promise }
    const { session, port, fetched, saves } = makeSession({ chapters })
    await session.open('src', 'https://s.com/book/1')
    port.anchors = [{ index: 0, start: 0, height: 3000 }]
    session.requestJump(2, 'section')
    first.reject(new Error('暂时离线'))
    await tick()
    expect(session.state.error?.message).toContain('暂时离线')
    expect(session.state.currentChapter).toBe(0)
    expect(session.pendingJump).toBeNull()

    chapters[2] = '正文2'
    session.retry()
    await tick()
    expect(fetched).toEqual([0, 2, 2])
    expect(session.state.chapters[2]).toEqual(text(2))
    port.anchors = [{ index: 2, start: 0, height: 3000 }]
    port.targetOffs.set('section', 750)
    session.afterRender()
    expect(session.state.error).toBeNull()
    expect(session.state.currentChapter).toBe(2)
    expect(port.top).toBe(750)
    expect(last(saves)).toEqual([2, 0.25])
  })

  it('失败后用户接管滚动，撤销旧跳转和对应的重试入口', async () => {
    const { session, port } = makeSession({ failChapter: 2 })
    await session.open('src', 'https://s.com/book/1')
    port.anchors = [{ index: 0, start: 0, height: 3000 }]
    session.requestJump(2, 'section')
    await tick()
    expect(session.state.error).not.toBeNull()
    session.cancelJump()
    expect(session.state.error).toBeNull()
    expect(session.state.currentChapter).toBe(0)
  })

  it('retry 重拉失败章：成功即清 error', async () => {
    const port = fakePort()
    let fails = 1
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => {
          if (i === 1 && fails-- > 0) throw new Error('抖一下')
          return text(i)
        },
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'b')
    await session.load(1)
    expect(session.state.error?.message).toContain('抖一下')
    session.retry()
    await new Promise((r) => setTimeout(r, 0))
    expect(session.state.chapters[1]).toEqual(text(1))
    expect(session.state.error).toBeNull()
  })

  it('进入（目录）失败 → retry 重开并清 error', async () => {
    const port = fakePort()
    let fails = 1
    const session = new ReaderSession(
      {
        fetchNavigation: async () => {
          if (fails-- > 0) throw new Error('站点挂了')
          return { chapters: toc, items: planarNavigation(toc) }
        },
        fetchChapter: async () => text(0),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'b')
    expect(session.state.error).not.toBeNull()
    session.retry()
    await new Promise((r) => setTimeout(r, 0))
    expect(session.state.error).toBeNull()
    expect(session.state.toc).toHaveLength(3)
  })
})

describe('ReaderSession 锚点跳转（待定位目标 = 章号 + 锚点 + 节点内偏移）', () => {
  it('进书就带上目录树：toc 留线性列表，navigation 收展示树（两者不是同一口径）', async () => {
    const items: NavigationItem[] = [
      {
        id: 'g1',
        label: '第一卷',
        target: null,
        children: [
          { id: 'n1', label: '第一章（上）', target: { kind: 'chapter', index: 0, anchorId: 'a1' }, children: [] },
          { id: 'n2', label: '第一章（下）', target: { kind: 'chapter', index: 0, anchorId: 'a2' }, children: [] },
        ],
      },
    ]
    const h = makeSession({ navigation: items })
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.session.state.toc).toHaveLength(3) // 线性阅读序列（进度/导出按它）
    expect(h.session.state.navigation).toEqual(items) // 展示树（同一 XHTML 的两个锚点是两条）
  })

  it('同章两个锚点：各自落到自己的锚点，并按落位后的真实比例补一笔（不落到章首）', async () => {
    // 目标章已挂在 DOM 里（同章情形），两次跳转都在同一章内 → 走的是既有的落位路径，
    // 没有第二套加载循环；区别只是待定位目标多带一个锚点。
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.targetOffs.set('a1', 400)
    h.port.targetOffs.set('a2', 800)

    h.session.requestJump(0, 'a1')
    h.session.afterRender()
    expect(h.port.top).toBe(400) // 锚点落在视口顶（不是章首 0）
    expect(h.saves).toHaveLength(2) // 意图即时落 + 落位后真实比例
    expect(h.saves[0]).toEqual([0, 0])
    expect(pick(h.saves, 1)[0]).toBe(0)
    expect(pick(h.saves, 1)[1]).toBeCloseTo(400 / 3000) // 不钉裸浮点字面量（同文件邻近用例都是 toBeCloseTo）

    h.port.targetOffs.set('a2', 800) // a2 在绝对 1200（此刻视口在 400）
    h.session.requestJump(0, 'a2')
    h.session.afterRender()
    expect(h.port.top).toBe(1200)
    expect(h.saves[2]).toEqual([0, 0])
    expect(pick(h.saves, 3)[0]).toBe(0)
    expect(pick(h.saves, 3)[1]).toBeCloseTo(0.4) // 1200 / 3000：落位后的真实比例
  })

  it('章首直达落位后也补一笔真实比例（章号意图之外，补的是「落位后读到章内哪儿」）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
    ]
    h.port.chapterOff = 1200 // 目标章块在视口下 1200px
    h.session.requestJump(1)
    expect(h.saves).toEqual([[1, 0]]) // 选中即落盘（章号意图）
    h.session.afterRender()
    expect(h.port.top).toBe(1200)
    expect(h.saves[1]).toEqual([1, 0.2]) // (1200 - 1000) / 1000：落位后的真实比例
  })

  it('锚点目标不在 DOM（未挂载/被裁）→ 不落位、不清，等下一轮', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(0, 'a9') // 该锚点没登记 = 节点不在 DOM
    h.session.afterRender()
    expect(h.port.tops).toEqual([]) // 一次都没量到，就不许动视口
    expect(h.session.pendingJump).toMatchObject({ index: 0, anchorId: 'a9' })
  })

  it('章块已挂载而锚点找不到（悬空/损坏的元数据）→ 退回章首并提交真实比例，不许让进度停摆', async () => {
    // 挂住的代价不是「这一次没跳成」：pendingJump 非空会把 handleViewportChange 整条早退掉，
    // 于是滚动不落盘、currentChapter 冻结——整本书的进度**静默停摆**。
    // 所以宁可落到章首（用户至少还在读这一章），也不留一个永远等不到的目标。
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.port.chapterOff = 500 // 章块在视口下 500px：章首量得到
    h.session.requestJump(0, 'a9') // 章已载、锚点不存在
    h.session.afterRender()
    expect(h.port.top).toBe(500) // 回归：悬空锚点必须退回章首，不许永久挂住
    expect(h.session.pendingJump).toBeNull()
    expect(h.saves).toHaveLength(2) // 章号意图 + 章首的真实比例
    expect(pick(h.saves, 1)[0]).toBe(0)
    expect(pick(h.saves, 1)[1]).toBeCloseTo(500 / 3000)

    h.port.top = 900 // 挂住解除后，滚动读数照常落盘
    h.session.feedViewport()
    await new Promise((r) => setTimeout(r, 40)) // 防抖窗口（makeSession 缺省 20ms）
    expect(pick(last(h.saves), 0)).toBe(0)
    expect(pick(last(h.saves), 1)).toBeCloseTo(0.3)
  })

  it('章块还没挂载（章节在途）→ 仍挂住待定位目标，等挂载后下一轮再定位', async () => {
    // 回退的边界就在这里：正文确实没到（chapters 里还是空洞）时不许凭空落到别处。
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.chapterOff = 700 // 假 port 量得到——但这一章根本还没载
    h.session.requestJump(2, 'a9')
    h.session.afterRender()
    expect(h.port.tops).toEqual([]) // 不许落位
    expect(h.session.pendingJump).toMatchObject({ index: 2, anchorId: 'a9' })
  })

  it('越界章号：不写存档、不置待定位目标（越界下标会写出不存在的章号并永久挂住）', async () => {
    const h = makeSession({ debounceMs: 5000 })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(9) // 目录只有 3 章
    h.session.requestJump(-1)
    expect(h.session.pendingJump).toBeNull()
    expect(h.saves).toEqual([]) // 回归：越界章号不得写进存档
    expect(h.session.state.currentChapter).toBe(0)
    expect(h.session.state.chapters).toEqual([text(0), null, null])
    h.session.afterRender()
    expect(h.port.tops).toEqual([])
  })

  it('跨章目标在途时，滚动读数不许覆盖在途目标（锚点也得原样留着）', async () => {
    // 在途期间视口还是未更新的位置，采信它等于用陈旧证据推翻用户刚下的导航命令（跳第 20 章后
    // 一次读数把位置改回第 1 章，随后刚到的第 20 章被窗口裁掉）。
    const d = deferred<ChapterContent>()
    const fetched: number[] = []
    const port = fakePort()
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: (_s, _b, i) => {
          fetched.push(i)
          return i === 2 ? d.promise : Promise.resolve(text(i))
        },
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    await session.open('src', 'b')
    port.anchors = [{ index: 0, start: 0, height: 1000 }]
    session.requestJump(2, 'a9')
    expect(port.tops).toEqual([])
    session.feedViewport() // 旧位置的读数
    expect(session.state.currentChapter).toBe(2) // 回归：视口读数不得改回未更新位置
    expect(session.pendingJump).toMatchObject({ index: 2, anchorId: 'a9' })

    port.targetOffs.set('a9', 250)
    d.resolve(text(2)) // 目标到货
    await new Promise((r) => setTimeout(r, 0))
    session.afterRender()
    expect(port.top).toBe(250)
    expect(session.pendingJump).toBeNull()
  })

  it('目标晚到但用户已点另一个目标：先到的那个一次都不许落位', async () => {
    const d1 = deferred<ChapterContent>()
    const d2 = deferred<ChapterContent>()
    const fetched: number[] = []
    const port = fakePort()
    const deps: ReaderSessionDeps = {
      fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
      fetchChapter: (_s, _b, i) => {
        fetched.push(i)
        if (i === 1) return d1.promise
        if (i === 2) return d2.promise
        return Promise.resolve(text(i))
      },
      fetchShelf: async () => [],
      saveProgress: () => {},
      saveTotalChapters: () => {},
      afterFrames: (cb) => cb(),
    }
    const session = new ReaderSession(deps, port, 5)
    await session.open('src', 'b')
    fetched.length = 0
    port.anchors = [{ index: 2, start: 0, height: 1000 }]
    port.targetOffs.set('a1', 100) // 第一个目标登记着（若被落位就一定看得见）
    port.targetOffs.set('a2', 250)

    session.requestJump(1, 'a1') // 在途
    session.requestJump(2, 'a2') // 用户改了主意：在途被占 → 只置目标
    expect(session.pendingJump).toMatchObject({ index: 2, anchorId: 'a2' })

    d1.resolve(text(1)) // 第一个目标晚到
    await new Promise((r) => setTimeout(r, 0))
    port.targetOffs.delete('a2') // 第 3 章还没挂载：锚点量不到
    session.afterRender()
    expect(port.tops).toEqual([]) // 迟到的是「上一个目标」：不许落位
    expect(session.pendingJump).toMatchObject({ index: 2 })

    d2.resolve(text(2))
    await new Promise((r) => setTimeout(r, 0))
    port.targetOffs.set('a2', 250) // 目标挂载了
    session.afterRender()
    expect(port.top).toBe(250) // 只认最后点的那个目标
    expect(session.pendingJump).toBeNull()
  })

  it('跳转失败：位置退回真实视口，待定位目标（含锚点）一并撤销', async () => {
    const many: ChapterEntry[] = Array.from({ length: 5 }, (_, i) => ({ name: `第${i + 1}章`, url: `u${i}` }))
    const port = fakePort()
    const saves: Array<[number, number]> = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => {
          if (i === 3) throw new Error('第 3 章拉取失败')
          return text(i)
        },
        fetchShelf: async () => [shelfEntry({ bookKey: 'b' })],
        saveProgress: (i, r) => {
          saves.push([i, r])
        },
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5000,
    )
    await session.open('src', 'b')
    port.anchors = [{ index: 0, start: 0, height: 3000 }]
    port.top = 0
    session.requestJump(3, 'a9')
    await new Promise((r) => setTimeout(r, 0))
    expect(saves).toEqual([
      [3, 0],
      [0, 0],
    ]) // 意图落盘 → 失败后纠正回真实视口
    expect(session.state.currentChapter).toBe(0)
    expect(session.pendingJump).toBeNull()
    expect(session.state.error?.message).toContain('第 3 章拉取失败')
  })
})

describe('ReaderSession 代际（卸载/换书后的迟到续作）', () => {
  it('卸载后迟到的正文不落位、不落盘、不留痕（代际标识挡住旧会话的续作）', async () => {
    const d = deferred<ChapterContent>()
    const port = fakePort()
    const saves: Array<[number, number]> = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: () => d.promise,
        fetchShelf: async () => [],
        saveProgress: (i, r) => {
          saves.push([i, r])
        },
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    const opening = session.open('src', 'b')
    await new Promise((r) => setTimeout(r, 0)) // 目录已发布、正文在途
    session.dispose() // 用户退出阅读器
    d.resolve(text(0))
    await opening
    await new Promise((r) => setTimeout(r, 0))
    expect(port.tops).toEqual([]) // 不在已卸载的视口上落位
    expect(saves).toEqual([]) // 也不在退出后再写一笔进度
    expect(session.state.chapters[0]).toBeNull() // 迟到的正文不进已载表
  })

  it('换书：上一本的目录/正文迟到时不许盖掉新书的现场', async () => {
    const stale = deferred<ChapterContent>()
    const port = fakePort()
    const second: ChapterEntry[] = [{ name: '新书第一章', url: 'u0' }]
    let calls = 0
    const session = new ReaderSession(
      {
        fetchNavigation: async () => {
          calls++
          if (calls === 1) return { chapters: toc, items: planarNavigation(toc) }
          return { chapters: second, items: planarNavigation(second) }
        },
        fetchChapter: (_s, _b, i) => (calls === 1 ? stale.promise : Promise.resolve(text(i))),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    const first = session.open('src', 'b1')
    await new Promise((r) => setTimeout(r, 0))
    await session.open('src', 'b2') // 换书（同一会话实例重开）
    expect(session.state.toc).toHaveLength(1)
    stale.resolve(text(0)) // 上一本的正文迟到
    await first
    await new Promise((r) => setTimeout(r, 0))
    expect(session.state.chapters[0]).toEqual(text(0)) // 新书的第 0 章（不是「上一本的第 0 章」覆盖现场）
    expect(session.state.toc).toHaveLength(1)
  })

  it('dispose 复位在途槽：被弃实例上不许留着预约槽（否则此后的加载全被无声挡下）', async () => {
    // dispose 是「这条会话到此为止」：在途槽的真相变成「没有任何加载在途」。
    // 不复位则 RESTORE_SLOT 永久占着槽（open 的续作被代际闸挡下、走不到那句复位），
    // 此后任何 load 都在 `inflight !== null` 上半路静默返回——不变量只在实例内自洽，
    // 而同一个实例还可能被重挂载复用。
    const port = fakePort()
    const fetched: number[] = []
    let releaseShelf = (): void => {}
    const shelfPromise = new Promise<ShelfBook[]>((r) => {
      releaseShelf = () => r([])
    })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: () => shelfPromise, // 存档迟迟不回：槽上留着 RESTORE_SLOT
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5000,
    )
    const opening = session.open('src', 'b')
    await new Promise((r) => setTimeout(r, 0)) // 目录已发布、书架还没回
    session.dispose() // 用户退出阅读器
    releaseShelf()
    await opening
    fetched.length = 0
    void session.load(1)
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched).toEqual([1]) // 回归：dispose 后不得让 RESTORE_SLOT 一直占槽
  })
})

describe('连续阅读的已载窗口上限（裁章补偿 + 回溯补载）', () => {
  const many: ChapterEntry[] = Array.from({ length: 60 }, (_, i) => ({
    name: `第${i + 1}章`,
    url: `https://s.com/c/${i}`,
  }))

  /** 长书会话：假 port 按「当前已载表」重建锚点（DOM 顺序 = 已载章顺序，裁章后起点整体上移）。
   *  `gap` 模拟真实 DOM 的章间外边距：它只进 `start` 差，不进 `height`——补偿若按高度求和会少补。 */
  const makeLongSession = (chapterHeight: number, gap = 0) => {
    const port = fakePort()
    port.height = 1000
    port.scrollH = 60 * (chapterHeight + gap)
    port.sentinel = null // 预取不由本组用例驱动
    const fetched: number[] = []
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    const render = (): void => {
      const mounted: number[] = []
      session.state.chapters.forEach((c, i) => {
        if (c !== null) mounted.push(i)
      })
      const base = mounted[0] ?? 0
      port.anchors = mounted.map((i) => ({
        index: i,
        start: (i - base) * (chapterHeight + gap),
        height: chapterHeight,
      }))
      session.afterRender()
    }
    return { port, session, fetched, render }
  }

  it('连续前读：窗口只保留视口前 6 章，裁章后按参考章起点差回补（章间外边距计入，DOM 规模有界）', async () => {
    const { port, session, render } = makeLongSession(1000, 120)
    await session.open('src', 'https://s.com/book/1')
    render()
    for (let i = 1; i <= 20; i++) {
      await session.load(i)
      render()
      const a = must(
        port.anchors.find((x) => x.index === i),
        `第 ${i} 章的锚点`,
      )
      port.top = a.start + 300
      session.feedViewport()
      render()
    }
    const kept = session.state.chapters.flatMap((c, i) => (c === null ? [] : [i]))
    expect(kept).toEqual([14, 15, 16, 17, 18, 19, 20]) // 视口 20、前留 6 章
    const a20 = must(
      port.anchors.find((x) => x.index === 20),
      '第 20 章的锚点',
    )
    expect(port.top).toBe(a20.start + 300) // 补偿后视口仍停在第 20 章同一处
  })

  it('回溯补载不越过裁章下界：不重取会被 prune 立刻裁掉的章', async () => {
    const { port, session, fetched, render } = makeLongSession(10) // 章高远小于两屏 → 距离判据不会自行收敛
    await session.open('src', 'https://s.com/book/1')
    fetched.length = 0 // 只数这一轮补载
    render()
    session.requestJump(30)
    await new Promise((r) => setTimeout(r, 0))
    port.chapterOff = 0
    render()
    for (let i = 0; i < 40; i++) {
      session.feedViewport()
      await new Promise((r) => setTimeout(r, 0))
      render()
    }
    const backfilled = fetched.filter((i) => i < 30)
    // 视口固定在 30 → keepLo = 24；补载只许到 24，再往前的章会被 prune 当场裁掉并重取
    expect(backfilled).toEqual([29, 28, 27, 26, 25, 24])
    expect(
      fetched.filter((i) => i < 24),
      '不许反复重取下界之外的那一章',
    ).toEqual([])
  })

  it('高度量不到（0）时不按视口补载：距离证据不可用', async () => {
    const { port, session, fetched, render } = makeLongSession(0)
    await session.open('src', 'https://s.com/book/1')
    fetched.length = 0 // 只数这一轮补载
    render()
    session.requestJump(10)
    await new Promise((r) => setTimeout(r, 0))
    port.chapterOff = 0
    render()
    port.top = 0
    for (let i = 0; i < 10; i++) {
      session.feedViewport()
      await new Promise((r) => setTimeout(r, 0))
      render()
    }
    expect(fetched.filter((i) => i < 10)).toEqual([])
  })

  it('回溯：滚到窗口顶补载上一章，前插后视口仍停在原处（章间外边距计入）', async () => {
    const { port, session, fetched, render } = makeLongSession(3000, 120) // 章高 3 屏 → 一次补载即够缓冲
    await session.open('src', 'https://s.com/book/1')
    render()
    session.requestJump(10)
    await new Promise((r) => setTimeout(r, 0))
    port.chapterOff = 0
    render() // settleJump 落位（targetOffset 读 chapterOff）
    const a10 = must(
      port.anchors.find((x) => x.index === 10),
      '第 10 章的锚点',
    )
    port.top = a10.start + 100
    session.feedViewport() // 靠近窗口顶 → 触发补载第 9 章
    await new Promise((r) => setTimeout(r, 0))
    expect(session.state.chapters[9]).not.toBeNull()
    expect(fetched).toContain(9)
    render() // 前插补偿：视口下移一章高
    const a10new = must(
      port.anchors.find((x) => x.index === 10),
      '前插后第 10 章的锚点',
    )
    expect(port.top).toBe(a10new.start + 100) // 视觉位置没动
  })

  /** 额度闸用例的现场：跳到第 30 章后把锚点测量喂成失真读数（谎报窗口顶在第 25 章）。
   *  诚实测量下同一章重取风暴起不来（裁章下界与 prune 严格互补，每个位置最多 6 发），
   *  额度闸兜的正是「测量失真」这种情形——所以这里制造它：每轮 afterRender 都让
   *  checkBackfill 重取第 24 章，而 24 与真已载集（第 30 章）不相邻、落地即被 prune 裁掉，
   *  下一轮又重取同一章。 */
  const makeStorm = async () => {
    const h = makeLongSession(1000)
    await h.session.open('src', 'https://s.com/book/1')
    h.render()
    h.session.feedViewport() // 真实视口读过一次（回溯判据的前提；视口在第 0 章首不补载）
    h.session.requestJump(30) // 跳章 = 新 episode：额度 16 起算
    await new Promise((r) => setTimeout(r, 0)) // 第 30 章到货
    h.port.chapterOff = 0 // settleJump 落位读数
    const lie: ChapterAnchor[] = [{ index: 25, start: 0, height: 1000 }]
    h.fetched.length = 0 // 只数额度内的自动补载
    return {
      ...h,
      storm: async (): Promise<void> => {
        h.port.anchors = lie
        h.session.afterRender()
        await new Promise((r) => setTimeout(r, 0))
      },
    }
  }

  it('回溯补载额度是 episode 的硬上界：锚点失真的同一章重取风暴在 16 发后被额度闸挡死', async () => {
    // 一个 episode（open / 跳章 / 跨章换位）就 16 发，不多一发——距离判据依赖高度测量，
    // 测量失真时它永不收敛，这道闸是那种情形下唯一的刹车。
    const { storm, fetched } = await makeStorm()
    for (let i = 0; i < 16; i++) await storm()
    expect(fetched, '同一章（24）被反复重取，恰好花完整个 episode 的 16 发额度').toEqual(Array(16).fill(24))
    for (let i = 0; i < 3; i++) await storm()
    expect(fetched, '额度耗尽后自动补载停手：第 17 发被闸住，不是「再试一次就好」').toHaveLength(16)
  })

  it('跳章把回溯补载额度复位：额度耗尽后，新 episode 的同一发补载又活了', async () => {
    const { storm, session, fetched } = await makeStorm()
    for (let i = 0; i < 16; i++) await storm()
    expect(fetched).toHaveLength(16)
    session.requestJump(30) // 跳章（跳回同一章也一样）= 新 episode，额度复位
    await storm()
    expect(fetched, '额度随跳章复位：同一发补载重新可用').toHaveLength(17)
  })

  it('渲染前窗口：load 换了已载表但 DOM 未提交时，滚动读数要重测锚点（不拿旧布局冒充新表）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 1000 }]
    h.session.afterRender() // 首轮渲染：锚点表对应已载 [0]
    h.session.feedViewport() // 视口读过一次（回溯判据的前提）
    await h.session.load(1) // 已载表换成 [0,1]；视图 afterRender 尚未跑
    // 模拟 React 已把第 1 章提交进 DOM，而滚动事件先于 afterRender 到达
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
    ]
    h.port.top = 1300
    h.session.feedViewport()
    expect(h.session.state.currentChapter, '旧锚点表会把视口读成第 0 章尾').toBe(1)
    expect(h.saves.at(-1)).toEqual([1, 0.3])
  })
})

describe('ReaderSession 视口喂入（合帧）', () => {
  it('连喂 3 次只排一帧，帧内锚点只重测一次', async () => {
    const pump = makeFramePump()
    const h = makeSession({ viewport: pump.feed })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    const measure = vi.spyOn(h.port, 'measureAnchors')
    const refreshBefore = pump.refreshCount()

    h.session.feedViewport()
    h.session.feedViewport()
    h.session.feedViewport()
    expect(pump.pending(), '三次事件共用同一帧').toBe(1)
    pump.flush()
    expect(measure, '帧内只重测一次锚点（首帧对齐已载表）').toHaveBeenCalledTimes(1)
    expect(pump.refreshCount(), '帧体只重取一次滚动容器').toBe(refreshBefore + 1)
    h.session.dispose()
  })

  it('layoutChanged 按或合并：先 true 后 false / 先 false 后 true 都重测锚点', async () => {
    const pump = makeFramePump()
    const h = makeSession({ viewport: pump.feed })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.session.feedViewport() // 对齐 anchorsFrom
    pump.flush()
    const measure = vi.spyOn(h.port, 'measureAnchors')

    h.session.feedViewport(true)
    h.session.feedViewport()
    pump.flush()
    expect(measure, '先布局后滚动：布局标记不许被普通事件吃掉').toHaveBeenCalledTimes(1)

    measure.mockClear()
    h.session.feedViewport()
    h.session.feedViewport(true)
    pump.flush()
    expect(measure, '先滚动后布局：同帧内布局标记照样生效').toHaveBeenCalledTimes(1)
    h.session.dispose()
  })

  it('无布局标记且未跨章 → 帧内不重测锚点（同章滚动只读缓存）', async () => {
    const pump = makeFramePump()
    const h = makeSession({ viewport: pump.feed })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.session.feedViewport() // 对齐 anchorsFrom
    pump.flush()
    const measure = vi.spyOn(h.port, 'measureAnchors')

    h.session.feedViewport()
    pump.flush()
    expect(measure).not.toHaveBeenCalled()
    h.session.dispose()
  })

  it('帧体次序：先 refreshPort 再 measureAnchors', async () => {
    const pump = makeFramePump()
    const base = pump.feed
    const order: string[] = []
    const h = makeSession({
      viewport: {
        scheduleFrame: (cb) => base.scheduleFrame(cb),
        cancelFrame: (h) => base.cancelFrame(h),
        refreshPort: () => {
          order.push('refresh')
          base.refreshPort()
        },
      },
    })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    const original = h.port.measureAnchors
    h.port.measureAnchors = () => {
      order.push('measure')
      return original()
    }

    h.session.feedViewport()
    pump.flush()
    expect(order.slice(0, 2), '帧首重取滚动容器，之后才量锚点').toEqual(['refresh', 'measure'])
    h.session.dispose()
  })

  it('会话不自排初始帧；dispose 取消挂起帧；open 重开取消上一代挂起帧', async () => {
    const pump = makeFramePump()
    const h = makeSession({ viewport: pump.feed })
    await h.session.open('src', 'https://s.com/book/1')
    expect(pump.pending(), 'open 不自排帧：初始视口帧仍由视图安装处发起').toBe(0)
    const measure = vi.spyOn(h.port, 'measureAnchors')

    h.session.feedViewport()
    expect(pump.pending()).toBe(1)
    h.session.feedViewport(true) // 挂起期间再喂：不排第二帧、布局标记合并
    expect(pump.pending()).toBe(1)
    h.session.dispose()
    expect(pump.cancelled, 'cancelFrame 收到挂起帧的句柄').toHaveLength(1)
    pump.flush()
    expect(measure, '取消的帧不跑：不重测、不读视口').not.toHaveBeenCalled()

    await h.session.open('src', 'https://s.com/book/1') // 同一实例重开（换书路径）
    h.session.feedViewport()
    expect(pump.pending()).toBe(1)
    await h.session.open('src', 'https://s.com/book/1')
    expect(pump.cancelled, '上一代的挂起帧作废').toHaveLength(2)
    pump.flush()
    expect(measure).not.toHaveBeenCalled()
  })
})

describe('ReaderSession 排版前采点与复位', () => {
  afterEach(() => {
    // 三个排版量复位到缺省：prefsStore 是模块级 store，跨用例串味会让「同值再设」的用例失真
    setPref({ fontSize: DEFAULT_PREFS.fontSize, lineHeight: DEFAULT_PREFS.lineHeight, measure: DEFAULT_PREFS.measure })
  })

  it('open 后 setPref 在同步栈采点；复位落位 = 原 top + 目标偏移 + 节点内偏移', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 100
    h.port.node = { index: 0, nodeId: 'p1', offsetWithinNode: 40 }
    const reads = h.port.nodeReads
    setPref({ fontSize: 22 })
    expect(h.port.nodeReads, 'setPref 的同步调用栈里采点').toBe(reads + 1)
    h.port.targetOffs.set('p1', 250)
    h.session.applyTypesetRelocation()
    expect(h.port.top).toBe(100 + 250 + 40)
    h.session.dispose()
  })

  it('目标量不到 → 不落位、快照保留（补上目标后同一发再试与第二次 setPref 后都生效）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 100
    h.port.node = { index: 0, nodeId: 'p1', offsetWithinNode: 40 }
    setPref({ fontSize: 22 })
    h.session.applyTypesetRelocation() // p1 还量不到
    expect(h.port.tops, '量不到目标不许凭空落位').toEqual([])

    h.port.targetOffs.set('p1', 120)
    h.session.applyTypesetRelocation() // 快照没被 miss 清掉：没有新采点也能落
    expect(h.port.top).toBe(100 + 120 + 40)

    h.port.top = 50 // 读者又滚到别处
    setPref({ fontSize: 24 }) // 第二次 setPref：同步栈重新采点
    h.session.applyTypesetRelocation()
    expect(h.port.top).toBe(50 + 120 + 40)
    h.session.dispose()
  })

  it('复位后重采：连调两次排版，第二次用复位时记下的新锚', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 100
    const nodes: Array<VisibleNode | null> = [
      { index: 0, nodeId: 'p1', offsetWithinNode: 40 },
      { index: 0, nodeId: 'p2', offsetWithinNode: 90 },
    ]
    h.port.currentNode = () => (nodes.length > 0 ? must(nodes.shift(), '下一个节点') : null)
    h.port.targetOffs.set('p1', 120)
    h.port.targetOffs.set('p2', 30)
    setPref({ fontSize: 22 }) // 采点 #1 = p1
    h.session.applyTypesetRelocation() // 落位 p1，复位后重采 #2 = p2
    expect(h.port.top).toBe(100 + 120 + 40)
    h.session.applyTypesetRelocation() // 第二次直接用重采到的 p2
    expect(h.port.top).toBe(260 + 30 + 90)
    h.session.dispose()
  })

  it('复位后喂一次 layoutChanged 视口读数（先对齐锚点，复位后 measureAnchors +1）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 3000 }]
    h.session.afterRender() // 对齐 anchorsFrom === chaptersNow
    h.port.top = 100
    h.port.node = { index: 0, nodeId: 'p1', offsetWithinNode: 40 }
    h.port.targetOffs.set('p1', 250)
    const measure = vi.spyOn(h.port, 'measureAnchors')
    setPref({ fontSize: 22 })
    h.session.applyTypesetRelocation()
    expect(measure, '复位后的视口读数按布局变化重测，位置提交仍归会话').toHaveBeenCalledTimes(1)
    h.session.dispose()
  })

  it('dispose 退订并清快照：之后 setPref 不读节点，复位为 no-op', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.port.top = 100
    h.port.node = { index: 0, nodeId: 'p1', offsetWithinNode: 40 }
    setPref({ fontSize: 22 })
    const reads = h.port.nodeReads
    h.session.dispose()
    setPref({ fontSize: 24 })
    expect(h.port.nodeReads, '退订后不采点').toBe(reads)
    h.port.targetOffs.set('p1', 120)
    h.session.applyTypesetRelocation()
    expect(h.port.tops, '快照已清：退订后的复位不落位').toEqual([])
  })

  it('dispose 后再 open：订阅重新生效且只采一次（幂等守卫挡住双订阅）', async () => {
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.dispose()
    await h.session.open('src', 'https://s.com/book/1')
    await h.session.open('src', 'https://s.com/book/1') // 同实例连开两次：不许长出第二份订阅
    const reads = h.port.nodeReads
    setPref({ fontSize: 24 })
    expect(h.port.nodeReads, '一次 setPref 只读一次节点（双订阅会读两次）').toBe(reads + 1)
    h.session.dispose()
  })
})

describe('ReaderSession 模式切换锚点', () => {
  it('翻页中关闭脚注且引用段仍在当前屏，不跳回跨屏长段的开头', async () => {
    const h = makeSession({ paragraphAt: () => ({ index: 0, paragraphIndex: 3 }) })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    const entry = h.session.followLink({ kind: 'supplement', documentId: 'd3', anchorId: null }, 'noteref')
    expect(h.session.state.returnDepth).toBe(1)
    h.session.closeSupplement(entry)
    expect(h.session.state.returnDepth).toBe(0)
    expect(h.session.state.pageTarget).toBeNull()
    h.session.dispose()
    expect(h.saves).toEqual([])
  })

  afterEach(() => {
    setPref({ readingMode: DEFAULT_PREFS.readingMode })
  })

  it('滚动补载占用在途槽时切入翻页，听书目标仍能接着加载', async () => {
    setPref({ readingMode: 'page' })
    const gate = deferred<string>()
    const h = makeSession({ local: { format: 'markdown', content: 'rich' }, chapters: { 1: gate.promise } })
    await h.session.open('__local__', 'local:listen-pending')
    expect(h.session.state.layout?.plan.view).toBe('document')
    const pending = h.session.load(1)
    h.session.reveal({ index: 2, paragraphIndex: 3 }, { mode: 'locate', write: true })
    h.session.configureLayout({ choice: 'novel' })
    expect(h.session.state.layout?.plan.mode).toBe('page')
    gate.resolve('补载完成')
    await pending
    await tick()
    expect(h.session.state.currentChapter).toBe(2)
    expect(h.session.state.chapters[2]).toEqual(text(2))
    expect(h.session.takeModeAnchorFor(2)).toBe(3)
    h.session.dispose()
  })

  it.each(['scroll', 'page', 'moyu'] as const)('内链从 %s 发起后连续切换版式，保留未落位的子标题', async (initial) => {
    setPref({ readingMode: initial })
    const gate = deferred<string>()
    const h = makeSession({ chapters: { 2: gate.promise }, paragraphAt: () => ({ index: 0, paragraphIndex: 3 }) })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(2, 'east')
    setPref({ readingMode: initial === 'page' ? 'moyu' : 'page' })
    const expected = { index: 2, anchorId: 'east', offsetWithinNode: 0 }
    expect(h.session.state.pageTarget).toEqual(expected)
    setPref({ readingMode: 'scroll' })
    expect(h.session.pendingJump).toEqual(expected)
    gate.resolve('东岸')
    await tick()
    h.port.anchors = [{ index: 2, start: 0, height: 1000 }]
    h.port.targetOffs.set('east', 640)
    h.session.afterRender()
    expect(h.port.top).toBe(640)
    expect(h.saves.at(-1)).toEqual([2, 0.64])
    h.session.dispose()
  })

  it('从浮窗回阅读器时连续切入翻页再返回，未到的听书段仍只定位、不写进度', async () => {
    const gate = deferred<string>()
    const h = makeSession({ chapters: { 2: gate.promise } })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.reveal({ index: 2, paragraphIndex: 1 }, { mode: 'locate', write: false })
    setPref({ readingMode: 'page' })
    setPref({ readingMode: 'scroll' })
    gate.resolve('第一段\n第二段')
    await tick()
    h.port.anchors = [{ index: 2, start: 0, height: 1000 }]
    h.port.paragraphOffs.set('2:1', { top: 640, height: 20 })
    h.session.afterRender()
    expect(h.session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0.64 })
    expect(h.saves).toEqual([])
    h.session.dispose()
  })

  it('同一处锚点只有当前舞台可以签收，落位后切版不重放', async () => {
    setPref({ readingMode: 'page' })
    const h = makeSession()
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(0, 'east')
    const first = h.session.state.pageTarget
    if (!first) throw new Error('没有收到首次定位')
    h.session.requestJump(0, 'east')
    h.session.pageTargetPlaced(first)
    setPref({ readingMode: 'moyu' })
    const latest = h.session.state.pageTarget
    if (!latest) throw new Error('迟到的回执清掉了新定位')
    expect(latest.anchorId).toBe('east')
    h.session.pageTargetPlaced(latest)
    setPref({ readingMode: 'scroll' })
    expect(h.session.pendingJump).toBeNull()
    h.session.dispose()
  })

  it('prefs 同步栈里采段锚（不分模式）；取走即清，章号不符不消费', async () => {
    let paragraph = 3
    const paragraphAt = vi.fn(() => ({ index: 2, paragraphIndex: paragraph }))
    const h = makeSession({ paragraphAt })
    await h.session.open('src', 'https://s.com/book/1')

    setPref({ readingMode: 'page' })
    expect(paragraphAt, '切模式就读一次探针').toHaveBeenCalledTimes(1)
    expect(h.session.takeModeAnchorFor(1), '章号对不上不消费').toBeNull()
    expect(h.session.takeModeAnchorFor(2)).toBe(3)
    expect(h.session.takeModeAnchor(), '取走即清').toBeNull()

    // 翻页 → 滚动、摸鱼 → 滚动：同一句话（探针），不再按旧模式分支；摸鱼也不再保留进它之前的旧锚。
    h.session.setPaged(true)
    paragraph = 9
    setPref({ readingMode: 'scroll' })
    expect(paragraphAt).toHaveBeenCalledTimes(2)
    expect(h.session.takeModeAnchor()).toEqual({ index: 2, paragraphIndex: 9 })

    setPref({ readingMode: 'moyu' })
    paragraph = 5
    setPref({ readingMode: 'scroll' })
    expect(paragraphAt).toHaveBeenCalledTimes(4)
    expect(h.session.takeModeAnchor(), '从摸鱼切出也采段，不吃旧锚').toEqual({ index: 2, paragraphIndex: 5 })
    h.session.dispose()
  })
})

describe('ReaderSession.reveal（按听书段精确落位）', () => {
  async function opened(topInset = 0) {
    const h = topInset === 0 ? makeSession() : makeSession({ topInset: () => topInset })
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 1000 }]
    return h
  }
  function place(h: Awaited<ReturnType<typeof opened>>, top: number, nextTop?: number): void {
    h.port.paragraphOffs.set('0:1', { top, height: 20 })
    if (nextTop !== undefined) h.port.paragraphOffs.set('0:2', { top: nextTop, height: 20 })
  }

  it('跟读：目标已在带内且不是最后一个可见段，不动', async () => {
    const h = await opened()
    place(h, 300, 400)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'follow', write: true, bottomInset: 100 })
    expect(h.port.tops, '带 0..900 内、下方还有可见段：不制造滚动').toEqual([])
    expect(h.saves).toEqual([])
  })

  it('跟读：目标成为最后一个可见段且落在带的下半部，顶对齐', async () => {
    const h = await opened()
    place(h, 600, 950) // 下一段已在带外
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'follow', write: true, bottomInset: 100 })
    expect(h.port.top).toBe(600) // 600 落到带顶，不居中
    expect(h.saves).toEqual([[0, 0.6]])
  })

  it('跟读：目标虽在下半部但下一段仍可见，先不动', async () => {
    const h = await opened()
    place(h, 600, 700)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'follow', write: true, bottomInset: 100 })
    expect(h.port.tops).toEqual([])
    expect(h.saves).toEqual([])
  })

  it('跟读：目标在带外，顶对齐（不是居中）', async () => {
    const h = await opened()
    place(h, 950)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'follow', write: true, bottomInset: 100 })
    expect(h.port.top).toBe(950)
    expect(h.saves).toEqual([[0, 0.95]])
  })

  it('显式定位：目标已经在带内也顶对齐', async () => {
    const h = await opened()
    place(h, 300, 400)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'locate', write: true, bottomInset: 100 })
    expect(h.port.top).toBe(300) // 不是 -190（居中）
    expect(h.saves).toEqual([[0, 0.3]])
  })

  it('顶条下的带顶：顶对齐扣掉 topInset，不把目标藏到标题栏后', async () => {
    const h = await opened(40)
    place(h, 300, 400)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'locate', write: true, bottomInset: 100 })
    expect(h.port.top).toBe(260) // 300 - 40
    expect(h.saves).toEqual([[0, 0.3]])
  })

  it('段落落位算式低于 0 时钳底到 +0（与恢复 / 跳章 / 排版复位同口径）', async () => {
    const h = await opened(40)
    place(h, 20) // delta = 20 - 40 = -20
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'locate', write: true, bottomInset: 100 })
    expect(Object.is(h.port.top, 0)).toBe(true)
    expect(h.saves).toEqual([[0, 0.04]]) // contentTop = 0 + 40
    h.session.dispose()
  })

  it('听书跳到不相邻章节，首次渲染前保留目标，不在旧视口反复裁掉重拉', async () => {
    const h = await opened()
    try {
      h.session.reveal({ index: 2, paragraphIndex: 1 }, { mode: 'locate', write: false })
      // 网络立即完成，渲染尚未提交。重复请求会占满微任务队列，所以这里不用定时轮询。
      await Promise.resolve()
      expect(h.fetched).toEqual([0, 2])
      expect(h.session.state.chapters[2]).toEqual(text(2))
      h.port.anchors.push({ index: 2, start: 1000, height: 1000 })
      h.port.paragraphOffs.set('2:1', { top: 1200, height: 20 })
      h.session.afterRender()
      expect(h.session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0.2 })
      expect(h.saves).toEqual([])
    } finally {
      h.session.dispose()
    }
  })

  it('回阅读器 write:false：顶对齐到精确段但不写 progress', async () => {
    const h = await opened()
    place(h, 600)
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'locate', write: false })
    expect(h.port.top).toBe(600)
    expect(h.saves).toEqual([])
  })
})

describe('ReaderSession 翻页模式（无滚动视口）', () => {
  it('open 只落会话位置，不写滚动容器', async () => {
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 1, offsetRatio: 0.6, updatedAt: 0 })] })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    expect(h.session.currentPosition).toEqual({ chapterIndex: 1, offsetRatio: 0.6 })
    expect(h.port.tops).toEqual([])
    expect(h.fetched).toEqual([1])
  })

  it('requestJump 不挂 pendingJump：页内落位归 BookStage', async () => {
    const h = makeSession()
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(2)
    expect(h.session.pendingJump).toBeNull()
    expect(h.session.currentPosition).toEqual({ chapterIndex: 2, offsetRatio: 0 })
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toContain(2)
  })

  it('预取 N±1：单在途槽排队，两章都到货后切章命中 p95 < 50ms', async () => {
    const h = makeSession({ chapters: { 1: '一', 2: '二' } })
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.prefetchChapter(2) // 第一发在途时排队，收尾后补拉
    await new Promise((r) => setTimeout(r, 0))
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched.filter((i) => i === 1)).toHaveLength(1)
    expect(h.fetched.filter((i) => i === 2)).toHaveLength(1)
    expect(h.session.state.chapters[1]).not.toBeNull()
    expect(h.session.state.chapters[2]).not.toBeNull()
    const samples: number[] = []
    for (let i = 0; i < 40; i++) {
      const started = performance.now()
      h.session.requestJump(i % 2 === 0 ? 1 : 2)
      samples.push(performance.now() - started)
      await Promise.resolve()
    }
    samples.sort((a, b) => a - b)
    const p95 = samples[Math.floor(0.95 * (samples.length - 1))] ?? Number.POSITIVE_INFINITY
    expect(p95).toBeLessThan(50)
  })

  it('预取在途翻到目标后又翻回原章，迟到的失败保持静默', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.requestJump(1)
    h.session.requestJump(0)
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.session.state.currentChapter).toBe(0)
    expect(h.session.state.error).toBeNull()
    expect(h.fetched).toEqual([0, 1])
  })

  it('预取被前台接管后失败，排队中的另一章不能冲掉重试目标或触发隐式重拉', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.prefetchChapter(2)
    h.session.requestJump(1)
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.session.state.error?.message).toContain('第 1 章拉取失败')
    expect(h.fetched.filter((i) => i === 1)).toHaveLength(1)
    h.session.retry()
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.fetched.filter((i) => i === 1)).toHaveLength(2)
  })

  it('翻页目标仍在排队，书末一次无位移的按键不应取消当前章加载', async () => {
    const h = makeSession()
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.requestJump(2)
    h.session.cancelJump()
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.session.state.currentChapter).toBe(2)
    expect(h.session.state.chapters[2]).toEqual(text(2))
  })

  it('切回滚动后听书定位在排队，先前的预取失败也要接着载入定位章', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.setPaged(false)
    h.session.reveal({ index: 2, paragraphIndex: 0 }, { mode: 'locate', write: true })
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.fetched).toEqual([0, 1, 2])
    expect(h.session.state.chapters[2]).toEqual(text(2))
    expect(h.session.state.error).toBeNull()
  })

  it('重试期间翻回已载章，迟到的失败不在当前章报错', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    h.session.requestJump(1)
    await vi.waitFor(() => expect(h.session.state.error).not.toBeNull())
    h.session.retry()
    h.session.requestJump(0)
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.fetched).toEqual([0, 1, 1])
    expect(h.session.state.currentChapter).toBe(0)
    expect(h.session.state.error).toBeNull()
  })

  it.each([true, false])('静默预取失败，另一章在途时显式跳回仍会前台加载（翻页 %s）', async (paged) => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    await h.session.load(1, 0, { prefetch: true })
    h.session.prefetchChapter(2)
    h.session.setPaged(paged)
    h.session.requestJump(1)
    await vi.waitFor(() => expect(h.session.state.loadingIdx).toBeNull())
    expect(h.fetched).toEqual([0, 1, 2, 1])
    expect(h.session.state.error?.message).toContain('第 1 章拉取失败')
    h.session.requestJump(0)
    expect(h.session.state.error).toBeNull()
  })

  it('预取失败不写全局 error：用户还没翻到的那章不弹错误条', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(1)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toContain(1)
    expect(h.session.state.error).toBeNull()
  })

  it.each(['前进', '回溯'])(
    '翻页静默预取失败后切回滚动，%s到边界仅自动补试一次，仍失败则等用户重试',
    async (direction) => {
      const from = direction === '前进' ? 0 : 2
      const options = { failChapter: 1 }
      const { session, port, fetched } = makeSession(options)
      session.setPaged(true)
      await session.open('src', 'https://s.com/book/1')
      if (from === 2) {
        session.requestJump(from)
        await tick()
      }
      fetched.length = 0
      session.prefetchChapter(1)
      await tick()
      expect(session.state.error).toBeNull()
      session.setPaged(false)
      port.anchors = [{ index: from, start: 0, height: 1200 }]
      port.sentinel = 1000
      session.afterRender()
      session.feedViewport(true)
      await tick()
      expect(session.state.error?.message).toContain('第 1 章拉取失败')
      session.afterRender()
      session.feedViewport(true)
      await tick()
      expect(fetched).toEqual([1, 1])
      options.failChapter = -1
      session.retry()
      await tick()
      expect(session.state.chapters[1]).toEqual(text(1))
      expect(session.state.error).toBeNull()
    },
  )

  it('切回滚动后才完成的前页预取保留正文位置，不把上页当成新的在读章', async () => {
    const prev = deferred<string>()
    const h = makeSession({
      shelf: [shelfBook({ chapterIndex: 1, offsetRatio: 0.42, updatedAt: 3 })],
      chapters: { 0: prev.promise },
    })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.prefetchChapter(0)
    h.port.anchors = [{ index: 1, start: 0, height: 1000 }]
    h.port.height = 320
    h.session.setPaged(false)
    h.session.scrollToSavedPosition()
    const before = h.port.top
    prev.resolve('第一页')
    await vi.waitFor(() => expect(h.session.state.chapters[0]).not.toBeNull())
    h.port.anchors = [
      { index: 0, start: 0, height: 1200 },
      { index: 1, start: 1250, height: 1000 },
    ]
    h.session.afterRender()
    expect(h.port.top).toBe(before + 1250)
    h.session.feedViewport()
    expect(h.session.currentPosition).toEqual({ chapterIndex: 1, offsetRatio: 0.42 })
    expect(h.saves).toEqual([])
  })

  it('切回滚动时按页内比例摆 scrollTop', async () => {
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 1, offsetRatio: 0.5, updatedAt: 0 })] })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1000 },
    ]
    h.session.setPaged(false)
    h.session.scrollToSavedPosition()
    expect(h.port.top).toBe(1500)
  })

  it('同章 requestJump 不动页内进度：目录锚点不能把存档改回章首', async () => {
    const h = makeSession({ shelf: [shelfBook({ chapterIndex: 0, offsetRatio: 0.6, updatedAt: 0 })] })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.requestJump(0)
    expect(h.session.currentPosition).toEqual({ chapterIndex: 0, offsetRatio: 0.6 })
    expect(h.saves).toEqual([])
  })

  it('翻页期裁掉前方章节不得攒滚动补偿，切回滚动后 afterRender 不得误偏 scrollTop', async () => {
    const many: ChapterEntry[] = Array.from({ length: 10 }, (_, i) => ({
      name: `第${i + 1}章`,
      url: `https://s.com/c/${i}`,
    }))
    const port = fakePort({ scrollH: 10_000 })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => text(i),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    session.setPaged(true)
    await session.open('src', 'b')
    port.anchors = many.map((_, i) => ({ index: i, start: i * 1000, height: 1000 }))
    // 跨过 KEEP_BEHIND（6）章：在翻页模式下触发 pruneToViewport 裁掉第 0、1 章
    for (let idx = 1; idx <= 8; idx++) {
      session.requestJump(idx)
      await new Promise((r) => setTimeout(r, 0))
    }
    session.setPaged(false)
    session.scrollToSavedPosition()
    expect(port.top).toBe(8000)
    session.afterRender()
    expect(port.top).toBe(8000)
  })

  it('前向保留上界：超出 KEEP_AHEAD 且不可视的已载章被裁，可视章不裁', async () => {
    const many: ChapterEntry[] = Array.from({ length: 20 }, (_, i) => ({
      name: `第${i + 1}章`,
      url: `https://s.com/c/${i}`,
    }))
    const port = fakePort({ scrollH: 100_000 })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => text(i),
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    await session.open('src', 'b')
    for (let i = 1; i <= 12; i++) await session.load(i)
    expect(session.state.chapters[12]).not.toBeNull()
    await session.load(13)
    expect(session.state.chapters[13], '上界外且不可视 → 裁掉').toBeNull()
    // 同一章若正被视口覆盖，不能被保留上界抽走
    port.top = 0
    port.height = 1000
    port.anchors = [{ index: 13, start: 0, height: 1000 }]
    await session.load(13)
    expect(session.state.chapters[13], '可视章不受保留上界影响').not.toBeNull()
  })

  it('预取受保留上界约束；视口章前进后上界随之前移，不会永久卡住', async () => {
    const many: ChapterEntry[] = Array.from({ length: 20 }, (_, i) => ({
      name: `第${i + 1}章`,
      url: `https://s.com/c/${i}`,
    }))
    const fetched: number[] = []
    const port = fakePort({ scrollH: 100_000 })
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: many, items: planarNavigation(many) }),
        fetchChapter: async (_s, _b, i) => {
          fetched.push(i)
          return text(i)
        },
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
      5,
    )
    await session.open('src', 'b')
    for (let i = 1; i <= 12; i++) await session.load(i)
    port.sentinel = 0
    session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(fetched, '视口章 0 的上界是 12，不应预取 13').not.toContain(13)
    session.reportPosition(1, 0)
    session.afterRender()
    await vi.waitFor(() => expect(session.state.chapters[13]).not.toBeNull())
    expect(fetched).toContain(13)
  })

  it('翻页模式载章失败只清在途槽，不拿旧滚动锚点重记位置', async () => {
    const h = makeSession({ failChapter: 1 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.port.anchors = [{ index: 0, start: 0, height: 1000 }]
    h.session.requestJump(1)
    await new Promise((r) => setTimeout(r, 0))
    expect(h.session.currentPosition).toEqual({ chapterIndex: 1, offsetRatio: 0 })
    expect(h.session.state.error).not.toBeNull()
  })

  it('切回滚动时优先按段落锚点落位，并锁定首帧合成视口不让亚像素/短章夹取把章号往回写', async () => {
    const h = makeSession({
      shelf: [shelfBook({ chapterIndex: 2, offsetRatio: 0.4, updatedAt: 0 })],
      topInset: () => 48,
    })
    h.port.scrollH = 3000
    h.port.height = 1000
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000, height: 1500 },
      { index: 2, start: 2500, height: 500 },
    ]
    // 1) 同章段落锚点：按真实段坐标对齐（并向上取整避开亚像素落回上一章）
    h.port.top = 0
    h.port.paragraphOffs.set('2:3', { top: 2680.4, height: 40 })
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    h.session.setPaged(false)
    h.session.scrollToSavedPosition({ chapterIndex: 2, paragraphIndex: 3 })
    // 2680.4 - 48 = 2632.4 → ceil = 2633 → 夹在 maxScroll (2000) 内，首帧 feedViewport 锁住不倒退到第 1 章
    expect(h.port.top).toBe(2000)
    h.session.feedViewport()
    expect(h.session.currentPosition.chapterIndex).toBe(2)

    // 2) 用户真滚到第 1 章区域后，锁定解除并立即正常跟踪章号
    h.port.top = 1200
    h.session.feedViewport()
    expect(h.session.currentPosition.chapterIndex).toBe(1)

    // 3) 跨章/小章首对齐：paragraphIndex=0 且 offsetRatio=0 时向上取整，保证 contentTop >= a.start 不掉章
    h.port.scrollH = 5000
    h.port.anchors = [
      { index: 0, start: 0, height: 1000 },
      { index: 1, start: 1000.6, height: 1200 },
    ]
    h.session.setPaged(true)
    h.session.requestJump(2)
    await new Promise((r) => setTimeout(r, 0))
    h.session.requestJump(1)
    await new Promise((r) => setTimeout(r, 0))
    h.session.setPaged(false)
    h.session.scrollToSavedPosition(null)
    // raw=1000.6 - topInset=48 = 952.6 → ceil = 953，953 + 48 = 1001 >= 1000.6，首帧保持第 1 章
    expect(h.port.top).toBe(953)
    h.session.feedViewport()
    expect(h.session.currentPosition.chapterIndex).toBe(1)
  })

  it('恢复与目录跳章按小数块高向上取整 scrollTop：整数截断与回溯前插不倒退上一章', async () => {
    const h = makeSession({
      shelf: [shelfBook({ chapterIndex: 2, offsetRatio: 0, updatedAt: 0 })],
      topInset: () => 48,
    })
    const origSet = h.port.setScrollTop.bind(h.port)
    // 模拟真实 Chromium 对小数 scrollTop 向下截断为整数的行为
    h.port.setScrollTop = (px: number) => {
      origSet(Math.floor(px))
    }
    h.port.scrollH = 6000
    h.port.height = 800
    h.port.anchors = [{ index: 2, start: 88.390625, height: 1974.390625 }]

    await h.session.open('src', 'https://s.com/book/1')
    expect(h.port.top).toBe(41)
    expect(h.session.state.currentChapter).toBe(2)

    // 视口首次测量触发第 1 章回溯前插，待章块提交 DOM 后再运行 afterRender 补偿 scrollTop
    h.session.afterRender()
    await new Promise((r) => setTimeout(r, 0))
    expect(h.fetched).toContain(1)
    h.port.anchors = [
      { index: 1, start: 88.390625, height: 1974.390625 },
      { index: 2, start: 2110.78125, height: 1974.390625 },
    ]
    h.session.afterRender()
    h.session.feedViewport()
    expect(h.port.top).toBe(2064)
    expect(h.session.state.currentChapter).toBe(2)

    // 目录直达前跳到已载窗口外/边缘章节，小数偏移同样向上取整，不掉回前一章
    h.port.anchors = [
      { index: 0, start: 88.390625, height: 1974.390625 },
      { index: 1, start: 2110.78125, height: 1974.390625 },
      { index: 2, start: 4133.171875, height: 1974.390625 },
    ]
    h.port.top = 0
    h.port.chapterOff = 4133.171875
    h.session.requestJump(2)
    await new Promise((r) => setTimeout(r, 0))
    h.session.afterRender()
    h.session.feedViewport()
    expect(h.port.top).toBe(4086)
    expect(h.session.state.currentChapter).toBe(2)
  })

  it('翻页态跳过排版前采点，applyTypesetRelocation 与 settleReveal 按小数偏移向上取整', async () => {
    const h = makeSession({ topInset: () => 48 })
    h.port.height = 800
    h.port.scrollH = 5000
    h.port.anchors = [{ index: 0, start: 0, height: 2000 }]
    h.port.node = { index: 0, nodeId: 'pidx:0', offsetWithinNode: 0 }
    h.port.targetOffs.set('pidx:0', 100.2)

    // 1) 翻页模式下 setPref 不采纵向 DOM 节点
    h.session.setPaged(true)
    await h.session.open('src', 'https://s.com/book/1')
    const readsBefore = h.port.nodeReads
    try {
      setPref({ fontSize: 20 })
      expect(h.port.nodeReads).toBe(readsBefore)
    } finally {
      setPref({ ...DEFAULT_PREFS })
    }

    // 2) 滚动模式下 applyTypesetRelocation 向上取整（且不低于 0）
    h.session.setPaged(false)
    h.port.top = 0
    try {
      setPref({ fontSize: 22 })
      h.session.applyTypesetRelocation()
      expect(h.port.top).toBe(53) // Math.ceil(0 + 100.2 + 0 - 48) = 53
    } finally {
      setPref({ ...DEFAULT_PREFS })
    }

    // 3) settleReveal 小数偏移向上取整
    h.port.top = 100
    h.port.paragraphOffs.set('0:1', { top: 200.2, height: 40 })
    h.session.reveal({ index: 0, paragraphIndex: 1 }, { mode: 'locate', write: false, bottomInset: 0 })
    h.session.afterRender()
    expect(h.port.top).toBe(253) // Math.ceil(100 + (200.2 - 48)) = 253
  })
})

describe('ReaderSession 预取抢占：慢源预取不挡显式跳章', () => {
  it.each(['翻页', '滚动'])('%s预取卡住时显式跳到别的章立即起载，被抢占预取迟到的回包不覆盖现场', async (mode) => {
    const slow = deferred<ChapterContent>()
    const fetched: number[] = []
    let aborted = false
    const port = fakePort()
    const session = new ReaderSession(
      {
        fetchNavigation: async () => ({ chapters: toc, items: planarNavigation(toc) }),
        fetchChapter: (_s, _b, i, signal) => {
          fetched.push(i)
          if (i === 1) {
            signal?.addEventListener('abort', () => {
              aborted = true
            })
            return slow.promise
          }
          return Promise.resolve(text(i))
        },
        fetchShelf: async () => [],
        saveProgress: () => {},
        saveTotalChapters: () => {},
        afterFrames: (cb) => cb(),
      },
      port,
    )
    await session.open('src', 'https://s.com/book/1')
    if (mode === '翻页') {
      session.setPaged(true)
      session.prefetchChapter(1)
    } else {
      port.sentinel = 1000
      session.afterRender()
    }
    expect(session.state.loadingIdx).toBe(1)
    session.requestJump(2) // 显式跳到别的章：抢占预取，不被慢源卡住
    await vi.waitFor(() => expect(session.state.chapters[2]).toEqual(text(2)))
    expect(session.state.currentChapter).toBe(2)
    expect(session.state.loadingIdx).toBeNull()
    expect(aborted, '被抢占的预取请求随 signal 中止').toBe(true)
    slow.resolve(text(1)) // 被抢占的旧回包迟到（模拟忽略 signal 的源）
    await new Promise((r) => setTimeout(r, 0))
    expect(session.state.chapters[1]).toBeNull()
    expect(session.state.chapters[2]).toEqual(text(2))
    expect(session.state.loadingIdx).toBeNull()
    expect(fetched).toEqual([0, 1, 2])
    expect(aborted).toBe(true)
  })
})
