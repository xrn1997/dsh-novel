// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry, ShelfEntry } from '@dsh-novel/shared/wire.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { must } from '../../support/fixture.js'
import { byteFeed, envelopeError, installHttpBoundary, ok } from './panel-http.js'
import type { ByteFeed, FetchCall, HttpBoundary } from './panel-http.js'

/**
 * 面板级集成（只拦网络边界）：阅读器 ⤓ → 导出范围面板 → 提交 → 进度/完成；错误与空范围两条分支。
 *
 * 覆盖的真实接线：`NovelView → ReaderView → createExportRun → streamExport`（真 `download.ts` 的
 * fetch 流读取与响应头解析）→ `saveBlob`。下载落盘是浏览器边界，只钉「拿到 Blob 后交给谁、叫什么名」，
 * 不产生真实文件；网络边界只认 `/novel-api` 的读面，未知路径响亮失败。
 */

const entry: ShelfEntry = shelfEntry({
  sourceId: 's1',
  bookKey: 'https://s.com/book/1',
  title: '斗罗',
  sourceName: 'S',
  totalChapters: 2,
})

const chapters: ChapterEntry[] = [
  { name: '第一章', url: 'https://s.com/c/1.html' },
  { name: '第二章', url: 'https://s.com/c/2.html' },
]
const navigation: BookNavigation = { chapters, items: planarNavigation(chapters) }
const content: ChapterContent = { kind: 'text', text: '正文一段。' }

let boundary: HttpBoundary
let exportFeeds: ByteFeed[]
/** 交给 `<a download>` 的文件名（浏览器落盘边界的可观测面）。 */
let downloaded: string[]
let createObjectURL: ReturnType<typeof vi.fn>
let exportAnswer: (call: FetchCall) => Response

function installBoundary(): HttpBoundary {
  exportFeeds = []
  return installHttpBoundary((call) => {
    if (call.path === '/novel-api/shelf' && call.method === 'GET') return ok([entry])
    if (call.path.startsWith('/novel-api/shelf/') && call.method === 'PUT') return ok(entry)
    if (call.path === '/novel-api/navigation' && call.method === 'GET') return ok(navigation)
    if (call.path === '/novel-api/chapter' && call.method === 'GET') return ok(content)
    if (call.path === '/novel-api/export' && call.method === 'GET') return exportAnswer(call)
    throw new Error(`未预期的请求：${call.method} ${call.path}`)
  })
}

const exportCalls = (): FetchCall[] => boundary.calls.filter((c) => c.path === '/novel-api/export')

async function openReader(reactStrictMode = false): Promise<void> {
  routeStore.set({ route: { name: 'shelf' } })
  render(createElement(NovelView), { reactStrictMode })
  await waitFor(() => expect(screen.getByRole('button', { name: '阅读 斗罗' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '阅读 斗罗' }))
  await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
  await waitFor(() => expect(document.querySelector('[data-chapter="0"]')).not.toBeNull())
}

/** 打开 ⤓ 范围面板；返回范围输入框。 */
function openExportPanel(): { from: HTMLInputElement; to: HTMLInputElement } {
  fireEvent.click(screen.getByRole('button', { name: '下载' }))
  expect(screen.getByRole('dialog', { name: '导出范围' })).toBeTruthy()
  return {
    from: screen.getByLabelText<HTMLInputElement>('起始章'),
    to: screen.getByLabelText<HTMLInputElement>('结束章'),
  }
}

beforeEach(() => {
  resetPanelShelf()
  downloaded = []
  exportAnswer = () => {
    const feed = byteFeed({ 'x-novel-total-chapters': '2' })
    exportFeeds.push(feed)
    return feed.response
  }
  boundary = installBoundary()
  createObjectURL = vi.fn(() => 'blob:novel-export')
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(),
  })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function capture(this: HTMLAnchorElement) {
    downloaded.push(this.download)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

describe('面板级导出链路（真实导出流 + fetch 边界）', () => {
  it.each([false, true])('选范围 → 提交 → 流式进度可见 → 完成落盘，严格模式=%s', async (strict) => {
    await openReader(strict)
    const panel = openExportPanel()
    expect(panel.from.value).toBe('1')
    expect(panel.to.value).toBe('2')

    fireEvent.change(panel.from, { target: { value: '2' } })
    fireEvent.change(panel.to, { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: '确认下载' }))

    await waitFor(() => expect(exportCalls()).toHaveLength(1))
    const call = must(exportCalls()[0], '导出请求')
    expect(call.query.get('sourceId')).toBe('s1')
    expect(call.query.get('url')).toBe(entry.bookKey)
    expect(call.query.get('title')).toBe('斗罗')
    expect([call.query.get('from'), call.query.get('to')]).toEqual(['2', '2'])

    // 流上先来一块字节：面板当场报进度（章数读数来自响应头，不是本地猜的）。
    const feed = must(exportFeeds[0], '导出流')
    act(() => {
      feed.push('x'.repeat(1024))
    })
    await waitFor(() => expect(screen.getByText('导出中 · 共 2 章 · 1 KB')).toBeTruthy())

    // 流正常结束 = 完成：下载交给浏览器、运行态收起。
    act(() => {
      feed.close()
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '确认下载' })).toBeTruthy())
    expect(downloaded).toEqual(['斗罗（第2-2章）.txt'])
    expect(createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('范围空 / 越界：确认钮禁用且不发请求，页内给出具体理由', async () => {
    await openReader()
    const panel = openExportPanel()

    fireEvent.change(panel.from, { target: { value: '' } })
    expect(screen.getByText('请输入章节号')).toBeTruthy()
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: '确认下载' })
    expect(confirm.disabled).toBe(true)
    fireEvent.click(confirm)
    expect(exportCalls()).toHaveLength(0)

    fireEvent.change(panel.from, { target: { value: '2' } })
    fireEvent.change(panel.to, { target: { value: '3' } })
    expect(screen.getByText('范围需在 1–2 章内')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认下载' }).disabled).toBe(true)
    expect(exportCalls()).toHaveLength(0)
  })

  it('首包前失败：错误信封上屏（含宿主理由），点重试收掉错误、面板仍可再发', async () => {
    exportAnswer = () => envelopeError(404, 'NotFound', '没这本书')
    await openReader()
    openExportPanel()

    fireEvent.click(screen.getByRole('button', { name: '确认下载' }))
    await waitFor(() => expect(exportCalls()).toHaveLength(1))
    await waitFor(() => expect(screen.getByText(/没这本书/)).toBeTruthy())
    expect(screen.getByText(/NotFound/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.queryByText(/没这本书/)).toBeNull())
    // 错误不是从导出面板里扣掉操作：范围仍在、确认钮可再按（重发是用户的事）。
    expect(screen.getByRole('dialog', { name: '导出范围' })).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '确认下载' }).disabled).toBe(false)
  })
})
