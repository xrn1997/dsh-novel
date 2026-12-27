// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
  it('短列表直接可见，长列表可逐段展开至末尾', () => {
    const short = renderRows(rows(8))
    expect(screen.getByText('row-7')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    short.unmount()
    renderRows(rows(200))
    expect(screen.getByText('row-0')).toBeTruthy()
    expect(screen.queryByText('row-199')).toBeNull()
    const more = screen.getAllByRole('button', { name: /展开/ })
    for (const button of more) fireEvent.click(button)
    expect(screen.getAllByText(/^row-/)).toHaveLength(200)
    expect(screen.getByText('row-199')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('当前项在列表中段时也无需手动展开', () => {
    renderRows(rows(200), 110)
    expect(screen.getByText('row-110')).toBeTruthy()
    expect(screen.queryByText('row-199')).toBeNull()
  })
})
