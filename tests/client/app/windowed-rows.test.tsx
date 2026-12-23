// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WindowedRows } from '../../../packages/client/src/app/WindowedRows.js'

const rows = (n: number): string[] => Array.from({ length: n }, (_, i) => `row-${i}`)

/** jsdom 没有 IntersectionObserver：这里跑的就是「观察器缺席 → 首段 + 展开按钮」那条降级路径。 */
function renderRows(items: readonly string[], active?: number) {
  return render(
    <WindowedRows rows={items} rowHeight={20} {...(active === undefined ? {} : { active })}>
      {(row) => <div key={row}>{row}</div>}
    </WindowedRows>,
  )
}

afterEach(cleanup)

describe('WindowedRows 分段挂载', () => {
  it('两段以内直接全量渲染，不出展开按钮', () => {
    renderRows(rows(80))
    expect(screen.getByText('row-0')).toBeTruthy()
    expect(screen.getByText('row-79')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('超过两段时只挂首段，按钮按范围展开对应段', () => {
    renderRows(rows(120))
    expect(screen.getByText('row-0')).toBeTruthy()
    expect(screen.getByText('row-39')).toBeTruthy()
    expect(screen.queryByText('row-40')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开 41–80' }))
    expect(screen.getByText('row-40')).toBeTruthy()
    expect(screen.getByText('row-79')).toBeTruthy()
    expect(screen.queryByText('row-80')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '展开 81–120' }))
    expect(screen.getByText('row-119')).toBeTruthy()
  })

  it('当前项所在段常驻，不需要展开', () => {
    renderRows(rows(120), 50)
    expect(screen.getByText('row-40')).toBeTruthy()
    expect(screen.getByText('row-79')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '展开 41–80' })).toBeNull()
    expect(screen.getByRole('button', { name: '展开 81–120' })).toBeTruthy()
  })

  it('段内行数变过后，旧实测高度不再占位（防滚动位置跳变）', () => {
    type IoEntry = { target: Element; isIntersecting: boolean; boundingClientRect: { height: number } }
    let ioCallback: ((entries: IoEntry[]) => void) | null = null
    const targets: Element[] = []
    const disconnect = vi.fn()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: IoEntry[]) => void) {
          ioCallback = cb
        }
        observe(el: Element): void {
          targets.push(el)
        }
        unobserve(el: Element): void {
          const at = targets.indexOf(el)
          if (at >= 0) targets.splice(at, 1)
        }
        disconnect = disconnect
      },
    )
    try {
      const view = (items: readonly string[]) => (
        <WindowedRows rows={items} rowHeight={20}>
          {(row) => <div key={row}>{row}</div>}
        </WindowedRows>
      )
      const { rerender, unmount, container } = render(view(rows(120)))
      // 第 3 段（81–120）移出可视区，实测高 800px（全表共用一个观察器，按 target 分派）。
      act(() => {
        const third = container.children[2] as HTMLElement
        if (ioCallback === null || !targets.includes(third)) throw new Error('第 3 段观察器未注册')
        ioCallback([{ target: third, isIntersecting: false, boundingClientRect: { height: 800 } }])
      })
      expect((container.children[2] as HTMLElement).style.height).toBe('800px')
      // 过滤后总行数落到 90（仍超两段）：第 3 段只剩 10 行，占位回到 10×20 而不是旧 800。
      rerender(view(rows(90)))
      expect((container.children[2] as HTMLElement).style.height).toBe('200px')
      // 全部卸载后断开共享观察器并释放单例
      unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
