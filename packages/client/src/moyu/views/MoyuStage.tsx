import { useMoyuStageController } from './moyu-stage-controller.js'
import { useMoyuStageLayout } from './moyu-stage-layout.js'
import { useMoyuNotice } from './use-moyu-notice.js'
import { useCopy } from '../../copy/index.js'
import { EMPTY_PROJECTION, useMoyuTurnProjections } from './moyu-stage-projection.js'
import { useMoyuStreaming } from './use-moyu-streaming.js'
import { MoyuClock } from '../clock.js'
import { isNarrowMoyuStageOf, narrowBasisWidthOf } from '../geometry.js'
import { moyuRevealMemoryOf } from '../reveal.js'
import { ttsPlayer } from '../../tts/player.js'
import { listenFaceOf } from '../../tts/listen-readout.js'
import { useTtsSources } from '../../tts/use-tts-sources.js'
import type { RefObject } from 'react'
import type { ReadingProbe } from '../../reader/reading-probe.js'
import type { ReaderScene, ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession, ReaderSessionState } from '../../reader/reader-session.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { MoyuFollowPort } from '../../tts/follow-controller.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react'
import { useChapterIndex } from './moyu-chapter-index.js'
import { moyuDraftAudioOverrides, useMoyuListenReadout } from './use-moyu-listen-readout.js'
import { useMoyuComposer } from './MoyuComposer.js'
import { useListenFromParagraph } from '../../reader/views/listen-from-paragraph.js'
import { pageActions } from '../../reader/reading-layout.js'
import { useDialogContract } from '../../ui/dialog.js'
import { useMoyuDockMetrics } from './use-moyu-dock-metrics.js'
import { useMoyuChapterNav } from './use-moyu-chapter-nav.js'
import { useQuickEntries } from './moyu-quick-entries.js'
import { useMoyuChat } from './MoyuChat.js'
import {
  previewNodeOf,
  previewTabNameOf as previewTabNameOfOf,
  previewTabPathOf as previewTabPathOfOf,
  tabIconOf as tabIconOfOf,
} from './moyu-preview-view.js'
import { MoyuFilesTree } from './MoyuFilesTree.js'
import { MoyuStageChrome } from './MoyuStageChrome.js'
import type { MoyuDockProps } from './MoyuDock.js'

import { setPref, useStore } from '../../app/store.js'

import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'
import { panelShelf } from '../../shelf/panel-shelf.js'

import type { PreviewTab } from './types.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect } from '../stage-chrome.js'

export { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect }
export type { MoyuEscAction, MoyuEscState, MoyuLayerSource, MoyuStageRect } from '../stage-chrome.js'
export { MoyuOverlayLayer } from './moyu-parts.js'
export interface MoyuStageProps {
  /** 舞台只需跳章和开书是否已就绪。 */
  session: Pick<ReaderSession, 'requestJump' | 'waitingForShelf' | 'pageTargetPlaced'>
  sourceId: string
  bookKey: string
  title: string
  state: ReaderSessionState
  prefs: Prefs
  /** 舞台只调退出与开浮层两个场景动词。 */
  scene: Pick<ReaderScene, 'exitToShelf' | 'toggle'>
  sceneState: ReaderSceneState
  listen: ListenScope
  importNotesCount: number
  onOpenExport: () => void
  onListen: (options?: ListenStartOptions) => void
  onStartFromReading: () => void
  /** 「从本段听」：独立于 onListen 的开关语义，始终按显式章段起播。 */
  onListenFrom: (
    chapterIndex: number,
    paragraphIndex: number,
    draftOverrides?: Omit<ListenStartOptions, 'target'>,
  ) => void
  onClose: () => void
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
  onTtsError: (cause: unknown) => void
  /** 听书设置卡的引擎清单读面（宿主 /novel-api；与阅读器听书条同一束）。 */
  apiGet: <T>(path: string) => Promise<T>
  overlays?: ReactNode
  /** 文件坞初值（测试缝）：缺省恒收起，不看屏宽——章节列表类导航面在三种阅读方式里都是按需面。 */
  defaultDockOpen?: boolean
  /** 与翻页舞台共用阅读位置探针槽。 */
  probePositionRef?: RefObject<ReadingProbe | null>
  /** 跟读让位状态的窄口（见 `MoyuFollowPort`）：舞台不自己存「用户接管过没有」。 */
  follow: MoyuFollowPort
}

/** 揭示进度、菜单层级和滚动位置会影响多个视图。若各子组件分别持有这些状态，
 *  Esc 和滚动处理就得重新拼出现场。这里汇集行为 hook 的读数和动作，再由舞台分给各视图。 */
export type { MoyuFollowPort } from '../../tts/follow-controller.js'
export function MoyuStage(props: MoyuStageProps): ReactNode {
  const model = useStageModel(props)
  return <MoyuStageChrome stage={model} />
}

export type MoyuStageModel = ReturnType<typeof useStageModel>

function useStageModel(props: MoyuStageProps) {
  const {
    session,
    bookKey,
    title,
    state,
    prefs,
    scene,
    sceneState,
    listen,
    importNotesCount,
    onOpenExport,
    onListen,
    onClose,
    onNavigate,
    onTtsError,
    apiGet,
    overlays,
    defaultDockOpen,
    probePositionRef,
    follow,
  } = props
  const t = useCopy()
  const tts = useStore(ttsPlayer)
  const currentChapter = state.currentChapter
  const toc = state.toc
  const currentContent = state.chapters[currentChapter] ?? null
  /** 全局 error 属于上次失败；新章仍在载时不能把它归档或渲染成新章失败。 */
  const currentLoadError = currentContent === null && state.loadingIdx !== currentChapter ? state.error : null
  const turnProjections = useMoyuTurnProjections(state.chapters, toc, bookKey)
  const currentProjection = turnProjections[currentChapter] ?? EMPTY_PROJECTION
  const totalChars = currentProjection.total
  /** 正文只留当前章：不累积历史轮次——从第 6 章跳去第 5 章时，旧模型会把两轮串成
   *  「先 6 后 5」的一问一答，与阅读页的心智相反。章还没内容、也没有错误时不入流（避免空轮）。 */
  const turns = useMemo<number[]>(
    () => (toc === null || (currentContent === null && currentLoadError === null) ? [] : [currentChapter]),
    [toc, currentChapter, currentContent, currentLoadError],
  )
  /** 输入法组合期间退回「textarea 自己画字」：镜面层拿不到组合串的下划线，透明字会让拼音看不见。 */
  const { controller, state: uiState } = useMoyuStageController(defaultDockOpen)
  // 舞台 DOM 量测点：只做节点绑定与拖动测宽；界面状态全住 MoyuStageController。
  const stageRef = useRef<HTMLDivElement | null>(null)
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const dockRef = useRef<HTMLElement | null>(null)
  const addTabBtnRef = useRef<HTMLButtonElement | null>(null)
  const filesMoreBtnRef = useRef<HTMLButtonElement | null>(null)
  const stripTabsRef = useRef<HTMLDivElement | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement | null>(null)
  const viewsBtnRef = useRef<HTMLButtonElement | null>(null)
  const commandBtnRef = useRef<HTMLButtonElement | null>(null)
  const searchSettingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const chapterBtnRef = useRef<HTMLButtonElement | null>(null)
  const chapterDetailBtnRef = useRef<HTMLButtonElement | null>(null)
  const readingStatsBtnRef = useRef<HTMLButtonElement | null>(null)
  const listenBtnRef = useRef<HTMLButtonElement | null>(null)
  const listenSettingsBtnRef = useRef<HTMLButtonElement | null>(null)
  const wasListenPanelOpenRef = useRef(false)
  const chapterListRef = useRef<HTMLDivElement | null>(null)
  const workspaceBtnRef = useRef<HTMLButtonElement | null>(null)
  const presetBtnRef = useRef<HTMLButtonElement | null>(null)
  const permissionBtnRef = useRef<HTMLButtonElement | null>(null)
  const { notices, setNotices, toast, setToast } = useMoyuNotice()
  const focusDockTabOrTree = useCallback((): void => {
    window.requestAnimationFrame(() => {
      const activeTab =
        dockRef.current?.querySelector<HTMLElement>('.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-main') ?? null
      if (activeTab !== null) {
        activeTab.focus()
        return
      }
      treeRef.current?.focus()
    })
  }, [])
  const closeQuickOpen = useCallback(
    (cause: 'escape' | 'outside' = 'escape'): void => {
      controller.setQuickOpen(false)
      if (cause !== 'outside') focusDockTabOrTree()
    },
    [controller, focusDockTabOrTree],
  )
  const layout = useMoyuStageLayout({ stageRef, dockRef, quickOpen: uiState.quickOpen })
  const overlay = {
    ...uiState,
    controller,
    ...layout,
    notices,
    setNotices,
    toast,
    setToast,
    stageRef,
    conversationRef,
    treeRef,
    dockRef,
    focusDockTabOrTree,
    closeQuickOpen,
    openPreviewTab: controller.openPreviewTab,
    closePreviewTab: controller.closePreviewTab,
    closeOtherPreviewTabs: controller.closeOtherPreviewTabs,
    setComposing: controller.setComposing,
    setOpenEditorsOpen: controller.setOpenEditorsOpen,
    setSearchOpen: controller.setSearchOpen,
    setSearchSettingsOpen: controller.setSearchSettingsOpen,
    setSearchScope: controller.setSearchScope,
    setHideVisited: controller.setHideVisited,
    setFilter: controller.setFilter,
    setDockOpen: controller.setDockOpen,
    setDockFullscreen: controller.setDockFullscreen,
    setChaptersOpen: controller.setChaptersOpen,
    setActiveTab: controller.setActiveTab,
    setTrajQuery: controller.setTrajQuery,
    setTrajSelected: controller.setTrajSelected,
    setListenPanelOpen: controller.setListenPanelOpen,
    setListenSettingsView: controller.setListenSettingsView,
    setListenDraft: controller.setListenDraft,
    setShowToBottom: controller.setShowToBottom,
    setFoldedTurns: controller.setFoldedTurns,
    setExpandedThinking: controller.setExpandedThinking,
    setOpenResults: controller.setOpenResults,
    setExpandedGroups: controller.setExpandedGroups,
    setLaunching: controller.setLaunching,
    setMenu: controller.setMenu,
    setCtxMenu: controller.setCtxMenu,
    setQuickOpen: controller.setQuickOpen,
    setActiveDockTab: controller.setActiveDockTab,
    setReadingPos: controller.setReadingPos,
    setChapterTail: controller.setChapterTail,
    setChapterFilter: controller.setChapterFilter,
    setStripScrollSides: controller.setStripScrollSides,
    addTabBtnRef,
    filesMoreBtnRef,
    stripTabsRef,
    searchSettingsBtnRef,
    listenSettingsBtnRef,
    wasListenPanelOpenRef,
    chapterListRef,
    moreBtnRef,
    viewsBtnRef,
    commandBtnRef,
    chapterBtnRef,
    chapterDetailBtnRef,
    readingStatsBtnRef,
    listenBtnRef,
    workspaceBtnRef,
    presetBtnRef,
    permissionBtnRef,
  }
  const {
    openEditorsOpen,
    setOpenEditorsOpen,
    searchOpen,
    setSearchOpen,
    searchSettingsOpen,
    setSearchSettingsOpen,
    searchScope,
    hideVisited,
    setHideVisited,
    filter,
    setFilter,
    dockOpen,
    setDockOpen,
    dockFullscreen,
    setDockFullscreen,
    chaptersOpen,
    setChaptersOpen,
    activeTab,
    setActiveTab,
    listenPanelOpen,
    setListenPanelOpen,
    listenDraft,
    setListenDraft,
    setShowToBottom,
    setFoldedTurns,
    setExpandedThinking,
    setOpenResults,
    setExpandedGroups,
    setLaunching,
    menu,
    setMenu,
    setCtxMenu,
    setQuickOpen,
    previewTabs,
    activeDockTab,
    setActiveDockTab,
    openPreviewTab,
    closePreviewTab,
    activePreview,
    stageRect,
    stageWidth,
    setDragDockWidth,
    dragDockWidthRef,
    dockDragRef,
    dockWidth,
    dockBounds,
    commitDockWidth,
    stripScrollSides,
    setStripScrollSides,
    readingPos,
    setReadingPos,
    chapterTail,
    setChapterTail,
    chapterFilter,
    setChapterFilter,
  } = overlay
  /** 假时钟（③a）：屏幕上的时刻全从这里出，不读系统真钟——理由见 `clock.ts`。 */
  const clockRef = useRef(new MoyuClock())
  /** 揭示台账：按书 × 章记「揭示过没有、上次多少秒」，活在组件之外，
   *  这样 Alt+M 进出或回看已读章都不会把整章重流一遍。 */
  const revealMemory = useMemo(() => moyuRevealMemoryOf(bookKey), [bookKey])
  const { revealed, streaming, elapsed, completeReveal } = useMoyuStreaming({
    currentChapter,
    totalChars,
    revealMemory,
    prefs,
  })
  const pendingScrollTurnRef = useRef<number | null>(null)
  /** 窄口镜像：让位状态归 `follow-controller`，effect 里读这里的最新值——不让位变化本身触发
   *  跟随 effect 重跑（resume 那一下若重跑，会先按旧播放章跳一次）。 */
  const followRef = useRef(follow)
  followRef.current = follow
  /** 听书跟段的所有权：本书在听 ∧ 舞台就在播放章 ∧ 读者没让位。跟段 effect、揭示贴底闸与
   *  「回到底部」抑制共用这一条判据——听书推着视口走时，正文增长不再把视口拽回尾部。 */
  const listenFollowOwns = listen.showing && listen.chapterIndex === currentChapter && !follow.yielded
  /** 窄口上的两个动词：身份稳定（阅读器 memo 出来的就是控制器方法），回调用它们而不是 `follow.xxx`。 */
  const { takeOver: takeOverFollow, resume: resumeFollow } = follow

  controller.syncVolatile({ sceneState, streaming })
  /** 实测舞台宽（宿主主内容区）：窄屏判据与坞宽界都读它，不再看视口宽——
   *  宿主侧栏展开时舞台比视口窄，按视口切窄屏会让坞宽与正文最小 400 的账对不上。 */
  const narrowStage = isNarrowMoyuStageOf(narrowBasisWidthOf(stageRect?.width ?? null))

  // 听书读数全走 listen-readout 的成品：段读数与定时读数都以播放层为准。
  const listenFace = listenFaceOf(tts)
  const listenSources = useTtsSources(listenPanelOpen, apiGet, (message: string) => onTtsError(new Error(message)))
  const composer = useMoyuComposer({
    t: t,
    title: title,
    toc: toc,
    currentChapter: currentChapter,
    setMenu: setMenu,
    setToast,
    setLaunching: setLaunching,
  })
  const resetForBook = useCallback(() => {
    setFoldedTurns(new Set())
    setExpandedThinking(new Set())
    setOpenResults(new Set())
    setExpandedGroups(new Set())
  }, [setExpandedGroups, setExpandedThinking, setFoldedTurns, setOpenResults])

  /** 一层 Esc 只收一层；流式中底层双击 Esc 补完，单击不直接卸载舞台（层序判据归控制器）。 */
  useDialogContract({
    stage: true,
    panelRef: overlay.stageRef,
    onClose: () => {
      controller.handleStageEsc({
        sceneState: sceneState,
        streaming: streaming,
        hasOverlay: () => composer.hasOverlay(),
        dismissOverlays: () => composer.dismissOverlays(),
        focusDockTabOrTree: focusDockTabOrTree,
        focusTree: () => treeRef.current?.focus(),
        completeReveal: completeReveal,
        onClose: onClose,
      })
    },
  })

  /** 「从本段听」：悬停微按钮 + 键盘 / 触屏选区兜底的落点监听。菜单、模态、非对话页一律收起。 */
  const listenFrom = useListenFromParagraph({
    containerRef: conversationRef,
    mountRef: overlay.stageRef,
    kind: 'moyu',
    liveActive: listen.showing && listen.busy,
    suppressed:
      overlay.activeTab !== 'chat' ||
      overlay.menu !== null ||
      overlay.ctxMenu !== null ||
      overlay.quickOpen ||
      sceneState.surface !== null ||
      sceneState.askShelf ||
      composer.permissionConfirm !== null,
    resetKey: `${bookKey}:${currentChapter}`,
  })
  const onListenFromProp = props.onListenFrom
  const startMoyuListenFrom = useCallback(
    (chapterIndex: number, paragraphIndex: number): void => {
      onListenFromProp(chapterIndex, paragraphIndex, moyuDraftAudioOverrides(listenDraft))
    },
    [onListenFromProp, listenDraft],
  )
  const {
    visited,
    jump,
    jumpFromTree,
    openInReader,
    onConversationScroll,
    scrollToBottom,
    locateLiveParagraph,
    updateStripScroll,
  } = useMoyuChat({
    controller,
    session,
    pageTarget: state.pageTarget ?? null,
    bookKey,
    currentChapter,
    toc,
    currentContent,
    currentLoadError,
    currentProjection,
    turns,
    activeTab,
    revealed,
    streaming,
    prefs,
    listen,
    listenFollowOwns,
    narrowStage,
    dockOpen,
    activeDockTab,
    menu,
    listenPanelOpen,
    previewTabs,
    probePositionRef,
    conversationRef,
    stripTabsRef,
    treeRef,
    followRef,
    pendingScrollTurnRef,
    wasListenPanelOpenRef,
    listenSettingsBtnRef,
    setListenDraft,
    setReadingPos,
    setChapterTail,
    setShowToBottom,
    setDockOpen,
    setActiveTab,
    setStripScrollSides,
    completeReveal,
    takeOverFollow,
    resumeFollow,
    onClose,
    resetForBook,
  })
  const previewTabNameOf = (tab: PreviewTab): string => previewTabNameOfOf(tab, toc)
  const previewTabPathOf = (tab: PreviewTab): string => previewTabPathOfOf(tab, toc)
  const tabIconOf = (tab: PreviewTab, base: string): ReactNode => tabIconOfOf(tab, base, t)

  /** 听书错误既上报又落 Toast（Toast 形态挂真实产者）：文案与其余三个听书面同源（`ttsErrorMessage`
   *  是错误码 → 人话的唯一翻译口，裸码不上屏），`onTtsError` 仍交原始 cause。 */
  const reportTtsError = (cause: unknown): void => {
    onTtsError(cause)
    setToast(ttsErrorMessage(t, cause))
  }

  const {
    phase,
    totalChapters,
    chapterChars,
    hasChapterText,
    readingSlot,
    chapterFraction,
    remainingMinutes,
    chapterMinutes,
    bookProgress,
    averageChapterChars,
    bookChars,
    leftChars,
    chapterProgressLabel,
    chapterProgressAria,
    bookProgressLabel,
    bookProgressAria,
    bookProgressDetail,
    remainingAria,
  } = useMoyuDockMetrics({
    t: t,
    revealed: revealed,
    totalChars: totalChars,
    toc: toc,
    currentChapter: currentChapter,
    currentContent: currentContent,
    currentProjection: currentProjection,
    readingPos: readingPos,
    chapterTail: chapterTail,
    streaming: streaming,
    turnProjections: turnProjections,
  })

  const shelfBooks = useStore(panelShelf).books
  const savedListen = useMemo(
    () => shelfBooks?.find((entry) => entry.bookKey === bookKey)?.listen ?? null,
    [shelfBooks, bookKey],
  )
  /* 待机初值与起播解析链同源：起播时按「显式给定 > 服务端 listen 存档 > 全局缺省」取值，
     所以这里只摆全局缺省 + 本书存档，不拿播放层上一场的现场充数——上一场可能是另一本书，
     屏上写着它 1.5x、点起播却按全局缺省出声。存档由 `player.ts` 的 `saveListen` 回写面板投影。 */
  const listenReadout = useMoyuListenReadout({
    t: t,
    listen: listen,
    tts: tts,
    listenFace: listenFace,
    toc: toc,
    currentChapter: currentChapter,
    listenDraft: listenDraft,
    setListenDraft,
    savedListen,
    onListen: onListen,
    setListenPanelOpen,
    listenSources: listenSources,
  })
  const { startMoyuListen, listenRate, listenLiveSegments, tailListenLabel, listenHalted, listenAria } = listenReadout

  const { chapterFiles, chapterOptions, filteredChapters, filteredRootRows } = useChapterIndex({
    toc: toc,
    t: t,
    currentChapter: currentChapter,
    visited,
    filter: filter,
    hideVisited: hideVisited,
    searchScope: searchScope,
    turnProjections: turnProjections,
    chapterFilter: chapterFilter,
  })

  const { chapterActiveSafe, moveChapterActive, setChapterActive } = useMoyuChapterNav({
    chapterOptions,
    currentChapter: currentChapter,
    menu: menu,
    chapterListRef: chapterListRef,
  })

  useEffect(() => {
    setChapterFilter('')
    setChapterActive(0)
    setListenDraft({})
    setListenPanelOpen(false)
  }, [bookKey, setChapterActive, setChapterFilter, setListenDraft, setListenPanelOpen])

  const filesTreeNode = (
    <MoyuFilesTree
      treeRef={treeRef}
      chaptersOpen={chaptersOpen}
      setChaptersOpen={setChaptersOpen}
      filteredChapters={filteredChapters}
      filteredRootRows={filteredRootRows}
      currentChapter={currentChapter}
      visited={visited}
      filter={filter}
      jumpFromTree={jumpFromTree}
      openPreviewTab={openPreviewTab}
      setCtxMenu={setCtxMenu}
      t={t}
    />
  )

  const { quickEntries, openQuickEntry } = useQuickEntries({
    chapterFiles,
    toc: toc,
    openPreviewTab: openPreviewTab,
    focusDockTabOrTree: focusDockTabOrTree,
  })

  const matchCount = filteredChapters.length + filteredRootRows.length

  /** 当前预览 tab 的面板：README / 章节 / 布景文件各走一份内容来源。 */
  const activePreviewNode: ReactNode = useMemo(
    () =>
      previewNodeOf({
        activePreview: activePreview,
        activeDockTab: activeDockTab,
        t: t,
        title: title,
        toc: toc,
        importNotesCount: importNotesCount,
        setActiveDockTab: setActiveDockTab,
        turnProjections: turnProjections,
        chapters: state.chapters,
        openInReader,
      }),
    // 章节预览会重建整章正文：揭示 tick 每 70ms 重渲染舞台，不按输入记忆化就等于每帧刷一遍全文。
    [
      activePreview,
      activeDockTab,
      t,
      title,
      toc,
      importNotesCount,
      setActiveDockTab,
      turnProjections,
      state.chapters,
      openInReader,
    ],
  )

  /** 文件坞的 props 面：状态、effect 与 ref 全部留在舞台，坞只负责渲染（见 `MoyuDock`）。 */
  const dockProps: MoyuDockProps = {
    t: t,
    title: title,
    dockRef: dockRef,
    dockFullscreen: dockFullscreen,
    dockBounds: dockBounds,
    dockWidth: dockWidth,
    dockDragRef: dockDragRef,
    dragDockWidthRef: dragDockWidthRef,
    setDragDockWidth: setDragDockWidth,
    commitDockWidth: commitDockWidth,
    setDockFullscreen: setDockFullscreen,
    setDockOpen,
    activeDockTab: activeDockTab,
    setActiveDockTab: setActiveDockTab,
    previewTabs: previewTabs,
    activePreviewNode,
    openEditorsOpen: openEditorsOpen,
    setOpenEditorsOpen: setOpenEditorsOpen,
    closePreviewTab: closePreviewTab,
    previewTabNameOf,
    previewTabPathOf,
    tabIconOf,
    chaptersOpen: chaptersOpen,
    setChaptersOpen: setChaptersOpen,
    filter: filter,
    setFilter: setFilter,
    hideVisited: hideVisited,
    setHideVisited: setHideVisited,
    searchOpen: searchOpen,
    setSearchOpen: setSearchOpen,
    searchSettingsOpen: searchSettingsOpen,
    setSearchSettingsOpen: setSearchSettingsOpen,
    setQuickOpen: setQuickOpen,
    menu: menu,
    setMenu: setMenu,
    setCtxMenu: setCtxMenu,
    addTabBtnRef: addTabBtnRef,
    filesMoreBtnRef: filesMoreBtnRef,
    searchSettingsBtnRef: searchSettingsBtnRef,
    matchCount,
    narrowStage: narrowStage,
    filesTreeNode,
    stripTabsRef: stripTabsRef,
    stripScrollSides: stripScrollSides,
    updateStripScroll,
    stageWidth: stageWidth,
  }

  return {
    overlay: overlay,
    listenFrom,
    reader: {
      t: t,
      bookChars,
      bookKey: bookKey,
      bookProgress,
      bookProgressAria,
      bookProgressDetail,
      bookProgressLabel,
      clockRef: clockRef,
      copyPath: composer.copyPath,
      currentContent: currentContent,
      actions: pageActions(state.layout, currentContent, props.sourceId),
      currentLoadError: currentLoadError,
      currentProjection: currentProjection,
      elapsed: elapsed,
      entryReady: composer.entryReady,
      hostPort: composer.hostPort,
      importNotesCount: importNotesCount,
      jump,
      leftChars,
      locateLiveParagraph,
      onClose,
      onConversationScroll,
      onNavigate: onNavigate,
      onOpenExport: onOpenExport,
      openInReader,
      overlays: overlays,
      phase,
      prefs: prefs,
      readingSlot,
      remainingAria,
      remainingMinutes,
      revealed: revealed,
      revealMemory: revealMemory,
      scene: scene,
      scrollToBottom,
      setPref,
      state: state,
      streaming: streaming,
      title: title,
      toc: toc,
      totalChars: totalChars,
      turnProjections: turnProjections,
      turns: turns,
    },
    audio: {
      readout: listenReadout,
      listen: listen,
      listenAria,
      listenFace: listenFace,
      listenHalted,
      listenLiveSegments,
      listenRate,
      onListen: onListen,
      onStartFromReading: props.onStartFromReading,
      reportTtsError,
      startMoyuListen,
      startMoyuListenFrom,
      tailListenLabel,
      toggleListenPlayback,
      tts: tts,
    },
    composer,
    dock: {
      currentChapter: currentChapter,
      averageChapterChars,
      chapterActiveSafe,
      chapterChars,
      chapterFraction,
      chapterMinutes,
      chapterOptions,
      chapterProgressAria,
      chapterProgressLabel,
      dockProps,
      hasChapterText,
      moveChapterActive,
      openQuickEntry,
      previewTabPathOf,
      quickEntries,
      setChapterActive,
      totalChapters,
    },
  }
}
