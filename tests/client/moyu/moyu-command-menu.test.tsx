// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MenuState } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { MoyuInputTriggerController, MoyuPopupController } from '../../../src/client/moyu/host.js'
import { MoyuCommandMenu } from '../../../src/client/moyu/views/moyu-command-menu.js'

function store<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (next: T) => { value = next; for (const listener of [...listeners]) listener() },
  }
}

function controllerWith(state: MenuState, initialHeaders?: Map<string, readonly { label: string; value: string; current?: boolean }[]>) {
  const menu = store(state)
  const headers = store<ReadonlyMap<string, readonly { label: string; value: string; current?: boolean }[]>>(initialHeaders ?? new Map())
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

const anchor = { left: 10, right: 20, top: 30, bottom: 40 }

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
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={() => undefined} onPickFiles={() => undefined} novel={<button type="button" role="menuitem">小说动作</button>} />)
    expect(screen.getByText('正在加载…')).toBeTruthy()
    const file = screen.getByRole('menuitem', { name: '文件' })
    const novel = screen.getByRole('menuitem', { name: '小说动作' })
    expect(file.compareDocumentPosition(novel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('opens the plugin file picker without registering a duplicate file command', () => {
    const onPickFiles = vi.fn()
    const { controller, raw } = controllerWith({ open: false, hit: null, generation: 0, groups: [], highlight: null })
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={() => undefined} onPickFiles={onPickFiles} novel={null} />)
    fireEvent.click(screen.getByRole('menuitem', { name: '文件' }))
    expect(onPickFiles).toHaveBeenCalledOnce()
    expect(raw.pick).not.toHaveBeenCalled()
  })

  it('routes keyboard arbitration and Escape to the host and close callback', () => {
    const onClose = vi.fn()
    const { controller, raw } = controllerWith({ open: true, hit: null, generation: 1, groups: [], highlight: null })
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={onClose} onPickFiles={() => undefined} novel={null} />)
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
      groups: [{
        source: 'command',
        status: 'ready',
        items: [
          { name: 'goal', label: '目标', section: '添加', description: '设定长期目标' },
          { name: 'compact', label: '压缩', section: '指令', description: '总结上下文' },
        ],
      }],
      highlight: null,
    })
    const { container, rerender } = render(
      <MoyuCommandMenu
        open
        anchor={anchor}
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={<button type="button" role="menuitem">小说动作</button>}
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
        anchor={anchor}
        controller={controller}
        popup={null}
        onClose={() => undefined}
        onPickFiles={() => undefined}
        novel={<button type="button" role="menuitem">小说动作</button>}
      />,
    )
    expect(screen.queryByRole('menuitem', { name: '文件' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '小说动作' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: /压缩/ })).toBeTruthy()
  })

  it('omits synthesized 文件 when host provides file and supports @ breadcrumbs + drill chevron', () => {
    const headers = new Map([['mention', [{ label: 'src', value: 'src' }, { label: 'client', value: 'src/client', current: true }]]])
    const { controller, raw } = controllerWith({
      open: true,
      hit: null,
      generation: 1,
      groups: [{
        source: 'mention',
        status: 'ready',
        items: [
          { name: 'file', label: '文件' },
          { name: 'views', label: 'views', icon: 'folder', drill: true },
        ],
      }],
      highlight: { source: 'mention', index: 1 },
    }, headers)
    render(<MoyuCommandMenu open anchor={anchor} controller={controller} popup={null} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
      searchMode: 'substring',
      active: 1,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    const { container, rerender } = render(<MoyuCommandMenu open anchor={anchor} controller={null} popup={popup} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
    expect(screen.getByText('A group').className).toBe('novel-moyu-menu-group')
    expect(screen.getByText('B group').className).toBe('novel-moyu-menu-group')
    expect(container.querySelectorAll('.novel-moyu-popup-check')).toHaveLength(1)
    fireEvent.change(screen.getByPlaceholderText('Search models'), { target: { value: 'be' } })
    expect(raw.setSearch).toHaveBeenCalledWith('be')
    fireEvent.click(screen.getByRole('button', { name: /Beta/ }))
    expect(raw.select).toHaveBeenCalledWith(1)

    source.set({ ...source.getSnapshot(), searchLabels: null })
    rerender(<MoyuCommandMenu open anchor={anchor} controller={null} popup={popup} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
      searchMode: 'substring',
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    raw.select.mockImplementation(async () => {
      source.set({ ...source.getSnapshot(), open: false })
    })
    const onPopupSettled = vi.fn()
    render(<MoyuCommandMenu open anchor={anchor} controller={null} popup={popup} onClose={() => undefined} onPickFiles={() => undefined} novel={null} onPopupSettled={onPopupSettled} />)
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    await waitFor(() => expect(onPopupSettled).toHaveBeenCalledWith('model'))
  })

  it('surfaces popup errors and retries', () => {
    const { popup, raw } = popupWith({
      open: true, command: 'model', status: 'failed', options: [], search: '', searchLabels: null,
      searchMode: 'substring', active: 0, submitting: false, confirming: null, acknowledged: false, error: 'catalog failed',
    })
    render(<MoyuCommandMenu open anchor={anchor} controller={null} popup={popup} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
      searchMode: 'substring',
      active: 0,
      submitting: false,
      confirming: {
        id: 'danger', label: 'Danger',
        confirmation: { title: 'Sure?', description: 'Risk', acknowledgeLabel: 'I understand', cancelLabel: 'Cancel', confirmLabel: 'Confirm' },
      },
      acknowledged: false,
      error: null,
    })
    render(<MoyuCommandMenu open anchor={anchor} controller={null} popup={popup} onClose={() => undefined} onPickFiles={() => undefined} novel={null} />)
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
