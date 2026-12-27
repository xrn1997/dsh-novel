// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetPanelShelf } from '../../packages/client/src/shelf/panel-shelf.js'
import { ReaderView } from '../../packages/client/src/reader/views/ReaderView.js'
import { ShelfView } from '../../packages/client/src/shelf/views/ShelfView.js'
import { SearchView } from '../../packages/client/src/search/views/SearchView.js'
import { routeStore } from '../../packages/client/src/app/store.js'
import { planarNavigation, ROUTES } from '@dsh-novel/shared/wire.js'
import { makeCoreDeps, makeReaderDeps } from './fake-deps.js'
import { must } from '../support/fixture.js'
import { rect, stubLayout } from './scroll-stub.js'

beforeEach(resetPanelShelf)
afterEach(() => {
  cleanup()
  routeStore.set({ route: { name: 'shelf' } })
})

it('打开目录时当前章唯一且定位在抽屉可视区内，正文不跟着滚动', async () => {
  const toc = Array.from({ length: 5 }, (_, i) => ({ name: `第 ${i + 1} 章`, url: `u${i}` }))
  const stub = stubLayout((el) => {
    if (el.matches('[role="dialog"][aria-label="目录"]')) return rect(0, 400)
    if (el.matches('[aria-current="true"]')) return rect(900, 20)
    return null
  })
  try {
    routeStore.set({ route: { name: 'reader', sourceId: 's1', bookKey: 'k1', title: 'T' } })
    const deps = makeReaderDeps({
      apiGet: vi.fn(async (p: string) => {
        if (p.includes('navigation')) return { chapters: toc, items: planarNavigation(toc) }
        if (p.includes('chapter')) return { kind: 'text', text: '正文段落' }
        return []
      }),
    })
    render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: 'T', deps }))
    fireEvent.click(screen.getByRole('button', { name: '目录' }))
    const drawer = await screen.findByRole('dialog', { name: '目录' })
    const current = await within(drawer).findAllByRole('button', { current: true })
    expect(current).toHaveLength(1)
    expect(current[0]?.textContent).toContain('第 1 章')
    await waitFor(() => expect(stub.scrolls.map(({ el, to }) => [el === drawer, to])).toEqual([[true, 710]]))
  } finally {
    stub.restore()
  }
})

describe('书架与搜索的键盘可达性', () => {
  const book = {
    bookKey: 'k1',
    sourceId: 's1',
    title: '斗罗',
    addedAt: 1,
    totalChapters: 100,
    progress: { chapterIndex: 3, offsetRatio: 0.5, updatedAt: 1 },
  }

  it('阅读按钮可聚焦，操作按钮互不嵌套', async () => {
    routeStore.set({ route: { name: 'shelf' } })
    const deps = makeCoreDeps({ apiGet: vi.fn(async () => [book]) })
    const { container } = render(createElement(ShelfView, { deps }))
    await waitFor(() => expect(screen.getByText('斗罗')).toBeTruthy())
    const read = screen.getByRole('button', { name: '阅读 斗罗' })
    expect(read.tabIndex).toBeGreaterThanOrEqual(0)
    expect(container.querySelectorAll('button [role="button"], button button')).toHaveLength(0)
  })
  it('按书展开与按源阅读都有独立可聚焦的入口', async () => {
    const group = {
      sourceId: 's1',
      sourceName: 'S',
      status: 'verified',
      hits: [
        {
          title: '斗罗',
          author: null,
          url: 'https://s.com/b/1',
          coverUrl: null,
          intro: null,
          lastChapterName: null,
          kind: null,
          wordCount: null,
        },
        // 带一条 suspect：按源轴会出现疑似折叠，「这一标记只属于按书那一行」的整页计数钉才有
        // 对象可数（变异：按书那一档之外再贴一处 data-novel-book ⇒ 两轴共享同一份呈现口径，计数在此红）
        {
          title: '与关键词无关的书',
          author: null,
          url: 'https://s.com/b/2',
          coverUrl: null,
          intro: null,
          lastChapterName: null,
          kind: null,
          wordCount: null,
        },
      ],
    }
    let reads = 0
    const deps = makeCoreDeps({
      apiGet: vi.fn(async (path: string) =>
        path === ROUTES.shelf.path
          ? [] // 落架基线那一问不归本用例
          : {
              job:
                ++reads === 1
                  ? null
                  : {
                      id: 'j1',
                      keyword: '斗罗',
                      phase: 'done',
                      total: 1,
                      done: 1,
                      added: [group],
                      next: 1,
                      startedAt: 0,
                    },
            },
      ),
      apiSend: vi.fn(async () => ({ jobId: 'j1' })),
    })
    routeStore.set({ route: { name: 'search', keyword: '斗罗' } }) // 带关键词挂载即提交一轮后台任务
    const { container } = render(createElement(SearchView, { deps }))
    await waitFor(() => expect(screen.getByText(/1 家源/)).toBeTruthy())
    expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.searchJob, { keyword: '斗罗' })
    const perSource = must(container.querySelector<HTMLElement>('[data-novel-per-source]'), '按源看')
    fireEvent.click(must(perSource.querySelector('summary'), '展开按源结果'))
    expect(within(perSource).getByRole('button', { name: '阅读 斗罗' }).tabIndex).toBeGreaterThanOrEqual(0)
    const books = within(must(container.querySelector<HTMLElement>('[data-novel-books]'), '按书看'))
    const toggle = books.getByRole('button', { expanded: false, name: /斗罗/ })
    expect(toggle.tabIndex).toBeGreaterThanOrEqual(0)
    expect(books.getByRole('button', { name: '都加架' }).tabIndex).toBeGreaterThanOrEqual(0)
    fireEvent.click(toggle)
    expect(books.getByRole('button', { name: '阅读 斗罗' }).tabIndex).toBeGreaterThanOrEqual(0)
    expect(container.querySelectorAll('button [role="button"], button button')).toHaveLength(0)
  })
})
