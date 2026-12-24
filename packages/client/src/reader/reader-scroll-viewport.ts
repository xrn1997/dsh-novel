import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { anchorTop, locateChapter, ratioWithin, type ChapterAnchor } from './progress.js'
import { clampTopInset } from './viewport-top.js'
import { nextLoadTarget } from './reader-load.js'
import {
  BACKFILL_MAX_CHAPTERS,
  BACKFILL_SCREENS,
  IMMEDIATE_VIEWPORT_FEED,
  KEEP_AHEAD,
  KEEP_BEHIND,
  type JumpTarget,
  type PendingReveal,
  type ReaderPort,
  type ReaderSessionDeps,
  type ReaderViewportFeed,
  type VisibleNode,
} from './reader-session-types.js'

/** 会话交给滚动视口的读面与动作：同步读现场，异步都由视口自己判断。 */
export interface ScrollViewportHost {
  readonly deps: ReaderSessionDeps
  readonly port: ReaderPort
  chapters(): Array<ChapterContent | null>
  isMounted(index: number): boolean
  currentPositionNow(): { chapterIndex: number; offsetRatio: number }
  pendingJumpTarget(): JumpTarget | null
  pendingRevealTarget(): PendingReveal | null
  failedChapter(): number | null
  inflightChapter(): number | null
  requestChapter(
    index: number,
    ratio?: number,
    opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean },
  ): void
  commit(cause: 'restore' | 'jump' | 'cross' | 'scroll', chapterIndex: number, offsetRatio: number): void
  clearPendingJump(): void
  clearPendingReveal(): void
  /** 恢复落位帧后若挂着精确段落位，补一拍 DOM 版本让绑定重测。 */
  onRestoreSettled(): void
}

interface ScrollFix {
  kind: 'drop' | 'prepend'
  px?: number
  index?: number
  keep: { index: number; start: number } | null
}

/**
 * 阅读器的滚动视口：滚动锚点、补偿、回溯补载与视口喂入的唯一主人。
 * 只在滚动模式工作（翻页 / 摸鱼由会话直接路由，视口保持静默）；目录、在途载入、待跳与进度归 ReaderSession。
 * 对会话只暴露窄缝：`reset`（开书 / 退场 / 模式切换）、`afterRender`（渲染后拍点）、`settle`（落位）、
 * `feedViewport`（帧喂入）。
 */
export class ReaderScrollViewport {
  private readonly host: ScrollViewportHost
  private anchorsNow: ChapterAnchor[] = []
  /** 上次锚点测量所依据的已载表引用（copy-on-write）。 */
  private anchorsFrom: Array<ChapterContent | null> | null = null
  /** 渲染后要结的滚动补偿（裁章 / 前插）。 */
  private pendingScrollFixes: ScrollFix[] = []
  /** 视口读数至少来过一次（`open` 复位）。 */
  private viewportSeen = false
  /** 存档恢复的双帧落位尚未完成（`open` 置真、落位帧清）。 */
  private restoring = false
  /** 翻页 → 滚动刚复位时的锁定滚动位。 */
  private modeSwitchScrollLock: number | null = null
  /** 程序化 reveal / 恢复写 scrollTop 的同拍滚动事件由它挡住。 */
  private holdViewport = false
  private backfillBudget = BACKFILL_MAX_CHAPTERS
  /** 挂起中的视口帧：令牌 + 句柄。 */
  private frame: { handle: number } | null = null
  private pendingLayout = false
  /** 排版变化前视口顶所在节点（`setPref` 同步栈里采）。 */
  private lastVisibleBeforePrefs: VisibleNode | null = null

  constructor(host: ScrollViewportHost) {
    this.host = host
  }

  get topInset(): number {
    return clampTopInset(this.host.deps.topInset?.())
  }

  isRestoring(): boolean {
    return this.restoring
  }

  markRestoring(restoring: boolean): void {
    this.restoring = restoring
  }

  isViewportSeen(): boolean {
    return this.viewportSeen
  }

  contentTop(): number {
    return this.host.port.scrollTop() + this.topInset
  }

  anchors(): readonly ChapterAnchor[] {
    return this.anchorsNow
  }

  anchorOf(index: number): ChapterAnchor | undefined {
    return this.anchorsNow.find((anchor) => anchor.index === index)
  }

  /** 视口证据定位：当前章 + 章内比例（调用方确保锚点表新鲜）。 */
  locateTop(): { chapterIndex: number; offsetRatio: number } | null {
    if (this.anchorsNow.length === 0) return null
    return locateChapter(this.anchorsNow, this.contentTop())
  }

  /** 开书 / 退场 / 模式切换：清掉全部滚动现场（会话的目录与在途不归这里）。 */
  reset(): void {
    this.cancelPendingFrame()
    this.anchorsNow = []
    this.anchorsFrom = null
    this.pendingScrollFixes = []
    this.viewportSeen = false
    this.restoring = false
    this.modeSwitchScrollLock = null
    this.holdViewport = false
    this.backfillBudget = BACKFILL_MAX_CHAPTERS
    this.lastVisibleBeforePrefs = null
  }

  /** 翻页 / 摸鱼切换：滚动补偿与锁定作废（待跳迁移由会话负责）。 */
  clearForModeSwitch(): void {
    this.pendingScrollFixes = []
    this.lastVisibleBeforePrefs = null
    this.restoring = false
    this.modeSwitchScrollLock = null
    this.holdViewport = false
  }

  /** 撤销在途落位时解锁滚动读数（读者接管）。 */
  clearScrollLock(): void {
    this.modeSwitchScrollLock = null
  }

  /** 是否还挂着待结算的滚动补偿（前插 / 裁章）。 */
  hasPendingScrollFixes(): boolean {
    return this.pendingScrollFixes.length > 0
  }

  /** 跳章落位不吃旧补偿：新导航到来时清空。 */
  clearScrollFixes(): void {
    this.pendingScrollFixes = []
  }

  /** 新 episode：补载额度回满（open / 跳章 / 视口跨章）。 */
  resetBackfillBudget(): void {
    this.backfillBudget = BACKFILL_MAX_CHAPTERS
  }

  /** 锚点刷新（存档恢复、布局变化、渲染后拍点与失败定位共用）。 */
  recalcAnchors(): void {
    this.anchorsNow = this.host.port.measureAnchors()
    this.anchorsFrom = this.host.chapters()
  }

  /** 前插补偿：新章加在已载窗口上方，DOM 提交后按参考章位移补 scrollTop。 */
  pushPrependFix(index: number): void {
    const first = this.anchorsNow[0]
    this.pendingScrollFixes.push({
      kind: 'prepend',
      index,
      keep: first === undefined ? null : { index: first.index, start: first.start },
    })
  }

  /** 裁章补偿：只裁视口上方的章时才需要（翻页模式不补，由会话判断后再调）。 */
  pushDropFix(at: number, behind: readonly number[]): void {
    const anchors = this.host.port.measureAnchors()
    const heights = new Map(anchors.map((anchor) => [anchor.index, anchor.height]))
    const px = behind.reduce((sum, i) => sum + (heights.get(i) ?? 0), 0)
    const ref = anchors.find((anchor) => anchor.index === at) ?? null
    if (px > 0 || ref !== null) {
      this.pendingScrollFixes.push({
        kind: 'drop',
        px,
        keep: ref === null ? null : { index: ref.index, start: ref.start },
      })
    }
  }

  /** 恢复落位前是否允许预取 / 位置提交 / 补载（视口还没读过或尚在恢复）。 */
  viewportUsableForBackfill(): boolean {
    return !this.restoring && this.viewportSeen
  }

  /** 取消挂起帧并清布局标记。 */
  cancelPendingFrame(): void {
    if (this.frame === null) return
    const handle = this.frame.handle
    this.frame = null
    this.pendingLayout = false
    this.viewportFeed.cancelFrame(handle)
  }

  /** 视口喂入的唯一入口：同一静默期的事件合成一帧（layoutChanged 按或合并）。 */
  feedViewport(layoutChanged = false): void {
    this.pendingLayout = this.pendingLayout || layoutChanged
    if (this.frame !== null) return
    const token = { handle: 0 }
    this.frame = token
    token.handle = this.viewportFeed.scheduleFrame(() => {
      if (this.frame !== token) return
      this.frame = null
      const changed = this.pendingLayout
      this.pendingLayout = false
      this.viewportFeed.refreshPort()
      this.handleViewportChange({ layoutChanged: changed })
    })
  }

  /** 渲染后拍点（窄缝）：落位 → 重测锚点 → 结算滚动补偿 → 段落落位 → 预取 / 回溯补载。 */
  afterRender(): void {
    this.settleJump()
    this.recalcAnchors()
    this.applyScrollFixes()
    this.settleReveal()
    if (this.restoring) return
    this.checkPreload()
    this.checkBackfill()
  }

  /** 听书段落落位（窄缝）：目标章挂载后量 [data-pidx] 块偏移并顶对齐；write 决定 jump / restore。 */
  settle(target: PendingReveal): 'pending' | 'done' {
    if (this.restoring) return 'pending'
    const host = this.host
    if (!host.isMounted(target.index)) {
      if (host.inflightChapter() === null) host.requestChapter(target.index)
      return 'pending'
    }
    const geometry = host.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex) ?? null
    const top = geometry?.top ?? host.port.targetOffset(target.index, null)
    if (top === null) {
      host.clearPendingReveal()
      return 'done'
    }
    const height = geometry?.height ?? 0
    const viewH = host.port.viewHeight()
    const bandTop = this.topInset
    const bandBottom = Math.max(bandTop, viewH - target.bottomInset)
    const fullyVisible = top >= bandTop && top + height <= bandBottom
    if (target.mode === 'follow' && fullyVisible) {
      const next = host.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex + 1) ?? null
      const lastVisible = next === null || next.top >= bandBottom
      const lowerHalf = top + height > bandTop + (bandBottom - bandTop) * 0.6
      if (!lastVisible || !lowerHalf) {
        host.clearPendingReveal()
        return 'done'
      }
    }
    // 所有落位都对齐到带顶（带顶已扣掉顶条）。
    const delta = top - bandTop
    host.clearPendingReveal()
    this.holdViewport = true
    try {
      host.port.setScrollTop(Math.ceil(Math.max(0, host.port.scrollTop() + delta)))
    } finally {
      this.holdViewport = false
    }
    this.recalcAnchors()
    const anchor = this.anchorOf(target.index)
    if (anchor !== undefined) {
      host.commit(target.write ? 'jump' : 'restore', target.index, ratioWithin(anchor, this.contentTop()))
    }
    return 'done'
  }

  /** 存档恢复的双帧落位：布局落定后按锚点顶对齐（扣顶条），落位帧之后视口才成为可读证据。 */
  restoreToAnchor(index: number, restoreRatio: number, stillCurrent: () => boolean): void {
    this.host.deps.afterFrames(() => {
      if (!stillCurrent()) return
      this.recalcAnchors()
      this.host.deps.afterFrames(() => {
        if (!stillCurrent()) return
        const at = anchorTop(
          this.anchorsNow,
          index,
          restoreRatio,
          this.host.port.scrollHeight(),
          this.host.port.viewHeight(),
        )
        // 向上取整防 Chromium 对小数 scrollTop 向下截断后 contentTop 落在章前 <1px 处引发跨章倒退。
        this.host.port.setScrollTop(Math.ceil(Math.max(0, at - this.topInset)))
        this.restoring = false
        this.viewportSeen = true
        if (this.host.pendingRevealTarget() !== null) this.host.onRestoreSettled()
      })
    })
  }

  /** 翻页 → 滚动：优先按同章段落锚点，否则按会话页内比例摆滚动容器；只摆视口，不写进度。 */
  scrollToSavedPosition(anchor?: { chapterIndex: number; paragraphIndex: number } | null): void {
    const host = this.host
    const { chapterIndex, offsetRatio } = host.currentPositionNow()
    if (!host.isMounted(chapterIndex)) return
    this.recalcAnchors()
    if (this.anchorsNow.length === 0) return
    const a = this.anchorOf(chapterIndex)
    if (a === undefined) return
    const maxScroll = Math.max(0, host.port.scrollHeight() - host.port.viewHeight())
    let desired: number | null = null
    if (
      anchor !== null &&
      anchor !== undefined &&
      anchor.chapterIndex === chapterIndex &&
      anchor.paragraphIndex >= 0 &&
      a.height > 0
    ) {
      const geo = host.port.targetOffsetOfParagraph?.(chapterIndex, anchor.paragraphIndex) ?? null
      if (geo !== null) {
        const paraContentTop = host.port.scrollTop() + geo.top
        if (paraContentTop >= a.start - 1 && paraContentTop <= a.start + a.height + 1) {
          desired = Math.ceil(Math.max(0, paraContentTop - this.topInset))
        }
      }
    }
    if (desired === null) {
      const raw = a.start + Math.min(1, Math.max(0, offsetRatio)) * a.height
      desired = Math.ceil(Math.max(0, raw - this.topInset))
    }
    const targetTop = Math.min(maxScroll, desired)
    this.holdViewport = true
    try {
      host.port.setScrollTop(targetTop)
    } finally {
      this.holdViewport = false
    }
    this.viewportSeen = true
    this.modeSwitchScrollLock = host.port.scrollTop()
  }

  /** 排版复位：把「变化前视口顶所在节点」拉回同一相对位置，并喂一次视口读数。 */
  applyTypesetRelocation(): void {
    const snap = this.lastVisibleBeforePrefs
    if (snap === null) return
    const off = this.host.port.targetOffset(snap.index, snap.nodeId)
    if (off === null) return
    this.host.port.setScrollTop(
      Math.ceil(Math.max(0, this.host.port.scrollTop() + off + snap.offsetWithinNode - this.topInset)),
    )
    this.captureVisibleBeforePrefs()
    this.handleViewportChange({ layoutChanged: true })
  }

  /** 在 `setPref` 同步调用栈里采旧 DOM 可见节点（排版复位用；翻页模式由调用方跳过）。 */
  captureVisibleBeforePrefs(): void {
    this.lastVisibleBeforePrefs = this.host.port.currentNode()
  }

  clearVisibleBeforePrefs(): void {
    this.lastVisibleBeforePrefs = null
  }

  /** 未载边界哨兵进预取区 → 加载下一章。 */
  private checkPreload(): void {
    const port = this.host.port
    const sentinel = port.sentinelOffset()
    if (sentinel === null) return
    const target = nextLoadTarget(sentinel, port.viewHeight(), {
      chapters: this.host.chapters(),
      loading: this.host.inflightChapter(),
      from: this.host.currentPositionNow().chapterIndex,
    })
    if (
      target !== null &&
      target !== this.host.failedChapter() &&
      target <= this.host.currentPositionNow().chapterIndex + KEEP_AHEAD
    ) {
      this.host.requestChapter(target)
    }
  }

  /** 视口接近已载窗口顶 → 补载上一章（裁章后的回溯路径）。 */
  checkBackfill(): void {
    if (!this.viewportUsableForBackfill()) return
    if (this.host.inflightChapter() !== null) return
    if (this.host.pendingJumpTarget() !== null) return
    if (this.backfillBudget <= 0) return
    // 锚点表只认「量它的那一版已载表」：表已换 = 新章块还没进 DOM。
    if (this.anchorsFrom !== this.host.chapters()) return
    const first = this.anchorsNow[0]
    if (first === undefined || first.index === 0) return
    if (first.height <= 0) return
    const prev = first.index - 1
    if (this.host.isMounted(prev) || prev === this.host.failedChapter()) return
    if (prev < this.host.currentPositionNow().chapterIndex - KEEP_BEHIND) return
    if (this.host.port.scrollTop() - first.start > this.host.port.viewHeight() * BACKFILL_SCREENS) return
    this.backfillBudget -= 1
    this.host.requestChapter(prev, 0, { keepViewport: true })
  }

  private get viewportFeed(): ReaderViewportFeed {
    return this.host.deps.viewport ?? IMMEDIATE_VIEWPORT_FEED
  }

  /** 视口变化：预取 + 位置修正（跨章是导航事件，同章滚动是连续量）。 */
  private handleViewportChange(opts?: { layoutChanged?: boolean }): void {
    if (this.restoring) return
    if (this.holdViewport) return
    this.checkPreload()
    let measured = false
    if (opts?.layoutChanged === true || this.anchorsFrom !== this.host.chapters()) {
      this.recalcAnchors()
      measured = true
    }
    if (this.anchorsNow.length === 0) return
    this.viewportSeen = true
    if (this.host.pendingJumpTarget() !== null || this.host.pendingRevealTarget() !== null) return
    if (this.modeSwitchScrollLock !== null) {
      if (Math.abs(this.host.port.scrollTop() - this.modeSwitchScrollLock) <= 1) return
      this.modeSwitchScrollLock = null
    }
    let at = locateChapter(this.anchorsNow, this.contentTop())
    if (at.chapterIndex !== this.host.currentPositionNow().chapterIndex && !measured) {
      this.recalcAnchors()
      if (this.anchorsNow.length === 0) return
      at = locateChapter(this.anchorsNow, this.contentTop())
    }
    const crossing = at.chapterIndex !== this.host.currentPositionNow().chapterIndex
    this.host.commit(crossing ? 'cross' : 'scroll', at.chapterIndex, at.offsetRatio)
    if (crossing) this.backfillBudget = BACKFILL_MAX_CHAPTERS
    this.checkBackfill()
  }

  /** pendingJump 的目标已渲染 → 按真实位置定位并清零。**先挂载再测量**是硬次序。 */
  private settleJump(): void {
    const jump = this.host.pendingJumpTarget()
    if (jump === null) return
    const port = this.host.port
    let off = port.targetOffset(jump.index, jump.anchorId)
    let offsetWithinNode = jump.offsetWithinNode
    if (off === null && jump.anchorId !== null && this.host.isMounted(jump.index)) {
      off = port.targetOffset(jump.index, null)
      offsetWithinNode = 0
    }
    if (off === null) return
    // 让出顶条：目标落在看得见的顶（与恢复同一条口径），向上取整避开亚像素截断退章。
    port.setScrollTop(Math.ceil(Math.max(0, port.scrollTop() + off + offsetWithinNode - this.topInset)))
    this.host.clearPendingJump() // 清目标不推进 DOM 版本：这是测量自己的产物
    this.recalcAnchors()
    const anchor = this.anchorOf(jump.index)
    if (anchor !== undefined) this.host.commit('jump', jump.index, ratioWithin(anchor, this.contentTop()))
  }

  private settleReveal(): void {
    const target = this.host.pendingRevealTarget()
    if (target === null) return
    this.settle(target)
  }

  private anchorDelta(keep: { index: number; start: number } | null): number | null {
    if (keep === null) return null
    const after = this.anchorOf(keep.index)
    return after === undefined ? null : after.start - keep.start
  }

  /** 渲染后结算滚动补偿（裁章 / 前插），必须在 DOM 提交之后做。 */
  private applyScrollFixes(): void {
    const fixes = this.pendingScrollFixes
    if (fixes.length === 0) return
    this.pendingScrollFixes = []
    for (const fix of fixes) {
      const delta = this.anchorDelta(fix.keep)
      if (delta !== null) {
        this.host.port.setScrollTop(Math.ceil(Math.max(0, this.host.port.scrollTop() + delta)))
        continue
      }
      if (fix.kind === 'drop') {
        this.host.port.setScrollTop(Math.ceil(Math.max(0, this.host.port.scrollTop() - (fix.px ?? 0))))
        continue
      }
      const a = fix.index === undefined ? undefined : this.anchorOf(fix.index)
      if (a !== undefined) this.host.port.setScrollTop(Math.ceil(Math.max(0, this.host.port.scrollTop() + a.height)))
    }
  }
}
