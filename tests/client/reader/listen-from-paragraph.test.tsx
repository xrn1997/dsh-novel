// @vitest-environment jsdom
import { useRef } from 'react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  ListenFromButton,
  useListenFromParagraph,
} from '../../../packages/client/src/reader/views/listen-from-paragraph.js'
import type { ListenFromAt } from '../../../packages/client/src/reader/views/listen-from-paragraph.js'
import {
  resolveHoverAnchor,
  resolveSelectionAnchor,
} from '../../../packages/client/src/reader/views/listen-from-geometry.js'
import type { RectLike } from '../../../packages/client/src/reader/views/listen-from-geometry.js'
import { must } from '../../support/fixture.js'

/**
 * 「从本段听」：悬停微按钮与选区兜底的落点判定（`views/listen-from-paragraph.tsx`）。
 * ① 悬停 120ms 出现 / 离开 200ms 收起 / 移入按钮取消收起；
 * ② 鼠标拖选绝不弹选区钮；键盘划选与触屏选区弹备用胶囊并支持 Esc / 滚动 / 塌陷收起；
 * ③ 多栏跨页纯几何：右栏锚定右栏片段、屏外片段过滤、左缘不足降级 inset、避让翻页提示；
 * ④ 活跃块判据：showing ∧ busy 命中 `.novel-tts-live` / `.is-tts-live` 隐藏，暂停态仍显示；
 * ⑤ 摸鱼 `[data-turn-index]` + `[data-pidx]` 归属解析。
 */

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
}

function mockBox(element: Element, left: number, top: number, width: number, height: number): void {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(rect(left, top, width, height))
}

function paragraphOf(pidx: number): HTMLElement {
  return must(document.querySelector<HTMLElement>(`[data-pidx="${pidx}"]`), `paragraph ${pidx}`)
}

function mockDefaultBoxes(): void {
  mockBox(paragraphOf(7), 100, 100, 300, 24)
  mockBox(paragraphOf(9), 100, 140, 300, 24)
  mockBox(paragraphOf(4), 120, 200, 300, 24)
  mockBox(paragraphOf(5), 120, 240, 300, 24)
}

function hoverAt(element: Element, x = 150, y = 110): void {
  fireEvent.pointerMove(element, { pointerType: 'mouse', buttons: 0, clientX: x, clientY: y })
}

interface HarnessProps {
  liveActive?: boolean
  suppressed?: boolean
  onListen?: (at: ListenFromAt) => void
}

function Harness({ liveActive = false, suppressed = false, onListen = () => {} }: HarnessProps): ReactNode {
  const mountRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const listenFrom = useListenFromParagraph({
    containerRef,
    mountRef,
    kind: 'scroll',
    liveActive,
    suppressed,
  })
  return (
    <div ref={mountRef} data-testid="mount">
      <div ref={containerRef} data-testid="container">
        <div data-chapter="3">
          <p data-pidx="7">甲段文字，选它。</p>
          <p data-pidx="9">乙段文字。</p>
        </div>
        <div data-turn-index="2">
          <p className="novel-moyu-p" data-pidx="4">
            摸鱼段。
          </p>
          <p className="novel-moyu-p is-tts-live" data-pidx="5">
            正在念的摸鱼段。
          </p>
        </div>
      </div>
      <ListenFromButton
        at={listenFrom.at}
        variant="paper"
        buttonHandlers={listenFrom.buttonHandlers}
        onClear={listenFrom.clear}
        onListen={onListen}
      />
      <span data-testid="at">
        {listenFrom.at === null
          ? ''
          : `${listenFrom.at.chapterIndex}:${listenFrom.at.paragraphIndex}:${listenFrom.at.mode}`}
      </span>
      <button type="button" onClick={listenFrom.clear}>
        clear
      </button>
    </div>
  )
}

function selectElement(element: Element): void {
  const range = document.createRange()
  range.selectNodeContents(element)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function dispatchSelectionChange(): void {
  fireEvent(document, new Event('selectionchange'))
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  window.getSelection()?.removeAllRanges()
})

describe('悬停微按钮：延迟、收起与移入按钮', () => {
  it('悬停 120ms 淡入 24×24 耳机钮，离开 200ms 收起；指针移入按钮取消收起', () => {
    const onListen = vi.fn()
    render(<Harness onListen={onListen} />)
    mockDefaultBoxes()
    const p = paragraphOf(7)

    hoverAt(p)
    act(() => {
      vi.advanceTimersByTime(119)
    })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    const button = screen.getByRole('button', { name: '从本段听' })
    expect(button.className).toContain('is-hover')
    expect(screen.getByTestId('at').textContent).toBe('3:7:hover')

    // 指针移出正文：200ms 后收起；移入按钮取消收起
    hoverAt(document.body, 5, 5)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    fireEvent.pointerMove(button, { pointerType: 'mouse', buttons: 0, clientX: 80, clientY: 100 })
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(screen.getByRole('button', { name: '从本段听' }), '移入按钮取消收起').toBeTruthy()

    // 离开按钮 / 离开段落：重计 200ms 收起
    fireEvent.pointerLeave(button)
    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    // 再悬停并点击（含内部 svg）：起播并收起
    hoverAt(p)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    const next = screen.getByRole('button', { name: '从本段听' })
    const path = must(next.querySelector('svg path'), 'icon path')
    fireEvent.click(path)
    expect(onListen).toHaveBeenCalledWith(
      expect.objectContaining({ chapterIndex: 3, paragraphIndex: 7, mode: 'hover' }),
    )
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })

  it('同段内移动不抖动；跨栏长段移动重新锚定到指针所在片段', () => {
    render(<Harness />)
    const p = paragraphOf(7)
    const left = { left: 100, top: 100, right: 340, bottom: 400 }
    const right = { left: 404, top: 100, right: 644, bottom: 400 }
    vi.spyOn(p, 'getClientRects').mockReturnValue([left, right] as unknown as DOMRectList)
    mockBox(p, 100, 100, 544, 300)

    hoverAt(p, 200, 150)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    const button = screen.getByRole('button', { name: '从本段听' })
    const firstLeft = button.style.left

    // 同片段内移动：落点不变（不抖动）
    hoverAt(p, 210, 160)
    expect(screen.getByRole('button', { name: '从本段听' }).style.left).toBe(firstLeft)

    // 移到右栏片段：锚定到右栏而非左栏 / 负坐标
    hoverAt(p, 500, 150)
    const moved = screen.getByRole('button', { name: '从本段听' })
    expect(parseFloat(moved.style.left)).toBe(404 - 24 - 6)
    expect(parseFloat(moved.style.left)).toBeGreaterThan(0)
  })

  it('按下鼠标立即收起悬停钮', () => {
    render(<Harness />)
    mockDefaultBoxes()
    hoverAt(paragraphOf(7))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    fireEvent.pointerDown(paragraphOf(7), { pointerType: 'mouse', button: 0 })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })

  it('指针移出窗口（pointerout relatedTarget=null）延迟收起悬停钮', () => {
    render(<Harness />)
    mockDefaultBoxes()
    hoverAt(paragraphOf(7))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    fireEvent.pointerOut(paragraphOf(7), { pointerType: 'mouse', relatedTarget: null })
    act(() => {
      vi.advanceTimersByTime(199)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })
})

describe('选区兜底：鼠标拖选不弹，键盘 / 触屏弹胶囊', () => {
  it('鼠标拖选（pointerdown mouse + selectionchange + mouseup）不弹选区钮', () => {
    render(<Harness />)
    mockDefaultBoxes()
    const p = paragraphOf(7)
    fireEvent.pointerDown(p, { pointerType: 'mouse', button: 0 })
    selectElement(p)
    dispatchSelectionChange()
    fireEvent.mouseUp(p)
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
    expect(screen.getByTestId('at').textContent).toBe('')
  })

  it('键盘划选弹「从本段听」胶囊，点击起播；Esc / 塌陷 / 滚动收起', () => {
    const onListen = vi.fn()
    render(<Harness onListen={onListen} />)
    mockDefaultBoxes()
    const p = paragraphOf(9)
    selectElement(p)
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    const capsule = screen.getByRole('button', { name: '从本段听' })
    expect(capsule.className).toContain('is-selection')
    expect(screen.getByTestId('at').textContent).toBe('3:9:selection')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    // Esc 收起后下一次键盘划选（Shift）重新弹胶囊
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()

    // 选区塌陷即收
    window.getSelection()?.removeAllRanges()
    dispatchSelectionChange()
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    // 再次划选后滚动收起
    selectElement(p)
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    fireEvent.scroll(must(document.querySelector('[data-chapter="3"]'), 'chapter block'))
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    // 再次划选后点击起播
    selectElement(p)
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    fireEvent.click(screen.getByRole('button', { name: '从本段听' }))
    expect(onListen).toHaveBeenCalledWith(
      expect.objectContaining({ chapterIndex: 3, paragraphIndex: 9, mode: 'selection' }),
    )
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })

  it('触屏选区（pointerdown touch + selectionchange）弹胶囊', () => {
    render(<Harness />)
    mockDefaultBoxes()
    const p = paragraphOf(7)
    fireEvent.pointerDown(p, { pointerType: 'touch' })
    selectElement(p)
    dispatchSelectionChange()
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    expect(screen.getByTestId('at').textContent).toBe('3:7:selection')
  })

  it('摸鱼 [data-turn-index] + [data-pidx] 归属解析', () => {
    const onListen = vi.fn()
    render(<Harness onListen={onListen} />)
    mockDefaultBoxes()
    const p = paragraphOf(4)
    hoverAt(p)
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByTestId('at').textContent).toBe('2:4:hover')
    fireEvent.click(screen.getByRole('button', { name: '从本段听' }))
    expect(onListen).toHaveBeenCalledWith(
      expect.objectContaining({ chapterIndex: 2, paragraphIndex: 4, mode: 'hover' }),
    )
  })
})

describe('活跃块判据与浮层抑制', () => {
  it('showing ∧ busy 命中 .is-tts-live 隐藏，非活跃段显示；暂停态原段仍显示', () => {
    const view = render(<Harness liveActive />)
    mockDefaultBoxes()

    hoverAt(paragraphOf(5))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.queryByRole('button', { name: '从本段听' }), '正在念的段隐藏').toBeNull()

    hoverAt(paragraphOf(4))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' }), '非活跃段显示').toBeTruthy()

    view.rerender(<Harness />)
    // 暂停态：liveActive=false，原段仍可点
    hoverAt(paragraphOf(5))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' }), '暂停态原段仍显示').toBeTruthy()
  })

  it('悬停中的段落变成正在朗读块时立即隐藏', () => {
    const view = render(<Harness />)
    mockDefaultBoxes()
    hoverAt(paragraphOf(5))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    view.rerender(<Harness liveActive />)
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })

  it('已显示的悬停钮在浮层打开（suppressed 变真）时立即收起', () => {
    const view = render(<Harness />)
    mockDefaultBoxes()
    hoverAt(paragraphOf(4))
    act(() => {
      vi.advanceTimersByTime(120)
    })
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()
    view.rerender(<Harness suppressed />)
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })

  it('键盘选区落在活跃块不弹胶囊；浮层抑制时悬停与选区都不出钮', () => {
    const view = render(<Harness liveActive />)
    mockDefaultBoxes()
    selectElement(paragraphOf(5))
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    window.getSelection()?.removeAllRanges()
    view.rerender(<Harness suppressed />)
    hoverAt(paragraphOf(4))
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()

    selectElement(paragraphOf(4))
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    dispatchSelectionChange()
    expect(screen.queryByRole('button', { name: '从本段听' })).toBeNull()
  })
})

describe('多栏 / 降级纯几何', () => {
  const viewport = { width: 1000, height: 800 }
  const clip = { left: 100, top: 50, right: 800, bottom: 600 }

  it('跨栏长段：右栏悬停锚定右栏片段，屏外负坐标片段被过滤', () => {
    const fragments = [
      { left: -800, top: 100, right: -560, bottom: 400 },
      { left: 100, top: 100, right: 340, bottom: 400 },
      { left: 404, top: 100, right: 644, bottom: 400 },
    ]
    const page = { stageLeft: 62, spread: true, avoid: null }
    const right = resolveHoverAnchor({
      fragments,
      pointer: { x: 500, y: 160 },
      clip,
      viewport,
      page,
      lineHeight: 24,
    })
    expect(right).toEqual({ x: 404 - 30, y: 100, placement: 'gutter' })

    const left = resolveHoverAnchor({
      fragments,
      pointer: { x: 200, y: 160 },
      clip,
      viewport,
      page,
      lineHeight: 24,
    })
    expect(left, '双栏左栏：舞台左缘外仍有空间则贴正文左缘').toEqual({
      x: 100 - 30,
      y: 100,
      placement: 'gutter',
    })
  })

  it('滚动模式左侧空间不足自动降级 inset；空间足够用 gutter', () => {
    const wide = resolveHoverAnchor({
      fragments: [{ left: 100, top: 100, right: 400, bottom: 200 }],
      pointer: { x: 150, y: 110 },
      clip: { left: 0, top: 0, right: 800, bottom: 600 },
      viewport,
      containerLeft: 0,
      lineHeight: 24,
    })
    expect(wide).toEqual({ x: 70, y: 100, placement: 'gutter' })

    const narrow = resolveHoverAnchor({
      fragments: [{ left: 10, top: 100, right: 350, bottom: 200 }],
      pointer: { x: 50, y: 110 },
      clip: { left: 0, top: 0, right: 360, bottom: 600 },
      viewport: { width: 360, height: 800 },
      containerLeft: 0,
      lineHeight: 24,
    })
    expect(narrow).toEqual({ x: 10, y: 74, placement: 'inset' })
  })

  it('列表 / 引用缩进：gutter 从装饰块外缘起算，不让按钮占住标记或竖线的位置', () => {
    const anchor = resolveHoverAnchor({
      fragments: [{ left: 118, top: 100, right: 400, bottom: 200 }],
      pointer: { x: 150, y: 110 },
      clip: { left: 0, top: 0, right: 800, bottom: 600 },
      viewport,
      containerLeft: 0,
      gutterInset: 18,
      lineHeight: 24,
    })
    expect(anchor).toEqual({ x: 118 - 18 - 30, y: 100, placement: 'gutter' })
  })

  it('翻页左栏与左翻页提示重叠时降级 inset 并避让提示区域', () => {
    const avoid = { left: 30, top: 190, right: 54, bottom: 232 }
    const result = resolveHoverAnchor({
      fragments: [{ left: 60, top: 200, right: 400, bottom: 300 }],
      pointer: { x: 100, y: 210 },
      clip: { left: 40, top: 100, right: 500, bottom: 500 },
      viewport,
      page: { stageLeft: 20, spread: false, avoid },
      lineHeight: 24,
    })
    expect(result?.placement).toBe('inset')
    expect(result).not.toBeNull()
    const anchor = must(result, 'anchor')
    const button: RectLike = {
      left: anchor.x,
      top: anchor.y,
      right: anchor.x + 24,
      bottom: anchor.y + 24,
    }
    const overlaps =
      button.left < avoid.right && button.right > avoid.left && button.top < avoid.bottom && button.bottom > avoid.top
    expect(overlaps, 'inset 不得遮住翻页提示').toBe(false)
  })

  it('可见裁剪与纵坐标钳制：吸顶遮挡 / 底部钳制 / 非法行高兜底', () => {
    const clamped = resolveHoverAnchor({
      fragments: [{ left: 100, top: -20, right: 300, bottom: 100 }],
      pointer: { x: 150, y: 10 },
      clip: { left: 0, top: 0, right: 400, bottom: 600 },
      viewport: { width: 400, height: 800 },
      containerLeft: 0,
      lineHeight: 24,
    })
    expect(clamped?.y, '可见顶被吸顶条裁掉后钳到 clip.top + 2').toBe(2)

    const bottom = resolveHoverAnchor({
      fragments: [{ left: 100, top: 580, right: 300, bottom: 700 }],
      pointer: { x: 150, y: 590 },
      clip: { left: 0, top: 0, right: 400, bottom: 600 },
      viewport: { width: 400, height: 800 },
      containerLeft: 0,
      lineHeight: 24,
    })
    expect(bottom?.y).toBe(600 - 24 - 2)

    const invalidLineHeight = resolveHoverAnchor({
      fragments: [{ left: 100, top: 100, right: 300, bottom: 200 }],
      pointer: { x: 150, y: 110 },
      clip: { left: 0, top: 0, right: 400, bottom: 600 },
      viewport: { width: 400, height: 800 },
      containerLeft: 0,
      lineHeight: Number.NaN,
    })
    expect(invalidLineHeight?.y).toBe(100)

    expect(
      resolveHoverAnchor({
        fragments: [{ left: 100, top: 100, right: 300, bottom: 200 }],
        pointer: { x: 150, y: 110 },
        clip: { left: 0, top: 0, right: 50, bottom: 50 },
        viewport,
        lineHeight: 24,
      }),
      '与裁剪盒无交集的片段不算可见',
    ).toBeNull()
  })

  it('选区落点：选区包围盒中点下沿，量不到选区退回段落盒子并钳在可见盒内', () => {
    expect(
      resolveSelectionAnchor({
        selectionRect: { left: 100, top: 100, right: 180, bottom: 120 },
        fallbackRect: { left: 0, top: 0, right: 300, bottom: 24 },
        bounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      }),
    ).toEqual({ x: 140, y: 128 })

    expect(
      resolveSelectionAnchor({
        selectionRect: null,
        fallbackRect: { left: 200, top: 700, right: 400, bottom: 784 },
        bounds: { left: 0, top: 0, right: 300, bottom: 800 },
      }),
    ).toEqual({ x: 300 - 6 - 72, y: 800 - 6 - 36 })

    expect(
      resolveSelectionAnchor({
        selectionRect: { left: -80, top: 0, right: -20, bottom: 10 },
        fallbackRect: { left: 0, top: 0, right: 100, bottom: 24 },
        bounds: { left: 0, top: 0, right: 1000, bottom: 800 },
      }),
    ).toEqual({ x: 6 + 72, y: 18 })
  })

  it('选区胶囊按挂载可见盒（非零偏移、非满视口）钳制：四边都不越出挂载根', () => {
    const bounds = { left: 200, top: 100, right: 620, bottom: 560 }

    // 左缘贴边的窄选区：中点被推到 bounds.left + 6 + 72，换局部坐标后胶囊左缘仍 ≥ 6
    const nearLeft = resolveSelectionAnchor({
      selectionRect: { left: 204, top: 200, right: 214, bottom: 224 },
      fallbackRect: bounds,
      bounds,
    })
    expect(nearLeft).toEqual({ x: 278, y: 232 })
    expect(nearLeft.x - bounds.left).toBeGreaterThanOrEqual(6 + 72)

    // 右缘：不拿更宽的视口右缘当上限
    const nearRight = resolveSelectionAnchor({
      selectionRect: { left: 590, top: 200, right: 610, bottom: 224 },
      fallbackRect: bounds,
      bounds,
    })
    expect(nearRight).toEqual({ x: 620 - 6 - 72, y: 232 })
    expect(nearRight.x + 72).toBeLessThanOrEqual(bounds.right - 6)

    // 底边：胶囊底（y + 36）留在 bounds.bottom 内
    const nearBottom = resolveSelectionAnchor({
      selectionRect: { left: 300, top: 520, right: 360, bottom: 548 },
      fallbackRect: bounds,
      bounds,
    })
    expect(nearBottom).toEqual({ x: 330, y: 560 - 6 - 36 })
    expect(nearBottom.y + 36).toBeLessThanOrEqual(bounds.bottom - 6)

    // 极窄盒（宽不足两颗半宽 + 边距）：minX 兜底为盒左 + 半宽，不出现倒置区间发散
    const tiny = resolveSelectionAnchor({
      selectionRect: { left: 10, top: 10, right: 20, bottom: 20 },
      fallbackRect: bounds,
      bounds: { left: 100, top: 100, right: 140, bottom: 130 },
    })
    expect(tiny.x).toBeGreaterThanOrEqual(100)
    expect(tiny.y).toBeGreaterThanOrEqual(100)
  })

  it('悬停落点：宿主侧栏展开（面板左移至 260px）时，inset 与翻页避让均不越出舞台左缘', () => {
    const clip = { left: 260, top: 48, right: 620, bottom: 720 }
    const anchor = resolveHoverAnchor({
      fragments: [{ left: 264, top: 300, right: 580, bottom: 324 }],
      pointer: { x: 280, y: 312 },
      clip,
      viewport: { width: 1280, height: 800 },
      page: {
        stageLeft: 260,
        spread: false,
        // 极端高窄避让区压满左缘（上下空间不足，右侧也被夹紧），不得选到 stageLeft 左侧的 leftX
        avoid: { left: 260, top: 48, right: 610, bottom: 720 },
      },
      lineHeight: 24,
    })
    expect(anchor).not.toBeNull()
    expect(anchor?.placement).toBe('inset')
    expect(anchor?.x).toBeGreaterThanOrEqual(264)
  })
})
