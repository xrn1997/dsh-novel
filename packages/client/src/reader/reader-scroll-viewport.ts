import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { anchorTop, locateChapter, ratioWithin, type ChapterAnchor } from './progress.js'
import { clampTopInset } from './viewport-top.js'
import { nextLoadTarget, prunableChapters, visibleChapters } from './reader-load.js'
import {
  BACKFILL_SCREENS,
  KEEP_AHEAD,
  KEEP_BEHIND,
  type JumpTarget,
  type PendingReveal,
  type ReaderPort,
  type ReaderRestoreTarget,
  type VisibleNode,
} from './reader-session-types.js'

/** 一次测量所需的只读数据。视口不持有会话，加载和进度提交由会话决定。 */
export interface ScrollFacts {
  chapters: readonly (ChapterContent | null)[]
  position: ReaderRestoreTarget
  mounted: ReadonlySet<number>
}

interface ScrollFix {
  kind: 'drop' | 'prepend'
  px?: number
  index?: number
  keep: { index: number; start: number } | null
}

/** 滚动视口只处理几何：测量、定位、补偿与可见范围。帧调度和异步恢复归阅读会话。 */
export class ReaderScrollViewport {
  private readonly port: ReaderPort
  private readonly readTopInset: (() => number) | undefined
  private anchorsNow: ChapterAnchor[] = []
  /** 上次锚点测量所依据的已载表引用（copy-on-write）。 */
  private anchorsFrom: ScrollFacts['chapters'] | null = null
  /** 渲染后要结的滚动补偿（裁章 / 前插）。 */
  private pendingScrollFixes: ScrollFix[] = []
  /** 视口读数至少来过一次（`open` 复位）。 */
  private viewportSeen = false
  /** 记录程序落位后的真实滚动位和目标所在的章内比例。书尾整章同屏时两者不一定重合。 */
  private landing: { top: number; index: number; ratio: number | null } | null = null
  /** 程序化 reveal / 恢复写 scrollTop 的同拍滚动事件由它挡住。 */
  private holdViewport = false
  /** 排版变化前视口顶所在节点（`setPref` 同步栈里采）。 */
  private lastVisibleBeforePrefs: VisibleNode | null = null

  constructor(port: ReaderPort, readTopInset?: () => number) {
    this.port = port
    this.readTopInset = readTopInset
  }

  private get topInset(): number {
    return clampTopInset(this.readTopInset?.())
  }

  private contentTop(): number {
    return this.port.scrollTop() + this.topInset
  }

  private anchorOf(index: number): ChapterAnchor | undefined {
    return this.anchorsNow.find((anchor) => anchor.index === index)
  }

  /** 视口证据定位：当前章 + 章内比例（失败回退或取消跳章时现量）。 */
  locateTop(facts: ScrollFacts): ReaderRestoreTarget | null {
    this.measure(facts)
    if (this.anchorsNow.length === 0) return null
    return locateChapter(this.anchorsNow, this.contentTop())
  }

  /** 开书 / 退场 / 模式切换：清掉全部滚动现场（会话的目录与在途不归这里）。 */
  reset(): void {
    this.anchorsNow = []
    this.anchorsFrom = null
    this.viewportSeen = false
    this.pendingScrollFixes = []
    this.landing = null
    this.holdViewport = false
    this.lastVisibleBeforePrefs = null
  }

  /** 目录跳转会替代旧补偿，段落定位则需要等补偿完成。 */
  beginNavigation(mode: 'jump' | 'locate'): void {
    this.landing = null
    if (mode === 'jump') this.pendingScrollFixes = []
  }

  private atLanding(): boolean {
    if (!this.landing) return false
    const top = this.port.scrollTop()
    // 窗口变高或内容变短时，浏览器会把原滚动位截到新的上限。离开底部才算向上翻。
    return (
      Math.abs(top - this.landing.top) <= 1 ||
      (top < this.landing.top && top >= this.port.scrollHeight() - this.port.viewHeight() - 1)
    )
  }

  /** 进度、目录、返回栈和听书探针共用同一道读数线。前插或重排后按新章高换算。 */
  readingInset(): number {
    const at = this.landing
    if (!at || !this.atLanding()) return this.topInset
    return Math.max(this.topInset, this.landingInset())
  }

  private landingInset(): number {
    const at = this.landing
    if (!at || at.ratio === null) return this.topInset
    const anchor = this.anchorOf(at.index)
    return anchor ? anchor.start + anchor.height * at.ratio - this.port.scrollTop() : this.topInset
  }

  /** 是否还挂着待结算的滚动补偿（前插 / 裁章）。 */
  hasPendingScrollFixes(): boolean {
    return this.pendingScrollFixes.length > 0
  }

  measure({ chapters }: ScrollFacts): void {
    this.anchorsNow = this.port.measureAnchors()
    this.anchorsFrom = chapters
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

  /** 返回可移出窗口的章。先前插入或裁掉的章尚未提交 DOM 时，必须用本轮实测的坐标。 */
  prune(facts: ScrollFacts, target: number | undefined, compensate: boolean): number[] {
    const at = facts.position.chapterIndex
    let visible: Set<number> | undefined
    let anchors: ChapterAnchor[] | undefined
    const isVisible = (i: number): boolean => {
      anchors ??= this.port.measureAnchors()
      visible ??= visibleChapters(anchors, this.port.scrollTop(), this.port.viewHeight())
      return visible.has(i)
    }
    const dropped = prunableChapters(
      facts.mounted,
      facts.chapters.length,
      at,
      { behind: KEEP_BEHIND, ahead: KEEP_AHEAD },
      isVisible,
    ).filter((i) => i !== target)
    if (compensate) {
      const behind = dropped.filter((i) => i < at)
      if (behind.length) this.pushDropFix(anchors ?? this.port.measureAnchors(), at, behind)
    }
    return dropped
  }

  private pushDropFix(anchors: ChapterAnchor[], at: number, behind: readonly number[]): void {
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

  /** 渲染提交后重测再补偿，段落定位使用补偿后的坐标。 */
  afterRender(facts: ScrollFacts): void {
    this.measure(facts)
    this.applyScrollFixes()
  }

  /** 目标章已挂载。跟读时可见段保持不动，返回 null 表示无需提交新进度。 */
  reveal(facts: ScrollFacts, target: PendingReveal): ReaderRestoreTarget | null {
    const geometry = this.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex, 'reveal') ?? null
    const top = geometry?.top ?? this.port.targetOffset(target.index, null)
    if (top === null) return null
    const height = geometry?.height ?? 0
    const viewH = this.port.viewHeight()
    const bandTop = this.topInset
    const bandBottom = Math.max(bandTop, viewH - target.bottomInset)
    const fullyVisible = top >= bandTop && top + height <= bandBottom
    if (target.mode === 'follow' && fullyVisible) {
      const next = this.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex + 1) ?? null
      const lastVisible = next === null || next.top >= bandBottom
      const lowerHalf = top + height > bandTop + (bandBottom - bandTop) * 0.6
      if (!lastVisible || !lowerHalf) return null
    }
    return this.place(facts, target.index, this.port.scrollTop() + top)
  }

  private setTop(px: number): void {
    this.holdViewport = true
    try {
      this.port.setScrollTop(Math.ceil(Math.max(0, px)))
    } finally {
      this.holdViewport = false
    }
  }

  /** 目标在最后一屏时浏览器会截短滚动距离。保留该目标，不让后续 resize 或 scroll 改记前一章。
   *  若原读数线在章前留白里，只固定滚动位。把留白当作章首会在下次排版时把标题顶上去。 */
  private rememberLanding(anchor: ChapterAnchor, target: number): number {
    // 按目标的原始坐标保存，顶条以下才可见。scrollTop 向上取整产生的亚像素不算已读。
    const ratio = ratioWithin(anchor, Math.max(target, this.topInset))
    this.landing = { top: this.port.scrollTop(), index: anchor.index, ratio: target < anchor.start ? null : ratio }
    return ratio
  }

  private place(facts: ScrollFacts, index: number, target: number): ReaderRestoreTarget | null {
    this.setTop(target - this.topInset)
    this.measure(facts)
    const anchor = this.anchorOf(index)
    if (anchor === undefined) return null
    return { chapterIndex: index, offsetRatio: this.rememberLanding(anchor, target) }
  }

  /** 存档恢复第二帧，按首帧测得的锚点落位。 */
  restore(index: number, ratio: number): void {
    this.setTop(
      anchorTop(this.anchorsNow, index, ratio, this.port.scrollHeight(), this.port.viewHeight(), this.topInset),
    )
    this.landing = { top: this.port.scrollTop(), index, ratio }
    this.viewportSeen = true
  }

  /** 翻页 → 滚动：优先按同章段落锚点，否则按会话页内比例摆滚动容器；只摆视口，不写进度。 */
  scrollToSavedPosition(facts: ScrollFacts, anchor?: { chapterIndex: number; paragraphIndex: number } | null): void {
    const { chapterIndex, offsetRatio } = facts.position
    if (!facts.mounted.has(chapterIndex)) return
    this.measure(facts)
    if (this.anchorsNow.length === 0) return
    const a = this.anchorOf(chapterIndex)
    if (a === undefined) return
    let ratio = offsetRatio
    if (anchor?.chapterIndex === chapterIndex && anchor.paragraphIndex >= 0 && a.height > 0) {
      const geo = this.port.targetOffsetOfParagraph?.(chapterIndex, anchor.paragraphIndex, 'reveal') ?? null
      if (geo !== null) {
        const top = this.port.scrollTop() + geo.top
        if (top >= a.start - 1 && top <= a.start + a.height + 1) ratio = ratioWithin(a, top)
      }
    }
    this.restore(chapterIndex, ratio)
  }

  /** 返回是否需要在排版复位后重新采样视口。 */
  applyTypesetRelocation(facts: ScrollFacts, preserveProgress: boolean, restoring: boolean): boolean {
    const snap = this.lastVisibleBeforePrefs
    const off = snap ? this.port.targetOffset(snap.index, snap.nodeId) : null
    if (snap === null || off === null) {
      if (preserveProgress && !restoring) this.scrollToSavedPosition(facts)
      return false
    }
    const target = this.port.scrollTop() + off + snap.offsetWithinNode
    const keep = preserveProgress || this.atLanding()
    this.setTop(target - this.topInset)
    this.measure(facts)
    const anchor = this.anchorOf(snap.index)
    if (keep && anchor) this.rememberLanding(anchor, target)
    this.captureVisibleBeforePrefs()
    return true
  }

  /** 在 `setPref` 同步调用栈里采旧 DOM 可见节点（排版复位用；翻页模式由调用方跳过）。 */
  captureVisibleBeforePrefs(): void {
    this.lastVisibleBeforePrefs = this.port.currentNode()
  }

  /** 哨兵与窗口两端只给出候选章，失败重试、在途互斥与补载额度由会话裁定。 */
  preload(facts: ScrollFacts): number | null {
    const sentinel = this.port.sentinelOffset()
    if (sentinel === null) return null
    const from = facts.position.chapterIndex
    const target = nextLoadTarget(sentinel, this.port.viewHeight(), { chapters: facts.chapters, loading: null, from })
    return target !== null && target <= from + KEEP_AHEAD ? target : null
  }

  backfill(facts: ScrollFacts): number | null {
    if (!this.viewportSeen || this.anchorsFrom !== facts.chapters) return null
    const first = this.anchorsNow[0]
    if (!first || first.index === 0 || first.height <= 0) return null
    const prev = first.index - 1
    if (facts.mounted.has(prev) || prev < facts.position.chapterIndex - KEEP_BEHIND) return null
    return this.port.scrollTop() - first.start <= this.port.viewHeight() * BACKFILL_SCREENS ? prev : null
  }

  get placing(): boolean {
    return this.holdViewport
  }

  /** 视口变化只返回位置。落位锁内允许补载，但不改写进度。 */
  sample(facts: ScrollFacts, layoutChanged: boolean, navigating: boolean): ReaderRestoreTarget | null {
    let measured = false
    if (layoutChanged || this.anchorsFrom !== facts.chapters) {
      this.measure(facts)
      measured = true
    }
    if (this.anchorsNow.length === 0) return null
    this.viewportSeen = true
    if (navigating) return null
    if (this.landing && this.atLanding()) {
      // 重排后目标可能越过顶条或屏底。用未截断的偏移判断，只摆视口，不产生进度。
      if (measured && !this.hasPendingScrollFixes()) {
        const inset = this.landingInset()
        if (inset < this.topInset - 1 || inset >= this.port.viewHeight())
          this.setTop(this.port.scrollTop() + inset - this.topInset)
      }
      this.landing.top = this.port.scrollTop()
      return null
    }
    this.landing = null
    let at = locateChapter(this.anchorsNow, this.contentTop())
    if (at.chapterIndex !== facts.position.chapterIndex && !measured) {
      this.measure(facts)
      if (this.anchorsNow.length === 0) return null
      at = locateChapter(this.anchorsNow, this.contentTop())
    }
    return at
  }

  /** 目标节点还未挂上时保留待跳；测到后即消费，只有量到章锚时才更新比例。 */
  jump(facts: ScrollFacts, jump: JumpTarget): { position: ReaderRestoreTarget | null } | null {
    let off = this.port.targetOffset(jump.index, jump.anchorId)
    let offsetWithinNode = jump.offsetWithinNode
    if (off === null && jump.anchorId !== null && facts.mounted.has(jump.index)) {
      off = this.port.targetOffset(jump.index, null)
      offsetWithinNode = 0
    }
    if (off === null) return null
    return { position: this.place(facts, jump.index, this.port.scrollTop() + off + offsetWithinNode) }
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
    const locked = this.atLanding()
    this.pendingScrollFixes = []
    for (const fix of fixes) {
      const delta = this.anchorDelta(fix.keep)
      if (delta !== null) {
        this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + delta)))
        continue
      }
      if (fix.kind === 'drop') {
        this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() - (fix.px ?? 0))))
        continue
      }
      const a = fix.index === undefined ? undefined : this.anchorOf(fix.index)
      if (a !== undefined) this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + a.height)))
    }
    if (locked && this.landing) this.landing.top = this.port.scrollTop()
  }
}
