import { MOYU_MODAL } from '../../ui/shortcuts.js'
import { Icon } from '../../ui/icons.js'
import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useMemo, useRef } from 'react'

import { firstLineOf } from '@dsh-novel/shared/message.js'
import { displayChapterTitle } from '../../app/util.js'

import { EMPTY_PROJECTION, paragraphTextOf } from './moyu-stage-projection.js'
import { toggleInSet } from './moyu-stage-layout.js'

import { MoyuTurn } from './MoyuTurn.js'
import { MoyuComposerSeat } from './MoyuComposerSeat.js'
import { ctxMenuItemsOf } from './moyu-preview-view.js'
import { MoyuStageHeader } from './MoyuStageHeader.js'
import { MoyuDock } from './MoyuDock.js'

import { MoyuChapterMenus } from './MoyuChapterMenus.js'
import { MoyuListenMenu } from './MoyuListenMenu.js'
import { ListenFromButton } from '../../reader/views/listen-from-paragraph.js'

import { MoyuChromeMenus } from './MoyuChromeMenus.js'
import { MoyuTrajectory } from './moyu-trajectory.js'
import type { MoyuTrajectoryEvent, MoyuTrajectoryTurn } from './moyu-trajectory.js'
import { MoyuQuickOpen } from './MoyuQuickOpen.js'
import { Dialog } from '../../ui/dialog.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import type { MoyuCtxTarget } from './types.js'

import { moyuRevealSecondsOf } from '../reveal.js'

import { durationParts } from '../stage-chrome.js'
import { moyuChapterPath } from '../stream.js'
import { moyuDraftSegments, moyuDraftTokens } from '../tokens.js'

import { estimateRevealSecondsOf, tokOf } from '../metrics.js'
import { MOYU_DOCK_DEFAULT_RATIO } from '../geometry.js'

import type { MoyuStageModel } from './MoyuStage.js'

export function MoyuStageShell(props: MoyuStageModel): ReactNode {
  const { t } = props.reader
  const { permissionConfirm } = props.composer
  const mirrorRef = useRef<HTMLDivElement | null>(null)

  /* 轨迹台账的事件投影：仅在 trajectory tab 在场时计算，避免每 70ms tick 重建。 */
  const trajTurns = useMemo<MoyuTrajectoryTurn[]>(() => {
    if (props.overlay.activeTab !== 'trajectory') return []
    return props.reader.turns.map((chapterIndex, order) => {
      const projection = props.reader.turnProjections[chapterIndex] ?? EMPTY_PROJECTION
      const tocName = props.reader.toc?.[chapterIndex]?.name ?? ''
      const file = moyuChapterPath(chapterIndex, tocName)
      const name = displayChapterTitle(tocName, chapterIndex, t)
      const chars = projection.total
      const seconds = moyuRevealSecondsOf(props.reader.revealMemory, chapterIndex) ?? estimateRevealSecondsOf(chars)
      const duration = durationParts(seconds, t)
        .map((part) => part.text)
        .join('')
      const tokInput = t('reader.moyu.unit.tokApprox', { value: tokOf(chars) })
      const revealedChars =
        chapterIndex === props.dock.currentChapter && props.reader.streaming ? props.reader.revealed : chars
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
    props.overlay.activeTab,
    props.reader.turns,
    props.reader.turnProjections,
    props.reader.toc,
    props.dock.currentChapter,
    props.reader.streaming,
    props.reader.revealed,
    props.reader.revealMemory,
    t,
  ])

  const sendButtonLabel = props.overlay.launching ? t('reader.moyu.composer.sending') : t('reader.moyu.composer.send')
  const conflictSessionId =
    props.overlay.draftSnapshot.status === 'conflict' ? props.overlay.draftSnapshot.sessionId : null
  const recoverySessionId =
    props.overlay.draftSnapshot.status === 'conflict' || props.overlay.draftSnapshot.status === 'accepted'
      ? props.overlay.draftSnapshot.sessionId
      : null
  const sendDisabled =
    !props.composer.composerReady ||
    props.overlay.launching ||
    !props.composer.hasDraftContent ||
    props.composer.uploadsPending
  const composerPlaceholder = !props.reader.entryReady
    ? t('reader.moyu.composer.unavailable')
    : props.overlay.draftSnapshot.status === 'connecting'
      ? t('reader.moyu.draft.connecting')
      : props.overlay.draftSnapshot.status === 'conflict'
        ? t('reader.moyu.draft.conflict')
        : props.overlay.draftSnapshot.status === 'accepted'
          ? firstLineOf(props.overlay.draftSnapshot.message ?? t('reader.moyu.draft.retained'))
          : props.overlay.draftSnapshot.status === 'error'
            ? firstLineOf(props.overlay.draftSnapshot.message ?? t('reader.moyu.draft.unavailable'))
            : props.composer.boundWorkspace !== null
              ? t('reader.moyu.composer.placeholderWorkspace', {
                  title: props.composer.boundWorkspace.title,
                })
              : t('reader.moyu.composer.placeholderChoose')

  const rawChapterName = props.reader.toc?.[props.dock.currentChapter]?.name ?? ''
  const currentChapterLabel = displayChapterTitle(rawChapterName, props.dock.currentChapter, t)

  /* 草稿上的 token（宿主口径）：领头的激活命令是一枚 chip，`/名称`、`@路径` 是文本引用。
     textarea 染不了分段，像素交给镜面层；这里只算区间与切段。扫描是每帧要跑的纯函数，
     但 70ms 的揭示 tick 也会重渲染这台舞台，按四份输入记忆化。 */
  const claimToken = props.overlay.draftSnapshot.claim?.token ?? ''
  const draftSegments = useMemo(
    () =>
      moyuDraftSegments(
        props.overlay.draft,
        moyuDraftTokens(props.overlay.draft, {
          commandToken: props.overlay.draftSnapshot.claim?.token,
          occurrences: props.overlay.draftSnapshot.occurrences,
          lexicon: props.overlay.draftSnapshot.lexicon,
        }),
      ),
    [
      props.overlay.draft,
      props.overlay.draftSnapshot.claim?.token,
      props.overlay.draftSnapshot.occurrences,
      props.overlay.draftSnapshot.lexicon,
    ],
  )
  /* 宿主 claimActive 的同一判据（InputBar.tsx）：参数还空着时把命令自己的提示画在 token 后面，
     有字就收起。文案只取机器自带的那份 `claim.hint`——宿主还会按命令名查一张翻译表，
     那是宿主 locale 自己的资产，本插件不复制。 */
  const claimActive =
    (props.overlay.draftSnapshot.phase === 'claimed' || props.overlay.draftSnapshot.phase === 'submitting') &&
    props.overlay.draftSnapshot.claim !== undefined &&
    props.overlay.draft.startsWith(claimToken)
  const claimHint =
    claimActive &&
    props.overlay.draftSnapshot.claim?.hint !== undefined &&
    props.overlay.draft.slice(claimToken.length).trim() === ''
      ? props.overlay.draftSnapshot.claim.hint
      : null

  /* 组合期间镜面层被撤下（`mirrorRef` 为空），重挂后把 textarea 的滚动位置补回去——
     否则长草稿在输入法结束的瞬间会短暂错位。 */
  useEffect(() => {
    const mirror = mirrorRef.current
    const box = props.overlay.inputRef.current
    if (mirror === null || box === null) return
    mirror.scrollTop = box.scrollTop
  }, [props.overlay.composing, props.overlay.draft, props.overlay.inputRef])

  const renderTurn = (turnIndex: number, isLatest: boolean): ReactNode => (
    <MoyuTurn
      key={turnIndex}
      turnIndex={turnIndex}
      isLatest={isLatest}
      bookKey={props.reader.bookKey}
      title={props.reader.title}
      state={props.reader.state}
      prefs={props.reader.prefs}
      listen={props.audio.listen}
      listenFace={props.audio.listenFace}
      clockRef={props.reader.clockRef}
      currentChapter={props.dock.currentChapter}
      currentLoadError={props.reader.currentLoadError}
      elapsed={props.reader.elapsed}
      revealed={props.reader.revealed}
      streaming={props.reader.streaming}
      toc={props.reader.toc}
      turnProjections={props.reader.turnProjections}
      revealMemory={props.reader.revealMemory}
      expandedGroups={props.overlay.expandedGroups}
      expandedThinking={props.overlay.expandedThinking}
      foldedTurns={props.overlay.foldedTurns}
      openResults={props.overlay.openResults}
      t={t}
      tailListenLabel={props.audio.tailListenLabel}
      jump={props.reader.jump}
      toggleFolded={toggleFolded}
      toggleGroup={toggleGroup}
      toggleThinking={toggleThinking}
      toggleResult={toggleResult}
      openPreviewTab={props.overlay.openPreviewTab}
      startMoyuListen={props.audio.startMoyuListen}
      onNavigate={props.reader.onNavigate}
      toggleListenPlayback={props.audio.toggleListenPlayback}
    />
  )

  const toggleFolded = (turnIndex: number): void => toggleInSet(props.overlay.setFoldedTurns, turnIndex)
  const toggleGroup = (turnIndex: number): void => toggleInSet(props.overlay.setExpandedGroups, turnIndex)
  const toggleThinking = (turnIndex: number): void => toggleInSet(props.overlay.setExpandedThinking, turnIndex)
  const toggleResult = (turnIndex: number): void => toggleInSet(props.overlay.setOpenResults, turnIndex)

  const flowItems = props.reader.turns.map((chapterIndex, idx) =>
    renderTurn(chapterIndex, idx === props.reader.turns.length - 1),
  )

  const ctxMenuItems = (target: MoyuCtxTarget): ReactNode =>
    ctxMenuItemsOf({
      target,
      setCtxMenu: props.overlay.setCtxMenu,
      t: t,
      previewTabs: props.overlay.previewTabs,
      closePreviewTab: props.overlay.closePreviewTab,
      closeOtherPreviewTabs: props.overlay.closeOtherPreviewTabs,
      copyPath: props.reader.copyPath,
      previewTabPathOf: props.dock.previewTabPathOf,
      toc: props.reader.toc,
      jump: props.reader.jump,
      openPreviewTab: props.overlay.openPreviewTab,
      openInReader: props.reader.openInReader,
    })

  const composerSeat = (isOverlay: boolean): ReactNode => (
    <MoyuComposerSeat
      isOverlay={isOverlay}
      addDraftFiles={props.composer.addDraftFiles}
      bookChars={props.reader.bookChars}
      bookProgress={props.reader.bookProgress}
      bookProgressAria={props.reader.bookProgressAria}
      bookProgressLabel={props.reader.bookProgressLabel}
      boundWorkspace={props.composer.boundWorkspace}
      chapterBtnRef={props.overlay.chapterBtnRef}
      chapterChars={props.dock.chapterChars}
      chapterDetailBtnRef={props.overlay.chapterDetailBtnRef}
      chapterProgressAria={props.dock.chapterProgressAria}
      chapterProgressLabel={props.dock.chapterProgressLabel}
      claimHint={claimHint}
      commandBtnRef={props.overlay.commandBtnRef}
      commandController={props.composer.commandController}
      composerPlaceholder={composerPlaceholder}
      composerReady={props.composer.composerReady}
      composing={props.overlay.composing}
      conflictSessionId={conflictSessionId}
      currentChapterLabel={currentChapterLabel}
      draft={props.overlay.draft}
      draftActx={props.composer.draftActx}
      draftLocked={props.composer.draftLocked}
      draftSegments={draftSegments}
      draftSnapshot={props.overlay.draftSnapshot}
      effectiveEffort={props.composer.effectiveEffort}
      effortChoices={props.composer.effortChoices}
      effortLabel={props.composer.effortLabel}
      entryReady={props.reader.entryReady}
      fileInputRef={props.overlay.fileInputRef}
      hasChapterText={props.dock.hasChapterText}
      inputRef={props.overlay.inputRef}
      insertCurrentChapterRef={props.dock.insertCurrentChapterRef}
      launchCatalog={props.composer.launchCatalog}
      launching={props.overlay.launching}
      listen={props.audio.listen}
      listenAria={props.audio.listenAria}
      listenBtnRef={props.overlay.listenBtnRef}
      listenHalted={props.audio.listenHalted}
      listenLiveSegments={props.audio.listenLiveSegments}
      listenRate={props.audio.listenRate}
      menu={props.overlay.menu}
      mirrorRef={mirrorRef}
      modelGroups={props.composer.modelGroups}
      modelRow={props.composer.modelRow}
      notices={props.overlay.notices}
      permissionBtnRef={props.overlay.permissionBtnRef}
      permissionRow={props.composer.permissionRow}
      popupController={props.composer.popupController}
      popupNav={props.composer.popupNav}
      presetBtnRef={props.overlay.presetBtnRef}
      presetRow={props.composer.presetRow}
      readingStatsBtnRef={props.overlay.readingStatsBtnRef}
      recoverySessionId={recoverySessionId}
      remainingAria={props.reader.remainingAria}
      remainingMinutes={props.reader.remainingMinutes}
      sendButtonLabel={sendButtonLabel}
      sendDisabled={sendDisabled}
      setChapterFilter={props.overlay.setChapterFilter}
      setComposing={props.overlay.setComposing}
      setListenPanelOpen={props.overlay.setListenPanelOpen}
      setMenu={props.overlay.setMenu}
      setModelChoice={props.composer.setModelChoice}
      setNotices={props.overlay.setNotices}
      setPermissionChoice={props.composer.setPermissionChoice}
      setToast={props.overlay.setToast}
      submitComposer={props.composer.submitComposer}
      t={t}
      tts={props.audio.tts}
      workspaceBtnRef={props.overlay.workspaceBtnRef}
    />
  )

  return (
    <div
      ref={props.overlay.setStageNode}
      className={[
        'novel-moyu-stage',
        props.overlay.dockOpen ? 'has-dock is-dock-open' : '',
        props.overlay.dockFullscreen ? 'is-dock-fullscreen' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-novel-moyu
      role="dialog"
      aria-modal="true"
      data-shortcut-modal={MOYU_MODAL}
      aria-label={`${props.reader.title} · ${t('prefs.readingMode.moyu')}`}
      style={
        {
          ...(props.overlay.stageRect === null
            ? {}
            : {
                left: props.overlay.stageRect.left,
                top: props.overlay.stageRect.top,
                width: props.overlay.stageRect.width,
                height: props.overlay.stageRect.height,
              }),
          // 舞台尚未量到（首帧）且没有记忆宽度时用比例兜底，等实测后换成钳过的像素值。
          '--novel-moyu-dock-w':
            props.overlay.stageRect === null && props.overlay.savedDockWidth === null
              ? `${MOYU_DOCK_DEFAULT_RATIO * 100}%`
              : `${props.overlay.dockWidth}px`,
        } as CSSProperties
      }
    >
      <div className="novel-moyu-shell">
        <main className="novel-moyu-main">
          <MoyuStageHeader
            t={t}
            title={props.reader.title}
            onExitToShelf={() => props.reader.scene.exitToShelf()}
            menu={props.overlay.menu}
            setMenu={props.overlay.setMenu}
            moreBtnRef={props.overlay.moreBtnRef}
            dockOpen={props.overlay.dockOpen}
            setDockOpen={props.overlay.setDockOpen}
            activeTab={props.overlay.activeTab}
            setActiveTab={props.overlay.setActiveTab}
            viewsBtnRef={props.overlay.viewsBtnRef}
          />

          <div className="novel-moyu-body">
            {props.overlay.activeTab === 'chat' ? (
              <div
                ref={props.overlay.conversationRef}
                className="novel-moyu-scroll"
                data-dialog-initial
                tabIndex={-1}
                onScroll={props.reader.onConversationScroll}
              >
                <div className="novel-moyu-view-area">
                  <div className="novel-moyu-flow-wrap">
                    <div className="novel-moyu-column">
                      {props.reader.toc === null ? (
                        <div className="novel-moyu-p">{t('reader.tocLoading')}</div>
                      ) : (
                        flowItems
                      )}
                      {props.reader.currentContent !== null && props.reader.totalChars === 0 && (
                        <div className="novel-moyu-p">{t('reader.moyu.empty')}</div>
                      )}
                      {props.reader.state.loadingIdx !== null && (
                        <div className="novel-moyu-running">{t('common.loading')}</div>
                      )}
                      {props.reader.phase === 'complete' && (
                        <div className="novel-moyu-running">{t('reader.endOfBook')}</div>
                      )}
                    </div>
                  </div>
                </div>

                {props.overlay.showToBottom && (
                  <div className="novel-moyu-to-bottom-slot">
                    <MoyuTooltip label={t('reader.moyu.toBottom')} side="top">
                      <button
                        type="button"
                        className="novel-moyu-to-bottom"
                        aria-label={t('reader.moyu.toBottom')}
                        onClick={props.reader.scrollToBottom}
                      >
                        <Icon name="down" />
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
                  selectedKey={props.overlay.trajSelected}
                  query={props.overlay.trajQuery}
                  onQueryChange={props.overlay.setTrajQuery}
                  onSelectKey={props.overlay.setTrajSelected}
                  onOpenInReader={props.reader.openInReader}
                />
                {composerSeat(true)}
              </>
            )}
          </div>
        </main>

        {props.overlay.dockOpen && <MoyuDock {...props.dock.dockProps} />}
      </div>

      {/* 「从本段听」直接挂舞台根（.novel-moyu-shell 之外）：避开滚动裁剪与层叠上下文，z 序落在正文之上、菜单与遮罩之下。 */}
      <ListenFromButton
        at={props.listenFrom.at}
        variant="moyu"
        buttonHandlers={props.listenFrom.buttonHandlers}
        onClear={props.listenFrom.clear}
        onListen={(at) => props.audio.startMoyuListenFrom(at.chapterIndex, at.paragraphIndex)}
      />

      {props.reader.overlays}

      {/* 危险访问模式的显式风险确认（与宿主权限 chip 同款闸门）：勾选确认后才落选择。 */}
      {permissionConfirm !== null && (
        <Dialog
          title={
            permissionConfirm.value === 'auto'
              ? t('reader.moyu.launch.confirmAutoTitle')
              : t('reader.moyu.launch.confirmFullTitle')
          }
          onClose={() => {
            props.composer.setPermissionConfirm(null)
            props.composer.setPermissionAck(false)
          }}
          actions={
            <>
              <button
                type="button"
                className="novel-btn"
                onClick={() => {
                  props.composer.setPermissionConfirm(null)
                  props.composer.setPermissionAck(false)
                }}
              >
                {t('reader.moyu.launch.confirmCancel')}
              </button>
              <button
                type="button"
                className="novel-btn primary"
                disabled={!props.composer.permissionAck}
                onClick={() => {
                  props.composer.setPermissionChoice(permissionConfirm.value)
                  props.composer.setPermissionConfirm(null)
                  props.composer.setPermissionAck(false)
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
              checked={props.composer.permissionAck}
              onChange={(event) => props.composer.setPermissionAck(event.target.checked)}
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
        menu={props.overlay.menu}
        setMenu={props.overlay.setMenu}
        chapterBtnRef={props.overlay.chapterBtnRef}
        chapterDetailBtnRef={props.overlay.chapterDetailBtnRef}
        readingStatsBtnRef={props.overlay.readingStatsBtnRef}
        chapterFilter={props.overlay.chapterFilter}
        setChapterFilter={props.overlay.setChapterFilter}
        chapterOptions={props.dock.chapterOptions}
        chapterActiveSafe={props.dock.chapterActiveSafe}
        setChapterActive={props.dock.setChapterActive}
        moveChapterActive={props.dock.moveChapterActive}
        jump={props.reader.jump}
        chapterProgressLabel={props.dock.chapterProgressLabel}
        toc={props.reader.toc}
        chapterListRef={props.overlay.chapterListRef}
        currentChapter={props.dock.currentChapter}
        totalChapters={props.dock.totalChapters}
        dockOpen={props.overlay.dockOpen}
        setDockOpen={props.overlay.setDockOpen}
        setActiveDockTab={props.overlay.setActiveDockTab}
        currentChapterLabel={currentChapterLabel}
        hasChapterText={props.dock.hasChapterText}
        chapterFraction={props.dock.chapterFraction}
        currentContent={props.reader.currentContent}
        chapterChars={props.dock.chapterChars}
        chapterMinutes={props.dock.chapterMinutes}
        currentProjection={props.reader.currentProjection}
        readingSlot={props.reader.readingSlot}
        remainingMinutes={props.reader.remainingMinutes}
        bookProgressDetail={props.reader.bookProgressDetail}
        bookProgress={props.reader.bookProgress}
        bookChars={props.reader.bookChars}
        leftChars={props.reader.leftChars}
        averageChapterChars={props.dock.averageChapterChars}
      />

      <MoyuListenMenu
        t={t}
        menu={props.overlay.menu}
        setMenu={props.overlay.setMenu}
        listenBtnRef={props.overlay.listenBtnRef}
        listenSettingsBtnRef={props.overlay.listenSettingsBtnRef}
        listen={props.audio.listen}
        tts={props.audio.tts}
        bookKey={props.reader.bookKey}
        currentChapter={props.dock.currentChapter}
        listenPanelOpen={props.overlay.listenPanelOpen}
        setListenPanelOpen={props.overlay.setListenPanelOpen}
        listenSettingsView={props.overlay.listenSettingsView}
        setListenSettingsView={props.overlay.setListenSettingsView}
        listenSources={props.audio.listenSources}
        matchedSource={props.reader.matchedSource}
        displayedEngineId={props.reader.displayedEngineId}
        displayedEngineLabel={props.reader.displayedEngineLabel}
        displayedRate={props.reader.displayedRate}
        displayedTimerChoice={props.audio.displayedTimerChoice}
        listenFace={props.audio.listenFace}
        moyuCastActiveFragment={props.audio.moyuCastActiveFragment}
        moyuCastCapsule={props.audio.moyuCastCapsule}
        idleSettingsBinding={props.reader.idleSettingsBinding}
        idleStartMode={props.reader.idleStartMode}
        idleStartPosLabel={props.reader.idleStartPosLabel}
        listenChapterLabel={props.audio.listenChapterLabel}
        draftRate={props.composer.draftRate}
        draftTimerChoice={props.audio.draftTimerChoice}
        setListenDraft={props.overlay.setListenDraft}
        setListenRate={props.audio.setListenRate}
        setListenTimer={props.audio.setListenTimer}
        pauseListening={props.audio.pauseListening}
        refreshListenPlan={props.audio.refreshListenPlan}
        resumeFollow={props.reader.resumeFollow}
        playFromReadingPosition={props.reader.playFromReadingPosition}
        reportTtsError={props.audio.reportTtsError}
        skipChapter={props.dock.skipChapter}
        skipParagraph={props.reader.skipParagraph}
        startMoyuListen={props.audio.startMoyuListen}
        locateLiveParagraph={props.reader.locateLiveParagraph}
        toggleListenPlayback={props.audio.toggleListenPlayback}
        stopListening={props.audio.stopListening}
      />

      <MoyuChromeMenus
        t={t}
        menu={props.overlay.menu}
        setMenu={props.overlay.setMenu}
        onClose={props.reader.onClose}
        scene={props.reader.scene}
        onOpenExport={props.reader.onOpenExport}
        importNotesCount={props.reader.importNotesCount}
        listen={props.audio.listen}
        onListen={props.audio.onListen}
        startMoyuListen={props.audio.startMoyuListen}
        prefs={props.reader.prefs}
        setPref={props.reader.setPref}
        setActiveTab={props.overlay.setActiveTab}
        hostPort={props.reader.hostPort}
        workspace={props.composer.workspace}
        selectWorkspace={props.composer.selectWorkspace}
        moreBtnRef={props.overlay.moreBtnRef}
        viewsBtnRef={props.overlay.viewsBtnRef}
        workspaceBtnRef={props.overlay.workspaceBtnRef}
        presetBtnRef={props.overlay.presetBtnRef}
        permissionBtnRef={props.overlay.permissionBtnRef}
        searchSettingsBtnRef={props.overlay.searchSettingsBtnRef}
        addTabBtnRef={props.overlay.addTabBtnRef}
        filesMoreBtnRef={props.overlay.filesMoreBtnRef}
        launchCatalog={props.composer.launchCatalog}
        presetRow={props.composer.presetRow}
        setPresetChoice={props.composer.setPresetChoice}
        permissionRow={props.composer.permissionRow}
        pickPermission={props.composer.pickPermission}
        searchSettingsOpen={props.overlay.searchSettingsOpen}
        setSearchSettingsOpen={props.overlay.setSearchSettingsOpen}
        searchScope={props.overlay.searchScope}
        setSearchScope={props.overlay.setSearchScope}
        setQuickOpen={props.overlay.setQuickOpen}
        openPreviewTab={props.overlay.openPreviewTab}
        currentChapter={props.dock.currentChapter}
        toc={props.reader.toc}
        chaptersOpen={props.overlay.chaptersOpen}
        setChaptersOpen={props.overlay.setChaptersOpen}
        copyPath={props.reader.copyPath}
        title={props.reader.title}
        ctxMenu={props.overlay.ctxMenu}
        setCtxMenu={props.overlay.setCtxMenu}
        renderCtx={ctxMenuItems}
      />

      {props.overlay.toast !== null && (
        <div className="novel-moyu-toast" role="status">
          {props.overlay.toast}
        </div>
      )}

      <MoyuQuickOpen
        open={props.overlay.quickOpen}
        anchor={props.overlay.quickBox}
        entries={props.dock.quickEntries}
        onClose={props.overlay.closeQuickOpen}
        onPick={props.dock.openQuickEntry}
        ignoreRef={props.overlay.addTabBtnRef}
      />
    </div>
  )
}
