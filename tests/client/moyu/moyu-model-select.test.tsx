// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MoyuEffortChoice, MoyuModelRoute } from '../../../packages/client/src/moyu/choices.js'
import { MOYU_CSS } from '../../../packages/client/src/styles.js'
import { MoyuModelSelect } from '../../../packages/client/src/moyu/views/moyu-model-select.js'

afterEach(cleanup)

const ROUTE_V4: MoyuModelRoute = {
  provider: 'deepseek',
  providerName: 'DeepSeek',
  model: 'v4',
  name: 'DeepSeek V4',
  defaultEffort: 'high',
  efforts: [
    { id: 'low', name: '低' },
    { id: 'high', name: '高' },
  ],
}

const ROUTE_FLASH: MoyuModelRoute = {
  provider: 'deepseek',
  providerName: 'DeepSeek',
  model: 'v4-flash',
  name: 'DeepSeek V4 Flash',
  efforts: [],
}

const EFFORTS: readonly MoyuEffortChoice[] = [
  { effort: 'low', label: '低' },
  { effort: 'high', label: '高' },
]

function Harness({
  routes = [ROUTE_V4, ROUTE_FLASH],
  current = ROUTE_V4,
  efforts = EFFORTS,
  effortLabel = '高',
  effectiveEffort = 'high',
  onSelect = vi.fn(),
}: {
  routes?: readonly MoyuModelRoute[]
  current?: MoyuModelRoute | null
  efforts?: readonly MoyuEffortChoice[]
  effortLabel?: string | undefined
  effectiveEffort?: string | undefined
  onSelect?: (selection: { provider: string; model: string; reasoningEffort?: string }) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <MoyuModelSelect
      open={open}
      onOpenChange={setOpen}
      disabled={false}
      groups={routes.length === 0 ? [] : [{ id: 'deepseek', name: 'DeepSeek', routes }]}
      current={current}
      effectiveEffort={effectiveEffort}
      effortChoices={efforts}
      effortLabel={effortLabel}
      onSelect={onSelect}
    />
  )
}

describe('MoyuModelSelect', () => {
  it('触发器分别呈现模型名与静音推理等级（无中点连接）', () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })
    expect(trigger.querySelector('.novel-moyu-model-name')?.textContent).toBe('DeepSeek V4')
    expect(trigger.querySelector('.novel-moyu-model-effort')?.textContent).toBe('高')
    expect(trigger.textContent).not.toContain('·')
  })

  it('先展示「模型 / 推理等级」二层入口，点击分别下钻，支持返回与 Escape 逐层退回', () => {
    const onSelect = vi.fn()
    render(<Harness onSelect={onSelect} />)
    const trigger = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })

    fireEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: /模型/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /推理等级/ })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio', { name: 'DeepSeek V4 Flash' })).toBeNull()

    // 下钻推理等级并选「低」
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    expect(screen.getByRole('menuitemradio', { name: '高' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: '低' }))
    expect(onSelect).toHaveBeenCalledWith({ provider: 'deepseek', model: 'v4', reasoningEffort: 'low' })
    expect(screen.queryByRole('menu')).toBeNull()

    // 再开一次，下钻「模型」后按 Escape 先退回根面板，再按一次才关闭
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek V4 Flash' })).toBeTruthy()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.getByRole('menuitem', { name: /模型/ })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio', { name: 'DeepSeek V4 Flash' })).toBeNull()
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('无当前模型时直开模型面板；当前模型无推理元数据时不列推理等级行', () => {
    render(<Harness current={null} efforts={[]} effortLabel={undefined} effectiveEffort={undefined} />)
    fireEvent.click(screen.getByRole('button', { name: '请选择模型' }))
    expect(screen.queryByRole('menuitem', { name: /推理等级/ })).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek V4 Flash' })).toBeTruthy()
  })

  it('模型超过 4 项时显示搜索框，支持子串过滤与方向键/Enter 选择', () => {
    const routes: MoyuModelRoute[] = [
      ROUTE_V4,
      ROUTE_FLASH,
      { provider: 'deepseek', providerName: 'DeepSeek', model: 'v4-mini', name: 'DeepSeek V4 Mini', efforts: [] },
      { provider: 'deepseek', providerName: 'DeepSeek', model: 'coder', name: 'DeepSeek Coder', efforts: [] },
      { provider: 'deepseek', providerName: 'DeepSeek', model: 'reasoner', name: 'DeepSeek Reasoner', efforts: [] },
    ]
    const onSelect = vi.fn()
    render(<Harness routes={routes} onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))

    const search = screen.getByRole('searchbox', { name: '搜索模型…' })
    fireEvent.change(search, { target: { value: 'reason' } })
    expect(screen.getByRole('menuitemradio', { name: 'DeepSeek Reasoner' })).toBeTruthy()
    expect(screen.queryByRole('menuitemradio', { name: 'DeepSeek Coder' })).toBeNull()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith({ provider: 'deepseek', model: 'reasoner' })
  })
})

/** 本仓样式表没有 id 选择器、没有内联定位、也没有 !important：层叠只由「类选择器个数 +
 *  先后顺序」决定，这里照这个口径复算一条属性。 */
function winningDeclaration(css: string, classes: readonly string[], property: string): string | null {
  let best: { weight: number; order: number; value: string } | null = null
  let order = 0
  // 注释里也会写类名（本文档化的样式表就是），先剥注释再解析。
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)
  for (const rule of rules) {
    const [, selectorList = '', declarations = ''] = rule
    const declared = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(declarations)
    if (declared === null) continue
    const value = declared[1]
    if (value === undefined) continue
    order += 1
    for (const raw of selectorList.split(',')) {
      const selector = raw.trim()
      // 元素带上的类 ⊇ 选择器点名的类才算命中（`.a.b` 不命中只有 `.a` 的元素），
      // 前缀不算同名（`.a-x` 不等于 `.a`）。
      const selectorClasses = [...selector.matchAll(/\.([\w-]+)(?![\w-])/g)].flatMap((one) =>
        one[1] === undefined ? [] : [one[1]],
      )
      if (selectorClasses.length === 0) continue
      if (!selectorClasses.every((one) => classes.includes(one))) continue
      const weight = selectorClasses.length
      if (best === null || weight > best.weight || (weight === best.weight && order >= best.order)) {
        best = { weight, order, value: value.trim() }
      }
    }
  }
  return best?.value ?? null
}

describe('MoyuModelSelect 菜单面定位', () => {
  it('菜单同一枚元素吃两个类：共享菜单面 + 自己的定位类', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' }))
    const surface = document.querySelector('.novel-moyu-menu-surface')
    expect(surface?.classList.contains('novel-moyu-model-menu')).toBe(true)
  })

  // 回归钉：模型菜单曾整块点不出来——共享菜单面（给 JS 定位的 fixed 菜单用）排在样式表更后面，
  // 同优先级把 absolute 盖成 fixed，`bottom: calc(100% + 6px)` 随之按视口算，菜单落到视口上方
  // 外侧被裁掉。定位必须由复合选择器持有：与共享面的先后顺序无关。
  it('模型菜单的定位归自己：绝对定位贴着触发器，不被共享菜单面盖成 fixed', () => {
    expect(winningDeclaration(MOYU_CSS, ['novel-moyu-menu-surface', 'novel-moyu-model-menu'], 'position')).toBe(
      'absolute',
    )
    expect(winningDeclaration(MOYU_CSS, ['novel-moyu-menu-surface', 'novel-moyu-model-menu'], 'z-index')).toBe('1120')
    expect(winningDeclaration(MOYU_CSS, ['novel-moyu-menu-surface', 'novel-moyu-model-menu'], 'bottom')).toBe(
      'calc(100% + 6px)',
    )
    // 共享菜单面自身仍是 fixed（moyu-menu.tsx 用 moyuMenuPlacementOf 写 left/top）。
    expect(winningDeclaration(MOYU_CSS, ['novel-moyu-menu-surface'], 'position')).toBe('fixed')
  })
})
