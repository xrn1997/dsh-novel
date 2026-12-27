// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, prefsStore, routeStore, setPref } from '../../../packages/client/src/app/store.js'
import { bodies, PARAMS, planarNavigation, resourceUrl } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry, ShelfEntry } from '@dsh-novel/shared/wire.js'

/**
 * 面板级集成（只拦网络边界）：书架 → 点书进阅读器 → 目录/正文到位 → 返回书架。
 *
 * 与 `wiring-*` 的区别：这里不注入 deps，走真实的 `api.ts` 与 `fetch`，因此 UI 之外的
 * URL 拼装、信封解包、routeStore 与 ReaderSession 的接线也一起进网。这是阶段 3 拆
 * client 特性目录时的回归锚：搬家只要碰断跨特性的一环，这里先红。
 */

const entry: ShelfEntry = {
  sourceId: 's1',
  bookKey: 'https://s.com/book/1',
  title: '斗罗',
  author: '唐家',
  sourceName: 'S',
  totalChapters: 2,
  progress: { chapterIndex: 0, offsetRatio: 0, updatedAt: 0 },
  addedAt: 0,
}

const chapters: ChapterEntry[] = [
  { name: '第一章', url: 'https://s.com/c/1.html' },
  { name: '第二章', url: 'https://s.com/c/2.html' },
]
const navigation: BookNavigation = { chapters, items: planarNavigation(chapters) }
const content: ChapterContent = { kind: 'text', text: '正文一段' }

const ok = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** RequestInfo 三形态 → URL 串；直接 String() 会把 Request 变 `[object Object]`。 */
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

/** 网络边界替身：只认本仓 `/novel-api` 的读面，未知路径响亮失败（不静默给空值）。 */
function installFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/novel-api/shelf') && method === 'GET') return ok([entry])
    if (url.includes('/novel-api/shelf') && method === 'PUT') return ok(entry)
    if (url.includes('/novel-api/navigation')) return ok(navigation)
    if (url.includes('/novel-api/chapter')) return ok(content)
    if (url.includes('/novel-api/book')) return ok({ ...entry, sourceName: 'S' })
    if (url.includes('/novel-api/local/warnings')) return ok([])
    throw new Error(`未预期的请求：${method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  navigate({ name: 'shelf' })
})

describe('面板级读链路（真实 api 层 + fetch 边界）', () => {
  it('书架 → 阅读器 → 正文 → 返回书架，路由与读面都不掉', async () => {
    installFetch()
    routeStore.set({ route: { name: 'shelf' } })
    render(createElement(NovelView))

    await waitFor(() => expect(screen.getByText('斗罗')).toBeTruthy())
    fireEvent.click(screen.getByText('斗罗'))

    await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
    expect(routeStore.get().route).toMatchObject({ sourceId: 's1', bookKey: entry.bookKey, title: '斗罗' })

    await waitFor(() => expect(screen.getAllByText(/正文一段/).length).toBeGreaterThan(0))
    expect(screen.getAllByText('第一章').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByLabelText('书架'))
    await waitFor(() => expect(routeStore.get().route.name).toBe('shelf'))
    await waitFor(() => expect(screen.getByText('斗罗')).toBeTruthy())
  })

  it.each(['scroll', 'moyu'] as const)('%s 空目录保留阅读模式，重试刷新目录，不显示全书完或写入零章', async (mode) => {
    const original = prefsStore.get()
    setPref({ readingMode: mode, moyuReveal: 'instant' })
    onTestFinished(() => setPref(original))
    const book = { ...entry }
    delete book.totalChapters
    const refreshes: (string | null)[] = []
    const writes: unknown[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(urlOf(input), 'https://reader.example')
      if (url.pathname.endsWith('/shelf')) return ok([book])
      if (init?.method === 'PUT') {
        if (typeof init.body !== 'string') throw new Error('缺少书架写入内容')
        writes.push(JSON.parse(init.body))
        return ok(entry)
      }
      if (url.pathname.endsWith('/navigation')) {
        const refresh = url.searchParams.get(PARAMS.refresh)
        refreshes.push(refresh)
        return ok(refresh === '1' ? navigation : { chapters: [], items: [] })
      }
      if (url.pathname.endsWith('/chapter')) return ok(content)
      throw new Error(url.pathname)
    })
    navigate({ name: 'shelf' })
    render(createElement(NovelView))
    fireEvent.click(await screen.findByText('斗罗'))
    const retry = await screen.findByRole('button', { name: '重试' })
    if (mode === 'moyu') expect(screen.getByRole('dialog', { name: '斗罗 · 摸鱼模式' }).contains(retry)).toBe(true)
    expect(screen.queryByText(/全书完|1 \/ 0/)).toBeNull()
    expect(writes).toEqual([])
    fireEvent.click(retry)
    expect(await screen.findByText('正文一段')).toBeTruthy()
    expect(refreshes).toEqual([null, '1'])
    expect(writes).toEqual([bodies.shelfPatch({ totalChapters: 2 })])
  })

  it('本地导入 → 自动进阅读器 → 正文可见（上传走真实 apiUpload）', async () => {
    const localBook = {
      ...entry,
      sourceId: '__local__',
      bookKey: 'local:abc',
      title: '本地斗罗',
      sourceName: null,
      format: 'txt' as const,
      chapterCount: 1,
      encoding: 'utf-8',
      warnings: [],
    }
    let shelf: ShelfEntry[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      const method = init?.method ?? 'GET'
      if (url.includes('/novel-api/local/import') && method === 'POST') {
        shelf = [localBook]
        return ok(localBook)
      }
      if (url.includes('/novel-api/shelf') && method === 'GET') return ok(shelf)
      if (url.includes('/novel-api/navigation')) return ok(navigation)
      if (url.includes('/novel-api/chapter')) return ok(content)
      if (url.includes('/novel-api/local/warnings')) return ok([])
      if (url.includes('/novel-api/book')) return ok(localBook)
      throw new Error(`未预期的请求：${method} ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    routeStore.set({ route: { name: 'shelf' } })
    render(createElement(NovelView))
    const input = await screen.findByLabelText('导入本地书籍', { selector: 'input[type=file]' })
    fireEvent.change(input, {
      target: { files: [new File(['第一章\n正文'], '本地斗罗.txt', { type: 'text/plain' })] },
    })

    await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
    await waitFor(() => expect(screen.getAllByText(/正文一段/).length).toBeGreaterThan(0))
    const called = fetchMock.mock.calls.map((call) => urlOf(call[0]))
    expect(called.some((url) => url.includes('/novel-api/local/import'))).toBe(true)
  })

  it.each(['正文可重排', ''])('PDF 阅读器显示原页，可重排时支持来回切换，图像失败能重试（%s）', async (text) => {
    const book = { ...entry, bookKey: 'local:pdf', sourceId: '__local__', title: '纸页', sourceName: null }
    const page = { resourceId: 'page-0', width: 900, height: 1200 }
    const toc = [{ name: '第 1 页', url: 'local:pdf#0' }]
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      if (url.includes('/shelf')) return ok(init?.method === 'PUT' ? book : [book])
      if (url.includes('/local/warnings')) return ok([])
      if (url.includes('/navigation')) return ok({ chapters: toc, items: planarNavigation(toc) })
      if (url.includes('/chapter')) return ok({ kind: 'text', text, pdfPage: page })
      throw new Error(`未预期的请求 ${url}`)
    })
    render(createElement(NovelView))
    fireEvent.click(await screen.findByText('纸页'))
    if (text) {
      await screen.findByText(text)
      fireEvent.click(screen.getByRole('button', { name: '查看 PDF 原版' }))
    }
    const img = await screen.findByRole('img', { name: '第 1 页原版' })
    expect(img.getAttribute('src')).toBe(resourceUrl(book.bookKey, page.resourceId))
    if (!text) expect(screen.queryByRole('button', { name: '切换到文字重排' })).toBeNull()
    fireEvent.click(img)
    const dialog = await screen.findByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.error(img)
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByRole('img', { name: '第 1 页原版' })
    if (text) {
      fireEvent.click(screen.getByRole('button', { name: '切换到文字重排' }))
      await screen.findByText(text)
      expect(screen.queryByRole('img', { name: '第 1 页原版' })).toBeNull()
    }
  })

  it('PDF 上传被拒时留在书架并展示具体的失败原因', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      urlOf(input).includes('/local/import')
        ? new Response(JSON.stringify({ ok: false, error: { code: 'BadRequest', message: 'PDF 需要密码' } }), {
            status: 400,
          })
        : ok([]),
    )
    render(createElement(NovelView))
    const picker = await screen.findByLabelText('导入本地书籍', { selector: 'input' })
    fireEvent.change(picker, { target: { files: [new File(['%PDF-'], 'encrypted.pdf')] } })
    await screen.findByText(/PDF 需要密码/)
    expect(routeStore.get().route.name).toBe('shelf')
  })
})
