// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { ShelfView } from '../../../packages/client/src/shelf/views/ShelfView.js'
import { loadPanelShelf, panelShelf, resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { CopyProvider, enTranslate } from '../../../packages/client/src/copy/index.js'
import { resetSearchSurface, searchSurface } from '../../../packages/client/src/search/search-surface.js'
import type { SearchRoundBrief } from '../../../packages/client/src/search/search-surface.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { ROUTES } from '@dsh-novel/shared/wire.js'
import type { ShelfEntry } from '@dsh-novel/shared/wire.js'
import { makeCoreDeps } from '../fake-deps.js'
import type { FakeViewDeps } from '../fake-deps.js'
import { pick } from '../../support/fixture.js'
import { deferred } from '../../support/async.js'

/** 书架视图（ShelfView）的接线钉子：多选批量删除 + 书架头「本轮搜索」条。
 *  两块以前各一个镜像文件（`shelf-batch` / `shelf-search-round`），现在同属一个视图、共用挂载与
 *  现场重置。模型层口径归 `shelf-model.test.ts` / `panel-shelf.test.ts`，本文件只管接线。 */

beforeEach(() => {
  resetPanelShelf()
  resetSearchSurface()
  navigate({ name: 'shelf' })
})

afterEach(() => {
  cleanup()
  resetSearchSurface()
  navigate({ name: 'shelf' })
})

/**
 * 书架多选批量删除的接线测试：一次删一批，不循环发单本 DELETE。
 *
 * 口径（与书源管理 tab 的批量删除同款，词汇也照抄——「已选 N / 清空选择 / 删除所选」）：
 * - 勾选是**现场**：点卡片只切选择，不发任何请求、不进阅读器；
 * - 删除是**一次**批请求（POST shelf/batch-delete，keys 点击时快照），不是循环 DELETE；
 * - 「全选」= 当前筛选下可见的书，不是整架（筛选簇进多选态即让位，故筛选在入场时定格）；
 * - 失败留框内可就地重试（与书架单本删除一致），成功才清选择并退出多选态；
 * - 单本 ✕ 路径一字不动（`wiring-shelf` 的那批钉子继续管它）。
 */

const entry = (over: Partial<ShelfEntry> & { bookKey: string }): ShelfEntry => ({
  sourceId: 's1',
  title: over.bookKey,
  addedAt: 1,
  sourceName: '源一',
  progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 1 },
  ...over,
})

/** 在读（有实质进度）/ 未读 / 本地，三种都进用例：全选与批量文案的判别样本 */
const A = entry({ bookKey: 'k-a', title: '斗罗', progress: { chapterIndex: 3, offsetRatio: 0, updatedAt: 1 } })
const B = entry({ bookKey: 'k-b', title: '剑来', sourceId: 's2', sourceName: '源二' })
const L = entry({ bookKey: 'local:u1', title: '本地书', sourceId: '__local__', sourceName: null })

async function mount(books: ShelfEntry[], apiSend?: unknown): Promise<FakeViewDeps> {
  const deps = makeCoreDeps({ apiGet: vi.fn(async () => books), ...(apiSend === undefined ? {} : { apiSend }) })
  render(createElement(ShelfView, { deps }))
  await waitFor(() => expect(screen.getByText(pick(books, 0).title)).toBeTruthy())
  return deps
}

const selbar = (): HTMLElement => {
  const bar = document.querySelector<HTMLElement>('[data-novel-selbar]')
  expect(bar, '批量条未出现').not.toBeNull()
  return bar as HTMLElement
}
const barButton = (label: string): HTMLElement => {
  const btn = [...selbar().querySelectorAll('button')].find((b) => b.textContent.trim() === label)
  expect(btn, `批量条上没有「${label}」`).toBeDefined()
  return btn as HTMLElement
}
/** 卡片主钮按书名取（多选态它的 aria-label 换成「选择/取消选择《书名》」） */
const card = (title: string): HTMLElement => {
  const el = [...document.querySelectorAll<HTMLElement>('.novel-card')].find((c) => c.textContent.includes(title))
  expect(el, `卡片「${title}」不在场`).toBeDefined()
  return el as HTMLElement
}
const enterSelect = (): void => {
  fireEvent.click(screen.getByText('选择'))
}

/** 单本 ✕（多本书时不止一个，取第一张卡片的） */
const firstX = (): HTMLElement => pick(screen.getAllByTitle('删除本书'), 0)

describe('书架多选态：进态与勾选只动现场，不发请求', () => {
  it('「选择」进多选态：批量条在场、单本 ✕ 与引导卡让位；「退出」零请求回到常态', async () => {
    const deps = await mount([A, B])
    expect(firstX()).toBeTruthy()
    expect(screen.getByText('导入本地书籍')).toBeTruthy()

    enterSelect()
    expect(selbar()).toBeTruthy()
    expect(screen.getByText('已选 0')).toBeTruthy()
    // 同一职责不留第二个入口：多选态里单本 ✕ 与导入引导卡都退场
    expect(screen.queryByTitle('删除本书')).toBeNull()
    expect(screen.queryByText('导入本地书籍')).toBeNull()

    fireEvent.click(barButton('退出'))
    expect(document.querySelector('[data-novel-selbar]')).toBeNull()
    expect(firstX()).toBeTruthy()
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('点卡片 = 勾选/取消勾选：不进阅读器、零请求，aria-pressed 如实', async () => {
    const deps = await mount([A, B])
    routeStore.set({ route: { name: 'shelf' } })
    enterSelect()

    fireEvent.click(card('斗罗'))
    expect(screen.getByText('已选 1')).toBeTruthy()
    expect(card('斗罗').getAttribute('aria-pressed')).toBe('true')
    expect(card('斗罗').getAttribute('aria-label')).toBe('取消选择《斗罗》')
    expect(routeStore.get().route.name).toBe('shelf') // 点卡片不跳阅读器

    fireEvent.click(card('斗罗'))
    expect(screen.getByText('已选 0')).toBeTruthy()
    expect(card('斗罗').getAttribute('aria-pressed')).toBe('false')
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('「全选」只认当前筛选可见的书；「清空选择」清零', async () => {
    await mount([A, B, L])
    fireEvent.click(screen.getByText('在读')) // 筛选：只有 A 有实质进度
    enterSelect()
    // 筛选簇在多选态让位（筛选在入场时定格——全选的口径才有唯一答案）
    expect(screen.queryByText('在读')).toBeNull()

    fireEvent.click(barButton('全选'))
    expect(screen.getByText('已选 1')).toBeTruthy()
    fireEvent.click(barButton('清空选择'))
    expect(screen.getByText('已选 0')).toBeTruthy()
  })

  it('「全部」筛选下全选 = 整架（含本地书）', async () => {
    await mount([A, B, L])
    enterSelect()
    fireEvent.click(barButton('全选'))
    expect(screen.getByText('已选 3')).toBeTruthy()
  })
})

describe('删除所选：一次批请求 + 模态口径 + 失败留框内', () => {
  it.each(['单删', '批删'])('%s在面板重开后才成功，不作废新面板挂起的书架读取', async (mode) => {
    const removal = deferred<{ removed: number }>()
    const deps = await mount([A, B, L], vi.fn().mockReturnValue(removal.promise))
    if (mode === '批删') {
      enterSelect()
      fireEvent.click(screen.getByRole('button', { name: '选择《斗罗》' }))
      fireEvent.click(screen.getByRole('button', { name: '选择《本地书》' }))
      fireEvent.click(barButton('删除所选'))
    } else fireEvent.click(firstX())
    fireEvent.click(screen.getByText('确认删除'))
    expect(deps.apiSend).toHaveBeenCalledTimes(1)
    cleanup()
    resetPanelShelf()
    const list = deferred<ShelfEntry[]>()
    const refresh = loadPanelShelf({ apiGet: () => list.promise, describeError: String })
    await act(async () => removal.resolve({ removed: mode === '批删' ? 2 : 1 }))
    list.resolve([B])
    expect(await refresh).toBe('ok')
    expect(panelShelf.get().books).toEqual([B])
    expect([...panelShelf.get().landed]).toEqual([B.bookKey])
  })

  it('切到同一面板的其他标签后，已发出的删除仍会清理书架和落架账', async () => {
    const removal = deferred<{ removed: number }>()
    await mount([A, B], vi.fn().mockReturnValue(removal.promise))
    fireEvent.click(firstX())
    fireEvent.click(screen.getByText('确认删除'))
    cleanup()
    await act(async () => removal.resolve({ removed: 1 }))
    expect(panelShelf.get().books).toEqual([B])
    expect([...panelShelf.get().landed]).toEqual([B.bookKey])
  })

  it('模态点名本数 → 恰一次 POST shelf/batch-delete（keys = 点击时快照）→ 成功清选择并退出多选态', async () => {
    const apiSend = vi.fn(async () => ({ removed: 2 }))
    const deps = await mount([A, B, L], apiSend)
    enterSelect()
    fireEvent.click(card('斗罗'))
    fireEvent.click(card('剑来'))

    fireEvent.click(barButton('删除所选'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(screen.getByText('删除选中的 2 本书？')).toBeTruthy()
    expect(screen.getByText('将从书架移除，阅读进度记录一并删除。')).toBeTruthy()

    fireEvent.click(screen.getByText('确认删除'))
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))
    expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.shelfBatchDelete, { keys: ['k-a', 'k-b'] })
    // 成功：被删的两张卡片消失、未点名的本地书还在、选择清零并退出多选态
    await waitFor(() => expect(screen.queryByText('斗罗')).toBeNull())
    expect(screen.queryByText('剑来')).toBeNull()
    expect(screen.getByText('本地书')).toBeTruthy()
    expect(document.querySelector('[data-novel-selbar]')).toBeNull()
    expect(firstX()).toBeTruthy()
  })

  it('含本地书 → 模态点名副本连删与原始文件不受影响', async () => {
    await mount([A, L])
    enterSelect()
    fireEvent.click(card('斗罗'))
    fireEvent.click(card('本地书'))
    fireEvent.click(barButton('删除所选'))
    expect(screen.getByText('删除选中的 2 本书？')).toBeTruthy()
    expect(screen.getByText(/1 本为本地书/)).toBeTruthy()
    expect(screen.getByText(/原始文件不受影响/)).toBeTruthy()
  })

  it('批量失败 → 留在框内可就地重试；卡片与选择都保留', async () => {
    const apiSend = vi.fn().mockRejectedValueOnce(new Error('删不动')).mockResolvedValueOnce({ removed: 2 })
    const deps = await mount([A, B], apiSend)
    enterSelect()
    fireEvent.click(card('斗罗'))
    fireEvent.click(card('剑来'))
    fireEvent.click(barButton('删除所选'))
    fireEvent.click(screen.getByText('确认删除'))

    await waitFor(() => expect(screen.getByText(/删除失败/)).toBeTruthy())
    expect(deps.apiSend).toHaveBeenCalledTimes(1)
    expect(screen.getByText('斗罗')).toBeTruthy() // 失败不清卡片
    expect(screen.getByRole('dialog')).toBeTruthy() // 也不收模态

    fireEvent.click(screen.getByText('确认删除')) // 就地重试
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText('斗罗')).toBeNull())
    expect(document.querySelector('[data-novel-selbar]')).toBeNull()
  })

  it('Esc 取消批量确认 → 零请求，选择与多选态都留着（现场不清）', async () => {
    const deps = await mount([A, B])
    enterSelect()
    fireEvent.click(card('斗罗'))
    fireEvent.click(card('剑来'))
    fireEvent.click(barButton('删除所选'))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(deps.apiSend).not.toHaveBeenCalled()
    expect(screen.getByText('已选 2')).toBeTruthy()
    expect(screen.getByText('斗罗')).toBeTruthy()
  })

  it('单本 ✕ 仍走单删路由且不弹批量文案（两条入口各自的路径不串）', async () => {
    const deps = await mount([A, B])
    fireEvent.click(firstX())
    expect(screen.getByText('删除《斗罗》？')).toBeTruthy()
    fireEvent.click(screen.getByText('确认删除'))
    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))
    expect((pick(pick(deps.apiSend.mock.calls, 0), 0) as { method: string }).method).toBe('DELETE')
    expect((pick(pick(deps.apiSend.mock.calls, 0), 0) as { path: string }).path).toContain('shelf/')
  })
})

describe('英文渲染：书架', () => {
  it('多选入口、批量条与导入入口走 en 字典', async () => {
    const deps = makeCoreDeps({ apiGet: vi.fn(async () => [A, B]) })
    render(
      <CopyProvider value={enTranslate}>
        <ShelfView deps={deps} />
      </CopyProvider>,
    )
    await waitFor(() => expect(screen.getByText('Select')).toBeTruthy())
    expect(screen.getByText('Import local books')).toBeTruthy()

    fireEvent.click(screen.getByText('Select'))
    const bar = selbar()
    expect(within(bar).getByText('0 selected')).toBeTruthy()
    expect(within(bar).getByText('Select all')).toBeTruthy()
    expect(within(bar).getByText('Clear selection')).toBeTruthy()
    expect(within(bar).getByText('Delete selected')).toBeTruthy()
    expect(within(bar).getByText('Done')).toBeTruthy()
  })

  it('空态标题与提示对齐中文口径', async () => {
    const deps = makeCoreDeps({ apiGet: vi.fn(async () => []) })
    render(
      <CopyProvider value={enTranslate}>
        <ShelfView deps={deps} />
      </CopyProvider>,
    )
    await waitFor(() =>
      expect(screen.getByText('Your shelf is empty — search for a book above to start reading')).toBeTruthy(),
    )
    expect(screen.getByText('Book sources are imported under Novel → Sources.')).toBeTruthy()
  })
})

/**
 * 书架头上的「本轮搜索」条：退出搜索页之后**回到那一轮**的唯一入口。
 *
 * 病根形态：搜索一轮跑在 Node 半，而搜索页是 `route` 里的沉浸流、没有 tab、没有 URL——退出后
 * 包里再没有任何入口回得去，重进书架的搜索框又只会**提交新一轮**（服务端单槽：新提交即替换旧轮），
 * 于是「回去」被实现成「重打一遍、已搜出的结果作废」。
 *
 * 分工（一处事实一个家）：**还在跑**的那一档归常驻状态层的搜索泳道（任何界面都看得见、停得掉），
 * 这里只管**终态**（已搜完 / 已停止 / 中断）的那一轮：「结果还在服务端，点一下回得去」。
 * 关闭是**按轮次 id** 认的现场：换一轮就重新出现，不靠布尔位。
 */

const round = (over: Partial<SearchRoundBrief> = {}): SearchRoundBrief => ({
  id: 'j1',
  keyword: '斗罗',
  phase: 'done',
  cancelled: false,
  done: 3,
  total: 5,
  ...over,
})

/** 镜像的写者生产上只有一个（常驻状态层的轮询）；书架条是纯读者，用例直接喂镜像。 */
const feed = (r: SearchRoundBrief | null, dismissed: string | null = null): void => {
  searchSurface.set({ round: r, stale: false, dismissed })
}

const bar = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-novel-search-round]')

async function mountShelf(): Promise<void> {
  const deps = makeCoreDeps({ apiGet: vi.fn(async () => []) })
  render(createElement(ShelfView, { deps }))
  await waitFor(() => expect(screen.getByText('书架空空——上方搜一本书开始阅读')).toBeTruthy())
}

describe('书架头「本轮搜索」条：终态可回看', () => {
  it('已搜完的一轮 → 条上有关键词与答复读数，点「回到本轮」回搜索页且不带 keyword', async () => {
    feed(round())
    await mountShelf()
    const el = bar()
    expect(el, '书架头少了「本轮搜索」那条——退出搜索页之后就没有入口回去了').not.toBeNull()
    expect(el?.textContent).toContain('斗罗')
    expect(el?.textContent).toContain('3/5')
    fireEvent.click(screen.getByRole('button', { name: '回到本轮' }))
    expect(routeStore.get().route, '带 keyword 会把这一轮顶掉（服务端单槽：新提交即替换）').toEqual({ name: 'search' })
  })

  it('已停止的一轮 → 说「已停止」，不冒充「已搜完」', async () => {
    feed(round({ phase: 'failed', cancelled: true }))
    await mountShelf()
    expect(bar()?.textContent).toContain('已停止')
    expect(bar()?.textContent).not.toContain('已搜完')
  })

  it('中断的一轮 → 说「中断」，并报已有几家结果可回看', async () => {
    feed(round({ phase: 'failed', cancelled: false, done: 2 }))
    await mountShelf()
    expect(bar()?.textContent).toContain('中断')
    expect(bar()?.textContent).toContain('2')
    expect(bar()?.textContent).not.toContain('已搜完')
  })

  it('还在跑的一轮不在这里摆（那一档归常驻泳道：任何界面都看得见、停得掉）', async () => {
    feed(round({ phase: 'running', done: 1 }))
    await mountShelf()
    expect(bar(), '同一份读数摆两处，用户会以为有两条搜索').toBeNull()
  })

  it('关闭 → 只关这一轮：换一轮（新 id）就重新出现', async () => {
    feed(round())
    const first = render(createElement(ShelfView, { deps: makeCoreDeps({ apiGet: vi.fn(async () => []) }) }))
    await waitFor(() => expect(bar()).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '关闭「本轮搜索」提示' }))
    expect(bar(), '点了关闭还赖着').toBeNull()
    expect(searchSurface.get().dismissed, '关闭要记成那一轮的 id').toBe('j1')

    // 下一轮：同一个组件树上换镜像，条重新出现（不是永久关掉这一族提示）
    feed(round({ id: 'j2', keyword: '剑来' }))
    await waitFor(() => expect(bar()?.textContent).toContain('剑来'))
    first.unmount()
  })

  it('关闭后读数仍在镜像里：条只是不摆，不抹掉服务端那一轮', async () => {
    feed(round(), 'j1')
    await mountShelf()
    expect(bar()).toBeNull()
    expect(searchSurface.get().round?.id, '关闭提示 ≠ 删掉这一轮').toBe('j1')
  })
})
