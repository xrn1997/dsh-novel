import type { CSSProperties, ReactNode, RefObject } from 'react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useCopy } from '../../copy/index.js'
import type { Translate } from '../../copy/index.js'
import { chapterBodyProjection, copyText, ls } from '../../app/util.js'
import { firstLineOf } from '../../../shared/message.js'
import {
  MOYU_README_NAME,
  MOYU_TICK_CHARS,
  MOYU_TICK_MS,
  chapterFileName,
  extractMoyuTurnBlocks,
  formatMoyuBodyNodes,
  isPinnedToTail,
  moyuChapterPath,
  nextPhase,
} from '../stream.js'
import type { MoyuFormattedParagraph, MoyuTurnBlock, VisibleMoyuBlock } from '../stream.js'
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
  MOYU_DOCK_WIDTH_STEP,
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
  permissionDescription,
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
  openPluginList,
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
import type { MoyuProjectFile, MoyuProjectFileId } from '../project-files.js'
import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession } from '../../reader/reader-session.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import { setPref, useStore } from '../../app/store.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import { MoyuMenu } from './moyu-menu.js'
import { MoyuCommandMenu } from './moyu-command-menu.js'
import { MoyuModelSelect } from './moyu-model-select.js'
import { paragraphSlotOf } from '../../reader/reader-paragraph.js'
import {
  pauseListening,
  playFromReadingPosition,
  refreshListenPlan,
  resumeListening,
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
import { SETTINGS_ICON, TtsSettingsNote, TtsSettingsPanel, TtsSettingsRows, cycleRate, nextTimerChoice } from '../../tts/TtsSettings.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import { TtsCastDrawer } from '../../tts/TtsCastDrawer.js'
import { TtsCastCapsule, activeFragmentOf } from '../../tts/TtsCastCapsule.js'
import { TtsDramaExport } from '../../tts/TtsDramaExport.js'
import { engineTierOf } from '../../tts/cast-tier.js'
import { engineLabelOf, sourceLabel } from '../../tts/engine-rows.js'
import { panelShelf } from '../../shelf/panel-shelf.js'
import { classifyFollow } from '../../tts/follow-controller.js'
import { useTtsSources } from '../../tts/use-tts-sources.js'
import { MoyuPreviewPane, PathLabel } from './moyu-preview.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { useDialogContract } from '../../ui/dialog.js'
import { Dialog } from '../../ui/dialog.js'
import { resourceUrl } from '../../../shared/wire.js'
import type { ChapterContent, LinkRole, ReadingTarget } from '../../../shared/wire.js'
import { MoyuTooltip } from './moyu-tooltip.js'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export type MoyuMenuKey = 'add' | 'more' | 'views' | 'workspace' | 'preset' | 'permission' | 'model' | 'dockAdd' | 'filesMore' | 'chapterList' | 'chapterDetail' | 'readingStats' | 'listen' | null

/** 跟读让位的窄口：状态机住 `tts/follow-controller`，三种阅读方式共用同一枚；
 *  `yielded` = 已让位（播放推进不许再把舞台拉回正在念的章），另两枚是视图唯一要调的动词。 */
export interface MoyuFollowPort {
  readonly yielded: boolean
  readonly takeOver: () => void
  readonly resume: () => void
}

interface MoyuListenDraft {
  engineId?: string
  voice?: string | null
  rate?: number
  volume?: number
  timerChoice?: TimerChoice
  startMode?: 'reading' | 'chapterStart'
  startChapter?: number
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

export interface MoyuStageRect {
  left: number
  top: number
  width: number
  height: number
}

interface TurnProjection {
  blocks: MoyuTurnBlock[]
  lengths: number[]
  paragraphCount: number
  /** 纯正文段字数（不含图片等占位长度），用于状态坞读数与样本统计。 */
  chars: number
  /** 揭示步进总预算（段落字数 + 非段落块占位）。 */
  total: number
  /** 各正文块的起段号（与 `paragraphChars` 同序）：听书段号与章内比例的唯一取数口，别处不重算。 */
  paragraphStarts: number[]
  /** 各正文块的字数（与 `paragraphStarts` 同序，取自 `lengths`）：章内比例按它累计，不再重算 `Array.from(text)`。 */
  paragraphChars: number[]
}

const EMPTY_PROJECTION: TurnProjection = {
  blocks: [], lengths: [], paragraphCount: 0, chars: 0, total: 0, paragraphStarts: [], paragraphChars: [],
}

/** 舞台盒只量插件主内容区（宿主左侧栏与顶栏不归本插件）；测量结果由视图写回行内样式。 */
export function measureMoyuStageRect(root: Element): MoyuStageRect | null {
  const port = root.closest<HTMLElement>('[data-novel-main]')
  if (port === null) return null
  const rect = port.getBoundingClientRect()
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

/** 章尾判据（状态坞读数的第二个「读完」出口）：贴在可视底上、且真的滚过一段。
 *  `scrollTop > 0` 把「短章撑不出滚动」那一档排除在外——那时读者仍在章首，按探针段首报比例
 *  才对，不能因为没得滚就说「本章已读完」。比例合成住 `metrics.ts` 的 `chapterFractionForView`。 */
function isAtMoyuChapterTail(scroller: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return scroller.scrollTop > 0 && isPinnedToTail(scroller)
}

/* ── 键盘层序（D20 / I12 共用一张表）────────────────────────────────────────
   单击 Esc 逐层收起：菜单 → 事件详情浮层 → 文档预览 tab（回「文件」tab）→ 文件搜索
   （先清词、再收框）→ 退舞台。
   双击 Esc＝停止生成（补完当前章）只在流式中认，且不打乱单击层序。 */

export interface MoyuEscState {
  menuOpen: boolean
  quickOpen: boolean
  detailOpen: boolean
  previewOpen: boolean
  searchOpen: boolean
  filter: string
}

/** 舞台的「层源」：Esc 用到的原始开关都在这张表里，派生的 detailOpen / previewOpen 不在调用点手算。 */
export interface MoyuLayerSource {
  menu: MoyuMenuKey
  ctxOpen: boolean
  quickOpen: boolean
  detailSelected: string | null
  activeTab: 'chat' | 'trajectory'
  dockOpen: boolean
  activeDockTab: string
  searchOpen: boolean
  filter: string
}

export function deriveMoyuEscState(source: MoyuLayerSource, composerOpen: boolean): MoyuEscState {
  return {
    menuOpen: source.menu !== null || source.ctxOpen || composerOpen,
    quickOpen: source.quickOpen,
    detailOpen: source.detailSelected !== null && source.activeTab === 'trajectory',
    previewOpen: source.dockOpen && source.activeDockTab !== 'files',
    searchOpen: source.searchOpen,
    filter: source.filter,
  }
}

export type MoyuEscAction = 'menu' | 'quick-open' | 'detail' | 'preview' | 'search-clear' | 'search-close' | 'exit'

export function escLayerOf(state: MoyuEscState): MoyuEscAction {
  if (state.menuOpen) return 'menu'
  if (state.quickOpen) return 'quick-open'
  if (state.detailOpen) return 'detail'
  if (state.previewOpen) return 'preview'
  if (state.searchOpen && state.filter !== '') return 'search-clear'
  if (state.searchOpen) return 'search-close'
  return 'exit'
}

/** 两次独立 Esc 的 500ms 窗口（宿主 stopSequenceMs 缺省）；只在流式中命中。 */
export class EscStopSequence {
  /** 「没有上一次按键」用 -Infinity 表示，不用 0：`0` 是一个合法的单调时钟读数（假定时器、
   *  performance.now 起点），拿它当哨兵会让那一次按键被算成双击的第二次。 */
  private deadline = Number.NEGATIVE_INFINITY

  press(now: number, streaming: boolean): boolean {
    if (!streaming) {
      this.deadline = Number.NEGATIVE_INFINITY
      return false
    }
    const hit = now <= this.deadline
    this.deadline = now + 500
    return hit
  }

  reset(): void {
    this.deadline = Number.NEGATIVE_INFINITY
  }
}

/* ── 计时（宿主 message-chrome `formatRunDuration` 的进位口径）：X 分 X 秒 ── */

interface DurationPart {
  text: string
  numeric: boolean
}

function durationParts(totalSeconds: number, t: Translate): DurationPart[] {
  const total = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  const parts: DurationPart[] = []
  if (hours > 0) parts.push({ text: String(hours), numeric: true }, { text: t('reader.moyu.duration.hour'), numeric: false })
  if (total >= 60) parts.push({ text: String(minutes), numeric: true }, { text: t('reader.moyu.duration.minute'), numeric: false })
  parts.push({ text: String(seconds), numeric: true }, { text: t('reader.moyu.duration.second'), numeric: false })
  return parts
}

function DurationText({ parts, className }: { parts: DurationPart[]; className: string }): ReactNode {
  return (
    <>
      {parts.map((part, index) => (
        <span key={index} className={part.numeric ? className : undefined}>{part.text}</span>
      ))}
    </>
  )
}

/* ── 过程组摘要（宿主 ChatGroupSeat `processTitle` 的口径）：收起＝动词短语连缀，
      运行＝「正在X · 摘要」。 ── */

function processTitleOf(
  kinds: readonly ('think' | 'read' | 'search')[],
  t: Translate,
): string {
  const labels = kinds.slice(0, 3).map((kind) => t(`reader.moyu.step.${kind}.done`))
  const first = labels[0]
  if (first === undefined) return t('reader.moyu.step.think.done')
  const shared = t('reader.moyu.step.sharedPrefix')
  const continuation = (label: string): string =>
    shared !== '' && label.startsWith(shared) ? label.slice(shared.length) : label
  const second = labels[1]
  if (second === undefined) return first
  if (labels.length === 2) return t('reader.moyu.step.joinTwo', { first, second: continuation(second) })
  const title = [first, ...labels.slice(1).map(continuation)].join(t('reader.moyu.step.comma'))
  return kinds.length > 3 ? t('reader.moyu.step.more', { title }) : title
}

/* ── 图标：宿主图标册（product artwork）的真实画法，regular 档 stroke 1。
      发送按宿主输入条的实心笔形内联画法。 ── */

function MoreIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 9C3.55228 9 4 8.55228 4 8C4 7.44772 3.55228 7 3 7C2.44772 7 2 7.44772 2 8C2 8.55228 2.44772 9 3 9Z" />
      <path d="M8 9C8.55228 9 9 8.55228 9 8C9 7.44772 8.55228 7 8 7C7.44772 7 7 7.44772 7 8C7 8.55228 7.44772 9 8 9Z" />
      <path d="M13 9C13.5523 9 14 8.55228 14 8C14 7.44772 13.5523 7 13 7C12.4477 7 12 7.44772 12 8C12 8.55228 12.4477 9 13 9Z" />
    </svg>
  )
}

function CloseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 3.5L12.5 12.5" /><path d="M12.5 3.5L3.5 12.5" />
    </svg>
  )
}

function CloseFillIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="1 1 14 14" aria-hidden="true">
      <path d="M4.35352 3.64648L8 7.29297L11.6465 3.64648L12.3535 4.35352L8.70703 8L12.3535 11.6465L11.6465 12.3535L8 8.70703L4.35352 12.3535L3.64648 11.6465L7.29297 8L3.64648 4.35352L4.35352 3.64648Z" />
    </svg>
  )
}

function SearchIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.58727 11.8586C9.55061 11.8586 11.9529 9.45637 11.9529 6.49304C11.9529 3.5297 9.55061 1.12744 6.58727 1.12744C3.62394 1.12744 1.22168 3.5297 1.22168 6.49304C1.22168 9.45637 3.62394 11.8586 6.58727 11.8586Z" />
      <path d="M10.2991 10.3933L14.7783 14.8725" />
    </svg>
  )
}

function RefreshIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1" />
      <path d="M14.4999 1.5V5.1H10.8999" />
    </svg>
  )
}

function EyeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.5 8C3.36 4.41 5.52 2.63 8 2.63C10.48 2.63 12.64 4.41 14.5 8C12.64 11.59 10.48 13.37 8 13.37C5.52 13.37 3.36 11.59 1.5 8Z" />
      <circle cx="8" cy="8" r="2.25" />
    </svg>
  )
}

function EyeOffIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.25 2.25L13.75 13.75" />
      <path d="M6.35 3.03C6.88 2.76 7.42 2.63 8 2.63C10.48 2.63 12.64 4.41 14.5 8C13.75 9.48 12.95 10.6 12.08 11.36" />
      <path d="M10.28 12.81C9.54 13.19 8.78 13.37 8 13.37C5.52 13.37 3.36 11.59 1.5 8C2.26 6.49 3.08 5.36 3.97 4.6" />
      <path d="M6.55 6.55A2.05 2.05 0 0 0 9.45 9.45" />
    </svg>
  )
}

/** 宿主 sidebar-right ExpandButton 的画法：左栏面板图标镜像。 */
function PanelIcon({ mirrored = false }: { mirrored?: boolean }): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" style={mirrored ? { transform: 'scaleX(-1)' } : undefined}>
      <path d="M13.5 1.5H2.5C1.94772 1.5 1.5 1.94772 1.5 2.5V13.5C1.5 14.0523 1.94772 14.5 2.5 14.5H13.5C14.0523 14.5 14.5 14.0523 14.5 13.5V2.5C14.5 1.94772 14.0523 1.5 13.5 1.5Z" />
      <path d="M5.5 1.5V14.5" />
    </svg>
  )
}

/** 「浏览更多插件」的 pinwheel 线稿（宿主 PluginPinwheelOutline 的替代画法）。 */
function PinwheelIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="1.4" />
      <path d="M8 6.6C8 4.4 8.9 2.2 10.6 1.6C11.3 3.5 10.6 5.6 8 6.6Z" />
      <path d="M9.4 8C11.6 8 13.8 7.1 14.4 5.4C12.5 4.7 10.4 5.4 9.4 8Z" />
      <path d="M8 9.4C8 11.6 7.1 13.8 5.4 14.4C4.7 12.5 5.4 10.4 8 9.4Z" />
      <path d="M6.6 8C4.4 8 2.2 8.9 1.6 10.6C3.5 11.3 5.6 10.6 6.6 8Z" />
    </svg>
  )
}

/** 宿主文件树文件夹图标（artwork.ts folder-open / 折叠线稿）。 */
function FolderIcon({ open }: { open: boolean }): ReactNode {
  return open
    ? (
      <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
        <path
          opacity="0.16"
          d="M12.9999 5.59641H4.03425C3.54167 5.59641 3.12257 5.95532 3.04628 6.44201L2.09427 12.5142C1.99923 13.1204 2.46787 13.668 3.08152 13.668H12.9999C13.5521 13.668 13.9999 13.2203 13.9999 12.668V6.59641C13.9999 6.04412 13.5521 5.59641 12.9999 5.59641Z"
        />
        <path d="M1.32929 14.0419C1.1684 13.6213 1.07727 12.9317 1.24554 12.1602L2.54822 6.18792C2.69973 5.49326 3.31478 4.99805 4.02576 4.99805H12.9999C13.8351 4.99812 14.5119 5.67498 14.512 6.51019V12.6684C14.512 13.5037 13.8352 14.1815 12.9999 14.1816H1.59496C1.47709 14.1816 1.37144 14.1519 1.32929 14.0419ZM12.9999 13.1816C13.2836 13.1815 13.512 12.9522 13.512 12.6684V6.51019C13.5119 6.22645 13.2836 5.99812 12.9999 5.99805H4.02576C3.78481 5.99805 3.57678 6.16601 3.52527 6.40179L2.22253 12.3741C2.12926 12.8017 2.16207 13.063 2.18976 13.1816H12.9999Z" />
        <path d="M3.15364 1.32715H5.70268C6.02899 1.32719 6.34581 1.43425 6.60544 1.63184L8.04057 2.72461C8.12286 2.78717 8.22325 2.82129 8.3267 2.82129H12.6333C13.4618 2.82136 14.1333 3.49283 14.1333 4.32129V5.49805H13.1333V4.32129C13.1333 4.04529 12.9093 3.82136 12.6333 3.82129H8.3267C8.00674 3.82129 7.6961 3.71588 7.44144 3.52246L6.00626 2.42969C5.91889 2.36325 5.81244 2.32719 5.70268 2.32715H3.15364C2.80151 2.32724 2.51594 2.61269 2.51586 2.96484V10.6774L1.5159 14.0846C1.5159 14.0846 1.5159 13.4622 1.5159 12.4622V2.96484C1.51598 2.06057 2.24938 1.32724 3.15364 1.32715Z" />
      </svg>
    )
    : (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M1.50439 3.11059C1.50439 2.55831 1.95211 2.1106 2.50439 2.1106H5.43389C5.67773 2.1106 5.91318 2.19969 6.09593 2.36113L7.71649 3.79265C7.89924 3.95409 8.1347 4.04319 8.3785 4.04319H13.4958C14.0481 4.04319 14.4958 4.4909 14.4958 5.04319V12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894H2.50439C1.95211 13.8894 1.50439 13.4417 1.50439 12.8894V4.04319V3.11059Z" />
        <path d="M3.63501 7.66614H12.3647" />
      </svg>
    )
}

/** 宿主 FileTypeIcon kind="folder" 实心琥珀色文件夹牌（标签条「文件」chip 用）。 */
function FolderSheetIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 28 28" aria-hidden="true">
      <path d="M2.80078 10.2112C2.80078 9.52802 2.80078 9.18642 2.85314 8.866C2.98648 8.05 3.36942 7.29538 3.94925 6.70595C4.17694 6.4745 4.45264 6.2728 5.00404 5.86939C5.29197 5.65874 5.43594 5.55342 5.58711 5.46632C5.97089 5.24521 6.39638 5.10618 6.83667 5.05803C7.01011 5.03906 7.18849 5.03906 7.54524 5.03906H11.6543C12.4669 5.03906 12.8732 5.03906 13.2599 5.13697C13.3882 5.16945 13.5143 5.20986 13.6375 5.25795C14.0091 5.40294 14.3398 5.63902 15.0012 6.1112L16.2632 7.01224C16.5526 7.21881 16.6972 7.3221 16.8598 7.38553C16.9137 7.40657 16.9689 7.42425 17.025 7.43846C17.1942 7.4813 17.372 7.4813 17.7275 7.4813H19.8008C22.0506 7.4813 23.1755 7.4813 23.9641 8.05425C24.2188 8.23928 24.4428 8.46326 24.6278 8.71794C25.2008 9.50654 25.2008 10.6315 25.2008 12.8813V18.7283C25.2008 20.9781 25.2008 22.1031 24.6278 22.8917C24.4428 23.1463 24.2188 23.3703 23.9641 23.5554C23.1755 24.1283 22.0506 24.1283 19.8008 24.1283H8.20077C5.95094 24.1283 4.82602 24.1283 4.03743 23.5554C3.78274 23.3703 3.55877 23.1463 3.37373 22.8917C2.80078 22.1031 2.80078 20.9781 2.80078 18.7283V10.2112Z" />
      <path
        d="M6.31445 13.0693H21.6893"
        fill="none"
        stroke="var(--novel-static-white)"
        strokeWidth="2.38"
        strokeLinecap="round"
        transform="translate(14 13.0693) scale(1.12) translate(-14 -13.0693)"
      />
    </svg>
  )
}

/** 宿主 FileTypeIcon kind="markdown" 实心蓝折页文件牌 + 白 MD 字。 */
function MdSheetIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 28 28" aria-hidden="true">
      <path d="M8.48924 28H19.5108C21.6479 28 22.7165 28 23.5594 27.6509C24.6833 27.1853 25.5762 26.2924 26.0417 25.1685C26.3909 24.3256 26.3909 23.257 26.3909 21.1199V8.79443C26.3909 8.32877 26.3909 8.09593 26.3471 7.87507C26.2887 7.58058 26.173 7.30042 26.0067 7.05048C25.882 6.86303 25.7177 6.69799 25.3893 6.36792L20.0611 1.01354C19.7304 0.681235 19.5651 0.515081 19.3769 0.38885C19.126 0.220541 18.8443 0.103463 18.5481 0.0443412C18.3259 0 18.0915 0 17.6226 0H8.48924C6.35209 0 5.28351 0 4.4406 0.349145C3.31672 0.814671 2.4238 1.70759 1.95828 2.83147C1.60913 3.67438 1.60913 4.74296 1.60913 6.88011V21.1199C1.60913 23.257 1.60913 24.3256 1.95828 25.1685C2.4238 26.2924 3.31672 27.1853 4.4406 27.6509C5.28351 28 6.35209 28 8.48924 28Z" />
      <path
        d="M26.3909 7.37445L19.0525 0V3.77445C19.0525 4.89271 19.0525 5.45184 19.2352 5.89289C19.4788 6.48096 19.946 6.94818 20.5341 7.19176C20.9751 7.37445 21.5342 7.37445 22.6525 7.37445H26.3909Z"
        fill="var(--novel-static-white)"
        fillOpacity="0.7"
      />
      <path
        d="M8.7588 19.5V14.6H9.8998L11.9298 17.932H11.3278L13.3018 14.6H14.4428L14.4568 19.5H13.1828L13.1688 16.539H13.3858L11.9088 19.017H11.2928L9.7738 16.539H10.0398V19.5H8.7588ZM15.4375 19.5V14.6H17.7545C18.2958 14.6 18.7718 14.7003 19.1825 14.901C19.5932 15.1017 19.9128 15.384 20.1415 15.748C20.3748 16.112 20.4915 16.546 20.4915 17.05C20.4915 17.5493 20.3748 17.9833 20.1415 18.352C19.9128 18.716 19.5932 18.9983 19.1825 19.199C18.7718 19.3997 18.2958 19.5 17.7545 19.5H15.4375ZM16.8235 18.394H17.6985C17.9785 18.394 18.2212 18.3427 18.4265 18.24C18.6365 18.1327 18.7998 17.9787 18.9165 17.778C19.0332 17.5727 19.0915 17.33 19.0915 17.05C19.0915 16.7653 19.0332 16.5227 18.9165 16.322C18.7998 16.1213 18.6365 15.9697 18.4265 15.867C18.2212 15.7597 17.9785 15.706 17.6985 15.706H16.8235V18.394Z"
        fill="var(--novel-static-white)"
        transform="translate(14 16) scale(1.22) translate(-14 -16)"
      />
    </svg>
  )
}

/** 宿主 CodeFileIcon type="typescript" 实心蓝圆角方块 + 白 TS 标记。 */
function TsBadgeIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="1" y="1" width="18" height="18" rx="4" fill="var(--novel-file-ts)" />
      <path
        fill="var(--novel-static-white)"
        d="M5.4 9.7H8.1V15.4H9.6V9.7H12.3V8.4H5.4V9.7ZM12.8 14.3C13.3 15 14.1 15.5 15.1 15.5C16.5 15.5 17.4 14.7 17.4 13.5C17.4 12.4 16.7 11.9 15.4 11.4C14.5 11.1 14.1 10.9 14.1 10.4C14.1 9.9 14.5 9.6 15.1 9.6C15.7 9.6 16.1 9.8 16.4 10.2L17.3 9.3C16.8 8.7 16 8.3 15.1 8.3C13.7 8.3 12.7 9.1 12.7 10.4C12.7 11.5 13.4 12 14.7 12.5C15.6 12.8 16 13 16 13.5C16 14 15.6 14.3 15 14.3C14.3 14.3 13.8 13.9 13.5 13.4L12.8 14.3Z"
      />
    </svg>
  )
}

/** 布景文件里 JSON 的实心琥珀牌：圆角方块 + 白 `{}` 笔画。 */
function JsonFileIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="1" y="1" width="18" height="18" rx="4" fill="var(--novel-file-folder)" />
      <path
        d="M8.2 6.1C7.15 6.1 6.6 6.65 6.6 7.7V8.45C6.6 9.15 6.25 9.5 5.6 9.6C6.25 9.7 6.6 10.05 6.6 10.75V11.5C6.6 12.55 7.15 13.1 8.2 13.1M11.8 6.1C12.85 6.1 13.4 6.65 13.4 7.7V8.45C13.4 9.15 13.75 9.5 14.4 9.6C13.75 9.7 13.4 10.05 13.4 10.75V11.5C13.4 12.55 12.85 13.1 11.8 13.1"
        fill="none"
        stroke="var(--novel-static-white)"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** 布景文件里 .gitignore 的分支线稿（颜色随 `.is-git` 走）。 */
function GitFileIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="4" cy="3" r="1.6" />
      <circle cx="4" cy="13" r="1.6" />
      <circle cx="12" cy="6" r="1.6" />
      <path d="M4 4.6V11.4" />
      <path d="M12 7.6C12 10 9.8 11 7.2 11.6" />
    </svg>
  )
}

/** 文件头的「全部折叠」线稿（上下两枚箭头收向中线的口径）。 */
function CollapseAllIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M5.5 2.5L8 5L10.5 2.5" />
      <path d="M5.5 13.5L8 11L10.5 13.5" />
      <path d="M3 8H13" />
    </svg>
  )
}

function ProjectFileIcon({ file }: { file: MoyuProjectFile }): ReactNode {
  if (file.icon === 'md') return <MdSheetIcon />
  if (file.icon === 'git') return <GitFileIcon />
  return <JsonFileIcon />
}

function PlusIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" strokeWidth="1.3" vectorEffect="non-scaling-stroke" aria-hidden="true">
      <path d="M8 2V14" /><path d="M2 8H14" />
    </svg>
  )
}

/** 宿主输入条的实心粗箭（发送）。 */
function SendIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" />
    </svg>
  )
}

function ChevronDownIcon({ up = false }: { up?: boolean }): ReactNode {
  return up
    ? (
      <svg viewBox="1 1 14 14" aria-hidden="true">
        <path d="M12 10L8.70711 6.70711C8.31658 6.31658 7.68342 6.31658 7.29289 6.70711L4 10" />
      </svg>
    )
    : (
      <svg viewBox="1 1 14 14" aria-hidden="true">
        <path d="M4 6L7.29289 9.29289C7.68342 9.68342 8.31658 9.68342 8.70711 9.29289L12 6" />
      </svg>
    )
}

function ChevronLeftIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M10 4L6.70711 7.29289C6.31658 7.68342 6.31658 8.31658 6.70711 8.70711L10 12" />
    </svg>
  )
}

function ChevronRightIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 12L9.29289 8.70711C9.68342 8.31658 9.68342 7.68342 9.29289 7.29289L6 4" />
    </svg>
  )
}

/** 发射台三控件的字形（宿主新会话输入框同款位置的本地画法，不引宿主图标包）。 */
function PresetIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.75L9.7 6.3L14.25 8L9.7 9.7L8 14.25L6.3 9.7L1.75 8L6.3 6.3Z" />
    </svg>
  )
}

function ShieldIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.75L13.25 3.6V7.8C13.25 10.95 11.15 13.3 8 14.25C4.85 13.3 2.75 10.95 2.75 7.8V3.6Z" />
      <path d="M5.6 7.9L7.3 9.6L10.4 6.4" />
    </svg>
  )
}

function PermissionModeIcon({ value }: { value: string }): ReactNode {
  if (value === 'read-only') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <rect x="3" y="7" width="10" height="7" rx="1.5" />
        <path d="M5.25 7V4.75C5.25 3.23 6.48 2 8 2C9.52 2 10.75 3.23 10.75 4.75V7" />
      </svg>
    )
  }
  if (value === 'workspace-write') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2 3.75C2 3.2 2.45 2.75 3 2.75H6.1L7.45 4.1H13C13.55 4.1 14 4.55 14 5.1V12.25C14 12.8 13.55 13.25 13 13.25H3C2.45 13.25 2 12.8 2 12.25V3.75Z" />
        <path d="M6.4 8.75L7.65 10L10.2 7.25" />
      </svg>
    )
  }
  if (value === 'auto') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.25L9.35 6.1L13.25 7.5L9.35 8.85L8 12.75L6.65 8.85L2.75 7.5L6.65 6.1Z" />
        <path d="M12.5 2.5V4.5M11.5 3.5H13.5" />
      </svg>
    )
  }
  return <ShieldIcon />
}

function PlanOutlineIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 6H10.5M5.5 8.75H10.5M5.5 11.5H8.5" />
    </svg>
  )
}

function CloseCircleIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.5C4.41 1.5 1.5 4.41 1.5 8C1.5 11.59 4.41 14.5 8 14.5C11.59 14.5 14.5 11.59 14.5 8C14.5 4.41 11.59 1.5 8 1.5ZM10.85 5.85L8.71 8L10.85 10.15L10.15 10.85L8 8.71L5.85 10.85L5.15 10.15L7.29 8L5.15 5.85L5.85 5.15L8 7.29L10.15 5.15L10.85 5.85Z" />
    </svg>
  )
}

function BookQuoteIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 3.25C2.5 2.56 3.06 2 3.75 2H11.25C11.94 2 12.5 2.56 12.5 3.25V13.75L7.5 10.9L2.5 13.75V3.25Z" />
    </svg>
  )
}

function AttachmentFileIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M9.5 1.75H4C3.31 1.75 2.75 2.31 2.75 3V13C2.75 13.69 3.31 14.25 4 14.25H12C12.69 14.25 13.25 13.69 13.25 13V5.5L9.5 1.75Z" />
      <path d="M9.5 1.75V5.5H13.25" />
    </svg>
  )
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

/** 运行鲸（宿主 RunningWhaleTail 的静帧画法，仅用于 RunningStatus）。 */
function WhaleIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65C8.45 8.94 8.88 8.43 9.6 8.43C11.285 8.43 12.106 8.281 12.685 8.104C13.71 7.791 14.585 6.768 15.055 5.945C15.137 5.803 14.99 5.641 14.829 5.671C13.829 5.86 12.828 5.376 11.827 4.978C10.659 4.514 9.491 4.707 8.935 4.876C8.805 4.915 8.658 4.819 8.636 4.686C8.468 3.643 7.405 2.615 5.498 2.238C4.54 2.048 3.748 1.574 3.347 1.202C3.252 1.113 3.088 1.125 3.03 1.242C2.628 2.059 2.168 3.82 5.248 6.115C5.82 6.494 6.31 6.785 6.574 7.637C6.72 8.104 6.157 9.168 6.061 9.368C5.157 11.27 5.089 12.19 4.926 13.742" />
    </svg>
  )
}

function CopyIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.52075" y="4.07373" width="10.3932" height="10.3932" rx="2" />
      <path d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z" />
    </svg>
  )
}

function CheckIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" />
    </svg>
  )
}

function ForkIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M1.01503 8.0001L5.6964 8.0001C6.41913 8.0001 6.78049 8.0001 7.12115 7.91951C7.4232 7.84804 7.71233 7.73014 7.97821 7.57C8.27809 7.38939 8.5364 7.13669 9.05303 6.63129L11.3281 4.40564" />
      <path d="M1.01221 7.9999L5.6964 7.9999C6.41913 7.9999 6.78049 7.9999 7.12115 8.08049C7.4232 8.15196 7.71233 8.26986 7.97821 8.43C8.27809 8.61061 8.5364 8.86331 9.05303 9.36871L11.3281 11.5944" />
      <circle cx="12.4502" cy="3.3079" r="1.56962" />
      <circle cx="12.4502" cy="12.6921" r="1.56962" />
    </svg>
  )
}

/** 状态坞的仪表图标（宿主图标册 gauge-outline 的真画法）。 */
function GaugeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.4041 13.096C2.49514 12.187 1.87614 11.0288 1.62537 9.76798C1.37459 8.50716 1.50331 7.20028 1.99525 6.01261C2.48719 4.82494 3.32025 3.80981 4.3891 3.09557C5.45795 2.38134 6.71458 2.00008 8.0001 2C9.28563 2.00008 10.5423 2.38134 11.6111 3.09557C12.68 3.80981 13.513 4.82494 14.005 6.01261C14.4969 7.20028 14.6256 8.50716 14.3748 9.76798C14.1241 11.0288 13.5051 12.187 12.5961 13.096" />
      <path d="M8 8.49994L11.6114 4.88855" />
      <path d="M8 9.75C8.69036 9.75 9.25 9.19036 9.25 8.5C9.25 7.80964 8.69036 7.25 8 7.25C7.30964 7.25 6.75 7.80964 6.75 8.5C6.75 9.19036 7.30964 9.75 8 9.75Z" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** UsagePill 的数据库图标（宿主图标册 database-outline 的真画法）。 */
function DatabaseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13.1967 5.1869C13.7232 4.77378 14.0003 4.30517 14.0001 3.82819C14.0003 3.3512 13.7232 2.88259 13.1967 2.46947C12.6702 2.05635 11.9128 1.71328 11.0006 1.47475C10.0885 1.23621 9.05371 1.11062 8.00039 1.1106C6.94707 1.11057 5.9123 1.23612 5.00009 1.47461C4.08742 1.71301 3.32948 2.05604 2.80249 2.46919C2.2755 2.88235 1.99805 3.35106 1.99805 3.82819C1.99805 4.30531 2.2755 4.77402 2.80249 5.18718C3.32948 5.60033 4.08742 5.94336 5.00009 6.18176C5.9123 6.42025 6.94707 6.5458 8.00039 6.54578C9.05371 6.54575 10.0885 6.42016 11.0006 6.18163C11.9128 5.94309 12.6702 5.60002 13.1967 5.1869Z" />
      <path d="M2 3.80371V11.7848" />
      <path d="M14 3.80371V11.7848" />
      <path d="M2 7.81396C2 8.60524 2.63214 9.36411 3.75736 9.92363C4.88258 10.4832 6.4087 10.7975 8 10.7975C9.5913 10.7975 11.1174 10.4832 12.2426 9.92363C13.3679 9.36411 14 8.60524 14 7.81396" />
      <path d="M2 11.7847C2 12.6081 2.63214 13.3977 3.75736 13.98C4.88258 14.5622 6.4087 14.8893 8 14.8893C9.5913 14.8893 11.1174 14.5622 12.2426 13.98C13.3679 13.3977 14 12.6081 14 11.7847" />
    </svg>
  )
}

function ThinkIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M10.2854 5.71481C12.9673 8.39663 14.1182 11.5938 12.8562 12.8559C11.5942 14.1179 8.39706 12.9669 5.71518 10.2851C3.03333 7.60323 1.88236 4.40608 3.14441 3.14403C4.40644 1.882 7.6036 3.03297 10.2854 5.71481Z" />
      <path d="M10.2854 10.2851C7.6036 12.9669 4.40644 14.1179 3.14441 12.8559C1.88236 11.5938 3.03333 8.39663 5.71518 5.71481C8.39706 3.03297 11.5942 1.882 12.8562 3.14403C14.1182 4.40608 12.9673 7.60323 10.2854 10.2851Z" />
      <path d="M8.86291 8.0002C8.86291 8.47549 8.47762 8.86087 8.00224 8.86087C7.52694 8.86087 7.1416 8.47549 7.1416 8.0002C7.1416 7.52485 7.52694 7.13953 8.00224 7.13953C8.47762 7.13953 8.86291 7.52485 8.86291 8.0002Z" />
    </svg>
  )
}

/** 宿主图标册 browse-outline 的真画法（读文件工具行与过程组运行头共用）。 */
function BrowseIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.9375 5.90295H11.0625" />
      <path d="M4.9375 9.02991H8.27841" />
      <path
        className="novel-moyu-svg-fill"
        d="M12.5 1.32617C13.3039 1.32617 14 1.95171 14 2.77637V13.2246C13.9996 14.0489 13.3036 14.6738 12.5 14.6738H3.5C2.69637 14.6738 2.00042 14.0489 2 13.2246V2.77637C2 1.95171 2.69613 1.32617 3.5 1.32617H12.5ZM3.5 2.32617C3.1993 2.32617 3 2.55186 3 2.77637V13.2246C3.00044 13.4489 3.19963 13.6738 3.5 13.6738H12.5C12.8004 13.6738 12.9996 13.4489 13 13.2246V2.77637C13 2.55186 12.8007 2.32617 12.5 2.32617H3.5Z"
      />
    </svg>
  )
}

/** 宿主图标册 sliders-two-outline 的真画法（设置菜单）。 */
function SlidersIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.3 5h5.85M12.05 5h1.65" />
      <circle cx="9.95" cy="5" r="1.45" />
      <path d="M2.3 11h1.65M7.85 11h5.85" />
      <circle cx="5.75" cy="11" r="1.45" />
    </svg>
  )
}

/** 宿主图标册 download-outline 的真画法（regular 档 stroke 1）。 */
function DownloadIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.95317V10.0469" />
      <path d="M4.25 6.29688L8 10.0469L11.75 6.29688" />
      <path d="M1.5 10.0469V13.158C1.5 13.3937 1.60536 13.6198 1.79289 13.7865C1.98043 13.9532 2.23478 14.0469 2.5 14.0469H13.5C13.7652 14.0469 14.0196 13.9532 14.2071 13.7865C14.3946 13.6198 14.5 13.3937 14.5 13.158V10.0469" />
    </svg>
  )
}

/** 宿主图标册 info-outline 的真画法（整枚实心面，走 fill 档）。 */
function InfoIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 14 14" aria-hidden="true">
      <path d="M12.5757 7.00012C12.5757 3.92085 10.0794 1.42463 7.00012 1.42456C3.9208 1.42456 1.42456 3.9208 1.42456 7.00012C1.42463 10.0794 3.92085 12.5757 7.00012 12.5757C10.0793 12.5756 12.5756 10.0793 12.5757 7.00012ZM13.8002 7.00012C13.8001 10.7559 10.7559 13.8001 7.00012 13.8002C3.2443 13.8002 0.199291 10.7559 0.199219 7.00012C0.199219 3.24426 3.24426 0.199219 7.00012 0.199219C10.7559 0.199291 13.8002 3.2443 13.8002 7.00012Z" />
      <path d="M7.6127 3.18921V4.55986H6.38735V3.18921H7.6127Z" />
      <path d="M7.6127 5.68921V10.8109H6.38735V5.68921H7.6127Z" />
    </svg>
  )
}

/** 听书格待机图标：耳机 + 中间翻开的书（24 网格；dock 里按 15px 渲染，描边随 currentColor）。 */
function AudiobookIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4.25 12.5V11.5C4.25 7.21979 7.71979 3.75 12 3.75C16.2802 3.75 19.75 7.21979 19.75 11.5V12.5" strokeWidth="1.55" />
      <rect x="2.75" y="12" width="3.5" height="6.25" rx="1.75" strokeWidth="1.55" />
      <rect x="17.75" y="12" width="3.5" height="6.25" rx="1.75" strokeWidth="1.55" />
      <path d="M8.5 13.4C9.65 12.75 10.85 12.9 12 13.7C13.15 12.9 14.35 12.75 15.5 13.4V19.3C14.35 18.7 13.15 18.85 12 19.65C10.85 18.85 9.65 18.7 8.5 19.3V13.4Z" strokeWidth="1.4" />
      <path d="M12 13.7V19.65" strokeWidth="1.35" />
    </svg>
  )
}

/** 听书格在听图标：耳机 + 实心声波柱（同网格，实心耳罩反白）。 */
function AudiobookPlayingIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4.25 12.5V11.5C4.25 7.21979 7.71979 3.75 12 3.75C16.2802 3.75 19.75 7.21979 19.75 11.5V12.5" strokeWidth="1.6" />
      <rect x="2.75" y="12" width="3.5" height="6.25" rx="1.75" fill="currentColor" stroke="none" />
      <rect x="17.75" y="12" width="3.5" height="6.25" rx="1.75" fill="currentColor" stroke="none" />
      <path d="M9.25 14.25V17.75" strokeWidth="1.6" />
      <path d="M12 12V19" strokeWidth="1.6" />
      <path d="M14.75 14.25V17.75" strokeWidth="1.6" />
    </svg>
  )
}

/** 全屏切换（宿主 SidebarRight FullscreenGlyph / ExitFullscreenGlyph 的原样画法）。 */
function FullscreenIcon({ exit }: { exit: boolean }): ReactNode {
  return exit
    ? (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M9 2.5V6C9 6.26522 9.10536 6.51957 9.29289 6.70711C9.48043 6.89464 9.73478 7 10 7H13.5" />
        <path d="M7 13.5V10C7 9.73478 6.89464 9.48043 6.70711 9.29289C6.51957 9.10536 6.26522 9 6 9H2.5" />
      </svg>
    )
    : (
      <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.33203 10.4054V13.1681C2.33229 13.444 2.55605 13.6681 2.83203 13.6681H5.49512V14.6681H2.83203C2.00376 14.6681 1.33229 13.9963 1.33203 13.1681V10.4054H2.33203ZM14.6689 13.1681C14.6687 13.996 13.9968 14.6676 13.1689 14.6681H10.4951V13.6681H13.1689C13.4445 13.6676 13.6687 13.4437 13.6689 13.1681V10.4054H14.6689V13.1681ZM13.1689 1.33118C13.9969 1.33163 14.6688 2.00315 14.6689 2.83118V5.4054H13.6689V2.83118C13.6688 2.55544 13.4446 2.33162 13.1689 2.33118H10.4951V1.33118H13.1689ZM5.49512 2.33118H2.83203C2.55598 2.33118 2.33218 2.55516 2.33203 2.83118V5.4054H1.33203V2.83118C1.33218 2.00288 1.55598 1.33118 2.83203 1.33118H5.49512Z" />
      </svg>
    )
}

/** 全书进度环（宿主统计坞那枚圆环的真画法，只换含义：占用率改成全书位置）。 */
function BookProgressRing({ pct }: { pct: number }): ReactNode {
  const circumference = 2 * Math.PI * 5.5
  const offset = circumference * (1 - Math.min(100, Math.max(0, pct)) / 100)
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <circle className="novel-moyu-progress-track" cx="7" cy="7" r="5.5" />
      <circle
        className="novel-moyu-progress-fill"
        cx="7"
        cy="7"
        r="5.5"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 7 7)"
      />
    </svg>
  )
}

function MoyuIllustration({ block, bookKey, t }: {
  block: Extract<MoyuTurnBlock, { kind: 'image' }>
  bookKey: string
  t: Translate
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const name = block.alt === '' ? block.resourceId : block.alt
  return (
    <div className="novel-moyu-illust-wrap">
      <button
        type="button"
        className="novel-moyu-illust-card"
        aria-expanded={open}
        aria-label={t('reader.moyu.image.folded', { name: block.resourceId })}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">📎</span>
        <span className="novel-moyu-illust-name">{name}</span>
        <span className="novel-moyu-illust-meta">
          {t('reader.moyu.image.meta', { w: block.width, h: block.height })}
          {' · '}
          {open ? t('reader.moyu.image.collapse') : t('reader.moyu.image.expand')}
        </span>
      </button>
      {open && (
        <div className="novel-moyu-illust-preview">
          {failed
            ? <span role="img" aria-label={t('reader.moyu.image.failed')}>{t('reader.moyu.image.failed')}</span>
            : <img src={resourceUrl(bookKey, block.resourceId)} alt={block.alt} onError={() => setFailed(true)} />}
          <div className="novel-moyu-illust-foot">
            <span>{block.alt}</span>
            <button type="button" className="novel-moyu-mini-btn" onClick={() => setOpen(false)}>
              {t('reader.moyu.image.collapse')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 复制动作（宿主 MessageIconActions 反馈口径：点后换对勾 + tooltip「复制成功」）。 */
function CopyActionButton({ label, copiedLabel, onCopy, className }: {
  label: string
  copiedLabel: string
  onCopy: () => Promise<boolean>
  className: string
}): ReactNode {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <MoyuTooltip label={copied ? copiedLabel : label}>
      <button
        type="button"
        className={className}
        aria-label={copied ? copiedLabel : label}
        onClick={() => { void onCopy().then((ok) => { if (ok) setCopied(true) }) }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
    </MoyuTooltip>
  )
}

/** 过程披露行（宿主 ReasoningRow / ToolRow 的 24px 边框无线稿）。
 *  摘要带 fileLink（独立可点件）时外层只能是容器：交互控件互套既违反 DOM 内容模型，
 *  也让屏幕阅读器把两个动作读成一枚按钮。 */
function ProcessRow({ icon, title, summary, streaming = false, expandable = false, expanded = false, onToggle, onActivate, body, summaryAction, result }: {
  icon: ReactNode
  title: string
  summary: string
  streaming?: boolean
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  onActivate?: () => void
  body?: string
  /** 摘要走宿主 fileLink 形态（虚线下划线、独立按钮）；缺省即纯文本。 */
  summaryAction?: { label: string; onClick: () => void }
  /** 工具结果卡（整行点击展开/收起）。 */
  result?: ReactNode
}): ReactNode {
  const interactive = expandable || result !== undefined || onActivate !== undefined
  const activate = result !== undefined ? onToggle : expandable ? onToggle : onActivate
  const expandedAttr = expandable || result !== undefined ? expanded : undefined
  const leading = (
    <span className="novel-moyu-disclosure-leading">
      {expandable || result !== undefined ? (
        <>
          <span className="novel-moyu-disclosure-icon">{icon}</span>
          <span className="novel-moyu-disclosure-chevron"><ChevronDownIcon up={expanded} /></span>
        </>
      ) : icon}
    </span>
  )
  const titleNode = (
    <span
      className={streaming ? 'novel-moyu-disclosure-title novel-moyu-shimmer' : 'novel-moyu-disclosure-title'}
      data-active={streaming ? 'true' : 'false'}
    >
      {title}
    </span>
  )
  const summaryNode = summary === '' && summaryAction === undefined ? null : (
    <>
      <span className="novel-moyu-disclosure-sep" aria-hidden="true" />
      {summaryAction === undefined ? (
        <span
          className={`novel-moyu-disclosure-summary${streaming ? ' is-streaming' : ''}${streaming ? ' novel-moyu-shimmer' : ''}`}
          data-active={streaming ? 'true' : 'false'}
        >
          {summary}
        </span>
      ) : (
        <span className={`novel-moyu-disclosure-summary${streaming ? ' is-streaming' : ''}`}>
          <button type="button" className="novel-moyu-file-link" onClick={summaryAction.onClick}>
            {summaryAction.label}
          </button>
        </span>
      )}
    </>
  )
  return (
    <div className="novel-moyu-disclosure" data-open={expanded && (result !== undefined || body !== undefined) ? '' : undefined}>
      {summaryAction !== undefined || !interactive ? (
        <div className="novel-moyu-disclosure-line" data-expandable={summaryAction !== undefined ? 'true' : 'false'} data-expanded={expanded ? 'true' : 'false'}>
          {interactive ? (
            <button
              type="button"
              className="novel-moyu-disclosure-toggle"
              aria-expanded={expandedAttr}
              onClick={activate}
            >
              {leading}
              {titleNode}
            </button>
          ) : (
            <>
              {leading}
              {titleNode}
            </>
          )}
          {summaryNode}
        </div>
      ) : (
        <button
          type="button"
          className="novel-moyu-disclosure-line"
          data-expandable={expandable || result !== undefined ? 'true' : 'false'}
          data-expanded={expanded ? 'true' : 'false'}
          aria-expanded={expandedAttr}
          onClick={activate}
        >
          {leading}
          {titleNode}
          {summaryNode}
        </button>
      )}
      {result !== undefined && expanded && result}
      {expandable && expanded && body !== undefined && <div className="novel-moyu-think-body">{body}</div>}
    </div>
  )
}

interface VisibleBlock {
  block: MoyuTurnBlock
  text: string
}

/** 按揭示预算切块：段落可半截、图片/链接只在已揭示到它位置时出现（与旧链路口径一致）。 */
function visibleBlocksOf(blocks: readonly MoyuTurnBlock[], lengths: readonly (number | null)[], revealed: number, full: boolean): VisibleBlock[] {
  if (full) return blocks.map((block) => ({ block, text: block.kind === 'paragraph' ? block.text : '' }))
  const out: VisibleBlock[] = []
  let consumed = 0
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'paragraph') {
      if (revealed <= consumed) break
      const length = lengths[index] ?? 0
      const remaining = revealed - consumed
      const text = remaining >= length ? block.text : Array.from(block.text).slice(0, remaining).join('')
      out.push({ block, text })
      consumed += remaining >= length ? length : remaining
      if (remaining < length) break
      continue
    }
    const length = lengths[index] ?? 0
    const remaining = revealed - consumed
    if (remaining < length) break
    out.push({ block, text: '' })
    consumed += length
  }
  return out
}

/** 千/万缩写（带 ~ 的估算读数；「万」档按万进位、k/M 档按百万进位，档位跟着单位符号走）。 */
function formatTok(value: number, t: Translate): string {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(value)
  const scale = Number(t('reader.moyu.unit.wScale'))
  const big = Number.isFinite(scale) && scale > 0 ? scale : 10_000
  if (value < big) return `${scaled(value / 1_000)}${t('reader.moyu.unit.k')}`
  return `${scaled(value / big)}${t('reader.moyu.unit.w')}`
}

/** 一枚文档预览 tab：README、某一章的伪装文件或根目录的布景文件（D1+D2 的 tab 体系）。 */
interface PreviewTargetReadme { kind: 'readme' }
interface PreviewTargetChapter { kind: 'chapter'; chapterIndex: number }
interface PreviewTargetProject { kind: 'project'; fileId: MoyuProjectFileId }
type PreviewTarget = PreviewTargetReadme | PreviewTargetChapter | PreviewTargetProject
type PreviewTab = PreviewTarget & { id: string }

function previewTabIdOf(target: PreviewTarget): string {
  if (target.kind === 'readme') return 'readme'
  if (target.kind === 'chapter') return `c-${target.chapterIndex}`
  return `f-${target.fileId}`
}

type MoyuCtxTarget =
  | { kind: 'chapter'; index: number }
  | { kind: 'readme' }
  | { kind: 'project'; fileId: MoyuProjectFileId }
  | { kind: 'tab'; id: string }

interface MoyuCtxMenu {
  x: number
  y: number
  target: MoyuCtxTarget
}

interface QuickEntry {
  key: string
  name: string
  path: string
  /** 过滤用：章文件还带上目录里的章名，输入「檐下」也能命中。 */
  keywords: string
  target: PreviewTarget
  icon: ReactNode
  iconClass: string
}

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
  const projectionCacheRef = useRef(new Map<number, TurnProjection>())
  const projectionByContentRef = useRef<WeakMap<ChapterContent, Map<string, TurnProjection>>>(new WeakMap())
  const projectionBookRef = useRef(bookKey)
  const turnProjections = useMemo<TurnProjection[]>(() => {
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
      const byName = projectionByContentRef.current.get(content) ?? new Map<string, TurnProjection>()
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
  const [quickQuery, setQuickQuery] = useState('')
  const [quickActive, setQuickActive] = useState(0)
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
  const quickPanelRef = useRef<HTMLDivElement | null>(null)
  const quickInputRef = useRef<HTMLInputElement | null>(null)
  const quickListRef = useRef<HTMLDivElement | null>(null)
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

  /** 快速打开收起：被 Esc / 打开条目收起时把焦点交还坞 tab（不悬在 body）。 */
  const closeQuickOpen = useCallback((): void => {
    setQuickOpen(false)
    focusDockTabOrTree()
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

  /** 听书错误既上报又落 Toast（Toast 形态挂真实产者）。 */
  const reportTtsError = (cause: unknown): void => {
    onTtsError(cause)
    setToast(cause instanceof Error ? cause.message : String(cause))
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
  const draftEngineId = listenDraft.engineId ?? savedListen?.engineId ?? idleDefaults.engineId
  const draftVoice = listenDraft.voice !== undefined
    ? listenDraft.voice
    : (listenDraft.engineId !== undefined ? null : (savedListen?.voice ?? null))
  const draftRate = listenDraft.rate ?? savedListen?.rate ?? idleDefaults.rate
  const draftVolume = listenDraft.volume ?? savedListen?.volume ?? idleDefaults.volume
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

  const quickMatches = useMemo(() => {
    const query = quickQuery.trim().toLowerCase()
    if (query === '') return quickEntries
    return quickEntries.filter((entry) => entry.keywords.toLowerCase().includes(query))
  }, [quickEntries, quickQuery])
  const quickActiveSafe = Math.min(quickActive, Math.max(0, quickMatches.length - 1))

  const openQuickEntry = (entry: QuickEntry): void => {
    openPreviewTab(entry.target)
    setQuickQuery('')
    setQuickActive(0)
    // 面板随选中卸载：焦点交给刚激活的预览 tab（不落 body）。
    focusDockTabOrTree()
  }

  useEffect(() => {
    if (!quickOpen) return
    quickInputRef.current?.focus()
  }, [quickOpen])

  useEffect(() => {
    if (!quickOpen) return
    const node = quickListRef.current?.querySelector<HTMLElement>('[data-quick-active="true"]') ?? null
    if (node !== null && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [quickOpen, quickActiveSafe])

  useEffect(() => {
    if (!quickOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (quickPanelRef.current?.contains(target) === true) return
      if (addTabBtnRef.current?.contains(target) === true) return
      setQuickOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => { document.removeEventListener('mousedown', onPointerDown) }
  }, [quickOpen])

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

  const renderFormattedParagraph = (item: MoyuFormattedParagraph, tag: 'p' | 'li'): ReactNode => {
    const { block, text, boldPrefixLen, ttsLive } = item
    let content: ReactNode = text
    if (block.segments !== undefined) {
      let remaining = Array.from(text).length
      content = block.segments.map((segment, index) => {
        const units = Array.from(segment.text)
        const shown = remaining <= 0 ? '' : remaining >= units.length ? segment.text : units.slice(0, remaining).join('')
        remaining -= Math.min(remaining, units.length)
        if (shown === '') return null
        if (segment.kind === 'text' || shown !== segment.text) return <span key={`s-${index}`}>{shown}</span>
        return (
          <button key={`s-${index}`} type="button" className="novel-moyu-link" onClick={() => onNavigate(segment.target, segment.role)}>
            {shown}
          </button>
        )
      })
    } else if (boldPrefixLen > 0) {
      const units = Array.from(text)
      if (units.length > boldPrefixLen) {
        content = (
          <>
            <strong>{units.slice(0, boldPrefixLen).join('')}</strong>
            {units.slice(boldPrefixLen).join('')}
          </>
        )
      }
    }
    const className = ['novel-moyu-p', ttsLive ? 'is-tts-live' : ''].filter(Boolean).join(' ')
    const key = `${tag}-${block.nodeId ?? block.paragraphIndex}`
    if (tag === 'li') {
      return (
        <li key={key} className={className} data-pidx={block.paragraphIndex}>
          {content}
        </li>
      )
    }
    return (
      <p key={key} className={className} data-pidx={block.paragraphIndex}>
        {content}
      </p>
    )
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
    const visible = visibleBlocksOf(projection.blocks, projection.lengths, full ? chars : revealed, full)
    const lastParagraph = visible.map((entry, index) => entry.block.kind === 'paragraph' ? index : -1)
      .filter((index) => index >= 0).at(-1) ?? -1
    let paragraphOrdinal = 0
    const visibleForFormat: VisibleMoyuBlock[] = visible.map((entry, blockIndex) => {
      if (entry.block.kind !== 'paragraph') {
        return { block: entry.block, text: '', paragraphOrdinal, live: false, ttsLive: false }
      }
      const item: VisibleMoyuBlock = {
        block: entry.block,
        text: entry.text,
        paragraphOrdinal,
        live: live && blockIndex === lastParagraph,
        ttsLive: liveOrdinal === paragraphOrdinal,
      }
      paragraphOrdinal += 1
      return item
    })
    const formattedNodes = formatMoyuBodyNodes(visibleForFormat, prefs.moyuStyle, projection.paragraphCount)
    const body = formattedNodes.map((node, index) => {
      if (node.kind === 'p') return renderFormattedParagraph(node.item, 'p')
      if (node.kind === 'blockquote') {
        return (
          <blockquote key={`bq-${turnIndex}-${index}`}>
            {node.items.map((item) => renderFormattedParagraph(item, 'p'))}
          </blockquote>
        )
      }
      if (node.kind === 'ul') {
        return (
          <ul key={`ul-${turnIndex}-${index}`}>
            {node.items.map((item) => renderFormattedParagraph(item, 'li'))}
          </ul>
        )
      }
      if (node.kind === 'hr') return <hr key={`hr-${turnIndex}-${index}`} />
      if (node.kind === 'image') return <MoyuIllustration key={`i-${node.block.nodeId}`} block={node.block} bookKey={bookKey} t={t} />
      return (
        <button key={`l-${node.block.nodeId}`} type="button" className="novel-moyu-link" onClick={() => onNavigate(node.block.target, node.block.role)}>
          {node.block.text}
        </button>
      )
    })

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

        {projection.blocks.length > 0 && <div className="novel-moyu-assistant-body novel-moyu-md">{body}</div>}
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
                  if (listenFace.busy) pauseListening()
                  else resumeListening()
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

  /** 快速打开面板的盒由 layout effect 写回（见下方 `quickBox` 那段）：渲染期直接读
   *  `getBoundingClientRect()` 会在揭示期每 70ms 强制一次布局。 */
  const quickStyle: CSSProperties | undefined = quickBox ?? undefined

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

        {dockOpen && (
          <aside
            ref={dockRef}
            className="novel-moyu-dock"
            aria-label={t('reader.moyu.files')}
          >
            {/* 0 宽布局把手：绝对定位骑在坞左规 0.5px 边线上，不劈断会话头分隔线。 */}
            {!dockFullscreen && (
              <div
                className="novel-moyu-dock-sep"
                role="separator"
                aria-orientation="vertical"
                aria-label={t('reader.moyu.dockResize')}
                aria-valuemin={dockBounds.min}
                aria-valuemax={dockBounds.max}
                aria-valuenow={dockWidth}
                tabIndex={0}
                onKeyDown={(event) => {
                  // 键盘一次性提交：每一步是一次明确落盘（拖拽才是「松手才落」）。
                  const next = event.key === 'ArrowLeft' ? dockWidth + MOYU_DOCK_WIDTH_STEP
                    : event.key === 'ArrowRight' ? dockWidth - MOYU_DOCK_WIDTH_STEP
                      : event.key === 'Home' ? dockBounds.min
                        : event.key === 'End' ? dockBounds.max
                          : undefined
                  if (next === undefined) return
                  event.preventDefault()
                  commitDockWidth(next)
                }}
                onPointerDown={(event) => {
                  if (event.button !== 0) return
                  event.preventDefault()
                  event.currentTarget.setPointerCapture(event.pointerId)
                  dockDragRef.current = { x: event.clientX, width: dockWidth }
                  dragDockWidthRef.current = null
                }}
                onPointerMove={(event) => {
                  const origin = dockDragRef.current
                  if (origin === null) return
                  // 拖拽期只改预览 state：每 pointermove 落一次 localStorage 会把主线程写盘当帧泵。
                  const next = clampMoyuDockWidth(origin.width + origin.x - event.clientX, stageWidth)
                  dragDockWidthRef.current = next
                  setDragDockWidth(next)
                }}
                onPointerUp={(event) => {
                  const next = dragDockWidthRef.current
                  dragDockWidthRef.current = null
                  if (next !== null) commitDockWidth(next)
                  event.currentTarget.releasePointerCapture(event.pointerId)
                }}
                onLostPointerCapture={() => {
                  dockDragRef.current = null
                  dragDockWidthRef.current = null
                  setDragDockWidth(null)
                }}
              />
            )}
            <div className="novel-moyu-dock-strip">
              <div
                ref={stripTabsRef}
                className="novel-moyu-dock-strip-tabs"
                role="tablist"
                data-strip-scroll={stripScrollSides || undefined}
                onScroll={updateStripScroll}
              >
                <div className={`novel-moyu-dock-tab${activeDockTab === 'files' ? ' is-on' : ''}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeDockTab === 'files'}
                    className="novel-moyu-dock-tab-main"
                    onClick={() => setActiveDockTab('files')}
                  >
                    <span className="novel-moyu-dock-tab-icon is-folder" aria-hidden="true"><FolderSheetIcon /></span>
                    <span className="novel-moyu-dock-tab-title">{t('reader.moyu.files')}</span>
                  </button>
                  <button
                    type="button"
                    className="novel-moyu-dock-tab-close"
                    aria-label={t('reader.moyu.collapseSidebar')}
                    onClick={() => setDockOpen(false)}
                  >
                    <CloseFillIcon />
                  </button>
                </div>
                {previewTabs.map((tab) => (
                  <Fragment key={tab.id}>
                    <div className="novel-moyu-dock-slot" aria-hidden="true" />
                    <div
                      className={`novel-moyu-dock-tab${activeDockTab === tab.id ? ' is-on' : ''}`}
                      title={previewTabPathOf(tab)}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return
                        event.preventDefault()
                        closePreviewTab(tab.id)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                      }}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeDockTab === tab.id}
                        className="novel-moyu-dock-tab-main"
                        onClick={() => setActiveDockTab(tab.id)}
                      >
                        {tabIconOf(tab, 'novel-moyu-dock-tab-icon')}
                        <span className="novel-moyu-dock-tab-title">{previewTabNameOf(tab)}</span>
                      </button>
                      <button
                        type="button"
                        className="novel-moyu-dock-tab-close"
                        aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                        onClick={() => closePreviewTab(tab.id)}
                      >
                        <CloseFillIcon />
                      </button>
                    </div>
                  </Fragment>
                ))}
              </div>
              <button
                ref={addTabBtnRef}
                type="button"
                className="novel-moyu-dock-addtab"
                aria-label={t('reader.moyu.openFile')}
                aria-haspopup="menu"
                aria-expanded={menu === 'dockAdd'}
                onClick={() => {
                  setQuickOpen(false)
                  setMenu((value) => value === 'dockAdd' ? null : 'dockAdd')
                }}
              >
                <PlusIcon />
              </button>
              <div className="novel-moyu-dock-strip-fill" />
              <div className="novel-moyu-dock-strip-chrome">
                <MoyuTooltip label={dockFullscreen ? t('reader.moyu.exitFullscreen') : t('reader.moyu.fullscreen')}>
                  <button
                    type="button"
                    className="novel-moyu-icon-btn"
                    aria-label={dockFullscreen ? t('reader.moyu.exitFullscreen') : t('reader.moyu.fullscreen')}
                    onClick={() => {
                      // 窄屏坞本来就是整栏覆盖：全屏开关无意义，点它＝收起抽屉。
                      if (narrowStage) setDockOpen(false)
                      else setDockFullscreen((value) => !value)
                    }}
                  >
                    <FullscreenIcon exit={dockFullscreen} />
                  </button>
                </MoyuTooltip>
                <MoyuTooltip label={t('reader.moyu.collapseSidebar')}>
                  <button
                    type="button"
                    className="novel-moyu-icon-btn"
                    aria-label={t('reader.moyu.collapseSidebarAria')}
                    onClick={() => setDockOpen(false)}
                  >
                    <PanelIcon mirrored />
                  </button>
                </MoyuTooltip>
              </div>
            </div>
            {activePreviewNode !== null ? activePreviewNode : (
              <>
                <div className="novel-moyu-files-header">
                  <PathLabel path={title} dir="" name={title} />
                  <div className="novel-moyu-files-actions">
                    <MoyuTooltip label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}>
                      <button
                        type="button"
                        className="novel-moyu-tool"
                        aria-label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}
                        onClick={() => setChaptersOpen((value) => !value)}
                      >
                        <CollapseAllIcon />
                      </button>
                    </MoyuTooltip>
                    <MoyuTooltip label={t('reader.moyu.searchPlaceholder')}>
                      <button
                        type="button"
                        className="novel-moyu-tool"
                        aria-label={t('reader.moyu.searchPlaceholder')}
                        aria-expanded={searchOpen}
                        onClick={() => setSearchOpen((value) => !value)}
                      >
                        <SearchIcon />
                      </button>
                    </MoyuTooltip>
                    <MoyuTooltip label={t('reader.moyu.files.more')}>
                      <button
                        ref={filesMoreBtnRef}
                        type="button"
                        className="novel-moyu-tool"
                        aria-label={t('reader.moyu.files.more')}
                        aria-haspopup="menu"
                        aria-expanded={menu === 'filesMore'}
                        onClick={() => setMenu((value) => value === 'filesMore' ? null : 'filesMore')}
                      >
                        <MoreIcon />
                      </button>
                    </MoyuTooltip>
                  </div>
                </div>
                {searchOpen && (
                  <div className="novel-moyu-files-search">
                    <div className="novel-moyu-files-search-field">
                      <MoyuTooltip label={t('reader.moyu.search.settings')}>
                        <button
                          ref={searchSettingsBtnRef}
                          type="button"
                          className="novel-moyu-tool novel-moyu-search-tool"
                          aria-label={t('reader.moyu.search.settings')}
                          aria-haspopup="menu"
                          aria-expanded={searchSettingsOpen}
                          onClick={() => setSearchSettingsOpen((value) => !value)}
                        >
                          <SearchIcon />
                        </button>
                      </MoyuTooltip>
                      <input
                        type="search"
                        value={filter}
                        placeholder={t('reader.moyu.searchPlaceholder')}
                        aria-label={t('reader.moyu.searchPlaceholder')}
                        onChange={(event) => setFilter(event.target.value)}
                      />
                      <MoyuTooltip label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}>
                        <button
                          type="button"
                          className="novel-moyu-tool novel-moyu-search-tool"
                          aria-pressed={hideVisited}
                          aria-label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}
                          onClick={() => setHideVisited((value) => !value)}
                        >
                          {hideVisited ? <EyeOffIcon /> : <EyeIcon />}
                        </button>
                      </MoyuTooltip>
                      {filter !== '' && (
                        <button type="button" className="novel-moyu-tool novel-moyu-search-tool" aria-label={t('reader.moyu.clearSearch')} onClick={() => setFilter('')}>
                          <CloseIcon />
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="novel-moyu-search-status">
                  {searchOpen && filter !== '' && (
                    <span className="novel-moyu-search-status-line">
                      {matchCount === 0
                        ? t('reader.moyu.search.empty')
                        : t('reader.moyu.search.results', { count: matchCount })}
                    </span>
                  )}
                </div>
                {previewTabs.length > 0 && (
                  <div className="novel-moyu-open-editors" data-open={openEditorsOpen ? 'true' : 'false'}>
                    <button
                      type="button"
                      className="novel-moyu-open-editors-head"
                      aria-expanded={openEditorsOpen}
                      onClick={() => setOpenEditorsOpen((value) => !value)}
                    >
                      <span className="novel-moyu-open-editors-chevron"><ChevronDownIcon /></span>
                      <span>{t('reader.moyu.openEditors')}</span>
                    </button>
                    {openEditorsOpen && previewTabs.map((tab) => (
                      <div key={tab.id} className={`novel-moyu-open-row${activeDockTab === tab.id ? ' is-on' : ''}`}>
                        <button
                          type="button"
                          className="novel-moyu-open-row-main"
                          aria-label={t('reader.moyu.openEditors.open', { name: previewTabNameOf(tab) })}
                          title={previewTabPathOf(tab)}
                          onClick={() => setActiveDockTab(tab.id)}
                          onAuxClick={(event) => {
                            if (event.button !== 1) return
                            event.preventDefault()
                            closePreviewTab(tab.id)
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                          }}
                        >
                          {tabIconOf(tab, 'novel-moyu-open-row-icon')}
                          <span className="novel-moyu-open-row-name">{previewTabNameOf(tab)}</span>
                        </button>
                        <button
                          type="button"
                          className="novel-moyu-open-row-close"
                          aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                          onClick={() => closePreviewTab(tab.id)}
                        >
                          <CloseFillIcon />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {filesTreeNode}
              </>
            )}
          </aside>
        )}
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

      <MoyuMenu
        open={menu === 'more'}
        trigger={moreBtnRef.current}
        align="end"
        ariaLabel={t('reader.moyu.more')}
        onClose={() => setMenu(null)}
      >
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); onClose() }}>
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.close')}</span></span>
          <span className="novel-moyu-menu-shortcut">{t('reader.moyu.shortcut.esc')}</span>
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); scene.toggle('prefs') }}>
          <span className="novel-moyu-menu-item-left"><SlidersIcon /><span>{t('reader.moyu.menu.prefs')}</span></span>
          <span className="novel-moyu-menu-shortcut">{t('reader.moyu.shortcut.aa')}</span>
        </button>
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); onOpenExport() }}>
          <span className="novel-moyu-menu-item-left"><DownloadIcon /><span>{t('reader.moyu.menu.export')}</span></span>
        </button>
        {importNotesCount > 0 && (
          <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); scene.toggle('importNotes') }}>
            <span className="novel-moyu-menu-item-left"><InfoIcon /><span>{t('reader.moyu.menu.importNotes', { n: importNotesCount })}</span></span>
            <span className="novel-moyu-menu-badge">{importNotesCount}</span>
          </button>
        )}
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); if (listen.showing) onListen(); else startMoyuListen(true) }}>
          <span className="novel-moyu-menu-item-left"><AudiobookIcon /><span>{t('reader.moyu.menu.listen')}</span></span>
          {listen.showing && <span className="novel-moyu-menu-badge">{t('reader.moyu.menu.ttsOn')}</span>}
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <div className="novel-moyu-menu-group">{t('reader.moyu.menu.styleGroup')}</div>
        {(['dsh', 'compact', 'clean'] as const).map((style) => (
          <button
            key={style}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.moyuStyle === style}
            className="novel-moyu-menu-item"
            onClick={() => { setMenu(null); setPref({ moyuStyle: style }) }}
          >
            <span className="novel-moyu-menu-item-left">
              <span>{style === 'dsh' ? t('reader.moyu.model.style.dsh') : style === 'compact' ? t('reader.moyu.model.style.compact') : t('reader.moyu.model.style.clean')}</span>
            </span>
            {prefs.moyuStyle === style && <CheckIcon />}
          </button>
        ))}
        <div className="novel-moyu-menu-sep" role="separator" />
        <div className="novel-moyu-menu-group">{t('reader.moyu.menu.revealGroup')}</div>
        {(['stream', 'instant'] as const).map((effort) => (
          <button
            key={effort}
            type="button"
            role="menuitemradio"
            aria-checked={prefs.moyuReveal === effort}
            className="novel-moyu-menu-item"
            onClick={() => { setMenu(null); setPref({ moyuReveal: effort }) }}
          >
            <span className="novel-moyu-menu-item-left">
              <span>{effort === 'stream' ? t('reader.moyu.model.effort.stream') : t('reader.moyu.model.effort.instant')}</span>
            </span>
            {prefs.moyuReveal === effort && <CheckIcon />}
          </button>
        ))}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'views'}
        trigger={viewsBtnRef.current}
        ariaLabel={t('reader.moyu.moreViews')}
        onClose={() => setMenu(null)}
      >
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); setActiveTab('chat') }}>
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.chatTab')}</span></span>
        </button>
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); setActiveTab('trajectory') }}>
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.trajectoryTab')}</span></span>
        </button>
        {hostPort?.pluginNavigation !== undefined && (
          <>
            <div className="novel-moyu-menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="novel-moyu-menu-item"
              onClick={() => { setMenu(null); openPluginList(hostPort) }}
            >
              <span className="novel-moyu-menu-item-left"><PinwheelIcon /><span>{t('reader.moyu.moreViews.browsePlugins')}</span></span>
            </button>
          </>
        )}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'workspace'}
        trigger={workspaceBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.workspace.menuAria')}
        onClose={() => setMenu(null)}
      >
        {workspace.options.map((option) => (
          <button
            key={option.workspaceId}
            type="button"
            role="menuitem"
            className="novel-moyu-menu-item"
            aria-label={t('reader.moyu.workspace.selectHint', { title: option.title })}
            onClick={() => selectWorkspace(option)}
          >
            <span className="novel-moyu-menu-item-left"><span>{option.title}</span></span>
            {workspace.boundId === option.workspaceId && <CheckIcon />}
          </button>
        ))}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'preset'}
        trigger={presetBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.launch.presetMenuAria')}
        onClose={() => setMenu(null)}
      >
        {(launchCatalog.presets ?? []).map((preset) => {
          const text = presetText(preset, t)
          const checked = presetRow?.id === preset.id
          return (
            <button
              key={preset.id}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="novel-moyu-menu-item"
              onClick={() => { setMenu(null); setPresetChoice(preset.id) }}
            >
              <span className="novel-moyu-menu-item-left novel-moyu-menu-item-stack">
                <span className="novel-moyu-menu-item-title">{text.name}</span>
                {text.description !== undefined && <span className="novel-moyu-menu-item-desc">{text.description}</span>}
              </span>
              {checked && <CheckIcon />}
            </button>
          )
        })}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'permission'}
        trigger={permissionBtnRef.current}
        placement="above"
        ariaLabel={t('reader.moyu.launch.permissionMenuAria')}
        onClose={() => setMenu(null)}
      >
        {(launchCatalog.permissions?.options ?? []).map((option) => {
          const checked = permissionRow?.value === option.value
          const description = permissionDescription(option, t)
          return (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              className="novel-moyu-menu-item"
              title={description}
              onClick={() => pickPermission(option)}
            >
              <span className="novel-moyu-menu-item-left">
                <PermissionModeIcon value={option.value} />
                <span>{permissionText(option, t)}</span>
                {option.value === 'auto' && <span className="novel-moyu-menu-badge">{t('reader.moyu.launch.permAutoBadge')}</span>}
              </span>
              {checked && <CheckIcon />}
            </button>
          )
        })}
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'chapterList'}
        trigger={chapterBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterMenu')}
        onClose={() => { setMenu(null); setChapterFilter('') }}
      >
        <div
          className="novel-moyu-dock-panel novel-moyu-dock-chapters"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              if (chapterOptions.length === 0) return
              event.preventDefault()
              moveChapterActive(event.key === 'ArrowDown' ? 1 : -1)
              return
            }
            if (event.key !== 'Enter') return
            // 回车只认搜索框与章节行：脚注的「完整目录」也是一颗按钮，别被这里抢掉原生激活。
            // 行上回车＝跳**焦点那一行**（Tab 走到第 5 行就该去第 5 章）；只有搜索框里才认上下选的激活行。
            const target = event.target
            const row = target instanceof Element ? target.closest<HTMLElement>('.novel-moyu-dock-item') : null
            if (!(target instanceof HTMLInputElement) && row === null) return
            const picked = row === null ? chapterOptions[chapterActiveSafe] : chapterOptions[Number(row.dataset.slot)]
            if (picked === undefined) return
            event.preventDefault()
            setMenu(null)
            setChapterFilter('')
            jump(picked.index)
          }}
        >
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.chapterMenu')}</span>
            <span className="novel-moyu-dock-panel-sub">
              {chapterProgressLabel}
            </span>
          </div>
          <input
            type="search"
            data-dialog-initial
            className="novel-moyu-dock-search"
            value={chapterFilter}
            placeholder={t('reader.moyu.dock.chapterSearch')}
            aria-label={t('reader.moyu.dock.chapterSearch')}
            onChange={(event) => {
              setChapterFilter(event.target.value)
              setChapterActive(0)
            }}
          />
          <div ref={chapterListRef} className="novel-moyu-dock-list" role="listbox" aria-label={t('reader.moyu.dock.chapterMenu')}>
            {toc === null ? (
              <div className="novel-moyu-dock-empty">{t('reader.tocLoading')}</div>
            ) : chapterOptions.length === 0 ? (
              <div className="novel-moyu-dock-empty">{t('reader.moyu.search.empty')}</div>
            ) : chapterOptions.map((entry, index) => (
              <button
                key={entry.index}
                type="button"
                role="option"
                aria-selected={index === chapterActiveSafe}
                data-slot={index}
                className={[
                  'novel-moyu-dock-item',
                  entry.index === currentChapter ? 'is-current' : '',
                  index === chapterActiveSafe ? 'is-active' : '',
                ].filter(Boolean).join(' ')}
                onFocus={() => setChapterActive(index)}
                onMouseEnter={() => setChapterActive(index)}
                onClick={() => { setMenu(null); setChapterFilter(''); jump(entry.index) }}
              >
                <span className="novel-moyu-dock-item-no">{String(entry.index + 1).padStart(3, '0')}</span>
                <span className="novel-moyu-dock-item-name">{highlightName(entry.name, chapterFilter)}</span>
              </button>
            ))}
          </div>
          <div className="novel-moyu-dock-panel-foot">
            {totalChapters > 0 && (
              <span>{t('reader.moyu.dock.chapterMenuFoot', { total: totalChapters })}</span>
            )}
            {!dockOpen && (
              <button
                type="button"
                className="novel-moyu-dock-foot-link"
                onClick={() => {
                  setMenu(null)
                  setChapterFilter('')
                  setDockOpen(true)
                  setActiveDockTab('files')
                }}
              >
                {t('reader.moyu.dock.openFiles')}
              </button>
            )}
          </div>
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'chapterDetail'}
        trigger={chapterDetailBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterDetail')}
        onClose={() => setMenu(null)}
      >
        <div className="novel-moyu-dock-panel">
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.chapterDetail')}</span>
            <span className="novel-moyu-dock-panel-sub" title={currentChapterLabel}>{currentChapterLabel}</span>
          </div>
          {hasChapterText && (
            <div className="novel-moyu-dock-bar" role="presentation">
              <i style={{ width: `${Math.round(chapterFraction * 100)}%` }} />
            </div>
          )}
          <div className="novel-moyu-dock-rows">
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.chars')}</span>
              <b>{currentContent === null ? '—' : t('reader.moyu.unit.chars', { n: formatTok(chapterChars, t) })}</b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.estimate')}</span>
              <b>{chapterMinutes === null ? '—' : t('reader.moyu.dock.estimateMinutes', { minutes: chapterMinutes })}</b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.position')}</span>
              <b>
                {currentProjection.paragraphCount === 0 || readingSlot < 0
                  ? '—'
                  : t('reader.moyu.dock.positionValue', {
                    percent: Math.round(chapterFraction * 100),
                    n: readingSlot + 1,
                    total: currentProjection.paragraphCount,
                  })}
              </b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.remainingRow')}</span>
              <b>
                {!hasChapterText
                  ? '—'
                  : remainingMinutes === null
                    ? t('reader.moyu.dock.remainingDone')
                    : t('reader.moyu.dock.remaining', { minutes: remainingMinutes })}
              </b>
            </div>
          </div>
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'readingStats'}
        trigger={readingStatsBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.stats')}
        onClose={() => setMenu(null)}
      >
        <div className="novel-moyu-dock-panel">
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.stats')}</span>
            <span className="novel-moyu-dock-panel-sub">
              {bookProgressDetail}
            </span>
          </div>
          <div className="novel-moyu-dock-bar" role="presentation">
            <i style={{ width: `${bookProgress}%` }} />
          </div>
          <div className="novel-moyu-dock-rows">
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.statsPosition')}</span>
              <b>{chapterProgressLabel}</b>
            </div>
            {bookChars !== null && (
              <div className="novel-moyu-dock-row">
                <span>{t('reader.moyu.dock.statsBookChars')}</span>
                <b>{t('reader.moyu.dock.bookChars', { value: formatTok(bookChars, t) })}</b>
              </div>
            )}
            {leftChars !== null && (
              <div className="novel-moyu-dock-row">
                <span>{t('reader.moyu.dock.statsLeftChars')}</span>
                <b>{t('reader.moyu.dock.bookChars', { value: formatTok(leftChars, t) })}</b>
              </div>
            )}
          </div>
          {averageChapterChars === null && (
            <div className="novel-moyu-dock-note">{t('reader.moyu.dock.statsNeedMore')}</div>
          )}
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'listen'}
        trigger={listenBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={listenPanelOpen
          ? (listenSettingsView === 'cast' ? t('tts.cast.drawerTitle') : t('tts.settings'))
          : t('reader.moyu.listen.startTitle')}
        onClose={() => { setMenu(null); setListenPanelOpen(false) }}
      >
        <div className={`novel-moyu-listen${listenPanelOpen ? ` is-settings${listenSettingsView === 'cast' ? ' is-cast' : ''}` : ''}`}>
          {listenPanelOpen ? (
            <TtsSettingsPanel
              label={listenSettingsView === 'cast' ? t('tts.cast.drawerTitle') : t('tts.settings')}
              onClose={() => {
                setListenSettingsView('settings')
                setListenPanelOpen(false)
              }}
              {...(listenSettingsView === 'cast' ? { onBack: () => { setListenSettingsView('settings') }, scrollBody: false } : {})}
            >
              {listenSettingsView === 'cast' ? (
                <TtsCastDrawer
                  bookKey={bookKey}
                  engineId={displayedEngineId}
                  tier={engineTierOf(listenSources, displayedEngineId)}
                  voices={matchedSource?.voices ?? []}
                  collisionBudgetExceeded={listen.showing && tts.collisionBudgetExceeded}
                  activeFragment={moyuCastActiveFragment}
                  hideBackButton
                  onBack={() => { setListenSettingsView('settings') }}
                  onBeforeAudition={pauseListening}
                  onSaved={() => { void refreshListenPlan().catch(() => undefined) }}
                />
              ) : (
                <>
                  <TtsSettingsRows
                    sources={listenSources}
                    surface="bar"
                    bookKey={bookKey}
                    onOpenCast={() => { setListenSettingsView('cast') }}
                    {...(listen.showing ? {} : { binding: idleSettingsBinding })}
                  />
                  <div className="novel-tts-group">
                    <div className="novel-tts-actions">
                      {listen.showing ? (
                        <>
                          <button type="button" className="novel-chip" onClick={() => { resumeFollow(); void playFromReadingPosition().catch(reportTtsError) }}>{t('tts.fromReading')}</button>
                          <button type="button" className="novel-chip" onClick={() => { void skipChapter(-1).catch(reportTtsError) }}>{t('tts.prevChapter')}</button>
                          <button type="button" className="novel-chip" onClick={() => { void skipChapter(1).catch(reportTtsError) }}>{t('tts.nextChapter')}</button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="novel-moyu-listen-inline-start" onClick={() => { startMoyuListen(false) }}>
                            {t('reader.moyu.listen.start')}
                          </button>
                          {idleStartMode === 'chapterStart' && (
                            <button type="button" className="novel-chip" onClick={() => { startMoyuListen(true) }}>
                              {t('tts.fromReading')}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                    <TtsSettingsNote />
                  </div>
                  {listen.showing && (
                    <TtsDramaExport
                      bookKey={bookKey}
                      chapterIndex={tts.chapterIndex}
                      engineId={tts.engineId}
                      mode={tts.activeMode}
                      voice={tts.voice}
                    />
                  )}
                </>
              )}
            </TtsSettingsPanel>
          ) : (
            <>
              <div className="novel-moyu-listen-head">
                <span className="novel-moyu-listen-title">{t('reader.moyu.listen.startTitle')}</span>
                <span className="novel-moyu-listen-status">
                  {listen.showing && (
                    <span className={`novel-moyu-listen-dot${listenFace.busy ? ' is-playing' : ''}`} aria-hidden="true" />
                  )}
                  <span>
                    {listen.showing
                      ? (listenFace.hasSegments ? segmentLabel(tts, t) : '—')
                      : t('reader.moyu.listen.off')}
                  </span>
                </span>
              </div>
              {moyuCastCapsule !== null && (
                <div className="novel-moyu-listen-cast">
                  <TtsCastCapsule
                    capsule={moyuCastCapsule}
                    onClick={() => { setListenSettingsView('cast'); setListenPanelOpen(true) }}
                  />
                </div>
              )}
              {listen.showing && listenFace.failedHint !== null
                ? <div className="novel-moyu-listen-hint is-error" role="status">{t('tts.failedHint', { n: listenFace.failedHint })}</div>
                : listen.showing && !listenFace.hasSegments
                  ? <div className="novel-moyu-listen-hint">{t('tts.emptyChapter')}</div>
                  : null}
              <div className="novel-moyu-listen-hero">
                {listen.showing ? (
                  <div className="novel-moyu-listen-transport">
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-step"
                      aria-label={t('tts.prevParagraph')}
                      onClick={() => { void skipParagraph(-1).catch(reportTtsError) }}
                    >
                      <ChevronLeftIcon />
                    </button>
                    <button
                      type="button"
                      data-dialog-initial
                      className={`novel-moyu-listen-btn novel-moyu-listen-toggle${listenFace.busy ? '' : ' is-paused'}`}
                      aria-label={listenFace.busy ? t('tts.pause') : t('tts.play')}
                      onClick={() => {
                        if (listenFace.busy) pauseListening()
                        else resumeListening()
                      }}
                    >
                      {listenFace.busy ? (
                        <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.8">
                          <path d="M5.5 3.5V12.5" /><path d="M10.5 3.5V12.5" />
                        </svg>
                      ) : (
                        <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M5 3.4L12.5 8L5 12.6Z" />
                        </svg>
                      )}
                      <span>{listenFace.busy ? t('tts.pause') : t('tts.play')}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-stop"
                      aria-label={t('tts.stop')}
                      onClick={stopListening}
                    >
                      <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                        <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" />
                      </svg>
                      <span>{t('reader.moyu.dock.stop')}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-listen-btn novel-moyu-listen-step"
                      aria-label={t('tts.nextParagraph')}
                      onClick={() => { void skipParagraph(1).catch(reportTtsError) }}
                    >
                      <ChevronRightIcon />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-dialog-initial
                    className="novel-moyu-listen-btn novel-moyu-listen-start"
                    aria-label={t('reader.moyu.listen.start')}
                    onClick={() => { startMoyuListen(false) }}
                  >
                    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M5 3.4L12.5 8L5 12.6Z" />
                    </svg>
                    <span>{t('reader.moyu.listen.start')}</span>
                  </button>
                )}
              </div>
              <div className="novel-moyu-listen-grid">
                <button
                  type="button"
                  className="novel-moyu-listen-btn novel-moyu-listen-tile"
                  aria-label={t('tts.rateCycle', { rate: displayedRate })}
                  onClick={() => {
                    if (listen.showing) setListenRate(cycleRate(tts.rate))
                    else setListenDraft((prev) => ({ ...prev, rate: cycleRate(draftRate) }))
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <GaugeIcon />
                    <span>{t('tts.rate')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{displayedRate}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`novel-moyu-listen-btn novel-moyu-listen-tile${displayedTimerChoice !== null ? ' is-on' : ''}`}
                  aria-label={t('tts.timerCycle', { timer: timerChoiceLabel(displayedTimerChoice, t) })}
                  onClick={() => {
                    if (listen.showing) setListenTimer(nextTimerChoice(tts.timerChoice))
                    else setListenDraft((prev) => ({ ...prev, timerChoice: nextTimerChoice(draftTimerChoice) }))
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.3">
                      <circle cx="8" cy="8" r="5.5" />
                      <path d="M8 4.8V8.2L10.3 9.6" />
                    </svg>
                    <span>{t('tts.timer')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{listenTimerChipValue}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className={`novel-moyu-listen-btn novel-moyu-listen-tile${
                    listen.showing
                      ? (listen.chapterIndex !== currentChapter ? ' is-on' : '')
                      : (idleStartMode === 'chapterStart' ? ' is-on' : '')
                  }`}
                  aria-label={listen.showing ? t('tts.locate') : t('reader.moyu.listen.startPosCycle', { pos: idleStartPosLabel })}
                  title={listen.showing && listen.chapterIndex !== currentChapter ? listenChapterLabel : undefined}
                  onClick={() => {
                    if (listen.showing) {
                      locateLiveParagraph()
                      return
                    }
                    setListenDraft((prev) => {
                      if (idleStartMode === 'chapterStart') {
                        const next: MoyuListenDraft = { ...prev, startMode: 'reading' }
                        delete next.startChapter
                        return next
                      }
                      return { ...prev, startMode: 'chapterStart' }
                    })
                  }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    <svg viewBox="0 0 16 16" aria-hidden="true" strokeWidth="1.3">
                      <circle cx="8" cy="8" r="3" />
                      <path d="M8 1.8V4M8 12V14.2M1.8 8H4M12 8H14.2" />
                    </svg>
                    <span>{listen.showing ? t('reader.moyu.dock.locate') : t('reader.moyu.listen.startPos')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>
                      {listen.showing
                        ? (listen.chapterIndex !== currentChapter ? t('tts.mini.chapter', { n: listen.chapterIndex + 1 }) : t('reader.moyu.listen.locateCurrent'))
                        : idleStartPosLabel}
                    </span>
                  </span>
                </button>
                <button
                  ref={listenSettingsBtnRef}
                  type="button"
                  className="novel-moyu-listen-btn novel-moyu-listen-tile"
                  aria-label={t('tts.settings')}
                  aria-expanded={listenPanelOpen}
                  onClick={() => { setListenPanelOpen(true) }}
                >
                  <span className="novel-moyu-listen-tile-label">
                    {SETTINGS_ICON}
                    <span>{t('reader.moyu.dock.settings')}</span>
                  </span>
                  <span className="novel-moyu-listen-tile-val">
                    <span>{displayedEngineLabel}</span>
                    <ChevronRightIcon />
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={searchSettingsOpen}
        trigger={searchSettingsBtnRef.current}
        ariaLabel={t('reader.moyu.search.settings')}
        onClose={() => setSearchSettingsOpen(false)}
      >
        <div className="novel-moyu-menu-group">{t('reader.moyu.search.scope')}</div>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={searchScope === 'name'}
          className="novel-moyu-menu-item"
          onClick={() => { setSearchScope('name'); setSearchSettingsOpen(false) }}
        >
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.search.scopeName')}</span></span>
          {searchScope === 'name' && <CheckIcon />}
        </button>
        <button
          type="button"
          role="menuitemradio"
          aria-checked={searchScope === 'nameBody'}
          className="novel-moyu-menu-item"
          onClick={() => { setSearchScope('nameBody'); setSearchSettingsOpen(false) }}
        >
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.search.scopeNameBody')}</span></span>
          {searchScope === 'nameBody' && <CheckIcon />}
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'dockAdd'}
        trigger={addTabBtnRef.current}
        ariaLabel={t('reader.moyu.openFile')}
        onClose={() => setMenu(null)}
      >
        <button
          type="button"
          role="menuitem"
          className="novel-moyu-menu-item"
          onClick={() => { setMenu(null); setQuickQuery(''); setQuickActive(0); setQuickOpen(true) }}
        >
          <span className="novel-moyu-menu-item-left"><SearchIcon /><span>{t('reader.moyu.quickOpen')}</span></span>
        </button>
        <div className="novel-moyu-menu-sep" role="separator" />
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); openPreviewTab({ kind: 'readme' }) }}>
          <span className="novel-moyu-menu-item-left"><span>{MOYU_README_NAME}</span></span>
        </button>
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); openPreviewTab({ kind: 'chapter', chapterIndex: currentChapter }) }}>
          <span className="novel-moyu-menu-item-left"><span>{chapterFileName(currentChapter, toc?.[currentChapter]?.name ?? '')}</span></span>
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'filesMore'}
        trigger={filesMoreBtnRef.current}
        ariaLabel={t('reader.moyu.files.more')}
        onClose={() => setMenu(null)}
      >
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); setChaptersOpen((value) => !value) }}>
          <span className="novel-moyu-menu-item-left"><span>{chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}</span></span>
        </button>
        <button type="button" role="menuitem" className="novel-moyu-menu-item" onClick={() => { setMenu(null); copyPath(title) }}>
          <span className="novel-moyu-menu-item-left"><span>{t('reader.moyu.files.copyRoot')}</span></span>
        </button>
      </MoyuMenu>

      <MoyuMenu
        open={ctxMenu !== null}
        point={ctxMenu === null ? undefined : { x: ctxMenu.x, y: ctxMenu.y }}
        ariaLabel={ctxMenu?.target.kind === 'tab' ? t('reader.moyu.ctx.tabAria') : t('reader.moyu.files.more')}
        onClose={() => setCtxMenu(null)}
      >
        {ctxMenu === null ? null : ctxMenuItems(ctxMenu.target)}
      </MoyuMenu>

      {toast !== null && <div className="novel-moyu-toast" role="status">{toast}</div>}

      {quickOpen && (
        <div ref={quickPanelRef} className="novel-moyu-quick" role="dialog" aria-label={t('reader.moyu.quickOpen.aria')} style={quickStyle}>
          <div className="novel-moyu-quick-head">
            <span className="novel-moyu-quick-icon"><SearchIcon /></span>
            <input
              ref={quickInputRef}
              type="text"
              className="novel-moyu-quick-input"
              value={quickQuery}
              placeholder={t('reader.moyu.quickOpen.placeholder')}
              aria-label={t('reader.moyu.quickOpen.placeholder')}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => { setQuickQuery(event.target.value); setQuickActive(0) }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setQuickActive((value) => quickMatches.length === 0 ? 0 : Math.min(quickMatches.length - 1, value + 1))
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setQuickActive((value) => Math.max(0, value - 1))
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  const entry = quickMatches[quickActiveSafe]
                  if (entry !== undefined) openQuickEntry(entry)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  closeQuickOpen()
                }
              }}
            />
          </div>
          <div ref={quickListRef} className="novel-moyu-quick-list" role="listbox" aria-label={t('reader.moyu.quickOpen.aria')}>
            {quickMatches.length === 0
              ? <div className="novel-moyu-quick-empty">{t('reader.moyu.search.empty')}</div>
              : quickMatches.map((entry, index) => (
                <button
                  key={entry.key}
                  type="button"
                  role="option"
                  aria-selected={index === quickActiveSafe}
                  className={`novel-moyu-quick-row${index === quickActiveSafe ? ' is-active' : ''}`}
                  data-quick-active={index === quickActiveSafe ? 'true' : undefined}
                  onMouseEnter={() => setQuickActive(index)}
                  onClick={() => openQuickEntry(entry)}
                >
                  <span className={`novel-moyu-quick-row-icon is-${entry.iconClass}`} aria-hidden="true">{entry.icon}</span>
                  <span className="novel-moyu-quick-row-name">{highlightName(entry.name, quickQuery)}</span>
                  <span className="novel-moyu-quick-row-path">{entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : ''}</span>
                </button>
              ))}
          </div>
          <div className="novel-moyu-quick-foot">
            <span>{t('reader.moyu.quickOpen.hint')}</span>
            <span>{t('reader.moyu.quickOpen.count', { n: quickMatches.length })}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** 标签文字：88px 截断 + 超宽才给 tooltip（宿主 ViewTabLabel 口径）。 */
function TabLabel({ label }: { label: string }): ReactNode {
  let width = 0
  for (const glyph of label) width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(glyph) ? 13 : 7
  return (
    <MoyuTooltip label={label} disabled={width <= 88}>
      <span className="novel-moyu-tab-label">{label}</span>
    </MoyuTooltip>
  )
}

/** 命中片段 <mark> 高亮（宿主 FileTree `.match` 口径）。 */
function highlightName(name: string, filter: string): ReactNode {
  const query = filter.trim()
  if (query === '') return name
  const at = name.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return name
  return (
    <>
      {name.slice(0, at)}
      <mark>{name.slice(at, at + query.length)}</mark>
      {name.slice(at + query.length)}
    </>
  )
}

export function MoyuOverlayLayer({ children, onClose }: { children: ReactNode; onClose: () => void }): ReactNode {
  const panelRef = useRef<HTMLDivElement | null>(null)
  useDialogContract({ panelRef, onClose })
  return <div ref={panelRef} className="novel-moyu-overlay-layer">{children}</div>
}
