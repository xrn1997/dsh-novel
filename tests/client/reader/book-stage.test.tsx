// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps, ReactElement } from 'react'
import { DEFAULT_PREFS, normalizeMeasure, prefsStore, setPref } from '../../../packages/client/src/app/store.js'
import * as stageDom from '../../../packages/client/src/reader/paged-stage-dom.js'
import { BookStage } from '../../../packages/client/src/reader/views/BookStage.js'
import { PrefsPanel } from '../../../packages/client/src/reader/views/PrefsPanel.js'
import { FakeResizeObserver } from './reader-fakes.js'
import { last, must, pick } from '../../support/fixture.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'

const SAMPLE_CHAPTER: ChapterContent = {
  kind: 'text',
  text: '第一段正文。\n第二段正文。\n第三段正文。',
}

type ReportPosition = ComponentProps<typeof BookStage>['session']['reportPosition']

/** 舞台的基线 props：用例只覆写与行为有关的差异项，避免每条重复二十行。 */
type StageOptions = Partial<
  Pick<
    ComponentProps<typeof BookStage>,
    'listenParagraph' | 'listenFollowing' | 'keyboardBlocked' | 'onUserIntent' | 'onViewportShift'
  >
> & {
  chapterIndex?: number
  totalChapters?: number
  content?: ChapterContent | null
  fontSize?: number
  measure?: number
  animation?: ComponentProps<typeof BookStage>['prefs']['pageAnimation']
  initialRatio?: number
  takeModeAnchor?: (index: number) => number | null
  onChangeChapter?: (index: number) => void
  reportPosition?: ReportPosition
}

function stage({
  chapterIndex = 0,
  totalChapters = 3,
  content = SAMPLE_CHAPTER,
  fontSize = 18,
  measure = 680,
  animation = 'none',
  initialRatio = 0,
  takeModeAnchor = () => null,
  onChangeChapter = () => {},
  reportPosition = () => {},
  ...over
}: StageOptions = {}): ReactElement {
  const toc = Array.from({ length: totalChapters }, (_, i) => ({ name: `第${i + 1}章`, url: String(i) }))
  return (
    <BookStage
      bookKey="book-1"
      state={{
        currentChapter: chapterIndex,
        toc,
        chapters: toc.map((_, i) => (i === chapterIndex ? content : null)),
        loadingIdx: null,
        error: null,
      }}
      prefs={{ ...DEFAULT_PREFS, fontSize, measure, pageAnimation: animation }}
      session={{
        currentPosition: { chapterIndex, offsetRatio: initialRatio },
        requestJump: onChangeChapter,
        reportPosition,
        takeModeAnchorFor: takeModeAnchor,
        pageTargetPlaced: () => {},
      }}
      anchors={{ chapterRefs: { current: [] }, bodyRef: { current: null }, stageProbeRef: { current: null } }}
      listenParagraph={null}
      listenFollowing={false}
      keyboardBlocked={false}
      onNavigate={() => {}}
      onUserIntent={() => {}}
      {...over}
    />
  )
}

describe('PrefsPanel reading mode & page animation', () => {
  beforeEach(() => {
    setPref({ ...DEFAULT_PREFS })
  })
  afterEach(() => {
    cleanup()
    setPref({ ...DEFAULT_PREFS })
  })

  it('toggles readingMode to page and exposes the page column & animation options', () => {
    const view = render(<PrefsPanel zIndex={11} />)
    // 默认滚动模式下不展示翻页动效与分栏选项
    expect(view.queryByText('拟真翻书')).toBeNull()
    expect(view.queryByText('单页')).toBeNull()

    fireEvent.click(view.getByText('翻页阅读'))
    expect(prefsStore.get().readingMode).toBe('page')
    expect(view.getByText('自动')).toBeTruthy()
    expect(view.getByText('单页')).toBeTruthy()
    expect(view.getByText('双页')).toBeTruthy()
    expect(view.getByText('拟真翻书')).toBeTruthy()
    expect(view.getByText('顺滑平移')).toBeTruthy()
    expect(view.getByText('极速直切')).toBeTruthy()

    fireEvent.click(view.getByText('单页'))
    expect(prefsStore.get().pageColumns).toBe('single')

    fireEvent.click(view.getByText('顺滑平移'))
    expect(prefsStore.get().pageAnimation).toBe('slide')

    fireEvent.click(view.getByText('极速直切'))
    expect(prefsStore.get().pageAnimation).toBe('none')
  })

  it('exposes Moyu as the third mode with its own presentation controls', () => {
    const onClose = vi.fn()
    setPref({ readingMode: 'page' })
    const view = render(<PrefsPanel zIndex={11} onClose={onClose} />)
    const moyuButton = view.getByRole('button', { name: /摸鱼模式/ })
    fireEvent.click(moyuButton)
    expect(prefsStore.get()).toMatchObject({ readingMode: 'moyu', lastNormalMode: 'page' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.getByText('呈现风格')).toBeTruthy()
    expect(view.getByText('输出节奏')).toBeTruthy()
    fireEvent.click(view.getByText('紧凑日志流'))
    fireEvent.click(view.getByText('即时直出'))
    expect(prefsStore.get()).toMatchObject({ moyuStyle: 'compact', moyuReveal: 'instant' })
    expect(view.getByRole('button', { name: /摸鱼模式/, pressed: true })).toBeTruthy()
  })

  it('supports Night paper swatch, collapsible custom HSL/Hex picker, and Reset Defaults', () => {
    const view = render(<PrefsPanel zIndex={11} />)
    fireEvent.click(view.getByRole('button', { name: '夜间' }))
    expect(prefsStore.get().paperColor).toBe('#111315')

    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    expect(view.getByLabelText('十六进制色值')).toBeTruthy()
    fireEvent.change(view.getByLabelText('十六进制色值'), { target: { value: 'eef1f7' } })
    expect(prefsStore.get().paperColor).toBe('#eef1f7')

    fireEvent.click(view.getByRole('button', { name: '恢复默认设置' }))
    expect(prefsStore.get()).toEqual(DEFAULT_PREFS)
  })

  it('keeps custom paper color isolated from presets and restores it on re-selecting Custom', () => {
    const view = render(<PrefsPanel zIndex={11} />)
    fireEvent.click(view.getByRole('button', { name: '夜间' }))
    fireEvent.click(view.getByRole('button', { name: '淡绿' }))
    expect(prefsStore.get().customPaperColor).toBeNull()
    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    fireEvent.change(view.getByLabelText('十六进制色值'), { target: { value: 'eef1f7' } })
    expect(prefsStore.get().paperColor).toBe('#eef1f7')
    expect(prefsStore.get().customPaperColor).toBe('#eef1f7')
    fireEvent.click(view.getByRole('button', { name: '米黄' }))
    expect(prefsStore.get().paperColor).toBe('#f7f3e8')
    expect(prefsStore.get().customPaperColor).toBe('#eef1f7')
    expect(view.queryByLabelText('十六进制色值')).toBeNull()

    // 4. 点回「自定义纸张色」：立即恢复 #eef1f7 并展开取色器；再点一次可收起且保持 #eef1f7
    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    expect(prefsStore.get().paperColor).toBe('#eef1f7')
    expect(view.getByLabelText('十六进制色值')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    expect(view.queryByLabelText('十六进制色值')).toBeNull()
    expect(prefsStore.get().paperColor).toBe('#eef1f7')

    // 5. 恢复默认设置清空 customPaperColor 并收起取色器
    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    fireEvent.click(view.getByRole('button', { name: '恢复默认设置' }))
    expect(prefsStore.get()).toEqual(DEFAULT_PREFS)
    expect(view.queryByLabelText('十六进制色值')).toBeNull()
  })

  it('supports typing 6-digit hex without 3-digit early rewrite and preserves hue/saturation from white preset', () => {
    const view = render(<PrefsPanel zIndex={11} />)
    fireEvent.click(view.getByRole('button', { name: '纯白' }))
    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))

    // 从纯白起手拖动色相与饱和度滑杆不会卡死在 0，降低亮度后产出对应色相的颜色
    const hue = view.getByLabelText('色相') as HTMLInputElement
    const sat = view.getByLabelText('饱和') as HTMLInputElement
    const light = view.getByLabelText('亮度') as HTMLInputElement
    fireEvent.change(hue, { target: { value: '120' } })
    expect(hue.value).toBe('120')
    fireEvent.change(sat, { target: { value: '80' } })
    expect(sat.value).toBe('80')
    fireEvent.change(light, { target: { value: '90' } })
    expect(prefsStore.get().paperColor).toBe('#d1fad1')

    // 逐字符手打 6 位 Hex 到第 3 位时不提前展开成 #11aa22
    const hexInput = view.getByLabelText('十六进制色值') as HTMLInputElement
    fireEvent.focus(hexInput)
    fireEvent.change(hexInput, { target: { value: '1A2' } })
    expect(hexInput.value).toBe('1A2')
    expect(prefsStore.get().paperColor).toBe('#d1fad1')
    fireEvent.change(hexInput, { target: { value: '1A2B3C' } })
    expect(prefsStore.get().paperColor).toBe('#1a2b3c')

    // 3 位简写在失焦时提交展开
    fireEvent.change(hexInput, { target: { value: 'eef' } })
    fireEvent.blur(hexInput)
    expect(prefsStore.get().paperColor).toBe('#eeeeff')
    expect(hexInput.value).toBe('EEEEFF')
  })

  it('migrates legacy non-preset paperColor into customPaperColor when switching to a preset', () => {
    setPref({ ...DEFAULT_PREFS, paperColor: '#d8e6f2', customPaperColor: null })
    const view = render(<PrefsPanel zIndex={11} />)
    fireEvent.click(view.getByRole('button', { name: '夜间' }))
    expect(prefsStore.get().paperColor).toBe('#111315')
    expect(prefsStore.get().customPaperColor).toBe('#d8e6f2')

    fireEvent.click(view.getByRole('button', { name: '自定义纸张色' }))
    expect(prefsStore.get().paperColor).toBe('#d8e6f2')
  })
})

// 落页、重排保锚和比例边界由 paged-stage-controller.test.ts 验证。这里保留真实渲染、按键与会话回报。
function multiPageTrack(): void {
  const createGeometry = stageDom.createDomStageGeometry
  vi.spyOn(stageDom, 'createDomStageGeometry').mockImplementation((track) => ({
    ...createGeometry(track),
    trackWidth: () => 5000,
    liveParagraphLeft: (index) => (index === 2 ? 2600 : null),
  }))
}

function firstVisiblePage(container: HTMLElement): number {
  const label = must(container.querySelector('[data-novel-page-num]'), '页码').textContent
  return Number(label.match(/\d+/)?.[0])
}

describe('BookStage interactions and animation modes', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('翻页动画中不复制正文，动画结束后可以向前跨章', () => {
    vi.useFakeTimers()
    try {
      const onChangeChapter = vi.fn()
      const onUserIntent = vi.fn()
      const view = render(stage({ chapterIndex: 1, animation: 'flip', onChangeChapter, onUserIntent }))
      fireEvent.click(view.getByLabelText('下一页'))
      expect(onUserIntent).toHaveBeenCalledTimes(1)
      expect(onChangeChapter).toHaveBeenCalledWith(2)
      expect(view.getAllByText('第一段正文。')).toHaveLength(1)
      act(() => {
        vi.advanceTimersByTime(700)
      })
      fireEvent.keyDown(document, { key: 'ArrowLeft' })
      expect(onChangeChapter).toHaveBeenLastCalledWith(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('respects keyboardBlocked when a modal or drawer is open', () => {
    const onChangeChapter = vi.fn()
    render(stage({ measure: 36, keyboardBlocked: true, onChangeChapter }))

    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(onChangeChapter).not.toHaveBeenCalled()
  })

  it('正文和存档一起到达时恢复页码，键盘连续翻页按当前章回报进度', async () => {
    multiPageTrack()
    const reportPosition = vi.fn<ReportPosition>()
    const view = render(stage({ content: null, reportPosition }))
    view.rerender(stage({ initialRatio: 0.75, reportPosition }))
    await waitFor(() => expect(firstVisiblePage(view.container)).toBeGreaterThan(1))
    const start = firstVisiblePage(view.container)
    expect(reportPosition).not.toHaveBeenCalled()

    act(() => {
      fireEvent.keyDown(document, { key: 'ArrowLeft' })
      fireEvent.keyDown(document, { key: 'ArrowLeft' })
    })
    expect(firstVisiblePage(view.container)).toBeLessThan(start)
    expect(reportPosition).toHaveBeenCalledTimes(2)
    expect(reportPosition).toHaveBeenLastCalledWith(0, expect.any(Number))
    expect(last(reportPosition.mock.calls)[1]).toBeLessThan(pick(reportPosition.mock.calls, 0)[1])
  })

  it('窗口缩放后按舞台实测宽度在单页和双页间切换', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const view = render(stage())
    const root = must(view.container.querySelector<HTMLElement>('[data-novel-book-stage]'), '翻页舞台')
    const rect = vi.spyOn(root, 'getBoundingClientRect')
    const resize = (width: number) => {
      rect.mockReturnValue(new DOMRect(0, 0, width, 600))
      act(() => FakeResizeObserver.fire?.())
    }
    resize(700)
    expect(root.dataset.pageLayout).toBe('single')
    resize(1200)
    expect(root.dataset.pageLayout).toBe('spread')
  })

  it('听书跟随消费模式锚，换章后把高亮段的落页进度报给新章', async () => {
    multiPageTrack()
    const reportPosition = vi.fn<ReportPosition>()
    const takeModeAnchor = vi.fn(() => 1)
    const common = { listenParagraph: 2, listenFollowing: true, reportPosition, takeModeAnchor }
    const view = render(stage(common))
    await waitFor(() =>
      expect(view.container.querySelector('[data-novel-book-track][aria-busy="false"]')).not.toBeNull(),
    )
    expect(takeModeAnchor).toHaveBeenCalledExactlyOnceWith(0)
    expect(reportPosition).not.toHaveBeenCalled()
    view.rerender(stage({ ...common, chapterIndex: 1 }))
    await waitFor(() => expect(reportPosition).toHaveBeenCalledWith(1, expect.any(Number)))
    expect(last(reportPosition.mock.calls)[1]).toBeGreaterThan(0)
    expect(firstVisiblePage(view.container)).toBeGreaterThan(1)
  })

  it('目录已就绪但章正文失败（loading=false, content=null）时不显示「目录加载中…」', () => {
    const view = render(stage({ totalChapters: 2, content: null, measure: 36 }))
    expect(view.container.textContent).not.toContain('目录加载中')
  })

  it('点击页脚图标只翻一次；翻页、重排和换章都清除旧浮钮，仅点击触发接管', async () => {
    multiPageTrack()
    const onViewportShift = vi.fn()
    const onUserIntent = vi.fn()
    const common = { onUserIntent, onViewportShift }
    const view = render(stage(common))
    await waitFor(() =>
      expect(view.container.querySelector('[data-novel-book-track][aria-busy="false"]')).not.toBeNull(),
    )
    const shell = must(view.container.querySelector<HTMLElement>('[data-novel-book-shell]'), 'book shell')
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 600))
    const svg = must(view.getByLabelText('下一页').querySelector('svg'), 'next icon')
    const before = firstVisiblePage(view.container)
    onViewportShift.mockClear()
    fireEvent.click(svg, { clientX: 900 })
    expect(firstVisiblePage(view.container)).toBeGreaterThan(before)
    expect(onViewportShift).toHaveBeenCalled()
    expect(onUserIntent).toHaveBeenCalledTimes(1)

    onViewportShift.mockClear()
    onUserIntent.mockClear()
    view.rerender(stage({ ...common, fontSize: 22 }))
    await waitFor(() => expect(onViewportShift).toHaveBeenCalled())
    expect(onUserIntent).not.toHaveBeenCalled()
    onViewportShift.mockClear()
    view.rerender(stage({ ...common, chapterIndex: 1, fontSize: 22 }))
    expect(onViewportShift).toHaveBeenCalled()
    expect(onUserIntent).not.toHaveBeenCalled()
  })
})

describe('normalizeMeasure legacy migration & clamping', () => {
  it('migrates legacy em tiers, scales other small values, clamps out-of-range px, and handles invalid input', () => {
    expect(normalizeMeasure(28)).toBe(520)
    expect(normalizeMeasure(32)).toBe(600)
    expect(normalizeMeasure(36)).toBe(680)
    expect(normalizeMeasure(44)).toBe(820)
    expect(normalizeMeasure(40)).toBe(720)
    expect(normalizeMeasure(10)).toBe(320)
    expect(normalizeMeasure(680)).toBe(680)
    expect(normalizeMeasure(200)).toBe(320)
    expect(normalizeMeasure(3000)).toBe(1400)
    expect(normalizeMeasure(0)).toBe(DEFAULT_PREFS.measure)
    expect(normalizeMeasure(-10)).toBe(DEFAULT_PREFS.measure)
    expect(normalizeMeasure(Number.NaN)).toBe(DEFAULT_PREFS.measure)
    expect(normalizeMeasure('680')).toBe(DEFAULT_PREFS.measure)
    expect(normalizeMeasure(undefined)).toBe(DEFAULT_PREFS.measure)
  })
})
