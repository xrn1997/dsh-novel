import type { CSSProperties, ReactNode, RefObject, Dispatch, SetStateAction } from 'react'
import { useEffect, useMemo, useRef } from 'react'

import { firstLineOf } from '@dsh-novel/shared/message.js'

import { EMPTY_PROJECTION } from './moyu-stage-projection.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { MoyuTurn } from './MoyuTurn.js'
import { MoyuComposerSeat } from './MoyuComposerSeat.js'
import { ctxMenuItemsOf } from './moyu-preview-view.js'
import { MoyuStageHeader } from './MoyuStageHeader.js'
import { MoyuDock } from './MoyuDock.js'
import type { MoyuDockProps } from './MoyuDock.js'
import { MoyuChapterMenus } from './MoyuChapterMenus.js'
import { MoyuListenMenu } from './MoyuListenMenu.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'
import { MoyuChromeMenus } from './MoyuChromeMenus.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { MoyuQuickOpen } from './MoyuQuickOpen.js'
import { Dialog } from '../../ui/dialog.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { ChevronDownIcon } from './moyu-icons.js'
import type { MoyuCtxMenu, MoyuCtxTarget, PreviewTab, PreviewTarget, QuickEntry } from './types.js'
import type {
  MoyuEffortChoice,
  MoyuLaunchCatalog,
  MoyuModelRoute,
  MoyuPermissionOption,
  MoyuPresetOption,
} from '../choices.js'
import type {
  MoyuHostPort,
  MoyuInputTriggerController,
  MoyuPopupController,
  MoyuWorkspaceOption,
  MoyuWorkspaceState,
} from '../host.js'
import type { MoyuClock } from '../clock.js'
import type { MoyuRevealMemory } from '../reveal.js'
import { moyuRevealSecondsOf } from '../reveal.js'
import type { PopupNav } from '../popup-nav.js'
import type { MoyuMenuKey, MoyuStageRect } from '../stage-chrome.js'
import { durationParts } from '../stage-chrome.js'
import { moyuChapterPath, type MoyuPhase } from '../stream.js'
import { moyuDraftSegments, moyuDraftTokens } from '../tokens.js'
import type { MoyuDraftSnapshot } from '../draft.js'
import { estimateRevealSecondsOf, tokOf } from '../metrics.js'
import { MOYU_DOCK_DEFAULT_RATIO } from '../geometry.js'
import type { AgentContext } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChapterContent, ChapterEntry, LinkRole, ReadingTarget, TtsSourceInfo } from '@dsh-novel/shared/wire.js'
import type { Prefs } from '../../app/store.js'
import type { ReaderScene } from '../../reader/reader-scene.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { CastCapsuleReadout, ListenFace } from '../../tts/listen-readout.js'
import type { TtsPlayerState } from '../../tts/listen-session-types.js'
import type { TtsCastActiveFragment } from '../../tts/TtsCastDrawer.js'
import type { TimerChoice, TtsSettingsBinding } from '../../tts/TtsSettings.js'
import type { Translate } from '../../copy/index.js'
import type { MoyuNotice } from './use-moyu-notice.js'

export interface MoyuStageShellProps {
  activeTab: 'chat' | 'trajectory'
  addDraftFiles: (files: readonly File[]) => void
  addTabBtnRef: RefObject<HTMLButtonElement | null>
  averageChapterChars: number | null
  bookChars: number | null
  bookKey: string
  bookProgress: number
  bookProgressAria: string
  bookProgressDetail: string
  bookProgressLabel: string
  boundWorkspace: MoyuWorkspaceOption | null
  chapterActiveSafe: number
  chapterBtnRef: RefObject<HTMLButtonElement | null>
  chapterChars: number
  chapterDetailBtnRef: RefObject<HTMLButtonElement | null>
  chapterFilter: string
  chapterFraction: number
  chapterListRef: RefObject<HTMLDivElement | null>
  chapterMinutes: number | null
  chapterOptions: { index: number; name: string }[]
  chapterProgressAria: string
  chapterProgressLabel: string
  chaptersOpen: boolean
  clockRef: RefObject<MoyuClock>
  closeOtherPreviewTabs: (id: string) => void
  closePreviewTab: (id: string) => void
  closeQuickOpen: (cause?: 'escape' | 'outside') => void
  commandBtnRef: RefObject<HTMLButtonElement | null>
  commandController: MoyuInputTriggerController | null
  composerReady: boolean
  composing: boolean
  conversationRef: RefObject<HTMLDivElement | null>
  copyPath: (path: string) => void
  ctxMenu: MoyuCtxMenu | null
  currentChapter: number
  currentContent: ChapterContent | null
  currentLoadError: ReaderSessionState['error']
  currentProjection: MoyuTurnProjection
  displayedEngineId: string
  displayedEngineLabel: string
  displayedRate: string
  displayedTimerChoice: TimerChoice
  dockFullscreen: boolean
  dockOpen: boolean
  dockProps: MoyuDockProps
  dockWidth: number
  draft: string
  draftActx: AgentContext | null
  draftLocked: boolean
  draftRate: number
  draftSnapshot: MoyuDraftSnapshot
  draftTimerChoice: TimerChoice
  effectiveEffort: string | undefined
  effortChoices: MoyuEffortChoice[]
  effortLabel: string | undefined
  elapsed: number
  entryReady: boolean
  expandedGroups: Set<number>
  expandedThinking: Set<number>
  fileInputRef: RefObject<HTMLInputElement | null>
  filesMoreBtnRef: RefObject<HTMLButtonElement | null>
  foldedTurns: Set<number>
  hasChapterText: boolean
  hasDraftContent: boolean
  hostPort: MoyuHostPort | null
  idleSettingsBinding: TtsSettingsBinding
  idleStartMode: 'chapterStart' | 'reading'
  idleStartPosLabel: string
  importNotesCount: number
  inputRef: RefObject<HTMLTextAreaElement | null>
  insertCurrentChapterRef: () => void
  jump: (index: number, allowCurrent?: boolean, userIntent?: boolean) => boolean
  launchCatalog: MoyuLaunchCatalog
  launching: boolean
  leftChars: number | null
  listen: ListenScope
  listenAria: string
  listenBtnRef: RefObject<HTMLButtonElement | null>
  listenChapterLabel: string
  listenFace: ListenFace
  listenHalted: number | null
  listenLiveSegments: boolean
  listenPanelOpen: boolean
  listenRate: string
  listenSettingsBtnRef: RefObject<HTMLButtonElement | null>
  listenSettingsView: 'settings' | 'cast'
  listenSources: TtsSourceInfo[] | null
  listenTimerChipValue: string
  locateLiveParagraph: () => void
  matchedSource: TtsSourceInfo | null
  menu: MoyuMenuKey
  modelGroups: { id: string; name: string; routes: readonly MoyuModelRoute[] }[]
  modelRow: MoyuModelRoute | null
  moreBtnRef: RefObject<HTMLButtonElement | null>
  moveChapterActive: (delta: number) => void
  moyuCastActiveFragment: TtsCastActiveFragment | null
  moyuCastCapsule: CastCapsuleReadout | null
  notices: MoyuNotice[]
  onClose: () => void
  onConversationScroll: () => void
  onListen: (options?: ListenStartOptions) => void
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
  onOpenExport: () => void
  openInReader: (index: number) => void
  openPreviewTab: (target: PreviewTarget) => void
  openQuickEntry: (entry: QuickEntry) => void
  openResults: Set<number>
  overlays: ReactNode
  pauseListening: () => void
  permissionAck: boolean
  permissionBtnRef: RefObject<HTMLButtonElement | null>
  permissionConfirm: MoyuPermissionOption | null
  permissionRow: MoyuPermissionOption | null
  phase: MoyuPhase
  pickPermission: (option: MoyuPermissionOption) => void
  playFromReadingPosition: () => Promise<void>
  popupController: MoyuPopupController | null
  popupNav: PopupNav
  prefs: Prefs
  presetBtnRef: RefObject<HTMLButtonElement | null>
  presetRow: MoyuPresetOption | null
  previewTabPathOf: (tab: PreviewTab) => string
  previewTabs: PreviewTab[]
  quickBox: { left: number; top: number; width: number } | null
  quickEntries: QuickEntry[]
  quickOpen: boolean
  readingSlot: number
  readingStatsBtnRef: RefObject<HTMLButtonElement | null>
  refreshListenPlan: () => Promise<void>
  remainingAria: string
  remainingMinutes: number | null
  reportTtsError: (cause: unknown) => void
  resumeFollow: () => void
  revealed: number
  revealMemory: MoyuRevealMemory
  savedDockWidth: number | null
  scene: Pick<ReaderScene, 'exitToShelf' | 'toggle'>
  scrollToBottom: () => void
  searchScope: 'name' | 'nameBody'
  searchSettingsBtnRef: RefObject<HTMLButtonElement | null>
  searchSettingsOpen: boolean
  selectWorkspace: (option: MoyuWorkspaceOption) => void
  setActiveDockTab: Dispatch<SetStateAction<string>>
  setActiveTab: Dispatch<SetStateAction<'chat' | 'trajectory'>>
  setChapterActive: Dispatch<SetStateAction<number>>
  setChapterFilter: Dispatch<SetStateAction<string>>
  setChaptersOpen: Dispatch<SetStateAction<boolean>>
  setComposing: Dispatch<SetStateAction<boolean>>
  setCtxMenu: (menu: MoyuCtxMenu | null) => void
  setDockOpen: Dispatch<SetStateAction<boolean>>
  setExpandedGroups: Dispatch<SetStateAction<Set<number>>>
  setExpandedThinking: Dispatch<SetStateAction<Set<number>>>
  setFoldedTurns: Dispatch<SetStateAction<Set<number>>>
  setListenDraft: Dispatch<SetStateAction<MoyuListenDraft>>
  setListenPanelOpen: Dispatch<SetStateAction<boolean>>
  setListenRate: (rate: number) => void
  setListenSettingsView: Dispatch<SetStateAction<'settings' | 'cast'>>
  setListenTimer: (minutes: number | 'chapter' | null) => void
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setModelChoice: Dispatch<SetStateAction<{ provider: string; model: string; reasoningEffort?: string } | null>>
  setNotices: Dispatch<SetStateAction<MoyuNotice[]>>
  setOpenResults: Dispatch<SetStateAction<Set<number>>>
  setPermissionAck: Dispatch<SetStateAction<boolean>>
  setPermissionChoice: Dispatch<SetStateAction<string | null>>
  setPermissionConfirm: Dispatch<SetStateAction<MoyuPermissionOption | null>>
  setPref: (patch: Partial<Prefs>) => void
  setPresetChoice: Dispatch<SetStateAction<string | null>>
  setQuickOpen: Dispatch<SetStateAction<boolean>>
  setSearchScope: Dispatch<SetStateAction<'name' | 'nameBody'>>
  setSearchSettingsOpen: Dispatch<SetStateAction<boolean>>
  setStageNode: (node: HTMLDivElement | null) => void
  setToast: Dispatch<SetStateAction<string | null>>
  setTrajQuery: Dispatch<SetStateAction<string>>
  setTrajSelected: Dispatch<SetStateAction<string | null>>
  showToBottom: boolean
  skipChapter: (delta: 1 | -1) => Promise<void>
  skipParagraph: (delta: 1 | -1) => Promise<void>
  stageRect: MoyuStageRect | null
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  state: ReaderSessionState
  stopListening: () => void
  streaming: boolean
  submitComposer: () => void
  t: Translate
  tailListenLabel: string
  title: string
  toast: string | null
  toc: ChapterEntry[] | null
  toggleListenPlayback: () => void
  totalChapters: number
  totalChars: number
  trajQuery: string
  trajSelected: string | null
  tts: TtsPlayerState
  turnProjections: MoyuTurnProjection[]
  turns: number[]
  uploadsPending: boolean
  viewsBtnRef: RefObject<HTMLButtonElement | null>
  workspace: MoyuWorkspaceState
  workspaceBtnRef: RefObject<HTMLButtonElement | null>
}

/** 舞台的渲染层：状态、effect 与 ref 全留在 `MoyuStage`；这里只按已算好的读数编排 JSX。 */
export function MoyuStageShell(props: MoyuStageShellProps): ReactNode {
  const {
    activeTab,
    addDraftFiles,
    addTabBtnRef,
    averageChapterChars,
    bookChars,
    bookKey,
    bookProgress,
    bookProgressAria,
    bookProgressDetail,
    bookProgressLabel,
    boundWorkspace,
    chapterActiveSafe,
    chapterBtnRef,
    chapterChars,
    chapterDetailBtnRef,
    chapterFilter,
    chapterFraction,
    chapterListRef,
    chapterMinutes,
    chapterOptions,
    chapterProgressAria,
    chapterProgressLabel,
    chaptersOpen,
    clockRef,
    closeOtherPreviewTabs,
    closePreviewTab,
    closeQuickOpen,
    commandBtnRef,
    commandController,
    composerReady,
    composing,
    conversationRef,
    copyPath,
    ctxMenu,
    currentChapter,
    currentContent,
    currentLoadError,
    currentProjection,
    displayedEngineId,
    displayedEngineLabel,
    displayedRate,
    displayedTimerChoice,
    dockFullscreen,
    dockOpen,
    dockProps,
    dockWidth,
    draft,
    draftActx,
    draftLocked,
    draftRate,
    draftSnapshot,
    draftTimerChoice,
    effectiveEffort,
    effortChoices,
    effortLabel,
    elapsed,
    entryReady,
    expandedGroups,
    expandedThinking,
    fileInputRef,
    filesMoreBtnRef,
    foldedTurns,
    hasChapterText,
    hasDraftContent,
    hostPort,
    idleSettingsBinding,
    idleStartMode,
    idleStartPosLabel,
    importNotesCount,
    inputRef,
    insertCurrentChapterRef,
    jump,
    launchCatalog,
    launching,
    leftChars,
    listen,
    listenAria,
    listenBtnRef,
    listenChapterLabel,
    listenFace,
    listenHalted,
    listenLiveSegments,
    listenPanelOpen,
    listenRate,
    listenSettingsBtnRef,
    listenSettingsView,
    listenSources,
    listenTimerChipValue,
    locateLiveParagraph,
    matchedSource,
    menu,
    modelGroups,
    modelRow,
    moreBtnRef,
    moveChapterActive,
    moyuCastActiveFragment,
    moyuCastCapsule,
    notices,
    onClose,
    onConversationScroll,
    onListen,
    onNavigate,
    onOpenExport,
    openInReader,
    openPreviewTab,
    openQuickEntry,
    openResults,
    overlays,
    pauseListening,
    permissionAck,
    permissionBtnRef,
    permissionConfirm,
    permissionRow,
    phase,
    pickPermission,
    playFromReadingPosition,
    popupController,
    popupNav,
    prefs,
    presetBtnRef,
    presetRow,
    previewTabPathOf,
    previewTabs,
    quickBox,
    quickEntries,
    quickOpen,
    readingSlot,
    readingStatsBtnRef,
    refreshListenPlan,
    remainingAria,
    remainingMinutes,
    reportTtsError,
    resumeFollow,
    revealed,
    revealMemory,
    savedDockWidth,
    scene,
    scrollToBottom,
    searchScope,
    searchSettingsBtnRef,
    searchSettingsOpen,
    selectWorkspace,
    setActiveDockTab,
    setActiveTab,
    setChapterActive,
    setChapterFilter,
    setChaptersOpen,
    setComposing,
    setCtxMenu,
    setDockOpen,
    setExpandedGroups,
    setExpandedThinking,
    setFoldedTurns,
    setListenDraft,
    setListenPanelOpen,
    setListenRate,
    setListenSettingsView,
    setListenTimer,
    setMenu,
    setModelChoice,
    setNotices,
    setOpenResults,
    setPermissionAck,
    setPermissionChoice,
    setPermissionConfirm,
    setPref,
    setPresetChoice,
    setQuickOpen,
    setSearchScope,
    setSearchSettingsOpen,
    setStageNode,
    setToast,
    setTrajQuery,
    setTrajSelected,
    showToBottom,
    skipChapter,
    skipParagraph,
    stageRect,
    startMoyuListen,
    state,
    stopListening,
    streaming,
    submitComposer,
    t,
    tailListenLabel,
    title,
    toast,
    toc,
    toggleListenPlayback,
    totalChapters,
    totalChars,
    trajQuery,
    trajSelected,
    tts,
    turnProjections,
    turns,
    uploadsPending,
    viewsBtnRef,
    workspace,
    workspaceBtnRef,
  } = props

  const mirrorRef = useRef<HTMLDivElement | null>(null)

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
      const duration = durationParts(seconds, t)
        .map((part) => part.text)
        .join('')
      const tokInput = t('reader.moyu.unit.tokApprox', { value: tokOf(chars) })
      const revealedChars = chapterIndex === currentChapter && streaming ? revealed : chars
      const tokOutput = t('reader.moyu.unit.tokApprox', { value: tokOf(revealedChars) })
      const bodyText = projection.blocks
        .flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
        .join('\n\n')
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

  const sendButtonLabel = launching ? t('reader.moyu.composer.sending') : t('reader.moyu.composer.send')
  const conflictSessionId = draftSnapshot.status === 'conflict' ? draftSnapshot.sessionId : null
  const recoverySessionId =
    draftSnapshot.status === 'conflict' || draftSnapshot.status === 'accepted' ? draftSnapshot.sessionId : null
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
  const currentChapterLabel =
    rawChapterName === '' ? t('reader.chapterFallback', { n: currentChapter + 1 }) : rawChapterName

  /* 草稿上的 token（宿主口径）：领头的激活命令是一枚 chip，`/名称`、`@路径` 是文本引用。
     textarea 染不了分段，像素交给镜面层；这里只算区间与切段。扫描是每帧要跑的纯函数，
     但 70ms 的揭示 tick 也会重渲染这台舞台，按四份输入记忆化。 */
  const claimToken = draftSnapshot.claim?.token ?? ''
  const draftSegments = useMemo(
    () =>
      moyuDraftSegments(
        draft,
        moyuDraftTokens(draft, {
          commandToken: draftSnapshot.claim?.token,
          occurrences: draftSnapshot.occurrences,
          lexicon: draftSnapshot.lexicon,
        }),
      ),
    [draft, draftSnapshot.claim?.token, draftSnapshot.occurrences, draftSnapshot.lexicon],
  )
  /* 宿主 claimActive 的同一判据（InputBar.tsx）：参数还空着时把命令自己的提示画在 token 后面，
     有字就收起。文案只取机器自带的那份 `claim.hint`——宿主还会按命令名查一张翻译表，
     那是宿主 locale 自己的资产，本插件不复制。 */
  const claimActive =
    (draftSnapshot.phase === 'claimed' || draftSnapshot.phase === 'submitting') &&
    draftSnapshot.claim !== undefined &&
    draft.startsWith(claimToken)
  const claimHint =
    claimActive && draftSnapshot.claim?.hint !== undefined && draft.slice(claimToken.length).trim() === ''
      ? draftSnapshot.claim.hint
      : null

  /* 组合期间镜面层被撤下（`mirrorRef` 为空），重挂后把 textarea 的滚动位置补回去——
     否则长草稿在输入法结束的瞬间会短暂错位。 */
  useEffect(() => {
    const mirror = mirrorRef.current
    const box = inputRef.current
    if (mirror === null || box === null) return
    mirror.scrollTop = box.scrollTop
  }, [composing, draft, inputRef])

  const renderTurn = (turnIndex: number, isLatest: boolean): ReactNode => (
    <MoyuTurn
      turnIndex={turnIndex}
      isLatest={isLatest}
      bookKey={bookKey}
      title={title}
      state={state}
      prefs={prefs}
      listen={listen}
      listenFace={listenFace}
      clockRef={clockRef}
      currentChapter={currentChapter}
      currentLoadError={currentLoadError}
      elapsed={elapsed}
      revealed={revealed}
      streaming={streaming}
      toc={toc}
      turnProjections={turnProjections}
      revealMemory={revealMemory}
      expandedGroups={expandedGroups}
      expandedThinking={expandedThinking}
      foldedTurns={foldedTurns}
      openResults={openResults}
      t={t}
      tailListenLabel={tailListenLabel}
      jump={jump}
      toggleFolded={toggleFolded}
      toggleGroup={toggleGroup}
      toggleThinking={toggleThinking}
      toggleResult={toggleResult}
      openPreviewTab={openPreviewTab}
      startMoyuListen={startMoyuListen}
      onNavigate={onNavigate}
      toggleListenPlayback={toggleListenPlayback}
    />
  )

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

  const flowItems = turns.map((chapterIndex, idx) => renderTurn(chapterIndex, idx === turns.length - 1))

  const ctxMenuItems = (target: MoyuCtxTarget): ReactNode =>
    ctxMenuItemsOf({
      target,
      setCtxMenu,
      t,
      previewTabs,
      closePreviewTab,
      closeOtherPreviewTabs,
      copyPath,
      previewTabPathOf,
      toc,
      jump,
      openPreviewTab,
      openInReader,
    })

  const composerSeat = (isOverlay: boolean): ReactNode => (
    <MoyuComposerSeat
      isOverlay={isOverlay}
      addDraftFiles={addDraftFiles}
      bookChars={bookChars}
      bookProgress={bookProgress}
      bookProgressAria={bookProgressAria}
      bookProgressLabel={bookProgressLabel}
      boundWorkspace={boundWorkspace}
      chapterBtnRef={chapterBtnRef}
      chapterChars={chapterChars}
      chapterDetailBtnRef={chapterDetailBtnRef}
      chapterProgressAria={chapterProgressAria}
      chapterProgressLabel={chapterProgressLabel}
      claimHint={claimHint}
      commandBtnRef={commandBtnRef}
      commandController={commandController}
      composerPlaceholder={composerPlaceholder}
      composerReady={composerReady}
      composing={composing}
      conflictSessionId={conflictSessionId}
      currentChapterLabel={currentChapterLabel}
      draft={draft}
      draftActx={draftActx}
      draftLocked={draftLocked}
      draftSegments={draftSegments}
      draftSnapshot={draftSnapshot}
      effectiveEffort={effectiveEffort}
      effortChoices={effortChoices}
      effortLabel={effortLabel}
      entryReady={entryReady}
      fileInputRef={fileInputRef}
      hasChapterText={hasChapterText}
      inputRef={inputRef}
      insertCurrentChapterRef={insertCurrentChapterRef}
      launchCatalog={launchCatalog}
      launching={launching}
      listen={listen}
      listenAria={listenAria}
      listenBtnRef={listenBtnRef}
      listenHalted={listenHalted}
      listenLiveSegments={listenLiveSegments}
      listenRate={listenRate}
      menu={menu}
      mirrorRef={mirrorRef}
      modelGroups={modelGroups}
      modelRow={modelRow}
      notices={notices}
      permissionBtnRef={permissionBtnRef}
      permissionRow={permissionRow}
      popupController={popupController}
      popupNav={popupNav}
      presetBtnRef={presetBtnRef}
      presetRow={presetRow}
      readingStatsBtnRef={readingStatsBtnRef}
      recoverySessionId={recoverySessionId}
      remainingAria={remainingAria}
      remainingMinutes={remainingMinutes}
      sendButtonLabel={sendButtonLabel}
      sendDisabled={sendDisabled}
      setChapterFilter={setChapterFilter}
      setComposing={setComposing}
      setListenPanelOpen={setListenPanelOpen}
      setMenu={setMenu}
      setModelChoice={setModelChoice}
      setNotices={setNotices}
      setPermissionChoice={setPermissionChoice}
      setToast={setToast}
      submitComposer={submitComposer}
      t={t}
      tts={tts}
      workspaceBtnRef={workspaceBtnRef}
    />
  )

  return (
    <div
      ref={setStageNode}
      className={[
        'novel-moyu-stage',
        dockOpen ? 'has-dock is-dock-open' : '',
        dockFullscreen ? 'is-dock-fullscreen' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-novel-moyu
      role="dialog"
      aria-modal="true"
      aria-label={`${title} · ${t('prefs.readingMode.moyu')}`}
      style={
        {
          ...(stageRect === null
            ? {}
            : {
                left: stageRect.left,
                top: stageRect.top,
                width: stageRect.width,
                height: stageRect.height,
              }),
          // 舞台尚未量到（首帧）且没有记忆宽度时用比例兜底，等实测后换成钳过的像素值。
          '--novel-moyu-dock-w':
            stageRect === null && savedDockWidth === null ? `${MOYU_DOCK_DEFAULT_RATIO * 100}%` : `${dockWidth}px`,
        } as CSSProperties
      }
    >
      <div className="novel-moyu-shell">
        <main className="novel-moyu-main">
          <MoyuStageHeader
            t={t}
            title={title}
            onExitToShelf={() => scene.exitToShelf()}
            menu={menu}
            setMenu={setMenu}
            moreBtnRef={moreBtnRef}
            dockOpen={dockOpen}
            setDockOpen={setDockOpen}
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            viewsBtnRef={viewsBtnRef}
          />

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
                      {currentContent !== null && totalChars === 0 && (
                        <div className="novel-moyu-p">{t('reader.moyu.empty')}</div>
                      )}
                      {state.loadingIdx !== null && <div className="novel-moyu-running">{t('common.loading')}</div>}
                      {phase === 'complete' && <div className="novel-moyu-running">{t('reader.endOfBook')}</div>}
                    </div>
                  </div>
                </div>

                {showToBottom && (
                  <div className="novel-moyu-to-bottom-slot">
                    <MoyuTooltip label={t('reader.moyu.toBottom')} side="top">
                      <button
                        type="button"
                        className="novel-moyu-to-bottom"
                        aria-label={t('reader.moyu.toBottom')}
                        onClick={scrollToBottom}
                      >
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
          title={
            permissionConfirm.value === 'auto'
              ? t('reader.moyu.launch.confirmAutoTitle')
              : t('reader.moyu.launch.confirmFullTitle')
          }
          onClose={() => {
            setPermissionConfirm(null)
            setPermissionAck(false)
          }}
          actions={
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
          }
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

      {toast !== null && (
        <div className="novel-moyu-toast" role="status">
          {toast}
        </div>
      )}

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
