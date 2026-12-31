// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  PagedStageController,
  type PagedStageClock,
  type PagedStageConfig,
  type PagedStageGeometry,
  type StageSize,
} from '../../../packages/client/src/reader/paged-stage-controller.js'
import {
  computeSpreadLayout,
  firstParagraphInSpread,
  ratioForSpread,
  spreadForElementLeft,
  spreadForRatio,
} from '../../../packages/client/src/reader/reader-pagination.js'
import type { JumpTarget } from '../../../packages/client/src/reader/reader-session-types.js'

const STAGE: StageSize = { width: 1000, height: 620 }
const LAYOUT = computeSpreadLayout(900, 680, 'auto')
const SPREADS = 6
const TRACK_WIDTH = 5000

class FakeClock implements PagedStageClock {
  reduced = false
  private frame: { cb: () => void; cancelled: boolean } | null = null
  private readonly timers: Array<{ cb: () => void; ms: number; cancelled: boolean }> = []

  scheduleFrame(cb: () => void): () => void {
    const entry = { cb, cancelled: false }
    this.frame = entry
    return () => {
      entry.cancelled = true
      if (this.frame === entry) this.frame = null
    }
  }

  scheduleTimer(cb: () => void, ms: number): () => void {
    const entry = { cb, ms, cancelled: false }
    this.timers.push(entry)
    return () => {
      entry.cancelled = true
    }
  }

  prefersReducedMotion(): boolean {
    return this.reduced
  }

  runFrame(): void {
    const entry = this.frame
    this.frame = null
    if (entry !== null && !entry.cancelled) entry.cb()
  }

  runTimers(): void {
    for (const entry of this.timers.splice(0)) {
      if (!entry.cancelled) entry.cb()
    }
  }

  pendingTimerMs(): number[] {
    return this.timers.filter((entry) => !entry.cancelled).map((entry) => entry.ms)
  }
}

class FakeGeometry implements PagedStageGeometry {
  scrollWidth = 0
  readonly paragraphs = new Map<number, number>()
  readonly live = new Map<number, number>()
  readonly targets = new Map<string | null, number | null>()
  readonly revealCalls: number[] = []
  readonly paragraphCalls: number[] = []
  readonly liveCalls: number[] = []

  trackWidth(): number {
    return this.scrollWidth
  }

  targetLeft(anchorId: string | null): number | null {
    if (!this.targets.has(anchorId)) return null
    return this.targets.get(anchorId) ?? null
  }

  paragraphLeft(paragraphIndex: number): number | null {
    this.paragraphCalls.push(paragraphIndex)
    return this.paragraphs.get(paragraphIndex) ?? null
  }

  revealParagraphLeft(paragraphIndex: number): number | null {
    this.revealCalls.push(paragraphIndex)
    return this.paragraphs.get(paragraphIndex) ?? null
  }

  liveParagraphLeft(paragraphIndex: number): number | null {
    this.liveCalls.push(paragraphIndex)
    if (this.live.has(paragraphIndex)) return this.live.get(paragraphIndex) ?? null
    return this.paragraphs.get(paragraphIndex) ?? null
  }

  captureSpreadAnchor(spread: number, stride: number, contentWidth: number): number | null {
    if (this.paragraphs.size === 0) return null
    const spans = [...this.paragraphs].map(([paragraphIndex, left]) => ({
      paragraphIndex,
      left,
      right: left + 100,
    }))
    return firstParagraphInSpread(spans, spread, stride, contentWidth)
  }
}

interface Harness {
  controller: PagedStageController
  geometry: FakeGeometry
  clock: FakeClock
  onReportRatio: ReturnType<typeof vi.fn<(ratio: number) => void>>
  onChangeChapter: ReturnType<typeof vi.fn<(chapterIndex: number) => void>>
  onUserIntent: ReturnType<typeof vi.fn<() => void>>
  update: (patch: Partial<PagedStageConfig>) => void
  measure: () => void
}

function make(
  over: Partial<PagedStageConfig> = {},
  opts: { geometry?: FakeGeometry; clock?: FakeClock; stageSize?: StageSize } = {},
): Harness {
  const geometry = opts.geometry ?? new FakeGeometry()
  const clock = opts.clock ?? new FakeClock()
  const onReportRatio = vi.fn<(ratio: number) => void>()
  const onChangeChapter = vi.fn<(chapterIndex: number) => void>()
  const onUserIntent = vi.fn<() => void>()
  let current: PagedStageConfig = {
    chapterIndex: 0,
    totalChapters: 3,
    hasContent: true,
    originalPage: false,
    measure: 680,
    columnMode: 'auto',
    animation: 'none',
    initialRatio: 0,
    pageTarget: null,
    takeModeAnchor: null,
    listenParagraph: null,
    listenFollowing: false,
    onReportRatio,
    onTargetPlaced: null,
    onChangeChapter,
    onUserIntent,
    ...over,
  }
  const controller = new PagedStageController({
    geometry,
    clock,
    stageSize: opts.stageSize ?? STAGE,
    inputs: current,
  })
  const update = (patch: Partial<PagedStageConfig>): void => {
    current = { ...current, ...patch }
    controller.syncInputs(current)
  }
  const measure = (): void => {
    controller.requestMeasure()
    clock.runFrame()
  }
  return { controller, geometry, clock, onReportRatio, onChangeChapter, onUserIntent, update, measure }
}

function paginated(h: Harness): void {
  h.geometry.scrollWidth = TRACK_WIDTH
  h.geometry.paragraphs.set(0, 0)
}

describe('PagedStageController：跨章落页与边界', () => {
  it('首屏连续翻页同步推进两屏，首章首屏与末章末屏不越界', () => {
    const h = make()
    paginated(h)
    h.measure()
    expect(h.controller.state.pageCount).toEqual({ totalColumns: 11, totalSpreads: SPREADS })
    expect(h.controller.state.spreadIndex).toBe(0)
    expect(h.onReportRatio).not.toHaveBeenCalled()
    expect(h.controller.canPrev).toBe(false)
    expect(h.controller.canNext).toBe(true)

    h.controller.next()
    expect(h.onUserIntent).toHaveBeenCalledTimes(1)
    expect(h.controller.state.spreadIndex).toBe(1)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(1, SPREADS))

    h.controller.next()
    expect(h.controller.state.spreadIndex).toBe(2)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(2, SPREADS))

    h.controller.prev()
    expect(h.onUserIntent).toHaveBeenCalledTimes(3)
    expect(h.controller.state.spreadIndex).toBe(1)

    h.onChangeChapter.mockClear()
    h.onUserIntent.mockClear()
    const first = make()
    paginated(first)
    first.measure()
    first.controller.prev()
    expect(first.onUserIntent).toHaveBeenCalledTimes(1)
    expect(first.onChangeChapter).not.toHaveBeenCalled()
    expect(first.controller.state.spreadIndex).toBe(0)

    const last = make({ chapterIndex: 2, totalChapters: 3 })
    paginated(last)
    last.measure()
    for (let i = 0; i < SPREADS - 1; i++) last.controller.next()
    expect(last.controller.state.spreadIndex).toBe(SPREADS - 1)
    expect(last.controller.canNext).toBe(false)
    last.onChangeChapter.mockClear()
    last.onUserIntent.mockClear()
    last.onReportRatio.mockClear()
    last.controller.next()
    expect(last.onUserIntent).toHaveBeenCalledTimes(1)
    expect(last.onChangeChapter).not.toHaveBeenCalled()
    expect(last.onReportRatio).not.toHaveBeenCalled()
    expect(last.controller.state.spreadIndex).toBe(SPREADS - 1)

    const noToc = make({ totalChapters: 0 })
    noToc.measure()
    expect(noToc.controller.canNext).toBe(false)
    noToc.controller.next()
    expect(noToc.onChangeChapter).not.toHaveBeenCalled()
  })

  it('跨章落位：下一章落章首、回翻落末页并补报末页比例，跨章请求本身不写比例', () => {
    const h = make({ chapterIndex: 1, totalChapters: 3 })
    paginated(h)
    h.measure()
    expect(h.onReportRatio).not.toHaveBeenCalled()

    h.controller.prev()
    expect(h.onChangeChapter).toHaveBeenCalledWith(0)
    expect(h.onReportRatio).not.toHaveBeenCalled()

    h.update({ chapterIndex: 0 })
    h.controller.consumeModeAnchor()
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(SPREADS - 1)
    expect(h.onReportRatio).toHaveBeenCalledTimes(1)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(SPREADS - 1, SPREADS))

    h.onChangeChapter.mockClear()
    h.onReportRatio.mockClear()
    h.controller.next()
    expect(h.onChangeChapter).toHaveBeenCalledWith(1)
    expect(h.onReportRatio).not.toHaveBeenCalled()

    // 外部切章后 initialRatio 晚到也不能覆盖 pendingLand 的章首落位。
    h.update({ chapterIndex: 1, initialRatio: 0.9 })
    h.controller.consumeModeAnchor()
    h.controller.syncInitialRatio(0.9, 1)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(0)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(0)
  })

  it('跨章回翻未到货时不残留 pendingLand，后续新章按比例落位', () => {
    const h = make({ chapterIndex: 1, totalChapters: 4 })
    paginated(h)
    h.measure()
    h.controller.prev()
    expect(h.onChangeChapter).toHaveBeenCalledWith(0)

    h.update({ chapterIndex: 0, hasContent: false })
    h.controller.clearMeasurement()
    expect(h.controller.state.measuredChapter).toBe(-1)
    expect(h.controller.state.pageCount).toEqual({ totalColumns: 1, totalSpreads: 1 })

    h.update({ chapterIndex: 2, hasContent: true })
    h.controller.consumeModeAnchor()
    h.measure()
    expect(h.controller.state.measuredChapter).toBe(2)
    expect(h.controller.state.spreadIndex).toBe(0)
  })

  it('冷开恢复：正文到达时同章存档比例生效；已测量后 `initialRatio` 变化不挪走当前页', () => {
    const h = make({ chapterIndex: 0, totalChapters: 2, hasContent: false, initialRatio: 0 })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.controller.clearMeasurement()

    h.update({ hasContent: true, initialRatio: 0.75 })
    h.controller.syncInitialRatio(0.75, 0)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForRatio(0.75, SPREADS))
    expect(h.controller.state.spreadIndex).toBeGreaterThan(0)
    expect(h.onReportRatio).not.toHaveBeenCalled()

    h.update({ initialRatio: 0.1 })
    h.controller.syncInitialRatio(0.1, 0)
    expect(h.controller.state.spreadIndex).toBe(spreadForRatio(0.75, SPREADS))
  })
})

describe('PagedStageController：模式锚与重排', () => {
  it('挂载只消费一次模式锚；StrictMode 双跑拿到 null 不清掉第一次的锚', () => {
    let remaining: number | null = 1
    const take = vi.fn<(chapterIndex: number) => number | null>(() => {
      const value = remaining
      remaining = null
      return value
    })
    const h = make({ chapterIndex: 0, takeModeAnchor: take })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 2000)

    h.controller.consumeModeAnchor()
    expect(take).toHaveBeenCalledTimes(1)
    expect(take).toHaveBeenCalledWith(0)
    h.controller.consumeModeAnchor()
    expect(take).toHaveBeenCalledTimes(2)

    h.measure()
    expect(h.geometry.revealCalls).toEqual([1])
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))
  })

  it('听书跟随开启时模式锚仍只消费一次，但落页由当前高亮段决定', () => {
    const take = vi.fn<(chapterIndex: number) => number | null>(() => 1)
    const h = make({
      chapterIndex: 0,
      totalChapters: 2,
      takeModeAnchor: take,
      listenFollowing: true,
      listenParagraph: 2,
    })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 0)
    h.geometry.paragraphs.set(2, 2000)

    h.controller.consumeModeAnchor()
    expect(take).toHaveBeenCalledTimes(1)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))
    expect(h.geometry.revealCalls).toEqual([1])
  })

  it('同章调字号重排保持首段锚点所在页，不向回漂移', () => {
    let remaining: number | null = 1
    const take = vi.fn<(chapterIndex: number) => number | null>(() => {
      const value = remaining
      remaining = null
      return value
    })
    const h = make({ chapterIndex: 0, totalChapters: 2, takeModeAnchor: take })
    h.geometry.scrollWidth = 8000
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 2600)

    h.controller.consumeModeAnchor()
    h.measure()
    const spreads = h.controller.state.pageCount.totalSpreads
    expect(h.controller.state.spreadIndex).toBe(2)
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2600, LAYOUT.stride, spreads))

    h.geometry.paragraphs.set(1, 3800)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(3)
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(3800, LAYOUT.stride, spreads))
    expect(h.geometry.paragraphCalls).toContain(1)
    expect(h.geometry.revealCalls).toEqual([1])
  })

  it('切换章号时清掉旧章段落锚，新章无锚按比例落位', () => {
    const take = vi.fn<(chapterIndex: number) => number | null>().mockReturnValueOnce(1).mockReturnValue(null)
    const h = make({ chapterIndex: 0, totalChapters: 2, takeModeAnchor: take })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 2000)
    h.controller.consumeModeAnchor()
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))

    h.update({ chapterIndex: 1 })
    h.controller.consumeModeAnchor()
    h.controller.syncInitialRatio(0, 1)
    h.geometry.paragraphs.set(1, 3800)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(0)
  })
})

describe('PagedStageController：听书跟读翻页', () => {
  it('挂载时按高亮段对齐但不补报比例；跨章后对齐补报该页比例', () => {
    const h = make({ totalChapters: 2, listenParagraph: 2, listenFollowing: true })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(2, 2000)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))
    expect(h.onReportRatio).not.toHaveBeenCalled()

    h.update({ chapterIndex: 1, listenParagraph: 2, listenFollowing: true })
    h.controller.consumeModeAnchor()
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))
    expect(h.onReportRatio).toHaveBeenCalledTimes(1)
    expect(h.onReportRatio.mock.calls.at(-1)?.[0]).toBe(ratioForSpread(2, SPREADS))
  })

  it('跟随推进或定位时对齐高亮段并同步进度，同屏不重复上报', () => {
    const h = make()
    paginated(h)
    h.geometry.paragraphs.set(3, 3000)
    h.measure()
    h.onReportRatio.mockClear()
    h.onUserIntent.mockClear()

    h.update({ listenFollowing: true, listenParagraph: 3 })
    h.controller.followListen()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(3000, LAYOUT.stride, SPREADS))
    expect(h.onReportRatio).toHaveBeenCalledTimes(1)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(3, SPREADS))
    expect(h.onUserIntent).not.toHaveBeenCalled()

    h.onReportRatio.mockClear()
    h.controller.followListen()
    expect(h.onReportRatio).not.toHaveBeenCalled()

    h.geometry.paragraphs.set(3, 100)
    h.controller.followListen()
    expect(h.controller.state.spreadIndex).toBe(0)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(0, SPREADS))

    h.geometry.paragraphs.set(3, 3000)
    h.update({ listenFollowing: false })
    h.controller.followListen()
    expect(h.controller.state.spreadIndex).toBe(0)
  })
})

describe('PagedStageController：目标落位、探针与清空', () => {
  it('pageTarget 展开定位并按目标落屏，消费一次后不再重复落位与上报', () => {
    const target: JumpTarget = { index: 0, anchorId: 'pidx:1', offsetWithinNode: 0 }
    const onTargetPlaced = vi.fn<(target: JumpTarget) => void>()
    const h = make({ pageTarget: target, onTargetPlaced })
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 2000)
    h.geometry.targets.set('pidx:1', 2000)

    h.measure()
    expect(h.controller.state.spreadIndex).toBe(spreadForElementLeft(2000, LAYOUT.stride, SPREADS))
    expect(onTargetPlaced).toHaveBeenCalledTimes(1)
    expect(onTargetPlaced).toHaveBeenCalledWith(target)
    expect(h.onReportRatio).toHaveBeenCalledTimes(1)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(ratioForSpread(2, SPREADS))

    onTargetPlaced.mockClear()
    h.onReportRatio.mockClear()
    h.measure()
    expect(onTargetPlaced).not.toHaveBeenCalled()
    expect(h.onReportRatio).not.toHaveBeenCalled()
  })

  it('目标锚点缺席时落章首但仍通知已落位并补报比例', () => {
    const target: JumpTarget = { index: 0, anchorId: 'missing', offsetWithinNode: 0 }
    const onTargetPlaced = vi.fn<(target: JumpTarget) => void>()
    const h = make({ pageTarget: target, onTargetPlaced })
    paginated(h)
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(0)
    expect(onTargetPlaced).toHaveBeenCalledWith(target)
    expect(h.onReportRatio).toHaveBeenLastCalledWith(0)
  })

  it('阅读探针取当前屏首段；正文清空后探针为 null 且章节锚点失效、比例保留', () => {
    const h = make()
    h.geometry.scrollWidth = TRACK_WIDTH
    h.geometry.paragraphs.set(0, 0)
    h.geometry.paragraphs.set(1, 2000)
    expect(h.controller.probePosition()).toBeNull()
    h.measure()
    expect(h.controller.probePosition()).toEqual({ chapterIndex: 0, paragraphIndex: 0 })

    h.controller.next()
    h.controller.next()
    expect(h.controller.probePosition()).toEqual({ chapterIndex: 0, paragraphIndex: 1 })

    h.controller.clearMeasurement()
    expect(h.controller.state).toMatchObject({
      measuredChapter: -1,
      pageCount: { totalColumns: 1, totalSpreads: 1 },
      spreadIndex: 0,
    })
    expect(h.controller.probePosition()).toBeNull()

    h.update({ hasContent: true })
    h.controller.consumeModeAnchor()
    h.measure()
    expect(h.controller.state.spreadIndex).toBe(2)
  })
})

describe('PagedStageController：动效与舞台尺寸', () => {
  it('翻页动效记录 seq / 时长，连续翻页取消旧定时器，reduced motion 与 animation 切换清动效', () => {
    const clock = new FakeClock()
    const h = make({ animation: 'slide', totalChapters: 1 }, { clock })
    paginated(h)
    h.measure()

    h.controller.next()
    expect(h.controller.state.motion).toEqual({ seq: 1, kind: 'slide', dir: 'next', crossChapter: false })
    expect(clock.pendingTimerMs()).toEqual([340])

    h.controller.next()
    expect(h.controller.state.motion).toEqual({ seq: 2, kind: 'slide', dir: 'next', crossChapter: false })
    expect(clock.pendingTimerMs()).toEqual([340])
    clock.runTimers()
    expect(h.controller.state.motion).toBeNull()

    clock.reduced = true
    h.controller.next()
    expect(h.controller.state.motion).toBeNull()
    clock.reduced = false

    h.controller.prev()
    expect(h.controller.state.motion?.seq).toBe(3)
    h.controller.setAnimation('none')
    expect(h.controller.state.motion).toBeNull()
    expect(clock.pendingTimerMs()).toEqual([])
  })

  it('跨章动效带 crossChapter 并等待动画结束清除；末章翻页不触发动效', () => {
    const clock = new FakeClock()
    const h = make({ chapterIndex: 1, totalChapters: 3, animation: 'flip' }, { clock })
    paginated(h)
    h.measure()
    for (let i = 0; i < SPREADS - 1; i++) h.controller.next()
    h.controller.next()
    expect(h.onChangeChapter).toHaveBeenCalledWith(2)
    expect(h.controller.state.motion).toEqual({ seq: SPREADS, kind: 'flip', dir: 'next', crossChapter: true })
    expect(clock.pendingTimerMs()).toEqual([620])
    h.controller.finishMotion(SPREADS)
    expect(h.controller.state.motion).toBeNull()
    expect(clock.pendingTimerMs()).toEqual([])

    const last = make({ chapterIndex: 2, totalChapters: 3, animation: 'flip' })
    last.measure()
    last.controller.next()
    expect(last.controller.state.motion).toBeNull()
    expect(last.onChangeChapter).not.toHaveBeenCalled()
  })

  it('原版页强制单页；舞台尺寸变更跨过阈值才切换布局，零尺寸回退默认', () => {
    const pdf = make({ originalPage: true, columnMode: 'double' })
    expect(pdf.controller.layout.columnsPerSpread).toBe(1)

    const h = make()
    expect(h.controller.state.stageSize).toEqual(STAGE)
    h.controller.resizeStage(0, 0)
    expect(h.controller.state.stageSize).toEqual(STAGE)
    h.controller.resizeStage(1001, 621)
    expect(h.controller.state.stageSize).toEqual(STAGE)
    h.controller.resizeStage(700, 600)
    expect(h.controller.state.stageSize).toEqual({ width: 700, height: 600 })
    expect(h.controller.layout.columnsPerSpread).toBe(1)

    const wide = make({ columnMode: 'double' })
    wide.controller.resizeStage(500, 400)
    expect(wide.controller.layout.columnsPerSpread).toBe(1)
    wide.controller.resizeStage(700, 400)
    expect(wide.controller.layout.columnsPerSpread).toBe(2)
  })
})
