import type { Translate } from '../copy/index.js'
import { locateChapter, ratioWithin, type ChapterAnchor } from './progress.js'
import { debounce } from '../app/util.js'
import { clampTopInset } from './viewport-top.js'
import { nextLoadTarget, prunableChapters, visibleChapters } from './reader-load.js'
import { createStore, prefsStore, type ReadingMode } from '../app/store.js'
import type { ChapterContent, ChapterEntry, LinkRole, NavigationItem, ReadingTarget } from '@dsh-novel/shared/wire.js'
import {
  IMMEDIATE_VIEWPORT_FEED,
  type PendingReveal,
  type DebouncedSave,
  type ReaderSessionDeps,
  type ReaderViewportFeed,
  type VisibleNode,
  type JumpTarget,
  type ReaderRevealTarget,
  type ReaderPort,
  type RevealMode,
  type ReaderSessionState,
  initialReaderState,
  KEEP_BEHIND,
  KEEP_AHEAD,
  BACKFILL_SCREENS,
  BACKFILL_MAX_CHAPTERS,
  type RequestChapter,
} from './reader-session-types.js'
export { BACKFILL_MAX_CHAPTERS } from './reader-session-types.js'

export class ReaderViewport {
  private readonly requestChapter: RequestChapter
  protected readonly store = createStore<ReaderSessionState>(initialReaderState())
  /** 异步回调读最新目录/已载表/锚点（原视图五个「防陈旧闭包」ref 的职责收拢于此） */
  protected tocNow: ChapterEntry[] | null = null
  protected navigationNow: NavigationItem[] | null = null
  protected chaptersNow: Array<ChapterContent | null> = []
  protected readonly mountedSet = new Set<number>()
  protected anchorsNow: ChapterAnchor[] = []
  protected domRevision = 0
  /** 待定位目标：渲染落地后由 `settleJump` 定位并清零。**不是渲染态**——不进 store、不触发渲染；
   *  视图只看 `domRevision`，诊断与测试经只读 getter 回查。 */
  protected pendingJumpNow: JumpTarget | null = null
  /** 无滚动视口的跳章待办：在途加载释放后必须补拉，不能只写进度却丢掉目标章。 */
  protected pendingPagedJump: number | null = null
  /** 按听书段落位的待办：与 `pendingJumpNow`（目录/内链的章 + 节点锚点）分开，落位时先结导航、再结这条。 */
  protected pendingReveal: PendingReveal | null = null
  /** 程序化 reveal 写入 scrollTop 的同拍里滚动事件可能同步到达：这一格挡住它，
   *  由 reveal 自己提交位置（异步滚动事件则由幽灵写闸兜住）。 */
  protected holdViewport = false
  /** 上次锚点测量所依据的**已载表引用**（`chaptersNow` 是 copy-on-write）。与当前表不同 =
   *  载入或裁剪过、锚点表已过期。不用布尔脏标记：它会被「提交之前来的那一帧滚动」消费掉，
   *  而那一帧读到的是还没提交新章块的 DOM。 */
  private anchorsFrom: Array<ChapterContent | null> | null = null
  protected inflight: number | null = null
  /** 被单在途槽挡下的相邻章预取：只留最近一个，不排队列（N±1 各一次就够）。 */
  protected pendingPrefetch: number | null = null
  /** 本次阅读位置。只有 commit 决定何时保存。 */
  protected position = { chapterIndex: 0, offsetRatio: 0 }
  /** 试读只保留最后一笔主动阅读位置。恢复和听书跟随不生成待写进度。 */
  protected trialPosition: { chapterIndex: number; offsetRatio: number } | null = null
  protected failedIndex: number | null = null
  /** 正文链接的返回栈（窗口内状态；每次导航前采点，返回时弹一条）。**绝不落盘**。 */
  protected returnStack: VisibleNode[] = []
  /** 会话代际：`open`（换书/重开）与 `dispose` 各自 +1。异步续作（迟到的正文、双帧回调）
   *  只服务它出发时的那一代——不符即作废，不落位不落盘。 */
  protected generation = 0
  /** 开书时查询在架状态，试读入架并补写进度后转为 on。unknown 表示未能取得书架。 */
  protected onShelfNow: 'unknown' | 'on' | 'off' = 'unknown'
  /** 渲染后要结的滚动补偿：DOM 提交前量不到新布局（前插一章的高度、裁掉一段后的落点），
   *  统一在 `afterRender` 按实测值补 scrollTop；跳章会清空（落位归 settleJump）。
   *  裁章与前插都记**参考章的新旧起点差**（块高不含章间外边距），量不到才退回高度和 / 块高。 */
  protected pendingScrollFixes: Array<
    | { kind: 'drop'; px: number; keep: { index: number; start: number } | null }
    | { kind: 'prepend'; index: number; keep: { index: number; start: number } | null }
  > = []
  /** 视口读数至少来过一次（`open` 复位）。回溯补载只认真实视口：存档恢复的双帧落位之前，
   *  scrollTop 还是进入前的旧值。 */
  protected viewportSeen = false
  /** 存档恢复的双帧落位尚未完成（`open` 置真、落位帧清）。这期间视口读数是进入前的旧值：
   *  预取、位置提交与回溯补载一律不许据此做决定。 */
  protected restoring = false
  /** 翻页阅读模式：没有滚动视口，跳章/恢复/预取不走 pendingJump / settleJump / 回补那条时序。 */
  protected paged = false
  /** 翻页 → 滚动刚复位时的锁定滚动位：切回滚动的首帧 `feedViewport()` 禁止因亚像素误差或短章底部夹取把位置往回写，
   *  直到用户/视口真正滚动离开该像素或发起导航。 */
  protected modeSwitchScrollLock: number | null = null
  /** 视口顶的固定遮挡高度（顶条）：见 `ReaderSessionDeps.topInset`。每次现量（条高随排版变），
   *  非负夹取的判据住 `client/reader/viewport-top.ts` 的 `clampTopInset`。 */
  protected get topInset(): number {
    return clampTopInset(this.deps.topInset?.())
  }
  /** 「读者看见的内容顶」在内容坐标里的位置：滚动位 + 顶条遮挡。阅读位置（存、取、落位）一律按它算。 */
  protected contentTop(): number {
    return this.port.scrollTop() + this.topInset
  }
  protected backfillBudget = BACKFILL_MAX_CHAPTERS
  /** 挂起中的视口帧：令牌 + 句柄。**令牌**让同步执行的调度器也不出错——帧体在 `scheduleFrame`
   *  返回前就跑完时，事后写回的是令牌的句柄，不会复活已完成的帧位。 */
  private frame: { handle: number } | null = null
  /** 挂起帧是否要按「布局变了」处理：scroll / resize / ResizeObserver 多来源按或合并。 */
  private pendingLayout = false
  /** 排版变化前视口顶所在节点：`setPref` 的同步调用栈里采（此刻 DOM 还是旧排版）；
   *  排版复位用它算落点，复位后重采。换书/退出即清。 */
  protected lastVisibleBeforePrefs: VisibleNode | null = null
  protected prefsUnsub: (() => void) | null = null
  /** 切换前从旧模式的探针采下章号和段号。翻页或滚动恢复时消费一次（ADR-0116）。
   *  从摸鱼切出也重新采点，不能沿用进入摸鱼前的位置（ADR-0127）。 */
  protected modeAnchor: ReaderRevealTarget | null = null
  protected lastReadingMode: ReadingMode = prefsStore.get().readingMode
  protected readonly save: DebouncedSave
  protected readonly deps: ReaderSessionDeps
  protected readonly port: ReaderPort
  /** 上次采样时的排版三量指纹（字号 / 行距 / 列宽）：只有它们变化才值得在旧 DOM 上采样可见节点。 */
  protected lastTypesetKey: string | null = null
  /** 错误快照的语言：生成时定（与 job store 同一条已知限制）。视图传当前 t，测试缺省 zh。 */
  protected readonly t: Translate

  constructor(
    deps: ReaderSessionDeps,
    port: ReaderPort,
    saveDebounceMs: number,
    t: Translate,
    requestChapter: RequestChapter,
  ) {
    this.requestChapter = requestChapter
    this.deps = deps
    this.port = port
    this.t = t
    this.save = debounce((chapterIndex: number, offsetRatio: number): void => {
      // 普通后台写不打断阅读；首次入架由 joinShelf 单独等待回执。
      void deps.saveProgress(chapterIndex, offsetRatio)?.catch(() => undefined)
    }, saveDebounceMs)
  }

  get state(): ReaderSessionState {
    return this.store.get()
  }
  /** 待定位目标（**不是渲染态**：只给诊断与测试回查落位时序）；视图不读它，看 `state.domRevision`。 */
  get pendingJump(): JumpTarget | null {
    return this.pendingJumpNow
  }
  /** 当前阅读位置快照（翻页模式切入 / 同步进度用；只读副本，不暴露内部可变对象）。 */
  get currentPosition(): { chapterIndex: number; offsetRatio: number } {
    return { chapterIndex: this.position.chapterIndex, offsetRatio: this.position.offsetRatio }
  }
  subscribe = (cb: () => void): (() => void) => this.store.subscribe(cb)

  /** 翻页模式显式上报页内进度：走同一条 commit / 防抖落盘管道，不造第二套存档通道。 */
  reportPosition(chapterIndex: number, offsetRatio: number): void {
    if (!this.inRange(chapterIndex)) return
    const ratio = Number.isFinite(offsetRatio) ? Math.max(0, Math.min(0.999999, offsetRatio)) : 0
    this.commit('scroll', chapterIndex, ratio)
  }

  /** 翻页模式静默预取相邻章：复用单在途槽与失败闸，不触发跳章也不改当前位置。 */
  prefetchChapter(index: number): void {
    if (this.restoring) return
    if (!this.inRange(index) || this.mounted(index) || index === this.failedIndex) return
    // 单在途槽：N+1 正在拉时把 N-1 记下来，等这一发收尾再补——两通都发才叫 N±1。
    if (this.inflight !== null) {
      this.pendingPrefetch = index
      return
    }
    void this.requestChapter(index, 0, { prefetch: true })
  }

  /** 视图在模式切换时同步：未结算跳章在滚动与无滚动视口待办之间迁移；切回滚动的补偿由 `scrollToSavedPosition` 接手。 */
  setPaged(paged: boolean): void {
    if (this.paged === paged) return
    const pagedTarget = this.pendingPagedJump
    const scrollTarget = this.pendingJumpNow
    this.paged = paged
    this.pendingScrollFixes = []
    this.lastVisibleBeforePrefs = null
    this.pendingPagedJump = null
    if (!paged) {
      if (pagedTarget !== null && !this.mounted(pagedTarget)) {
        this.setPendingJump({ index: pagedTarget, anchorId: null, offsetWithinNode: 0 })
      }
      return
    }
    this.pendingJumpNow = null
    if (scrollTarget !== null && !this.mounted(scrollTarget.index)) this.pendingPagedJump = scrollTarget.index
    this.pendingReveal = null
    this.holdViewport = false
    this.restoring = false
    this.modeSwitchScrollLock = null
  }

  /** 翻页 → 滚动：优先按同章段落锚点，否则按会话页内比例把滚动容器摆到对应行；只摆视口，不写进度。 */
  scrollToSavedPosition(anchor?: { chapterIndex: number; paragraphIndex: number } | null): void {
    const { chapterIndex, offsetRatio } = this.position
    if (!this.mounted(chapterIndex)) return
    this.recalcAnchors()
    if (this.anchorsNow.length === 0) return
    const a = this.anchorsNow.find((x) => x.index === chapterIndex)
    if (a === undefined) return
    const maxScroll = Math.max(0, this.port.scrollHeight() - this.port.viewHeight())
    let desired: number | null = null
    if (
      anchor !== null &&
      anchor !== undefined &&
      anchor.chapterIndex === chapterIndex &&
      anchor.paragraphIndex >= 0 &&
      a.height > 0
    ) {
      const geo = this.port.targetOffsetOfParagraph?.(chapterIndex, anchor.paragraphIndex) ?? null
      if (geo !== null) {
        const paraContentTop = this.port.scrollTop() + geo.top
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
      this.port.setScrollTop(targetTop)
    } finally {
      this.holdViewport = false
    }
    this.viewportSeen = true
    this.modeSwitchScrollLock = this.port.scrollTop()
  }

  /** 模式切换瞬间的精确位置：切回滚动的 restore 入口取走即清（章号由 anchor 自带）。 */
  takeModeAnchor(): ReaderRevealTarget | null {
    const anchor = this.modeAnchor
    this.modeAnchor = null
    return anchor
  }

  /** 翻页舞台的取口：章号对不上就不消费，留给滚动恢复或下一次模式切换。 */
  takeModeAnchorFor(chapterIndex: number): number | null {
    const anchor = this.modeAnchor
    if (anchor === null || anchor.index !== chapterIndex) return null
    this.modeAnchor = null
    return anchor.paragraphIndex
  }

  /** 未载边界哨兵进预取区 → 加载下一章（单一在途；目标 = **视口所在章之后**第一个未载章，见 reader-load 头注）。 */
  private checkPreload(): void {
    const sentinel = this.port.sentinelOffset()
    if (sentinel === null) return
    const target = nextLoadTarget(sentinel, this.port.viewHeight(), {
      chapters: this.chaptersNow,
      loading: this.inflight,
      from: this.position.chapterIndex,
    })
    // 刚失败的同一章不自动重试（与 settlePendingLoad 同一条纪律）：否则失败章会随每次视口变化被静默重试
    if (target !== null && target !== this.failedIndex && target <= this.position.chapterIndex + KEEP_AHEAD)
      void this.requestChapter(target)
  }

  /** 视口接近已载窗口**顶** → 补载上一章（裁章后的回溯路径）；单在途，正文已在载或刚失败过则不动。 */
  protected checkBackfill(): void {
    if (this.restoring) return // 恢复落位前的旧视口：不是证据
    if (!this.viewportSeen) return // 视口还没读过：不做回溯判断
    if (this.inflight !== null) return
    if (this.pendingJumpNow !== null) return // 在途导航优先，不给视口补章
    if (this.backfillBudget <= 0) return // 本 episode 额度用尽
    // 锚点表只认「量它的那一版已载表」。表已换 = 新章块还没进 DOM：此刻重测会把旧布局记成新表的
    // 锚点，下一帧滚动就会跳过重测。等 afterRender 量过 DOM 再判断。
    if (this.anchorsFrom !== this.chaptersNow) return
    const first = this.anchorsNow[0]
    if (first === undefined || first.index === 0) return
    // 量不到高度时「距窗口顶多少」是拿 0 当实测：据此补章会一路触发，直到撞上裁章下界
    if (first.height <= 0) return
    const prev = first.index - 1
    if (this.mounted(prev) || prev === this.failedIndex) return
    // 不越过裁章下界：更早的章加载后会被 `pruneToViewport` 当场裁掉，要再往前读得由用户滚到窗口顶章。
    if (prev < this.position.chapterIndex - KEEP_BEHIND) return
    if (this.port.scrollTop() - first.start > this.port.viewHeight() * BACKFILL_SCREENS) return
    this.backfillBudget -= 1
    void this.requestChapter(prev, 0, { keepViewport: true })
  }

  /** 已载集裁到「视口章所属的连续区间」，并在区间内按 `KEEP_BEHIND` 裁掉远章：前者防跳远端
   *  再回来时缺章串读，后者防连续阅读时 DOM 只增不减；只在视口章已载时裁。
   *  裁掉视口**上方**的章 → 内容整体上移，afterRender 按参考章的新旧起点差回补滚动位；
   *  跳章（pendingJump 在场）不补——落位由 settleJump 重测目标，补了会叠加。 */
  protected pruneToViewport(): void {
    const at = this.position.chapterIndex
    let visible: Set<number> | null = null
    const isVisible = (i: number): boolean =>
      (visible ??= visibleChapters(this.port.measureAnchors(), this.port.scrollTop(), this.port.viewHeight())).has(i)
    // 听书返回时要等 DOM 提交后才移动视口。此前按旧位置裁掉目标，会让加载结束后立即重复请求。
    const target = this.pendingReveal?.index ?? this.pendingJumpNow?.index
    const dropped = prunableChapters(
      this.mountedSet,
      this.chaptersNow.length,
      at,
      { behind: KEEP_BEHIND, ahead: KEEP_AHEAD },
      isVisible,
    ).filter((i) => i !== target)
    if (dropped.length === 0) return
    const behind = dropped.filter((i) => i < at)
    if (!this.paged && behind.length > 0 && this.pendingJumpNow === null) {
      const anchors = this.port.measureAnchors()
      const heights = new Map(anchors.map((a) => [a.index, a.height]))
      const px = behind.reduce((sum, i) => sum + (heights.get(i) ?? 0), 0)
      const ref = anchors.find((a) => a.index === at) ?? null
      if (px > 0 || ref !== null) {
        this.pendingScrollFixes.push({
          kind: 'drop',
          px,
          keep: ref === null ? null : { index: ref.index, start: ref.start },
        })
      }
    }
    const next = [...this.chaptersNow]
    for (const i of dropped) {
      next[i] = null
      this.mountedSet.delete(i)
    }
    this.publishChapters(next)
  }

  /** 恢复不写，试读暂存。在架时滚动防抖，导航和跨章立即刷出同一队列里的最新位置。 */
  protected commit(cause: 'restore' | 'jump' | 'cross' | 'scroll', chapterIndex: number, offsetRatio: number): void {
    // 忽略挂载时重复的视口读数，显式导航即使位置没变也要保存。
    if (
      cause === 'scroll' &&
      chapterIndex === this.position.chapterIndex &&
      offsetRatio === this.position.offsetRatio
    ) {
      return
    }
    this.position = { chapterIndex, offsetRatio }
    if (this.store.get().currentChapter !== chapterIndex) {
      this.store.set({ currentChapter: chapterIndex }) // 进度细线 + 目录高亮（低频呈现）
    }
    this.pruneToViewport()
    if (cause === 'restore') return
    if (this.onShelfNow === 'off') {
      this.trialPosition = this.position
      return
    }
    this.save(chapterIndex, offsetRatio)
    if (cause !== 'scroll') this.save.flush()
  }
  /** 视口喂入的唯一入口：同一静默期的事件合成一帧，`layoutChanged` 按**或**合并；
   *  帧体先重取滚动容器再让会话读视口：内容变化后旧缓存量到的是上一版布局。 */
  feedViewport(layoutChanged = false): void {
    this.pendingLayout = this.pendingLayout || layoutChanged
    if (this.frame !== null) return
    const token = { handle: 0 }
    this.frame = token
    token.handle = this.viewportFeed.scheduleFrame(() => {
      if (this.frame !== token) return // 已被 open/dispose 取消：这一帧不读视口
      this.frame = null
      const changed = this.pendingLayout
      this.pendingLayout = false
      this.viewportFeed.refreshPort()
      this.handleViewportChange({ layoutChanged: changed })
    })
  }

  private get viewportFeed(): ReaderViewportFeed {
    return this.deps.viewport ?? IMMEDIATE_VIEWPORT_FEED
  }

  /** 视口变化：预取 + 位置修正（跨章是导航事件，同章滚动是连续量）。纯滚动只读锚点缓存；
   *  `layoutChanged` 或已载表换了版本才在本帧重测。**跨章提交前**若本帧还没量过，再量一次——
   *  块高是空档判据的一半，过期几何不许把章内读数判成空档而翻章。目录跳章在途期间**不采信
   *  读数**：视口还是旧位置，采信等于用旧证据推翻用户刚下的导航命令；落地由 `settleJump` 收口。 */
  private handleViewportChange(opts?: { layoutChanged?: boolean }): void {
    // 存档恢复落位前的读数属于「进入前的旧视口」：预取、位置提交与补载都不许据此做决定
    if (this.restoring) return
    // 程序化 reveal 写入 scrollTop 的同拍里滚动事件可能同步到达：这一格由 reveal 自己收口
    if (this.holdViewport) return
    this.checkPreload()
    let measured = false
    if (opts?.layoutChanged === true || this.anchorsFrom !== this.chaptersNow) {
      this.recalcAnchors()
      measured = true
    }
    if (this.anchorsNow.length === 0) return // 还没有可读的视口证据（首帧/正文未到）
    this.viewportSeen = true
    if (this.pendingJumpNow !== null || this.pendingReveal !== null) return
    if (this.modeSwitchScrollLock !== null) {
      if (Math.abs(this.port.scrollTop() - this.modeSwitchScrollLock) <= 1) return
      this.modeSwitchScrollLock = null
    }
    let at = locateChapter(this.anchorsNow, this.contentTop())
    if (at.chapterIndex !== this.position.chapterIndex && !measured) {
      this.recalcAnchors() // 跨章是低频导航事件：提交前用当前布局重测
      if (this.anchorsNow.length === 0) return
      at = locateChapter(this.anchorsNow, this.contentTop())
    }
    const crossing = at.chapterIndex !== this.position.chapterIndex
    this.commit(crossing ? 'cross' : 'scroll', at.chapterIndex, at.offsetRatio)
    if (crossing) this.backfillBudget = BACKFILL_MAX_CHAPTERS // 用户跨章 = 新 episode
    this.checkBackfill() // 滚到窗口顶 → 补回上一章（裁章后的回溯路径）
  }

  /** 导航直达（目录点击 / 注释面板转交的主序列目标）：目标章未载则加载（落地后由 settleJump 定位）。
   *  **选中即落盘**：章在途时用户切走、视口没动，只靠 handleViewportChange 意图就会静默丢失。
   *  `anchorId` 非空 = 跳到该章文档内的那个锚点（EPUB 目录：同一 XHTML 的多个条目跳不同锚点）。 */
  requestJump(index: number, anchorId: string | null = null): void {
    this.jumpTo({ index, anchorId, offsetWithinNode: 0 })
  }

  /** 按听书段精确落位：目标章可未载，落位等 DOM 提交后由 `settleReveal` 收口。
   *  `locate` 无条件顶对齐；`follow` 只在翻页时顶对齐（ADR-0096）。`write` = 这一跳算不算一次阅读动作。
   *  **不经过段数比例**：段号直接映射到 `[data-pidx]` 块；找不到段落时退该章章首，
   *  不让一次落位把 `pendingReveal` 永久挂住（那会挡住后续所有视口读数）。 */
  reveal(target: ReaderRevealTarget, opts: { mode: RevealMode; write: boolean; bottomInset?: number }): void {
    if (this.tocNow !== null && !this.inRange(target.index)) return
    if (this.paged) {
      // 翻页模式的段落定位归 BookStage；这里只处理跨章（回到章首）。
      this.pagedJumpTo(target.index, opts.write)
      return
    }
    // 定位/跟随是比目录跳章更晚的显式动作：旧导航目标作废，避免两套落位互相拉扯。
    this.selectChapter(target.index)
    this.modeSwitchScrollLock = null
    this.pendingJumpNow = null
    this.pendingReveal = {
      ...target,
      mode: opts.mode,
      write: opts.write,
      bottomInset: Math.max(0, opts.bottomInset ?? 0),
    }
    // 目标章已在 DOM 且无待结补偿：当场量、当场落；有补偿时先等 afterRender，否则补偿会把落位推开。
    if (this.tocNow !== null && this.mounted(target.index) && this.pendingScrollFixes.length === 0) {
      this.settleReveal()
      return
    }
    // 显式定位/跟随先按「读到这一章」落一笔，按了就有可观测反应；精确段位等正文到货后补（write:false 不走）。
    if (opts.write && this.tocNow !== null) this.commit('jump', target.index, 0)
    // 章未载 / 目录未到：推一拍，等 open 或 load 把块提交进 DOM 后由 afterRender 收口。
    this.domRevision += 1
    this.store.set({ domRevision: this.domRevision })
    if (this.tocNow !== null && this.inflight === null) void this.requestChapter(target.index)
  }

  /** 撤销在途跳章（读者接管视口）：清 pending，并按当前视口重记消费位置。
   *  `requestJump` 已按目标章写过一笔，不重记会把读者留在一条他没看见的章上。 */
  cancelJump(): void {
    this.modeSwitchScrollLock = null
    const hadJump = this.pendingJumpNow !== null
    this.pendingJumpNow = null
    // 到书末继续翻页也会触发接管。无滚动视口的当前章仍要等到货，真正换章由 pagedJumpTo 改目标。
    if (!this.paged || this.pendingPagedJump !== this.position.chapterIndex) this.pendingPagedJump = null
    this.pendingReveal = null
    if (!hadJump || this.paged || this.restoring) return
    this.recalcAnchors()
    if (this.anchorsNow.length === 0) return
    const at = locateChapter(this.anchorsNow, this.contentTop())
    this.commit('cross', at.chapterIndex, at.offsetRatio)
  }

  /** 正文内链跳转：**先采返回位置，再导航**。
   *  - `backlink` 本身就是返回动作，消费栈里那条而不是再压一条；
   *  - 其余角色先采点压栈（脚注也采点：面板里还能再点到主序列）。
   *  返回这条采点当句柄（null = 没采到/backlink/越界），关闭面板只消费打开时压的那条。 */
  followLink(target: ReadingTarget, role: LinkRole): VisibleNode | null {
    if (target.kind === 'chapter' && !this.inRange(target.index)) return null // 越界目标：不采点、不导航
    let entry: VisibleNode | null = null
    if (role === 'backlink') {
      if (this.returnStack.length > 0) this.returnStack.pop()
    } else {
      const here = this.port.currentNode()
      if (here !== null) entry = this.pushReturn(here)
    }
    this.markReturnDepth()
    if (target.kind === 'chapter') {
      this.jumpTo({ index: target.index, anchorId: target.anchorId, offsetWithinNode: 0 })
    }
    return entry
  }

  /** 返回原处（工具栏「返回」/ 关闭注释面板的兜底入口）：弹一条返回项，经**同一单在途加载路径**
   *  落位；来源章若已被裁掉，与目录跳章同一条补载逻辑重新取回。 */
  goBack(): void {
    const entry = this.returnStack.pop()
    if (entry === undefined) return
    this.markReturnDepth()
    this.jumpTo({ index: entry.index, anchorId: entry.nodeId, offsetWithinNode: entry.offsetWithinNode })
  }

  /** 返回栈顶是否仍是这条：关闭补充文档前判断这次关闭会不会真返回引用处（不会导航的关闭不取消在途跳章）。 */
  returnTopIs(entry: VisibleNode | null): boolean {
    return entry !== null && this.returnStack[this.returnStack.length - 1] === entry
  }

  /** 关闭补充文档面板：**只消费「开面板时压入的那一条」**（`entry` 是 `followLink` 交出的句柄）。
   *  栈顶已不是它，说明期间用户又跟了别的链接：弹栈会把主序列送回用户没点过的地方，还会写进存档。
   *  目录直接打开的补充文档（没有句柄）→ 只关面板。 */
  closeSupplement(entry: VisibleNode | null): void {
    if (!this.returnTopIs(entry)) return
    this.goBack()
  }

  /** 目录抽屉的当前项：**当前章内最近的已登记导航锚点**（视口顶已越过的最靠下者，章首算第一个）；
   *  一个都没越过 → 取文档序最近的下方锚点（取导航列表第一条会在 nav 乱序时打错高亮）。
   *  并列按导航顺序取第一条；量不到任何目标（章在途/文字章无节点）→ null，视图不打标。 */
  activeNavId(): string | null {
    const items = this.navigationNow
    if (items === null) return null
    const chapter = this.position.chapterIndex
    const candidates: Array<{ id: string; anchorId: string | null }> = []
    const walk = (list: NavigationItem[]): void => {
      for (const item of list) {
        const t = item.target
        if (t !== null && t.kind === 'chapter' && t.index === chapter)
          candidates.push({ id: item.id, anchorId: t.anchorId })
        walk(item.children)
      }
    }
    walk(items)
    if (candidates.length === 0) return null // 本章没有导航锚点：不建节点索引
    const offsets = this.port.targetOffsets(
      chapter,
      candidates.map((c) => c.anchorId),
    )
    let best: { id: string; off: number } | null = null
    let below: { id: string; off: number } | null = null
    // 越过判据吃「看得见的顶」：目标在顶条遮挡带里（0 < off ≤ inset）还不算滚过去
    const inset = this.topInset
    // `targetOffsets` 与 candidates 同批等长：拿不到偏移 (null/缺席) 一律不是候选（目标不在 DOM）。
    for (const [i, candidate] of candidates.entries()) {
      const off = offsets[i]
      if (off === null || off === undefined) continue
      const id = candidate.id
      if (off <= inset) {
        if (best === null || off > best.off) best = { id, off }
      } else if (below === null || off < below.off) {
        below = { id, off } // 并列者同样留在先到者手里（与上面同口径）
      }
    }
    return best?.id ?? below?.id ?? null
  }

  /** 显式选章允许再取失败章，哪怕这次还要等另一发预取释放在途槽。 */
  private selectChapter(index: number): void {
    if (this.failedIndex === null) return
    if (this.failedIndex === index) this.failedIndex = null
    if (this.state.error !== null) this.store.set({ error: null })
  }

  /** 无滚动视口跳章：同章已载不动，未载目标记成待办，等当前在途释放后必须补拉。
   * 同章已载不写 0，避免把正在看的页在存档里改成章首。 */
  private pagedJumpTo(index: number, write: boolean): void {
    if (!this.inRange(index)) return
    this.modeSwitchScrollLock = null
    this.pendingJumpNow = null
    this.pendingReveal = null
    this.selectChapter(index)
    const loaded = this.mounted(index)
    this.pendingPagedJump = loaded ? null : index
    if (index !== this.position.chapterIndex) this.commit(write ? 'jump' : 'restore', index, 0)
    if (!loaded) void this.requestChapter(index)
  }

  private jumpTo(target: JumpTarget): void {
    // 越界目标什么都不做：写进去等于把「读到第 N 章」落成不存在的章，pendingJump 也再也等不到挂载。
    if (!this.inRange(target.index)) return
    this.modeSwitchScrollLock = null
    this.pendingScrollFixes = [] // 导航落位归 settleJump，旧补偿作废
    this.pendingReveal = null // 导航是更晚的显式动作：挂起的听书落位作废
    this.backfillBudget = BACKFILL_MAX_CHAPTERS // 跳章 = 新 episode
    if (this.paged) {
      // 翻页模式没有滚动视口，也没有 binding.rendered 去结算 pendingJump：只写章号 + 载章；
      // 页内落位（起点/末页）由 BookStage 的 pendingLand 自己摆。
      this.pagedJumpTo(target.index, true)
      return
    }
    this.selectChapter(target.index)
    this.setPendingJump(target)
    this.commit('jump', target.index, 0)
    if (!this.mounted(target.index)) void this.requestChapter(target.index)
  }

  /** 目标章下标是否落在当前目录范围内（目录还没发布 = 无从判断，一律不算有效） */
  protected inRange(index: number): boolean {
    const toc = this.tocNow
    return toc !== null && index >= 0 && index < toc.length
  }

  /** 压一条返回项：与栈顶**同一处**的快照不重复压（视口没动过，压两份只让工具栏多一次「返回原处」）。
   *  返回这个位置当前那条，调用方拿它当「关闭面板要消费哪条」的句柄。 */
  private pushReturn(snapshot: VisibleNode): VisibleNode {
    const top = this.returnStack[this.returnStack.length - 1]
    if (
      top !== undefined &&
      top.index === snapshot.index &&
      top.nodeId === snapshot.nodeId &&
      top.offsetWithinNode === snapshot.offsetWithinNode
    )
      return top
    this.returnStack.push(snapshot)
    return snapshot
  }

  private markReturnDepth(): void {
    const depth = this.returnStack.length
    if (this.store.get().returnDepth !== depth) this.store.set({ returnDepth: depth })
  }

  /** 渲染后拍点（唯一入口：阅读器的 DOM 绑定在测量帧里调它）。次序固定：落位 → 重测锚点 →
   *  结算滚动补偿 → 预取/回溯补载。这一趟的重测无条件：它是唯一知道「新章块已提交进 DOM」的时刻，
   *  滚动帧里那次可能量在提交之前。视图只看 `state.domRevision` 决定这一帧要不要拍。 */
  afterRender(): void {
    this.settleJump()
    this.recalcAnchors()
    this.applyScrollFixes()
    // 精确段落位排在滚动补偿之后：它是这一拍最终的视口意图，补偿只负责不让前插/裁章跳屏。
    this.settleReveal()
    if (this.restoring) return // 落位帧之前 DOM 已提交但视口还没落：不预取、不补载
    this.checkPreload()
    this.checkBackfill()
  }

  /** 排版复位：视图排版 effect 的唯一入口。把「变化前视口顶所在节点」拉回同一相对位置；
   *  目标量不到 → 不落位、**快照不清**（清掉等于让这一轮排版再也找不回锚）。插图框已按可信
   *  宽高预留，量到的偏移就是可信的；位置提交仍归会话（复位后喂一次视口读数）。 */
  applyTypesetRelocation(): void {
    const snap = this.lastVisibleBeforePrefs
    if (snap === null) return
    const off = this.port.targetOffset(snap.index, snap.nodeId)
    if (off === null) return
    this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + off + snap.offsetWithinNode - this.topInset)))
    this.sampleVisibleBeforePrefsChange() // 复位后重采：连调两次排版也各有正确锚
    this.handleViewportChange({ layoutChanged: true })
  }

  /** 听书段落的落位：目标章挂载后量 `[data-pidx]` 块的视口偏移并顶对齐；与 `settleJump` 同一套
   *  「先挂载再测量」硬次序。`write` 决定走 `jump`（落盘 + flush）还是 `restore`（只站定不写），
   *  后者让「回阅读器」保持 `ADR-0094` 的零进度写语义。 */
  private settleReveal(): void {
    const target = this.pendingReveal
    if (target === null) return
    // 存档恢复的双帧落位尚未完成：此刻的 scrollTop 还是进入前的旧值，量了也会被恢复覆盖。
    if (this.restoring) return
    if (!this.mounted(target.index)) {
      // 章还没提交进 DOM：能载就载，载不动就等下一拍；不在这里挂死。
      if (this.tocNow !== null && this.inflight === null) void this.requestChapter(target.index)
      return
    }
    const geometry = this.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex) ?? null
    const top = geometry?.top ?? this.port.targetOffset(target.index, null)
    if (top === null) {
      // 章块挂载了却量不到落点：放弃这一次，别让 pendingReveal 永久挡住后续视口读数。
      this.pendingReveal = null
      return
    }
    const height = geometry?.height ?? 0
    const viewH = this.port.viewHeight()
    const bandTop = this.topInset
    const bandBottom = Math.max(bandTop, viewH - target.bottomInset)
    const fullyVisible = top >= bandTop && top + height <= bandBottom
    if (target.mode === 'follow' && fullyVisible) {
      // 跟读只在「目标成为当前可见的最后一段，且已经落到带的下半部」时翻页；否则这一页里
      // 不动。翻页的落点仍是带顶（不居中）：视口顶 = 正在念的段，位置才有唯一读法。
      const next = this.port.targetOffsetOfParagraph?.(target.index, target.paragraphIndex + 1) ?? null
      const lastVisible = next === null || next.top >= bandBottom
      const lowerHalf = top + height > bandTop + (bandBottom - bandTop) * 0.6
      if (!lastVisible || !lowerHalf) {
        this.pendingReveal = null
        return
      }
    }
    // 所有落位都对齐到带顶（带顶已扣掉顶条）；跟读翻页也落在带顶——视口顶 = 正在念的段，位置才有唯一读法。
    const delta = top - bandTop
    this.pendingReveal = null
    // 同步滚动事件若在 setScrollTop 里到达，由 holdViewport 挡住；异步事件由幽灵写闸兜住。
    this.holdViewport = true
    try {
      this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + delta)))
    } finally {
      this.holdViewport = false
    }
    this.recalcAnchors()
    const anchor = this.anchorsNow.find((x) => x.index === target.index)
    if (anchor === undefined) return
    this.commit(target.write ? 'jump' : 'restore', target.index, ratioWithin(anchor, this.contentTop()))
  }

  /** pendingJump 的目标已渲染 → 按真实位置定位并清零。**先挂载再测量**是硬次序。
   *  定位后补一笔**真实比例**（章号意图 requestJump 已落盘，这里补「落位后读到章内哪儿」）。
   *  **窄回退**：章块已挂载而锚点量不到（悬空锚点 / 手改元数据）退回该章章首——挂住的代价是
   *  `handleViewportChange` 被 pendingJump 整条早退，滚动不再落盘。正文确实没挂载（在途）才继续挂住。 */
  private settleJump(): void {
    const jump = this.pendingJumpNow
    if (jump === null) return
    let off = this.port.targetOffset(jump.index, jump.anchorId)
    let offsetWithinNode = jump.offsetWithinNode
    if (off === null && jump.anchorId !== null && this.mounted(jump.index)) {
      off = this.port.targetOffset(jump.index, null)
      offsetWithinNode = 0
    }
    if (off === null) return
    // 让出顶条：目标落在看得见的顶（与恢复同一条口径），不藏在条后；向上取整避开亚像素截断退章。
    this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + off + offsetWithinNode - this.topInset)))
    this.pendingJumpNow = null // 清目标不推进 DOM 版本：这是测量自己的产物
    this.recalcAnchors()
    const a = this.anchorsNow.find((x) => x.index === jump.index)
    if (a === undefined) return
    this.commit('jump', jump.index, ratioWithin(a, this.contentTop()))
  }

  /** 已载表发布：换引用即换版本，同一次通知里推进 DOM 版本（视图按它判断「这一帧要不要拍」）。 */
  protected publishChapters(chapters: Array<ChapterContent | null>, patch: Partial<ReaderSessionState> = {}): void {
    this.chaptersNow = chapters
    this.domRevision += 1
    this.store.set({ chapters, domRevision: this.domRevision, ...patch })
  }

  /** 置待定位目标：目标可能已在 DOM（同章锚点跳转），推进 DOM 版本请求一拍。
   *  **清目标不推进**（`settleJump` 里直接置空）：那是测量自己的产物，不该再叫一拍。 */
  private setPendingJump(target: JumpTarget): void {
    this.pendingJumpNow = target
    this.domRevision += 1
    this.store.set({ domRevision: this.domRevision })
  }

  /** 该章正文是否已挂载（`mountedSet` 随载入/裁剪同步维护；会话只看这张索引）。 */
  protected mounted(index: number): boolean {
    return this.mountedSet.has(index)
  }

  /** 锚点刷新（存档恢复、布局变化、渲染后拍点与失败定位共用）；同时记下这次测量吃的是哪份已载表。 */
  protected recalcAnchors(): void {
    this.anchorsNow = this.port.measureAnchors()
    this.anchorsFrom = this.chaptersNow
  }

  /** 参考章的新旧起点差（裁章与前插共享）；块高不含章间外边距，量不到参考章时返回 null，调用方走回退。 */
  private anchorDelta(keep: { index: number; start: number } | null): number | null {
    if (keep === null) return null
    const after = this.anchorsNow.find((x) => x.index === keep.index)
    return after === undefined ? null : after.start - keep.start
  }

  /** 渲染后结算滚动补偿：裁章 → 按参考章起点差下移；前插 → 按原来第一章的新旧起点差上移。
   *  只改滚动位、不碰位置真相，下一次视口读数照常修正；必须在 DOM 提交之后做。
   *  参考章量不到时：裁章退回高度和，前插退回新章块高。 */
  private applyScrollFixes(): void {
    const fixes = this.pendingScrollFixes
    if (fixes.length === 0) return
    this.pendingScrollFixes = []
    for (const fix of fixes) {
      const delta = this.anchorDelta(fix.keep)
      if (delta !== null) {
        this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + delta)))
        continue
      }
      if (fix.kind === 'drop') {
        this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() - fix.px)))
        continue
      }
      const a = this.anchorsNow.find((x) => x.index === fix.index)
      if (a !== undefined) this.port.setScrollTop(Math.ceil(Math.max(0, this.port.scrollTop() + a.height)))
    }
  }

  /** 采点：在 `setPref` 的同步调用栈里执行——那一刻 React 还没重渲染、DOM 还是旧排版，是唯一拿得到「变化前位置」的时刻。 */
  private sampleVisibleBeforePrefsChange(): void {
    if (this.paged) {
      this.lastVisibleBeforePrefs = null
      return
    }
    this.lastVisibleBeforePrefs = this.port.currentNode()
  }

  /** prefs 采点订阅（`open` 挂、`dispose` 摘，幂等）：排版三量变化采旧 DOM 可见节点；模式切换采旧模式章 + 段锚（同一栈里探针与 DOM 仍属旧模式）。 */
  protected subscribePrefs(): void {
    if (this.prefsUnsub !== null) return
    const initial = prefsStore.get()
    this.lastTypesetKey = `${initial.fontSize}:${initial.lineHeight}:${initial.measure}`
    this.prefsUnsub = prefsStore.subscribe(() => {
      const next = prefsStore.get()
      const modeChanged = next.readingMode !== this.lastReadingMode
      if (modeChanged) {
        this.lastReadingMode = next.readingMode
        this.modeAnchor = this.deps.paragraphAt?.() ?? null
      }
      const typeset = `${next.fontSize}:${next.lineHeight}:${next.measure}`
      if (!modeChanged && typeset === this.lastTypesetKey) return
      this.lastTypesetKey = typeset
      this.sampleVisibleBeforePrefsChange()
    })
  }

  /** 取消挂起帧并清布局标记：上一代（换书/退出）的视口事件不再代表任何东西。 */
  protected cancelPendingFrame(): void {
    if (this.frame === null) return
    const handle = this.frame.handle
    this.frame = null
    this.pendingLayout = false
    this.viewportFeed.cancelFrame(handle)
  }
}
