import { skipKey } from '../../app/util.js'
import { type MoyuStageProps, useMoyuStageBindings } from './use-moyu-stage-bindings.js'
import { type ReactNode, useCallback, useEffect, useMemo, useRef } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { isPinnedToTail } from '../stream.js'
import { useChapterIndex } from './moyu-chapter-index.js'
import { useMoyuLaunch } from './use-moyu-launch.js'
import { useMoyuDraftBinding } from './use-moyu-draft-binding.js'
import { useMoyuListenReadout } from './use-moyu-listen-readout.js'
import { useMoyuScroll } from './use-moyu-scroll.js'
import { useMoyuSubmit } from './use-moyu-submit.js'
import { useMoyuDockMetrics } from './use-moyu-dock-metrics.js'
import { useMoyuReadingSample } from './use-moyu-reading-sample.js'
import { useMoyuChapterNav } from './use-moyu-chapter-nav.js'
import { useMoyuListenFollow } from './use-moyu-listen-follow.js'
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

import { setPref, useStore } from '../../app/store.js'

import {
  pauseListening,
  playFromReadingPosition,
  refreshListenPlan,
  setListenRate,
  setListenTimer,
  skipChapter,
  skipParagraph,
  stopListening,
} from '../../tts/player.js'

import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'
import { panelShelf } from '../../shelf/panel-shelf.js'
import { classifyFollow } from '../../tts/follow-controller.js'

import type { PreviewTab } from './types.js'
import { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect } from '../stage-chrome.js'

export { EscStopSequence, deriveMoyuEscState, escLayerOf, measureMoyuStageRect }
export type { MoyuEscAction, MoyuEscState, MoyuLayerSource, MoyuStageRect } from '../stage-chrome.js'
export { MoyuOverlayLayer } from './moyu-parts.js'
export type { MoyuStageProps, MoyuFollowPort } from './use-moyu-stage-bindings.js'
export function MoyuStage(props: MoyuStageProps): ReactNode {
  const model = useStageModel(props)
  return <MoyuStageShell {...model} />
}

export type MoyuStageModel = ReturnType<typeof useStageModel>

function controlOwnsKey(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest('input,textarea,button,select,a[href],[role="separator"],[role="button"]') !== null)
  )
}

function useStageModel(props: MoyuStageProps) {
  const bindings = useMoyuStageBindings(props)
  const {
    completeReveal,
    onClose,
    onTtsError,
    setActiveTab,
    setChapterFilter,
    setDockOpen,
    setExpandedGroups,
    setExpandedThinking,
    setFoldedTurns,
    setListenDraft,
    setListenPanelOpen,
    setOpenResults,
    setShowToBottom,
    setToast,
    takeOverFollow,
  } = bindings
  const resetForBook = useCallback(() => {
    setFoldedTurns(new Set())
    setExpandedThinking(new Set())
    setOpenResults(new Set())
    setExpandedGroups(new Set())
  }, [setExpandedGroups, setExpandedThinking, setFoldedTurns, setOpenResults])
  const visited = useMoyuVisited({
    bookKey: bindings.bookKey,
    currentChapter: bindings.currentChapter,
    toc: bindings.toc,
    currentContent: bindings.currentContent,
    currentLoadError: bindings.currentLoadError,
    resetForBook,
  })
  const hasRevealedContent = bindings.revealed > 0
  const { sampleReadingPosition } = useMoyuReadingSample({
    conversationRef: bindings.conversationRef,
    currentChapter: bindings.currentChapter,
    activeTab: bindings.activeTab,
    probePositionRef: bindings.probePositionRef,
    setReadingPos: bindings.setReadingPos,
    setChapterTail: bindings.setChapterTail,
    bookKey: bindings.bookKey,
    currentContent: bindings.currentContent,
    paragraphCount: bindings.currentProjection.paragraphCount,
    hasRevealedContent,
    streaming: bindings.streaming,
  })

  useEffect(() => {
    if (bindings.listen.showing) setListenDraft({})
  }, [bindings.listen.showing, setListenDraft])

  useIsomorphicLayoutEffect(() => {
    if (bindings.menu !== 'listen') {
      bindings.wasListenPanelOpenRef.current = false
      return
    }
    if (bindings.wasListenPanelOpenRef.current && !bindings.listenPanelOpen) {
      bindings.wasListenPanelOpenRef.current = false
      bindings.listenSettingsBtnRef.current?.focus()
      return
    }
    bindings.wasListenPanelOpenRef.current = bindings.listenPanelOpen
  }, [bindings.menu, bindings.listenPanelOpen])

  useEffect(() => {
    if (!bindings.listen.showing) {
      bindings.lastMoyuListenRef.current = null
      bindings.followRef.current.resume()
      return
    }
    const next = { chapterIndex: bindings.listen.chapterIndex, paragraphIndex: bindings.listen.paragraphIndex }
    const prev = bindings.lastMoyuListenRef.current
    bindings.lastMoyuListenRef.current = next
    if (prev === null) {
      // 新会话首拍：跟随回到默认开（与滚动 / 翻页的 onSessionChange 同口径）。
      bindings.followRef.current.resume()
    } else {
      const advance = classifyFollow(
        { index: prev.chapterIndex, paragraphIndex: prev.paragraphIndex },
        { index: next.chapterIndex, paragraphIndex: next.paragraphIndex },
      )
      // 显式 seek / 跳段 / 跳章是「重新接上」：清掉让位；自然推进不清。
      if (advance === 'explicit') bindings.followRef.current.resume()
    }
    if (bindings.followRef.current.yielded) return
    if (bindings.listen.chapterIndex !== bindings.currentChapter) {
      bindings.pendingScrollTurnRef.current = bindings.listen.chapterIndex
      bindings.session.requestJump(bindings.listen.chapterIndex)
    }
  }, [
    bindings.listen.showing,
    bindings.listen.chapterIndex,
    bindings.listen.paragraphIndex,
    bindings.currentChapter,
    bindings.session,
    bindings.lastMoyuListenRef,
    bindings.followRef,
    bindings.pendingScrollTurnRef,
  ])

  /** Space 补完（保留、不上屏）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event)) return
      if (event.key !== ' ' || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.repeat) return
      const ui = bindings.uiRef.current
      if (!ui.streaming || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
      if (controlOwnsKey(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      completeReveal()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [bindings.uiRef, completeReveal])

  const jump = useCallback(
    (index: number, allowCurrent = false, userIntent = true): boolean => {
      if (
        bindings.toc === null ||
        index < 0 ||
        index >= bindings.toc.length ||
        (!allowCurrent && index === bindings.currentChapter)
      )
        return false
      // 用户主动跳章 = reader took over：后续播放推进不再把视口拉回正在念的章，直到「定位」或重新起播。
      if (userIntent) takeOverFollow()
      bindings.pendingScrollTurnRef.current = index
      bindings.session.requestJump(index)
      setActiveTab('chat')
      return true
    },
    [
      bindings.toc,
      bindings.currentChapter,
      bindings.pendingScrollTurnRef,
      bindings.session,
      takeOverFollow,
      setActiveTab,
    ],
  )

  /** 键盘左右方向键翻章（非输入控件 / 非分隔条 / 无菜单 / 无阅读浮层时才响应）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event) || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const ui = bindings.uiRef.current
      if (bindings.activeTab !== 'chat' || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf)
        return
      if (controlOwnsKey(event.target)) return
      event.preventDefault()
      jump(bindings.currentChapter + (event.key === 'ArrowRight' ? 1 : -1))
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [bindings.activeTab, bindings.currentChapter, bindings.uiRef, jump])

  /** 文件树行的主语是**目录项**：点章节文件＝跳到那一章（同样的 `jump` 通路：过在载闸 → 落进度 →
   *  对话流滚到该轮）。窄屏文件坞是覆盖抽屉，跳完收起它才看得见正文；宽屏保持展开（`ADR-0110`）。
   *  只读的「查看文件」通道留在 `+` 添加菜单与对话流读取行的 fileLink。 */
  const jumpFromTree = useCallback(
    (index: number): void => {
      if (!jump(index)) return
      if (bindings.narrowStage) setDockOpen(false)
    },
    [jump, bindings.narrowStage, setDockOpen],
  )

  const previewTabNameOf = (tab: PreviewTab): string => previewTabNameOfOf(tab, bindings.toc)
  const previewTabPathOf = (tab: PreviewTab): string => previewTabPathOfOf(tab, bindings.toc)
  const tabIconOf = (tab: PreviewTab, base: string): ReactNode => tabIconOfOf(tab, base, bindings.t)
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
  const followTailRef = useRef(bindings.prefs.moyuReveal === 'stream')

  useEffect(() => {
    const target = bindings.pendingScrollTurnRef.current
    if (target === null) return
    const frame = window.requestAnimationFrame(() => {
      const container = bindings.conversationRef.current
      const node = container?.querySelector<HTMLElement>(`[data-turn-index="${target}"]`) ?? null
      if (container !== null && node !== null) {
        if (bindings.uiRef.current.streaming) {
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
      bindings.pendingScrollTurnRef.current = null
    })
    return () => window.cancelAnimationFrame(frame)
  }, [
    bindings.turns,
    bindings.currentChapter,
    bindings.activeTab,
    sampleReadingPosition,
    bindings.pendingScrollTurnRef,
    bindings.conversationRef,
    bindings.uiRef,
    setShowToBottom,
  ])

  /** 正文增长：跟读中贴底；让位后只维护「回到底部」的浮出条件。 */
  useEffect(() => {
    const node = bindings.conversationRef.current
    if (node === null) return
    // 听书跟段期间视口归播放推进：贴底会把正在念的段顶出去，也与跟段 effect 每 tick 互相拉扯。
    if (followTailRef.current && !bindings.listenFollowOwns) {
      node.scrollTop = node.scrollHeight
      setShowToBottom(false)
      return
    }
    setShowToBottom(bindings.listenFollowOwns ? false : !isPinnedToTail(node))
  }, [
    bindings.revealed,
    bindings.turns,
    bindings.currentChapter,
    bindings.activeTab,
    bindings.conversationRef,
    setShowToBottom,
    bindings.listenFollowOwns,
  ])

  /** 切章时树自动滚到当前行。 */
  useEffect(() => {
    if (!bindings.dockOpen || bindings.activeDockTab !== 'files') return
    const frame = window.requestAnimationFrame(() => {
      const tree = bindings.treeRef.current
      const row = tree?.querySelector<HTMLElement>(`[data-chapter-file="${bindings.currentChapter}"]`)
      if (tree !== null && row !== null && row !== undefined) {
        const top = row.getBoundingClientRect().top - tree.getBoundingClientRect().top + tree.scrollTop
        tree.scrollTop = Math.max(0, top - tree.clientHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [bindings.currentChapter, bindings.dockOpen, bindings.activeDockTab, bindings.treeRef])

  const { onConversationScroll, scrollToBottom, locateLiveParagraph, updateStripScroll } = useMoyuScroll({
    conversationRef: bindings.conversationRef,
    followTailRef,
    stripTabsRef: bindings.stripTabsRef,
    pendingScrollTurnRef: bindings.pendingScrollTurnRef,
    setShowToBottom,
    setStripScrollSides: bindings.setStripScrollSides,
    sampleReadingPosition,
    resumeFollow: bindings.resumeFollow,
    listenFollowOwns: bindings.listenFollowOwns,
    listen: bindings.listen,
    currentChapter: bindings.currentChapter,
    jump,
  })

  /** 听书跟段：播放推进把视口带到正在念的段；读者滚走即让位，「定位到正在念的段」接回。 */
  useMoyuListenFollow({
    conversationRef: bindings.conversationRef,
    listen: bindings.listen,
    revealed: bindings.revealed,
    owns: bindings.listenFollowOwns,
    takeOver: takeOverFollow,
  })

  useEffect(() => {
    if (!bindings.dockOpen) return
    updateStripScroll()
  }, [bindings.dockOpen, bindings.previewTabs.length, updateStripScroll])

  /** 听书错误既上报又落 Toast（Toast 形态挂真实产者）：文案与其余三个听书面同源（`ttsErrorMessage`
   *  是错误码 → 人话的唯一翻译口，裸码不上屏），`onTtsError` 仍交原始 cause。 */
  const reportTtsError = (cause: unknown): void => {
    onTtsError(cause)
    setToast(ttsErrorMessage(bindings.t, cause))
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
  } = useMoyuDraftBinding({
    hostPort: bindings.hostPort,
    workspace: bindings.workspace,
    draftSnapshot: bindings.draftSnapshot,
    draft: bindings.draft,
    presetChoice: bindings.presetChoice,
    launchCatalog: bindings.launchCatalog,
    developerTools: bindings.hostPort?.developerTools?.isEnabled() ?? true,
    t: bindings.t,
    setMenu: bindings.setMenu,
    setToast,
  })

  useEffect(() => {
    bindings.hasComposerOverlayRef.current = () =>
      commandController?.menu.getSnapshot().open === true || popupController?.state.getSnapshot().open === true
    bindings.dismissComposerOverlaysRef.current = () => {
      if (popupController?.state.getSnapshot().open) popupController.dismiss({ focusComposer: true })
      else commandController?.dismiss()
    }
  }, [bindings.dismissComposerOverlaysRef, bindings.hasComposerOverlayRef, commandController, popupController])

  const { copyPath, addDraftFiles, insertCurrentChapterRef } = useMoyuComposerActions({
    t: bindings.t,
    title: bindings.title,
    setToast,
    toc: bindings.toc,
    currentChapter: bindings.currentChapter,
    draft: bindings.draft,
    commandController,
    setMenu: bindings.setMenu,
    inputRef: bindings.inputRef,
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
    t: bindings.t,
    launchCatalog: bindings.launchCatalog,
    developerTools: bindings.hostPort?.developerTools?.isEnabled() ?? true,
    presetChoice: bindings.presetChoice,
    permissionChoice: bindings.permissionChoice,
    modelChoice: bindings.modelChoice,
    draftSnapshot: bindings.draftSnapshot,
    setMenu: bindings.setMenu,
    setPermissionChoice: bindings.setPermissionChoice,
    setPermissionAck: bindings.setPermissionAck,
    setPermissionConfirm: bindings.setPermissionConfirm,
  })

  const { submitComposer } = useMoyuSubmit({
    hostPort: bindings.hostPort,
    composerReady,
    launchingRef: bindings.launchingRef,
    hasDraftContent,
    boundWorkspace,
    launchChoicesOf,
    setMenu: bindings.setMenu,
    setToast,
    setPresetChoice: bindings.setPresetChoice,
    setPermissionChoice: bindings.setPermissionChoice,
    setModelChoice: bindings.setModelChoice,
    setLaunching: bindings.setLaunching,
    t: bindings.t,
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
    t: bindings.t,
    revealed: bindings.revealed,
    totalChars: bindings.totalChars,
    toc: bindings.toc,
    currentChapter: bindings.currentChapter,
    currentContent: bindings.currentContent,
    currentProjection: bindings.currentProjection,
    readingPos: bindings.readingPos,
    chapterTail: bindings.chapterTail,
    streaming: bindings.streaming,
    turnProjections: bindings.turnProjections,
  })

  const shelfBooks = useStore(panelShelf).books
  const savedListen = useMemo(
    () => shelfBooks?.find((entry) => entry.bookKey === bindings.bookKey)?.listen ?? null,
    [shelfBooks, bindings.bookKey],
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
    t: bindings.t,
    listen: bindings.listen,
    tts: bindings.tts,
    listenFace: bindings.listenFace,
    toc: bindings.toc,
    currentChapter: bindings.currentChapter,
    listenDraft: bindings.listenDraft,
    setListenDraft,
    savedListen,
    listenTimer: bindings.listenTimer,
    onListen: bindings.onListen,
    setListenPanelOpen,
    listenSources: bindings.listenSources,
  })

  const { chapterFiles, chapterOptions, filteredChapters, filteredRootRows } = useChapterIndex({
    toc: bindings.toc,
    t: bindings.t,
    currentChapter: bindings.currentChapter,
    visited,
    filter: bindings.filter,
    hideVisited: bindings.hideVisited,
    searchScope: bindings.searchScope,
    turnProjections: bindings.turnProjections,
    chapterFilter: bindings.chapterFilter,
  })

  const { chapterActiveSafe, moveChapterActive, setChapterActive } = useMoyuChapterNav({
    chapterOptions,
    currentChapter: bindings.currentChapter,
    menu: bindings.menu,
    chapterListRef: bindings.chapterListRef,
  })

  useEffect(() => {
    setChapterFilter('')
    setChapterActive(0)
    setListenDraft({})
    setListenPanelOpen(false)
  }, [bindings.bookKey, setChapterActive, setChapterFilter, setListenDraft, setListenPanelOpen])

  const filesTreeNode = (
    <MoyuFilesTree
      treeRef={bindings.treeRef}
      chaptersOpen={bindings.chaptersOpen}
      setChaptersOpen={bindings.setChaptersOpen}
      filteredChapters={filteredChapters}
      filteredRootRows={filteredRootRows}
      currentChapter={bindings.currentChapter}
      visited={visited}
      filter={bindings.filter}
      jumpFromTree={jumpFromTree}
      openPreviewTab={bindings.openPreviewTab}
      setCtxMenu={bindings.setCtxMenu}
      t={bindings.t}
    />
  )

  const { quickEntries, openQuickEntry } = useQuickEntries({
    chapterFiles,
    toc: bindings.toc,
    openPreviewTab: bindings.openPreviewTab,
    focusDockTabOrTree: bindings.focusDockTabOrTree,
  })

  const matchCount = filteredChapters.length + filteredRootRows.length

  /** 当前预览 tab 的面板：README / 章节 / 布景文件各走一份内容来源。 */
  const activePreviewNode: ReactNode = useMemo(
    () =>
      previewNodeOf({
        activePreview: bindings.activePreview,
        activeDockTab: bindings.activeDockTab,
        t: bindings.t,
        title: bindings.title,
        toc: bindings.toc,
        importNotesCount: bindings.importNotesCount,
        setActiveDockTab: bindings.setActiveDockTab,
        turnProjections: bindings.turnProjections,
        chapters: bindings.state.chapters,
        openInReader,
      }),
    // 章节预览会重建整章正文：揭示 tick 每 70ms 重渲染舞台，不按输入记忆化就等于每帧刷一遍全文。
    [
      bindings.activePreview,
      bindings.activeDockTab,
      bindings.t,
      bindings.title,
      bindings.toc,
      bindings.importNotesCount,
      bindings.setActiveDockTab,
      bindings.turnProjections,
      bindings.state.chapters,
      openInReader,
    ],
  )

  /** 文件坞的 props 面：状态、effect 与 ref 全部留在舞台，坞只负责渲染（见 `MoyuDock`）。 */
  const dockProps: MoyuDockProps = {
    t: bindings.t,
    title: bindings.title,
    dockRef: bindings.dockRef,
    dockFullscreen: bindings.dockFullscreen,
    dockBounds: bindings.dockBounds,
    dockWidth: bindings.dockWidth,
    dockDragRef: bindings.dockDragRef,
    dragDockWidthRef: bindings.dragDockWidthRef,
    setDragDockWidth: bindings.setDragDockWidth,
    commitDockWidth: bindings.commitDockWidth,
    setDockFullscreen: bindings.setDockFullscreen,
    setDockOpen,
    activeDockTab: bindings.activeDockTab,
    setActiveDockTab: bindings.setActiveDockTab,
    previewTabs: bindings.previewTabs,
    activePreviewNode,
    openEditorsOpen: bindings.openEditorsOpen,
    setOpenEditorsOpen: bindings.setOpenEditorsOpen,
    closePreviewTab: bindings.closePreviewTab,
    previewTabNameOf,
    previewTabPathOf,
    tabIconOf,
    chaptersOpen: bindings.chaptersOpen,
    setChaptersOpen: bindings.setChaptersOpen,
    filter: bindings.filter,
    setFilter: bindings.setFilter,
    hideVisited: bindings.hideVisited,
    setHideVisited: bindings.setHideVisited,
    searchOpen: bindings.searchOpen,
    setSearchOpen: bindings.setSearchOpen,
    searchSettingsOpen: bindings.searchSettingsOpen,
    setSearchSettingsOpen: bindings.setSearchSettingsOpen,
    setQuickOpen: bindings.setQuickOpen,
    menu: bindings.menu,
    setMenu: bindings.setMenu,
    setCtxMenu: bindings.setCtxMenu,
    addTabBtnRef: bindings.addTabBtnRef,
    filesMoreBtnRef: bindings.filesMoreBtnRef,
    searchSettingsBtnRef: bindings.searchSettingsBtnRef,
    matchCount,
    narrowStage: bindings.narrowStage,
    filesTreeNode,
    stripTabsRef: bindings.stripTabsRef,
    stripScrollSides: bindings.stripScrollSides,
    updateStripScroll,
    stageWidth: bindings.stageWidth,
  }

  return {
    overlay: bindings.overlay,
    reader: {
      t: bindings.t,
      bookChars,
      bookKey: bindings.bookKey,
      bookProgress,
      bookProgressAria,
      bookProgressDetail,
      bookProgressLabel,
      clockRef: bindings.clockRef,
      copyPath,
      currentContent: bindings.currentContent,
      currentLoadError: bindings.currentLoadError,
      currentProjection: bindings.currentProjection,
      displayedEngineId,
      displayedEngineLabel,
      displayedRate,
      elapsed: bindings.elapsed,
      entryReady,
      hostPort: bindings.hostPort,
      idleSettingsBinding,
      idleStartMode,
      idleStartPosLabel,
      importNotesCount: bindings.importNotesCount,
      jump,
      leftChars,
      locateLiveParagraph,
      matchedSource,
      onClose,
      onConversationScroll,
      onNavigate: bindings.onNavigate,
      onOpenExport: bindings.onOpenExport,
      openInReader,
      overlays: bindings.overlays,
      phase,
      playFromReadingPosition,
      prefs: bindings.prefs,
      readingSlot,
      remainingAria,
      remainingMinutes,
      resumeFollow: bindings.resumeFollow,
      revealed: bindings.revealed,
      revealMemory: bindings.revealMemory,
      scene: bindings.scene,
      scrollToBottom,
      setPref,
      skipParagraph,
      state: bindings.state,
      streaming: bindings.streaming,
      title: bindings.title,
      toc: bindings.toc,
      totalChars: bindings.totalChars,
      turnProjections: bindings.turnProjections,
      turns: bindings.turns,
    },
    audio: {
      displayedTimerChoice,
      draftTimerChoice,
      listen: bindings.listen,
      listenAria,
      listenChapterLabel,
      listenFace: bindings.listenFace,
      listenHalted,
      listenLiveSegments,
      listenRate,
      listenSources: bindings.listenSources,
      listenTimerChipValue,
      moyuCastActiveFragment,
      moyuCastCapsule,
      onListen: bindings.onListen,
      pauseListening,
      refreshListenPlan,
      reportTtsError,
      setListenRate,
      setListenTimer,
      startMoyuListen,
      stopListening,
      tailListenLabel,
      toggleListenPlayback,
      tts: bindings.tts,
    },
    composer: {
      addDraftFiles,
      boundWorkspace,
      commandController,
      composerReady,
      draftActx,
      draftLocked,
      draftRate,
      effectiveEffort,
      effortChoices,
      effortLabel,
      hasDraftContent,
      launchCatalog: bindings.launchCatalog,
      modelGroups,
      modelRow,
      permissionAck: bindings.permissionAck,
      permissionConfirm: bindings.permissionConfirm,
      permissionRow,
      pickPermission,
      popupController,
      popupNav,
      presetRow,
      selectWorkspace,
      setModelChoice: bindings.setModelChoice,
      setPermissionAck: bindings.setPermissionAck,
      setPermissionChoice: bindings.setPermissionChoice,
      setPermissionConfirm: bindings.setPermissionConfirm,
      setPresetChoice: bindings.setPresetChoice,
      submitComposer,
      uploadsPending,
      workspace: bindings.workspace,
    },
    dock: {
      currentChapter: bindings.currentChapter,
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
      insertCurrentChapterRef,
      moveChapterActive,
      openQuickEntry,
      previewTabPathOf,
      quickEntries,
      setChapterActive,
      skipChapter,
      totalChapters,
    },
  }
}
