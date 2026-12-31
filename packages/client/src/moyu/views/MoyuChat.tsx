import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { displayChapterTitle } from '../../app/util.js'
import { useCopy } from '../../copy/index.js'
import { useStore } from '../../app/store.js'
import { ttsPlayer } from '../../tts/player.js'
import { listenFaceOf } from '../../tts/listen-readout.js'
import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { panelShelf } from '../../shelf/panel-shelf.js'
import { Icon } from '../../ui/icons.js'
import { useChatSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'
import { MoyuTurn } from './MoyuTurn.js'
import { MoyuComposer } from './MoyuComposer.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { EMPTY_PROJECTION, paragraphTextOf } from './moyu-stage-projection.js'
import { moyuRevealSecondsOf } from '../reveal.js'
import { durationParts } from '../stage-chrome.js'
import { moyuChapterPath, nextPhase } from '../stream.js'
import { estimateRevealSecondsOf, tokOf } from '../metrics.js'
import { useMoyuListenReadout } from './stage-shell-view.js'

/** 正文流（对话 / 轨迹两页 + 输入座）。只订阅自己渲染的对话/外壳切片；跟读逻辑归 `chat-follow` 模块。 */
export function MoyuChat(): ReactNode {
  const runtime = useMoyuRuntime()
  const { props, shell, reader, chat } = runtime
  const t = useCopy()
  const activeTab = useShellSlice((s) => s.activeTab)
  const trajSelected = useShellSlice((s) => s.trajSelected)
  const trajQuery = useShellSlice((s) => s.trajQuery)
  const expandedGroups = useShellSlice((s) => s.expandedGroups)
  const expandedThinking = useShellSlice((s) => s.expandedThinking)
  const foldedTurns = useShellSlice((s) => s.foldedTurns)
  const openResults = useShellSlice((s) => s.openResults)
  const listenDraft = useShellSlice((s) => s.listenDraft)
  const revealed = useChatSlice((s) => s.revealed)
  const streaming = useChatSlice((s) => s.streaming)
  const elapsed = useChatSlice((s) => s.elapsed)
  const showToBottom = useChatSlice((s) => s.showToBottom)

  const { state, prefs, listen, toc, turnProjections, currentContent, currentLoadError, turns } = reader
  const currentChapter = state.currentChapter
  const tts = useStore(ttsPlayer)
  const listenFace = listenFaceOf(tts)
  const shelfBooks = useStore(panelShelf).books
  const savedListen = useMemo(
    () => shelfBooks?.find((entry) => entry.bookKey === reader.bookKey)?.listen ?? null,
    [shelfBooks, reader.bookKey],
  )
  const { startMoyuListen, tailListenLabel } = useMoyuListenReadout({
    t,
    listen,
    tts,
    listenFace,
    toc,
    currentChapter,
    listenDraft,
    setListenDraft: (update) => shell.patchListenDraft(update),
    savedListen,
    listenSources: null,
    onListen: props.onListen,
    setListenPanelOpen: (open) => {
      if (open) shell.openListenPanel()
      else shell.closeListenPanel()
    },
  })

  const trajTurns = useMemo<MoyuTrajectoryTurn[]>(() => {
    if (activeTab !== 'trajectory') return []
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
      const revealedChars = chapterIndex === reader.state.currentChapter && streaming ? revealed : chars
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
    activeTab,
    reader.turns,
    reader.turnProjections,
    reader.toc,
    reader.state.currentChapter,
    streaming,
    revealed,
    reader.revealMemory,
    t,
  ])

  const toggleFolded = (turnIndex: number): void => shell.toggleTurnFolded(turnIndex)
  const toggleGroup = (turnIndex: number): void => shell.toggleExpandedGroup(turnIndex)
  const toggleThinking = (turnIndex: number): void => shell.toggleExpandedThinking(turnIndex)
  const toggleResult = (turnIndex: number): void => shell.toggleOpenResult(turnIndex)
  const openPreviewTab = (target: Parameters<typeof shell.openPreviewTab>[0]): void => shell.openPreviewTab(target)

  const renderTurn = (turnIndex: number, isLatest: boolean): ReactNode => (
    <MoyuTurn
      key={turnIndex}
      turnIndex={turnIndex}
      isLatest={isLatest}
      bookKey={reader.bookKey}
      title={reader.title}
      state={state}
      prefs={prefs}
      listen={listen}
      listenFace={listenFace}
      clockRef={reader.clockRef}
      currentChapter={currentChapter}
      currentLoadError={currentLoadError}
      elapsed={elapsed}
      revealed={revealed}
      streaming={streaming}
      toc={toc}
      turnProjections={turnProjections}
      revealMemory={reader.revealMemory}
      expandedGroups={expandedGroups}
      expandedThinking={expandedThinking}
      foldedTurns={foldedTurns}
      openResults={openResults}
      t={t}
      tailListenLabel={tailListenLabel}
      jump={chat.jump}
      toggleFolded={toggleFolded}
      toggleGroup={toggleGroup}
      toggleThinking={toggleThinking}
      toggleResult={toggleResult}
      openPreviewTab={openPreviewTab}
      startMoyuListen={startMoyuListen}
      onNavigate={props.onNavigate}
      toggleListenPlayback={toggleListenPlayback}
    />
  )

  const flowItems = turns.map((chapterIndex, idx) => renderTurn(chapterIndex, idx === turns.length - 1))
  const phase = nextPhase(
    revealed,
    reader.totalChars,
    toc !== null && currentChapter === toc.length - 1 && reader.totalChars > 0,
  )

  return activeTab === 'chat' ? (
    <div
      ref={chat.conversationRef}
      className="novel-moyu-scroll"
      data-novel-moyu-scroll
      data-dialog-initial
      tabIndex={-1}
      onScroll={chat.onConversationScroll}
    >
      <div className="novel-moyu-view-area">
        <div className="novel-moyu-flow-wrap">
          <div className="novel-moyu-column">
            {toc === null ? <div className="novel-moyu-p">{t('reader.tocLoading')}</div> : flowItems}
            {currentContent !== null && reader.totalChars === 0 && (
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
              onClick={chat.scrollToBottom}
            >
              <Icon name="down" />
            </button>
          </MoyuTooltip>
        </div>
      )}

      <MoyuComposer isOverlay={false} />
    </div>
  ) : (
    <>
      <MoyuTrajectory
        turns={trajTurns}
        selectedKey={trajSelected}
        query={trajQuery}
        onQueryChange={(query) => shell.filterTrajectory(query)}
        onSelectKey={(key) => shell.selectTrajectoryDetail(key)}
        onOpenInReader={chat.openInReader}
      />
      <MoyuComposer isOverlay />
    </>
  )
}
