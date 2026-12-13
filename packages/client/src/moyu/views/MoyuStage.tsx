import type { ReactNode, RefObject } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { useCopy } from '../../copy/index.js'
import { isPinnedToTail } from '../stream.js'

import { EMPTY_PROJECTION, useMoyuTurnProjections } from './moyu-stage-projection.js'
import { usePreviewTabs } from './moyu-preview-tabs.js'
import { useChapterIndex } from './moyu-chapter-index.js'
import { useMoyuStageLayout } from './moyu-stage-layout.js'

import { useMoyuLaunch } from './use-moyu-launch.js'
import { useMoyuDraftBinding } from './use-moyu-draft-binding.js'
import { useMoyuNotice } from './use-moyu-notice.js'
import { useMoyuEsc } from './use-moyu-esc.js'
import { useMoyuListenReadout } from './use-moyu-listen-readout.js'
import { useMoyuScroll } from './use-moyu-scroll.js'
import { useMoyuMenus } from './use-moyu-menus.js'
import { useMoyuStreaming } from './use-moyu-streaming.js'
import { useMoyuSubmit } from './use-moyu-submit.js'
import { useMoyuDockMetrics } from './use-moyu-dock-metrics.js'
import { useMoyuReadingSample } from './use-moyu-reading-sample.js'
import { useMoyuChapterNav } from './use-moyu-chapter-nav.js'
import { useQuickEntries } from './moyu-quick-entries.js'
import { useMoyuVisited } from './use-moyu-visited.js'
import { useMoyuComposerActions } from './use-moyu-composer-actions.js'
import {
  previewNodeOf,
  previewTabNameOf as previewTabNameOfOf,
  previewTabPathOf as previewTabPathOfOf,
  tabIconOf as tabIconOfOf,
} from './moyu-preview-view.js'
import { MoyuFilesTree } from './MoyuFilesTree.js'
import { MoyuStageShell } from './MoyuStageShell.js'
import type { MoyuDockProps } from './MoyuDock.js'
import { MoyuClock } from '../clock.js'

import type { ReadingPosition } from '../../reader/reading-probe.js'
import { MOYU_COMPOSER_MAX_HEIGHT, isNarrowMoyuStageOf, narrowBasisWidthOf } from '../geometry.js'
import { loadMoyuLaunchCatalog } from '../choices.js'
import type { MoyuLaunchCatalog, MoyuPermissionOption } from '../choices.js'
import { moyuHostStore, moyuWorkspaceStore, refreshMoyuHostPort, refreshMoyuWorkspaces } from '../host.js'

import { moyuDraftStore } from '../draft.js'

import { moyuRevealMemoryOf } from '../reveal.js'

import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession } from '../../reader/reader-session.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import { setPref, useStore } from '../../app/store.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'

import type { MoyuListenDraft } from './MoyuListenMenu.js'

import {
  pauseListening,
  playFromReadingPosition,
  refreshListenPlan,
  setListenRate,
  setListenTimer,
  skipChapter,
  skipParagraph,
  stopListening,
  ttsPlayer,
} from '../../tts/player.js'
import type { ListenStartOptions } from '../../tts/player.js'
import { listenFaceOf } from '../../tts/listen-readout.js'
import { useTimerReadout } from '../../tts/use-timer-readout.js'

import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'

import { panelShelf } from '../../shelf/panel-shelf.js'
import { classifyFollow } from '../../tts/follow-controller.js'
import { useTtsSources } from '../../tts/use-tts-sources.js'

import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import type { PreviewTab } from './types.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect } from '../stage-chrome.js'
import type { MoyuLayerSource } from '../stage-chrome.js'

export { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect }
export type { MoyuEscAction, MoyuEscState, MoyuLayerSource, MoyuStageRect } from '../stage-chrome.js'
export { MoyuOverlayLayer } from './moyu-parts.js'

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

export function MoyuStage(props: MoyuStageProps): ReactNode {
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
  /** 正文只留当前章（`ADR-0113`）：不累积历史轮次——从第 6 章跳去第 5 章时，旧模型会把两轮串成
   *  「先 6 后 5」的一问一答，与阅读页的心智相反。章还没内容、也没有错误时不入流（避免空轮）。 */
  const turns = useMemo<number[]>(
    () => (toc === null || (currentContent === null && currentLoadError === null) ? [] : [currentChapter]),
    [toc, currentChapter, currentContent, currentLoadError],
  )
  /** 输入法组合期间退回「textarea 自己画字」：镜面层拿不到组合串的下划线，透明字会让拼音看不见。 */
  const [composing, setComposing] = useState(false)
  /** 快速打开面板的实测盒（只在打开时于 layout effect 里量；揭示 tick 不强制布局）。 */
  const [openEditorsOpen, setOpenEditorsOpen] = useState(true)
  /** 文档预览 tab（D1+D2）：README、章节文件与布景文件各开一枚；'files' 是「文件」tab 本体。 */
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchSettingsOpen, setSearchSettingsOpen] = useState(false)
  const [searchScope, setSearchScope] = useState<'name' | 'nameBody'>('name')
  const [hideVisited, setHideVisited] = useState(false)
  const [filter, setFilter] = useState('')
  const [dockOpen, setDockOpen] = useState(() => defaultDockOpen ?? false)
  const [dockFullscreen, setDockFullscreen] = useState(false)
  /** 拖拽中的预览宽（拖拽期只改它，落盘发生在 pointerup / 键盘提交）。 */
  const [chaptersOpen, setChaptersOpen] = useState(true)
  const [activeTab, setActiveTab] = useState<'chat' | 'trajectory'>('chat')
  const [trajQuery, setTrajQuery] = useState('')
  const [trajSelected, setTrajSelected] = useState<string | null>(null)
  const [listenPanelOpen, setListenPanelOpen] = useState(false)
  /** 听书弹层内的视图：控制卡 / 设置 / 演员表——同一张卡切换，ADR-0037 至多一角。 */
  const [listenSettingsView, setListenSettingsView] = useState<'settings' | 'cast'>('settings')
  const [listenDraft, setListenDraft] = useState<MoyuListenDraft>({})
  const [showToBottom, setShowToBottom] = useState(false)
  const [foldedTurns, setFoldedTurns] = useState<Set<number>>(() => new Set())
  const [expandedThinking, setExpandedThinking] = useState<Set<number>>(() => new Set())
  const [openResults, setOpenResults] = useState<Set<number>>(() => new Set())
  /** 已收口轮的过程组默认折叠（宿主标准视图口径）；仅流式轮与手动展开的轮打开。 */
  const [expandedGroups, setExpandedGroups] = useState<Set<number>>(() => new Set())
  const draftSnapshot = useStore(moyuDraftStore)
  const draft = draftSnapshot.draft
  const [launching, setLaunching] = useState(false)
  const { notices, setNotices, toast, setToast } = useMoyuNotice()
  const stageRef = useRef<HTMLDivElement | null>(null)
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const dockRef = useRef<HTMLElement | null>(null)
  const { menu, setMenu, ctxMenu, setCtxMenu, quickOpen, setQuickOpen, closeQuickOpen, focusDockTabOrTree } =
    useMoyuMenus({ dockRef, treeRef, dockOpen })
  const {
    previewTabs,
    activeDockTab,
    setActiveDockTab,
    openPreviewTab,
    closePreviewTab,
    closeOtherPreviewTabs,
    activePreview,
  } = usePreviewTabs({ setDockOpen, setQuickOpen })
  const {
    stageRect,
    stageWidth,
    setStageNode,
    quickBox,
    savedDockWidth,
    setDragDockWidth,
    dragDockWidthRef,
    dockDragRef,
    dockWidth,
    dockBounds,
    commitDockWidth,
  } = useMoyuStageLayout({ stageRef, dockRef, quickOpen })
  const addTabBtnRef = useRef<HTMLButtonElement | null>(null)
  const filesMoreBtnRef = useRef<HTMLButtonElement | null>(null)
  const stripTabsRef = useRef<HTMLDivElement | null>(null)
  const [stripScrollSides, setStripScrollSides] = useState<string>('')
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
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
  /** 状态坞的阅读位置采样：滚动时按 rAF 合并，只在不同段时落 state——每帧 setState 会拖慢整棵舞台。 */
  const [readingPos, setReadingPos] = useState<ReadingPosition | null>(null)
  const [chapterTail, setChapterTail] = useState<{ chapter: number; tail: boolean }>({ chapter: -1, tail: false })
  const [chapterFilter, setChapterFilter] = useState('')
  const workspaceBtnRef = useRef<HTMLButtonElement | null>(null)
  const presetBtnRef = useRef<HTMLButtonElement | null>(null)
  const permissionBtnRef = useRef<HTMLButtonElement | null>(null)
  const launchingRef = useRef(false)
  /** 假时钟（③a）：屏幕上的时刻全从这里出，不读系统真钟——理由见 `clock.ts`。 */
  const clockRef = useRef(new MoyuClock())
  /** 揭示台账（`ADR-0113`）：按书 × 章记「揭示过没有、上次多少秒」，活在组件之外，
   *  这样 Alt+M 进出或回看已读章都不会把整章重流一遍。 */
  const revealMemory = useMemo(() => moyuRevealMemoryOf(bookKey), [bookKey])
  const { revealed, streaming, elapsed, completeReveal } = useMoyuStreaming({
    currentChapter,
    totalChars,
    revealMemory,
    prefs,
  })
  /** 揭示记账的护栏：只对「本次流起点就是当前章」的揭示记账。切章那一次渲染里 `revealed`
   *  还是上一章的值，不认这个 ref 就会把新章记成「已揭示」（`ADR-0113`）。 */
  /** 坞宽拖拽现场（D9）：起手点 + 起手宽 + 最新预览宽（松手落盘用）。 */
  const pendingScrollTurnRef = useRef<number | null>(null)
  /** 窄口镜像：让位状态归 `follow-controller`，effect 里读这里的最新值——不让位变化本身触发
   *  跟随 effect 重跑（resume 那一下若重跑，会先按旧播放章跳一次）。 */
  const followRef = useRef(follow)
  followRef.current = follow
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
  const listenTimer = useTimerReadout(tts, t)
  const listenSources = useTtsSources(listenPanelOpen, apiGet, (message: string) => onTtsError(new Error(message)))
  // 弹层收起即回设置主视图：下一次点开不该还停在上一本书的演员表。
  useEffect(() => {
    if (!listenPanelOpen) setListenSettingsView('settings')
  }, [listenPanelOpen])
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

  const resetForBook = useCallback(() => {
    setFoldedTurns(new Set())
    setExpandedThinking(new Set())
    setOpenResults(new Set())
    setExpandedGroups(new Set())
  }, [])
  const visited = useMoyuVisited({
    bookKey,
    currentChapter,
    toc,
    currentContent,
    currentLoadError,
    resetForBook,
  })
  const hasRevealedContent = revealed > 0
  const { sampleReadingPosition } = useMoyuReadingSample({
    conversationRef,
    currentChapter,
    activeTab,
    probePositionRef,
    setReadingPos,
    setChapterTail,
    bookKey,
    currentContent,
    paragraphCount: currentProjection.paragraphCount,
    hasRevealedContent,
    streaming,
  })

  useEffect(() => {
    if (listen.showing) setListenDraft({})
  }, [listen.showing])

  useIsomorphicLayoutEffect(() => {
    if (menu !== 'listen') {
      wasListenPanelOpenRef.current = false
      return
    }
    if (wasListenPanelOpenRef.current && !listenPanelOpen) {
      wasListenPanelOpenRef.current = false
      listenSettingsBtnRef.current?.focus()
      return
    }
    wasListenPanelOpenRef.current = listenPanelOpen
  }, [menu, listenPanelOpen])

  useEffect(() => {
    if (!listen.showing) {
      lastMoyuListenRef.current = null
      followRef.current.resume()
      return
    }
    const next = { chapterIndex: listen.chapterIndex, paragraphIndex: listen.paragraphIndex }
    const prev = lastMoyuListenRef.current
    lastMoyuListenRef.current = next
    if (prev === null) {
      // 新会话首拍：跟随回到默认开（与滚动 / 翻页的 onSessionChange 同口径）。
      followRef.current.resume()
    } else {
      const advance = classifyFollow(
        { index: prev.chapterIndex, paragraphIndex: prev.paragraphIndex },
        { index: next.chapterIndex, paragraphIndex: next.paragraphIndex },
      )
      // 显式 seek / 跳段 / 跳章是「重新接上」：清掉让位；自然推进不清。
      if (advance === 'explicit') followRef.current.resume()
    }
    if (followRef.current.yielded) return
    if (listen.chapterIndex !== currentChapter) {
      pendingScrollTurnRef.current = listen.chapterIndex
      session.requestJump(listen.chapterIndex)
    }
  }, [listen.showing, listen.chapterIndex, listen.paragraphIndex, currentChapter, session])

  /** Space 补完（保留、不上屏）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== ' ' || !uiRef.current.streaming) return
      const target = event.target
      const tag = target instanceof HTMLElement ? target.tagName : ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return
      event.preventDefault()
      event.stopPropagation()
      completeReveal()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [completeReveal])

  const jump = useCallback(
    (index: number, allowCurrent = false, userIntent = true): boolean => {
      if (toc === null || index < 0 || index >= toc.length || (!allowCurrent && index === currentChapter)) return false
      // 用户主动跳章 = reader took over：后续播放推进不再把视口拉回正在念的章，直到「定位」或重新起播。
      if (userIntent) takeOverFollow()
      pendingScrollTurnRef.current = index
      session.requestJump(index)
      setActiveTab('chat')
      return true
    },
    [toc, currentChapter, session, takeOverFollow],
  )

  /** 键盘左右方向键翻章（非输入控件 / 非分隔条 / 无菜单 / 无阅读浮层时才响应）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const ui = uiRef.current
      if (activeTab !== 'chat' || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
      const target = event.target
      if (target instanceof HTMLElement) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return
        if (target.isContentEditable || target.closest('[role="separator"]') !== null) return
      }
      event.preventDefault()
      jump(currentChapter + (event.key === 'ArrowRight' ? 1 : -1))
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [activeTab, currentChapter, jump])

  /** 文件树行的主语是**目录项**：点章节文件＝跳到那一章（同样的 `jump` 通路：过在载闸 → 落进度 →
   *  对话流滚到该轮）。窄屏文件坞是覆盖抽屉，跳完收起它才看得见正文；宽屏保持展开（`ADR-0110`）。
   *  只读的「查看文件」通道留在 `+` 添加菜单与对话流读取行的 fileLink。 */
  const jumpFromTree = useCallback(
    (index: number): void => {
      if (!jump(index)) return
      if (narrowStage) setDockOpen(false)
    },
    [jump, narrowStage],
  )

  const previewTabNameOf = (tab: PreviewTab): string => previewTabNameOfOf(tab, toc)
  const previewTabPathOf = (tab: PreviewTab): string => previewTabPathOfOf(tab, toc)
  const tabIconOf = (tab: PreviewTab, base: string): ReactNode => tabIconOfOf(tab, base, t)
  /** 预览内的「在阅读器打开」＝D12 拍板的 open-in-app 映射：在正常阅读视图打开该章（离开摸鱼台）。 */
  const openInReader = useCallback(
    (index: number): void => {
      if (jump(index, true)) onClose()
    },
    [jump, onClose],
  )

  /**
   * 跟读尾端：用户没往回滚时，正文新增（流式揭示 / 新轮次 / 镜像轮）自动贴底；往回滚即让位，
   * 滚回底部或按「回到底部」重新接上。初值跟揭示偏好走——流式从章首起跟读（新行总在底部），
   * 即时直出落在章首让人从头上读。跳章的落位见下面 `pendingScrollTurnRef` 那一段。
   */
  const followTailRef = useRef(prefs.moyuReveal === 'stream')

  useEffect(() => {
    const target = pendingScrollTurnRef.current
    if (target === null) return
    const frame = window.requestAnimationFrame(() => {
      const container = conversationRef.current
      const node = container?.querySelector<HTMLElement>(`[data-turn-index="${target}"]`) ?? null
      if (container !== null && node !== null) {
        if (uiRef.current.streaming) {
          // 流式揭示：这一轮从空开始长，贴底即从章首起跟读（新行出现在底部，不用手拉）
          followTailRef.current = true
          container.scrollTop = container.scrollHeight
        } else {
          // 即时直出：落在这一轮的开头读起，跟读关闭（离尾就浮出「回到底部」）
          followTailRef.current = false
          const top = node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
          container.scrollTop = top
        }
        setShowToBottom(!isPinnedToTail(container))
        sampleReadingPosition()
      }
      pendingScrollTurnRef.current = null
    })
    return () => window.cancelAnimationFrame(frame)
  }, [turns, currentChapter, activeTab, sampleReadingPosition])

  /** 正文增长：跟读中贴底；让位后只维护「回到底部」的浮出条件。 */
  useEffect(() => {
    const node = conversationRef.current
    if (node === null) return
    if (followTailRef.current) {
      node.scrollTop = node.scrollHeight
      setShowToBottom(false)
      return
    }
    setShowToBottom(!isPinnedToTail(node))
  }, [revealed, turns, currentChapter, activeTab])

  /** 切章时树自动滚到当前行。 */
  useEffect(() => {
    if (!dockOpen || activeDockTab !== 'files') return
    const frame = window.requestAnimationFrame(() => {
      const tree = treeRef.current
      const row = tree?.querySelector<HTMLElement>(`[data-chapter-file="${currentChapter}"]`)
      if (tree !== null && row !== null && row !== undefined) {
        const top = row.getBoundingClientRect().top - tree.getBoundingClientRect().top + tree.scrollTop
        tree.scrollTop = Math.max(0, top - tree.clientHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [currentChapter, dockOpen, activeDockTab])

  const { onConversationScroll, scrollToBottom, locateLiveParagraph, updateStripScroll } = useMoyuScroll({
    conversationRef,
    followTailRef,
    stripTabsRef,
    pendingScrollTurnRef,
    setShowToBottom,
    setStripScrollSides,
    sampleReadingPosition,
    resumeFollow,
    listen,
    currentChapter,
    jump,
  })

  useEffect(() => {
    if (!dockOpen) return
    updateStripScroll()
  }, [dockOpen, previewTabs.length, updateStripScroll])

  /** 听书错误既上报又落 Toast（Toast 形态挂真实产者）：文案与其余三个听书面同源（`ttsErrorMessage`
   *  是错误码 → 人话的唯一翻译口，裸码不上屏），`onTtsError` 仍交原始 cause。 */
  const reportTtsError = (cause: unknown): void => {
    onTtsError(cause)
    setToast(ttsErrorMessage(t, cause))
  }

  /** 租约必需面（工作区 / 会话 / 草稿 / 打开面）与工作区枚举面都在场时才可建立会话草稿。
   *  门与释放触发共用 `moyuLeaseFacesReady`：少判一面，重绑就会把刚留下的恢复现场覆盖成新会话。 */
  const {
    entryReady,
    boundWorkspace,
    composerReady,
    hasDraftContent,
    draftLocked,
    uploadsPending,
    draftActx,
    commandController,
    popupController,
    popupNav,
    selectWorkspace,
  } = useMoyuDraftBinding({ hostPort, workspace, draftSnapshot, draft, presetChoice, t, setMenu, setToast })

  const { copyPath, addDraftFiles, insertCurrentChapterRef } = useMoyuComposerActions({
    t,
    title,
    setToast,
    toc,
    currentChapter,
    draft,
    commandController,
    setMenu,
    inputRef,
  })

  const {
    presetRow,
    permissionRow,
    modelRow,
    modelGroups,
    effectiveEffort,
    effortChoices,
    effortLabel,
    launchChoicesOf,
    pickPermission,
  } = useMoyuLaunch({
    t,
    launchCatalog,
    presetChoice,
    permissionChoice,
    modelChoice,
    draftSnapshot,
    setMenu,
    setPermissionChoice,
    setPermissionAck,
    setPermissionConfirm,
  })

  const { submitComposer } = useMoyuSubmit({
    hostPort,
    composerReady,
    launchingRef,
    hasDraftContent,
    boundWorkspace,
    launchChoicesOf,
    setMenu,
    setToast,
    setPresetChoice,
    setPermissionChoice,
    setModelChoice,
    setLaunching,
    t,
  })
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
    t,
    revealed,
    totalChars,
    toc,
    currentChapter,
    currentContent,
    currentProjection,
    readingPos,
    chapterTail,
    streaming,
    turnProjections,
  })

  const shelfBooks = useStore(panelShelf).books
  const savedListen = useMemo(
    () => shelfBooks?.find((entry) => entry.bookKey === bookKey)?.listen ?? null,
    [shelfBooks, bookKey],
  )
  /* 待机初值与起播解析链同源：起播时按「显式给定 > 服务端 listen 存档 > 全局缺省」取值，
     所以这里只摆全局缺省 + 本书存档，不拿播放层上一场的现场充数——上一场可能是另一本书，
     屏上写着它 1.5x、点起播却按全局缺省出声。存档由 `player.ts` 的 `saveListen` 回写面板投影。 */
  const {
    displayedRate,
    displayedTimerChoice,
    listenTimerChipValue,
    displayedEngineId,
    matchedSource,
    displayedEngineLabel,
    moyuCastActiveFragment,
    moyuCastCapsule,
    idleSettingsBinding,
    startMoyuListen,
    idleStartMode,
    draftTimerChoice,
    idleStartPosLabel,
    listenRate,
    listenLiveSegments,
    tailListenLabel,
    listenHalted,
    listenAria,
    listenChapterLabel,
    draftRate,
  } = useMoyuListenReadout({
    t,
    listen,
    tts,
    listenFace,
    toc,
    currentChapter,
    listenDraft,
    setListenDraft,
    savedListen,
    listenTimer,
    onListen,
    setListenPanelOpen,
    listenSources,
  })

  const { chapterFiles, chapterOptions, filteredChapters, filteredRootRows } = useChapterIndex({
    toc,
    t,
    currentChapter,
    visited,
    filter,
    hideVisited,
    searchScope,
    turnProjections,
    chapterFilter,
  })

  const { chapterActiveSafe, moveChapterActive, setChapterActive } = useMoyuChapterNav({
    chapterOptions,
    currentChapter,
    menu,
    chapterListRef,
  })

  useEffect(() => {
    setChapterFilter('')
    setChapterActive(0)
    setListenDraft({})
    setListenPanelOpen(false)
  }, [bookKey, setChapterActive])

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
    toc,
    openPreviewTab,
    focusDockTabOrTree,
  })

  const matchCount = filteredChapters.length + filteredRootRows.length

  /** 当前预览 tab 的面板：README / 章节 / 布景文件各走一份内容来源。 */
  const activePreviewNode: ReactNode = useMemo(
    () =>
      previewNodeOf({
        activePreview,
        activeDockTab,
        t,
        title,
        toc,
        importNotesCount,
        setActiveDockTab,
        turnProjections,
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
    t,
    title,
    dockRef,
    dockFullscreen,
    dockBounds,
    dockWidth,
    dockDragRef,
    dragDockWidthRef,
    setDragDockWidth,
    commitDockWidth,
    setDockFullscreen,
    setDockOpen,
    activeDockTab,
    setActiveDockTab,
    previewTabs,
    activePreviewNode,
    openEditorsOpen,
    setOpenEditorsOpen,
    closePreviewTab,
    previewTabNameOf,
    previewTabPathOf,
    tabIconOf,
    chaptersOpen,
    setChaptersOpen,
    filter,
    setFilter,
    hideVisited,
    setHideVisited,
    searchOpen,
    setSearchOpen,
    searchSettingsOpen,
    setSearchSettingsOpen,
    setQuickOpen,
    menu,
    setMenu,
    setCtxMenu,
    addTabBtnRef,
    filesMoreBtnRef,
    searchSettingsBtnRef,
    matchCount,
    narrowStage,
    filesTreeNode,
    stripTabsRef,
    stripScrollSides,
    updateStripScroll,
    stageWidth,
  }

  return (
    <MoyuStageShell
      activeTab={activeTab}
      addDraftFiles={addDraftFiles}
      addTabBtnRef={addTabBtnRef}
      averageChapterChars={averageChapterChars}
      bookChars={bookChars}
      bookKey={bookKey}
      bookProgress={bookProgress}
      bookProgressAria={bookProgressAria}
      bookProgressDetail={bookProgressDetail}
      bookProgressLabel={bookProgressLabel}
      boundWorkspace={boundWorkspace}
      chapterActiveSafe={chapterActiveSafe}
      chapterBtnRef={chapterBtnRef}
      chapterChars={chapterChars}
      chapterDetailBtnRef={chapterDetailBtnRef}
      chapterFilter={chapterFilter}
      chapterFraction={chapterFraction}
      chapterListRef={chapterListRef}
      chapterMinutes={chapterMinutes}
      chapterOptions={chapterOptions}
      chapterProgressAria={chapterProgressAria}
      chapterProgressLabel={chapterProgressLabel}
      chaptersOpen={chaptersOpen}
      clockRef={clockRef}
      closeOtherPreviewTabs={closeOtherPreviewTabs}
      closePreviewTab={closePreviewTab}
      closeQuickOpen={closeQuickOpen}
      commandBtnRef={commandBtnRef}
      commandController={commandController}
      composerReady={composerReady}
      composing={composing}
      conversationRef={conversationRef}
      copyPath={copyPath}
      ctxMenu={ctxMenu}
      currentChapter={currentChapter}
      currentContent={currentContent}
      currentLoadError={currentLoadError}
      currentProjection={currentProjection}
      displayedEngineId={displayedEngineId}
      displayedEngineLabel={displayedEngineLabel}
      displayedRate={displayedRate}
      displayedTimerChoice={displayedTimerChoice}
      dockFullscreen={dockFullscreen}
      dockOpen={dockOpen}
      dockProps={dockProps}
      dockWidth={dockWidth}
      draft={draft}
      draftActx={draftActx}
      draftLocked={draftLocked}
      draftRate={draftRate}
      draftSnapshot={draftSnapshot}
      draftTimerChoice={draftTimerChoice}
      effectiveEffort={effectiveEffort}
      effortChoices={effortChoices}
      effortLabel={effortLabel}
      elapsed={elapsed}
      entryReady={entryReady}
      expandedGroups={expandedGroups}
      expandedThinking={expandedThinking}
      fileInputRef={fileInputRef}
      filesMoreBtnRef={filesMoreBtnRef}
      foldedTurns={foldedTurns}
      hasChapterText={hasChapterText}
      hasDraftContent={hasDraftContent}
      hostPort={hostPort}
      idleSettingsBinding={idleSettingsBinding}
      idleStartMode={idleStartMode}
      idleStartPosLabel={idleStartPosLabel}
      importNotesCount={importNotesCount}
      inputRef={inputRef}
      insertCurrentChapterRef={insertCurrentChapterRef}
      jump={jump}
      launchCatalog={launchCatalog}
      launching={launching}
      leftChars={leftChars}
      listen={listen}
      listenAria={listenAria}
      listenBtnRef={listenBtnRef}
      listenChapterLabel={listenChapterLabel}
      listenFace={listenFace}
      listenHalted={listenHalted}
      listenLiveSegments={listenLiveSegments}
      listenPanelOpen={listenPanelOpen}
      listenRate={listenRate}
      listenSettingsBtnRef={listenSettingsBtnRef}
      listenSettingsView={listenSettingsView}
      listenSources={listenSources}
      listenTimerChipValue={listenTimerChipValue}
      locateLiveParagraph={locateLiveParagraph}
      matchedSource={matchedSource}
      menu={menu}
      modelGroups={modelGroups}
      modelRow={modelRow}
      moreBtnRef={moreBtnRef}
      moveChapterActive={moveChapterActive}
      moyuCastActiveFragment={moyuCastActiveFragment}
      moyuCastCapsule={moyuCastCapsule}
      notices={notices}
      onClose={onClose}
      onConversationScroll={onConversationScroll}
      onListen={onListen}
      onNavigate={onNavigate}
      onOpenExport={onOpenExport}
      openInReader={openInReader}
      openPreviewTab={openPreviewTab}
      openQuickEntry={openQuickEntry}
      openResults={openResults}
      overlays={overlays}
      pauseListening={pauseListening}
      permissionAck={permissionAck}
      permissionBtnRef={permissionBtnRef}
      permissionConfirm={permissionConfirm}
      permissionRow={permissionRow}
      phase={phase}
      pickPermission={pickPermission}
      playFromReadingPosition={playFromReadingPosition}
      popupController={popupController}
      popupNav={popupNav}
      prefs={prefs}
      presetBtnRef={presetBtnRef}
      presetRow={presetRow}
      previewTabPathOf={previewTabPathOf}
      previewTabs={previewTabs}
      quickBox={quickBox}
      quickEntries={quickEntries}
      quickOpen={quickOpen}
      readingSlot={readingSlot}
      readingStatsBtnRef={readingStatsBtnRef}
      refreshListenPlan={refreshListenPlan}
      remainingAria={remainingAria}
      remainingMinutes={remainingMinutes}
      reportTtsError={reportTtsError}
      resumeFollow={resumeFollow}
      revealed={revealed}
      revealMemory={revealMemory}
      savedDockWidth={savedDockWidth}
      scene={scene}
      scrollToBottom={scrollToBottom}
      searchScope={searchScope}
      searchSettingsBtnRef={searchSettingsBtnRef}
      searchSettingsOpen={searchSettingsOpen}
      selectWorkspace={selectWorkspace}
      setActiveDockTab={setActiveDockTab}
      setActiveTab={setActiveTab}
      setChapterActive={setChapterActive}
      setChapterFilter={setChapterFilter}
      setChaptersOpen={setChaptersOpen}
      setComposing={setComposing}
      setCtxMenu={setCtxMenu}
      setDockOpen={setDockOpen}
      setExpandedGroups={setExpandedGroups}
      setExpandedThinking={setExpandedThinking}
      setFoldedTurns={setFoldedTurns}
      setListenDraft={setListenDraft}
      setListenPanelOpen={setListenPanelOpen}
      setListenRate={setListenRate}
      setListenSettingsView={setListenSettingsView}
      setListenTimer={setListenTimer}
      setMenu={setMenu}
      setModelChoice={setModelChoice}
      setNotices={setNotices}
      setOpenResults={setOpenResults}
      setPermissionAck={setPermissionAck}
      setPermissionChoice={setPermissionChoice}
      setPermissionConfirm={setPermissionConfirm}
      setPref={setPref}
      setPresetChoice={setPresetChoice}
      setQuickOpen={setQuickOpen}
      setSearchScope={setSearchScope}
      setSearchSettingsOpen={setSearchSettingsOpen}
      setStageNode={setStageNode}
      setToast={setToast}
      setTrajQuery={setTrajQuery}
      setTrajSelected={setTrajSelected}
      showToBottom={showToBottom}
      skipChapter={skipChapter}
      skipParagraph={skipParagraph}
      stageRect={stageRect}
      startMoyuListen={startMoyuListen}
      state={state}
      stopListening={stopListening}
      streaming={streaming}
      submitComposer={submitComposer}
      t={t}
      tailListenLabel={tailListenLabel}
      title={title}
      toast={toast}
      toc={toc}
      toggleListenPlayback={toggleListenPlayback}
      totalChapters={totalChapters}
      totalChars={totalChars}
      trajQuery={trajQuery}
      trajSelected={trajSelected}
      tts={tts}
      turnProjections={turnProjections}
      turns={turns}
      uploadsPending={uploadsPending}
      viewsBtnRef={viewsBtnRef}
      workspace={workspace}
      workspaceBtnRef={workspaceBtnRef}
    />
  )
}
