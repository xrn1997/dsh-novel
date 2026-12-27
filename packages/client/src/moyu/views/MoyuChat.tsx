import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { ReactNode, RefObject } from 'react'
import type { ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import { displayChapterTitle, skipKey } from '../../app/util.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import type { Prefs } from '../../app/store.js'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import type { JumpTarget } from '../../reader/reader-session.js'
import { moyuAnchorElement } from '../geometry.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { MoyuFollowPort } from '../../tts/follow-controller.js'
import type { MoyuStageController } from './moyu-stage-controller.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import type { MoyuListenDraft } from './MoyuListenMenu.js'
import type { PreviewTab } from './types.js'
import { isPinnedToTail } from '../stream.js'
import { useMoyuVisited } from './use-moyu-visited.js'
import { useMoyuReadingSample } from './use-moyu-reading-sample.js'
import { useMoyuScroll } from './use-moyu-scroll.js'
import { useMoyuListenFollow } from './use-moyu-listen-follow.js'
import { Icon } from '../../ui/icons.js'
import { EMPTY_PROJECTION, paragraphTextOf } from './moyu-stage-projection.js'
import { toggleInSet } from './moyu-stage-layout.js'
import { MoyuTurn } from './MoyuTurn.js'
import { MoyuComposer } from './MoyuComposer.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { moyuRevealSecondsOf } from '../reveal.js'
import { durationParts } from '../stage-chrome.js'
import { moyuChapterPath } from '../stream.js'
import { estimateRevealSecondsOf, tokOf } from '../metrics.js'
import type { MoyuStageModel, MoyuStageProps } from './MoyuStage.js'

function controlOwnsKey(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest('input,textarea,button,select,a[href],[role="separator"],[role="button"]') !== null)
  )
}

export interface MoyuChatInput {
  controller: MoyuStageController
  session: MoyuStageProps['session']
  pageTarget: JumpTarget | null
  bookKey: string
  currentChapter: number
  toc: ChapterEntry[] | null
  currentContent: ChapterContent | null
  currentLoadError: { code?: string; message?: string } | null
  currentProjection: MoyuTurnProjection
  turns: number[]
  activeTab: 'chat' | 'trajectory'
  revealed: number
  streaming: boolean
  prefs: Prefs
  listen: ListenScope
  listenFollowOwns: boolean
  narrowStage: boolean
  dockOpen: boolean
  activeDockTab: string
  menu: MoyuMenuKey
  listenPanelOpen: boolean
  previewTabs: PreviewTab[]
  probePositionRef?: RefObject<(() => ReadingPosition | null) | null> | undefined
  conversationRef: RefObject<HTMLDivElement | null>
  stripTabsRef: RefObject<HTMLDivElement | null>
  treeRef: RefObject<HTMLDivElement | null>
  followRef: RefObject<MoyuFollowPort>
  pendingScrollTurnRef: RefObject<number | null>
  wasListenPanelOpenRef: RefObject<boolean>
  listenSettingsBtnRef: RefObject<HTMLButtonElement | null>
  setListenDraft: (value: MoyuListenDraft | ((prev: MoyuListenDraft) => MoyuListenDraft)) => void
  setReadingPos: (value: ReadingPosition | null | ((prev: ReadingPosition | null) => ReadingPosition | null)) => void
  setChapterTail: (
    value:
      | { chapter: number; tail: boolean }
      | ((prev: { chapter: number; tail: boolean }) => { chapter: number; tail: boolean }),
  ) => void
  setShowToBottom: (value: boolean | ((prev: boolean) => boolean)) => void
  setDockOpen: (value: boolean | ((prev: boolean) => boolean)) => void
  setActiveTab: (value: 'chat' | 'trajectory' | ((prev: 'chat' | 'trajectory') => 'chat' | 'trajectory')) => void
  setStripScrollSides: (value: string | ((prev: string) => string)) => void
  completeReveal: () => void
  takeOverFollow: () => void
  resumeFollow: () => void
  onClose: () => void
  resetForBook: () => void
}

/** 对话流交互域：跟读、键盘翻章、跟段滚动与揭示贴底全在这一格；舞台只接回成品动词。 */
export function useMoyuChat(input: MoyuChatInput) {
  const {
    controller,
    session,
    pageTarget,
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
  } = input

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
  }, [listen.showing, setListenDraft])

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
  }, [menu, listenPanelOpen, wasListenPanelOpenRef, listenSettingsBtnRef])

  const waitingForShelf = session.waitingForShelf
  useEffect(() => {
    if (waitingForShelf) return
    const follow = followRef.current
    if (!listen.showing) {
      follow.syncPlayback(null)
      follow.resume()
      return
    }
    // 章级决策（上一拍基线 / 显式 seek 自动接回 / 跟章意图）全归 controller；这里只执行跳章。
    const decision = follow.syncPlayback({
      active: true,
      bookKey,
      chapterIndex: listen.chapterIndex,
      paragraphIndex: listen.paragraphIndex,
      currentChapter,
    })
    if (decision.jumpTo === null) return
    pendingScrollTurnRef.current = decision.jumpTo
    session.requestJump(decision.jumpTo)
  }, [
    listen.showing,
    listen.chapterIndex,
    listen.paragraphIndex,
    currentChapter,
    bookKey,
    session,
    waitingForShelf,
    followRef,
    pendingScrollTurnRef,
  ])

  /** Space 补完（保留、不上屏）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event)) return
      if (event.key !== ' ' || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.repeat) return
      const ui = controller.current()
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
  }, [controller, completeReveal])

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
    [toc, currentChapter, pendingScrollTurnRef, session, takeOverFollow, setActiveTab],
  )

  /** 键盘左右方向键翻章（非输入控件 / 非分隔条 / 无菜单 / 无阅读浮层时才响应）。 */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event) || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const ui = controller.current()
      if (activeTab !== 'chat' || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
      if (controlOwnsKey(event.target)) return
      event.preventDefault()
      jump(currentChapter + (event.key === 'ArrowRight' ? 1 : -1))
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [activeTab, currentChapter, controller, jump])

  /** 文件树就是目录，单击章节直接跳章。单击预览、双击跳章会让同一目录项有两个「打开」动作。
   *  跳章成功后只收起挡住正文的窄屏抽屉。只读预览仍可从添加菜单和对话里的文件链接打开。 */
  const jumpFromTree = useCallback(
    (index: number): void => {
      if (!jump(index)) return
      if (narrowStage) setDockOpen(false)
    },
    [jump, narrowStage, setDockOpen],
  )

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
  const consumedTarget = useRef<JumpTarget | null>(null)

  // 打开内链时目标可能还没揭示。先补齐本轮，再在对话区内定位一次，避免后续贴底覆盖它。
  useIsomorphicLayoutEffect(() => {
    if (!pageTarget || pageTarget.index !== currentChapter || !currentContent || consumedTarget.current === pageTarget)
      return
    pendingScrollTurnRef.current = null
    followTailRef.current = false
    if (streaming || revealed < currentProjection.total) {
      completeReveal()
      return
    }
    const container = conversationRef.current
    if (!container || activeTab !== 'chat') return
    const turn = container.querySelector<HTMLElement>(`[data-turn-index="${currentChapter}"]`)
    if (!turn) return
    const target = moyuAnchorElement(turn, currentContent, pageTarget.anchorId)
    consumedTarget.current = pageTarget
    container.scrollTop = Math.ceil(
      container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top,
    )
    setShowToBottom(!isPinnedToTail(container))
    sampleReadingPosition()
    session.pageTargetPlaced(pageTarget)
  }, [
    pageTarget,
    session,
    currentChapter,
    currentContent,
    streaming,
    revealed,
    currentProjection.total,
    completeReveal,
    conversationRef,
    activeTab,
    pendingScrollTurnRef,
    setShowToBottom,
    sampleReadingPosition,
  ])

  useEffect(() => {
    const target = pendingScrollTurnRef.current
    if (target === null) return
    const frame = window.requestAnimationFrame(() => {
      const container = conversationRef.current
      const node = container?.querySelector<HTMLElement>(`[data-turn-index="${target}"]`) ?? null
      if (container !== null && node !== null) {
        if (controller.current().streaming) {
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
  }, [
    turns,
    currentChapter,
    activeTab,
    sampleReadingPosition,
    pendingScrollTurnRef,
    conversationRef,
    controller,
    setShowToBottom,
  ])

  /** 正文增长：跟读中贴底；让位后只维护「回到底部」的浮出条件。 */
  useEffect(() => {
    const node = conversationRef.current
    if (node === null) return
    // 听书跟段期间视口归播放推进：贴底会把正在念的段顶出去，也与跟段 effect 每 tick 互相拉扯。
    if (followTailRef.current && !listenFollowOwns) {
      node.scrollTop = node.scrollHeight
      setShowToBottom(false)
      return
    }
    setShowToBottom(listenFollowOwns ? false : !isPinnedToTail(node))
  }, [revealed, turns, currentChapter, activeTab, conversationRef, setShowToBottom, listenFollowOwns])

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
  }, [currentChapter, dockOpen, activeDockTab, treeRef])

  const { onConversationScroll, scrollToBottom, locateLiveParagraph, updateStripScroll } = useMoyuScroll({
    conversationRef,
    followTailRef,
    stripTabsRef,
    pendingScrollTurnRef,
    setShowToBottom,
    setStripScrollSides,
    sampleReadingPosition,
    resumeFollow,
    listenFollowOwns,
    listen,
    currentChapter,
    jump,
  })

  /** 听书跟段：播放推进把视口带到正在念的段；读者滚走即让位，「定位到正在念的段」接回。 */
  useMoyuListenFollow({
    conversationRef,
    listen,
    revealed,
    owns: listenFollowOwns,
    takeOver: takeOverFollow,
  })

  useEffect(() => {
    if (!dockOpen) return
    updateStripScroll()
  }, [dockOpen, previewTabs.length, updateStripScroll])

  return {
    visited,
    jump,
    jumpFromTree,
    openInReader,
    onConversationScroll,
    scrollToBottom,
    locateLiveParagraph,
    updateStripScroll,
  }
}

/** 正文流（对话 / 轨迹两页 + 输入座）：轨迹投影与跟读落位都归这里，chrome 不再逐项摊平。 */
export function MoyuChat({ stage }: { stage: MoyuStageModel }): ReactNode {
  const { t } = stage.reader
  const { overlay, reader, dock, audio } = stage

  /* 轨迹台账的事件投影：仅在 trajectory tab 在场时计算，避免每 70ms tick 重建。 */
  const trajTurns = useMemo<MoyuTrajectoryTurn[]>(() => {
    if (overlay.activeTab !== 'trajectory') return []
    return reader.turns.map((chapterIndex, order) => {
      const projection = reader.turnProjections[chapterIndex] ?? EMPTY_PROJECTION
      const tocName = reader.toc?.[chapterIndex]?.name ?? ''
      const file = moyuChapterPath(chapterIndex, tocName)
      const name = displayChapterTitle(tocName, chapterIndex, t)
      const chars = projection.total
      const seconds = moyuRevealSecondsOf(reader.revealMemory, chapterIndex) ?? estimateRevealSecondsOf(chars)
      const duration = durationParts(seconds, t)
        .map((part) => part.text)
        .join('')
      const tokInput = t('reader.moyu.unit.tokApprox', { value: tokOf(chars) })
      const revealedChars = chapterIndex === dock.currentChapter && reader.streaming ? reader.revealed : chars
      const tokOutput = t('reader.moyu.unit.tokApprox', { value: tokOf(revealedChars) })
      const bodyText = paragraphTextOf(projection.blocks)
      const prompt = t('reader.moyu.userPrompt', { file })
      const toolResult = t('reader.moyu.trajectory.toolResult', {
        paragraphs: projection.paragraphCount,
        chars,
      })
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
  }, [
    overlay.activeTab,
    reader.turns,
    reader.turnProjections,
    reader.toc,
    dock.currentChapter,
    reader.streaming,
    reader.revealed,
    reader.revealMemory,
    t,
  ])

  const toggleFolded = (turnIndex: number): void => toggleInSet(overlay.setFoldedTurns, turnIndex)
  const toggleGroup = (turnIndex: number): void => toggleInSet(overlay.setExpandedGroups, turnIndex)
  const toggleThinking = (turnIndex: number): void => toggleInSet(overlay.setExpandedThinking, turnIndex)
  const toggleResult = (turnIndex: number): void => toggleInSet(overlay.setOpenResults, turnIndex)

  const renderTurn = (turnIndex: number, isLatest: boolean): ReactNode => (
    <MoyuTurn
      key={turnIndex}
      turnIndex={turnIndex}
      isLatest={isLatest}
      bookKey={reader.bookKey}
      title={reader.title}
      state={reader.state}
      prefs={reader.prefs}
      listen={audio.listen}
      listenFace={audio.listenFace}
      clockRef={reader.clockRef}
      currentChapter={dock.currentChapter}
      currentLoadError={reader.currentLoadError}
      elapsed={reader.elapsed}
      revealed={reader.revealed}
      streaming={reader.streaming}
      toc={reader.toc}
      turnProjections={reader.turnProjections}
      revealMemory={reader.revealMemory}
      expandedGroups={overlay.expandedGroups}
      expandedThinking={overlay.expandedThinking}
      foldedTurns={overlay.foldedTurns}
      openResults={overlay.openResults}
      t={t}
      tailListenLabel={audio.tailListenLabel}
      jump={reader.jump}
      toggleFolded={toggleFolded}
      toggleGroup={toggleGroup}
      toggleThinking={toggleThinking}
      toggleResult={toggleResult}
      openPreviewTab={overlay.openPreviewTab}
      startMoyuListen={audio.startMoyuListen}
      onNavigate={reader.onNavigate}
      toggleListenPlayback={audio.toggleListenPlayback}
    />
  )

  const flowItems = reader.turns.map((chapterIndex, idx) => renderTurn(chapterIndex, idx === reader.turns.length - 1))

  return overlay.activeTab === 'chat' ? (
    <div
      ref={overlay.conversationRef}
      className="novel-moyu-scroll"
      data-novel-moyu-scroll
      data-dialog-initial
      tabIndex={-1}
      onScroll={reader.onConversationScroll}
    >
      <div className="novel-moyu-view-area">
        <div className="novel-moyu-flow-wrap">
          <div className="novel-moyu-column">
            {reader.toc === null ? <div className="novel-moyu-p">{t('reader.tocLoading')}</div> : flowItems}
            {reader.currentContent !== null && reader.totalChars === 0 && (
              <div className="novel-moyu-p">{t('reader.moyu.empty')}</div>
            )}
            {reader.state.loadingIdx !== null && <div className="novel-moyu-running">{t('common.loading')}</div>}
            {reader.phase === 'complete' && <div className="novel-moyu-running">{t('reader.endOfBook')}</div>}
          </div>
        </div>
      </div>

      {overlay.showToBottom && (
        <div className="novel-moyu-to-bottom-slot">
          <MoyuTooltip label={t('reader.moyu.toBottom')} side="top">
            <button
              type="button"
              className="novel-moyu-to-bottom"
              aria-label={t('reader.moyu.toBottom')}
              onClick={reader.scrollToBottom}
            >
              <Icon name="down" />
            </button>
          </MoyuTooltip>
        </div>
      )}

      <MoyuComposer isOverlay={false} stage={stage} />
    </div>
  ) : (
    <>
      <MoyuTrajectory
        turns={trajTurns}
        selectedKey={overlay.trajSelected}
        query={overlay.trajQuery}
        onQueryChange={overlay.setTrajQuery}
        onSelectKey={overlay.setTrajSelected}
        onOpenInReader={reader.openInReader}
      />
      <MoyuComposer isOverlay stage={stage} />
    </>
  )
}
