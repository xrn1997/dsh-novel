// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { ShelfView } from '../../../src/client/shelf/views/ShelfView.js'
import { resetPanelShelf } from '../../../src/client/shelf/panel-shelf.js'
import { resetSearchSurface, searchSurface } from '../../../src/client/search/search-surface.js'
import type { SearchRoundBrief } from '../../../src/client/search/search-surface.js'
import { navigate, routeStore } from '../../../src/client/app/store.js'
import { makeCoreDeps } from '../fake-deps.js'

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
  id: 'j1', keyword: '斗罗', phase: 'done', cancelled: false, done: 3, total: 5, ...over,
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