// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetSettingsSurfaceForTests, setSettingsSurface } from '../../../packages/client/src/app/settings-surface.js'
import { resetJobSurface } from '../../../packages/client/src/app/jobs.js'
import { resetTransient } from '../../../packages/client/src/app/transient.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { fakeRemoteSettings } from '../fake-host.js'
import { must } from '../../support/fixture.js'

/**
 * 面板级集成（只拦网络边界）：设置 tab 的运行参数表单。值走宿主设置面（`describe` / `mutate`），
 * 这里用仓内既有假宿主（`fake-host.ts` 的 `fakeRemoteSettings`）演编目契约，面板本身渲染整块
 * `NovelView`。三条线：改一个运行参数 → 保存 → 离开再回来仍读到新值；宿主没有设置面 → 页内明说
 * 「不可用」而不是空白；设置面读失败 → 显式报读失败，不用空白冒充。
 *
 * 断言面是屏幕上的输入框值与提示句，不断言草稿机 / store 内部状态；`mutateCalls` 只用来核对
 * 「用户按了保存之后，写请求真的带着他改的那一格」。
 */

const ok = (value: unknown): Response =>
  new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** 书架 tab 的读面（切 tab 回来时挂载）：只回空架，本文件不关心书架内容。 */
const installShelfFetch = (): void => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (new URL(url, 'http://novel.test').pathname === '/novel-api/shelf') return ok([])
      throw new Error(`未预期的请求：${url}`)
    }),
  )
}

/** 表单里的「单源搜索超时」输入框：值是生效值，改它即产生一条脏草稿。 */
const timeoutInput = (): HTMLInputElement =>
  must<HTMLElement>(screen.getByLabelText('单源搜索超时'), '单源搜索超时输入框') as HTMLInputElement

beforeEach(() => {
  resetSettingsSurfaceForTests()
  resetJobSurface()
  resetTransient()
  resetPanelShelf()
  routeStore.set({ route: { name: 'settings' } })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetSettingsSurfaceForTests()
  navigate({ name: 'shelf' })
})

describe('面板级设置链路（真实 NovelView + 假宿主设置面）', () => {
  it('改运行参数 → 保存 → 离开再回来仍读到：写请求带人改的那一格，读面回填新值', async () => {
    const remote = fakeRemoteSettings()
    setSettingsSurface({
      remote,
      refresh: () => {
        /* 生效值快照：本文件不消费 */
      },
    })
    installShelfFetch()
    render(createElement(NovelView))

    expect(await screen.findByLabelText('单源搜索超时')).toBeTruthy()
    expect(timeoutInput().value).toBe('15000')
    fireEvent.change(timeoutInput(), { target: { value: '9000' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(remote.mutateCalls).toHaveLength(1))
    expect(remote.mutateCalls[0]).toEqual({
      ns: 'dsh-novel',
      ops: [{ op: 'set', path: ['searchTimeoutMs'], value: 9000 }],
      revision: 0,
    })
    await waitFor(() => expect(timeoutInput().value).toBe('9000'))

    // 离开设置 tab 再回来：视图重新挂载、重新 describe，屏幕上的值仍是保存后的
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    fireEvent.click(await screen.findByRole('button', { name: '设置' }))
    await waitFor(() => expect(timeoutInput().value).toBe('9000'))
    expect(remote.describeCalls).toBeGreaterThanOrEqual(2)
  })

  it('宿主没有设置面：页内明说不可用（并非空白），设置 tab 与其他 tab 照常在场', async () => {
    // 不挂设置面 = 宿主未提供 `remote.settings`：tab 仍在（IA 固定），页内要说清为什么改不了。
    render(createElement(NovelView))

    const status = await screen.findByText(/宿主没有提供设置服务/)
    expect(status.getAttribute('role')).toBe('status')
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull() // 不摆一颗点了没反应的保存
    expect(screen.getByRole('button', { name: '书架' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '书源管理' })).toBeTruthy()
  })

  it('设置面读失败：明确说读取失败并给出宿主理由，不拿空白冒充', async () => {
    const remote = fakeRemoteSettings({ describeFailure: '设置服务未挂载' })
    setSettingsSurface({
      remote,
      refresh: () => {
        /* 读失败时不会有生效值 */
      },
    })
    render(createElement(NovelView))

    await screen.findByText(/读取运行参数失败/)
    expect(screen.getByText('设置服务未挂载')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull()
  })
})
