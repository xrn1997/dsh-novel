import { describe, expect, it } from 'vitest'
import type { SelectOption } from '@deepseek-ai/dsh-client-commands/client'
import type { PopupState } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { MoyuPopupController } from '../../../packages/client/src/moyu/host.js'
import { popupNavOf, popupRows } from '../../../packages/client/src/moyu/popup-nav.js'

const options: readonly SelectOption[] = [
  { id: 'b1', label: 'Beta', group: { name: 'b', label: 'B group' } },
  { id: 'a1', label: 'Alpha', group: { name: 'a', label: 'A group' } },
  { id: 'b2', label: 'Bravo', group: { name: 'b', label: 'B group' } },
  { id: 'a2', label: 'Alpine', group: { name: 'a', label: 'A group' } },
]

describe('popupRows：显示行与 baseIndex', () => {
  it('空搜索 = 原始分组序；baseIndex 是宿主空搜索行序里的扁平下标', () => {
    expect(popupRows(options, '').map((row) => [row.option.id, row.baseIndex])).toEqual([
      ['b1', 0],
      ['b2', 1],
      ['a1', 2],
      ['a2', 3],
    ])
  })

  it('组不连续时按宿主 groupOptions 的首次出现分组；baseIndex 与分组后的扁平序一致', () => {
    const mixed: readonly SelectOption[] = [
      { id: 'x1', label: 'X1', group: { name: 'x', label: 'X' } },
      { id: 'y1', label: 'Y1', group: { name: 'y', label: 'Y' } },
      { id: 'x2', label: 'X2', group: { name: 'x', label: 'X' } },
    ]
    // 宿主空搜索 = groupOptions 后扁平：[x1, x2, y1]
    expect(popupRows(mixed, '').map((row) => [row.option.id, row.baseIndex])).toEqual([
      ['x1', 0],
      ['x2', 1],
      ['y1', 2],
    ])
    // 搜索后的 baseIndex 仍指向宿主那一序，而不是原始数组下标
    expect(popupRows(mixed, 'y').map((row) => [row.option.id, row.baseIndex])).toEqual([['y1', 2]])
  })

  it('组内按分数排序（前缀 < label 子串 < detail 子串 < 模糊），同分保持原始序', () => {
    const ranked: readonly SelectOption[] = [
      { id: 'detail', label: 'Zeta', detail: 'deep source' },
      { id: 'substring', label: 'My DeepSeek' },
      { id: 'prefix', label: 'DeepSeek V4' },
      { id: 'fuzzy', label: 'D-e-e-p' },
      { id: 'other', label: 'Unrelated' },
    ]
    expect(popupRows(ranked, 'deep').map((row) => row.option.id)).toEqual(['prefix', 'substring', 'detail', 'fuzzy'])
    // 同分按原始序
    expect(popupRows(ranked, 'e').map((row) => row.option.id)).toEqual([
      'detail',
      'substring',
      'prefix',
      'fuzzy',
      'other',
    ])
  })

  it('多词按 AND 判成员，组序不变', () => {
    const multi: readonly SelectOption[] = [
      { id: 'yes', label: 'DeepSeek V4', group: { name: 'g', label: 'G' } },
      { id: 'partial', label: 'DeepSeek Chat', group: { name: 'g', label: 'G' } },
      { id: 'detail', label: 'Only Detail', detail: 'supports v4', group: { name: 'g', label: 'G' } },
    ]
    expect(popupRows(multi, 'deep v4').map((row) => row.option.id)).toEqual(['yes'])
  })
})

function fakePopup(initial: readonly SelectOption[]): {
  popup: MoyuPopupController
  calls: { select: number[]; highlight: number[] }
  setState: (next: Partial<PopupState>) => void
} {
  let snapshot: PopupState = {
    open: true,
    command: 'model',
    status: 'ready',
    options: initial,
    search: '',
    searchLabels: null,
    active: 0,
    submitting: false,
    confirming: null,
    acknowledged: false,
    error: null,
  }
  const calls = { select: [] as number[], highlight: [] as number[] }
  const popup = {
    state: {
      getSnapshot: (): PopupState => snapshot,
      subscribe: (): (() => void) => () => undefined,
    },
    setSearch: (): void => undefined,
    move: (): void => undefined,
    highlight: (index: number): void => {
      calls.highlight.push(index)
    },
    select: async (index: number): Promise<void> => {
      calls.select.push(index)
      snapshot = { ...snapshot, open: false }
    },
    acknowledge: (): void => undefined,
    cancelConfirmation: (): void => undefined,
    confirm: async (): Promise<void> => undefined,
    retry: (): void => undefined,
    dismiss: (): void => undefined,
  } as unknown as MoyuPopupController
  return {
    popup,
    calls,
    setState: (next) => {
      snapshot = { ...snapshot, ...next }
    },
  }
}

describe('popupNavOf：本地高亮与选中落点', () => {
  it('同一弹窗共用一份导航；空导航不炸', async () => {
    const { popup } = fakePopup(options)
    expect(popupNavOf(popup)).toBe(popupNavOf(popup))
    const empty = popupNavOf(null)
    expect(empty.rows()).toEqual([])
    expect(empty.activeIndex()).toBe(0)
    await expect(empty.pick()).resolves.toBeUndefined()
  })

  it('搜索按本地行号走，选中把 baseIndex 交给宿主（顺序与宿主重排无关）', async () => {
    // 加载序：detail 命中在前、前缀命中在后；本地排序把前缀提到第一行。
    const ranked: readonly SelectOption[] = [
      { id: 'detail', label: 'Zeta', detail: 'deep source' },
      { id: 'prefix', label: 'DeepSeek V4' },
    ]
    const { popup, calls } = fakePopup(ranked)
    const nav = popupNavOf(popup)
    nav.setSearch('deep')
    expect(nav.rows().map((row) => row.option.id)).toEqual(['prefix', 'detail'])
    await nav.pick()
    expect(calls.select).toEqual([1]) // prefix 的 baseIndex 是 1
    expect(calls.highlight).toEqual([]) // 没有移动就不打扰宿主
  })

  it('↑↓ 按显示行移动并夹取 / 环绕；hover 设置高亮；host 收到的是 baseIndex', () => {
    const ranked: readonly SelectOption[] = [
      { id: 'detail', label: 'Zeta', detail: 'deep source' },
      { id: 'prefix', label: 'DeepSeek V4' },
    ]
    const { popup, calls } = fakePopup(ranked)
    const nav = popupNavOf(popup)
    nav.setSearch('deep')
    nav.move(1)
    expect(nav.activeIndex()).toBe(1)
    expect(calls.highlight.at(-1)).toBe(0) // 第二行 detail 的 baseIndex 是 0
    nav.move(1) // 环绕回第一行
    expect(nav.activeIndex()).toBe(0)
    expect(calls.highlight.at(-1)).toBe(1)
    nav.hover(1)
    expect(nav.activeIndex()).toBe(1)
    expect(calls.highlight.at(-1)).toBe(0)
  })

  it('搜索词变化回到第一行；行数缩小时高亮夹取到最后一行', () => {
    const { popup, setState } = fakePopup(options)
    const nav = popupNavOf(popup)
    nav.move(3)
    expect(nav.activeIndex()).toBe(3)
    setState({ options: options.slice(0, 2) })
    expect(nav.rows()).toHaveLength(2)
    expect(nav.activeIndex()).toBe(1)
    nav.setSearch('b')
    expect(nav.activeIndex()).toBe(0)
  })

  it('submitting / confirming 期间与宿主同样不动搜索与高亮', () => {
    const { popup, setState } = fakePopup(options)
    const nav = popupNavOf(popup)
    setState({ submitting: true })
    nav.setSearch('al')
    nav.move(1)
    expect(nav.state.get().search).toBe('')
    expect(nav.activeIndex()).toBe(0)
    setState({ submitting: false, confirming: { id: 'x', label: 'X' } })
    nav.setSearch('al')
    nav.move(1)
    expect(nav.state.get().search).toBe('')
    expect(nav.activeIndex()).toBe(0)
  })
})
