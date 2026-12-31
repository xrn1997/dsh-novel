import { createStore } from '../../app/store.js'
import type { Store } from '../../app/store.js'
import { ls } from '../../app/util.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import { MOYU_STAGE_FALLBACK_WIDTH, clampMoyuDockWidth } from '../geometry.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf } from '../stage-chrome.js'
import type { MoyuLayerSource, MoyuMenuKey, MoyuStageRect } from '../stage-chrome.js'
import { DOCK_WIDTH_KEY, readSavedDockWidth } from './moyu-stage-format.js'
import { previewTabIdOf } from './types.js'
import type { MoyuCtxMenu, MoyuNotice, PreviewTab, PreviewTarget } from './types.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'

/** 舞台外壳状态：菜单 / 浮层 / 文件坞 / 预览 tab / 通知 / 已阅读 / 坞宽持久化都在这一格。
 *  子视图只按切片订阅自己渲染的字段，命令走语义动词，不再逐字段暴露 setX。 */
export interface MoyuStageShellState {
  menu: MoyuMenuKey
  ctxMenu: MoyuCtxMenu | null
  quickOpen: boolean
  activeTab: 'chat' | 'trajectory'
  trajQuery: string
  trajSelected: string | null
  toast: string | null
  notices: MoyuNotice[]
  composing: boolean
  dockOpen: boolean
  dockFullscreen: boolean
  activeDockTab: string
  previewTabs: PreviewTab[]
  activePreview: PreviewTab | null
  openEditorsOpen: boolean
  chaptersOpen: boolean
  searchOpen: boolean
  searchSettingsOpen: boolean
  searchScope: 'name' | 'nameBody'
  hideVisited: boolean
  filter: string
  chapterFilter: string
  stripScrollSides: string
  chapterActive: number
  visited: Set<number>
  visitedBookKey: string | null
  listenPanelOpen: boolean
  listenSettingsView: 'settings' | 'cast'
  listenDraft: MoyuListenDraft
  foldedTurns: Set<number>
  expandedThinking: Set<number>
  openResults: Set<number>
  expandedGroups: Set<number>
  stageRect: MoyuStageRect | null
  quickBox: { left: number; top: number; width: number } | null
  savedDockWidth: number | null
  dragDockWidth: number | null
}

/** Esc 处理要读的浅现场（由视图在按键那一拍给，控制器不碰 DOM）。 */
export interface MoyuStageEscInput {
  sceneState: ReaderSceneState
  streaming: boolean
  hasOverlay: () => boolean
  dismissOverlays: () => void
  focusDockTabOrTree: () => void
  focusTree: () => void
  completeReveal: () => void
  onClose: () => void
}

function initialBookUi() {
  return {
    chapterFilter: '',
    chapterActive: 0,
    listenPanelOpen: false,
    listenSettingsView: 'settings' as const,
    listenDraft: {},
    foldedTurns: new Set<number>(),
    expandedThinking: new Set<number>(),
    openResults: new Set<number>(),
    expandedGroups: new Set<number>(),
  }
}

const initialState = (defaultDockOpen: boolean | undefined, savedDockWidth: number | null): MoyuStageShellState => ({
  menu: null,
  ctxMenu: null,
  quickOpen: false,
  activeTab: 'chat',
  trajQuery: '',
  trajSelected: null,
  toast: null,
  notices: [],
  composing: false,
  dockOpen: defaultDockOpen ?? false,
  dockFullscreen: false,
  activeDockTab: 'files',
  previewTabs: [],
  activePreview: null,
  openEditorsOpen: true,
  chaptersOpen: true,
  searchOpen: false,
  searchSettingsOpen: false,
  searchScope: 'name',
  hideVisited: false,
  filter: '',
  stripScrollSides: '',
  ...initialBookUi(),
  visited: new Set(),
  visitedBookKey: null,
  stageRect: null,
  quickBox: null,
  savedDockWidth,
  dragDockWidth: null,
})

function withActivePreview(patch: Partial<MoyuStageShellState>, prev: MoyuStageShellState): MoyuStageShellState {
  const next = { ...prev, ...patch }
  next.activePreview = next.previewTabs.find((tab) => tab.id === next.activeDockTab) ?? null
  return next
}

/** 集合开关（六个塌缩面板共用）：有就删、没有就加，返回新 Set。 */
export function toggleInSet<T>(set: Set<T>, item: T): Set<T> {
  const next = new Set(set)
  if (next.has(item)) next.delete(item)
  else next.add(item)
  return next
}

const TOAST_MS = 4000

/** 舞台外壳与文件坞的无头模块：Esc 层序、通知、已读、章游标与坞宽持久化都住这里。
 *  视图只订阅切片并调语义命令；Esc 行为按层序表推导，进程内可测（无需 jsdom）。 */
export class MoyuStageShell {
  readonly store: Store<MoyuStageShellState>
  private sceneState: ReaderSceneState
  private streaming = false
  private readonly escStop = new EscStopSequence()
  private readonly now: () => number
  private toastTimer: ReturnType<typeof setTimeout> | null = null
  private dockDrag: { x: number; width: number } | null = null

  constructor(defaultDockOpen: boolean | undefined, opts: { now?: () => number; savedDockWidth?: number | null } = {}) {
    this.store = createStore<MoyuStageShellState>(
      initialState(defaultDockOpen, opts.savedDockWidth === undefined ? readSavedDockWidth() : opts.savedDockWidth),
    )
    this.now = opts.now ?? (() => performance.now())
    this.sceneState = {
      surface: null,
      note: null,
      askShelf: false,
      seatAdded: false,
      joinBusy: false,
      joinError: null,
      mask: false,
      escOwner: 'none',
    }
  }

  get state(): MoyuStageShellState {
    return this.store.get()
  }

  subscribe = (cb: () => void): (() => void) => this.store.subscribe(cb)

  /** 键盘处理读的最新层源（视图状态 + 当拍浅现场）。 */
  current(): MoyuLayerSource & { streaming: boolean; sceneState: ReaderSceneState } {
    const st = this.state
    return {
      menu: st.menu,
      ctxOpen: st.ctxMenu !== null,
      quickOpen: st.quickOpen,
      detailSelected: st.trajSelected,
      activeTab: st.activeTab,
      dockOpen: st.dockOpen,
      activeDockTab: st.activeDockTab,
      searchOpen: st.searchOpen,
      filter: st.filter,
      streaming: this.streaming,
      sceneState: this.sceneState,
    }
  }

  /** 视图每帧同步浅现场（替代旧的 uiRef 回写）。 */
  syncVolatile(input: { sceneState: ReaderSceneState; streaming: boolean }): void {
    this.sceneState = input.sceneState
    this.streaming = input.streaming
  }

  setStreaming(streaming: boolean): void {
    this.streaming = streaming
  }

  private set(patch: Partial<MoyuStageShellState>): void {
    this.store.set(patch)
  }

  /* ── 菜单 / 浮层 ──────────────────────────────────────────────────────── */

  openMenu(menu: Exclude<MoyuMenuKey, null>): void {
    if (this.state.menu === menu) return
    this.set({ menu })
  }

  closeMenu(): void {
    if (this.state.menu === null) return
    this.set({ menu: null })
  }

  closeMenuIf(menu: Exclude<MoyuMenuKey, null>): void {
    if (this.state.menu !== menu) return
    this.set({ menu: null })
  }

  toggleMenu(menu: Exclude<MoyuMenuKey, null>): void {
    this.set({ menu: this.state.menu === menu ? null : menu })
  }

  openCtxMenu(menu: MoyuCtxMenu): void {
    this.set({ ctxMenu: menu })
  }

  closeCtxMenu(): void {
    if (this.state.ctxMenu === null) return
    this.set({ ctxMenu: null })
  }

  openQuickOpen(): void {
    if (this.state.quickOpen) return
    this.set({ quickOpen: true })
  }

  closeQuickOpen(): void {
    if (!this.state.quickOpen) return
    this.set({ quickOpen: false })
  }

  selectViewTab(tab: 'chat' | 'trajectory'): void {
    if (this.state.activeTab === tab) return
    this.set({ activeTab: tab })
  }

  filterTrajectory(query: string): void {
    if (this.state.trajQuery === query) return
    this.set({ trajQuery: query })
  }

  selectTrajectoryDetail(key: string | null): void {
    if (this.state.trajSelected === key) return
    this.set({ trajSelected: key })
  }

  /* ── 通知 / Toast ─────────────────────────────────────────────────────── */

  showToast(message: string): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer)
    this.set({ toast: message })
    this.toastTimer = setTimeout(() => {
      this.toastTimer = null
      this.set({ toast: null })
    }, TOAST_MS)
  }

  clearToast(): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer)
    this.toastTimer = null
    if (this.state.toast === null) return
    this.set({ toast: null })
  }

  addNotice(notice: MoyuNotice): void {
    this.set({ notices: [...this.state.notices, notice] })
  }

  dismissNotice(id: string): void {
    const notices = this.state.notices.filter((item) => item.id !== id)
    if (notices.length === this.state.notices.length) return
    this.set({ notices })
  }

  /* ── 文件坞 / 预览 tab ─────────────────────────────────────────────────── */

  openDock(): void {
    if (this.state.dockOpen) return
    this.set({ dockOpen: true })
  }

  closeDock(): void {
    const prev = this.state
    if (!prev.dockOpen && !prev.quickOpen && prev.ctxMenu === null) return
    this.set({ dockOpen: false, quickOpen: false, ctxMenu: null })
  }

  toggleDockFullscreen(): void {
    this.set({ dockFullscreen: !this.state.dockFullscreen })
  }

  selectDockTab(id: string): void {
    const prev = this.state
    if (prev.activeDockTab === id) return
    this.store.set(withActivePreview({ activeDockTab: id }, prev))
  }

  openPreviewTab(target: PreviewTarget): void {
    const prev = this.state
    const id = previewTabIdOf(target)
    const previewTabs = prev.previewTabs.some((tab) => tab.id === id)
      ? prev.previewTabs
      : [...prev.previewTabs, { ...target, id }]
    this.store.set(
      withActivePreview({ dockOpen: true, previewTabs, activeDockTab: id, quickOpen: false, ctxMenu: null }, prev),
    )
  }

  closePreviewTab(id: string): void {
    const prev = this.state
    if (!prev.previewTabs.some((tab) => tab.id === id)) return
    const previewTabs = prev.previewTabs.filter((tab) => tab.id !== id)
    const activeDockTab = prev.activeDockTab === id ? 'files' : prev.activeDockTab
    this.store.set(withActivePreview({ previewTabs, activeDockTab }, prev))
  }

  closeOtherPreviewTabs(id: string): void {
    const prev = this.state
    const previewTabs = prev.previewTabs.filter((tab) => tab.id === id)
    this.store.set(withActivePreview({ previewTabs, activeDockTab: id }, prev))
  }

  toggleOpenEditors(): void {
    this.set({ openEditorsOpen: !this.state.openEditorsOpen })
  }

  toggleChaptersOpen(): void {
    this.set({ chaptersOpen: !this.state.chaptersOpen })
  }

  toggleFileSearch(): void {
    this.set({ searchOpen: !this.state.searchOpen })
  }

  closeFileSearch(): void {
    if (!this.state.searchOpen) return
    this.set({ searchOpen: false })
  }

  toggleSearchSettings(): void {
    this.set({ searchSettingsOpen: !this.state.searchSettingsOpen })
  }

  closeSearchSettings(): void {
    if (!this.state.searchSettingsOpen) return
    this.set({ searchSettingsOpen: false })
  }

  changeSearchScope(scope: 'name' | 'nameBody'): void {
    if (this.state.searchScope === scope) return
    this.set({ searchScope: scope })
  }

  toggleHideVisited(): void {
    this.set({ hideVisited: !this.state.hideVisited })
  }

  setFileFilter(filter: string): void {
    if (this.state.filter === filter) return
    this.set({ filter })
  }

  clearFileFilter(): void {
    this.setFileFilter('')
  }

  setChapterSearch(query: string): void {
    if (this.state.chapterFilter === query) return
    this.set({ chapterFilter: query })
  }

  selectChapterActive(index: number): void {
    if (this.state.chapterActive === index) return
    this.set({ chapterActive: index })
  }

  setStripScrollSides(sides: string): void {
    if (this.state.stripScrollSides === sides) return
    this.set({ stripScrollSides: sides })
  }

  /* ── 听书弹层 / 草稿 ───────────────────────────────────────────────────── */

  openListenPanel(): void {
    if (this.state.listenPanelOpen) return
    this.set({ listenPanelOpen: true })
  }

  closeListenPanel(): void {
    const prev = this.state
    if (!prev.listenPanelOpen && prev.listenSettingsView === 'settings') return
    this.set({ listenPanelOpen: false, listenSettingsView: 'settings' })
  }

  selectListenSettingsView(view: 'settings' | 'cast'): void {
    if (this.state.listenSettingsView === view) return
    this.set({ listenSettingsView: view })
  }

  patchListenDraft(update: MoyuListenDraft | ((prev: MoyuListenDraft) => MoyuListenDraft)): void {
    const prev = this.state.listenDraft
    const next = typeof update === 'function' ? update(prev) : update
    if (Object.is(next, prev)) return
    this.set({ listenDraft: next })
  }

  resetListenDraft(): void {
    const prev = this.state.listenDraft
    if (Object.keys(prev).length === 0) return
    this.set({ listenDraft: {} })
  }

  /* ── 折叠 / 输入法 / 已读 / 章游标 ─────────────────────────────────────── */

  toggleTurnFolded(turnIndex: number): void {
    this.set({ foldedTurns: toggleInSet(this.state.foldedTurns, turnIndex) })
  }

  toggleExpandedGroup(turnIndex: number): void {
    this.set({ expandedGroups: toggleInSet(this.state.expandedGroups, turnIndex) })
  }

  toggleExpandedThinking(turnIndex: number): void {
    this.set({ expandedThinking: toggleInSet(this.state.expandedThinking, turnIndex) })
  }

  toggleOpenResult(turnIndex: number): void {
    this.set({ openResults: toggleInSet(this.state.openResults, turnIndex) })
  }

  markComposing(composing: boolean): void {
    if (this.state.composing === composing) return
    this.set({ composing })
  }

  /** 换书立即重置章节筛选、听书草稿与折叠状态，正文就绪后才记为已读。 */
  visitChapter(bookKey: string, chapter: number, ready: boolean): void {
    const prev = this.state
    if (prev.visitedBookKey !== bookKey) {
      this.set({
        ...(prev.visitedBookKey === null ? {} : initialBookUi()),
        visitedBookKey: bookKey,
        visited: ready ? new Set([chapter]) : new Set(),
      })
      return
    }
    if (!ready || prev.visited.has(chapter)) return
    this.set({ visited: new Set(prev.visited).add(chapter) })
  }

  /* ── 舞台几何 / 坞宽 ───────────────────────────────────────────────────── */

  stageWidth(): number {
    return this.state.stageRect?.width ?? MOYU_STAGE_FALLBACK_WIDTH
  }

  setStageRect(rect: MoyuStageRect | null): void {
    const prev = this.state.stageRect
    if (
      prev === rect ||
      (prev !== null &&
        rect !== null &&
        prev.left === rect.left &&
        prev.top === rect.top &&
        prev.width === rect.width &&
        prev.height === rect.height)
    )
      return
    this.set({ stageRect: rect })
  }

  setQuickBox(box: { left: number; top: number; width: number } | null): void {
    const prev = this.state.quickBox
    if (
      prev === box ||
      (prev !== null && box !== null && prev.left === box.left && prev.top === box.top && prev.width === box.width)
    )
      return
    this.set({ quickBox: box })
  }

  commitDockWidth(width: number): void {
    const next = clampMoyuDockWidth(width, this.stageWidth())
    this.dockDrag = null
    this.set({ savedDockWidth: next, dragDockWidth: null })
    ls.setItem(DOCK_WIDTH_KEY, String(next))
  }

  beginDockResize(clientX: number, width: number): void {
    this.dockDrag = { x: clientX, width }
    if (this.state.dragDockWidth !== null) this.set({ dragDockWidth: null })
  }

  previewDockResize(clientX: number): void {
    const origin = this.dockDrag
    if (origin === null) return
    const next = clampMoyuDockWidth(origin.width + origin.x - clientX, this.stageWidth())
    if (this.state.dragDockWidth === next) return
    this.set({ dragDockWidth: next })
  }

  finishDockResize(): void {
    const next = this.state.dragDockWidth
    this.dockDrag = null
    if (next === null) {
      if (this.state.dragDockWidth !== null) this.set({ dragDockWidth: null })
      return
    }
    this.commitDockWidth(next)
  }

  cancelDockResize(): void {
    this.dockDrag = null
    if (this.state.dragDockWidth !== null) this.set({ dragDockWidth: null })
  }

  /* ── 瞬时菜单 / Esc ────────────────────────────────────────────────────── */

  /** 窗口尺寸变化 / 坞收起：瞬态菜单一律收场。 */
  dismissTransientMenus(): void {
    const prev = this.state
    if (!prev.quickOpen && prev.ctxMenu === null) return
    this.set({ quickOpen: false, ctxMenu: null })
  }

  /**
   * 舞台 Esc 的一层一步：菜单 → 快速打开 → 详情 → 预览 → 流式补完 → 退出。
   * 浮层 / 模态在场时不分层（由宿主 dialog 契约接管）。
   */
  handleStageEsc(input: MoyuStageEscInput): void {
    if (input.sceneState.surface !== null || input.sceneState.askShelf) return
    const ui = this.current()
    const action = escLayerOf(deriveMoyuEscState(ui, input.hasOverlay()))
    if (action === 'menu') {
      input.dismissOverlays()
      this.set({
        menu: null,
        listenPanelOpen: false,
        chapterFilter: '',
        ctxMenu: null,
        listenSettingsView: 'settings',
      })
      return
    }
    if (action === 'quick-open') {
      this.closeQuickOpen()
      input.focusDockTabOrTree()
      return
    }
    if (action === 'detail') {
      this.selectTrajectoryDetail(null)
      return
    }
    if (action === 'preview') {
      this.selectDockTab('files')
      return
    }
    if (action === 'search-clear') {
      this.clearFileFilter()
      return
    }
    if (action === 'search-close') {
      this.closeFileSearch()
      input.focusTree()
      return
    }
    if (input.streaming) {
      if (this.escStop.press(this.now(), true)) input.completeReveal()
      return
    }
    this.escStop.reset()
    input.onClose()
  }

  dispose(): void {
    if (this.toastTimer !== null) clearTimeout(this.toastTimer)
    this.toastTimer = null
    this.dockDrag = null
  }
}
