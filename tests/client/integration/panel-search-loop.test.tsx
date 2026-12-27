// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import type { SearchGroup, SearchHit, SearchJobSnapshot } from '@dsh-novel/shared/wire.js'
import { must } from '../../support/fixture.js'
import { deferred } from '../../support/async.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { installHttpBoundary, ok, sseFeed } from './panel-http.js'
import type { FetchCall, HttpBoundary, SseFeed } from './panel-http.js'

/**
 * 面板级集成（只拦网络边界）：书城入口 → 搜索提交 → 后台 job 快照/推送 → 按书归并 + 相关性折叠
 * → 下一轮；一个源未响应不拖垮整轮。
 *
 * 与 `tests/client/search/*` 的分界：那边给 hook 注假 deps；这里渲染整块 `NovelView`，走真实
 * `api.ts`（信封解包）、`job-channel.ts`（SSE 优先 + 轮询兜底）与 `search-view-model.ts` 派生。
 * 推送流由用例自己喂帧：不拿墙钟等轮询节拍，也不依赖真实网络。
 */

const hit = (over: Partial<SearchHit> & { title: string }): SearchHit => ({
  author: null,
  url: `https://s.com/${over.title}`,
  coverUrl: null,
  intro: null,
  lastChapterName: null,
  kind: null,
  wordCount: null,
  ...over,
})

const group = (over: Partial<SearchGroup> & { sourceId: string; sourceName: string }): SearchGroup => ({
  status: 'verified',
  hits: [],
  ...over,
})

const snapshot = (over: Partial<SearchJobSnapshot>): SearchJobSnapshot => {
  const { phase = 'running', finishedAt, error, ...fields } = over
  return {
    id: 'j1',
    keyword: '斗罗',

    cancelled: false,
    total: 3,
    done: 0,
    added: [],
    next: 0,
    startedAt: 0,
    ...fields,
    ...(phase === 'running'
      ? { phase }
      : { phase, finishedAt: finishedAt ?? 2, ...(error === undefined ? {} : { error }) }),
  }
}

/** 三组一轮：两台源给同一本（按书归并），其中一家多给一条疑似无关命中，第三家未响应。 */
const groupsOfRound = (): SearchGroup[] => [
  group({
    sourceId: 's1',
    sourceName: '站点甲',
    hits: [
      hit({ title: '斗罗大陆', author: '唐家三少', lastChapterName: '第一章' }),
      hit({ title: '别的书', author: '路人', url: 'https://s1.com/other' }),
    ],
  }),
  group({
    sourceId: 's2',
    sourceName: '站点乙',
    hits: [
      hit({ title: '斗罗大陆', author: '唐家三少', url: 'https://s2.com/douluo' }),
      hit({ title: '斗罗', author: '唐家三少', url: 'https://s2.com/douluo-0' }),
    ],
  }),
  group({
    sourceId: 's3',
    sourceName: '站点丙',
    error: { code: 'Timeout', message: '站点丙：这一页没回来（超时）' },
  }),
]

let boundary: HttpBoundary
let feeds: SseFeed[]
let submitBodies: Array<Record<string, unknown>>
/** 挂载恢复读面（`GET search/job-status?since=0`）回的快照；null = 服务端连一轮也没有。 */
let statusJob: SearchJobSnapshot | null
let roundSeq: number

function installBoundary(): HttpBoundary {
  feeds = []
  submitBodies = []
  return installHttpBoundary((call) => {
    if (call.path === '/novel-api/shelf' && call.method === 'GET') return ok([])
    if (call.path === '/novel-api/search/job-status' && call.method === 'GET') return ok({ job: statusJob })
    if (call.path === '/novel-api/search/job' && call.method === 'POST') {
      submitBodies.push(call.body)
      roundSeq += 1
      return ok({ jobId: `j${roundSeq}` })
    }
    if (call.path === '/novel-api/search/job-stream' && call.method === 'GET') {
      const feed = sseFeed()
      feeds.push(feed)
      return feed.response
    }
    throw new Error(`未预期的请求：${call.method} ${call.path}`)
  })
}

const submitCalls = (): FetchCall[] => boundary.calls.filter((c) => c.path === '/novel-api/search/job')
const statusCalls = (): FetchCall[] => boundary.calls.filter((c) => c.path === '/novel-api/search/job-status')

/** 按书默认视野的文本：同一书名在逐源档会出现多份，断言书行只认这个容器。 */
function booksText(): string {
  const view = document.querySelector('[data-novel-books]')
  return view === null ? '' : view.textContent
}

/** 进搜索页：书城面板的搜索框提交是本页唯一的用户入口，但本文件直接落路由（入口接线归 wiring-search）。 */
async function openSearch(): Promise<HTMLInputElement> {
  routeStore.set({ route: { name: 'search' } })
  render(createElement(NovelView))
  await waitFor(() => expect(screen.getByPlaceholderText('书名 / 作者')).toBeTruthy())
  return screen.getByPlaceholderText<HTMLInputElement>('书名 / 作者')
}

/** 等一条推送流起来（提交回包 → `begin` → `channel.start`）。 */
async function waitForFeed(): Promise<SseFeed> {
  await waitFor(() => expect(feeds.length).toBeGreaterThan(0))
  return must(feeds.at(-1), '推送流')
}

async function submitKeyword(keyword: string): Promise<void> {
  const input = screen.getByPlaceholderText('书名 / 作者')
  fireEvent.change(input, { target: { value: keyword } })
  fireEvent.click(screen.getByRole('button', { name: '搜索' }))
  await waitFor(() => expect(submitBodies.at(-1)).toMatchObject({ keyword }))
}

beforeEach(() => {
  resetPanelShelf()
  statusJob = null
  roundSeq = 0
  boundary = installBoundary()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

describe('面板级搜索链路（真实 api + job 通道 + 归并派生）', () => {
  it('提交 → 后台 job 推送 → 按书归并/相关性折叠 → 收口读数（失败源与疑似无关都不丢）', async () => {
    await openSearch()
    await submitKeyword('斗罗')
    expect(must(submitCalls()[0], '提交请求').body).toEqual({ keyword: '斗罗' })
    // 挂载恢复读面确实被问过：结果真相在 Node 半的 job 快照里。
    expect(statusCalls().some((c) => c.query.get('since') === '0')).toBe(true)

    const feed = await waitForFeed()
    const [firstGroup] = groupsOfRound()
    act(() => {
      feed.pushJob(snapshot({ id: 'j1', total: 3, done: 1, added: [must(firstGroup, '第一组')], next: 1 }))
    })
    // 边搜边出：进度读「已搜几源」，已到货的源立即进结果。
    const progress = must(document.querySelector('[data-novel-search-progress]'), '进度区')
    await waitFor(() => expect(progress.textContent).toContain('已搜 1/3 家书源'))
    expect(booksText()).toContain('斗罗大陆')

    act(() => {
      feed.pushJob(
        snapshot({
          id: 'j1',
          total: 3,
          done: 3,
          phase: 'done',
          added: groupsOfRound().slice(1),
          next: 3,
        }),
      )
      feed.close()
    })

    // 收口读数：两条轴都在（源数/条数/本数不折叠），失败源单独一笔。
    await waitFor(() => expect(progress.textContent).toContain('本轮搜过 3 家'))
    // 命中数含疑似无关（4 条），默认视野只摆相关那 3 条：两个数分开报，不折叠成一个。
    expect(progress.textContent).toContain('命中 4 条')
    expect(progress.textContent).toContain('并成 2 本')
    expect(progress.textContent).toContain('相关 3 条')
    expect(progress.textContent).toContain('1 家未响应')

    // 按书默认视野：精确档在前；同一本在两个源上来的收成一行、家数按去重后的源计。
    const bookRows = [
      ...must(document.querySelector('[data-novel-books]'), '按书视图').querySelectorAll<HTMLElement>(
        '[data-novel-book]',
      ),
    ]
    expect(bookRows).toHaveLength(2)
    expect(must(bookRows[0], '精确档书行').textContent).toContain('斗罗')
    expect(must(bookRows[1], '多源书行').textContent).toContain('斗罗大陆')
    expect(must(bookRows[1], '多源书行').textContent).toContain('2 家源')

    // 按书展开后，同名结果的两个动作都能靠书源名区分，不必先切到按源视图。
    const toggle = screen.getByRole('button', { name: /斗罗大陆/, expanded: false })
    fireEvent.click(toggle)
    for (const description of ['站点甲', '站点乙']) {
      expect(screen.getByRole('button', { name: '阅读 斗罗大陆', description })).toBeTruthy()
      expect(screen.getByRole('button', { name: /加书架/, description })).toBeTruthy()
    }
    fireEvent.click(toggle)
    expect(screen.queryByRole('button', { name: '阅读 斗罗大陆', description: '站点乙' })).toBeNull()

    // 相关性折叠：疑似无关不出默认视野，但在按源档里可展开（不是删除）。
    expect(screen.getByText('按源看（3 家 · 折叠）')).toBeTruthy()
    expect(screen.getByText(/另有 1 条疑似无关/)).toBeTruthy()
    // 一个源失败不拖垮整轮：失败组仍点名，命中组照常可读。
    expect(screen.getByText(/1 家书源未响应/)).toBeTruthy()
    expect(screen.getByText(/Timeout/)).toBeTruthy()
  })

  it('一个源未响应时，其余源的结果照常上屏（失败只占失败折叠那一格）', async () => {
    await openSearch()
    await submitKeyword('斗罗')
    const feed = await waitForFeed()
    act(() => {
      feed.pushJob(
        snapshot({
          id: 'j1',
          total: 2,
          done: 2,
          phase: 'done',
          added: [
            group({
              sourceId: 's3',
              sourceName: '站点丙',
              error: { code: 'FetchError', message: '站点丙：超时' },
            }),
            group({
              sourceId: 's1',
              sourceName: '站点甲',
              hits: [hit({ title: '斗罗大陆', author: '唐家三少' })],
            }),
          ],
          next: 2,
        }),
      )
      feed.close()
    })

    await waitFor(() => expect(booksText()).toContain('斗罗大陆'))
    const progress = must(document.querySelector('[data-novel-search-progress]'), '进度区')
    await waitFor(() => expect(progress.textContent).toContain('1 家未响应'))
    expect(screen.getByText(/FetchError/)).toBeTruthy()
    // 成功组的读物仍在按书视野里（失败没有把整轮清空）。
    expect(booksText()).toContain('斗罗大陆')
  })

  it('下一轮：再提交即换轮，旧轮的书行不残留', async () => {
    await openSearch()
    await submitKeyword('斗罗')
    const first = await waitForFeed()
    act(() => {
      first.pushJob(
        snapshot({
          id: 'j1',
          total: 1,
          done: 1,
          phase: 'done',
          added: [
            group({ sourceId: 's1', sourceName: '站点甲', hits: [hit({ title: '斗罗大陆', author: '唐家三少' })] }),
          ],
          next: 1,
        }),
      )
      first.close()
    })
    await waitFor(() => expect(booksText()).toContain('斗罗大陆'))

    await submitKeyword('凡人')
    expect(submitBodies).toEqual([{ keyword: '斗罗' }, { keyword: '凡人' }])
    const second = await waitForFeed()
    // 新一轮从 since=0 起读：游标不可跨轮复用（服务端单槽）。
    expect(
      must(boundary.calls.filter((c) => c.path === '/novel-api/search/job-stream').at(-1), '第二轮推送流').query.get(
        'since',
      ),
    ).toBe('0')
    act(() => {
      second.pushJob(
        snapshot({
          id: 'j2',
          keyword: '凡人',
          total: 1,
          done: 1,
          phase: 'done',
          added: [
            group({ sourceId: 's1', sourceName: '站点甲', hits: [hit({ title: '凡人修仙传', author: '忘语' })] }),
          ],
          next: 1,
        }),
      )
      second.close()
    })

    await waitFor(() => expect(booksText()).toContain('凡人修仙传'))
    expect(booksText()).not.toContain('斗罗大陆')
    // 搜索框回填的是新一轮关键词，不是旧轮。
    expect(screen.getByPlaceholderText<HTMLInputElement>('书名 / 作者').value).toBe('凡人')
  })

  it.each(['先回 A', '先回 B', '返回书架', '新搜索'])('搜索页点击阅读后只接受最新的导航意图（%s）', async (order) => {
    const hits = [hit({ title: '斗罗A' }), hit({ title: '斗罗B' })]
    const books = hits.map(({ title, url }) => shelfEntry({ title, bookKey: must(url, '书地址'), totalChapters: 1 }))
    const job = snapshot({
      phase: 'done',
      total: 1,
      done: 1,
      added: [group({ sourceId: 's1', sourceName: '站点甲', hits })],
      next: 1,
    })
    const a = deferred<undefined>()
    const b = deferred<undefined>()
    const saved: string[] = []
    installHttpBoundary(async ({ path, method, body }) => {
      if (path.endsWith('/search/job')) return ok({ jobId: 'j2' })
      if (path.endsWith('/search/job-stream')) {
        const feed = sseFeed()
        feed.pushJob({ ...job, keyword: '新书', id: 'j2', added: [], next: 0 })
        return feed.response
      }
      if (path.endsWith('/search/job-status')) return ok({ job })
      if (path.endsWith('/shelf')) return ok(books.filter((book) => saved.includes(book.title)))
      if (method === 'PUT' && path.includes('/shelf/')) {
        const book = must(
          books.find((row) => row.title === body.title),
          '入架书目',
        )
        await (book.title === '斗罗A' ? a : b).promise
        saved.push(book.title)
        return ok(book)
      }
      if (path.endsWith('/navigation')) return ok({ chapters: [{ name: '第一章', url: 'u' }], items: [] })
      if (path.endsWith('/chapter')) return ok({ kind: 'text', text: '正文' })
      throw new Error(path)
    })
    await openSearch()
    const read = async (title: string): Promise<void> => {
      fireEvent.click(await screen.findByRole('button', { name: new RegExp(title), expanded: false }))
      fireEvent.click(screen.getByRole('button', { name: `阅读 ${title}`, description: '站点甲' }))
    }
    await read('斗罗A')
    if (order === '新搜索') {
      fireEvent.change(screen.getByPlaceholderText('书名 / 作者'), { target: { value: '新书' } })
      fireEvent.click(screen.getByRole('button', { name: '搜索' }))
      await waitFor(() => expect(screen.queryByText('斗罗B')).toBeNull())
      await act(async () => a.resolve(undefined))
      expect(saved).toEqual(['斗罗A'])
      expect(routeStore.get().route.name).toBe('search')
      return
    }
    if (order === '返回书架') {
      fireEvent.click(screen.getByRole('button', { name: '书架' }))
      await screen.findByText(/书架空空/)
      await act(async () => a.resolve(undefined))
      expect(routeStore.get().route.name).toBe('shelf')
      expect(saved).toEqual(['斗罗A'])
      expect(await screen.findByRole('button', { name: '阅读 斗罗A' })).toBeTruthy()
      return
    }
    await read('斗罗B')
    if (order === '先回 A') {
      await act(async () => a.resolve(undefined))
      expect(routeStore.get().route.name).toBe('search')
    }
    await act(async () => b.resolve(undefined))
    expect(routeStore.get().route).toMatchObject({ name: 'reader', title: '斗罗B' })
    if (order === '先回 B') await act(async () => a.resolve(undefined))
    expect(routeStore.get().route).toMatchObject({ name: 'reader', title: '斗罗B' })
    expect(saved.sort()).toEqual(['斗罗A', '斗罗B'])
  })

  it('外部移除后回到书架刷新，再进搜索可以重新加架', async () => {
    const row = hit({ title: '斗罗大陆' })
    const book = shelfEntry({ title: row.title, bookKey: must(row.url, '书地址') })
    const job = snapshot({
      phase: 'done',
      total: 1,
      done: 1,
      added: [group({ sourceId: 's1', sourceName: '站点甲', hits: [row] })],
      next: 1,
    })
    let books = [book]
    installHttpBoundary(({ path }) => {
      if (path.endsWith('/shelf')) return ok(books)
      if (path.endsWith('/search/job-status')) return ok({ job })
      throw new Error(path)
    })
    await openSearch()
    const expand = async (): Promise<void> => {
      fireEvent.click(await screen.findByRole('button', { name: /斗罗大陆/, expanded: false }))
    }
    await expand()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '已在书架', description: '站点甲' }).disabled).toBe(
      true,
    )
    books = []
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '书架' }))
    })
    await act(async () => navigate({ name: 'search' }))
    await expand()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /加书架/, description: '站点甲' }).disabled).toBe(
      false,
    )
  })

  it('挂载恢复：搜索页重开只读后台 job 快照，不重打一轮提交', async () => {
    statusJob = snapshot({
      id: 'j9',
      keyword: '斗罗',
      total: 3,
      done: 3,
      phase: 'done',
      added: groupsOfRound(),
      next: 3,
    })

    await openSearch()
    await waitFor(() => expect(booksText()).toContain('斗罗大陆'))
    expect(screen.getByPlaceholderText<HTMLInputElement>('书名 / 作者').value).toBe('斗罗')
    expect(submitCalls()).toHaveLength(0) // 恢复不提交：真相在服务端，重打会白搜一轮
    expect(feeds).toHaveLength(0) // 已终态：不白占一条推送连接
    // 结果读数来自快照（逐源档与按书档都建起来了）。
    expect(booksText()).toContain('2 家源')
  })
})
