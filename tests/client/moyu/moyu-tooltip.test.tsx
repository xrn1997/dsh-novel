// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MoyuTooltip } from '../../../packages/client/src/moyu/views/moyu-tooltip.js'

/** 气泡挂在舞台根内（`[data-novel-moyu]`）：真实调用点都在这棵子树里，测试按同一形状摆。 */
function Stage({ children }: { children: ReactNode }): ReactNode {
  return <div data-novel-moyu>{children}</div>
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('MoyuTooltip', () => {
  it('悬停满延迟才出现 role=tooltip，离开即收起', () => {
    render(
      <Stage>
        <MoyuTooltip label="上一章">
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    const trigger = screen.getByRole('button')

    fireEvent.mouseOver(trigger)
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.getByRole('tooltip').textContent).toContain('上一章')

    fireEvent.mouseOut(trigger)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('延时窗口内翻成 disabled 就不弹（计时器回调自己再判一次）', () => {
    const { rerender } = render(
      <Stage>
        <MoyuTooltip label="上一章">
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    fireEvent.mouseOver(screen.getByRole('button'))
    rerender(
      <Stage>
        <MoyuTooltip label="上一章" disabled>
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('显示期间翻成 disabled 立刻收起，不等 mouseleave', () => {
    const { rerender } = render(
      <Stage>
        <MoyuTooltip label="上一章">
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    fireEvent.mouseOver(screen.getByRole('button'))
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByRole('tooltip')).toBeTruthy()

    rerender(
      <Stage>
        <MoyuTooltip label="上一章" disabled>
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('脱离舞台树时不弹、也不往 body 注入节点（token 读空 + 越界注入都不做）', () => {
    const { container } = render(
      <MoyuTooltip label="上一章">
        <button type="button">上</button>
      </MoyuTooltip>,
    )
    fireEvent.mouseOver(screen.getByRole('button'))
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
  })

  it('卸载时清掉的气泡不会留在舞台上', () => {
    const { unmount } = render(
      <Stage>
        <MoyuTooltip label="上一章">
          <button type="button">上</button>
        </MoyuTooltip>
      </Stage>,
    )
    fireEvent.mouseOver(screen.getByRole('button'))
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByRole('tooltip')).toBeTruthy()
    unmount()
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
  })
})
