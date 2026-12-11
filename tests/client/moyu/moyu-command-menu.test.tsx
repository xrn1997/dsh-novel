// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MenuState } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { MoyuInputTriggerController, MoyuPopupController } from '../../../packages/client/src/moyu/host.js'
import { MoyuCommandMenu } from '../../../packages/client/src/moyu/views/moyu-command-menu.js'

function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set: (next: T) => {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function controllerWith(
  state: MenuState,
  initialHeaders?: Map<string, readonly { label: string; value: string; current?: boolean }[]>,
) {
  const menu = store(state)
  const headers = store<ReadonlyMap<string, readonly { label: string; value: string; current?: boolean }[]>>(
    initialHeaders ?? new Map(),
  )
  const controller = {
    menu,
    headers,
    pick: vi.fn(),
    pickCrumb: vi.fn(),
    hover: vi.fn(),
    arbitrate: vi.fn(() => 'consumed' as const),
    dismiss: vi.fn(),
  }
  return { controller: controller as unknown as MoyuInputTriggerController, menu, raw: controller }
}

function popupWith(state: PopupState) {
  const source = store(state)
  const popup = {
    state: source,
    setSearch: vi.fn(),
    move: vi.fn(),
    highlight: vi.fn(),
    select: vi.fn(async () => undefined),
    acknowledge: vi.fn((acknowledged: boolean) => source.set({ ...source.getSnapshot(), acknowledged })),
    cancelConfirmation: vi.fn(),
    confirm: vi.fn(async () => undefined),
    retry: vi.fn(),
    dismiss: vi.fn(),
  }
  return { popup: popup as unknown as MoyuPopupController, source, raw: popup }
}

afterEach(cleanup)

describe('MoyuCommandMenu', () => {
  it('renders host groups and routes a pick to the host controller', () => {
    const { controller, raw } = controllerWith({
      open: true,
      hit: null,
      generation: 1,
      groups: [{ source: 'command', status: 'ready', items: [{ name: 'compact', label: '压缩' }] }],
      highlight: { source: 'command', index: 0 },
    })
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    fireEvent.click(screen.getByRole('menuitem', { name: /压缩/ }))
    expect(raw.pick).toHaveBeenCalledWith('command', 0)
  })

  it('shows the host keyboard highlight and synchronizes pointer hover', () => {
    const { controller, raw } = controllerWith({
      open: true,
      hit: null,
      generation: 1,
      groups: [{ source: 'command', status: 'ready', items: [{ name: 'compact', label: '压缩' }] }],
      highlight: { source: 'command', index: 0 },
    })
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    const item = screen.getByRole('menuitem', { name: /压缩/ })
    expect(item.classList.contains('is-active')).toBe(true)
    fireEvent.mouseEnter(item)
    expect(raw.hover).toHaveBeenCalledWith('command', 0)
  })

  it('shows pending and keeps the novel section after host groups', () => {
    const { controller } = controllerWith({
      open: true,
      hit: null,
      generation: 1,
      groups: [{ source: 'command', status: 'pending', items: [] }],
      highlight: null,
    })
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={
          <button type="button" role="menuitem">
            小说动作
          </button>
        }
      />,
    )
    expect(screen.getByText('正在加载…')).toBeTruthy()
    const file = screen.getByRole('menuitem', { name: '文件' })
    const novel = screen.getByRole('menuitem', { name: '小说动作' })
    expect(file.compareDocumentPosition(novel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens the plugin file picker without registering a duplicate file command', () => {
    const onPickFiles = vi.fn()
    const { controller, raw } = controllerWith({ open: false, hit: null, generation: 0, groups: [], highlight: null })
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={onPickFiles}
        novel={null}
      />,
    )
    fireEvent.click(screen.getByRole('menuitem', { name: '文件' }))
    expect(onPickFiles).toHaveBeenCalledOnce()
    expect(raw.pick).not.toHaveBeenCalled()
  })

  it('routes keyboard arbitration and Escape to the host and close callback', () => {
    const onClose = vi.fn()
    const { controller, raw } = controllerWith({ open: true, hit: null, generation: 1, groups: [], highlight: null })
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={onClose}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'ArrowDown' })
    expect(raw.arbitrate).toHaveBeenCalledWith('down', false)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Tab', shiftKey: true })
    expect(raw.arbitrate).toHaveBeenCalledWith('tabBack', false)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('structures launcher sections cleanly (添加 -> 文件 -> 宿主添加 -> 指令 -> 小说) and stays clean in typed mode', () => {
    const { controller } = controllerWith({
      open: true,
      hit: null,
      generation: 1,
      groups: [
        {
          source: 'command',
          status: 'ready',
          items: [
            { name: 'goal', label: '目标', section: '添加', description: '设定长期目标' },
            { name: 'compact', label: '压缩', section: '指令', description: '总结上下文' },
          ],
        },
      ],
      highlight: null,
    })
    const { container, rerender } = render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={
          <button type="button" role="menuitem">
            小说动作
          </button>
        }
      />,
    )
    const sectionTitles = [...container.querySelectorAll('.novel-moyu-cmd-section-title')].map((el) => el.textContent)
    expect(sectionTitles).toEqual(['添加', '指令', '小说'])
    const items = screen.getAllByRole('menuitem').map((el) => el.textContent)
    expect(items[0]).toBe('文件')
    expect(items[1]).toContain('目标')
    expect(items[1]).toContain('goal')
    expect(items[2]).toContain('压缩')
    expect(items[3]).toBe('小说动作')

    // Typed / or @ mode (open=false, menu.open=true): hides launcher 文件 and 小说 items
    rerender(
      <MoyuCommandMenu
        open={false}
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={
          <button type="button" role="menuitem">
            小说动作
          </button>
        }
      />,
    )
    expect(screen.queryByRole('menuitem', { name: '文件' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '小说动作' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: /压缩/ })).toBeTruthy()
  })

  it('omits synthesized 文件 when host provides file and supports @ breadcrumbs + drill chevron', () => {
    const headers = new Map([
      [
        'mention',
        [
          { label: 'src', value: 'src' },
          { label: 'client', value: 'src/client', current: true },
        ],
      ],
    ])
    const { controller, raw } = controllerWith(
      {
        open: true,
        hit: null,
        generation: 1,
        groups: [
          {
            source: 'mention',
            status: 'ready',
            items: [
              { name: 'file', label: '文件' },
              { name: 'views', label: 'views', icon: 'folder', drill: true },
            ],
          },
        ],
        highlight: { source: 'mention', index: 1 },
      },
      headers,
    )
    render(
      <MoyuCommandMenu
        open
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    expect(screen.getAllByRole('menuitem', { name: /文件/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'src' }))
    expect(raw.pickCrumb).toHaveBeenCalledWith('mention', 0)
    fireEvent.click(screen.getByRole('button', { name: 'Tab' }))
    expect(raw.pick).toHaveBeenCalledWith('mention', 1, 'drill')
  })

  it('renders popup search only when configured, non-interactive group headers, active checkmark and selection', () => {
    const { popup, source, raw } = popupWith({
      open: true,
      command: 'model',
      status: 'ready',
      options: [
        { id: 'a', label: 'Alpha', group: { name: 'a', label: 'A group' } },
        { id: 'b', label: 'Beta', active: true, badge: 'PRO', detail: 'fast', group: { name: 'b', label: 'B group' } },
      ],
      search: '',
      searchLabels: { placeholder: 'Search models', empty: 'Empty', noResults: 'No results' },
      active: 1,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    const { container, rerender } = render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    expect(screen.getByText('A group').className).toBe('novel-moyu-menu-group')
    expect(screen.getByText('B group').className).toBe('novel-moyu-menu-group')
    expect(container.querySelectorAll('.novel-moyu-popup-check')).toHaveLength(1)
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'be' } })
    // 搜索归本地：宿主 search 不再被写；显示行按本地判据收窄（Alpha 不含 "be"）。
    expect(raw.setSearch).not.toHaveBeenCalled()
    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.getByText('Beta')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Beta/ }))
    // 选中落点 = 这一行在宿主空搜索行序里的下标（原始序 0=Alpha, 1=Beta）。
    expect(raw.select).toHaveBeenCalledWith(1)

    source.set({ ...source.getSnapshot(), searchLabels: null })
    rerender(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('reports successful popup settlement so the stage can drop stale overrides', async () => {
    const { popup, source, raw } = popupWith({
      open: true,
      command: 'model',
      status: 'ready',
      options: [{ id: 'a', label: 'Alpha' }],
      search: '',
      searchLabels: null,
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    raw.select.mockImplementation(async () => {
      // 宿主 settle 成功写回 CLOSED：`command` 也清空，回调只能靠收口前捕获的命令。
      source.set({ ...source.getSnapshot(), open: false, command: null })
    })
    const onPopupSettled = vi.fn()
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
        onPopupSettled={onPopupSettled}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    await waitFor(() => expect(onPopupSettled).toHaveBeenCalledWith('model'))
  })

  it('打开时高亮跟随宿主当前值行，回车选中的就是那一行', async () => {
    const { popup, raw } = popupWith({
      open: true,
      command: 'model',
      status: 'ready',
      options: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta' },
      ],
      search: '',
      searchLabels: null,
      active: 1, // 宿主 load 完成后指向「当前值」
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    const rows = screen.getAllByRole('button').filter((el) => el.classList.contains('novel-moyu-popup-option'))
    expect(rows.map((el) => el.classList.contains('is-active'))).toEqual([false, true])
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    await waitFor(() => expect(raw.select).toHaveBeenLastCalledWith(1))
  })

  it('搜索态的行序由本地定：前缀命中排前，回车 / 点击按 baseIndex 交给宿主', async () => {
    const { popup, raw } = popupWith({
      open: true,
      command: 'model',
      status: 'ready',
      // 加载序与本地评分序相反：detail 命中在前、前缀命中在后。
      options: [
        { id: 'z', label: 'Zeta', detail: 'deep source' },
        { id: 'd', label: 'DeepSeek V4' },
      ],
      search: '',
      searchLabels: { placeholder: 'Search models', empty: 'Empty', noResults: 'No results' },
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'deep' } })
    const rows = screen.getAllByRole('button').filter((el) => el.classList.contains('novel-moyu-popup-option'))
    expect(rows.map((el) => el.textContent.startsWith('DeepSeek V4'))).toEqual([true, false])

    // 回车：选中当前高亮（第一行 = 前缀命中），baseIndex 是 1。
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    await waitFor(() => expect(raw.select).toHaveBeenLastCalledWith(1))
    // 点击第二行：按该行的 baseIndex（0）选中，而不是本地行号。
    fireEvent.click(screen.getByRole('button', { name: /Zeta/ }))
    await waitFor(() => expect(raw.select).toHaveBeenLastCalledWith(0))
  })

  it('多词按 AND 过滤（本地不再依赖宿主的多词判据），无匹配时显示 noResults', () => {
    const { popup } = popupWith({
      open: true,
      command: 'model',
      status: 'ready',
      options: [
        { id: 'd', label: 'DeepSeek V4' },
        { id: 'c', label: 'DeepSeek Chat' },
      ],
      search: '',
      searchLabels: { placeholder: 'Search models', empty: 'Empty', noResults: 'No results' },
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    const box = screen.getByPlaceholderText('Search models')
    fireEvent.change(box, { target: { value: 'deep v4' } })
    expect(screen.getByText('DeepSeek V4')).toBeTruthy()
    expect(screen.queryByText('DeepSeek Chat')).toBeNull()
    fireEvent.change(box, { target: { value: 'nothing' } })
    expect(screen.getByText('No results')).toBeTruthy()
  })

  it('surfaces popup errors and retries', () => {
    const { popup, raw } = popupWith({
      open: true,
      command: 'model',
      status: 'failed',
      options: [],
      search: '',
      searchLabels: null,
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: 'catalog failed',
    })
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    expect(screen.getByText('catalog failed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(raw.retry).toHaveBeenCalledOnce()
  })

  it('requires acknowledgement before confirming a risky popup option', () => {
    const { popup, raw } = popupWith({
      open: true,
      command: 'permission',
      status: 'ready',
      options: [],
      search: '',
      searchLabels: null,
      active: 0,
      submitting: false,
      confirming: {
        id: 'danger',
        label: 'Danger',
        confirmation: {
          title: 'Sure?',
          description: 'Risk',
          acknowledgeLabel: 'I understand',
          cancelLabel: 'Cancel',
          confirmLabel: 'Confirm',
        },
      },
      acknowledged: false,
      error: null,
    })
    render(
      <MoyuCommandMenu
        open
        controller={null}
        popup={popup}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={null}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(raw.confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'I understand' }))
    expect(raw.acknowledge).toHaveBeenCalledWith(true)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(raw.confirm).toHaveBeenCalledOnce()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(raw.cancelConfirmation).toHaveBeenCalledOnce()
  })
})
