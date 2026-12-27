// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SourceList } from '../../../packages/client/src/sources/views/SettingsSourceList.js'
import { makeDeps } from '../fake-deps.js'
import { resetSourceListUi } from '../../../packages/client/src/sources/source-list.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { bodies, paramOps } from '@dsh-novel/shared/wire.js'
import type { SourceCapabilities, SourcePublic } from '@dsh-novel/shared/wire.js'
import { must } from '../../support/fixture.js'

/**
 * 能力授权面板：私网与 WebView 两格是**显式授予**——默认拒绝，勾上要写服务端，撤销要能回落到默认。
 * 写口只有 `POST sources/:id/capabilities`（普通编辑/导入带不动），所以这里钉的是「点了什么 → 发什么」。
 */

const src = (capabilities: SourceCapabilities = DEFAULT_CAPABILITIES): SourcePublic => ({
  id: 's1',
  name: '源A',
  baseUrl: 'https://a.com',
  enabled: true,
  aiSearch: false,
  groups: ['小说'],
  type: 'text',
  status: 'verified',
  importedAt: 0,
  hasHeader: false,
  hasAuth: false,
  authExpired: false,
  hasLoginUrl: false,
  capabilities,
})

const granted: SourceCapabilities = { ...DEFAULT_CAPABILITIES, net: 'private', webview: true }

function renderList(
  source: SourcePublic,
  deps = makeDeps(),
  onChanged = vi.fn(),
): {
  deps: ReturnType<typeof makeDeps>
  onChanged: typeof onChanged
  container: HTMLElement
  refresh: (source: SourcePublic) => void
} {
  const list = (row: SourcePublic) => (
    <SourceList sources={[row]} job={null} onChanged={onChanged} onProbe={() => {}} onImport={() => {}} deps={deps} />
  )
  const { container, rerender } = render(list(source))
  return { deps, onChanged, container, refresh: (row) => rerender(list(row)) }
}

function openPane(container: HTMLElement): void {
  fireEvent.click(must(container.querySelector('button[aria-haspopup="menu"]'), '行内 ⋯ 菜单钮'))
  fireEvent.click(screen.getByRole('menuitem', { name: /权限/ }))
}

beforeEach(() => {
  resetSourceListUi()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('能力授权面板（私网 / WebView）', () => {
  it('默认两格都不勾：面板上写清风险，且不点保存就不发请求', () => {
    const { deps, container } = renderList(src())
    openPane(container)
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(false)
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(false)
    expect(screen.getByText(/路由器、NAS/)).toBeTruthy()
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('只勾局域网 → 只发 net（不给的位不重写）；回执整表热更行内授权', async () => {
    const apiSend = vi.fn().mockResolvedValue({ ...DEFAULT_CAPABILITIES, net: 'private' } satisfies SourceCapabilities)
    const deps = makeDeps({ apiSend })
    const { onChanged, container } = renderList(src(), deps)
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))

    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))
    expect(deps.apiSend).toHaveBeenCalledWith(
      paramOps.sourceCapabilities.at('s1'),
      bodies.sourceCapabilities({ net: 'private' }),
    )
    expect(deps.pushOk).toHaveBeenCalledWith('已保存权限')
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存权限' })).toBeNull())
    // 回执即真相：面板重开看到新授予，且不为这一格再取一遍源列表。
    expect(onChanged).not.toHaveBeenCalled()
    openPane(container)
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(true)
  })

  it('先于回执起飞的旧清单不盖回授权，回执之后发起的重拉才以服务端为准', async () => {
    const apiSend = vi.fn().mockResolvedValue({ ...DEFAULT_CAPABILITIES, net: 'private' } satisfies SourceCapabilities)
    const deps = makeDeps({ apiSend })
    const reloadSeq = { current: 1 }
    const view = (list: SourcePublic[]) => (
      <SourceList
        sources={list}
        reloadSeq={reloadSeq}
        job={null}
        onChanged={() => {}}
        onProbe={() => {}}
        onImport={() => {}}
        deps={deps}
      />
    )
    const { container, rerender } = render(view([src()]))
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存权限' })).toBeNull())

    // 同序号（先于回执起飞）的清单读迟到：旧快照不许把授权回执盖回未授予
    rerender(view([src()]))
    openPane(container)
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(true)

    // 回执之后才发起的新重拉（序号变大）到货：以服务端真相为准，本地叠加层失效
    reloadSeq.current += 1
    rerender(view([src(granted)]))
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(true)
  })

  it('保持面板打开时清单撤销了 WebView，保存局域网改动不会把 WebView 授回', async () => {
    const apiSend = vi.fn().mockResolvedValue(DEFAULT_CAPABILITIES)
    const { container, refresh } = renderList(src(granted), makeDeps({ apiSend }))
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    refresh(src({ ...granted, webview: false }))
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(false)
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存权限' })).toBeNull())
    expect(apiSend).toHaveBeenCalledWith(
      paramOps.sourceCapabilities.at('s1'),
      bodies.sourceCapabilities({ net: 'public' }),
    )
  })

  it('同一权限被外部更新时提示并清除旧选择，后续撤销后必须重新勾选才可授予', () => {
    const { deps, container, refresh } = renderList(src())
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许启动浏览器（WebView）'))
    refresh(src({ ...DEFAULT_CAPABILITIES, webview: true }))
    expect(screen.getByRole('status').textContent).toContain('权限')
    refresh(src())
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('独立挂载未传 reloadSeq 时，清单更新即按最新服务端快照清掉本地叠加层', async () => {
    const apiSend = vi.fn().mockResolvedValue({ ...DEFAULT_CAPABILITIES, net: 'private' } satisfies SourceCapabilities)
    const deps = makeDeps({ apiSend })
    const view = (list: SourcePublic[]) => (
      <SourceList sources={list} job={null} onChanged={() => {}} onProbe={() => {}} onImport={() => {}} deps={deps} />
    )
    const { container, rerender } = render(view([src()]))
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '保存权限' })).toBeNull())

    rerender(view([src(granted)]))
    openPane(container)
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(true)
  })

  it('已授予两格后撤销：一次保存把两位都写回最保守档', async () => {
    const { deps, container } = renderList(src(granted))
    openPane(container)
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(true)
    expect(screen.getByLabelText<HTMLInputElement>('允许启动浏览器（WebView）').checked).toBe(true)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    fireEvent.click(screen.getByLabelText('允许启动浏览器（WebView）'))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))

    await waitFor(() => expect(deps.apiSend).toHaveBeenCalledTimes(1))
    expect(deps.apiSend).toHaveBeenCalledWith(
      paramOps.sourceCapabilities.at('s1'),
      bodies.sourceCapabilities({ net: 'public', webview: false }),
    )
  })

  it('没改任何一格 → 保存不写服务端（避免无意义的授权回执）', async () => {
    const { deps, container } = renderList(src(granted))
    openPane(container)
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('保存失败：错误带行锚点，面板留着可重试，仍重取服务端真相', async () => {
    const apiSend = vi.fn().mockRejectedValueOnce(new Error('boom'))
    const deps = makeDeps({ apiSend })
    const { onChanged, container } = renderList(src(), deps)
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    fireEvent.click(screen.getByRole('button', { name: '保存权限' }))

    await waitFor(() => expect(deps.pushError).toHaveBeenCalled())
    expect(deps.pushError).toHaveBeenCalledWith('权限保存失败（源A）：boom', '[data-novel-source-row="s1"]')
    expect(deps.pushOk).not.toHaveBeenCalled()
    expect(screen.getByLabelText<HTMLInputElement>('允许访问局域网').checked).toBe(true)
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('在途时保存钮禁用并标 busy（同一动作不重复提交）', async () => {
    let resolveSend = (): void => {}
    const apiSend = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolveSend = () => res()
        }),
    )
    const deps = makeDeps({ apiSend })
    const { container } = renderList(src(), deps)
    openPane(container)
    fireEvent.click(screen.getByLabelText('允许访问局域网'))
    const save = screen.getByRole('button', { name: '保存权限' })
    fireEvent.click(save)

    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(true))
    expect(save.getAttribute('data-busy')).toBe('true')
    expect(apiSend).toHaveBeenCalledTimes(1)
    resolveSend()
    await waitFor(() => expect(deps.pushOk).toHaveBeenCalled())
  })
})
