// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { moyuReadingPositionAt } from '../../../packages/client/src/moyu/geometry.js'

/**
 * 舞台阅读位置的钉子：摸鱼只有一章摊在同一根滚动区里，段号按视口顶判（与阅读器滚动模式
 * **同一条** `crossedIndex` 判据），差别只在载体。判据本身在 `viewport-top.ts` 有自己的测试，
 * 这里只钉「载体换算 + 章号归属 + 坏值不参与」这三格。
 */

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }
}

function block(pid: string | null, top: number, height: number): HTMLElement {
  const el = document.createElement('p')
  if (pid !== null) el.setAttribute('data-pidx', pid)
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(top, height))
  return el
}

describe('摸鱼舞台的阅读位置（moyuReadingPositionAt）', () => {
  it('视口顶所在段：第 1 段离线、第 2 段跨线 → 第 2 段的 pidx', () => {
    const blocks = [block('0', -60, 20), block('1', -20, 40), block('2', 80, 20)]
    expect(moyuReadingPositionAt(blocks, 0, 3)).toEqual({ chapterIndex: 3, paragraphIndex: 1 })
  })

  it('空档归下一项（与阅读器同一条：上一段块尾已离线、下一段起点在下方）', () => {
    const blocks = [block('0', -60, 55), block('1', 10, 20)]
    expect(moyuReadingPositionAt(blocks, 0, 0)).toEqual({ chapterIndex: 0, paragraphIndex: 1 })
  })

  it('data-pidx 非整数的块不参与落点（坏值不许把起播段号带偏）', () => {
    const blocks = [block('abc', -60, 20), block('2', -20, 40)]
    expect(moyuReadingPositionAt(blocks, 0, 1)).toEqual({ chapterIndex: 1, paragraphIndex: 2 })
  })

  it('没有段块（轨迹页 / 正文未到）→ null，交给播放层的回退链', () => {
    expect(moyuReadingPositionAt([], 0, 0)).toBeNull()
    expect(moyuReadingPositionAt([block(null, 0, 20)], 0, 0)).toBeNull()
  })
})
