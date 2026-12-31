import { createStore, type StoreApi } from 'zustand/vanilla'
import { shallow } from 'zustand/vanilla/shallow'
import type { PageAnimation, PageColumns } from '../app/store.js'
import {
  computePageCount,
  computeSpreadLayout,
  ratioForSpread,
  spreadForElementLeft,
  spreadForRatio,
} from './reader-pagination.js'
import type { PageCount, SpreadLayout } from './reader-pagination.js'
import type { JumpTarget } from './reader-session-types.js'
import type { ReadingPosition } from './reading-probe.js'

/**
 * 翻页舞台无头状态机（零 React / 零 DOM）：托管跨章落页、模式段落锚消费、同章重排保锚、
 * 页位与展开索引切换、听书跟读翻页、pendingLand、动效 seq / timer 与对外语义命令。
 * 视图只经窄几何缝喂入测量并订阅状态；DOM 量法住 `paged-stage-dom.ts`，行为可进程内直测。
 */

export interface StageSize {
  width: number
  height: number
}

export interface TurnMotion {
  seq: number
  kind: 'flip' | 'slide'
  dir: 'next' | 'prev'
  crossChapter: boolean
}

export interface PagedStageState {
  stageSize: StageSize
  pageCount: PageCount
  spreadIndex: number
  measuredChapter: number
  layoutVersion: number
  motion: TurnMotion | null
}

export interface PagedStageConfig {
  chapterIndex: number
  totalChapters: number
  hasContent: boolean
  originalPage: boolean
  measure: number
  columnMode: PageColumns
  animation: PageAnimation
  initialRatio: number
  pageTarget: JumpTarget | null
  takeModeAnchor: ((chapterIndex: number) => number | null) | null
  listenParagraph: number | null
  listenFollowing: boolean
  onReportRatio: (ratio: number) => void
  onTargetPlaced: ((target: JumpTarget) => void) | null
  onChangeChapter: (nextChapter: number) => void
  onUserIntent: () => void
}

/** 窄 DOM 几何缝：控制器只问「轨道多宽、锚点/段落在哪一屏、当前屏首段是谁」。 */
export interface PagedStageGeometry {
  trackWidth(): number
  targetLeft(anchorId: string | null): number | null
  paragraphLeft(paragraphIndex: number): number | null
  revealParagraphLeft(paragraphIndex: number): number | null
  liveParagraphLeft(paragraphIndex: number): number | null
  captureSpreadAnchor(spread: number, stride: number, contentWidth: number, epoch: number): number | null
}

export interface PagedStageClock {
  scheduleFrame(cb: () => void): () => void
  scheduleTimer(cb: () => void, ms: number): () => void
  prefersReducedMotion(): boolean
}

export interface PagedStageControllerOptions {
  geometry: PagedStageGeometry
  inputs: PagedStageConfig
  stageSize?: StageSize | undefined
  clock?: PagedStageClock | undefined
}

const DEFAULT_STAGE_WIDTH = 1000
const DEFAULT_STAGE_HEIGHT = 620
// 横向开销：stage padding(24) + cover padding/border(14) + 左右书口(24) + shell padding(40) ≈ 100px
const STAGE_PAD_X = 100
// 纵向开销：stage padding(30) + cover padding/border(18) + shell padding(26) + 页脚与余量(34) = 108px
const STAGE_PAD_Y = 108
const FLIP_CLEANUP_MS = 620
const SLIDE_CLEANUP_MS = 340

const fallbackClock: PagedStageClock = {
  scheduleFrame: (cb) => {
    const handle = setTimeout(cb, 0)
    return () => clearTimeout(handle)
  },
  scheduleTimer: (cb, ms) => {
    const handle = setTimeout(cb, ms)
    return () => clearTimeout(handle)
  },
  prefersReducedMotion: () => false,
}

export class PagedStageController {
  private readonly geometry: PagedStageGeometry
  private readonly clock: PagedStageClock
  private inputs: PagedStageConfig
  private readonly store: StoreApi<PagedStageState>
  private lastLandedChapter: number | null = null
  private ratio: number
  private spansEpoch = 0
  private initialParagraph: number | null = null
  private consumedTarget: JumpTarget | null = null
  private anchorParagraph: number | null = null
  private prevChapter: number
  private pendingLand: { chapter: number; at: 'start' | 'end' } | null = null
  private motionSeq = 0
  private cancelMotionTimer: (() => void) | null = null
  private cancelFrame: (() => void) | null = null

  constructor(options: PagedStageControllerOptions) {
    this.geometry = options.geometry
    this.clock = options.clock ?? fallbackClock
    this.inputs = { ...options.inputs }
    this.ratio = options.inputs.initialRatio
    this.prevChapter = options.inputs.chapterIndex
    this.store = createStore<PagedStageState>(() => ({
      stageSize:
        options.stageSize === undefined
          ? { width: DEFAULT_STAGE_WIDTH, height: DEFAULT_STAGE_HEIGHT }
          : { width: options.stageSize.width, height: options.stageSize.height },
      pageCount: { totalColumns: 1, totalSpreads: 1 },
      spreadIndex: 0,
      measuredChapter: -1,
      layoutVersion: 0,
      motion: null,
    }))
  }

  get state(): PagedStageState {
    return this.store.getState()
  }

  getSnapshot = (): PagedStageState => this.state

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)

  get layout(): SpreadLayout {
    const availableWidth = Math.max(240, this.state.stageSize.width - STAGE_PAD_X)
    const columnMode = this.inputs.originalPage ? 'single' : this.inputs.columnMode
    return computeSpreadLayout(availableWidth, this.inputs.measure, columnMode)
  }

  get pageHeight(): number {
    return Math.max(220, Math.floor(this.state.stageSize.height - STAGE_PAD_Y))
  }

  get canPrev(): boolean {
    return this.state.spreadIndex > 0 || this.inputs.chapterIndex > 0
  }

  get canNext(): boolean {
    const { chapterIndex, totalChapters } = this.inputs
    return (
      this.state.spreadIndex + 1 < this.state.pageCount.totalSpreads ||
      (totalChapters > 0 && chapterIndex + 1 < totalChapters)
    )
  }

  syncInputs(inputs: PagedStageConfig): void {
    this.inputs = { ...inputs }
  }

  consumeModeAnchor(): void {
    const { chapterIndex, takeModeAnchor } = this.inputs
    if (this.prevChapter !== chapterIndex) {
      this.prevChapter = chapterIndex
      this.initialParagraph = takeModeAnchor?.(chapterIndex) ?? null
      this.anchorParagraph = null
    } else if (this.state.measuredChapter !== chapterIndex) {
      const next = takeModeAnchor?.(chapterIndex) ?? null
      // StrictMode 双跑同一帧：第一次取走后第二次拿到 null，不能把第一次的锚清掉。
      if (next !== null) this.initialParagraph = next
    }
  }

  resizeStage(width: number, height: number): void {
    const nextWidth = width > 0 ? width : DEFAULT_STAGE_WIDTH
    const nextHeight = height > 0 ? height : DEFAULT_STAGE_HEIGHT
    const prev = this.state.stageSize
    if (Math.abs(prev.width - nextWidth) < 2 && Math.abs(prev.height - nextHeight) < 2) return
    this.commit({ stageSize: { width: nextWidth, height: nextHeight } })
  }

  syncInitialRatio(
    initialRatio: number = this.inputs.initialRatio,
    chapterIndex: number = this.inputs.chapterIndex,
  ): void {
    const pending = this.pendingLand
    if (pending !== null && pending.chapter === chapterIndex) return
    if (this.state.measuredChapter === chapterIndex) return
    this.ratio = initialRatio
  }

  setAnimation(animation: PageAnimation): void {
    this.inputs = { ...this.inputs, animation }
    this.clearMotionTimer()
    if (this.state.motion !== null) this.commit({ motion: null })
  }

  requestMeasure(): void {
    this.spansEpoch += 1
    this.cancelFrame?.()
    this.cancelFrame = this.clock.scheduleFrame(() => {
      this.cancelFrame = null
      this.measureTrack()
    })
  }

  cancelMeasure(): void {
    this.cancelFrame?.()
    this.cancelFrame = null
  }

  clearMeasurement(): void {
    this.anchorParagraph = null
    this.commit({
      measuredChapter: -1,
      pageCount: { totalColumns: 1, totalSpreads: 1 },
      spreadIndex: 0,
    })
  }

  probePosition(): ReadingPosition | null {
    const chapterIndex = this.inputs.chapterIndex
    if (this.state.measuredChapter !== chapterIndex) return null
    const layout = this.layout
    const paragraphIndex = this.geometry.captureSpreadAnchor(
      this.state.spreadIndex,
      layout.stride,
      layout.contentWidth,
      this.spansEpoch,
    )
    return paragraphIndex === null ? null : { chapterIndex, paragraphIndex }
  }

  followListen(): void {
    const { listenFollowing, listenParagraph, hasContent, chapterIndex } = this.inputs
    if (!listenFollowing || listenParagraph === null || !hasContent) return
    if (this.state.measuredChapter !== chapterIndex) return
    const left = this.geometry.liveParagraphLeft(listenParagraph)
    if (left === null) return
    const layout = this.layout
    const targetSpread = spreadForElementLeft(left, layout.stride, this.state.pageCount.totalSpreads)
    const curSpread = this.state.spreadIndex
    if (targetSpread === curSpread) return
    this.landOnSpread(targetSpread, targetSpread > curSpread ? 'next' : 'prev')
  }

  next(): void {
    this.inputs.onUserIntent()
    const cur = this.state.spreadIndex
    if (cur + 1 < this.state.pageCount.totalSpreads) {
      this.landOnSpread(cur + 1, 'next')
      return
    }
    const { chapterIndex, totalChapters } = this.inputs
    if (totalChapters > 0 && chapterIndex + 1 < totalChapters) {
      const nextChapter = chapterIndex + 1
      this.triggerMotion('next', true)
      this.pendingLand = { chapter: nextChapter, at: 'start' }
      this.ratio = 0
      this.inputs.onChangeChapter(nextChapter)
    }
  }

  prev(): void {
    this.inputs.onUserIntent()
    const cur = this.state.spreadIndex
    if (cur > 0) {
      this.landOnSpread(cur - 1, 'prev')
      return
    }
    const { chapterIndex } = this.inputs
    if (chapterIndex > 0) {
      const prevChapter = chapterIndex - 1
      this.triggerMotion('prev', true)
      this.pendingLand = { chapter: prevChapter, at: 'end' }
      this.inputs.onChangeChapter(prevChapter)
    }
  }

  landOnSpread(target: number, dir: 'next' | 'prev'): void {
    this.triggerMotion(dir)
    this.commit({ spreadIndex: target })
    const layout = this.layout
    const captured = this.geometry.captureSpreadAnchor(target, layout.stride, layout.contentWidth, this.spansEpoch)
    if (captured !== null) this.anchorParagraph = captured
    const ratio = ratioForSpread(target, this.state.pageCount.totalSpreads)
    this.ratio = ratio
    this.inputs.onReportRatio(ratio)
  }

  finishMotion(seq: number): void {
    this.clearMotionTimer()
    const cur = this.state.motion
    if (cur !== null && cur.seq === seq) this.commit({ motion: null })
  }

  dispose(): void {
    this.clearMotionTimer()
    this.cancelMeasure()
  }

  private measureTrack(): void {
    const chapterIndex = this.inputs.chapterIndex
    const epoch = this.spansEpoch
    const isSameChapterReflow = this.state.measuredChapter === chapterIndex
    const pending = this.pendingLand
    const land = pending !== null && pending.chapter === chapterIndex ? pending.at : 'ratio'
    this.pendingLand = null
    const pendingPara = this.initialParagraph
    this.initialParagraph = null
    let targetSpread: number
    let alignedToListen = false
    const candidate = this.inputs.pageTarget
    const target =
      candidate !== null && candidate.index === chapterIndex && candidate !== this.consumedTarget ? candidate : null
    // 定位可能展开多层折叠区。展开后再读轨道总宽度，目标页才不会被旧页数截断。
    const targetLeft = target === null ? null : this.geometry.targetLeft(target.anchorId)
    const pendingLeft = target === null && pendingPara !== null ? this.geometry.revealParagraphLeft(pendingPara) : null
    const layout = this.layout
    const nextCount = computePageCount(
      this.geometry.trackWidth(),
      layout.columnWidth,
      layout.columnGap,
      layout.columnsPerSpread,
    )
    if (target !== null) {
      this.consumedTarget = target
      targetSpread = targetLeft === null ? 0 : spreadForElementLeft(targetLeft, layout.stride, nextCount.totalSpreads)
      this.anchorParagraph = this.geometry.captureSpreadAnchor(targetSpread, layout.stride, layout.contentWidth, epoch)
    } else if (land === 'end') {
      targetSpread = nextCount.totalSpreads - 1
      const captured = this.geometry.captureSpreadAnchor(targetSpread, layout.stride, layout.contentWidth, epoch)
      if (captured !== null) this.anchorParagraph = captured
    } else if (land === 'start') {
      targetSpread = 0
      const captured = this.geometry.captureSpreadAnchor(targetSpread, layout.stride, layout.contentWidth, epoch)
      if (captured !== null) this.anchorParagraph = captured
    } else if (this.inputs.listenFollowing && this.inputs.listenParagraph !== null) {
      const left = this.geometry.liveParagraphLeft(this.inputs.listenParagraph)
      if (left !== null) {
        targetSpread = spreadForElementLeft(left, layout.stride, nextCount.totalSpreads)
        alignedToListen = true
        this.anchorParagraph = this.inputs.listenParagraph
      } else {
        targetSpread = spreadForRatio(this.ratio, nextCount.totalSpreads)
      }
    } else if (pendingPara !== null) {
      if (pendingLeft !== null) {
        targetSpread = spreadForElementLeft(pendingLeft, layout.stride, nextCount.totalSpreads)
        this.anchorParagraph = pendingPara
      } else {
        targetSpread = spreadForRatio(this.ratio, nextCount.totalSpreads)
      }
    } else if (isSameChapterReflow && this.anchorParagraph !== null) {
      // 同章重排（字号/行距/栏宽/窗口尺寸/分栏切换）：保持首段锚点不变，防止连续重排向回漂移
      const left = this.geometry.paragraphLeft(this.anchorParagraph)
      if (left !== null) {
        targetSpread = spreadForElementLeft(left, layout.stride, nextCount.totalSpreads)
      } else {
        targetSpread = spreadForRatio(this.ratio, nextCount.totalSpreads)
      }
    } else {
      targetSpread = spreadForRatio(this.ratio, nextCount.totalSpreads)
      const captured = this.geometry.captureSpreadAnchor(targetSpread, layout.stride, layout.contentWidth, epoch)
      if (captured !== null) this.anchorParagraph = captured
    }
    const landedRatio = ratioForSpread(targetSpread, nextCount.totalSpreads)
    this.ratio = landedRatio
    // 跨章后才补报真实页位。初次测量、切版和同章重排均不应覆盖原阅读比例。
    const crossed = this.lastLandedChapter !== null && this.lastLandedChapter !== chapterIndex
    this.lastLandedChapter = chapterIndex
    this.commit({
      pageCount: nextCount,
      spreadIndex: targetSpread,
      measuredChapter: chapterIndex,
      layoutVersion: this.state.layoutVersion + 1,
    })
    if (target !== null) this.inputs.onTargetPlaced?.(target)
    if (target !== null || land === 'start' || land === 'end' || (alignedToListen && crossed)) {
      this.inputs.onReportRatio(landedRatio)
    }
  }

  private triggerMotion(dir: 'next' | 'prev', crossChapter = false): void {
    const animation = this.inputs.animation
    if (animation === 'none' || this.clock.prefersReducedMotion()) return
    this.clearMotionTimer()
    this.motionSeq += 1
    const seq = this.motionSeq
    this.commit({ motion: { seq, kind: animation, dir, crossChapter } })
    const duration = animation === 'flip' ? FLIP_CLEANUP_MS : SLIDE_CLEANUP_MS
    this.cancelMotionTimer = this.clock.scheduleTimer(() => {
      this.cancelMotionTimer = null
      const current = this.state.motion
      if (current !== null && current.seq === seq) this.commit({ motion: null })
    }, duration)
  }

  private clearMotionTimer(): void {
    this.cancelMotionTimer?.()
    this.cancelMotionTimer = null
  }

  private commit(patch: Partial<PagedStageState>): void {
    const prev = this.state
    const next = { ...prev, ...patch }
    if (!shallow(prev, next)) this.store.setState(next, true)
  }
}
