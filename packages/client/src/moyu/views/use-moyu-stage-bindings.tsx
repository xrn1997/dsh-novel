import { useMoyuOverlayController } from './use-moyu-overlay-controller.js'
import { moyuDraftAudioOverrides } from './use-moyu-listen-readout.js'
import { useListenFromParagraph } from '../../reader/views/listen-from-paragraph.js'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { useCopy } from '../../copy/index.js'

import { EMPTY_PROJECTION, useMoyuTurnProjections } from './moyu-stage-projection.js'

import { useMoyuEsc } from './use-moyu-esc.js'

import { useMoyuStreaming } from './use-moyu-streaming.js'
import { MoyuClock } from '../clock.js'

import { MOYU_COMPOSER_MAX_HEIGHT, isNarrowMoyuStageOf, narrowBasisWidthOf } from '../geometry.js'
import { loadMoyuLaunchCatalog } from '../choices.js'
import type { MoyuLaunchCatalog, MoyuPermissionOption } from '../choices.js'
import { moyuHostStore, moyuWorkspaceStore, refreshMoyuHostPort, refreshMoyuWorkspaces } from '../host.js'

import { moyuRevealMemoryOf } from '../reveal.js'

import { useStore } from '../../app/store.js'

import { ttsPlayer } from '../../tts/player.js'

import { listenFaceOf } from '../../tts/listen-readout.js'
import { useTtsSources } from '../../tts/use-tts-sources.js'

import type { MoyuLayerSource } from '../stage-chrome.js'

import type { ReactNode, RefObject } from 'react'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession } from '../../reader/reader-session.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
/** 跟读让位的窄口：状态机住 `tts/follow-controller`，三种阅读方式共用同一枚；
 *  `yielded` = 已让位（播放推进不许再把舞台拉回正在念的章），另两枚是视图唯一要调的动词。 */
export interface MoyuFollowPort {
  readonly yielded: boolean
  readonly takeOver: () => void
  readonly resume: () => void
}

export interface MoyuStageProps {
  /** 舞台只调跳章这一个会话动词；整个 ReaderSession 的声明会把可调用面放大成「什么都能做」。 */
  session: Pick<ReaderSession, 'requestJump'>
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
  /** 阅读位置量法的出口（与翻页模式的 `BookStage.probeParagraphRef` 同一形态）：舞台把
   *  「此刻在哪一章哪一段」写进来，阅读器在同一个探针槽里注册——三种阅读方式都由阅读器回答
   *  「你在哪」，播放层不按模式分支。 */
  probePositionRef?: RefObject<(() => ReadingPosition | null) | null>
  /** 跟读让位状态的窄口（见 `MoyuFollowPort`）：舞台不自己存「用户接管过没有」。 */
  follow: MoyuFollowPort
}

/** 揭示进度、菜单层级和滚动位置会影响多个视图。若各子组件分别持有这些状态，
 *  Esc 和滚动处理就得重新拼出现场。这里汇集行为 hook 的读数和动作，再由舞台分给各视图。 */
export function useMoyuStageBindings(props: MoyuStageProps) {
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
  const overlay = useMoyuOverlayController(defaultDockOpen)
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
    trajSelected,
    setTrajSelected,
    listenPanelOpen,
    setListenPanelOpen,
    setListenSettingsView,
    listenDraft,
    setListenDraft,
    setShowToBottom,
    setFoldedTurns,
    setExpandedThinking,
    setOpenResults,
    setExpandedGroups,
    draftSnapshot,
    draft,
    setLaunching,
    setToast,
    stageRef,
    conversationRef,
    treeRef,
    dockRef,
    menu,
    setMenu,
    ctxMenu,
    setCtxMenu,
    quickOpen,
    setQuickOpen,
    closeQuickOpen,
    focusDockTabOrTree,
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
    addTabBtnRef,
    filesMoreBtnRef,
    stripTabsRef,
    stripScrollSides,
    setStripScrollSides,
    inputRef,
    searchSettingsBtnRef,
    listenSettingsBtnRef,
    wasListenPanelOpenRef,
    chapterListRef,
    readingPos,
    setReadingPos,
    chapterTail,
    setChapterTail,
    chapterFilter,
    setChapterFilter,
    launchingRef,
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
  /** 摸鱼台的听书跟章现场：上一拍位置。 */
  const lastMoyuListenRef = useRef<{ chapterIndex: number; paragraphIndex: number } | null>(null)

  const hasComposerOverlayRef = useRef<() => boolean>(() => false)
  const dismissComposerOverlaysRef = useRef<() => void>(() => undefined)
  /** 舞台运行现场的唯一写口：Esc 从层源派生，Space / 方向键只读 streaming / sceneState。 */
  const uiRef = useRef<MoyuLayerSource & { streaming: boolean; sceneState: ReaderSceneState }>({
    menu,
    ctxOpen: ctxMenu !== null,
    quickOpen,
    detailSelected: trajSelected,
    activeTab,
    dockOpen,
    activeDockTab,
    searchOpen,
    filter,
    streaming,
    sceneState,
  })
  uiRef.current = {
    menu,
    ctxOpen: ctxMenu !== null,
    quickOpen,
    detailSelected: trajSelected,
    activeTab,
    dockOpen,
    activeDockTab,
    searchOpen,
    filter,
    streaming,
    sceneState,
  }
  /** 实测舞台宽（宿主主内容区）：窄屏判据与坞宽界都读它，不再看视口宽——
   *  宿主侧栏展开时舞台比视口窄，按视口切窄屏会让坞宽与正文最小 400 的账对不上。 */
  const narrowStage = isNarrowMoyuStageOf(narrowBasisWidthOf(stageRect?.width ?? null))

  // 听书读数全走 listen-readout 的成品：段读数与定时读数都以播放层为准。
  const listenFace = listenFaceOf(tts)
  const listenSources = useTtsSources(listenPanelOpen, apiGet, (message: string) => onTtsError(new Error(message)))
  // 弹层收起即回设置主视图：下一次点开不该还停在上一本书的演员表。
  useEffect(() => {
    if (!listenPanelOpen) setListenSettingsView('settings')
  }, [listenPanelOpen, setListenSettingsView])
  // 工作区会话草稿的服务层：宿主公开面缺席＝选择行隐藏、输入不可用，不炸面板。
  const hostPort = useStore(moyuHostStore).port
  const workspace = useStore(moyuWorkspaceStore)
  useEffect(() => {
    // 端口是 apply 时点的快照，宿主客户端服务常在其后才注册：进舞台先重取一次
    // （此后端口对象换代，下面的工作区订阅与发射目录随 `hostPort` 依赖跟进）。
    refreshMoyuHostPort()
  }, [])
  useEffect(() => {
    if (hostPort === null) return
    return refreshMoyuWorkspaces(hostPort)
  }, [hostPort])

  // 发射台三项宿主新会话参数（模式 / 访问模式 / 模型）：目录随端口读一次，选择只服务下一次发射。
  const [launchCatalog, setLaunchCatalog] = useState<MoyuLaunchCatalog>({
    presets: null,
    permissions: null,
    models: null,
  })
  const [presetChoice, setPresetChoice] = useState<string | null>(null)
  const [permissionChoice, setPermissionChoice] = useState<string | null>(null)
  const [modelChoice, setModelChoice] = useState<{ provider: string; model: string; reasoningEffort?: string } | null>(
    null,
  )
  const [permissionConfirm, setPermissionConfirm] = useState<MoyuPermissionOption | null>(null)
  const [permissionAck, setPermissionAck] = useState(false)
  useEffect(() => {
    if (hostPort === null) return
    let alive = true
    void loadMoyuLaunchCatalog(hostPort).then((catalog) => {
      if (alive) setLaunchCatalog(catalog)
    })
    return () => {
      alive = false
    }
  }, [hostPort])

  /** 同步草稿清空时的高度复位（submitComposer 清空 draft 后还原 1 行高度）。 */
  useIsomorphicLayoutEffect(() => {
    const el = inputRef.current
    if (el === null) return
    if (draft === '') {
      el.style.height = ''
      return
    }
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MOYU_COMPOSER_MAX_HEIGHT)}px`
  }, [draft])

  /** 一层 Esc 只收一层；流式中底层双击 Esc 补完，单击不直接卸载舞台。 */
  useMoyuEsc({
    uiRef,
    panelRef: stageRef,
    hasOverlay: () => hasComposerOverlayRef.current(),
    dismissOverlays: () => dismissComposerOverlaysRef.current(),
    closeQuickOpen,
    onClose,
    completeReveal,
    setMenu,
    setListenPanelOpen,
    setChapterFilter,
    setCtxMenu,
    setTrajSelected,
    setActiveDockTab,
    setFilter,
    setSearchOpen,
    treeRef,
  })

  /** 「从本段听」：悬停微按钮 + 键盘 / 触屏选区兜底的落点监听。菜单、模态、非对话页一律收起。 */
  const listenFrom = useListenFromParagraph({
    containerRef: conversationRef,
    mountRef: stageRef,
    kind: 'moyu',
    liveActive: listen.showing && listen.busy,
    suppressed:
      activeTab !== 'chat' ||
      menu !== null ||
      uiRef.current.ctxOpen ||
      uiRef.current.quickOpen ||
      sceneState.surface !== null ||
      sceneState.askShelf ||
      permissionConfirm !== null,
    resetKey: `${bookKey}:${currentChapter}`,
  })
  const onListenFromProp = props.onListenFrom
  const startMoyuListenFrom = useCallback(
    (chapterIndex: number, paragraphIndex: number): void => {
      onListenFromProp(chapterIndex, paragraphIndex, moyuDraftAudioOverrides(listenDraft))
    },
    [onListenFromProp, listenDraft],
  )

  return {
    listenFrom,
    startMoyuListenFrom,
    setFoldedTurns,
    setExpandedThinking,
    setOpenResults,
    setExpandedGroups,
    bookKey,
    currentChapter,
    toc,
    currentContent,
    currentLoadError,
    revealed,
    conversationRef,
    activeTab,
    probePositionRef,
    setReadingPos,
    setChapterTail,
    currentProjection,
    streaming,
    listen,
    setListenDraft,
    menu,
    wasListenPanelOpenRef,
    listenPanelOpen,
    listenSettingsBtnRef,
    lastMoyuListenRef,
    followRef,
    listenFollowOwns,
    pendingScrollTurnRef,
    session,
    uiRef,
    completeReveal,
    takeOverFollow,
    setActiveTab,
    narrowStage,
    setDockOpen,
    t,
    onClose,
    prefs,
    setShowToBottom,
    turns,
    dockOpen,
    activeDockTab,
    treeRef,
    stripTabsRef,
    setStripScrollSides,
    resumeFollow,
    previewTabs,
    onTtsError,
    setToast,
    hostPort,
    workspace,
    draftSnapshot,
    draft,
    presetChoice,
    setMenu,
    hasComposerOverlayRef,
    dismissComposerOverlaysRef,
    title,
    inputRef,
    launchCatalog,
    permissionChoice,
    modelChoice,
    setPermissionChoice,
    setPermissionAck,
    setPermissionConfirm,
    launchingRef,
    setPresetChoice,
    setModelChoice,
    setLaunching,
    totalChars,
    readingPos,
    chapterTail,
    turnProjections,
    tts,
    listenFace,
    listenDraft,
    onListen,
    setListenPanelOpen,
    listenSources,
    filter,
    hideVisited,
    searchScope,
    chapterFilter,
    chapterListRef,
    setChapterFilter,
    chaptersOpen,
    setChaptersOpen,
    openPreviewTab,
    setCtxMenu,
    focusDockTabOrTree,
    activePreview,
    importNotesCount,
    setActiveDockTab,
    state,
    dockRef,
    dockFullscreen,
    dockBounds,
    dockWidth,
    dockDragRef,
    dragDockWidthRef,
    setDragDockWidth,
    commitDockWidth,
    setDockFullscreen,
    openEditorsOpen,
    setOpenEditorsOpen,
    closePreviewTab,
    setFilter,
    setHideVisited,
    searchOpen,
    setSearchOpen,
    searchSettingsOpen,
    setSearchSettingsOpen,
    setQuickOpen,
    addTabBtnRef,
    filesMoreBtnRef,
    searchSettingsBtnRef,
    stripScrollSides,
    stageWidth,
    overlay,
    clockRef,
    elapsed,
    onNavigate,
    onOpenExport,
    overlays,
    revealMemory,
    scene,
    permissionAck,
    permissionConfirm,
  }
}
