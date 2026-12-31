import { useCallback, useMemo, useRef } from 'react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import { useCopy } from '../../copy/index.js'
import type { ReadingProbe } from '../../reader/reading-probe.js'
import type { ReaderScene, ReaderSceneState } from '../../reader/reader-scene.js'
import type { ReaderSession, ReaderSessionState } from '../../reader/reader-session.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ReaderFollowSurface } from '../../tts/follow-controller.js'
import type { ListenStartOptions } from '../../tts/player.js'
import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { MoyuClock } from '../clock.js'
import { MOYU_DOCK_DEFAULT_RATIO } from '../geometry.js'
import { moyuRevealMemoryOf } from '../reveal.js'
import { pageActions } from '../../reader/reading-layout.js'
import { useDialogContract } from '../../ui/dialog.js'
import { EMPTY_PROJECTION, useMoyuTurnProjections } from './moyu-stage-projection.js'
import { dockMetricsOf, focusDockTabOrTree as focusDockTabOrTreeOf, useMoyuStageShell } from './stage-shell-view.js'
import { MoyuStageProvider, useChatSlice, useComposerSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'
import type { MoyuStageReaderModel, MoyuStageRuntime } from './stage-context.js'
import { useMoyuChatDomain } from '../chat-follow.js'
import type { MoyuChatReactionSlices } from '../chat-follow.js'
import { useMoyuChatReactions } from '../chat-follow.js'
import { MoyuComposerSession } from '../composer-session.js'
import type { MoyuComposerEnv, MoyuComposerShellBridge } from '../composer-session.js'
import { useMoyuComposerBridge } from '../composer-session.js'
import { moyuDraftStore } from '../draft.js'
import { moyuHostStore, moyuWorkspaceStore } from '../host.js'
import { MoyuStageHeader } from './MoyuStageHeader.js'
import { MoyuChat } from './MoyuChat.js'
import { MoyuDock } from './MoyuDock.js'
import { MoyuChapterMenus } from './MoyuChapterMenus.js'
import { MoyuListenMenu } from './MoyuListenMenu.js'
import { MoyuChromeMenus } from './MoyuChromeMenus.js'
import { MoyuQuickOpen } from './MoyuQuickOpen.js'
import { MoyuPermissionDialog } from './MoyuComposer.js'
import { ListenFromButton, useListenFromParagraph } from '../../reader/views/listen-from-paragraph.js'
import { moyuDraftAudioOverrides } from './stage-shell-view.js'
import { useQuickEntries } from './moyu-quick-entries.js'
import { chapterFileName } from '../stream.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { MOYU_MODAL } from '../../ui/shortcuts.js'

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
  /** 跟读让位状态的窄口（见 `ReaderFollowSurface`）：舞台不自己存「用户接管过没有」。 */
  follow: ReaderFollowSurface
}

function useStageRuntime(props: MoyuStageProps): MoyuStageRuntime {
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
    onClose,
    probePositionRef,
    follow,
    sourceId,
  } = props
  const t = useCopy()
  const { shell, refs } = useMoyuStageShell(props.defaultDockOpen)
  const currentChapter = state.currentChapter
  const toc = state.toc
  const currentContent = state.chapters[currentChapter] ?? null
  const currentLoadError = currentContent === null && state.loadingIdx !== currentChapter ? state.error : null
  const turnProjections = useMoyuTurnProjections(state.chapters, toc, bookKey)
  const currentProjection = turnProjections[currentChapter] ?? EMPTY_PROJECTION
  const totalChars = currentProjection.total
  const turns = useMemo<number[]>(
    () => (toc === null || (currentContent === null && currentLoadError === null) ? [] : [currentChapter]),
    [toc, currentChapter, currentContent, currentLoadError],
  )
  const clockRef = useRef<MoyuClock>(new MoyuClock())
  const revealMemory = useMemo(() => moyuRevealMemoryOf(bookKey), [bookKey])
  const actions = pageActions(state.layout, currentContent, sourceId)

  const shellBridge = useMemo<MoyuComposerShellBridge>(
    () => ({
      openMenu: (menu) => shell.openMenu(menu),
      closeMenu: () => shell.closeMenu(),
      closePresetMenuIfHidden: () => shell.closeMenuIf('preset'),
      showToast: (message) => shell.showToast(message),
    }),
    [shell],
  )
  const composerEnv = useMemo<Omit<MoyuComposerEnv, 'hostPort' | 'workspace' | 'draftSnapshot'>>(
    () => ({ t, title, toc, currentChapter, shell: shellBridge }),
    [t, title, toc, currentChapter, shellBridge],
  )
  const composerRef = useRef<MoyuComposerSession | null>(null)
  if (composerRef.current === null) {
    composerRef.current = new MoyuComposerSession({
      ...composerEnv,
      hostPort: moyuHostStore.get().port,
      workspace: moyuWorkspaceStore.get(),
      draftSnapshot: moyuDraftStore.get(),
    })
  }
  const composer = composerRef.current

  const chat = useMoyuChatDomain({
    bookKey,
    session,
    pageTarget: state.pageTarget ?? null,
    currentChapter,
    toc,
    currentContent,
    currentLoadError,
    currentProjection,
    turns,
    prefs,
    listen,
    follow,
    revealMemory,
    totalChars,
    treeRef: refs.tree,
    listenSettingsBtnRef: refs.listenSettingsBtn,
    ...(probePositionRef === undefined ? {} : { probePositionRef }),
    onClose,
    shell,
  })

  useIsomorphicLayoutEffect(() => {
    shell.syncVolatile({ sceneState, streaming: shell.current().streaming })
  }, [shell, sceneState])

  const reader = useMemo<MoyuStageReaderModel>(
    () => ({
      t,
      bookKey,
      title,
      sourceId,
      state,
      toc,
      prefs,
      scene,
      sceneState,
      listen,
      importNotesCount,
      turnProjections,
      currentProjection,
      totalChars,
      currentContent,
      currentLoadError,
      turns,
      actions,
      clockRef,
      revealMemory,
    }),
    [
      t,
      bookKey,
      title,
      sourceId,
      state,
      toc,
      prefs,
      scene,
      sceneState,
      listen,
      importNotesCount,
      turnProjections,
      currentProjection,
      totalChars,
      currentContent,
      currentLoadError,
      turns,
      actions,
      revealMemory,
    ],
  )

  const focusDockTabOrTree = useCallback((): void => focusDockTabOrTreeOf(refs), [refs])

  return {
    props,
    shell,
    refs,
    composer,
    chat,
    reader,
    composerEnv,
    focusDockTabOrTree,
  }
}

export function MoyuStage(props: MoyuStageProps): ReactNode {
  const runtime = useStageRuntime(props)
  return (
    <MoyuStageProvider runtime={runtime}>
      <MoyuBridgeLayer />
      <MoyuChatReactionsLayer />
      <MoyuStageLayout />
    </MoyuStageProvider>
  )
}

function MoyuBridgeLayer(): null {
  const runtime = useMoyuRuntime()
  useMoyuComposerBridge(runtime.composer, runtime.composerEnv)
  return null
}

function MoyuChatReactionsLayer(): null {
  const runtime = useMoyuRuntime()
  const revealed = useChatSlice((s) => s.revealed)
  const streaming = useChatSlice((s) => s.streaming)
  const activeTab = useShellSlice((s) => s.activeTab)
  const menu = useShellSlice((s) => s.menu)
  const dockOpen = useShellSlice((s) => s.dockOpen)
  const activeDockTab = useShellSlice((s) => s.activeDockTab)
  const listenPanelOpen = useShellSlice((s) => s.listenPanelOpen)
  const slices: MoyuChatReactionSlices = {
    revealed,
    streaming,
    activeTab,
    menu,
    dockOpen,
    activeDockTab,
    listenPanelOpen,
    listenFollowOwns: runtime.chat.listenFollowOwns,
    turns: runtime.reader.turns,
    totalChars: runtime.reader.totalChars,
    paragraphCount: runtime.reader.currentProjection.paragraphCount,
  }
  useMoyuChatReactions(runtime.chat, runtime.shell, runtime.props, slices)
  return null
}

/** 舞台根布局：只订阅自己渲染的根层几何/坞开关切片，其余子视图各自订阅。 */
function MoyuStageLayout(): ReactNode {
  const runtime = useMoyuRuntime()
  const { props, shell, refs, reader, composer } = runtime
  const stageRect = useShellSlice((s) => s.stageRect)
  const dockOpen = useShellSlice((s) => s.dockOpen)
  const dockFullscreen = useShellSlice((s) => s.dockFullscreen)
  const savedDockWidth = useShellSlice((s) => s.savedDockWidth)
  const dragDockWidth = useShellSlice((s) => s.dragDockWidth)
  const { dockWidth } = dockMetricsOf({ stageRect, savedDockWidth, dragDockWidth })

  useDialogContract({
    stage: true,
    panelRef: refs.stageRoot,
    onClose: () => {
      shell.handleStageEsc({
        sceneState: props.sceneState,
        streaming: shell.current().streaming,
        hasOverlay: () => composer.hasOverlay(),
        dismissOverlays: () => composer.dismissOverlays(),
        focusDockTabOrTree: runtime.focusDockTabOrTree,
        focusTree: () => refs.tree.current?.focus(),
        completeReveal: runtime.chat.completeReveal,
        onClose: props.onClose,
      })
    },
  })

  return (
    <div
      ref={refs.stageRoot}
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
      data-shortcut-modal={MOYU_MODAL}
      aria-label={`${reader.title} · ${reader.t('prefs.readingMode.moyu')}`}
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
          <MoyuStageHeader />
          <div className="novel-moyu-body">
            <MoyuChat />
          </div>
        </main>
        {dockOpen && <MoyuDock />}
      </div>

      <MoyuListenFromLayer />
      {props.overlays}
      <MoyuPermissionDialog />
      <MoyuChapterMenus />
      <MoyuListenMenu />
      <MoyuChromeMenus />
      <MoyuToastLayer />
      <MoyuQuickOpenLayer />
    </div>
  )
}

function MoyuToastLayer(): ReactNode {
  const toast = useShellSlice((s) => s.toast)
  if (toast === null) return null
  return (
    <div className="novel-moyu-toast" role="status">
      {toast}
    </div>
  )
}

function MoyuListenFromLayer(): ReactNode {
  const runtime = useMoyuRuntime()
  const { props, refs, chat } = runtime
  const activeTab = useShellSlice((s) => s.activeTab)
  const menu = useShellSlice((s) => s.menu)
  const ctxMenu = useShellSlice((s) => s.ctxMenu)
  const quickOpen = useShellSlice((s) => s.quickOpen)
  const listenDraft = useShellSlice((s) => s.listenDraft)
  const permissionConfirm = useComposerSlice((s) => s.permissionConfirm)
  const { bookKey, state, listen, sceneState, onListenFrom } = props
  const currentChapter = state.currentChapter
  const listenFrom = useListenFromParagraph({
    containerRef: chat.conversationRef,
    mountRef: refs.stageRoot,
    kind: 'moyu',
    liveActive: listen.showing && listen.busy,
    suppressed:
      activeTab !== 'chat' ||
      menu !== null ||
      ctxMenu !== null ||
      quickOpen ||
      sceneState.surface !== null ||
      sceneState.askShelf ||
      permissionConfirm !== null,
    resetKey: `${bookKey}:${currentChapter}`,
  })
  const startMoyuListenFrom = useCallback(
    (chapterIndex: number, paragraphIndex: number): void => {
      onListenFrom(chapterIndex, paragraphIndex, moyuDraftAudioOverrides(listenDraft))
    },
    [onListenFrom, listenDraft],
  )
  return (
    <ListenFromButton
      at={listenFrom.at}
      variant="moyu"
      buttonHandlers={listenFrom.buttonHandlers}
      onClear={listenFrom.clear}
      onListen={(at) => startMoyuListenFrom(at.chapterIndex, at.paragraphIndex)}
    />
  )
}

function MoyuQuickOpenLayer(): ReactNode {
  const runtime = useMoyuRuntime()
  const { shell, refs, reader } = runtime
  const open = useShellSlice((s) => s.quickOpen)
  const anchor = useShellSlice((s) => s.quickBox)
  const chapterFiles = useMemo(
    () =>
      (reader.state.toc ?? []).map((entry, index) => ({
        index,
        name: entry.name,
        fileName: chapterFileName(index, entry.name),
      })),
    [reader.state.toc],
  )
  const { quickEntries, openQuickEntry } = useQuickEntries({
    chapterFiles,
    toc: reader.state.toc,
    openPreviewTab: (target) => shell.openPreviewTab(target),
    focusDockTabOrTree: runtime.focusDockTabOrTree,
  })
  const onClose = useCallback(
    (cause: 'escape' | 'outside' = 'escape'): void => {
      shell.closeQuickOpen()
      if (cause !== 'outside') runtime.focusDockTabOrTree()
    },
    [shell, runtime],
  )
  return (
    <MoyuQuickOpen
      open={open}
      anchor={anchor}
      entries={quickEntries}
      onClose={onClose}
      onPick={openQuickEntry}
      ignoreRef={refs.addTabBtn}
    />
  )
}
