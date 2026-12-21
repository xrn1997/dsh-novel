// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { cityStore, navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import type { ExploreSnapshot, ExploreSources, ShelfEntry } from '@dsh-novel/shared/wire.js'

/**
 * 面板级集成（只拦网络边界）：书城浏览 → 书籍详情 → 加入书架 → 书架可见。渲染整块 `NovelView`，
 * 书城这一路走真实的 `useExploreJob`（提交一轮 → SSE 推终态帧）与真实 `api.ts`；书架那一路走
 * 真实 `ShelfView` 读面。第二条用例钉读面失败：分类入口读不到时只报失败，不落成「还没有书源」
 * 的假空态。
 *
 * 断言面是屏幕可见结果：分类标题、书卡、详情浮层、书架上的书名。
 */

const ok = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** 写体 → JSON：本仓客户端只发字符串 body；其它形态如实当没有（假服务端不为用例造不出的形状作保）。 */
const bodyOf = (init?: RequestInit): unknown => {
  const raw: unknown = init?.body
  return typeof raw === 'string' ? JSON.parse(raw) : undefined
}

const kinds: ExploreSources = {
  sources: [
    {
      id: 's1',
      name: '半夏小说',
      groups: ['通常书源'],
      status: 'unverified',
      kinds: ['现代情感', '穿越重生'],
    },
  ],
}

const bookOf = (bookUrl: string, name: string): ShelfEntry => ({
  sourceId: 's1',
  bookKey: bookUrl,
  title: name,
  author: '青衫客',
  sourceName: '半夏小说',
  progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 0 },
  addedAt: 0,
})

/** 假服务端：分类轮次（提交后立刻跑完）+ 书架（PUT 落架、GET 回列表）。 */
interface CityServer {
  round: ExploreSnapshot | null
  shelf: ShelfEntry[]
  submitted: Array<{ sourceId: string; kind: string }>
  shelfWrites: Array<{ bookKey: string; body: Record<string, unknown> }>
}

function installServer(options: { kindsFailure?: string } = {}): CityServer {
  const server: CityServer = { round: null, shelf: [], submitted: [], shelfWrites: [] }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = urlOf(input)
    const method = init?.method ?? 'GET'
    const path = new URL(url, 'http://novel.test').pathname.replace('/novel-api/', '')
    const body = bodyOf(init)

    if (path === 'explore/kinds' && method === 'GET') {
      if (options.kindsFailure !== undefined) {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'ReadFailed', message: options.kindsFailure } }),
          {
            status: 500,
            headers: { 'content-type': 'application/json' },
          },
        )
      }
      return ok(kinds)
    }
    if (path === 'explore/list/job-status' && method === 'GET') return ok({ job: server.round })
    if (path === 'explore/list/job-stream' && method === 'GET') {
      // SSE 首帧就是终态快照：真实 `apiEventStream` 解帧后整轮落定，通道自己收手。
      return new Response(`data: ${JSON.stringify({ job: server.round })}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }
    if (path === 'explore/list' && method === 'POST') {
      const record = asRecord(body)
      const sourceId = String(record.sourceId)
      const kind = String(record.kind)
      server.submitted.push({ sourceId, kind })
      server.round = {
        id: 'e1',
        batch: 1,
        sourceId,
        sourceName: '半夏小说',
        kind,
        phase: 'done',
        finishedAt: 2,
        cancelled: false,
        page: 1,
        hasMore: false,
        startedAt: 0,
        books: [
          {
            name: '剑起长安',
            author: '青衫客',
            bookUrl: 'https://a/1',
            coverUrl: null,
            kind: '现代情感',
            lastChapter: '第 412 章',
            intro: null,
            wordCount: null,
          },
        ],
      }
      return ok({ jobId: 'e1' })
    }
    if (path === 'shelf' && method === 'GET') return ok(server.shelf)
    if (path.startsWith('shelf/') && method === 'PUT') {
      const bookKey = decodeURIComponent(path.slice('shelf/'.length))
      const record = asRecord(body)
      server.shelfWrites.push({ bookKey, body: record })
      const entry = bookOf(bookKey, String(record.title))
      server.shelf = [entry]
      return ok(entry)
    }
    // 详情浮层挂载时恢复读搜索面：本文件不发起跨源搜索，如实回「没有轮次」。
    if (path === 'search/job-status' && method === 'GET') return ok({ job: null })
    throw new Error(`未预期的请求：${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return server
}

beforeEach(() => {
  resetPanelShelf()
  cityStore.set({ sourceId: null, kind: null })
  routeStore.set({ route: { name: 'city' } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  cityStore.set({ sourceId: null, kind: null })
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

describe('面板级书城链路（真实 api 层 + fetch 边界）', () => {
  it('书城浏览 → 详情 → 加入书架 → 书架可见', async () => {
    const server = installServer()
    render(createElement(NovelView))

    // ① 进入书城：默认落到第一个源的第一类，分类标题与这一类的书都在屏幕上
    expect(await screen.findByRole('heading', { name: '现代情感' })).toBeTruthy()
    const card = await screen.findByRole('button', { name: '查看这本书：剑起长安' })
    expect(server.submitted).toEqual([{ sourceId: 's1', kind: '现代情感' }])

    // ② 点开书籍详情：本源那一行给出「加入书架」
    fireEvent.click(card)
    expect(await screen.findByRole('button', { name: '加入书架' })).toBeTruthy()

    // ③ 加入书架：走真实 PUT 写口，书目字段由 pickShelfMeta 收口
    fireEvent.click(screen.getByRole('button', { name: '加入书架' }))
    await waitFor(() => expect(server.shelfWrites).toHaveLength(1))
    expect(server.shelfWrites[0]).toMatchObject({
      bookKey: 'https://a/1',
      body: { sourceId: 's1', title: '剑起长安' },
    })

    // ④ 回到书架：服务端列表（GET 读面）里有这本书，屏幕上看得见
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    await waitFor(() => expect(screen.getByText('剑起长安')).toBeTruthy())
  })

  it('分类入口读面失败：只出错误横幅，不摆「还没有书源提供分类浏览」的假空态', async () => {
    installServer({ kindsFailure: 'boom' })
    render(createElement(NovelView))

    await screen.findByText(/分类入口读取失败：boom/)
    expect(screen.queryByText(/还没有书源提供分类浏览/)).toBeNull() // 读失败 ≠ 零源
    expect(screen.getByLabelText('搜索书源')).toBeTruthy() // 左栏工具仍在
  })
})
