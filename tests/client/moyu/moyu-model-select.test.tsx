// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MoyuEffortChoice, MoyuModelRoute } from '../../../packages/client/src/moyu/choices.js'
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
  it('触发器展示当前模型与推理等级', () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })
    expect(trigger.textContent).toContain('DeepSeek V4')
    expect(trigger.textContent).toContain('高')
  })

  it('先展示「模型 / 推理等级」二层入口，点击分别下钻，支持返回与 Escape 逐层退回', () => {
    const onSelect = vi.fn()
    render(<Harness onSelect={onSelect} />)
    const trigger = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })

    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /模型/ }))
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
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: /模型/ }))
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
