// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { moyuMenuPlacementOf, moyuPointMenuPlacementOf } from '../../../packages/client/src/moyu/views/moyu-menu.js'
import {
  moyuComposerInsetOf,
  moyuFollowScrollTopOf,
  moyuReadingPositionAt,
} from '../../../packages/client/src/moyu/geometry.js'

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

describe('听书跟段的落位算式（moyuFollowScrollTopOf）', () => {
  const box = { clientHeight: 600, scrollHeight: 3000 }

  it('正在念的段已完整落在安全带内 → 不动视口', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 400, top: 100, height: 40 })).toBeNull()
    // 贴着安全带边沿也算看见了
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 400, top: 32, height: 536 })).toBeNull()
  })

  it('段在可视带下方 → 居中', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 0, top: 900, height: 40 })).toBe(620)
  })

  it('段在可视带上方 → 居中（不写成负滚动位）', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 100, top: -60, height: 40 })).toBe(0)
  })

  it('段比可视带还高 → 对齐段首，不把段首居中推出视口', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 0, top: 500, height: 700 })).toBe(468)
  })

  it('目标位越过滚动区末尾 → 钳到最大滚动位', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 2900, top: 900, height: 40 })).toBe(2400)
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 0, top: 900, height: 40, scrollHeight: 500 })).toBe(0)
  })
})

describe('听书落位要扣掉吸底输入座', () => {
  const box = { clientHeight: 600, scrollHeight: 3000 }

  it('原始视口里没越底的段，被输入座挡住时也要滚进剩下的可见带', () => {
    // 500 + 40 没越出 600 的视口底，但输入座吃掉 120 → 可见带底 448，段已被挡住
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 0, top: 500, height: 40, bottomInset: 120 })).toBe(280)
    // 扣掉输入座后仍完整落在带内 → 不动
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 100, top: 100, height: 40, bottomInset: 120 })).toBeNull()
  })

  it('输入座吃满可视带 → 跟也无处可落，交给手动定位', () => {
    expect(moyuFollowScrollTopOf({ ...box, scrollTop: 0, top: 900, height: 40, bottomInset: 600 })).toBeNull()
  })
})

describe('吸底输入座的可视高度（moyuComposerInsetOf）', () => {
  it('按座的上沿量：滚动区视口底 − 座上沿', () => {
    const scroll = document.createElement('div')
    const seat = document.createElement('div')
    seat.setAttribute('data-novel-moyu-seat', '')
    scroll.appendChild(seat)
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 600 })
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(120, 600))
    vi.spyOn(seat, 'getBoundingClientRect').mockReturnValue(rect(560, 160))
    expect(moyuComposerInsetOf(scroll)).toBe(160)
  })

  it('滚动区里没有座（轨迹分栏把座放在滚动区外）→ 0', () => {
    const scroll = document.createElement('div')
    Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 600 })
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rect(0, 600))
    expect(moyuComposerInsetOf(scroll)).toBe(0)
  })
})

describe('摸鱼菜单位置', () => {
  const wide = { width: 1280, height: 900 }
  const narrow = { width: 360, height: 700 }
  const unmeasured = { width: 0, height: 0 }

  it('自动对齐优先靠左，右侧越界时改靠右，窄屏选较宽一侧并限制宽度', () => {
    const box = (left: number, right: number) => ({ left, right, top: 12, bottom: 40 })
    expect(moyuMenuPlacementOf(box(200, 232), wide, 'below')).toEqual({ left: 200, top: 44, maxWidth: 360 })
    expect(moyuMenuPlacementOf(box(1230, 1262), wide, 'below')).toEqual({ right: 18, top: 44, maxWidth: 360 })
    expect(moyuMenuPlacementOf(box(100, 130), narrow, 'above')).toEqual({ left: 100, bottom: 692, maxWidth: 252 })
    expect(moyuMenuPlacementOf(box(648, 676), wide, 'below', 'end')).toEqual({ right: 604, top: 44, maxWidth: 360 })
    expect(moyuMenuPlacementOf(box(300, 330), narrow, 'below', 'end')).toEqual({ right: 30, top: 44, maxWidth: 322 })
    expect(moyuMenuPlacementOf(box(40, 72), unmeasured, 'below')).toEqual({ left: 40, top: 44 })
  })

  it('状态坞菜单以触发钮为中心，两端均保留视口边距', () => {
    const centered = (left: number, right: number) =>
      moyuMenuPlacementOf({ left, right, top: 700, bottom: 722 }, wide, 'above', 'center', 300)
    expect(centered(500, 560)).toEqual({ left: 380, maxWidth: 360, bottom: 204 })
    expect(centered(12, 60).left).toBe(8)
    expect(centered(1220, 1268).left).toBe(972)
    expect(
      moyuMenuPlacementOf(
        { left: 12, right: 60, top: 700, bottom: 722 },
        { width: 375, height: 700 },
        'above',
        'center',
        308,
      ).left,
    ).toBe(8)
  })

  it('右键菜单贴右左移，贴底翻到上方，静态渲染沿用光标位置', () => {
    const point = (x: number, y: number, viewport = { width: 800, height: 600 }) =>
      moyuPointMenuPlacementOf({ x, y }, viewport, { width: 200, height: 150 })
    expect(point(100, 100)).toEqual({ left: 100, top: 100 })
    expect(point(780, 100)).toEqual({ left: 592, top: 100 })
    expect(point(100, 560)).toEqual({ left: 100, top: 410 })
    expect(point(40, 30, unmeasured)).toEqual({ left: 40, top: 30 })
  })
})
