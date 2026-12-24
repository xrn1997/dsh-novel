import { useEffect, useRef } from 'react'
import { createStore, useStore } from '../../app/store.js'
import type { Store } from '../../app/store.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf } from '../stage-chrome.js'
import type { MoyuLayerSource, MoyuMenuKey } from '../stage-chrome.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import { previewTabIdOf } from './types.js'
import type { MoyuCtxMenu, PreviewTab, PreviewTarget } from './types.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'

type Update<T> = T | ((prev: T) => T)
const resolveUpdate = <T>(value: Update<T>, prev: T): T =>
  typeof value === 'function' ? (value as (prev: T) => T)(prev) : value

/** 舞台界面状态：菜单 / 搜索 / 文件坞 / 预览 tab / 听书弹层 / 折叠与流式读数现场。 */
export interface MoyuStageUiState {
  composing: boolean
  openEditorsOpen: boolean
  searchOpen: boolean
  searchSettingsOpen: boolean
  searchScope: 'name' | 'nameBody'
  hideVisited: boolean
  filter: string
  dockOpen: boolean
  dockFullscreen: boolean
  chaptersOpen: boolean
  activeTab: 'chat' | 'trajectory'
  trajQuery: string
  trajSelected: string | null
  listenPanelOpen: boolean
  listenSettingsView: 'settings' | 'cast'
  listenDraft: MoyuListenDraft
  showToBottom: boolean
  foldedTurns: Set<number>
  expandedThinking: Set<number>
  openResults: Set<number>
  expandedGroups: Set<number>
  launching: boolean
  menu: MoyuMenuKey
  ctxMenu: MoyuCtxMenu | null
  quickOpen: boolean
  previewTabs: PreviewTab[]
  activeDockTab: string
  activePreview: PreviewTab | null
  readingPos: ReadingPosition | null
  chapterTail: { chapter: number; tail: boolean }
  chapterFilter: string
  stripScrollSides: string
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

const initialState = (defaultDockOpen: boolean | undefined): MoyuStageUiState => ({
  composing: false,
  openEditorsOpen: true,
  searchOpen: false,
  searchSettingsOpen: false,
  searchScope: 'name',
  hideVisited: false,
  filter: '',
  dockOpen: defaultDockOpen ?? false,
  dockFullscreen: false,
  chaptersOpen: true,
  activeTab: 'chat',
  trajQuery: '',
  trajSelected: null,
  listenPanelOpen: false,
  listenSettingsView: 'settings',
  listenDraft: {},
  showToBottom: false,
  foldedTurns: new Set(),
  expandedThinking: new Set(),
  openResults: new Set(),
  expandedGroups: new Set(),
  launching: false,
  menu: null,
  ctxMenu: null,
  quickOpen: false,
  previewTabs: [],
  activeDockTab: 'files',
  activePreview: null,
  readingPos: null,
  chapterTail: { chapter: -1, tail: false },
  chapterFilter: '',
  stripScrollSides: '',
})

function withActivePreview(patch: Partial<MoyuStageUiState>, prev: MoyuStageUiState): MoyuStageUiState {
  const next = { ...prev, ...patch }
  next.activePreview = next.previewTabs.find((tab) => tab.id === next.activeDockTab) ?? null
  return next
}

/**
 * 舞台无头控制器（镜像 `ReaderScene`）：菜单、浮层、文件坞、预览 tab、听书弹层与 Esc 层序都住这里。
 * 视图只订阅 state 并调命令；Esc 行为按层序表推导，进程内可测（无需 jsdom）。
 */
export class MoyuStageController {
  readonly store: Store<MoyuStageUiState>
  /** 视图每帧同步的浅现场（只读给键盘处理读最新值，不进 store、不触发渲染）。 */
  private sceneState: ReaderSceneState
  private streaming = false
  private readonly escStop = new EscStopSequence()
  private readonly now: () => number

  constructor(defaultDockOpen: boolean | undefined, opts: { now?: () => number } = {}) {
    this.store = createStore<MoyuStageUiState>(initialState(defaultDockOpen))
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

  get state(): MoyuStageUiState {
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

  private mutate<K extends keyof MoyuStageUiState>(key: K, update: Update<MoyuStageUiState[K]>): void {
    const prev = this.state
    const value = resolveUpdate(update, prev[key])
    if (Object.is(value, prev[key])) return
    if (key === 'previewTabs' || key === 'activeDockTab') {
      this.store.set(withActivePreview({ [key]: value }, prev))
      return
    }
    this.store.set({ [key]: value })
  }

  setComposing = (value: Update<boolean>): void => this.mutate('composing', value)
  setOpenEditorsOpen = (value: Update<boolean>): void => this.mutate('openEditorsOpen', value)
  setSearchOpen = (value: Update<boolean>): void => this.mutate('searchOpen', value)
  setSearchSettingsOpen = (value: Update<boolean>): void => this.mutate('searchSettingsOpen', value)
  setSearchScope = (value: Update<'name' | 'nameBody'>): void => this.mutate('searchScope', value)
  setHideVisited = (value: Update<boolean>): void => this.mutate('hideVisited', value)
  setFilter = (value: Update<string>): void => this.mutate('filter', value)
  setDockOpen = (value: Update<boolean>): void => {
    const prev = this.state
    const dockOpen = resolveUpdate(value, prev.dockOpen)
    if (dockOpen === prev.dockOpen && (dockOpen || (!prev.quickOpen && prev.ctxMenu === null))) return
    if (!dockOpen) this.store.set({ dockOpen, quickOpen: false, ctxMenu: null })
    else this.store.set({ dockOpen })
  }
  setDockFullscreen = (value: Update<boolean>): void => this.mutate('dockFullscreen', value)
  setChaptersOpen = (value: Update<boolean>): void => this.mutate('chaptersOpen', value)
  setActiveTab = (value: Update<'chat' | 'trajectory'>): void => this.mutate('activeTab', value)
  setTrajQuery = (value: Update<string>): void => this.mutate('trajQuery', value)
  setTrajSelected = (value: Update<string | null>): void => this.mutate('trajSelected', value)
  setListenPanelOpen = (value: Update<boolean>): void => {
    const prev = this.state
    const listenPanelOpen = resolveUpdate(value, prev.listenPanelOpen)
    if (listenPanelOpen === prev.listenPanelOpen && (listenPanelOpen || prev.listenSettingsView === 'settings')) return
    // 弹层收起即回设置主视图：下一次点开不该还停在上一本书的演员表。
    this.store.set(listenPanelOpen ? { listenPanelOpen } : { listenPanelOpen, listenSettingsView: 'settings' })
  }
  setListenSettingsView = (value: Update<'settings' | 'cast'>): void => this.mutate('listenSettingsView', value)
  setListenDraft = (value: Update<MoyuListenDraft>): void => this.mutate('listenDraft', value)
  setShowToBottom = (value: Update<boolean>): void => this.mutate('showToBottom', value)
  setFoldedTurns = (value: Update<Set<number>>): void => this.mutate('foldedTurns', value)
  setExpandedThinking = (value: Update<Set<number>>): void => this.mutate('expandedThinking', value)
  setOpenResults = (value: Update<Set<number>>): void => this.mutate('openResults', value)
  setExpandedGroups = (value: Update<Set<number>>): void => this.mutate('expandedGroups', value)
  setLaunching = (value: Update<boolean>): void => this.mutate('launching', value)
  setMenu = (value: Update<MoyuMenuKey>): void => this.mutate('menu', value)
  setCtxMenu = (value: Update<MoyuCtxMenu | null>): void => this.mutate('ctxMenu', value)
  setQuickOpen = (value: Update<boolean>): void => this.mutate('quickOpen', value)
  setActiveDockTab = (value: Update<string>): void => this.mutate('activeDockTab', value)
  setReadingPos = (value: Update<ReadingPosition | null>): void => this.mutate('readingPos', value)
  setChapterTail = (value: Update<{ chapter: number; tail: boolean }>): void => this.mutate('chapterTail', value)
  setChapterFilter = (value: Update<string>): void => this.mutate('chapterFilter', value)
  setStripScrollSides = (value: Update<string>): void => this.mutate('stripScrollSides', value)

  openPreviewTab = (target: PreviewTarget): void => {
    const prev = this.state
    const id = previewTabIdOf(target)
    const previewTabs = prev.previewTabs.some((tab) => tab.id === id)
      ? prev.previewTabs
      : [...prev.previewTabs, { ...target, id }]
    this.store.set(
      withActivePreview({ dockOpen: true, previewTabs, activeDockTab: id, quickOpen: false, ctxMenu: null }, prev),
    )
  }

  closePreviewTab = (id: string): void => {
    const prev = this.state
    const previewTabs = prev.previewTabs.filter((tab) => tab.id !== id)
    const activeDockTab = prev.activeDockTab === id ? 'files' : prev.activeDockTab
    this.store.set(withActivePreview({ previewTabs, activeDockTab }, prev))
  }

  closeOtherPreviewTabs = (id: string): void => {
    const prev = this.state
    const previewTabs = prev.previewTabs.filter((tab) => tab.id === id)
    this.store.set(withActivePreview({ previewTabs, activeDockTab: id }, prev))
  }

  /** 窗口尺寸变化 / 坞收起：瞬态菜单一律收场。 */
  dismissTransientMenus = (): void => {
    const prev = this.state
    if (!prev.quickOpen && prev.ctxMenu === null) return
    this.store.set({ quickOpen: false, ctxMenu: null })
  }

  /**
   * 舞台 Esc 的一层一步：菜单 → 快速打开 → 详情 → 预览 → 搜索 → 流式补完 → 退出。
   * 浮层 / 模态在场时不分层（由宿主 dialog 契约接管）。
   */
  handleStageEsc(input: MoyuStageEscInput): void {
    if (input.sceneState.surface !== null || input.sceneState.askShelf) return
    const ui = this.current()
    const action = escLayerOf(deriveMoyuEscState(ui, input.hasOverlay()))
    if (action === 'menu') {
      input.dismissOverlays()
      this.store.set({
        menu: null,
        listenPanelOpen: false,
        chapterFilter: '',
        ctxMenu: null,
        listenSettingsView: 'settings',
      })
      return
    }
    if (action === 'quick-open') {
      this.setQuickOpen(false)
      input.focusDockTabOrTree()
      return
    }
    if (action === 'detail') {
      this.setTrajSelected(null)
      return
    }
    if (action === 'preview') {
      this.setActiveDockTab('files')
      return
    }
    if (action === 'search-clear') {
      this.setFilter('')
      return
    }
    if (action === 'search-close') {
      this.setSearchOpen(false)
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
}

/** 舞台控制器 hook：订阅状态并复用同一实例（订阅变化只重渲本舞台模型）。 */
export function useMoyuStageController(defaultDockOpen: boolean | undefined): {
  controller: MoyuStageController
  state: MoyuStageUiState
} {
  const ref = useRef<MoyuStageController | null>(null)
  if (ref.current === null) ref.current = new MoyuStageController(defaultDockOpen)
  const controller = ref.current
  const state = useStore(controller.store)
  useEffect(() => {
    const close = (): void => controller.dismissTransientMenus()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [controller])
  return { controller, state }
}
