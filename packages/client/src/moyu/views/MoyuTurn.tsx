import type { ReactNode, RefObject } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ChapterEntry, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { Prefs } from '../../app/store.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { ListenFace } from '../../tts/listen-readout.js'
import type { MoyuClock } from '../clock.js'
import type { DurationPart } from '../stage-chrome.js'
import type { MoyuRevealMemory } from '../reveal.js'
import type { PreviewTarget } from './types.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { MoyuBody } from './MoyuBody.js'
import { EMPTY_PROJECTION } from './moyu-stage-projection.js'
import { CopyActionButton, DurationText, ProcessRow } from './moyu-parts.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import {
  AudiobookIcon,
  AudiobookPlayingIcon,
  BrowseIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DatabaseIcon,
  ForkIcon,
  ThinkIcon,
  WhaleIcon,
} from './moyu-icons.js'
import { moyuChapterPath } from '../stream.js'
import { moyuRevealSecondsOf } from '../reveal.js'
import { estimateRevealSecondsOf, errorCodeOf, tokOf } from '../metrics.js'
import { durationParts, processTitleOf } from '../stage-chrome.js'
import { paragraphSlotOf } from '../../reader/reader-paragraph.js'
import { copyText } from '../../app/util.js'
import { firstLineOf } from '@dsh-novel/shared/message.js'

export interface MoyuTurnProps {
  turnIndex: number
  isLatest: boolean
  bookKey: string
  title: string
  state: ReaderSessionState
  prefs: Prefs
  listen: ListenScope
  listenFace: ListenFace
  clockRef: RefObject<MoyuClock>
  currentChapter: number
  currentLoadError: ReaderSessionState['error']
  elapsed: number
  revealed: number
  streaming: boolean
  toc: ChapterEntry[] | null
  turnProjections: MoyuTurnProjection[]
  revealMemory: MoyuRevealMemory
  expandedGroups: Set<number>
  expandedThinking: Set<number>
  foldedTurns: Set<number>
  openResults: Set<number>
  t: Translate
  tailListenLabel: string
  jump: (index: number, allowCurrent?: boolean, userIntent?: boolean) => boolean
  toggleFolded: (index: number) => void
  toggleGroup: (index: number) => void
  toggleThinking: (index: number) => void
  toggleResult: (index: number) => void
  openPreviewTab: (target: PreviewTarget) => void
  startMoyuListen: (ignoreDraftTarget?: boolean) => void
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
  toggleListenPlayback: () => void
}

/** 对话流的一轮：用户提示、过程/思考/结果折叠、正文、轮尾动作与错误行。 */
export function MoyuTurn(props: MoyuTurnProps): ReactNode {
  const {
    turnIndex,
    isLatest,
    bookKey,
    title,
    state,
    prefs,
    listen,
    listenFace,
    clockRef,
    currentChapter,
    currentLoadError,
    elapsed,
    revealed,
    streaming,
    toc,
    turnProjections,
    revealMemory,
    expandedGroups,
    expandedThinking,
    foldedTurns,
    openResults,
    t,
    tailListenLabel,
    jump,
    toggleFolded,
    toggleGroup,
    toggleThinking,
    toggleResult,
    openPreviewTab,
    startMoyuListen,
    onNavigate,
    toggleListenPlayback,
  } = props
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
  const seconds = isCurrent
    ? Math.max(1, elapsed)
    : (moyuRevealSecondsOf(revealMemory, turnIndex) ?? estimateRevealSecondsOf(chars))
  const paragraphStarts = projection.paragraphStarts
  const liveOrdinal =
    listen.showing && listen.chapterIndex === turnIndex ? paragraphSlotOf(paragraphStarts, listen.paragraphIndex) : -1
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
  const errorRow =
    turnError !== null ? (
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
    copyText(projection.blocks.flatMap((block) => (block.kind === 'paragraph' ? [block.text] : [])).join('\n\n'))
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
          <span className="novel-moyu-process-chevron">
            <ChevronDownIcon up={!folded} />
          </span>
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
              <span className="novel-moyu-disclosure-chevron">
                <ChevronDownIcon up={groupOpen} />
              </span>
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
                summaryAction={{
                  label: file,
                  onClick: () => openPreviewTab({ kind: 'chapter', chapterIndex: turnIndex }),
                }}
                expandable={false}
                expanded={openResult}
                onToggle={() => toggleResult(turnIndex)}
                result={
                  <div className="novel-moyu-result-card">
                    <div className="novel-moyu-io-row">
                      <span className="novel-moyu-io-key">{t('reader.moyu.io.in')}</span>
                      <span className="novel-moyu-io-val">
                        {t('reader.moyu.process.readSummary', {
                          from: turnIndex * 24 + 1,
                          to: turnIndex * 24 + 24,
                        })}
                      </span>
                    </div>
                    <div className="novel-moyu-io-row">
                      <span className="novel-moyu-io-key">{t('reader.moyu.io.out')}</span>
                      <span className="novel-moyu-io-val">
                        {t('reader.moyu.process.result')}：{tocName}
                      </span>
                    </div>
                  </div>
                }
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
            <span className="novel-moyu-running-icon">
              <WhaleIcon />
            </span>
            <span className="novel-moyu-running-text is-shimmer">
              {t('reader.moyu.turn.running', {
                duration: durationParts(elapsed, t)
                  .map((part) => part.text)
                  .join(''),
              })}
            </span>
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
                if (!listen.showing) {
                  startMoyuListen(true)
                  return
                }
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
            <button type="button" className="novel-moyu-next-chapter" onClick={() => jump(turnIndex + 1)}>
              <span>{t('reader.moyu.nextChapter')}</span>
              <ChevronRightIcon />
            </button>
          )}
        </div>
      )}
    </section>
  )
}
