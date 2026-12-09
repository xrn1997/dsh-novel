import type { CSSProperties, ReactNode, RefObject } from 'react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useCopy } from '../../copy/index.js'
import { chapterBodyProjection, copyText, ls } from '../../app/util.js'
import { firstLineOf } from '../../../shared/message.js'
import {
  MOYU_README_NAME,
  MOYU_TICK_CHARS,
  MOYU_TICK_MS,
  chapterFileName,
  extractMoyuTurnBlocks,
  isPinnedToTail,
  moyuChapterPath,
  nextPhase,
} from '../stream.js'
import { MoyuBody } from './MoyuBody.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { MoyuDock } from './MoyuDock.js'
import type { MoyuDockProps } from './MoyuDock.js'
import { MoyuClock } from '../clock.js'
import { popupNavOf } from '../popup-nav.js'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import {
  averageChapterCharsOf, bookCharsOf, bookProgressOf, chapterFractionForView, errorCodeOf, estimateRevealSecondsOf,
  remainingCharsOf, remainingMinutesOf, tokOf,
} from '../metrics.js'
import {
  MOYU_COMPOSER_MAX_HEIGHT,
  MOYU_DOCK_DEFAULT_RATIO,
  MOYU_DOCK_WIDTH_MIN,
  MOYU_QUICK_DOCK_INSET,
  MOYU_QUICK_MAX_WIDTH,
  MOYU_QUICK_MIN_WIDTH,
  MOYU_QUICK_TOP_OFFSET,
  MOYU_STAGE_FALLBACK_WIDTH,
  clampMoyuDockWidth,
  isNarrowMoyuStageOf,
  moyuReadingPositionAt,
  moyuDefaultDockWidthOf,
  moyuDockWidthBoundsOf,
  narrowBasisWidthOf,
} from '../geometry.js'
import {
  MOYU_DANGEROUS_PERMISSIONS,
  defaultModelRoute,
  defaultPresetOf,
  effortChoicesOf,
  effortLabelOf,
  loadMoyuLaunchCatalog,
  modelRouteGroups,
  modelRouteOf,
  permissionByValue,
  permissionText,
  presetById,
  presetText,
} from '../choices.js'
import type {
  MoyuLaunchCatalog,
  MoyuPermissionOption,
} from '../choices.js'
import {
  bindMoyuWorkspace,
  moyuHostStore,
  moyuLeaseFacesReady,
  moyuWorkspaceStore,
  refreshMoyuHostPort,
  refreshMoyuWorkspaces,
} from '../host.js'
import type { MoyuLaunchChoices, MoyuWorkspaceOption } from '../host.js'
import {
  addMoyuDraftFiles,
  bindMoyuDraft,
  exitMoyuPlanMode,
  moyuDraftStore,
  openMoyuDraftSession,
  removeMoyuDraftAttachment,
  retryMoyuDraftAttachment,
  setMoyuDraftText,
  submitMoyuDraft,
} from '../draft.js'
import { clipboardSpanToDetect } from '../input.js'
import { moyuDraftSegments, moyuDraftTokens } from '../tokens.js'
import { moyuReadmeMarkdown } from '../markdown.js'
import { isMoyuRevealed, markMoyuRevealed, moyuRevealMemoryOf, moyuRevealSecondsOf } from '../reveal.js'
import { MOYU_PROJECT_FILES, moyuProjectFileContent, moyuProjectFileOf } from '../project-files.js'
import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession } from '../../reader/reader-session.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import { setPref, useStore } from '../../app/store.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import { MoyuCommandMenu } from './moyu-command-menu.js'
import { MoyuModelSelect } from './moyu-model-select.js'
import { MoyuChromeMenus } from './MoyuChromeMenus.js'
import { MoyuChapterMenus } from './MoyuChapterMenus.js'
import { MoyuListenMenu } from './MoyuListenMenu.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'
import type { MoyuCtxMenu, MoyuCtxTarget } from './ctx-types.js'
import { paragraphSlotOf } from '../../reader/reader-paragraph.js'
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
  awaitDirectVoices,
  getTtsDefaults,
  voiceTableOf,
  TtsPlayerError,
} from '../../tts/player.js'
import type { ListenStartOptions } from '../../tts/player.js'
import {
  castCapsuleOf, listenFaceOf, miniSegmentLabel, rateLabel, segmentLabel, timerChoiceLabel,
} from '../../tts/listen-readout.js'
import { useTimerReadout } from '../../tts/use-timer-readout.js'
import { resolveListenPrefs } from '../../tts/listen-prefs.js'
import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import { activeFragmentOf } from '../../tts/TtsCastCapsule.js'
import { engineLabelOf, sourceLabel } from '../../tts/engine-rows.js'
import { panelShelf } from '../../shelf/panel-shelf.js'
import { classifyFollow } from '../../tts/follow-controller.js'
import { useTtsSources } from '../../tts/use-tts-sources.js'
import { MoyuPreviewPane } from './moyu-preview.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { MoyuQuickOpen } from './MoyuQuickOpen.js'
import type { QuickEntry } from './quick-types.js'
import { useDialogContract } from '../../ui/dialog.js'
import { Dialog } from '../../ui/dialog.js'
import type { ChapterContent, LinkRole, ReadingTarget } from '../../../shared/wire.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { previewTabIdOf } from './preview-types.js'
import type { PreviewTab, PreviewTarget, PreviewTargetProject, PreviewTargetReadme } from './preview-types.js'
import { MoreIcon, CloseIcon, RefreshIcon, PanelIcon, FolderIcon, MdSheetIcon, TsBadgeIcon, ProjectFileIcon, PlusIcon, SendIcon, ChevronDownIcon, ChevronRightIcon, PresetIcon, PermissionModeIcon, PlanOutlineIcon, CloseCircleIcon, BookQuoteIcon, AttachmentFileIcon, WhaleIcon, ForkIcon, GaugeIcon, DatabaseIcon, ThinkIcon, BrowseIcon, AudiobookIcon, AudiobookPlayingIcon } from './moyu-icons.js'
import { BookProgressRing, CopyActionButton, DurationText, ProcessRow, TabLabel, formatTok, highlightName } from './moyu-parts.js'
import {
  EscStopSequence, deriveMoyuEscState, durationParts, escLayerOf, isAtMoyuChapterTail,
  measureMoyuStageRect, processTitleOf,
} from '../stage-chrome.js'
import type { DurationPart, MoyuLayerSource, MoyuMenuKey, MoyuStageRect } from '../stage-chrome.js'

export { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect }
export type { MoyuEscAction, MoyuEscState, MoyuLayerSource, MoyuMenuKey, MoyuStageRect } from '../stage-chrome.js'
export { MoyuOverlayLayer } from './moyu-parts.js'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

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

const EMPTY_PROJECTION: MoyuTurnProjection = {
  blocks: [], lengths: [], paragraphCount: 0, chars: 0, total: 0, paragraphStarts: [], paragraphChars: [],
}

function attachmentExtOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toUpperCase().slice(0, 8)
}

function attachmentSizeOf(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 预览 tab 的形状住 `preview-types.ts`：坞是渲染叶，不反向依赖舞台。 */
export type { PreviewTab, PreviewTarget } from './preview-types.js'

/** 坞宽偏好键：像素读数，上下界与缺省比例归 `geometry.ts`（宿主 AppFrame 口径）。 */
const DOCK_WIDTH_KEY = 'novel.moyu.dockWidth'

function readSavedDockWidth(): number | null {
  const stored = Number(ls.getItem(DOCK_WIDTH_KEY))
  return Number.isFinite(stored) && stored >= MOYU_DOCK_WIDTH_MIN ? stored : null
}

interface MoyuNotice {
  id: string
  text: string
}

export function MoyuStage(props: MoyuStageProps): ReactNode {
  const {
    session, bookKey, title, state, prefs, scene, sceneState, listen,
    importNotesCount, onOpenExport, onListen, onClose, onNavigate, onTtsError, apiGet, overlays, defaultDockOpen,
    probePositionRef, follow,
  } = props
  const t = useCopy()
  const tts = useStore(ttsPlayer)
  const currentChapter = state.currentChapter
  const toc = state.toc
  const currentContent = state.chapters[currentChapter] ?? null
  /** 全局 error 属于上次失败；新章仍在载时不能把它归档或渲染成新章失败。 */
  const currentLoadError = currentContent === null && state.loadingIdx !== currentChapter ? state.error : null
  /** 章轮投影成品（每章只提取一次）：阅读会话的滚动窗口会把视口后方的章裁成 null，
   *  对话流是「读过的轮次」不能因裁章退化——按内容对象缓存，被裁的格留最后一次投影。
   *  换书时两本缓存都清空（不串书）。 */
  const projectionCacheRef = useRef(new Map<number, MoyuTurnProjection>())
  const projectionByContentRef = useRef<WeakMap<ChapterContent, Map<string, MoyuTurnProjection>>>(new WeakMap())
  const projectionBookRef = useRef(bookKey)
  const turnProjections = useMemo<MoyuTurnProjection[]>(() => {
    if (projectionBookRef.current !== bookKey) {
      projectionBookRef.current = bookKey
      projectionCacheRef.current.clear()
      projectionByContentRef.current = new WeakMap()
    }
    return state.chapters.map((content, index) => {
      if (content === null) return projectionCacheRef.current.get(index) ?? EMPTY_PROJECTION
      const chapterName = toc?.[index]?.name ?? ''
      const cached = projectionByContentRef.current.get(content)?.get(chapterName)
      if (cached !== undefined) {
        projectionCacheRef.current.set(index, cached)
        return cached
      }
      const body = chapterBodyProjection(content, chapterName)
      const projected = extractMoyuTurnBlocks(body.content).map((block) => ({ ...block, paragraphIndex: block.paragraphIndex + body.paragraphBase }))
      let total = 0
      let chars = 0
      let paragraphCount = 0
      const paragraphStarts: number[] = []
      const paragraphChars: number[] = []
      const lengths = projected.map((block) => {
        const isParagraph = block.kind === 'paragraph'
        const length = isParagraph ? Array.from(block.text).length : 1
        if (isParagraph) {
          paragraphCount += 1
          chars += length
          paragraphStarts.push(block.paragraphIndex)
          paragraphChars.push(length)
        }
        total += length
        return length
      })
      const projection = { blocks: projected, lengths, paragraphCount, chars, total, paragraphStarts, paragraphChars }
      const byName = projectionByContentRef.current.get(content) ?? new Map<string, MoyuTurnProjection>()
      byName.set(chapterName, projection)
      projectionByContentRef.current.set(content, byName)
      projectionCacheRef.current.set(index, projection)
      return projection
    })
  }, [state.chapters, bookKey, toc])
  const currentProjection = turnProjections[currentChapter] ?? EMPTY_PROJECTION
  const totalChars = currentProjection.total
  /** 正文只留当前章（`ADR-0113`）：不累积历史轮次——从第 6 章跳去第 5 章时，旧模型会把两轮串成
   *  「先 6 后 5」的一问一答，与阅读页的心智相反。章还没内容、也没有错误时不入流（避免空轮）。 */
  const turns = useMemo<number[]>(
    () => toc === null || (currentContent === null && currentLoadError === null) ? [] : [currentChapter],
    [toc, currentChapter, currentContent, currentLoadError],
  )
  const [visited, setVisited] = useState<Set<number>>(() => new Set())
  const [historyBookKey, setHistoryBookKey] = useState<string | null>(null)
  const [revealed, setRevealed] = useState(0)
  const [streaming, setStreaming] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [menu, setMenu] = useState<MoyuMenuKey>(null)
  /** 输入法组合期间退回「textarea 自己画字」：镜面层拿不到组合串的下划线，透明字会让拼音看不见。 */
  const [composing, setComposing] = useState(false)
  const mirrorRef = useRef<HTMLDivElement | null>(null)
  const [ctxMenu, setCtxMenu] = useState<MoyuCtxMenu | null>(null)
  const [quickOpen, setQuickOpen] = useState(false)
  /** 快速打开面板的实测盒（只在打开时于 layout effect 里量；揭示 tick 不强制布局）。 */
  const [quickBox, setQuickBox] = useState<{ left: number; top: number; width: number } | null>(null)
  const [openEditorsOpen, setOpenEditorsOpen] = useState(true)
  /** 文档预览 tab（D1+D2）：README、章节文件与布景文件各开一枚；'files' 是「文件」tab 本体。 */
  const [previewTabs, setPreviewTabs] = useState<PreviewTab[]>([])
  const [activeDockTab, setActiveDockTab] = useState<string>('files')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchSettingsOpen, setSearchSettingsOpen] = useState(false)
  const [searchScope, setSearchScope] = useState<'name' | 'nameBody'>('name')
  const [hideVisited, setHideVisited] = useState(false)
  const [filter, setFilter] = useState('')
  const [dockOpen, setDockOpen] = useState(() => defaultDockOpen ?? false)
  const [dockFullscreen, setDockFullscreen] = useState(false)
  const [savedDockWidth, setSavedDockWidth] = useState<number | null>(readSavedDockWidth)
  /** 拖拽中的预览宽（拖拽期只改它，落盘发生在 pointerup / 键盘提交）。 */
  const [dragDockWidth, setDragDockWidth] = useState<number | null>(null)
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
  const [notices, setNotices] = useState<MoyuNotice[]>([])
  const [toast, setToast] = useState<string | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [stageRect, setStageRect] = useState<MoyuStageRect | null>(null)
  const conversationRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const dockRef = useRef<HTMLElement | null>(null)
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
  const readingSampleRafRef = useRef<number | null>(null)
  const [chapterFilter, setChapterFilter] = useState('')
  const [chapterActive, setChapterActive] = useState(0)
  const workspaceBtnRef = useRef<HTMLButtonElement | null>(null)
  const presetBtnRef = useRef<HTMLButtonElement | null>(null)
  const permissionBtnRef = useRef<HTMLButtonElement | null>(null)
  const launchingRef = useRef(false)
  const streamStartRef = useRef(Date.now())
  /** 假时钟（③a）：屏幕上的时刻全从这里出，不读系统真钟——理由见 `clock.ts`。 */
  const clockRef = useRef(new MoyuClock())
  /** 揭示台账（`ADR-0113`）：按书 × 章记「揭示过没有、上次多少秒」，活在组件之外，
   *  这样 Alt+M 进出或回看已读章都不会把整章重流一遍。 */
  const revealMemory = useMemo(() => moyuRevealMemoryOf(bookKey), [bookKey])
  /** 揭示记账的护栏：只对「本次流起点就是当前章」的揭示记账。切章那一次渲染里 `revealed`
   *  还是上一章的值，不认这个 ref 就会把新章记成「已揭示」（`ADR-0113`）。 */
  const streamingChapterRef = useRef<number | null>(null)
  /** 坞宽拖拽现场（D9）：起手点 + 起手宽 + 最新预览宽（松手落盘用）。 */
  const dockDragRef = useRef<{ x: number; width: number } | null>(null)
  const dragDockWidthRef = useRef<number | null>(null)
  const pendingScrollTurnRef = useRef<number | null>(null)
  /** 窄口镜像：让位状态归 `follow-controller`，effect 里读这里的最新值——不让位变化本身触发
   *  跟随 effect 重跑（resume 那一下若重跑，会先按旧播放章跳一次）。 */
  const followRef = useRef(follow)
  followRef.current = follow
  /** 窄口上的两个动词：身份稳定（阅读器 memo 出来的就是控制器方法），回调用它们而不是 `follow.xxx`。 */
  const { takeOver: takeOverFollow, resume: resumeFollow } = follow
  /** 摸鱼台的听书跟章现场：上一拍位置。 */
  const lastMoyuListenRef = useRef<{ chapterIndex: number; paragraphIndex: number } | null>(null)
  const escStopRef = useRef(new EscStopSequence())
  const hasComposerOverlayRef = useRef<() => boolean>(() => false)
  const dismissComposerOverlaysRef = useRef<() => void>(() => undefined)
  /** 舞台运行现场的唯一写口：Esc 从层源派生，Space / 方向键只读 streaming / sceneState。 */
  const uiRef = useRef<MoyuLayerSource & { streaming: boolean; sceneState: ReaderSceneState }>({
    menu, ctxOpen: ctxMenu !== null, quickOpen, detailSelected: trajSelected, activeTab,
    dockOpen, activeDockTab, searchOpen, filter, streaming, sceneState,
  })
  uiRef.current = {
    menu,
    ctxOpen: ctxMenu !== null,
    quickOpen,
    detailSelected: trajSelected,
    activeTab,
    dockOpen,
    activeDockTab,
    searchOpen, filter, streaming, sceneState,
  }
  /** 实测舞台宽（宿主主内容区）：窄屏判据与坞宽界都读它，不再看视口宽——
   *  宿主侧栏展开时舞台比视口窄，按视口切窄屏会让坞宽与正文最小 400 的账对不上。 */
  const stageWidth = stageRect?.width ?? MOYU_STAGE_FALLBACK_WIDTH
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
  const [launchCatalog, setLaunchCatalog] = useState<MoyuLaunchCatalog>({ presets: null, permissions: null, models: null })
  const [presetChoice, setPresetChoice] = useState<string | null>(null)
  const [permissionChoice, setPermissionChoice] = useState<string | null>(null)
  const [modelChoice, setModelChoice] = useState<{ provider: string; model: string; reasoningEffort?: string } | null>(null)
  const [permissionConfirm, setPermissionConfirm] = useState<MoyuPermissionOption | null>(null)
  const [permissionAck, setPermissionAck] = useState(false)
  useEffect(() => {
    if (hostPort === null) return
    let alive = true
    void loadMoyuLaunchCatalog(hostPort).then((catalog) => {
      if (alive) setLaunchCatalog(catalog)
    })
    return () => { alive = false }
  }, [hostPort])

  const setStageNode = useCallback((node: HTMLDivElement | null): void => {
    stageRef.current = node
    setStageRect(node === null ? null : measureMoyuStageRect(node))
  }, [])

  useEffect(() => {
    const update = (): void => setStageRect(stageRef.current === null ? null : measureMoyuStageRect(stageRef.current))
    const port = stageRef.current?.closest<HTMLElement>('[data-novel-main]') ?? null
    const observer = typeof ResizeObserver === 'undefined' || port === null ? null : new ResizeObserver(update)
    if (port !== null) observer?.observe(port)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [])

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

  /** 快速打开收起 / 选中后的还焦：还给它下面那一层的坞 tab（文件坞收起时退到文件树）——
   *  面板一卸载焦点就落 body，aria-modal 的 Tab 圈从此可以被 Tab 绕过。 */
  const focusDockTabOrTree = useCallback((): void => {
    window.requestAnimationFrame(() => {
      const activeTab = dockRef.current?.querySelector<HTMLElement>('.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-main') ?? null
      if (activeTab !== null) {
        activeTab.focus()
        return
      }
      treeRef.current?.focus()
    })
  }, [])

  /** 快速打开收起：Esc / 打开条目收起时把焦点交还坞 tab（不悬在 body）；
   *  点面板外只收面板，焦点跟点击落点（原实现如此，见 `MoyuQuickOpen` 的 `onClose`）。 */
  const closeQuickOpen = useCallback((cause: 'escape' | 'outside' = 'escape'): void => {
    setQuickOpen(false)
    if (cause !== 'outside') focusDockTabOrTree()
  }, [focusDockTabOrTree])

  const completeReveal = useCallback(() => {
    setRevealed(totalChars)
    setStreaming(false)
    const seconds = Math.max(1, Math.round((Date.now() - streamStartRef.current) / 1000))
    markMoyuRevealed(revealMemory, currentChapter, seconds)
    setElapsed(seconds)
  }, [totalChars, currentChapter, revealMemory])

  /** 一层 Esc 只收一层；流式中底层双击 Esc 补完，单击不直接卸载舞台。 */
  const handleStageEsc = (): void => {
    const ui = uiRef.current
    if (ui.sceneState.surface !== null || ui.sceneState.askShelf) return
    const action = escLayerOf(deriveMoyuEscState(ui, hasComposerOverlayRef.current()))
    if (action === 'menu') {
      dismissComposerOverlaysRef.current()
      setMenu(null)
      setListenPanelOpen(false)
      setChapterFilter('')
      setCtxMenu(null)
      return
    }
    if (action === 'quick-open') {
      closeQuickOpen()
      return
    }
    if (action === 'detail') {
      setTrajSelected(null)
      return
    }
    if (action === 'preview') {
      setActiveDockTab('files')
      return
    }
    if (action === 'search-clear') {
      setFilter('')
      return
    }
    if (action === 'search-close') {
      setSearchOpen(false)
      treeRef.current?.focus()
      return
    }
    if (ui.streaming) {
      if (escStopRef.current.press(performance.now(), true)) completeReveal()
      return
    }
    escStopRef.current.reset()
    onClose()
  }
  useDialogContract({ panelRef: stageRef, onClose: handleStageEsc })

  useEffect(() => {
    if (historyBookKey !== null && historyBookKey !== bookKey) {
      setVisited(new Set())
      setFoldedTurns(new Set())
      setExpandedThinking(new Set())
      setOpenResults(new Set())
      setExpandedGroups(new Set())
      setHistoryBookKey(null)
      return
    }
    if (toc === null || (currentContent === null && currentLoadError === null)) return
    if (historyBookKey !== bookKey) {
      setVisited(new Set([currentChapter]))
      setHistoryBookKey(bookKey)
      return
    }
    setVisited((prev) => prev.has(currentChapter) ? prev : new Set(prev).add(currentChapter))
  }, [bookKey, currentChapter, toc, currentContent, currentLoadError, historyBookKey])

  useIsomorphicLayoutEffect(() => {
    streamStartRef.current = Date.now()
    // 切章置空：本 commit 的 `revealed` 还是上一章的读数，记账 effect 据此拒绝记账。
    if (streamingChapterRef.current !== currentChapter) streamingChapterRef.current = null
    // 已揭示过的章（进出摸鱼台、回看已读章）直接满篇：揭示只在该章第一次呈现时发生。
    if (isMoyuRevealed(revealMemory, currentChapter) || prefs.moyuReveal === 'instant') {
      setElapsed(moyuRevealSecondsOf(revealMemory, currentChapter) ?? 0)
      setRevealed(totalChars)
      setStreaming(false)
      // 直接满篇也是「本章已揭示」（即时直出档尤其如此）：把记账护栏指向本章。
      if (totalChars > 0) streamingChapterRef.current = currentChapter
      return
    }
    setElapsed(0)
    setRevealed(0)
    setStreaming(totalChars > 0)
  }, [revealMemory, currentChapter, totalChars, prefs.moyuReveal])

  useEffect(() => {
    if (!streaming) return
    // 流起点章号：只有这一章的揭示读数可以记账；切章时上面的 layout effect 会把它置空。
    streamingChapterRef.current = currentChapter
    // 「流完了」由本 effect 自己判：它与一排字数的这一次流一一对应（章 / 字数一变就重建），
    // 进度从 0 走到 `totalChars` 就收流。**不许**另起一枚 effect 拿 `revealed` 与 `totalChars` 比——
    // 切章那一帧的 `revealed` 还是上一章的读数，比一次就会把新章判成「已流完」：正文停在 0 字，
    // 记账 effect 又因 `revealed < totalChars` 早退，跳去更短的章就是一片空白（离开再回来才恢复）。
    let shown = 0
    const timer = window.setInterval(() => {
      shown = Math.min(totalChars, shown + MOYU_TICK_CHARS)
      setRevealed(shown)
      if (shown >= totalChars) setStreaming(false)
    }, MOYU_TICK_MS)
    return () => window.clearInterval(timer)
  }, [streaming, totalChars, currentChapter])

  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => {
      setElapsed(Math.max(1, Math.floor((Date.now() - streamStartRef.current) / 1000)))
    }, 500)
    return () => window.clearInterval(timer)
  }, [streaming])

  useEffect(() => {
    if (streaming) return
    if (revealed < totalChars) return
    // 空章（正文还没到 / 本来就没有）不记：否则正文晚到时会被当成「已揭示」，再也流不出来。
    if (totalChars === 0) return
    // 护栏：本 commit 的章号必须就是这次流的起点章；切章那一次渲染里的 `revealed` 还是旧章读数，
    // 直接记账会把新章记成已揭示（跳去更短章时最容易发生）。
    if (streamingChapterRef.current !== currentChapter) return
    if (isMoyuRevealed(revealMemory, currentChapter)) return
    // 揭示完成即把真实耗时记进台账（轨迹指标与轮尾消息时刻共用这一份读数）。
    const seconds = Math.max(1, Math.round((Date.now() - streamStartRef.current) / 1000))
    markMoyuRevealed(revealMemory, currentChapter, seconds)
    streamingChapterRef.current = null
    setElapsed((value) => value > 0 ? value : seconds)
  }, [streaming, revealed, totalChars, currentChapter, revealMemory])

  /** 阅读位置量法：舞台滚动区的视口顶落在哪一段。判据归 `moyuReadingPositionAt`（与阅读器滚动模式
   *  同一条），这里只把「舞台的载体」换进去；**探针槽由阅读器统一注册**，舞台不做第二个注册点——
   *  「此刻在哪」在三种阅读方式下是同一个回答，播放层不认模式。 */
  const measureReadingPosition = useCallback((): ReadingPosition | null => {
    const scroller = conversationRef.current
    if (scroller === null) return null
    return moyuReadingPositionAt(
      [...scroller.querySelectorAll<HTMLElement>('[data-pidx]')],
      scroller.getBoundingClientRect().top,
      currentChapter,
    )
  }, [currentChapter])

  useIsomorphicLayoutEffect(() => {
    if (probePositionRef === undefined) return
    probePositionRef.current = measureReadingPosition
    return () => {
      if (probePositionRef.current === measureReadingPosition) probePositionRef.current = null
    }
  }, [probePositionRef, measureReadingPosition])

  /** 采样阅读位置：rAF 合并 + 同位去重。量法只认 `measureReadingPosition`（同一枚判据，
   *  不另写第二份「此刻在哪」）。 */
  const sampleReadingPosition = useCallback((): void => {
    if (readingSampleRafRef.current !== null) return
    readingSampleRafRef.current = window.requestAnimationFrame(() => {
      readingSampleRafRef.current = null
      const next = measureReadingPosition()
      setReadingPos((prev) => (
        prev?.chapterIndex === next?.chapterIndex && prev?.paragraphIndex === next?.paragraphIndex ? prev : next
      ))
      const scroller = conversationRef.current
      const tail = scroller !== null && isAtMoyuChapterTail(scroller)
      // 贴底读数绑章：跨章后旧章的「已读完」不许借给新章（轨迹 tab 里这一拍量不到新章的位置）
      setChapterTail((prev) => (
        prev.chapter === currentChapter && prev.tail === tail ? prev : { chapter: currentChapter, tail }
      ))
    })
  }, [measureReadingPosition, currentChapter])

  useEffect(() => () => {
    if (readingSampleRafRef.current !== null) window.cancelAnimationFrame(readingSampleRafRef.current)
  }, [])

  /** 停手后的权威收敛：`scroll` 里那次 rAF 可能落在最后一段位移之前，`scrollend` 再量一次；
   *  不支持 `scrollend` 的浏览器由逐帧 rAF 采样兜住（监听永不触发，不另写一份去抖副本）。
   *  对话流按 `activeTab` 条件渲染，所以监听跟着它重挂。 */
  useEffect(() => {
    if (activeTab !== 'chat') return
    const node = conversationRef.current
    if (node === null) return
    const settle = (): void => { sampleReadingPosition() }
    node.addEventListener('scrollend', settle)
    return () => { node.removeEventListener('scrollend', settle) }
  }, [activeTab, sampleReadingPosition])

  const hasRevealedContent = revealed > 0
  useIsomorphicLayoutEffect(() => {
    if (readingSampleRafRef.current !== null) {
      window.cancelAnimationFrame(readingSampleRafRef.current)
      readingSampleRafRef.current = null
    }
    if (currentContent === null) {
      setReadingPos(null)
      setChapterTail({ chapter: currentChapter, tail: false })
      return
    }
    /* 轨迹 tab 里对话流卸载、这一拍量不到位置：保留上一次测量。坞在轨迹 tab 也上屏，
       清成 null 会让「全章剩余 / 章首定位」当成当前读数摆出来。 */
    if (activeTab !== 'chat') return
    setReadingPos(measureReadingPosition())
    const scroller = conversationRef.current
    const tail = scroller !== null && isAtMoyuChapterTail(scroller)
    setChapterTail({ chapter: currentChapter, tail })
  }, [measureReadingPosition, activeTab, bookKey, currentChapter, currentContent, currentProjection.paragraphCount, hasRevealedContent, streaming])

  useEffect(() => {
    if (listen.showing) setListenDraft({})
  }, [listen.showing])

  useEffect(() => {
    setChapterFilter('')
    setChapterActive(0)
    setListenDraft({})
    setListenPanelOpen(false)
  }, [bookKey])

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
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [completeReveal])

  useEffect(() => {
    if (toast === null) return
    const timer = window.setTimeout(() => setToast(null), 4000)
    return () => window.clearTimeout(timer)
  }, [toast])

  const jump = useCallback((index: number, allowCurrent = false, userIntent = true): boolean => {
    if (toc === null || index < 0 || index >= toc.length || (!allowCurrent && index === currentChapter)) return false
    // 用户主动跳章 = reader took over：后续播放推进不再把视口拉回正在念的章，直到「定位」或重新起播。
    if (userIntent) takeOverFollow()
    pendingScrollTurnRef.current = index
    session.requestJump(index)
    setActiveTab('chat')
    return true
  }, [toc, currentChapter, session, takeOverFollow])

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
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [activeTab, currentChapter, jump])

  /** 文件树行的主语是**目录项**：点章节文件＝跳到那一章（同样的 `jump` 通路：过在载闸 → 落进度 →
   *  对话流滚到该轮）。窄屏文件坞是覆盖抽屉，跳完收起它才看得见正文；宽屏保持展开（`ADR-0110`）。
   *  只读的「查看文件」通道留在 `+` 添加菜单与对话流读取行的 fileLink。 */
  const jumpFromTree = useCallback((index: number): void => {
    if (!jump(index)) return
    if (narrowStage) setDockOpen(false)
  }, [jump, narrowStage])

  /** 开（或聚焦）一枚文档预览 tab（D1+D2）：文件行 / M12 fileLink / 「＋」与快速打开都走这一个入口。 */
  const openPreviewTab = useCallback((target: PreviewTarget): void => {
    setDockOpen(true)
    const id = previewTabIdOf(target)
    setPreviewTabs((prev) => prev.some((tab) => tab.id === id) ? prev : [...prev, { ...target, id }])
    setActiveDockTab(id)
    setQuickOpen(false)
  }, [])

  /** 预览 tab 的 ×＝关该 tab（激活回「文件」tab）；「文件」tab 的 ×＝收起文件坞。 */
  const closePreviewTab = useCallback((id: string): void => {
    setPreviewTabs((prev) => prev.filter((tab) => tab.id !== id))
    setActiveDockTab((current) => (current === id ? 'files' : current))
  }, [])

  const closeOtherPreviewTabs = useCallback((id: string): void => {
    setPreviewTabs((prev) => prev.filter((tab) => tab.id === id))
    setActiveDockTab(id)
  }, [])

  const copyPath = useCallback((path: string): void => {
    void copyText(path).then((copied) => {
      setToast(t(copied ? 'reader.moyu.pathCopied' : 'reader.moyu.copyFailed', { path }))
    })
  }, [t])

  /** 附件入口（粘贴 / 拖放 / 文件选择）共用：失败要说话——静默丢文件等于让用户以为挂上了。 */
  const addDraftFiles = useCallback((files: readonly File[]): void => {
    void addMoyuDraftFiles(files).then((accepted) => {
      if (!accepted) setToast(t('reader.moyu.draft.uploadFailed'))
    })
  }, [t])

  const previewTabNameOf = (tab: PreviewTab): string => {
    if (tab.kind === 'readme') return MOYU_README_NAME
    if (tab.kind === 'chapter') return chapterFileName(tab.chapterIndex, toc?.[tab.chapterIndex]?.name ?? '')
    return moyuProjectFileOf(tab.fileId).name
  }

  const previewTabPathOf = (tab: PreviewTab): string => {
    if (tab.kind === 'readme') return MOYU_README_NAME
    if (tab.kind === 'chapter') return moyuChapterPath(tab.chapterIndex, toc?.[tab.chapterIndex]?.name ?? '')
    return moyuProjectFileOf(tab.fileId).name
  }

  const tabIconOf = (tab: PreviewTab, base: string): ReactNode => {
    if (tab.kind === 'readme') return <span className={`${base} is-md`} aria-hidden="true"><MdSheetIcon /></span>
    if (tab.kind === 'chapter') return <span className={`${base} is-ts`} aria-hidden="true"><TsBadgeIcon /></span>
    const file = moyuProjectFileOf(tab.fileId)
    return <span className={`${base} is-${file.icon}`} aria-hidden="true"><ProjectFileIcon file={file} /></span>
  }

  /** 预览内的「在阅读器打开」＝D12 拍板的 open-in-app 映射：在正常阅读视图打开该章（离开摸鱼台）。 */
  const openInReader = useCallback((index: number): void => {
    if (jump(index, true)) onClose()
  }, [jump, onClose])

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

  /** 同步 tabstrip 横向溢出渐隐标记。 */
  const updateStripScroll = useCallback((): void => {
    const el = stripTabsRef.current
    if (el === null) return
    const start = el.scrollLeft > 1
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setStripScrollSides([start ? 'start' : '', end ? 'end' : ''].filter(Boolean).join(' '))
  }, [])

  useEffect(() => {
    if (!dockOpen) return
    updateStripScroll()
  }, [dockOpen, previewTabs.length, updateStripScroll])

  /** 用户滚动是「跟读还是让位」的唯一信号：贴底继续跟，离开尾端就让位（滚回底部自动接上）。 */
  const onConversationScroll = (): void => {
    const node = conversationRef.current
    if (node === null) return
    const pinned = isPinnedToTail(node)
    followTailRef.current = pinned
    setShowToBottom(!pinned)
    sampleReadingPosition()
  }

  const scrollToBottom = (): void => {
    const node = conversationRef.current
    if (node === null) return
    followTailRef.current = true
    node.scrollTop = node.scrollHeight
    setShowToBottom(false)
    sampleReadingPosition()
  }

  /** 「定位到正在念的段」：滚到跟读高亮的那段（摸鱼台里正文即对话流）。
   *  这是显式的「重新接上」：清掉让位，再按播放章跳；jump 的第三参 false 避免把它记成用户接管。 */
  const locateLiveParagraph = (): void => {
    resumeFollow()
    if (listen.showing && listen.chapterIndex !== currentChapter) {
      pendingScrollTurnRef.current = listen.chapterIndex
      jump(listen.chapterIndex, true, false)
      return
    }
    const node = conversationRef.current?.querySelector<HTMLElement>('.novel-moyu-p.is-tts-live')
    if (node === null || node === undefined) return
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    else node.parentElement?.scrollIntoView({ block: 'center' })
  }

  /** 听书错误既上报又落 Toast（Toast 形态挂真实产者）：文案与其余三个听书面同源（`ttsErrorMessage`
   *  是错误码 → 人话的唯一翻译口，裸码不上屏），`onTtsError` 仍交原始 cause。 */
  const reportTtsError = (cause: unknown): void => {
    onTtsError(cause)
    setToast(ttsErrorMessage(t, cause))
  }

  /** 租约必需面（工作区 / 会话 / 草稿 / 打开面）与工作区枚举面都在场时才可建立会话草稿。
   *  门与释放触发共用 `moyuLeaseFacesReady`：少判一面，重绑就会把刚留下的恢复现场覆盖成新会话。 */
  const entryReady = hostPort !== null
    && moyuLeaseFacesReady(hostPort)
    && workspace.available
  const boundWorkspace = entryReady
    ? workspace.options.find((option) => option.workspaceId === workspace.boundId) ?? null
    : null
  const composerReady = entryReady && draftSnapshot.status === 'ready'
  const hasDraftContent = draft.trim() !== '' || draftSnapshot.attachmentIds.length > 0 || draftSnapshot.claim !== undefined
  /** 工作区选择锁：本地有内容，或现场已交还宿主（accepted）/ 冲突待处置——换工作区会把它留在旧会话上。 */
  const draftLocked = hasDraftContent || draftSnapshot.status === 'accepted' || draftSnapshot.status === 'conflict'
  const uploadsPending = draftSnapshot.attachments.some((attachment) => {
    const upload = draftSnapshot.uploads[attachment.id]
    return upload?.status === 'uploading' || upload?.status === 'error'
  })
  const presetChoiceRef = useRef(presetChoice)
  presetChoiceRef.current = presetChoice
  const boundWorkspaceId = boundWorkspace?.workspaceId
  useEffect(() => {
    if (hostPort === null || boundWorkspaceId === undefined) return
    void bindMoyuDraft(hostPort, boundWorkspaceId, presetChoiceRef.current ?? undefined)
  }, [hostPort, boundWorkspaceId])
  const draftActx = useMemo(() => {
    if (hostPort?.sessions === undefined || draftSnapshot.sessionId === null) return null
    return hostPort.sessions.scope(draftSnapshot.sessionId) ?? null
  }, [hostPort, draftSnapshot.sessionId])
  const commandController = useMemo(() => {
    if (hostPort?.inputTriggers === undefined || draftActx === null) return null
    try {
      return hostPort.inputTriggers.sessionOf(draftActx)
    } catch {
      return null
    }
  }, [hostPort, draftActx])
  const popupController = useMemo(() => {
    if (hostPort?.commandUi === undefined || draftActx === null) return null
    try {
      return hostPort.commandUi.popupFor(draftActx)
    } catch {
      return null
    }
  }, [hostPort, draftActx])
  /** 弹窗显示行 / 高亮 / 选中归本地（`ADR-0165`），与弹窗菜单共用同一份导航。 */
  const popupNav = useMemo(() => popupNavOf(popupController), [popupController])
  hasComposerOverlayRef.current = () =>
    commandController?.menu.getSnapshot().open === true || popupController?.state.getSnapshot().open === true
  dismissComposerOverlaysRef.current = () => {
    commandController?.dismiss()
    popupController?.dismiss({ focusComposer: true })
  }

  /** 选工作区只记录目标；有内容或待交还现场时先处置，避免跨工作区迁移附件或丢掉恢复入口。 */
  const selectWorkspace = (option: MoyuWorkspaceOption): void => {
    if (draftLocked) {
      setToast(t('reader.moyu.draft.busy'))
      return
    }
    bindMoyuWorkspace(option.workspaceId)
    setMenu(null)
  }

  // 三枚发射参数 chip 的显示行：显式选择优先，其次读取空白会话实况投影，否则取宿主缺省（目录缺席＝对应 chip 隐藏）。
  const presetRow = presetById(launchCatalog, presetChoice) ?? defaultPresetOf(launchCatalog)
  const permissionRow = permissionByValue(
    launchCatalog,
    permissionChoice ?? draftSnapshot.sessionPermission ?? launchCatalog.permissions?.defaultPreset ?? null,
  )
  const effectiveModelSelection = modelChoice ?? draftSnapshot.sessionModel
  const modelRow = modelRouteOf(launchCatalog, effectiveModelSelection) ?? defaultModelRoute(launchCatalog)
  const modelGroups = modelRouteGroups(launchCatalog, t)
  // 推理等级（模型强度）：显式选择优先，否则是该模型声明的缺省档；无推理元数据的模型不显示。
  const effectiveEffort = effectiveModelSelection?.reasoningEffort ?? modelRow?.defaultEffort
  const effortChoices = effortChoicesOf(modelRow, t)
  const effortLabel = effortLabelOf(modelRow, effectiveEffort, t)

  /** 只有用户显式选过、且仍在目录里的参数才随发射携带；缺省＝沿用宿主缺省。 */
  const launchChoicesOf = (): MoyuLaunchChoices | undefined => {
    const choices: MoyuLaunchChoices = {}
    if (presetChoice !== null && presetById(launchCatalog, presetChoice) !== null) choices.agentPreset = presetChoice
    if (permissionChoice !== null && permissionByValue(launchCatalog, permissionChoice) !== null) choices.permission = permissionChoice
    if (modelChoice !== null && modelRouteOf(launchCatalog, modelChoice) !== null) choices.model = modelChoice
    return choices.agentPreset === undefined && choices.permission === undefined && choices.model === undefined
      ? undefined
      : choices
  }

  /** 危险访问模式先走与宿主同款的显式确认；普通模式直接记选择。 */
  const pickPermission = (option: MoyuPermissionOption): void => {
    setMenu(null)
    if (MOYU_DANGEROUS_PERMISSIONS.includes(option.value)) {
      setPermissionAck(false)
      setPermissionConfirm(option)
      return
    }
    setPermissionChoice(option.value)
  }

  /** 唯一提交点：宿主会话草稿递交成功后，只把同一枚会话带到前台。 */
  const submitComposer = (): void => {
    if (hostPort === null || !composerReady || launchingRef.current) return
    if (!hasDraftContent) return
    if (boundWorkspace === null) {
      setMenu('workspace')
      setToast(t('reader.moyu.workspace.needChoose'))
      return
    }
    launchingRef.current = true
    setLaunching(true)
    void submitMoyuDraft(hostPort, launchChoicesOf(), t)
      .then((outcome) => {
        if (outcome.kind === 'submitted' || outcome.kind === 'accepted') {
          setPresetChoice(null)
          setPermissionChoice(null)
          setModelChoice(null)
          if (outcome.kind === 'accepted' && outcome.message !== null) setToast(outcome.message)
        } else if (outcome.kind === 'retained' && outcome.message !== null) {
          setToast(outcome.message)
        }
      })
      .catch((cause: unknown) => {
        setToast(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        launchingRef.current = false
        setLaunching(false)
      })
  }

  // 末章判定带 totalChars > 0：空章的末章不报「全书完」，否则与「本章没有可显示内容」同屏。
  const phase = nextPhase(revealed, totalChars, toc !== null && currentChapter === toc.length - 1 && totalChars > 0)
  /* 状态坞四格读数：章号 / 本章剩余 / 全书进度 / 听书段读数。换算全部住 `metrics.ts`，
     数据只来自现有字段（章号、总章数、本章字数、阅读位置、已载章字数），不读墙钟。 */
  const totalChapters = toc?.length ?? 0
  const chapterChars = currentProjection.chars
  const hasChapterText = currentContent !== null && chapterChars > 0
  /* 起段号与逐块字数都随投影算好（`paragraphStarts` / `paragraphChars`），这里不再各扫一遍 blocks。 */
  const chapterParagraphStarts = currentProjection.paragraphStarts
  const chapterParagraphChars = currentProjection.paragraphChars
  const readingSlot = readingPos !== null && readingPos.chapterIndex === currentChapter
    ? paragraphSlotOf(chapterParagraphStarts, readingPos.paragraphIndex)
    : -1
  /** 贴底只对**它记下的那一章**成立：跨章后旧章的「已读完」不许借给新章。 */
  const atChapterTail = chapterTail.chapter === currentChapter && chapterTail.tail
  const chapterFraction = chapterFractionForView({
    hasChapterText,
    streaming,
    atChapterTail,
    lengths: chapterParagraphChars,
    paragraphIndex: readingSlot === -1 ? null : readingSlot,
  })
  const remainingMinutes = hasChapterText ? remainingMinutesOf(chapterChars, chapterFraction) : null
  const chapterMinutes = hasChapterText ? remainingMinutesOf(chapterChars, 0) : null
  const bookProgress = bookProgressOf(currentChapter, chapterFraction, totalChapters)
  /* 已载章的平均字数：与千章名清单同一条理由——70ms 揭示 tick 不该每拍重算一遍全表。 */
  const averageChapterChars = useMemo(
    () => averageChapterCharsOf(turnProjections.map((projection) => projection.chars)),
    [turnProjections],
  )
  const bookChars = averageChapterChars === null ? null : bookCharsOf(averageChapterChars, totalChapters)
  const leftChars = averageChapterChars === null
    ? null
    : remainingCharsOf(averageChapterChars, currentChapter, chapterFraction, totalChapters)
  const chapterProgressLabel = totalChapters > 0
    ? t('reader.moyu.dock.chapters', { current: currentChapter + 1, total: totalChapters })
    : '—'
  const chapterProgressAria = totalChapters > 0
    ? t('reader.moyu.dock.chaptersAria', { current: currentChapter + 1, total: totalChapters })
    : t('reader.moyu.dock.chapterMenu')
  /* 总章数未知（目录还没取到）时这一格给 `—`：0% 是编出来的读数，与新坞「每格都是真读数」相反。 */
  const bookProgressLabel = totalChapters > 0 ? `${bookProgress}%` : '—'
  const bookProgressPercentText = totalChapters > 0
    ? t('reader.moyu.dock.progressAria', { percent: bookProgress })
    : null
  const bookProgressAria = bookProgressPercentText ?? t('reader.moyu.dock.stats')
  const bookProgressDetail = bookProgressPercentText ?? '—'
  const remainingAria = !hasChapterText
    ? t('reader.moyu.dock.chapterDetail')
    : remainingMinutes === null
      ? t('reader.moyu.dock.remainingDone')
      : t('reader.moyu.dock.remainingAria', { minutes: remainingMinutes })
  const shelfBooks = useStore(panelShelf).books
  const savedListen = useMemo(
    () => shelfBooks?.find((entry) => entry.bookKey === bookKey)?.listen ?? null,
    [shelfBooks, bookKey],
  )
  /* 待机初值与起播解析链同源：起播时按「显式给定 > 服务端 listen 存档 > 全局缺省」取值，
     所以这里只摆全局缺省 + 本书存档，不拿播放层上一场的现场充数——上一场可能是另一本书，
     屏上写着它 1.5x、点起播却按全局缺省出声。存档由 `player.ts` 的 `saveListen` 回写面板投影。 */
  const idleDefaults = getTtsDefaults()
  // 与起播解析链同源（唯一实现 listen-prefs.ts）：屏上写什么，点起播就用什么。
  const {
    engineId: draftEngineId,
    voice: draftVoice,
    rate: draftRate,
    volume: draftVolume,
  } = resolveListenPrefs(listenDraft, savedListen, idleDefaults)
  const draftTimerChoice: TimerChoice = listenDraft.timerChoice ?? null
  const draftStartChapter = listenDraft.startChapter !== undefined
    && toc !== null && listenDraft.startChapter >= 0 && listenDraft.startChapter < toc.length
    ? listenDraft.startChapter
    : currentChapter
  const hasCustomStartChapter = listenDraft.startChapter !== undefined && draftStartChapter !== currentChapter
  const idleStartMode = hasCustomStartChapter || listenDraft.startMode === 'chapterStart' ? 'chapterStart' : 'reading'
  const idleStartPosLabel = hasCustomStartChapter
    ? t('tts.mini.chapter', { n: draftStartChapter + 1 })
    : (idleStartMode === 'chapterStart'
      ? t('reader.moyu.listen.posChapterStart')
      : t('reader.moyu.listen.posReading'))

  const displayedRate = listen.showing ? rateLabel(tts, t) : rateLabel({ rate: draftRate }, t)
  const displayedTimerChoice = listen.showing ? tts.timerChoice : draftTimerChoice
  const listenTimerChipValue = listen.showing && listenTimer.counting
    ? listenTimer.label
    : timerChoiceLabel(displayedTimerChoice, t)
  const displayedEngineId = listen.showing ? tts.engineId : draftEngineId
  const matchedSource = listenSources?.find((source) => source.id === displayedEngineId) ?? null
  const displayedEngineLabel = matchedSource !== null
    ? sourceLabel(t, matchedSource)
    : engineLabelOf(t, displayedEngineId)
  const moyuCastActiveFragment = listen.showing ? activeFragmentOf(tts) : null
  const moyuCastCapsule = listen.showing ? castCapsuleOf(tts, t) : null

  /* 设置视图铺的是全书章名：引用不稳会让千章书在每个揭示 tick 上重建整批 `<option>`
     （与下面 `chapterFiles` 的「70ms 揭示 tick 不带着千章名重算」同一条理由）。 */
  const draftChapterNames = useMemo(() => toc?.map((entry) => entry.name) ?? [], [toc])
  const idleSettingsBinding: TtsSettingsBinding = {
    rate: draftRate,
    volume: draftVolume,
    engineId: draftEngineId,
    voice: draftVoice,
    voiceTable: voiceTableOf(draftEngineId),
    timerChoice: draftTimerChoice,
    chapterIndex: draftStartChapter,
    chapterNames: draftChapterNames,
    onRate: (rate) => setListenDraft((prev) => ({ ...prev, rate })),
    onVolume: (volume) => setListenDraft((prev) => ({ ...prev, volume })),
    onVoice: (voice) => setListenDraft((prev) => ({ ...prev, voice })),
    onTimer: (timerChoice) => setListenDraft((prev) => ({ ...prev, timerChoice })),
    onEngine: async (engineId) => {
      // 换到直出源先等平台语音表，与播放层 `setListenEngine` 同一条判据（判据本身住播放层）。
      if (voiceTableOf(engineId) === 'platform' && engineId !== draftEngineId) {
        const ok = await awaitDirectVoices()
        if (!ok) throw new TtsPlayerError('TTS_NO_VOICES')
      }
      setListenDraft((prev) => ({ ...prev, engineId, voice: null }))
    },
    onChapter: (index) => {
      setListenDraft((prev) => ({ ...prev, startChapter: index, startMode: 'chapterStart' }))
    },
  }

  /**
   * 起播：草稿里的**播放参数**一律带出（看到什么就播什么），`起播定位` 只归控制卡自己的
   * 「开始朗读」——轮尾与菜单的快捷入口按当前阅读位置起播，不替用户跳去卡里预选的另一章。
   */
  const startMoyuListen = (ignoreDraftTarget = false): void => {
    const opts: ListenStartOptions = {
      ...(listenDraft.engineId !== undefined ? { engineId: listenDraft.engineId } : {}),
      ...(listenDraft.voice !== undefined ? { voice: listenDraft.voice } : {}),
      ...(listenDraft.rate !== undefined ? { rate: listenDraft.rate } : {}),
      ...(listenDraft.volume !== undefined ? { volume: listenDraft.volume } : {}),
      ...(listenDraft.timerChoice !== undefined ? { timerChoice: listenDraft.timerChoice } : {}),
      ...(!ignoreDraftTarget && idleStartMode === 'chapterStart'
        ? { target: { chapterIndex: draftStartChapter, paragraphIndex: 0 } }
        : {}),
    }
    setListenPanelOpen(false)
    onListen(Object.keys(opts).length > 0 ? opts : undefined)
  }

  const listenRate = rateLabel(tts, t)
  const listenLiveSegments = listen.showing && listenFace.hasSegments
  const tailListenLabel = !listen.showing
    ? t('reader.moyu.tail.listen')
    : listenFace.busy
      ? t('reader.moyu.tail.pause')
      : t('reader.moyu.tail.resume')
  /* 连败暂停不随弹层一起收起：坞面留一枚错误点，并把停因带进读屏标签（原因文案仍在弹层头行）。
     这是对 `ADR-0125` 决定 4「异常态留字、不静默」的收窄落点，见 `ADR-0129` 决定 3。 */
  const listenHalted = listen.showing ? listenFace.failedHint : null
  const listenAria = listenHalted === null
    ? (listenLiveSegments
      ? t('reader.moyu.dock.listenActiveAria', { segment: segmentLabel(tts, t) })
      : t('reader.moyu.dock.listenAria'))
    : t('reader.moyu.dock.listenHaltedAria', {
        segment: listenLiveSegments ? segmentLabel(tts, t) : t('tts.emptyChapter'),
        n: listenHalted,
      })
  const listenEntry = listen.showing ? toc?.[listen.chapterIndex] : undefined
  const listenChapterLabel = listen.showing
    ? (listenEntry === undefined || listenEntry.name.trim() === ''
      ? t('reader.chapterFallback', { n: listen.chapterIndex + 1 })
      : listenEntry.name)
    : ''

  /** 文件清单记忆化：70ms 揭示 tick 不带着千章名重算。 */
  const chapterFiles = useMemo(() => {
    return (toc ?? []).map((entry, index) => ({
      index,
      name: entry.name,
      fileName: chapterFileName(index, entry.name),
    }))
  }, [toc])

  /** 章节目录弹层的一页：无过滤时给当前章前后各 15 章；有过滤时按章名或章号匹配取前 40 条。
   *  弹层是快速跳转，不是完整目录树——完整目录树在文件坞。 */
  const chapterOptions = useMemo(() => {
    if (toc === null) return []
    const labelOf = (index: number, raw: string): string =>
      raw.trim() === '' ? t('reader.chapterFallback', { n: index + 1 }) : raw
    const query = chapterFilter.trim().toLowerCase()
    if (query === '') {
      const windowSize = 31
      const start = Math.max(0, Math.min(currentChapter - 15, toc.length - windowSize))
      return toc.slice(start, start + windowSize).map((entry, offset) => {
        const index = start + offset
        return { index, name: labelOf(index, entry.name) }
      })
    }
    const matched: { index: number; name: string }[] = []
    for (const [index, entry] of toc.entries()) {
      const name = labelOf(index, entry.name)
      if (name.toLowerCase().includes(query) || String(index + 1).includes(query)) matched.push({ index, name })
      if (matched.length >= 40) break
    }
    return matched
  }, [chapterFilter, currentChapter, toc, t])
  const chapterOptionsRef = useRef(chapterOptions)
  chapterOptionsRef.current = chapterOptions
  const currentChapterRef = useRef(currentChapter)
  currentChapterRef.current = currentChapter
  const chapterActiveSafe = Math.min(chapterActive, Math.max(0, chapterOptions.length - 1))

  /** 目录弹层的上下选：高亮行是唯一游标——焦点已经在列表里时焦点跟着高亮走（行上 ↑↓ 与搜索框
   *  同一套游标，否则「高亮在第 2 行、回车跳第 1 行」）。 */
  const moveChapterActive = (delta: number): void => {
    if (chapterOptions.length === 0) return
    const next = Math.min(chapterOptions.length - 1, Math.max(0, chapterActiveSafe + delta))
    setChapterActive(next)
    const row = chapterListRef.current?.children[next]
    if (!(row instanceof HTMLElement)) return
    if (chapterListRef.current?.contains(document.activeElement) === true) row.focus()
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
  }

  useIsomorphicLayoutEffect(() => {
    if (menu !== 'chapterList') return
    const at = chapterOptionsRef.current.findIndex((entry) => entry.index === currentChapterRef.current)
    setChapterActive(at >= 0 ? at : 0)
    const frame = window.requestAnimationFrame(() => {
      const list = chapterListRef.current
      const row = list?.querySelector<HTMLElement>('.novel-moyu-dock-item.is-current') ?? null
      if (list !== null && row !== null) {
        const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
        list.scrollTop = Math.max(0, top - list.clientHeight / 2 + row.offsetHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [menu])

  const filteredChapters = useMemo(() => {
    const rawQuery = filter.trim()
    const query = rawQuery.toLowerCase()
    return chapterFiles.filter(({ index, name, fileName }) => {
      if (hideVisited && visited.has(index) && index !== currentChapter) return false
      if (query === '') return true
      if (fileName.toLowerCase().includes(query) || name.includes(rawQuery)) return true
      if (searchScope === 'nameBody') {
        const text = (turnProjections[index]?.blocks ?? [])
          .flatMap((block) => block.kind === 'paragraph' ? [block.text] : [])
          .join('\n')
        return text.toLowerCase().includes(query)
      }
      return false
    })
  }, [chapterFiles, filter, hideVisited, visited, currentChapter, searchScope, turnProjections])

  /** 根目录行的固定名册（布景文件 + README），按文件名排序：目录在前、文件按字母。 */
  const rootFileRows = useMemo(() => {
    const rows: Array<{ id: string; name: string; iconClass: string; icon: ReactNode; target: PreviewTargetReadme | PreviewTargetProject }> = [
      { id: 'readme', name: MOYU_README_NAME, iconClass: 'md', icon: <MdSheetIcon />, target: { kind: 'readme' } },
      ...MOYU_PROJECT_FILES.map((file) => ({
        id: file.id,
        name: file.name,
        iconClass: file.icon,
        icon: <ProjectFileIcon file={file} />,
        target: { kind: 'project' as const, fileId: file.id },
      })),
    ]
    return rows.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  }, [])

  const filteredRootRows = useMemo(() => {
    const query = filter.trim().toLowerCase()
    return query === '' ? rootFileRows : rootFileRows.filter((row) => row.name.toLowerCase().includes(query))
  }, [rootFileRows, filter])

  /** 文件树子树单独记忆化：70ms 揭示步进不重渲几百行文件节点。 */
  const filesTreeNode = useMemo(() => (
    <div ref={treeRef} className="novel-moyu-files-tree" tabIndex={-1}>
      <ul className="novel-moyu-tree-level">
        <li className="novel-moyu-tree-item">
          <div className="novel-moyu-tree-row">
            <button
              type="button"
              className="novel-moyu-tree-action"
              aria-expanded={chaptersOpen}
              onClick={() => setChaptersOpen((value) => !value)}
            >
              <span className="novel-moyu-tree-folder"><FolderIcon open={chaptersOpen} /></span>
              <span className="novel-moyu-tree-name">chapters</span>
            </button>
          </div>
          {chaptersOpen && (
            <ul className="novel-moyu-tree-level">
              {filteredChapters.map(({ index, fileName }) => (
                <li key={index} className="novel-moyu-tree-item">
                  <div
                    className={`novel-moyu-tree-row${index === currentChapter ? ' is-current' : ''}`}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'chapter', index } })
                    }}
                  >
                    <button
                      type="button"
                      className="novel-moyu-tree-action"
                      data-chapter-file={index}
                      data-visited={visited.has(index) ? 'true' : 'false'}
                      aria-current={index === currentChapter ? 'true' : undefined}
                      onClick={() => jumpFromTree(index)}
                    >
                      <span className="novel-moyu-tree-file ts"><TsBadgeIcon /></span>
                      <span className="novel-moyu-tree-name">{highlightName(fileName, filter)}</span>
                    </button>
                    {visited.has(index) && (
                      <span className="novel-moyu-tree-dot" role="img" aria-label={t('reader.moyu.visited')} />
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </li>
        {filteredRootRows.map((row) => (
          <li key={row.id} className="novel-moyu-tree-item">
            <div
              className="novel-moyu-tree-row"
              data-root-file={row.id}
              onContextMenu={(event) => {
                event.preventDefault()
                setCtxMenu({ x: event.clientX, y: event.clientY, target: row.target })
              }}
            >
              <button type="button" className="novel-moyu-tree-action" onClick={() => openPreviewTab(row.target)}>
                <span className={`novel-moyu-tree-file ${row.iconClass}`}>{row.icon}</span>
                <span className="novel-moyu-tree-name">{highlightName(row.name, filter)}</span>
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  ), [chaptersOpen, filteredChapters, filteredRootRows, currentChapter, visited, filter, jumpFromTree, openPreviewTab, t])

  /** 快速打开的名册：README + 布景文件 + 全部章节（章名与文件名都能命中）。 */
  const quickEntries = useMemo<QuickEntry[]>(() => {
    const roots: QuickEntry[] = [
      { key: 'readme', name: MOYU_README_NAME, path: MOYU_README_NAME, keywords: MOYU_README_NAME, target: { kind: 'readme' }, icon: <MdSheetIcon />, iconClass: 'md' },
      ...MOYU_PROJECT_FILES.map((file) => ({
        key: `f-${file.id}`,
        name: file.name,
        path: file.name,
        keywords: file.name,
        target: { kind: 'project' as const, fileId: file.id },
        icon: <ProjectFileIcon file={file} />,
        iconClass: file.icon,
      })),
    ]
    roots.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    const chapterRows: QuickEntry[] = chapterFiles.map(({ index, fileName }) => {
      const tocName = toc?.[index]?.name ?? ''
      return {
        key: `c-${index}`,
        name: fileName,
        path: moyuChapterPath(index, tocName),
        keywords: `${fileName} ${tocName}`,
        target: { kind: 'chapter', chapterIndex: index },
        icon: <TsBadgeIcon />,
        iconClass: 'ts',
      }
    })
    return [...roots, ...chapterRows]
  }, [chapterFiles, toc])

  /** 快速打开选中：开预览 tab（`openPreviewTab` 会收起面板）并把焦点交还坞 tab。 */
  const openQuickEntry = (entry: QuickEntry): void => {
    openPreviewTab(entry.target)
    // 面板随选中卸载：焦点交给刚激活的预览 tab（不落 body）。
    focusDockTabOrTree()
  }

  useEffect(() => {
    if (dockOpen) return
    setQuickOpen(false)
    setCtxMenu(null)
  }, [dockOpen])

  useEffect(() => {
    const close = (): void => {
      setQuickOpen(false)
      setCtxMenu(null)
    }
    window.addEventListener('resize', close)
    return () => { window.removeEventListener('resize', close) }
  }, [])

  const toggleFolded = (turnIndex: number): void => {
    setFoldedTurns((prev) => {
      const next = new Set(prev)
      if (next.has(turnIndex)) next.delete(turnIndex)
      else next.add(turnIndex)
      return next
    })
  }

  const toggleGroup = (turnIndex: number): void => {
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(turnIndex)) next.delete(turnIndex)
      else next.add(turnIndex)
      return next
    })
  }

  const toggleThinking = (turnIndex: number): void => {
    setExpandedThinking((prev) => {
      const next = new Set(prev)
      if (next.has(turnIndex)) next.delete(turnIndex)
      else next.add(turnIndex)
      return next
    })
  }

  const toggleResult = (turnIndex: number): void => {
    setOpenResults((prev) => {
      const next = new Set(prev)
      if (next.has(turnIndex)) next.delete(turnIndex)
      else next.add(turnIndex)
      return next
    })
  }

  const renderTurn = (turnIndex: number, isLatest: boolean): ReactNode => {
    const content = state.chapters[turnIndex]
    const isCurrent = turnIndex === currentChapter
    /** 失败痕迹只活在当前轮：换章即由会话重载重新判，旧章的现场不跨轮显示。 */
    const turnError = currentLoadError
    const errored = turnError !== null
    const live = isCurrent && streaming && !errored
    const closed = !live
    const folded = foldedTurns.has(turnIndex)
    const groupOpen = live || expandedGroups.has(turnIndex)
    const openThinking = expandedThinking.has(turnIndex)
    const openResult = openResults.has(turnIndex)
    const tocName = toc?.[turnIndex]?.name ?? ''
    const file = moyuChapterPath(turnIndex, tocName)
    const projection = turnProjections[turnIndex] ?? EMPTY_PROJECTION
    const chars = projection.total
    const seconds = isCurrent ? Math.max(1, elapsed) : moyuRevealSecondsOf(revealMemory, turnIndex) ?? estimateRevealSecondsOf(chars)
    const paragraphStarts = projection.paragraphStarts
    const liveOrdinal = listen.showing && listen.chapterIndex === turnIndex
      ? paragraphSlotOf(paragraphStarts, listen.paragraphIndex)
      : -1
    const prompt = t('reader.moyu.userPrompt', { file })
    const copyPrompt = (): Promise<boolean> => copyText(prompt)
    // 假时钟读数（③a）：用户行 = 该轮提示时刻，轮尾 = 消息时刻（提示 + 揭示耗时）。
    const clockMark = clockRef.current.mark(turnIndex, Date.now(), Math.max(1, seconds) * 1000)
    const turnLabel = errored
      ? { text: t('reader.moyu.turn.failed'), parts: [] as DurationPart[] }
      : chars === 0
        ? { text: t('reader.moyu.turn.worked'), parts: [] as DurationPart[] }
        : { text: t('reader.moyu.turn.took'), parts: durationParts(seconds, t) }
    // M4：第三列是 `<code>` 错误码芯片（宿主 turnErrorRow 口径），「重试」钮删除。
    const errorRow = turnError !== null ? (
      <div className="novel-moyu-error-row" role="status">
        <span className="novel-moyu-error-dot" aria-hidden="true" />
        <div className="novel-moyu-error-copy">
          <span className="novel-moyu-error-title">{t('reader.moyu.error.title')}</span>
          <span className="novel-moyu-error-msg">{firstLineOf(turnError.message ?? '')}</span>
        </div>
        <code className="novel-moyu-error-code">{errorCodeOf(turnError.code)}</code>
      </div>
    ) : null

    if (projection.blocks.length === 0 && (content === null || content === undefined)) {
      return (
        <section
          className="novel-moyu-turn"
          key={turnIndex}
          data-turn-index={turnIndex}
          data-actions-reveal={isLatest ? 'always' : 'hover'}
        >
          <div className="novel-moyu-user-row">
            <div className="novel-moyu-user-stack">
              <div className="novel-moyu-user-bubble">{prompt}</div>
            </div>
            <div className="novel-moyu-user-actions">
              <span className="novel-moyu-user-time">{clockRef.current.format(clockMark.promptAt, t)}</span>
              <CopyActionButton
                className="novel-moyu-msg-action"
                label={t('reader.moyu.copy')}
                copiedLabel={t('reader.moyu.copied')}
                onCopy={copyPrompt}
              />
            </div>
          </div>
          {errorRow}
        </section>
      )
    }

    const full = turnIndex !== currentChapter || prefs.moyuReveal === 'instant' || !streaming

    const copyChapter = (): Promise<boolean> =>
      copyText(projection.blocks.flatMap((block) => block.kind === 'paragraph' ? [block.text] : []).join('\n\n'))
    const groupLabel = live
      ? `${t('reader.moyu.step.read.running')}${t('reader.moyu.step.separator')}${file}`
      : processTitleOf(['think', 'read'], t)
    return (
      <section
        className="novel-moyu-turn"
        key={turnIndex}
        data-turn-index={turnIndex}
        data-actions-reveal={isLatest ? 'always' : 'hover'}
      >
        <div className="novel-moyu-user-row">
          <div className="novel-moyu-user-stack">
            <div className="novel-moyu-user-bubble">{prompt}</div>
          </div>
          <div className="novel-moyu-user-actions">
            <span className="novel-moyu-user-time">{clockRef.current.format(clockMark.promptAt, t)}</span>
            <CopyActionButton
              className="novel-moyu-msg-action"
              label={t('reader.moyu.copy')}
              copiedLabel={t('reader.moyu.copied')}
              onCopy={copyPrompt}
            />
          </div>
        </div>

        {closed && (
          <button
            type="button"
            className="novel-moyu-process-hdr"
            aria-expanded={!folded}
            onClick={() => toggleFolded(turnIndex)}
          >
            <span>
              {turnLabel.text}
              <DurationText parts={turnLabel.parts} className="novel-moyu-process-dur" />
            </span>
            <span className="novel-moyu-process-chevron"><ChevronDownIcon up={!folded} /></span>
          </button>
        )}

        {(live || !folded) && (
          <div className="novel-moyu-process-group">
            <button
              type="button"
              className="novel-moyu-group-hdr"
              data-expandable="true"
              data-expanded={groupOpen ? 'true' : 'false'}
              aria-expanded={groupOpen}
              onClick={() => toggleGroup(turnIndex)}
            >
              <span className="novel-moyu-disclosure-leading">
                <span className="novel-moyu-disclosure-icon">{live ? <BrowseIcon /> : <ThinkIcon />}</span>
                <span className="novel-moyu-disclosure-chevron"><ChevronDownIcon up={groupOpen} /></span>
              </span>
              <span
                className={live ? 'novel-moyu-group-label novel-moyu-shimmer' : 'novel-moyu-group-label'}
                data-active={live ? 'true' : 'false'}
              >
                {groupLabel}
              </span>
            </button>
            {groupOpen && (
              <div className="novel-moyu-group-body">
                <ProcessRow
                  icon={<ThinkIcon />}
                  title={t('reader.moyu.process.think')}
                  summary={tocName === '' ? t('reader.chapterFallback', { n: turnIndex + 1 }) : tocName}
                  streaming={live}
                  expandable
                  expanded={openThinking}
                  onToggle={() => toggleThinking(turnIndex)}
                  body={t('reader.moyu.think.body', { title, paragraphs: projection.paragraphCount, chars })}
                />
                <ProcessRow
                  icon={<BrowseIcon />}
                  title={t('reader.moyu.process.read')}
                  summary={file}
                  /* M12 落点切换（二批）：fileLink 从「定位+跳章」改为开该文件的文档预览 tab。 */
                  summaryAction={{ label: file, onClick: () => openPreviewTab({ kind: 'chapter', chapterIndex: turnIndex }) }}
                  expandable={false}
                  expanded={openResult}
                  onToggle={() => toggleResult(turnIndex)}
                  result={(
                    <div className="novel-moyu-result-card">
                      <div className="novel-moyu-io-row">
                        <span className="novel-moyu-io-key">{t('reader.moyu.io.in')}</span>
                        <span className="novel-moyu-io-val">
                          {t('reader.moyu.process.readSummary', {
                            from: (turnIndex * 24) + 1,
                            to: (turnIndex * 24) + 24,
                          })}
                        </span>
                      </div>
                      <div className="novel-moyu-io-row">
                        <span className="novel-moyu-io-key">{t('reader.moyu.io.out')}</span>
                        <span className="novel-moyu-io-val">{t('reader.moyu.process.result')}：{tocName}</span>
                      </div>
                    </div>
                  )}
                />
              </div>
            )}
          </div>
        )}

        {projection.blocks.length > 0 && (
          <MoyuBody
            projection={projection}
            revealed={revealed}
            totalChars={chars}
            full={full}
            style={prefs.moyuStyle}
            live={live}
            liveOrdinal={liveOrdinal}
            turnIndex={turnIndex}
            bookKey={bookKey}
            t={t}
            onNavigate={onNavigate}
          />
        )}
        {errorRow}
        {live && (
          <div className="novel-moyu-running" data-has-output={projection.blocks.length > 0 ? '' : undefined}>
            <span className="novel-moyu-running-divider" aria-hidden="true" />
            <span className="novel-moyu-running-content">
              <span className="novel-moyu-running-icon"><WhaleIcon /></span>
              <span className="novel-moyu-running-text is-shimmer">{t('reader.moyu.turn.running', { duration: durationParts(elapsed, t).map((part) => part.text).join('') })}</span>
            </span>
          </div>
        )}
        {closed && chars > 0 && (
          <div className="novel-moyu-tail-actions">
            <CopyActionButton
              className="novel-moyu-msg-action"
              label={t('reader.moyu.copy')}
              copiedLabel={t('reader.moyu.copied')}
              onCopy={copyChapter}
            />
            <MoyuTooltip label={tailListenLabel}>
              <button
                type="button"
                className="novel-moyu-msg-action"
                aria-label={tailListenLabel}
                onClick={() => {
                  if (!listen.showing) { startMoyuListen(true); return }
                  toggleListenPlayback()
                }}
              >
                {listen.showing && listenFace.busy ? <AudiobookPlayingIcon /> : <AudiobookIcon />}
              </button>
            </MoyuTooltip>
            <MoyuTooltip label={t('reader.moyu.fork')}>
              <button type="button" className="novel-moyu-msg-action" aria-label={t('reader.moyu.fork')} disabled>
                <ForkIcon />
              </button>
            </MoyuTooltip>
            {/* M1：轮尾尾注＝消息时刻（宿主 MessageIconActions 的 endInfo＝用量胶囊 + 时刻）。 */}
            <span className="novel-moyu-tail-info">
              <span className="novel-moyu-tail-usage">
                <DatabaseIcon />
                <span>{t('reader.moyu.tail.usage', { value: tokOf(chars) })}</span>
              </span>
              <span className="novel-moyu-tail-time">{clockRef.current.format(clockMark.messageAt, t)}</span>
            </span>
            {isLatest && toc !== null && turnIndex < toc.length - 1 && (
              <button
                type="button"
                className="novel-moyu-next-chapter"
                onClick={() => jump(turnIndex + 1)}
              >
                <span>{t('reader.moyu.nextChapter')}</span>
                <ChevronRightIcon />
              </button>
            )}
          </div>
        )}
      </section>
    )
  }

  const sendButtonLabel = launching ? t('reader.moyu.composer.sending') : t('reader.moyu.composer.send')
  const conflictSessionId = draftSnapshot.status === 'conflict' ? draftSnapshot.sessionId : null
  const recoverySessionId = draftSnapshot.status === 'conflict' || draftSnapshot.status === 'accepted'
    ? draftSnapshot.sessionId
    : null
  const sendDisabled = !composerReady || launching || !hasDraftContent || uploadsPending
  const composerPlaceholder = !entryReady
    ? t('reader.moyu.composer.unavailable')
    : draftSnapshot.status === 'connecting'
      ? t('reader.moyu.draft.connecting')
      : draftSnapshot.status === 'conflict'
        ? t('reader.moyu.draft.conflict')
        : draftSnapshot.status === 'accepted'
          ? firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.retained'))
          : draftSnapshot.status === 'error'
            ? firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.unavailable'))
            : boundWorkspace !== null
              ? t('reader.moyu.composer.placeholderWorkspace', { title: boundWorkspace.title })
              : t('reader.moyu.composer.placeholderChoose')

  const rawChapterName = toc?.[currentChapter]?.name ?? ''
  const currentChapterLabel = rawChapterName === '' ? t('reader.chapterFallback', { n: currentChapter + 1 }) : rawChapterName

  /* 草稿上的 token（宿主口径）：领头的激活命令是一枚 chip，`/名称`、`@路径` 是文本引用。
     textarea 染不了分段，像素交给镜面层；这里只算区间与切段。扫描是每帧要跑的纯函数，
     但 70ms 的揭示 tick 也会重渲染这台舞台，按四份输入记忆化。 */
  const claimToken = draftSnapshot.claim?.token ?? ''
  const draftSegments = useMemo(
    () => moyuDraftSegments(draft, moyuDraftTokens(draft, {
      commandToken: draftSnapshot.claim?.token,
      occurrences: draftSnapshot.occurrences,
      lexicon: draftSnapshot.lexicon,
    })),
    [draft, draftSnapshot.claim?.token, draftSnapshot.occurrences, draftSnapshot.lexicon],
  )
  /* 宿主 claimActive 的同一判据（InputBar.tsx）：参数还空着时把命令自己的提示画在 token 后面，
     有字就收起。文案只取机器自带的那份 `claim.hint`——宿主还会按命令名查一张翻译表，
     那是宿主 locale 自己的资产，本插件不复制。 */
  const claimActive = (draftSnapshot.phase === 'claimed' || draftSnapshot.phase === 'submitting')
    && draftSnapshot.claim !== undefined && draft.startsWith(claimToken)
  const claimHint = claimActive && draftSnapshot.claim?.hint !== undefined
    && draft.slice(claimToken.length).trim() === ''
    ? draftSnapshot.claim.hint
    : null

  /* 组合期间镜面层被撤下（`mirrorRef` 为空），重挂后把 textarea 的滚动位置补回去——
     否则长草稿在输入法结束的瞬间会短暂错位。 */
  useEffect(() => {
    const mirror = mirrorRef.current
    const box = inputRef.current
    if (mirror === null || box === null) return
    mirror.scrollTop = box.scrollTop
  }, [composing, draft])

  /* 轨迹台账的事件投影：仅在 trajectory tab 在场时计算，避免每 70ms tick 重建。 */
  const trajTurns = useMemo<MoyuTrajectoryTurn[]>(() => {
    if (activeTab !== 'trajectory') return []
    return turns.map((chapterIndex, order) => {
      const projection = turnProjections[chapterIndex] ?? EMPTY_PROJECTION
      const tocName = toc?.[chapterIndex]?.name ?? ''
      const file = moyuChapterPath(chapterIndex, tocName)
      const name = tocName === '' ? t('reader.chapterFallback', { n: chapterIndex + 1 }) : tocName
      const chars = projection.total
      const seconds = moyuRevealSecondsOf(revealMemory, chapterIndex) ?? estimateRevealSecondsOf(chars)
      const duration = durationParts(seconds, t).map((part) => part.text).join('')
      const tokInput = t('reader.moyu.unit.tokApprox', { value: tokOf(chars) })
      const revealedChars = chapterIndex === currentChapter && streaming ? revealed : chars
      const tokOutput = t('reader.moyu.unit.tokApprox', { value: tokOf(revealedChars) })
      const bodyText = projection.blocks.flatMap((block) => block.kind === 'paragraph' ? [block.text] : []).join('\n\n')
      const prompt = t('reader.moyu.userPrompt', { file })
      const toolResult = t('reader.moyu.trajectory.toolResult', { paragraphs: projection.paragraphCount, chars })
      const turnNum = order + 1
      const events: MoyuTrajectoryEvent[] = [
        {
          key: `u-${chapterIndex}`,
          kind: 'user',
          step: 1,
          summary: prompt,
          rawText: prompt,
          durationSeconds: 0.5,
          tokensLabel: tokInput,
          durationLabel: duration,
        },
        {
          key: `t-${chapterIndex}`,
          kind: 'tool',
          step: 1,
          requestNumber: turnNum,
          summary: file,
          toolName: t('reader.moyu.trajectory.toolNameRead'),
          toolArgs: file,
          toolResult,
          rawText: bodyText.slice(0, 600),
          durationSeconds: Math.max(0.8, seconds * 0.2),
          tokensLabel: tokInput,
          durationLabel: duration,
        },
        {
          key: `m-${chapterIndex}`,
          kind: 'message',
          step: 1,
          summary: name,
          rawText: bodyText,
          durationSeconds: Math.max(1, seconds),
          tokensLabel: tokOutput,
          durationLabel: duration,
        },
      ]
      return {
        turn: turnNum,
        chapterIndex,
        name,
        events,
        detail: {
          paragraphs: t('reader.moyu.unit.paragraphs', { n: projection.paragraphCount }),
          chars: t('reader.moyu.unit.chars', { n: chars }),
          reveal: duration,
          tok: tokInput,
        },
      }
    })
  }, [activeTab, turns, turnProjections, toc, currentChapter, streaming, revealed, revealMemory, t])

  const activePreview = previewTabs.find((tab) => tab.id === activeDockTab) ?? null
  const matchCount = filteredChapters.length + filteredRootRows.length

  /** 当前预览 tab 的面板：README / 章节 / 布景文件各走一份内容来源。 */
  const activePreviewNode: ReactNode = (() => {
    if (activePreview === null || activeDockTab === 'files') return null
    if (activePreview.kind === 'readme') {
      return (
        <MoyuPreviewPane
          path={MOYU_README_NAME}
          markdown={moyuReadmeMarkdown(t, title, toc?.length ?? 0, importNotesCount)}
          onToggleTree={() => setActiveDockTab('files')}
        />
      )
    }
    if (activePreview.kind === 'chapter') {
      const index = activePreview.chapterIndex
      return (
        <MoyuPreviewPane
          path={moyuChapterPath(index, toc?.[index]?.name ?? '')}
          text={(turnProjections[index] ?? EMPTY_PROJECTION).blocks.flatMap((block) => block.kind === 'paragraph' ? [block.text] : []).join('\n\n')}
          loaded={state.chapters[index] !== null}
          onOpenInReader={() => openInReader(index)}
          onToggleTree={() => setActiveDockTab('files')}
        />
      )
    }
    const file = moyuProjectFileOf(activePreview.fileId)
    const content = moyuProjectFileContent(t, file.id)
    return file.kind === 'markdown'
      ? <MoyuPreviewPane path={file.name} markdown={content} onToggleTree={() => setActiveDockTab('files')} />
      : <MoyuPreviewPane path={file.name} text={content} lang={t(file.langKey)} onToggleTree={() => setActiveDockTab('files')} />
  })()

  const ctxMenuItems = (target: MoyuCtxTarget): ReactNode => {
    const item = (label: string, onSelect: () => void): ReactNode => (
      <button
        key={label}
        type="button"
        role="menuitem"
        className="novel-moyu-menu-item"
        onClick={() => { setCtxMenu(null); onSelect() }}
      >
        <span className="novel-moyu-menu-item-left"><span>{label}</span></span>
      </button>
    )
    if (target.kind === 'tab') {
      const tab = previewTabs.find((entry) => entry.id === target.id)
      if (tab === undefined) return null
      return (
        <>
          {item(t('common.close'), () => closePreviewTab(tab.id))}
          {item(t('reader.moyu.ctx.closeOthers'), () => closeOtherPreviewTabs(tab.id))}
          <div className="novel-moyu-menu-sep" role="separator" />
          {item(t('reader.moyu.ctx.copyPath'), () => copyPath(previewTabPathOf(tab)))}
        </>
      )
    }
    if (target.kind === 'chapter') {
      const path = moyuChapterPath(target.index, toc?.[target.index]?.name ?? '')
      return (
        <>
          {item(t('reader.moyu.ctx.openChapter'), () => jump(target.index))}
          {item(t('reader.moyu.ctx.openPreview'), () => openPreviewTab({ kind: 'chapter', chapterIndex: target.index }))}
          <div className="novel-moyu-menu-sep" role="separator" />
          {item(t('reader.moyu.ctx.copyPath'), () => copyPath(path))}
          {item(t('reader.moyu.openInReader'), () => openInReader(target.index))}
        </>
      )
    }
    const path = target.kind === 'readme' ? MOYU_README_NAME : moyuProjectFileOf(target.fileId).name
    const previewTarget: PreviewTarget = target.kind === 'readme' ? { kind: 'readme' } : { kind: 'project', fileId: target.fileId }
    return (
      <>
        {item(t('reader.moyu.ctx.open'), () => openPreviewTab(previewTarget))}
        <div className="novel-moyu-menu-sep" role="separator" />
        {item(t('reader.moyu.ctx.copyPath'), () => copyPath(path))}
      </>
    )
  }

  /** 坞宽界与缺省读数住 `geometry.ts`（宿主 0.45 / 上限 70% / min 300 / 正文最小 400）：
   *  拖拽期只更新预览 state，`pointerup` 或键盘提交时才落一次盘。 */
  const dockBounds = moyuDockWidthBoundsOf(stageWidth)
  const dockWidth = dragDockWidth ?? (savedDockWidth === null
    ? moyuDefaultDockWidthOf(stageWidth)
    : clampMoyuDockWidth(savedDockWidth, stageWidth))

  const commitDockWidth = (width: number): void => {
    const next = clampMoyuDockWidth(width, stageWidth)
    setSavedDockWidth(next)
    setDragDockWidth(null)
    dragDockWidthRef.current = null
    ls.setItem(DOCK_WIDTH_KEY, String(next))
  }

  /** 快速打开贴坞宽与标签条下缘：打开时量一次，窗口 resize 与坞尺寸变化（ResizeObserver）重摆。 */
  useIsomorphicLayoutEffect(() => {
    if (!quickOpen) {
      setQuickBox(null)
      return
    }
    const measure = (): void => {
      const rect = dockRef.current?.getBoundingClientRect() ?? null
      if (rect === null || rect.width <= 0) {
        setQuickBox(null)
        return
      }
      const width = Math.max(
        MOYU_QUICK_MIN_WIDTH,
        Math.min(MOYU_QUICK_MAX_WIDTH, Math.round(rect.width - MOYU_QUICK_DOCK_INSET)),
      )
      setQuickBox({
        left: Math.round(rect.left + (rect.width - width) / 2),
        top: Math.round(rect.top + MOYU_QUICK_TOP_OFFSET),
        width,
      })
    }
    measure()
    window.addEventListener('resize', measure)
    const dock = dockRef.current
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    if (observer !== null && dock !== null) observer.observe(dock)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [quickOpen])

  const flowItems = turns.map((chapterIndex, idx) => renderTurn(chapterIndex, idx === turns.length - 1))

  const insertCurrentChapterRef = (): void => {
    const rawName = toc?.[currentChapter]?.name ?? ''
    const chapter = rawName === '' ? t('reader.chapterFallback', { n: currentChapter + 1 }) : rawName
    const snippet = t('reader.moyu.bookRefSnippet', { title, chapter })
    const next = draft === '' ? snippet : `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${snippet}`
    if (!setMoyuDraftText(next)) setToast(t('reader.moyu.draft.chipPartial'))
    commandController?.dismiss()
    setMenu(null)
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  const composerSeat = (isOverlay: boolean): ReactNode => (
    <div className={isOverlay ? 'novel-moyu-composer-seat is-overlay' : 'novel-moyu-composer-seat'}>
      <div className="novel-moyu-composer-stack">
        <div className="novel-moyu-composer-root">
          {notices.map((notice) => (
            <div key={notice.id} className="novel-moyu-notice-row" role="status">
              {notice.text}
              <button
                type="button"
                className="novel-moyu-mini-btn"
                aria-label={t('common.close')}
                onClick={() => setNotices((prev) => prev.filter((item) => item.id !== notice.id))}
              >
                <CloseIcon />
              </button>
            </div>
          ))}
          {entryReady && (
            <div className="novel-moyu-workspace-row">
              <MoyuTooltip label={t('reader.moyu.workspace.menuAria')} side="top">
                <button
                  ref={workspaceBtnRef}
                  type="button"
                  className={`novel-moyu-select novel-moyu-workspace-btn${boundWorkspace !== null ? ' is-bound' : ''}`}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'workspace'}
                  disabled={draftLocked || launching}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setMenu((value) => value === 'workspace' ? null : 'workspace')}
                >
                  <span className="novel-moyu-select-icon" aria-hidden="true"><FolderIcon open={boundWorkspace !== null} /></span>
                  <span className="novel-moyu-select-label">{boundWorkspace?.title ?? t('reader.moyu.workspace.choose')}</span>
                  <span className="novel-moyu-select-chevron" aria-hidden="true"><ChevronDownIcon /></span>
                </button>
              </MoyuTooltip>
              {presetRow !== null && (
                <MoyuTooltip label={t('reader.moyu.launch.presetAria')} side="top">
                  <button
                    ref={presetBtnRef}
                    type="button"
                    className="novel-moyu-select novel-moyu-launch-select"
                    aria-haspopup="menu"
                    aria-expanded={menu === 'preset'}
                    aria-label={t('reader.moyu.launch.presetAria')}
                    disabled={launching}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => setMenu((value) => value === 'preset' ? null : 'preset')}
                  >
                    <span className="novel-moyu-select-icon" aria-hidden="true"><PresetIcon /></span>
                    <span className="novel-moyu-select-label">{presetText(presetRow, t).name}</span>
                    <span className="novel-moyu-select-chevron" aria-hidden="true"><ChevronDownIcon /></span>
                  </button>
                </MoyuTooltip>
              )}
            </div>
          )}
          <div className="novel-moyu-composer-anchor">
            <div
              className="novel-moyu-composer-card"
              onDragOver={(event) => {
                // 整卡接收拖入（附件轨、卡留白、textarea 都算同一张卡）：不 preventDefault
                // 浏览器不会把 drop 派发到这里。
                if (event.dataTransfer.types.includes('Files')) event.preventDefault()
              }}
              onDrop={(event) => {
                const files = [...event.dataTransfer.files]
                if (files.length === 0) return
                event.preventDefault()
                addDraftFiles(files)
              }}
              onMouseDown={(event) => {
                const target = event.target
                if (target instanceof Element && target.closest('button, a, input, textarea, [role="button"]') !== null) return
                inputRef.current?.focus()
              }}
            >
              <div className="novel-moyu-composer-scroll">
                {draftSnapshot.attachments.length > 0 && (
                  <div className="novel-moyu-composer-attachments">
                    {draftSnapshot.attachments.map((attachment) => {
                      const upload = draftSnapshot.uploads[attachment.id]
                      const uploading = upload?.status === 'uploading'
                      const failed = upload?.status === 'error'
                      const progressPct = uploading && upload.total !== undefined && upload.total > 0
                        ? `${Math.round(Math.min(1, Math.max(0, upload.loaded / upload.total)) * 100)}%`
                        : undefined
                      if (attachment.kind === 'image') {
                        const imageName = attachment.file.name || t('reader.moyu.attachment.fileLabel')
                        return (
                          <div key={attachment.id} className={`novel-moyu-att-item novel-moyu-att-image${failed ? ' is-failed' : ''}`}>
                            {failed ? (
                              <button
                                type="button"
                                className="novel-moyu-att-thumb is-failed"
                                aria-label={t('reader.moyu.attachment.retryAria', { name: imageName })}
                                title={t('reader.moyu.attachment.failed')}
                                onClick={() => {
                                  if (!retryMoyuDraftAttachment(attachment.id)) setToast(t('reader.moyu.draft.retryUnavailable'))
                                }}
                              >
                                <img src={attachment.previewUrl} alt="" />
                                <span className="novel-moyu-att-fail-badge" aria-hidden="true"><RefreshIcon /></span>
                              </button>
                            ) : (
                              <div className="novel-moyu-att-thumb">
                                <img src={attachment.previewUrl} alt={imageName} />
                              </div>
                            )}
                            {uploading && (
                              <span className="novel-moyu-att-progress" aria-hidden="true">
                                <span
                                  className="novel-moyu-att-progress-bar"
                                  style={progressPct === undefined ? undefined : { width: progressPct }}
                                />
                              </span>
                            )}
                            <button
                              type="button"
                              className="novel-moyu-att-remove"
                              aria-label={t('reader.moyu.attachment.remove', { name: imageName })}
                              onClick={() => removeMoyuDraftAttachment(attachment.id)}
                            >
                              <CloseIcon />
                            </button>
                          </div>
                        )
                      }
                      const fileName = attachment.file.name || t('reader.moyu.attachment.fileLabel')
                      const ext = attachmentExtOf(fileName)
                      const meta = uploading
                        ? t('reader.moyu.attachment.uploading')
                        : failed
                          ? t('reader.moyu.attachment.failed')
                          : [ext, attachmentSizeOf(attachment.file.size)].filter(Boolean).join(' ')
                      return (
                        <div key={attachment.id} className={`novel-moyu-att-item novel-moyu-att-file${failed ? ' is-failed' : ''}`} title={fileName}>
                          <span className="novel-moyu-att-file-icon" aria-hidden="true">
                            {uploading ? <span className="novel-moyu-att-spinner" /> : <AttachmentFileIcon />}
                          </span>
                          {failed ? (
                            <button
                              type="button"
                              className="novel-moyu-att-file-body is-retry"
                              aria-label={t('reader.moyu.attachment.retryAria', { name: fileName })}
                              onClick={() => {
                                if (!retryMoyuDraftAttachment(attachment.id)) setToast(t('reader.moyu.draft.retryUnavailable'))
                              }}
                            >
                              <span className="novel-moyu-att-name">{fileName}</span>
                              <span className="novel-moyu-att-meta is-failed">{`${meta} · ${t('reader.moyu.attachment.retry')}`}</span>
                            </button>
                          ) : (
                            <span className="novel-moyu-att-file-body">
                              <span className="novel-moyu-att-name">{fileName}</span>
                              <span className="novel-moyu-att-meta">{meta}</span>
                            </span>
                          )}
                          {uploading && (
                            <span className="novel-moyu-att-progress" aria-hidden="true">
                              <span
                                className="novel-moyu-att-progress-bar"
                                style={progressPct === undefined ? undefined : { width: progressPct }}
                              />
                            </span>
                          )}
                          <button
                            type="button"
                            className={`novel-moyu-att-remove${failed ? ' is-failed' : ''}`}
                            aria-label={t('reader.moyu.attachment.remove', { name: fileName })}
                            onClick={() => removeMoyuDraftAttachment(attachment.id)}
                          >
                            <CloseIcon />
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
                <div className="novel-moyu-composer-grow">
                  {/* 镜面层：textarea 染不了分段，token 的颜色（宿主的 CommandChip 与纯文本引用
                      共用 business 色）由这一层画，textarea 自己的字透明、只留光标与选区。 */}
                  {!composing && draftSegments.length > 0 && (
                    <div ref={mirrorRef} className="novel-moyu-input-mirror" aria-hidden="true">
                      {draftSegments.map((segment, index) => segment.kind === 'plain'
                        ? <Fragment key={index}>{segment.text}</Fragment>
                        : (
                          <span
                            key={index}
                            className={segment.kind === 'command' ? 'novel-moyu-input-token is-command' : 'novel-moyu-input-token'}
                          >
                            {segment.text}
                          </span>
                        ))}
                      {claimHint !== null && <span className="novel-moyu-input-hint">{claimHint}</span>}
                    </div>
                  )}
                  <textarea
                    ref={inputRef}
                    className={composing || draftSegments.length === 0 ? 'novel-moyu-input' : 'novel-moyu-input is-mirrored'}
                    aria-label={composerPlaceholder}
                    rows={1}
                    disabled={!composerReady || launching}
                    value={draft}
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={(event) => {
                      setComposing(false)
                      if (!setMoyuDraftText(event.currentTarget.value)) setToast(t('reader.moyu.draft.chipPartial'))
                    }}
                    onBlur={() => setComposing(false)}
                    onScroll={() => {
                      const mirror = mirrorRef.current
                      if (mirror === null || inputRef.current === null) return
                      mirror.scrollTop = inputRef.current.scrollTop
                    }}
                    onChange={(event) => {
                      if (menu === 'add') setMenu(null)
                      if (!setMoyuDraftText(event.target.value)) setToast(t('reader.moyu.draft.chipPartial'))
                    }}
                    onPaste={(event) => {
                      const files = [...event.clipboardData.files]
                      if (files.length === 0) return
                      event.preventDefault()
                      addDraftFiles(files)
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return
                      const activePopup = popupController !== null && popupController.state.getSnapshot().open ? popupController : null
                      const activeCommand = commandController !== null && commandController.menu.getSnapshot().open ? commandController : null
                      if (activePopup !== null) {
                        if (event.key === 'ArrowDown') {
                          event.preventDefault()
                          popupNav.move(1)
                          return
                        }
                        if (event.key === 'ArrowUp') {
                          event.preventDefault()
                          popupNav.move(-1)
                          return
                        }
                        if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
                          event.preventDefault()
                          // 宿主 settle 成功会写回 CLOSED（`command` 也清空）：命令必须在收口前取。
                          const settledCommand = activePopup.state.getSnapshot().command
                          void popupNav.pick().then(() => {
                            const st = activePopup.state.getSnapshot()
                            if (!st.open) {
                              if (settledCommand === 'model') setModelChoice(null)
                              if (settledCommand === 'permission') setPermissionChoice(null)
                            }
                          })
                          return
                        }
                        if (event.key === 'Escape' || (event.key === 'Tab' && event.shiftKey)) {
                          event.preventDefault()
                          event.stopPropagation()
                          activePopup.dismiss({ focusComposer: true })
                          setMenu(null)
                          return
                        }
                      }
                      if (activeCommand !== null) {
                        if (event.key === 'ArrowDown') {
                          if (activeCommand.arbitrate('down', false) !== 'pass') {
                            event.preventDefault()
                            return
                          }
                        } else if (event.key === 'ArrowUp') {
                          if (activeCommand.arbitrate('up', false) !== 'pass') {
                            event.preventDefault()
                            return
                          }
                        } else if (event.key === 'Tab') {
                          const outcome = activeCommand.arbitrate(event.shiftKey ? 'tabBack' : 'tab', false)
                          if (outcome !== 'pass') {
                            if (outcome === 'pick-highlighted') setMenu(null)
                            event.preventDefault()
                            return
                          }
                        } else if (event.key === 'Enter' && !event.shiftKey) {
                          const outcome = activeCommand.arbitrate('enter', false)
                          if (outcome !== 'pass') {
                            if (outcome === 'pick-highlighted') setMenu(null)
                            event.preventDefault()
                            return
                          }
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          event.stopPropagation()
                          activeCommand.arbitrate('escape', false)
                          setMenu(null)
                          return
                        }
                      }
                      if (event.key === ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
                        if (commandController?.onSpace?.() === true) {
                          event.preventDefault()
                          return
                        }
                      }
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault()
                        submitComposer()
                      } else if (event.key === 'Escape') {
                        if (menu !== null || activeCommand !== null || activePopup !== null) {
                          event.stopPropagation()
                          commandController?.dismiss()
                          popupController?.dismiss()
                          setMenu(null)
                        }
                      }
                    }}
                  />
                  {draft === '' && draftSnapshot.attachments.length === 0 && draftSnapshot.claim === undefined && (
                    <div className="novel-moyu-placeholder" aria-hidden="true">
                      {composerPlaceholder}
                    </div>
                  )}
                </div>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                disabled={!composerReady || launching}
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])]
                  event.target.value = ''
                  if (files.length > 0) addDraftFiles(files)
                }}
              />
              {recoverySessionId !== null && (
                <div className={conflictSessionId !== null ? 'novel-moyu-draft-conflict' : 'novel-moyu-draft-recovery'}>
                  <span>
                    {conflictSessionId !== null
                      ? t('reader.moyu.draft.conflict')
                      : firstLineOf(draftSnapshot.message ?? t('reader.moyu.draft.retained'))}
                  </span>
                  <button type="button" className="novel-moyu-draft-open-host" onClick={() => openMoyuDraftSession(t)}>
                    {t('reader.moyu.draft.openHost')}
                  </button>
                </div>
              )}
              <div className="novel-moyu-composer-row">
                <div className="novel-moyu-composer-tools">
                  <MoyuTooltip label={t('reader.moyu.composer.add')} side="top">
                    <button
                      ref={commandBtnRef}
                      type="button"
                      className="novel-moyu-composer-add"
                      aria-label={t('reader.moyu.composer.add')}
                      aria-haspopup="menu"
                      aria-expanded={menu === 'add'}
                      disabled={!composerReady || launching}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (menu === 'add') {
                          commandController?.dismiss()
                          setMenu(null)
                          return
                        }
                        if (commandController !== null && draftActx !== null) {
                          const rawStart = inputRef.current?.selectionStart ?? draft.length
                          const rawEnd = inputRef.current?.selectionEnd ?? rawStart
                          const detectSpan = clipboardSpanToDetect(
                            { start: rawStart, end: rawEnd },
                            draftSnapshot.draft,
                            draftSnapshot.occurrences,
                            draftSnapshot.claim?.token,
                          ) ?? { start: draftSnapshot.draft.length, end: draftSnapshot.draft.length }
                          const position = draftSnapshot.draft.slice(0, rawStart).trim() === '' ? 'leading' : 'inline'
                          commandController.toggleSource('command', {
                            trigger: '/',
                            query: '',
                            quoted: false,
                            position,
                            span: { ...detectSpan, draftRev: draftSnapshot.draftRev },
                          })
                        }
                        setMenu('add')
                        inputRef.current?.focus()
                      }}
                    >
                      <PlusIcon />
                    </button>
                  </MoyuTooltip>
                  {entryReady && permissionRow !== null && (
                    <MoyuTooltip label={t('reader.moyu.launch.permissionAria', { name: permissionText(permissionRow, t) })} side="top">
                      <button
                        ref={permissionBtnRef}
                        type="button"
                        className="novel-moyu-select novel-moyu-launch-select"
                        aria-haspopup="menu"
                        aria-expanded={menu === 'permission'}
                        aria-label={t('reader.moyu.launch.permissionAria', { name: permissionText(permissionRow, t) })}
                        disabled={launching}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setMenu((value) => value === 'permission' ? null : 'permission')}
                      >
                        <span className="novel-moyu-select-icon" aria-hidden="true">
                          <PermissionModeIcon value={permissionRow.value} />
                        </span>
                        <span className="novel-moyu-select-label">{permissionText(permissionRow, t)}</span>
                        <span className="novel-moyu-select-chevron" aria-hidden="true"><ChevronDownIcon /></span>
                      </button>
                    </MoyuTooltip>
                  )}
                  {entryReady && draftSnapshot.planActive && (
                    <button
                      type="button"
                      className="novel-moyu-plan-chip"
                      aria-label={t('reader.moyu.plan.exitAria')}
                      title={t('reader.moyu.plan.exitAria')}
                      disabled={launching}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        void exitMoyuPlanMode(t).then((err) => {
                          if (err !== null) setToast(err)
                        })
                      }}
                    >
                      <span className="novel-moyu-plan-chip-icon" aria-hidden="true">
                        <span className="is-rest"><PlanOutlineIcon /></span>
                        <span className="is-hover"><CloseCircleIcon /></span>
                      </span>
                      <span>{t('reader.moyu.plan.label')}</span>
                    </button>
                  )}
                </div>
                <div className="novel-moyu-composer-trailing">
                  {entryReady && launchCatalog.models !== null && (
                    <MoyuModelSelect
                      open={menu === 'model'}
                      onOpenChange={(next) => setMenu(next ? 'model' : null)}
                      disabled={launching}
                      groups={modelGroups}
                      current={modelRow}
                      effectiveEffort={effectiveEffort}
                      effortChoices={effortChoices}
                      effortLabel={effortLabel}
                      onSelect={(selection) => setModelChoice(selection)}
                    />
                  )}
                  <MoyuTooltip label={sendButtonLabel} side="top">
                    <button
                      type="button"
                      className="novel-moyu-send"
                      aria-label={sendButtonLabel}
                      disabled={sendDisabled}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={submitComposer}
                    >
                      <SendIcon />
                    </button>
                  </MoyuTooltip>
                </div>
              </div>
            </div>
            <MoyuCommandMenu
              open={menu === 'add'}
              triggerRef={commandBtnRef}
              controller={commandController}
              popup={popupController}
              onClose={() => setMenu(null)}
              onPickFiles={() => fileInputRef.current?.click()}
              onPopupSettled={(command) => {
                if (command === 'model') setModelChoice(null)
                if (command === 'permission') setPermissionChoice(null)
              }}
              novel={
                <button
                  type="button"
                  role="menuitem"
                  className="novel-moyu-menu-item novel-moyu-cmd-row"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={insertCurrentChapterRef}
                >
                  <span className="novel-moyu-menu-item-left">
                    <span className="novel-moyu-cmd-icon" aria-hidden="true"><BookQuoteIcon /></span>
                    <span className="novel-moyu-cmd-title">{t('reader.moyu.addmenu.insertBookRef')}</span>
                  </span>
                  <span className="novel-moyu-cmd-desc">{currentChapterLabel}</span>
                </button>
              }
            />
          </div>

          {/* 状态坞放在输入卡外下方（宿主 InputBar.tsx .dock 同级结构）：四格都是读者真读数，
              每格带一段副读数（整章篇幅 / 全书规模 / 语速）——每段各回答一个读者真会问的问题，
              不为塞满而塞；图标沿用宿主统计坞那三枚，听书格用耳机一族。 */}
          <div className="novel-moyu-composer-dock">
            <MoyuTooltip
              label={chapterProgressAria}
              side="top"
              delayMs={200}
              disabled={menu === 'chapterList'}
            >
              <button
                ref={chapterBtnRef}
                type="button"
                className="novel-moyu-stat-pill is-btn"
                data-composer-stat="chapter"
                aria-haspopup="dialog"
                aria-expanded={menu === 'chapterList'}
                aria-label={chapterProgressAria}
                onClick={() => {
                  if (menu === 'chapterList') {
                    setMenu(null)
                    setChapterFilter('')
                  } else {
                    setMenu('chapterList')
                  }
                }}
              >
                <GaugeIcon />
                <span className="novel-moyu-stat-label">{chapterProgressLabel}</span>
              </button>
            </MoyuTooltip>
            <MoyuTooltip
              label={remainingAria}
              side="top"
              delayMs={200}
              disabled={menu === 'chapterDetail'}
            >
              <button
                ref={chapterDetailBtnRef}
                type="button"
                className="novel-moyu-stat-pill is-btn"
                data-composer-stat="chapter-remaining"
                aria-haspopup="dialog"
                aria-expanded={menu === 'chapterDetail'}
                aria-label={remainingAria}
                onClick={() => setMenu((value) => value === 'chapterDetail' ? null : 'chapterDetail')}
              >
                <DatabaseIcon />
                <span className="novel-moyu-stat-label">
                  {!hasChapterText
                    ? '—'
                    : remainingMinutes === null
                      ? t('reader.moyu.dock.remainingDone')
                      : t('reader.moyu.dock.remaining', { minutes: remainingMinutes })}
                </span>
                {hasChapterText && (
                  <>
                    <span className="novel-moyu-stat-sep" aria-hidden="true">·</span>
                    <span className="novel-moyu-stat-secondary">
                      {t('reader.moyu.unit.chars', { n: formatTok(chapterChars, t) })}
                    </span>
                  </>
                )}
              </button>
            </MoyuTooltip>
            <MoyuTooltip
              label={bookProgressAria}
              side="top"
              delayMs={200}
              disabled={menu === 'readingStats'}
            >
              <button
                ref={readingStatsBtnRef}
                type="button"
                className="novel-moyu-stat-pill is-btn"
                data-composer-stat="progress"
                aria-haspopup="dialog"
                aria-expanded={menu === 'readingStats'}
                aria-label={bookProgressAria}
                onClick={() => setMenu((value) => value === 'readingStats' ? null : 'readingStats')}
              >
                <BookProgressRing pct={bookProgress} />
                <span className="novel-moyu-stat-label">{bookProgressLabel}</span>
                {bookChars !== null && (
                  <>
                    <span className="novel-moyu-stat-sep" aria-hidden="true">·</span>
                    <span className="novel-moyu-stat-secondary">
                      {t('reader.moyu.dock.bookChars', { value: formatTok(bookChars, t) })}
                    </span>
                  </>
                )}
              </button>
            </MoyuTooltip>
            <MoyuTooltip
              label={listenAria}
              side="top"
              delayMs={200}
              disabled={menu === 'listen'}
            >
              <button
                ref={listenBtnRef}
                type="button"
                className={`novel-moyu-stat-pill is-btn novel-moyu-dock-listen${listen.showing ? ' is-live' : ''}`}
                data-composer-stat="listen"
                aria-haspopup="dialog"
                aria-expanded={menu === 'listen'}
                aria-label={listenAria}
                onClick={() => {
                  if (menu === 'listen') {
                    setMenu(null)
                    setListenPanelOpen(false)
                  } else {
                    setMenu('listen')
                  }
                }}
              >
                {listen.showing ? <AudiobookPlayingIcon /> : <AudiobookIcon />}
                {listenHalted !== null && (
                  <span className="novel-moyu-listen-dot is-halted" aria-hidden="true" />
                )}
                {listenLiveSegments && (
                  <>
                    <span className="novel-moyu-stat-label">
                      {miniSegmentLabel(tts, t)}
                    </span>
                    <span className="novel-moyu-stat-sep" aria-hidden="true">·</span>
                    <span className="novel-moyu-stat-secondary">{listenRate}</span>
                  </>
                )}
              </button>
            </MoyuTooltip>
          </div>
        </div>
      </div>
    </div>
  )

  /** 文件坞的 props 面：状态、effect 与 ref 全部留在舞台，坞只负责渲染（见 `MoyuDock`）。 */
  const dockProps: MoyuDockProps = {
    t, title, dockRef, dockFullscreen, dockBounds, dockWidth, dockDragRef, dragDockWidthRef,
    setDragDockWidth, commitDockWidth, setDockFullscreen, setDockOpen, activeDockTab, setActiveDockTab,
    previewTabs, activePreviewNode, openEditorsOpen, setOpenEditorsOpen, closePreviewTab, previewTabNameOf,
    previewTabPathOf, tabIconOf, chaptersOpen, setChaptersOpen, filter, setFilter, hideVisited, setHideVisited,
    searchOpen, setSearchOpen, searchSettingsOpen, setSearchSettingsOpen, setQuickOpen, menu, setMenu, setCtxMenu,
    addTabBtnRef, filesMoreBtnRef, searchSettingsBtnRef, matchCount, narrowStage, filesTreeNode, stripTabsRef,
    stripScrollSides, updateStripScroll, stageWidth,
  }

  return (
    <div
      ref={setStageNode}
      className={[
        'novel-moyu-stage',
        dockOpen ? 'has-dock is-dock-open' : '',
        dockFullscreen ? 'is-dock-fullscreen' : '',
      ].filter(Boolean).join(' ')}
      data-novel-moyu
      role="dialog"
      aria-modal="true"
      aria-label={`${title} · ${t('prefs.readingMode.moyu')}`}
      style={{
        ...(stageRect === null ? {} : {
          left: stageRect.left,
          top: stageRect.top,
          width: stageRect.width,
          height: stageRect.height,
        }),
        // 舞台尚未量到（首帧）且没有记忆宽度时用比例兜底，等实测后换成钳过的像素值。
        '--novel-moyu-dock-w': stageRect === null && savedDockWidth === null
          ? `${MOYU_DOCK_DEFAULT_RATIO * 100}%`
          : `${dockWidth}px`,
      } as CSSProperties}
    >
      <div className="novel-moyu-shell">
        <main className="novel-moyu-main">
          <header className="novel-moyu-header">
            <div className="novel-moyu-header-leading" />
            <div className="novel-moyu-title-row">
              <div className="novel-moyu-title-cluster">
                <nav className="novel-moyu-crumbs" aria-label={t('reader.moyu.sessionHierarchy')}>
                  <button type="button" className="novel-moyu-crumb" onClick={() => scene.exitToShelf()}>{title}</button>
                  <span className="novel-moyu-crumb-sep" aria-hidden="true">/</span>
                  <span className="novel-moyu-crumb is-current">{t('reader.moyu.sessionTitle')}</span>
                </nav>
              </div>
              <div className="novel-moyu-header-utilities">
                <div className="novel-moyu-menu-wrap">
                  <MoyuTooltip label={t('reader.moyu.more')}>
                    <button
                      ref={moreBtnRef}
                      type="button"
                      className="novel-moyu-icon-btn"
                      aria-label={t('reader.moyu.more')}
                      aria-haspopup="menu"
                      aria-expanded={menu === 'more'}
                      onClick={() => setMenu((value) => value === 'more' ? null : 'more')}
                    >
                      <MoreIcon />
                    </button>
                  </MoyuTooltip>
                </div>
              </div>
              <div className="novel-moyu-header-corner">
                {!dockOpen && (
                  <MoyuTooltip label={t('reader.moyu.openSidebar')}>
                    <button
                      type="button"
                      className="novel-moyu-icon-btn"
                      aria-label={t('reader.moyu.openSidebarAria')}
                      onClick={() => setDockOpen(true)}
                    >
                      <PanelIcon mirrored />
                    </button>
                  </MoyuTooltip>
                )}
              </div>
            </div>
            <div className="novel-moyu-tabs-row">
              <div className="novel-moyu-view-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'chat'}
                  className={`novel-moyu-tab${activeTab === 'chat' ? ' is-on' : ''}`}
                  onClick={() => setActiveTab('chat')}
                >
                  <TabLabel label={t('reader.moyu.chatTab')} />
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'trajectory'}
                  className={`novel-moyu-tab${activeTab === 'trajectory' ? ' is-on' : ''}`}
                  onClick={() => setActiveTab('trajectory')}
                >
                  <TabLabel label={t('reader.moyu.trajectoryTab')} />
                </button>
              </div>
              <div className="novel-moyu-menu-wrap">
                <MoyuTooltip label={t('reader.moyu.moreViews')}>
                  <button
                    ref={viewsBtnRef}
                    type="button"
                    className="novel-moyu-tabs-more"
                    aria-label={t('reader.moyu.moreViews')}
                    aria-haspopup="menu"
                    aria-expanded={menu === 'views'}
                    onClick={() => setMenu((value) => value === 'views' ? null : 'views')}
                  >
                    <MoreIcon />
                  </button>
                </MoyuTooltip>
              </div>
            </div>
          </header>

          <div className="novel-moyu-body">
            {activeTab === 'chat' ? (
              <div
                ref={conversationRef}
                className="novel-moyu-scroll"
                data-dialog-initial
                tabIndex={-1}
                onScroll={onConversationScroll}
              >
                <div className="novel-moyu-view-area">
                  <div className="novel-moyu-flow-wrap">
                    <div className="novel-moyu-column">
                      {toc === null ? <div className="novel-moyu-p">{t('reader.tocLoading')}</div> : flowItems}
                      {currentContent !== null && totalChars === 0 && <div className="novel-moyu-p">{t('reader.moyu.empty')}</div>}
                      {state.loadingIdx !== null && <div className="novel-moyu-running">{t('common.loading')}</div>}
                      {phase === 'complete' && <div className="novel-moyu-running">{t('reader.endOfBook')}</div>}
                    </div>
                  </div>
                </div>

                {showToBottom && (
                  <div className="novel-moyu-to-bottom-slot">
                    <MoyuTooltip label={t('reader.moyu.toBottom')} side="top">
                      <button type="button" className="novel-moyu-to-bottom" aria-label={t('reader.moyu.toBottom')} onClick={scrollToBottom}>
                        <ChevronDownIcon />
                      </button>
                    </MoyuTooltip>
                  </div>
                )}

                {composerSeat(false)}
              </div>
            ) : (
              <>
                <MoyuTrajectory
                  turns={trajTurns}
                  selectedKey={trajSelected}
                  query={trajQuery}
                  onQueryChange={setTrajQuery}
                  onSelectKey={setTrajSelected}
                  onOpenInReader={openInReader}
                />
                {composerSeat(true)}
              </>
            )}
          </div>
        </main>

        {dockOpen && <MoyuDock {...dockProps} />}
      </div>

      {overlays}

      {/* 危险访问模式的显式风险确认（与宿主权限 chip 同款闸门）：勾选确认后才落选择。 */}
      {permissionConfirm !== null && (
        <Dialog
          title={permissionConfirm.value === 'auto'
            ? t('reader.moyu.launch.confirmAutoTitle')
            : t('reader.moyu.launch.confirmFullTitle')}
          onClose={() => {
            setPermissionConfirm(null)
            setPermissionAck(false)
          }}
          actions={(
            <>
              <button
                type="button"
                className="novel-btn"
                onClick={() => {
                  setPermissionConfirm(null)
                  setPermissionAck(false)
                }}
              >
                {t('reader.moyu.launch.confirmCancel')}
              </button>
              <button
                type="button"
                className="novel-btn primary"
                disabled={!permissionAck}
                onClick={() => {
                  setPermissionChoice(permissionConfirm.value)
                  setPermissionConfirm(null)
                  setPermissionAck(false)
                }}
              >
                {permissionConfirm.value === 'auto'
                  ? t('reader.moyu.launch.confirmAutoEnable')
                  : t('reader.moyu.launch.confirmFullEnable')}
              </button>
            </>
          )}
        >
          <p className="novel-moyu-confirm-note">
            {permissionConfirm.value === 'auto'
              ? t('reader.moyu.launch.confirmAutoDesc')
              : t('reader.moyu.launch.confirmFullDesc')}
          </p>
          <label className="novel-moyu-confirm-ack">
            <input
              type="checkbox"
              checked={permissionAck}
              onChange={(event) => setPermissionAck(event.target.checked)}
            />
            <span>
              {permissionConfirm.value === 'auto'
                ? t('reader.moyu.launch.confirmAutoAck')
                : t('reader.moyu.launch.confirmFullAck')}
            </span>
          </label>
        </Dialog>
      )}

      <MoyuChapterMenus
        t={t}
        menu={menu}
        setMenu={setMenu}
        chapterBtnRef={chapterBtnRef}
        chapterDetailBtnRef={chapterDetailBtnRef}
        readingStatsBtnRef={readingStatsBtnRef}
        chapterFilter={chapterFilter}
        setChapterFilter={setChapterFilter}
        chapterOptions={chapterOptions}
        chapterActiveSafe={chapterActiveSafe}
        setChapterActive={setChapterActive}
        moveChapterActive={moveChapterActive}
        jump={jump}
        chapterProgressLabel={chapterProgressLabel}
        toc={toc}
        chapterListRef={chapterListRef}
        currentChapter={currentChapter}
        totalChapters={totalChapters}
        dockOpen={dockOpen}
        setDockOpen={setDockOpen}
        setActiveDockTab={setActiveDockTab}
        currentChapterLabel={currentChapterLabel}
        hasChapterText={hasChapterText}
        chapterFraction={chapterFraction}
        currentContent={currentContent}
        chapterChars={chapterChars}
        chapterMinutes={chapterMinutes}
        currentProjection={currentProjection}
        readingSlot={readingSlot}
        remainingMinutes={remainingMinutes}
        bookProgressDetail={bookProgressDetail}
        bookProgress={bookProgress}
        bookChars={bookChars}
        leftChars={leftChars}
        averageChapterChars={averageChapterChars}
      />

      <MoyuListenMenu
        t={t}
        menu={menu}
        setMenu={setMenu}
        listenBtnRef={listenBtnRef}
        listenSettingsBtnRef={listenSettingsBtnRef}
        listen={listen}
        tts={tts}
        bookKey={bookKey}
        currentChapter={currentChapter}
        listenPanelOpen={listenPanelOpen}
        setListenPanelOpen={setListenPanelOpen}
        listenSettingsView={listenSettingsView}
        setListenSettingsView={setListenSettingsView}
        listenSources={listenSources}
        matchedSource={matchedSource}
        displayedEngineId={displayedEngineId}
        displayedEngineLabel={displayedEngineLabel}
        displayedRate={displayedRate}
        displayedTimerChoice={displayedTimerChoice}
        listenTimerChipValue={listenTimerChipValue}
        listenFace={listenFace}
        moyuCastActiveFragment={moyuCastActiveFragment}
        moyuCastCapsule={moyuCastCapsule}
        idleSettingsBinding={idleSettingsBinding}
        idleStartMode={idleStartMode}
        idleStartPosLabel={idleStartPosLabel}
        listenChapterLabel={listenChapterLabel}
        draftRate={draftRate}
        draftTimerChoice={draftTimerChoice}
        setListenDraft={setListenDraft}
        setListenRate={setListenRate}
        setListenTimer={setListenTimer}
        pauseListening={pauseListening}
        refreshListenPlan={refreshListenPlan}
        resumeFollow={resumeFollow}
        playFromReadingPosition={playFromReadingPosition}
        reportTtsError={reportTtsError}
        skipChapter={skipChapter}
        skipParagraph={skipParagraph}
        startMoyuListen={startMoyuListen}
        locateLiveParagraph={locateLiveParagraph}
        toggleListenPlayback={toggleListenPlayback}
        stopListening={stopListening}
      />

      <MoyuChromeMenus
        t={t}
        menu={menu}
        setMenu={setMenu}
        onClose={onClose}
        scene={scene}
        onOpenExport={onOpenExport}
        importNotesCount={importNotesCount}
        listen={listen}
        onListen={onListen}
        startMoyuListen={startMoyuListen}
        prefs={prefs}
        setPref={setPref}
        setActiveTab={setActiveTab}
        hostPort={hostPort}
        workspace={workspace}
        selectWorkspace={selectWorkspace}
        moreBtnRef={moreBtnRef}
        viewsBtnRef={viewsBtnRef}
        workspaceBtnRef={workspaceBtnRef}
        presetBtnRef={presetBtnRef}
        permissionBtnRef={permissionBtnRef}
        searchSettingsBtnRef={searchSettingsBtnRef}
        addTabBtnRef={addTabBtnRef}
        filesMoreBtnRef={filesMoreBtnRef}
        launchCatalog={launchCatalog}
        presetRow={presetRow}
        setPresetChoice={setPresetChoice}
        permissionRow={permissionRow}
        pickPermission={pickPermission}
        searchSettingsOpen={searchSettingsOpen}
        setSearchSettingsOpen={setSearchSettingsOpen}
        searchScope={searchScope}
        setSearchScope={setSearchScope}
        setQuickOpen={setQuickOpen}
        openPreviewTab={openPreviewTab}
        currentChapter={currentChapter}
        toc={toc}
        chaptersOpen={chaptersOpen}
        setChaptersOpen={setChaptersOpen}
        copyPath={copyPath}
        title={title}
        ctxMenu={ctxMenu}
        setCtxMenu={setCtxMenu}
        renderCtx={ctxMenuItems}
      />

      {toast !== null && <div className="novel-moyu-toast" role="status">{toast}</div>}

      <MoyuQuickOpen
        open={quickOpen}
        anchor={quickBox}
        entries={quickEntries}
        onClose={closeQuickOpen}
        onPick={openQuickEntry}
        ignoreRef={addTabBtnRef}
      />
    </div>
  )
}
