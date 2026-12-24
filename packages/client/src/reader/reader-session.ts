import { hasProgress } from '@dsh-novel/shared/reading-position.js'
import { describeError } from '../app/api.js'
import { zhTranslate } from '../copy/index.js'
import type { Translate } from '../copy/index.js'
import { prunableChapters, visibleChapters } from './reader-load.js'
import { createStore, prefsStore, type ReadingMode } from '../app/store.js'
import type { ChapterContent, ChapterEntry, LinkRole, NavigationItem, ReadingTarget } from '@dsh-novel/shared/wire.js'
import {
  KEEP_AHEAD,
  KEEP_BEHIND,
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
import { ReaderScrollViewport, type ScrollViewportHost } from './reader-scroll-viewport.js'
export type * from './reader-session-types.js'

/** 恢复位预约：目录已发布但存档章还没问回来时，预取会先抢走在途槽、整条恢复丢失。 */
const RESTORE_SLOT = -1

/**
 * 阅读会话：目录 / 存档恢复 / 逐章加载 / 预取 / 进度落盘 / 待跳与模式锚的时序唯一持有者。
 * 滚动几何（锚点、补偿、回溯补载、视口喂入）组合进私有的 `ReaderScrollViewport`；
 * 翻页 / 摸鱼模式下它保持静默，跳章 / 恢复 / 进度仍由本会话统一收口。
 */
export class ReaderSession implements ScrollViewportHost {
  readonly deps: ReaderSessionDeps
  readonly port: ReaderPort
  private readonly t: Translate
  private readonly store = createStore<ReaderSessionState>(initialReaderState())
  private readonly save: DebouncedSave
  private readonly viewport: ReaderScrollViewport
  private bookKey = ''
  private sourceId = ''
  private tocNow: ChapterEntry[] | null = null
  private navigationNow: NavigationItem[] | null = null
  private chaptersNow: Array<ChapterContent | null> = []
  private readonly mountedSet = new Set<number>()
  private domRevision = 0
  /** 待定位目标：渲染落地后由滚动视口定位并清零（不是渲染态）。 */
  private pendingJumpNow: JumpTarget | null = null
  /** 无滚动视口的跳章待办：在途加载释放后必须补拉。 */
  private pendingPagedJump: number | null = null
  /** 按听书段落位的待办：与 pendingJumpNow 分开，落位时先结导航、再结这条。 */
  private pendingReveal: PendingReveal | null = null
  private inflight: number | null = null
  /** 被单在途槽挡下的相邻章预取：只留最近一个。 */
  private pendingPrefetch: number | null = null
  /** 当前在途槽是不是后台预取。 */
  private inflightPrefetch = false
  private loadSeq = 0
  private loadAbort: AbortController | null = null
  /** 本次阅读位置。只有 commit 决定何时保存。 */
  private position = { chapterIndex: 0, offsetRatio: 0 }
  /** 试读只保留最后一笔主动阅读位置。 */
  private trialPosition: { chapterIndex: number; offsetRatio: number } | null = null
  private failedIndex: number | null = null
  /** 正文链接的返回栈（窗口内状态，绝不落盘）。 */
  private returnStack: VisibleNode[] = []
  /** 会话代际：open 与 dispose 各自 +1。 */
  private generation = 0
  /** 开书时查询在架状态，试读入架并补写进度后转为 on。 */
  private onShelfNow: 'unknown' | 'on' | 'off' = 'unknown'
  /** 翻页阅读模式：没有滚动视口，滚动视口保持静默。 */
  private paged = false
  private prefsUnsub: (() => void) | null = null
  /** 切换前从旧模式的探针采下章号和段号（ADR-0116 / ADR-0127）。 */
  private modeAnchor: ReaderRevealTarget | null = null
  private lastReadingMode: ReadingMode = prefsStore.get().readingMode
  /** 上次采样时的排版三量指纹。 */
  private lastTypesetKey: string | null = null

  constructor(deps: ReaderSessionDeps, port: ReaderPort, saveDebounceMs = 2000, t: Translate = zhTranslate) {
    this.deps = deps
    this.port = port
    this.t = t
    this.save = debounce((chapterIndex: number, offsetRatio: number): void => {
      // 普通后台写不打断阅读；首次入架由 joinShelf 单独等待回执。
      void deps.saveProgress(chapterIndex, offsetRatio)?.catch(() => undefined)
    }, saveDebounceMs)
    this.viewport = new ReaderScrollViewport(this)
  }

  // ── 只读面 / 滚动视口借用的窄面 ────────────────────────────────────────────

  get state(): ReaderSessionState {
    return this.store.get()
  }

  get pendingJump(): JumpTarget | null {
    return this.pendingJumpNow
  }

  get currentPosition(): { chapterIndex: number; offsetRatio: number } {
    return { chapterIndex: this.position.chapterIndex, offsetRatio: this.position.offsetRatio }
  }

  get onShelf(): 'unknown' | 'on' | 'off' {
    return this.onShelfNow
  }

  subscribe = (cb: () => void): (() => void) => this.store.subscribe(cb)

  chapters(): Array<ChapterContent | null> {
    return this.chaptersNow
  }

  isMounted(index: number): boolean {
    return this.mounted(index)
  }

  currentPositionNow(): { chapterIndex: number; offsetRatio: number } {
    return this.position
  }

  pendingJumpTarget(): JumpTarget | null {
    return this.pendingJumpNow
  }

  pendingRevealTarget(): PendingReveal | null {
    return this.pendingReveal
  }

  failedChapter(): number | null {
    return this.failedIndex
  }

  inflightChapter(): number | null {
    return this.inflight
  }

  clearPendingJump(): void {
    this.pendingJumpNow = null
  }

  clearPendingReveal(): void {
    this.pendingReveal = null
  }

  onRestoreSettled(): void {
    this.domRevision += 1
    this.store.set({ domRevision: this.domRevision })
  }

  requestChapter(
    index: number,
    ratio = 0,
    opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean },
  ): void {
    void this.load(index, ratio, opts)
  }

  // ── 进入 / 加载 / 续作 ─────────────────────────────────────────────────────

  /** 进入一本书：目录 → 存档恢复；无存档/书架拉不到 → 从头。 */
  async open(sourceId: string, bookKey: string, relocation: ReaderRestoreTarget | null = null): Promise<void> {
    const gen = ++this.generation
    this.viewport.reset()
    this.modeAnchor = null
    this.lastReadingMode = prefsStore.get().readingMode
    this.subscribePrefs()
    this.sourceId = sourceId
    this.bookKey = bookKey
    this.tocNow = null
    this.navigationNow = null
    this.chaptersNow = []
    this.mountedSet.clear()
    this.position = { chapterIndex: 0, offsetRatio: 0 }
    this.trialPosition = null
    this.inflight = null
    this.inflightPrefetch = false
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingPrefetch = null
    this.failedIndex = null
    this.returnStack = []
    this.pendingJumpNow = null
    this.pendingPagedJump = null
    this.pendingReveal = null
    this.onShelfNow = 'unknown'
    this.save.cancel()
    this.domRevision += 1
    this.store.set({
      toc: null,
      navigation: null,
      chapters: [],
      loadingIdx: null,
      error: null,
      domRevision: this.domRevision,
      currentChapter: 0,
      returnDepth: 0,
    })
    try {
      const nav = await this.deps.fetchNavigation(sourceId, bookKey)
      if (gen !== this.generation) return
      const toc = nav.chapters
      this.tocNow = toc
      this.navigationNow = nav.items
      const blank = new Array<ChapterContent | null>(toc.length).fill(null)
      // 先预约槽再发布目录：从这一刻到存档章落定之间没有别的 await，预取插不进来。
      this.inflight = RESTORE_SLOT
      this.publishChapters(blank, { toc, navigation: nav.items })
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
          if (typeof mine.totalChapters !== 'number') this.deps.saveTotalChapters(toc.length)
          if (!restore && hasProgress(mine.progress) && toc.length > 0) {
            restoreIndex = Math.min(Math.max(0, mine.progress.chapterIndex), toc.length - 1)
            restoreRatio = mine.progress.offsetRatio
            restore = true
          }
        }
      } catch {
        /* 书架拉不到：从头读，不阻断进入 */
      }
      if (gen !== this.generation) return
      this.inflight = null
      this.commit('restore', restoreIndex, restoreRatio)
      // 有存档 → 载入后走双帧落位，落位完成前视口读数是进入前的旧值。
      this.viewport.markRestoring(restore && !this.paged && this.inRange(restoreIndex))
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
    opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean },
  ): Promise<void> {
    const toc = this.tocNow
    if (toc === null || index < 0 || index >= toc.length) return
    const wantsPrefetch = opts?.prefetch === true
    if (this.inflight !== null) {
      if (wantsPrefetch || this.inflight === index || !this.inflightPrefetch) return
    }
    const loadToken = ++this.loadSeq
    this.loadAbort?.abort()
    const ctrl = new AbortController()
    this.loadAbort = ctrl
    const gen = this.generation
    const isTarget = (): boolean =>
      this.pendingPagedJump === index ||
      this.pendingJumpNow?.index === index ||
      this.pendingReveal?.index === index ||
      (this.paged && this.position.chapterIndex === index)
    const followsTarget = wantsPrefetch || isTarget()
    const isBackground = (): boolean => followsTarget && !isTarget()
    this.inflight = index
    this.inflightPrefetch = wantsPrefetch
    this.store.set({ loadingIdx: index })
    let failed = false
    try {
      const content = await this.deps.fetchChapter(this.sourceId, this.bookKey, index, ctrl.signal)
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      if (opts?.keepViewport === true && this.pendingJumpNow === null) this.viewport.pushPrependFix(index)
      const next = [...this.chaptersNow]
      next[index] = content
      this.mountedSet.add(index)
      const background = isBackground()
      if (this.pendingPagedJump === index) this.pendingPagedJump = null
      if (background) this.publishChapters(next)
      else {
        this.failedIndex = null
        this.publishChapters(next, { error: null })
      }
      this.pruneToViewport()
      if (opts?.restore === true && this.paged) {
        this.viewport.markRestoring(false)
      } else if (opts?.restore === true) {
        this.viewport.restoreToAnchor(index, restoreRatio, () => gen === this.generation)
      }
    } catch (e) {
      if (gen !== this.generation || loadToken !== this.loadSeq) return
      failed = true
      if (opts?.restore === true) this.viewport.markRestoring(false)
      if (isBackground()) {
        if (this.state.error === null) this.failedIndex = index
        return
      }
      this.failedIndex = index
      const jump = this.pendingJumpNow
      if (jump !== null && jump.index === index) this.pendingJumpNow = null
      if (this.pendingReveal?.index === index) this.pendingReveal = null
      if (!this.paged && this.position.chapterIndex === index) {
        this.viewport.recalcAnchors()
        const at = this.viewport.locateTop()
        if (at !== null) this.commit('cross', at.chapterIndex, at.offsetRatio)
      }
      this.store.set({ error: toErrorInfo(e, this.t) })
    } finally {
      if (gen === this.generation && loadToken === this.loadSeq) {
        this.inflight = null
        this.inflightPrefetch = false
        if (this.loadAbort === ctrl) this.loadAbort = null
        this.store.set({ loadingIdx: null })
        this.settlePendingLoad(failed)
        if (opts?.restore !== true && opts?.prefetch !== true && !this.paged) this.viewport.checkBackfill()
      }
    }
  }

  private settlePendingLoad(failed: boolean): void {
    const jump = this.pendingJumpNow ?? (failed ? this.pendingReveal : null)
    if (jump !== null) {
      if (jump.index === this.failedIndex) return
      if (!this.mounted(jump.index)) void this.load(jump.index)
      return
    }
    const pagedIndex = this.pendingPagedJump
    if (pagedIndex !== null && !this.mounted(pagedIndex)) {
      if (pagedIndex === this.failedIndex) this.pendingPrefetch = null
      else void this.load(pagedIndex)
      return
    }
    const prefetch = this.pendingPrefetch
    if (prefetch === null) return
    this.pendingPrefetch = null
    if (this.inRange(prefetch) && !this.mounted(prefetch) && prefetch !== this.failedIndex) {
      void this.load(prefetch, 0, { prefetch: true })
    }
  }

  retry(): void {
    if (this.failedIndex !== null) {
      void this.load(this.failedIndex)
      return
    }
    void this.open(this.sourceId, this.bookKey)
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
    this.viewport.reset()
    this.prefsUnsub?.()
    this.prefsUnsub = null
    this.modeAnchor = null
    this.inflight = null
    this.inflightPrefetch = false
    this.loadSeq += 1
    this.loadAbort?.abort()
    this.loadAbort = null
    this.pendingPagedJump = null
    this.save.flush()
  }

  // ── 进度 / 预取 / 模式 ─────────────────────────────────────────────────────

  reportPosition(chapterIndex: number, offsetRatio: number): void {
    if (!this.inRange(chapterIndex)) return
    const ratio = Number.isFinite(offsetRatio) ? Math.max(0, Math.min(0.999999, offsetRatio)) : 0
    this.commit('scroll', chapterIndex, ratio)
  }

  prefetchChapter(index: number): void {
    if (this.viewport.isRestoring()) return
    if (!this.inRange(index) || this.mounted(index) || index === this.failedIndex) return
    if (this.inflight !== null) {
      this.pendingPrefetch = index
      return
    }
    void this.load(index, 0, { prefetch: true })
  }

  setPaged(paged: boolean): void {
    if (this.paged === paged) return
    const pagedTarget = this.pendingPagedJump
    const scrollTarget = this.pendingJumpNow
    this.paged = paged
    this.viewport.clearForModeSwitch()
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
  }

  scrollToSavedPosition(anchor?: { chapterIndex: number; paragraphIndex: number } | null): void {
    this.viewport.scrollToSavedPosition(anchor)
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
  pruneToViewport(): void {
    const at = this.position.chapterIndex
    let visible: Set<number> | null = null
    const isVisible = (i: number): boolean =>
      (visible ??= visibleChapters(this.port.measureAnchors(), this.port.scrollTop(), this.port.viewHeight())).has(i)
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
    if (!this.paged && behind.length > 0 && this.pendingJumpNow === null) this.viewport.pushDropFix(at, behind)
    const next = [...this.chaptersNow]
    for (const i of dropped) {
      next[i] = null
      this.mountedSet.delete(i)
    }
    this.publishChapters(next)
  }

  /** 落盘位置唯一出口：恢复不写、试读暂存、在架防抖、导航与跨章立即刷出。 */
  commit(cause: 'restore' | 'jump' | 'cross' | 'scroll', chapterIndex: number, offsetRatio: number): void {
    if (
      cause === 'scroll' &&
      chapterIndex === this.position.chapterIndex &&
      offsetRatio === this.position.offsetRatio
    ) {
      return
    }
    this.position = { chapterIndex, offsetRatio }
    if (this.store.get().currentChapter !== chapterIndex) this.store.set({ currentChapter: chapterIndex })
    this.pruneToViewport()
    if (cause === 'restore') return
    if (this.onShelfNow === 'off') {
      this.trialPosition = this.position
      return
    }
    this.save(chapterIndex, offsetRatio)
    if (cause !== 'scroll') this.save.flush()
  }

  feedViewport(layoutChanged = false): void {
    this.viewport.feedViewport(layoutChanged)
  }

  // ── 跳章 / 落位 / 内链返回 ─────────────────────────────────────────────────

  requestJump(index: number, anchorId: string | null = null): void {
    this.jumpTo({ index, anchorId, offsetWithinNode: 0 })
  }

  reveal(target: ReaderRevealTarget, opts: { mode: RevealMode; write: boolean; bottomInset?: number }): void {
    if (this.tocNow !== null && !this.inRange(target.index)) return
    if (this.paged) {
      // 翻页模式的段落定位归 BookStage；这里只处理跨章（回到章首）。
      this.pagedJumpTo(target.index, opts.write)
      return
    }
    this.selectChapter(target.index)
    this.viewport.clearScrollLock()
    this.pendingJumpNow = null
    this.pendingReveal = {
      ...target,
      mode: opts.mode,
      write: opts.write,
      bottomInset: Math.max(0, opts.bottomInset ?? 0),
    }
    if (this.tocNow !== null && this.mounted(target.index) && !this.viewport.hasPendingScrollFixes()) {
      this.viewport.settle(this.pendingReveal)
      return
    }
    if (opts.write && this.tocNow !== null) this.commit('jump', target.index, 0)
    this.domRevision += 1
    this.store.set({ domRevision: this.domRevision })
    if (this.tocNow !== null && this.inflight === null) void this.load(target.index)
  }

  cancelJump(): void {
    this.viewport.clearScrollLock()
    const hadJump = this.pendingJumpNow !== null
    this.pendingJumpNow = null
    if (!this.paged || this.pendingPagedJump !== this.position.chapterIndex) this.pendingPagedJump = null
    this.pendingReveal = null
    if (!hadJump || this.paged || this.viewport.isRestoring()) return
    this.viewport.recalcAnchors()
    const at = this.viewport.locateTop()
    if (at === null) return
    this.commit('cross', at.chapterIndex, at.offsetRatio)
  }

  followLink(target: ReadingTarget, role: LinkRole): VisibleNode | null {
    if (target.kind === 'chapter' && !this.inRange(target.index)) return null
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

  goBack(): void {
    const entry = this.returnStack.pop()
    if (entry === undefined) return
    this.markReturnDepth()
    this.jumpTo({ index: entry.index, anchorId: entry.nodeId, offsetWithinNode: entry.offsetWithinNode })
  }

  returnTopIs(entry: VisibleNode | null): boolean {
    return entry !== null && this.returnStack[this.returnStack.length - 1] === entry
  }

  closeSupplement(entry: VisibleNode | null): void {
    if (!this.returnTopIs(entry)) return
    this.goBack()
  }

  activeNavId(): string | null {
    const items = this.navigationNow
    if (items === null) return null
    const chapter = this.position.chapterIndex
    const candidates: Array<{ id: string; anchorId: string | null }> = []
    const walk = (list: NavigationItem[]): void => {
      for (const item of list) {
        const target = item.target
        if (target !== null && target.kind === 'chapter' && target.index === chapter) {
          candidates.push({ id: item.id, anchorId: target.anchorId })
        }
        walk(item.children)
      }
    }
    walk(items)
    if (candidates.length === 0) return null
    const offsets = this.port.targetOffsets(
      chapter,
      candidates.map((c) => c.anchorId),
    )
    let best: { id: string; off: number } | null = null
    let below: { id: string; off: number } | null = null
    const inset = this.viewport.topInset
    for (const [i, candidate] of candidates.entries()) {
      const off = offsets[i]
      if (off === null || off === undefined) continue
      if (off <= inset) {
        if (best === null || off > best.off) best = { id: candidate.id, off }
      } else if (below === null || off < below.off) {
        below = { id: candidate.id, off }
      }
    }
    return best?.id ?? below?.id ?? null
  }

  private selectChapter(index: number): void {
    if (this.failedIndex === null) return
    if (this.failedIndex === index) this.failedIndex = null
    if (this.state.error !== null) this.store.set({ error: null })
  }

  private pagedJumpTo(index: number, write: boolean): void {
    if (!this.inRange(index)) return
    this.viewport.clearScrollLock()
    this.pendingJumpNow = null
    this.pendingReveal = null
    this.selectChapter(index)
    const loaded = this.mounted(index)
    this.pendingPagedJump = loaded ? null : index
    if (index !== this.position.chapterIndex) this.commit(write ? 'jump' : 'restore', index, 0)
    if (!loaded) void this.load(index)
  }

  private jumpTo(target: JumpTarget): void {
    if (!this.inRange(target.index)) return
    this.viewport.clearScrollLock()
    this.viewport.clearScrollFixes()
    this.pendingReveal = null
    this.viewport.resetBackfillBudget()
    if (this.paged) {
      this.pagedJumpTo(target.index, true)
      return
    }
    this.selectChapter(target.index)
    this.setPendingJump(target)
    this.commit('jump', target.index, 0)
    if (!this.mounted(target.index)) void this.load(target.index)
  }

  private inRange(index: number): boolean {
    const toc = this.tocNow
    return toc !== null && index >= 0 && index < toc.length
  }

  private pushReturn(snapshot: VisibleNode): VisibleNode {
    const top = this.returnStack[this.returnStack.length - 1]
    if (
      top !== undefined &&
      top.index === snapshot.index &&
      top.nodeId === snapshot.nodeId &&
      top.offsetWithinNode === snapshot.offsetWithinNode
    ) {
      return top
    }
    this.returnStack.push(snapshot)
    return snapshot
  }

  private markReturnDepth(): void {
    const depth = this.returnStack.length
    if (this.store.get().returnDepth !== depth) this.store.set({ returnDepth: depth })
  }

  private setPendingJump(target: JumpTarget): void {
    this.pendingJumpNow = target
    this.domRevision += 1
    this.store.set({ domRevision: this.domRevision })
  }

  private mounted(index: number): boolean {
    return this.mountedSet.has(index)
  }

  private publishChapters(chapters: Array<ChapterContent | null>, patch: Partial<ReaderSessionState> = {}): void {
    this.chaptersNow = chapters
    this.domRevision += 1
    this.store.set({ chapters, domRevision: this.domRevision, ...patch })
  }

  // ── 渲染后拍点 / 排版 / 偏好订阅 ───────────────────────────────────────────

  afterRender(): void {
    this.viewport.afterRender()
  }

  applyTypesetRelocation(): void {
    this.viewport.applyTypesetRelocation()
  }

  private subscribePrefs(): void {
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
      if (this.paged) this.viewport.clearVisibleBeforePrefs()
      else this.viewport.captureVisibleBeforePrefs()
    })
  }
}

function toErrorInfo(e: unknown, t: Translate = zhTranslate): { code?: string; message?: string } {
  const err = e as { code?: unknown } | null
  return {
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    message: describeError(e, t),
  }
}
