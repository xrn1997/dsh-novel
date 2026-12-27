// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { DEFAULT_PREFS, navigate, routeStore, setPref } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry, ShelfEntry } from '@dsh-novel/shared/wire.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { must } from '../../support/fixture.js'
import { installHttpBoundary, ok } from './panel-http.js'
import type { FetchCall, HttpBoundary } from './panel-http.js'

/** 偏好跨阅读器卸载验证；章节进度用发给书架的请求验证。 */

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
const contentOf = (index: number): ChapterContent => ({
  kind: 'text',
  text: index === 0 ? '第一章正文。' : '第二章正文。',
})

let boundary: HttpBoundary

function installBoundary(): HttpBoundary {
  return installHttpBoundary((call) => {
    if (call.path === '/novel-api/shelf' && call.method === 'GET') return ok([entry])
    if (call.path.startsWith('/novel-api/shelf/') && call.method === 'PUT') return ok(entry)
    if (call.path === '/novel-api/navigation' && call.method === 'GET') return ok(navigation)
    if (call.path === '/novel-api/chapter' && call.method === 'GET') {
      const index = Number(call.query.get('index') ?? '0')
      return ok(contentOf(index))
    }
    throw new Error(`未预期的请求：${call.method} ${call.path}`)
  })
}

const bodyLayer = (): HTMLElement => must(document.querySelector<HTMLElement>('[data-novel-reader-body]'), '正文层')

/** 进度回写的请求信封（`PUT shelf/:key` 的 `progress` 支）。 */
function progressPuts(): Array<{ chapterIndex?: number; offsetRatio?: number }> {
  return boundary.calls
    .filter((c: FetchCall) => c.method === 'PUT' && c.path.startsWith('/novel-api/shelf/'))
    .map((c) => c.body.progress)
    .filter(
      (progress): progress is { chapterIndex?: number; offsetRatio?: number } =>
        typeof progress === 'object' && progress !== null,
    )
}

async function enterReader(): Promise<void> {
  await waitFor(() => expect(screen.getByRole('button', { name: '阅读 斗罗' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '阅读 斗罗' }))
  await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
  await waitFor(() => expect(bodyLayer().textContent).toContain('第一章正文。'))
}

/** 返回书架，再从书架卡片重新进书（跨卸载往返）：只等路由与阅读器根落定，正文形态归用例自己等。 */
async function backToShelfAndReenter(): Promise<void> {
  fireEvent.click(screen.getByLabelText('书架'))
  await waitFor(() => expect(routeStore.get().route.name).toBe('shelf'))
  await waitFor(() => expect(screen.getByRole('button', { name: '阅读 斗罗' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '阅读 斗罗' }))
  await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
  await waitFor(() => expect(document.querySelector('[data-novel-view="reader"]')).not.toBeNull())
}

function openPrefsPanel(): HTMLElement {
  fireEvent.click(screen.getByLabelText('阅读设置'))
  return must(screen.getByRole('dialog', { name: '阅读设置' }), '阅读设置面板')
}

beforeEach(() => {
  setPref({ ...DEFAULT_PREFS })
  resetPanelShelf()
  boundary = installBoundary()
  routeStore.set({ route: { name: 'shelf' } })
  render(createElement(NovelView))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setPref({ ...DEFAULT_PREFS })
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

describe('面板级阅读偏好/进度链路（真实 NovelView + 偏好持久 + 进度写面）', () => {
  it('更改字号与纸张后，返回书架再进书仍保留偏好', async () => {
    await enterReader()
    openPrefsPanel()

    fireEvent.click(screen.getByRole('button', { name: '增大字号' }))
    expect(screen.getByText('字号（当前 20px）')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '纯白' }))

    expect(screen.getByRole('button', { name: '纯白', pressed: true })).toBeTruthy()
    await backToShelfAndReenter()

    // 跨卸载往返：偏好不是组件现场，重进书仍按保存值渲染。
    await waitFor(() => expect(bodyLayer().textContent).toContain('第一章正文。'))
    const panel = openPrefsPanel()
    expect(panel.textContent).toContain('字号（当前 20px）')
    expect(screen.getByRole('button', { name: '纯白' }).getAttribute('aria-pressed')).toBe('true')

    // 持久面：localStorage 里落的就是用户改过的那两格（不是只活在内存里）。
    const saved = JSON.parse(must(localStorage.getItem('dsh-novel.prefs'), '偏好落盘')) as Record<string, unknown>
    expect(saved).toMatchObject({ fontSize: 20, paperColor: '#ffffff' })
  })

  it('切翻页阅读后，重进书仍有翻页控件和对应选中态', async () => {
    await enterReader()
    expect(document.querySelector('[data-novel-book-stage]')).toBeNull()
    fireEvent.click(within(openPrefsPanel()).getByRole('button', { name: '翻页阅读' }))
    await waitFor(() => expect(document.querySelector('[data-novel-page-num]')).not.toBeNull())
    await backToShelfAndReenter()
    await waitFor(() => expect(document.querySelector('[data-novel-page-num]')).not.toBeNull())
    expect(within(openPrefsPanel()).getByRole('button', { name: '翻页阅读', pressed: true })).toBeTruthy()
  })

  it('目录切章 → 进度立即回写：请求信封带目标章与章内比例', async () => {
    await enterReader()
    fireEvent.click(screen.getByLabelText('目录'))
    const drawer = must(screen.getByRole('dialog', { name: '目录' }), '目录抽屉')
    fireEvent.click(
      must(
        [...drawer.querySelectorAll('button')].find((b) => b.textContent === '第二章'),
        '第二章条目',
      ),
    )

    // 选中即落盘（不等滚动防抖）：切章是导航事件，flush 当场发写请求。
    await waitFor(() => expect(progressPuts().some((p) => p.chapterIndex === 1)).toBe(true))
    const put = must(
      progressPuts().find((p) => p.chapterIndex === 1),
      '第二章进度',
    )
    expect(put.offsetRatio).toBe(0)
    // 写口落在当前这本书的架位上，不是别的书。
    const write = must(
      boundary.calls.find(
        (c) =>
          c.method === 'PUT' && c.body.progress !== undefined && decodeURIComponent(c.path).includes(entry.bookKey),
      ),
      '进度写请求',
    )
    expect(write.method).toBe('PUT')
  })
})
