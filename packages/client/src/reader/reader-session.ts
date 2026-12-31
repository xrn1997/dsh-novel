import { hasProgress } from '@dsh-novel/shared/reading-position.js'
import { describeError } from '../app/api.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { ReaderNavigation } from './reader-navigation.js'
import { createStore, prefsStore } from '../app/store.js'
import { changeLayout, readingLayout, typesetKey, type LayoutChange, type ReadingLayout } from './reading-layout.js'
import type { ChapterContent, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import {
  BACKFILL_MAX_CHAPTERS,
  IMMEDIATE_VIEWPORT_FEED,
  PIDX_ANCHOR_PREFIX,
  initialReaderState,
  type JumpTarget,
  type PendingReveal,
  type ReaderPort,
  type ReaderRevealTarget,
  type ReaderSessionDeps,
  type ReaderSessionState,
  type ReaderRestoreTarget,
  type RevealMode,
  type VisibleNode,
  type DebouncedSave,
} from './reader-session-types.js'
import { debounce } from '../app/util.js'
import { ReaderScrollViewport, type ScrollFacts } from './reader-scroll-viewport.js'
export type * from './reader-session-types.js'

/** 恢复位预约：目录已发布但存档章还没问回来时，预取会先抢走在途槽、整条恢复丢失。 */
const RESTORE_SLOT = -1

/**
 * 阅读会话：目录 / 存档恢复 / 逐章加载 / 预取 / 进度落盘 / 待跳与模式锚的时序唯一持有者。
 * 滚动几何（锚点、补偿、可见范围）住私有的 `ReaderScrollViewport`，它只吃现场快照并产出决策；
 * 翻页 / 摸鱼模式下它保持静默，跳章 / 恢复 / 进度仍由本会话统一收口。
 */
export class ReaderSession {
  private readonly deps: ReaderSessionDeps
  private readonly navigation: ReaderNavigation
  private readonly t: Translate
  private readonly store = createStore<ReaderSessionState>(initialReaderState())
  private readonly save: DebouncedSave
  private readonly viewport: ReaderScrollViewport
  private frame: { handle: number; layoutChanged: boolean } | null = null
  /** 只有本次存档恢复持有的令牌可以在双帧后落位。 */
  private restoring: symbol | null = null
  private backfillBudget = BACKFILL_MAX_CHAPTERS
  private bookKey = ''
  private sourceId = ''
  /** 仅作稀疏窗口的成员索引，目录和正文始终从同一版状态读取。 */
  private readonly mountedSet = new Set<number>()
  /** 导航只排一份完整目标。跨版式仍保留章内位置，直到实际承接它的视口完成定位。 */
  private pendingJumpNow: JumpTarget | null = null
  /** 按听书段落位的待办：与 pendingJumpNow 分开，落位时先结导航、再结这条。 */
  private pendingReveal: PendingReveal | null = null
  private inflight: number | null = null
  /** 被单在途槽挡下的相邻章预取：只留最近一个。 */
  private pendingPrefetch: number | null = null
  /** 预取和开书恢复可被主动导航抢占；普通载章仍按单槽排队。 */
  private preemptibleLoad: 'prefetch' | 'restore' | null = null
  private loadSeq = 0
  private loadAbort: AbortController | null = null
  /** 本次阅读位置。只有 commit 决定何时保存。 */
  private position: ReaderRestoreTarget = { chapterIndex: 0, offsetRatio: 0 }
  /** 在架确认前和试读期间只保留最后一笔主动阅读位置。 */
  private trialPosition: ReaderRestoreTarget | null = null
  /** 未成功的滚动跳转只供显式重试，不能继续冻结旧视口或提前占用进度。 */
  private failedLoad: { index: number; jump: JumpTarget | null } | null = null
  /** 连续窗口两端可以分别失败。只暂停失败的一端，双端都失败时依次提供重试。 */
  private readonly edgeErrors = new Map<number, NonNullable<ReaderSessionState['error']>>()
  /** 会话代际：open 与 dispose 各自 +1。 */
  private generation = 0
  /** 开书时查询在架状态，试读入架并补写进度后转为 on。 */
  private onShelfNow: 'pending' | 'unknown' | 'on' | 'off' = 'unknown'
  private pendingExit: (() => void) | null = null
  /** 翻页阅读模式：没有滚动视口，滚动视口保持静默。 */
  private paged = false
  private prefsUnsub: (() => void) | null = null
  /** 切换前从旧模式的探针采下章号和段号（ADR-0116 / ADR-0127）。 */
  private modeAnchor: ReaderRevealTarget | null = null
  /** 上次采样时的排版指纹。 */
  private lastTypesetKey: string | null = null

  constructor(deps: ReaderSessionDeps, port: ReaderPort, saveDebounceMs = 2000, t: Translate = zhTranslate) {
    this.deps = deps
    this.navigation = new ReaderNavigation(port, () => deps.paragraphAt?.() ?? null)
    this.t = t
    this.save = debounce((chapterIndex: number, offsetRatio: number): void => {
      // 普通后台写不打断阅读；首次入架由 joinShelf 单独等待回执。
      void deps.saveProgress(chapterIndex, offsetRatio)?.catch(() => undefined)
    }, saveDebounceMs)
    this.viewport = new ReaderScrollViewport(port, deps.topInset?.bind(deps))
  }

  // ── 只读面 ────────────────────────────────────────────────────────────────

  get state(): ReaderSessionState {
    return this.store.get()
  }

  get pendingJump(): JumpTarget | null {
    return this.paged ? null : this.pendingJumpNow
  }

  get currentPosition(): { chapterIndex: number; offsetRatio: number } {
    return { chapterIndex: this.position.chapterIndex, offsetRatio: this.position.offsetRatio }
  }

  /** 目录已经显示，书架还没给出开书位置。自动跟章不能抢走开书定位。 */
  get waitingForShelf(): boolean {
    return this.inflight === RESTORE_SLOT
  }

  get onShelf(): 'unknown' | 'on' | 'off' {
    return this.onShelfNow === 'pending' ? 'unknown' : this.onShelfNow
  }

  /** 仅当用户已经主动跳章、进度仍等在架判定时，才把离开推迟到本次读架结束。 */
  exitAfterShelfCheck(exit: () => void): void {
    if (this.onShelfNow === 'pending' && this.trialPosition !== null) this.pendingExit = exit
    else exit()
  }

  /** 导航已接管位置和载章槽，迟到的书架只决定是否可以保存。试读仍等 joinShelf。 */
  private finishEarlyNavigation(): void {
    this.savePosition(this.trialPosition, true)
    const exit = this.pendingExit
    this.pendingExit = null
    exit?.()
  }

  subscribe = (cb: () => void): (() => void) => this.store.subscribe(cb)

  /** 已卸载舞台的回调不能清掉后来点的同一处链接。 */
  readonly pageTargetPlaced = (target: JumpTarget): void => {
    if (this.paged && this.pendingJumpNow === target) this.pendingJumpNow = null
  }

  requestChapter(index: number, edge?: 'next' | 'previous'): void {
    void this.load(index, 0, { fromEdge: edge !== undefined, keepViewport: edge === 'previous' })
  }

  private scrollFacts(): ScrollFacts {
    return { chapters: this.state.chapters, position: this.position, mounted: this.mountedSet }
  }

  private resetViewport(): void {
    const frame = this.frame
    this.frame = null
    if (frame) this.deps.viewport?.cancelFrame(frame.handle)
    this.restoring = null
    this.backfillBudget = BACKFILL_MAX_CHAPTERS
    this.viewport.reset()
  }

  private restoreAfterRender(index: number, ratio: number): void {
    const token = this.restoring
    if (token === null) return
    this.deps.afterFrames(() => {
      if (this.restoring !== token) return
      this.viewport.measure(this.scrollFacts())
      this.deps.afterFrames(() => {
        if (this.restoring !== token) return
        this.viewport.restore(index, ratio)
        this.restoring = null
        // 短章可能不会发出 scroll，解冻后仍给预取和回溯一次机会。
        this.publishDom()
      })
    })
  }

  // ── 进入 / 加载 / 续作 ─────────────────────────────────────────────────────

  /** 进入一本书：目录 → 存档恢复；无存档/书架拉不到 → 从头。 */
  async open(
    sourceId: string,
    bookKey: string,
    relocation: ReaderRestoreTarget | null = null,
    refresh = false,
  ): Promise<void> {
    const gen = ++this.generation
    // 未声明本地版式的读口也允许调用方在首次开书前就指定无滚动视口。
    const presetPaged = this.state.toc === null && this.paged
    this.resetViewport()
    this.modeAnchor = null
    this.subscribePrefs()
    this.sourceId = sourceId
    this.bookKey = bookKey
    this.mountedSet.clear()
    this.position = { chapterIndex: 0, offsetRatio: 0 }
    this.trialPosition = null
    this.pendingExit = null
    this.inflight = null
    this.preemptibleLoad = null
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingPrefetch = null
    this.failedLoad = null
    this.edgeErrors.clear()
    this.navigation.reset()
    this.pendingJumpNow = null
    this.pendingReveal = null
    this.onShelfNow = 'pending'
    this.save.cancel()
    this.publishDom(initialReaderState())
    try {
      const nav = await this.deps.fetchNavigation(sourceId, bookKey, refresh)
      if (gen !== this.generation) return
      const toc = nav.chapters
      const prefs = prefsStore.get()
      const mode = !nav.local && presetPaged && prefs.readingMode === 'scroll' ? 'page' : prefs.readingMode
      const layout = readingLayout(bookKey, nav.local ?? null, mode)
      this.lastTypesetKey = typesetKey(layout.plan, prefs)
      this.setPaged(layout.plan.mode !== 'scroll')
      const blank = new Array<ChapterContent | null>(toc.length).fill(null)
      // 先预约再发布目录。预取必须等存档，主动导航可立即接管。
      this.inflight = RESTORE_SLOT
      this.publishDom({ chapters: blank, toc, navigation: nav.items, layout })
      let restoreIndex = 0
      let restoreRatio = 0
      let restore = false
      if (relocation !== null && toc.length > 0) {
        const at = Number.isFinite(relocation.chapterIndex) ? Math.trunc(relocation.chapterIndex) : 0
        restoreIndex = Math.min(Math.max(0, at), toc.length - 1)
        restoreRatio = Number.isFinite(relocation.offsetRatio) ? Math.min(1, Math.max(0, relocation.offsetRatio)) : 0
        restore = true
      }
      try {
        const shelf = await this.deps.fetchShelf()
        if (gen !== this.generation) return
        const mine = shelf.find((b) => b.bookKey === bookKey)
        this.onShelfNow = mine === undefined ? 'off' : 'on'
        if (mine !== undefined) {
          if (toc.length > 0 && !mine.totalChapters) this.deps.saveTotalChapters(toc.length)
          if (!restore && hasProgress(mine.progress) && toc.length > 0) {
            restoreIndex = Math.min(Math.max(0, mine.progress.chapterIndex), toc.length - 1)
            restoreRatio = mine.progress.offsetRatio
            restore = true
          }
        }
      } catch {
        if (gen !== this.generation) return
        this.onShelfNow = 'unknown'
      }
      if (gen !== this.generation) return
      if (this.inflight !== RESTORE_SLOT) return this.finishEarlyNavigation()
      this.inflight = null
      this.commit('restore', restoreIndex, restoreRatio)
      await this.load(restoreIndex, restoreRatio, restore ? { restore: true } : undefined)
    } catch (e) {
      if (gen !== this.generation) return
      this.store.set({ error: toErrorInfo(e, this.t) })
    }
  }

  /** 加载某章（单在途槽）；opts.restore = 双帧后按锚点定位；keepViewport = 前插回溯补载。 */
  async load(
    index: number,
    restoreRatio = 0,
    opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean; fromEdge?: boolean },
  ): Promise<void> {
    if (!this.inRange(index)) return
    const wantsPrefetch = opts?.prefetch === true
    const isTarget = (): boolean =>
      this.pendingJumpNow?.index === index ||
      this.pendingReveal?.index === index ||
      this.position.chapterIndex === index
    if (this.inflight !== null) {
      if (wantsPrefetch || this.inflight === index || this.preemptibleLoad === null) return
      if (this.preemptibleLoad === 'restore' && !isTarget()) return
    }
    const loadToken = ++this.loadSeq
    this.loadAbort?.abort()
    const ctrl = new AbortController()
    this.loadAbort = ctrl
    const gen = this.generation
    const followsTarget = wantsPrefetch || isTarget()
    const isBackground = (): boolean => followsTarget && !isTarget()
    this.inflight = index
    // 前后边界补载和翻页预取都让位给显式导航，但滚动只有一个连续窗口，补载失败必须上屏。
    this.preemptibleLoad = wantsPrefetch || opts?.fromEdge ? 'prefetch' : opts?.restore === true ? 'restore' : null
    // 有存档 → 取得在途槽后才冻结视口读数，载入后走双帧落位。
    if (opts?.restore && !this.paged) this.restoring = Symbol()
    this.store.set({ loadingIdx: index })
    let failed = false
    try {
      const content = await this.deps.fetchChapter(this.sourceId, this.bookKey, index, ctrl.signal)
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      // 在翻页阶段发出的相邻章预取可能在切回滚动后才返回，按落地时的视口补偿。
      const prepend = opts?.keepViewport === true || (wantsPrefetch && index < this.position.chapterIndex)
      if (prepend && !this.paged && this.pendingJumpNow === null) this.viewport.pushPrependFix(index)
      const next = [...this.state.chapters]
      next[index] = content
      this.mountedSet.add(index)
      const background = isBackground()
      // 普通翻章只等正文到达。内链和目录定位还要等舞台测量后确认。
      if (this.paged) {
        if (this.pendingJumpNow?.index === index && this.pendingJumpNow !== this.state.pageTarget)
          this.pendingJumpNow = null
        if (this.pendingReveal?.index === index) this.pendingReveal = null
      }
      this.edgeErrors.delete(index)
      if (background) this.publishDom({ chapters: next })
      else {
        const remaining = this.edgeErrors.entries().next().value
        this.failedLoad = remaining ? { index: remaining[0], jump: null } : null
        this.publishDom({ chapters: next, error: remaining?.[1] ?? null })
      }
      this.pruneToViewport()
      if (opts?.restore === true) this.restoreAfterRender(index, restoreRatio)
    } catch (e) {
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      failed = true
      if (opts?.restore === true) this.restoring = null
      if (isBackground()) {
        if (this.state.error === null) this.failedLoad = { index, jump: null }
        return
      }
      const jump = !this.paged && this.pendingJumpNow?.index === index ? this.pendingJumpNow : null
      this.failedLoad = { index, jump }
      if (jump) this.pendingJumpNow = null
      if (this.pendingReveal?.index === index) this.pendingReveal = null
      if (!this.paged && this.position.chapterIndex === index) {
        const at = this.viewport.locateTop(this.scrollFacts())
        if (at !== null) this.commit('cross', at.chapterIndex, at.offsetRatio)
      }
      const error = toErrorInfo(e, this.t)
      if ((opts?.fromEdge && !jump && !this.paged) || this.edgeErrors.has(index)) this.edgeErrors.set(index, error)
      else this.edgeErrors.clear()
      this.store.set({ error })
    } finally {
      if (gen === this.generation && loadToken === this.loadSeq) {
        this.inflight = null
        this.preemptibleLoad = null
        if (this.loadAbort === ctrl) this.loadAbort = null
        this.store.set({ loadingIdx: null })
        this.settlePendingLoad(failed)
        if (!this.paged && failed && wantsPrefetch && this.state.error === null) this.feedViewport(true)
        else if (opts?.restore !== true && !wantsPrefetch && !this.paged) this.loadEdge('previous')
      }
    }
  }

  private settlePendingLoad(failed: boolean): void {
    // 滚动正文到达后由视口测量、结算跟读。无新 DOM 的失败分支和无滚动视口的版式须在这里续载。
    const index =
      this.pendingJumpNow?.index ??
      (this.paged ? this.position.chapterIndex : failed ? this.pendingReveal?.index : null)
    if (index != null && !this.mountedSet.has(index)) {
      if (index === this.failedLoad?.index) this.pendingPrefetch = null
      else void this.load(index)
      return
    }
    const prefetch = this.pendingPrefetch
    this.pendingPrefetch = null
    if (prefetch !== null) this.prefetchChapter(prefetch)
  }

  retry(): void {
    if (this.failedLoad === null) return void this.open(this.sourceId, this.bookKey, null, true)
    const { index, jump } = this.failedLoad
    if (jump) return this.jumpTo(jump)
    // 存档章首次读取失败时尚未落位。沿用当前会话的比例，别让重试后的首帧把章首写回书架。
    if (
      index === this.position.chapterIndex &&
      !this.pendingJumpNow &&
      !this.pendingReveal &&
      !this.mountedSet.has(index)
    ) {
      void this.load(index, this.position.offsetRatio, { restore: true })
    } else void this.load(index, 0, { keepViewport: index < this.position.chapterIndex })
  }

  async joinShelf(addSeat: () => Promise<void>): Promise<boolean> {
    const gen = this.generation
    await addSeat()
    while (gen === this.generation) {
      const at = this.trialPosition
      if (at === null) {
        this.onShelfNow = 'on'
        return true
      }
      await this.deps.saveProgress(at.chapterIndex, at.offsetRatio)
      if (this.trialPosition === at) this.trialPosition = null
    }
    return false
  }

  dispose(): void {
    this.generation++
    this.pendingExit = null
    this.resetViewport()
    this.prefsUnsub?.()
    this.prefsUnsub = null
    this.modeAnchor = null
    this.inflight = null
    this.preemptibleLoad = null
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingJumpNow = null
    this.pendingReveal = null
    this.save.flush()
  }

  // ── 进度 / 预取 / 模式 ─────────────────────────────────────────────────────

  reportPosition(chapterIndex: number, offsetRatio: number): void {
    if (!this.inRange(chapterIndex)) return
    const ratio = Number.isFinite(offsetRatio) ? Math.max(0, Math.min(0.999999, offsetRatio)) : 0
    this.commit('scroll', chapterIndex, ratio)
  }

  prefetchChapter(index: number): void {
    if (this.restoring !== null) return
    if (!this.inRange(index) || this.mountedSet.has(index)) return
    if (index === this.failedLoad?.index || this.edgeErrors.has(index)) return
    if (this.inflight !== null) {
      this.pendingPrefetch = index
      return
    }
    void this.load(index, 0, { prefetch: true })
  }

  setPaged(paged: boolean): void {
    if (this.paged === paged) return
    this.paged = paged
    this.resetViewport()
    if (!paged) {
      // 切换时正文未到，滚动视口还量不到锚点。仅恢复仍由开书持有的定位。
      if (this.preemptibleLoad === 'restore') this.restoring = Symbol()
      if (this.pendingJumpNow) this.setPendingJump(this.pendingJumpNow)
      return
    }
    // 加载中仍保留原段号和 write。若正文到达前切回滚动，仍须按原听书动作结算。
    const reveal = this.pendingReveal
    if (reveal) {
      if (reveal.index !== this.position.chapterIndex) this.commit('restore', reveal.index, 0)
      this.modeAnchor = { index: reveal.index, paragraphIndex: reveal.paragraphIndex }
      if (this.mountedSet.has(reveal.index)) this.pendingReveal = null
    }
  }

  scrollToSavedPosition(anchor?: { chapterIndex: number; paragraphIndex: number } | null): void {
    this.viewport.scrollToSavedPosition(this.scrollFacts(), anchor)
  }

  takeModeAnchor(): ReaderRevealTarget | null {
    const anchor = this.modeAnchor
    this.modeAnchor = null
    return anchor
  }

  takeModeAnchorFor(chapterIndex: number): number | null {
    const anchor = this.modeAnchor
    if (anchor === null || anchor.index !== chapterIndex) return null
    this.modeAnchor = null
    return anchor.paragraphIndex
  }

  /** 已载集裁到视口章所属的连续区间（滚动模式才记裁章补偿）。 */
  private pruneToViewport(): void {
    const target = this.pendingReveal?.index ?? this.pendingJumpNow?.index
    const dropped = this.viewport.prune(this.scrollFacts(), target, !this.paged && this.pendingJumpNow === null)
    if (dropped.length === 0) return
    const next = [...this.state.chapters]
    for (const i of dropped) {
      next[i] = null
      this.mountedSet.delete(i)
    }
    this.publishDom({ chapters: next })
  }

  /** 落盘位置唯一出口：恢复不写、试读暂存、在架防抖、导航与跨章立即刷出。 */
  private commit(cause: 'restore' | 'jump' | 'cross' | 'scroll', chapterIndex: number, offsetRatio: number): void {
    if (
      cause === 'scroll' &&
      chapterIndex === this.position.chapterIndex &&
      offsetRatio === this.position.offsetRatio
    ) {
      return
    }
    if (this.position.chapterIndex !== chapterIndex) this.modeAnchor = null
    this.position = { chapterIndex, offsetRatio }
    if (this.state.currentChapter !== chapterIndex) this.store.set({ currentChapter: chapterIndex })
    this.pruneToViewport()
    if (cause !== 'restore') this.savePosition(this.position, cause !== 'scroll')
  }

  private savePosition(at: ReaderRestoreTarget | null, immediate: boolean): void {
    if (at === null) return
    if (this.onShelfNow === 'off' || this.onShelfNow === 'pending') {
      this.trialPosition = at
      return
    }
    this.trialPosition = null
    this.save(at.chapterIndex, at.offsetRatio)
    if (immediate) this.save.flush()
  }

  feedViewport(layoutChanged = false): void {
    if (this.paged) return
    if (this.frame !== null) {
      this.frame.layoutChanged ||= layoutChanged
      return
    }
    const feed = this.deps.viewport ?? IMMEDIATE_VIEWPORT_FEED
    const frame = { handle: 0, layoutChanged }
    this.frame = frame
    frame.handle = feed.scheduleFrame(() => {
      if (this.frame !== frame) return
      this.frame = null
      feed.refreshPort()
      this.sampleViewport(frame.layoutChanged)
    })
  }

  private sampleViewport(layoutChanged: boolean): void {
    if (this.restoring !== null || this.viewport.placing) return
    this.loadEdge('next')
    const navigating = this.pendingJumpNow !== null || this.pendingReveal !== null
    const at = this.viewport.sample(this.scrollFacts(), layoutChanged, navigating)
    if (navigating) return
    if (at !== null) {
      const crossing = at.chapterIndex !== this.position.chapterIndex
      if (crossing) this.backfillBudget = BACKFILL_MAX_CHAPTERS
      this.commit(crossing ? 'cross' : 'scroll', at.chapterIndex, at.offsetRatio)
    }
    this.loadEdge('previous')
  }

  private loadEdge(edge: 'next' | 'previous'): void {
    if (this.inflight !== null || this.restoring !== null || this.paged) return
    const previous = edge === 'previous'
    if (previous && (this.pendingJumpNow !== null || this.backfillBudget <= 0)) return
    const facts = this.scrollFacts()
    const index = previous ? this.viewport.backfill(facts) : this.viewport.preload(facts)
    if (index === null) return
    // 前台失败保留重试入口，单侧补载失败只暂停该侧。
    if (this.state.error !== null && (this.edgeErrors.size === 0 || this.edgeErrors.has(index))) return
    if (previous) this.backfillBudget--
    this.requestChapter(index, edge)
  }

  readingInset(): number {
    return this.paged ? 0 : this.viewport.readingInset()
  }

  // ── 跳章 / 落位 / 内链返回 ─────────────────────────────────────────────────

  requestJump(index: number, anchorId?: string | null): void {
    this.jumpTo({ index, anchorId: anchorId ?? null, offsetWithinNode: 0 }, anchorId !== undefined)
  }

  reveal(target: ReaderRevealTarget, opts: { mode: RevealMode; write: boolean; bottomInset?: number }): void {
    const ready = this.state.toc !== null
    if (ready && !this.inRange(target.index)) return
    if (this.paged) {
      // 翻页模式的段落定位归 BookStage；这里只处理跨章（回到章首）。
      this.pagedJumpTo(target.index, opts.write)
      return
    }
    this.selectChapter(target.index)
    if (opts.mode !== 'follow') this.viewport.beginNavigation('locate')
    this.pendingJumpNow = null
    this.pendingReveal = {
      ...target,
      mode: opts.mode,
      write: opts.write,
      bottomInset: Math.max(0, opts.bottomInset ?? 0),
    }
    if (ready && this.mountedSet.has(target.index) && !this.viewport.hasPendingScrollFixes()) {
      this.settleReveal()
      return
    }
    if (opts.write && ready) this.commit('jump', target.index, 0)
    this.publishDom()
    if (ready && !this.mountedSet.has(target.index)) void this.load(target.index)
  }

  cancelJump(): void {
    if (this.failedLoad?.jump) {
      this.failedLoad = null
      this.store.set({ error: null })
    }
    const hadJump = this.pendingJumpNow !== null
    this.pendingJumpNow = null
    this.pendingReveal = null
    if (this.paged && this.state.pageTarget) this.store.set({ pageTarget: null })
    if (!hadJump || this.paged || this.restoring !== null) return
    const at = this.viewport.locateTop(this.scrollFacts())
    if (at === null) return
    this.commit('cross', at.chapterIndex, at.offsetRatio)
  }

  followLink(target: ReadingTarget, role: LinkRole, sourceNode?: string): VisibleNode | null {
    if (target.kind === 'chapter' && !this.inRange(target.index)) return null
    const plan = this.state.layout?.plan
    const entry = this.navigation.visit(role, sourceNode, this.position.chapterIndex, plan, this.paged)
    this.markReturnDepth()
    if (target.kind === 'chapter') this.jumpTo({ index: target.index, anchorId: target.anchorId, offsetWithinNode: 0 })
    return entry
  }

  goBack(): void {
    this.returnTo(this.navigation.back())
  }

  returnTopIs(entry: VisibleNode | null): boolean {
    return this.navigation.isTop(entry)
  }

  closeSupplement(entry: VisibleNode | null): void {
    this.returnTo(this.navigation.closeSupplement(entry, this.state.layout?.plan))
  }

  private returnTo(entry: VisibleNode | null): void {
    this.markReturnDepth()
    if (entry) this.jumpTo({ index: entry.index, anchorId: entry.nodeId, offsetWithinNode: entry.offsetWithinNode })
  }

  activeNavId(): string | null {
    const { navigation, layout } = this.state
    const pdf = layout?.plan.view === 'pdf'
    return this.navigation.activeId(navigation, this.position.chapterIndex, pdf, this.readingInset())
  }

  private selectChapter(index: number): void {
    this.edgeErrors.clear()
    // 主动定位一并撤回双帧落位权。同章仍可复用载入中的正文，异章由 load 抢占。
    this.restoring = null
    if (this.preemptibleLoad === 'restore' && this.inflight === index) this.preemptibleLoad = null
    if (this.inflight === RESTORE_SLOT) {
      this.inflight = null
      this.pendingPrefetch = null
    }
    if (this.failedLoad === null) return
    if (this.failedLoad.index === index || this.failedLoad.jump) this.failedLoad = null
    if (this.state.error !== null) this.store.set({ error: null })
  }

  private pagedJumpTo(index: number, write: boolean, target?: JumpTarget): void {
    if (!this.inRange(index)) return
    this.viewport.beginNavigation('locate')
    this.pendingReveal = null
    const pageTarget = this.state.layout?.plan.view === 'pdf' ? null : (target ?? null)
    const opening = this.inflight === RESTORE_SLOT
    this.selectChapter(index)
    const loaded = this.mountedSet.has(index)
    this.pendingJumpNow = pageTarget ?? (loaded ? null : { index, anchorId: null, offsetWithinNode: 0 })
    if (this.state.pageTarget || pageTarget) this.store.set({ pageTarget })
    if (opening || index !== this.position.chapterIndex) this.commit(write ? 'jump' : 'restore', index, 0)
    if (!loaded) void this.load(index)
  }

  private jumpTo(target: JumpTarget, explicitTarget = true): void {
    if (!this.inRange(target.index)) return
    this.viewport.beginNavigation('jump')
    this.pendingReveal = null
    this.backfillBudget = BACKFILL_MAX_CHAPTERS
    if (this.paged) {
      this.pagedJumpTo(target.index, true, explicitTarget ? target : undefined)
      return
    }
    this.selectChapter(target.index)
    this.setPendingJump(target)
    this.commit('jump', target.index, 0)
    if (!this.mountedSet.has(target.index)) void this.load(target.index)
  }

  private inRange(index: number): boolean {
    const { toc } = this.state
    return toc !== null && Number.isInteger(index) && index >= 0 && index < toc.length
  }

  private markReturnDepth(): void {
    const depth = this.navigation.depth
    if (this.state.returnDepth !== depth) this.store.set({ returnDepth: depth })
  }

  private setPendingJump(target: JumpTarget): void {
    this.pendingJumpNow = target
    this.publishDom()
  }

  /** 章块变动和定位待办必须随同一份快照发布，视口按版本测量一次。 */
  private publishDom(patch?: Partial<ReaderSessionState>): void {
    this.store.set({ ...patch, domRevision: this.state.domRevision + 1 })
  }

  // ── 渲染后拍点 / 排版 / 偏好订阅 ───────────────────────────────────────────

  afterRender(): void {
    if (this.paged) return
    if (this.pendingJumpNow !== null) {
      const result = this.viewport.jump(this.scrollFacts(), this.pendingJumpNow)
      if (result !== null) {
        this.pendingJumpNow = null
        const at = result.position
        if (at) this.commit('jump', at.chapterIndex, at.offsetRatio)
      }
    }
    this.viewport.afterRender(this.scrollFacts())
    this.settleReveal()
    this.loadEdge('next')
    this.loadEdge('previous')
  }

  private settleReveal(): void {
    const target = this.pendingReveal
    if (!target || this.restoring !== null) return
    if (!this.mountedSet.has(target.index)) {
      if (this.inflight === null) this.requestChapter(target.index)
      return
    }
    this.pendingReveal = null
    const at = this.viewport.reveal(this.scrollFacts(), target)
    if (at) this.commit(target.write ? 'jump' : 'restore', at.chapterIndex, at.offsetRatio)
  }

  applyTypesetRelocation(): void {
    if (this.paged) return
    const rich = this.state.layout?.local?.content === 'rich'
    if (this.viewport.applyTypesetRelocation(this.scrollFacts(), rich, this.restoring !== null))
      this.sampleViewport(false)
  }

  private subscribePrefs(): void {
    if (this.prefsUnsub !== null) return
    let mode = prefsStore.get().readingMode
    this.prefsUnsub = prefsStore.subscribe(() => {
      const next = prefsStore.get().readingMode
      const changed = next !== mode
      mode = next
      const layout = this.state.layout
      if (layout) this.applyLayout(changed ? readingLayout(this.bookKey, layout.local, mode) : layout)
    })
  }

  configureLayout(change: LayoutChange): void {
    const { layout } = this.state
    if (!layout) return
    const content = this.state.chapters[this.position.chapterIndex] ?? null
    const next = changeLayout(layout, this.bookKey, prefsStore.get().readingMode, content, change)
    if (next) this.applyLayout(next)
  }

  /** 在旧 DOM 还在场的同步栈采点。只有版式跨越滚动边界时才替换视口。 */
  private applyLayout(layout: ReadingLayout): void {
    const previous = this.state.layout?.plan
    const { plan } = layout
    const modeChanged = plan.mode !== previous?.mode
    const typeset = typesetKey(plan, prefsStore.get())
    if (modeChanged) {
      // 切回同页文字时仍可使用进入原版前的段号。原版自身没有段落测量值。
      if (previous?.view !== 'pdf') this.modeAnchor = this.deps.paragraphAt?.() ?? null
      this.setPaged(plan.mode !== 'scroll')
    } else if (!this.paged && typeset !== this.lastTypesetKey) {
      this.viewport.captureVisibleBeforePrefs()
    }
    this.lastTypesetKey = typeset
    if (layout === this.state.layout) return
    if (!modeChanged) {
      this.store.set({ layout })
      return
    }
    this.store.set({ layout, pageTarget: this.transferPageTarget(layout.plan) })
  }

  private transferPageTarget(plan: ReadingLayout['plan']): JumpTarget | null {
    if (plan.mode === 'scroll' || plan.view === 'pdf') return null
    // 未完成的主动定位优先于旧视口采点。章首内链也要等新舞台确认。
    if (this.pendingJumpNow) return this.pendingJumpNow
    if (plan.view !== 'moyu') return null
    // 从章中切入摸鱼时定位到已读段，章首仍按用户的输出节奏。
    const index = this.position.chapterIndex
    const paragraph = this.takeModeAnchorFor(index)
    if (paragraph === null || paragraph <= 0) return null
    return { index, anchorId: PIDX_ANCHOR_PREFIX + String(paragraph), offsetWithinNode: 0 }
  }
}

function toErrorInfo(e: unknown, t: Translate): { code?: string; message?: string } {
  const err = e as { code?: unknown } | null
  return {
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    message: describeError(e, t),
  }
}
