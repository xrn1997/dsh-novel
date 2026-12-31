import { Icon } from '../../ui/icons.js'
import { useCopy } from '../../copy/index.js'
import { useStore } from '../../app/store.js'
import { ttsPlayer } from '../../tts/player.js'
import { listenFaceOf, miniSegmentLabel, rateLabel, segmentLabel } from '../../tts/listen-readout.js'
import { useChatSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'
import { useMoyuDockMetrics } from './stage-shell-view.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { BookProgressRing, formatTok } from './moyu-parts.js'
import { AudiobookPlayingIcon, DatabaseIcon, GaugeIcon } from './moyu-icons.js'
import type { ReactNode } from 'react'

/** 状态坞只展示章节进度、剩余、全书和听书。揭示速度由动画设定，不能推算阅读速度或模型用量。
 *  听书单独占一格，避免同一按钮既打开统计又控制播放；只订阅自己渲染的读数切片。 */
export function MoyuComposerDock(): ReactNode {
  const runtime = useMoyuRuntime()
  const { shell, refs, reader } = runtime
  const t = useCopy()
  const menu = useShellSlice((s) => s.menu)
  const revealed = useChatSlice((s) => s.revealed)
  const streaming = useChatSlice((s) => s.streaming)
  const readingPos = useChatSlice((s) => s.readingPos)
  const chapterTail = useChatSlice((s) => s.chapterTail)
  const tts = useStore(ttsPlayer)
  const listen = reader.listen
  const currentChapter = reader.state.currentChapter
  const {
    hasChapterText,
    remainingMinutes,
    chapterChars,
    chapterProgressAria,
    chapterProgressLabel,
    remainingAria,
    bookProgress,
    bookChars,
    bookProgressAria,
    bookProgressLabel,
  } = useMoyuDockMetrics({
    t,
    revealed,
    totalChars: reader.totalChars,
    toc: reader.state.toc,
    currentChapter,
    currentContent: reader.currentContent,
    currentProjection: reader.currentProjection,
    readingPos,
    chapterTail,
    streaming,
    turnProjections: reader.turnProjections,
  })
  const listenFace = listenFaceOf(tts)
  const listenRate = rateLabel(tts, t)
  const listenLiveSegments = listen.showing && listenFace.hasSegments
  const listenHalted = listen.showing ? listenFace.failedHint : null
  const listenAria =
    listenHalted === null
      ? listenLiveSegments
        ? t('reader.moyu.dock.listenActiveAria', { segment: segmentLabel(tts, t) })
        : t('reader.moyu.dock.listenAria')
      : t('reader.moyu.dock.listenHaltedAria', {
          segment: listenLiveSegments ? segmentLabel(tts, t) : t('tts.emptyChapter'),
          n: listenHalted,
        })
  return (
    <div className="novel-moyu-composer-dock">
      <MoyuTooltip label={chapterProgressAria} side="top" delayMs={200} disabled={menu === 'chapterList'}>
        <button
          ref={refs.chapterBtn}
          type="button"
          className="novel-moyu-stat-pill is-btn"
          data-composer-stat="chapter"
          aria-haspopup="dialog"
          aria-expanded={menu === 'chapterList'}
          aria-label={chapterProgressAria}
          onClick={() => {
            if (menu === 'chapterList') {
              shell.closeMenu()
              shell.setChapterSearch('')
            } else {
              shell.openMenu('chapterList')
            }
          }}
        >
          <GaugeIcon />
          <span className="novel-moyu-stat-label">{chapterProgressLabel}</span>
        </button>
      </MoyuTooltip>
      <MoyuTooltip label={remainingAria} side="top" delayMs={200} disabled={menu === 'chapterDetail'}>
        <button
          ref={refs.chapterDetailBtn}
          type="button"
          className="novel-moyu-stat-pill is-btn"
          data-composer-stat="chapter-remaining"
          aria-haspopup="dialog"
          aria-expanded={menu === 'chapterDetail'}
          aria-label={remainingAria}
          onClick={() => shell.toggleMenu('chapterDetail')}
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
              <span className="novel-moyu-stat-sep" aria-hidden="true">
                ·
              </span>
              <span className="novel-moyu-stat-secondary">
                {t('reader.moyu.unit.chars', { n: formatTok(chapterChars, t) })}
              </span>
            </>
          )}
        </button>
      </MoyuTooltip>
      <MoyuTooltip label={bookProgressAria} side="top" delayMs={200} disabled={menu === 'readingStats'}>
        <button
          ref={refs.readingStatsBtn}
          type="button"
          className="novel-moyu-stat-pill is-btn"
          data-composer-stat="progress"
          aria-haspopup="dialog"
          aria-expanded={menu === 'readingStats'}
          aria-label={bookProgressAria}
          onClick={() => shell.toggleMenu('readingStats')}
        >
          <BookProgressRing pct={bookProgress} />
          <span className="novel-moyu-stat-label">{bookProgressLabel}</span>
          {bookChars !== null && (
            <>
              <span className="novel-moyu-stat-sep" aria-hidden="true">
                ·
              </span>
              <span className="novel-moyu-stat-secondary">
                {t('reader.moyu.dock.bookChars', { value: formatTok(bookChars, t) })}
              </span>
            </>
          )}
        </button>
      </MoyuTooltip>
      <MoyuTooltip label={listenAria} side="top" delayMs={200} disabled={menu === 'listen'}>
        <button
          ref={refs.listenBtn}
          type="button"
          className={`novel-moyu-stat-pill is-btn novel-moyu-dock-listen${listen.showing ? ' is-live' : ''}`}
          data-composer-stat="listen"
          aria-haspopup="dialog"
          aria-expanded={menu === 'listen'}
          aria-label={listenAria}
          onClick={() => {
            if (menu === 'listen') {
              shell.closeMenu()
              shell.closeListenPanel()
            } else {
              shell.openMenu('listen')
            }
          }}
        >
          {listen.showing ? <AudiobookPlayingIcon /> : <Icon name="listen" />}
          {listenHalted !== null && <span className="novel-moyu-listen-dot is-halted" aria-hidden="true" />}
          {listenLiveSegments && (
            <>
              <span className="novel-moyu-stat-label">{miniSegmentLabel(tts, t)}</span>
              <span className="novel-moyu-stat-sep" aria-hidden="true">
                ·
              </span>
              <span className="novel-moyu-stat-secondary">{listenRate}</span>
            </>
          )}
        </button>
      </MoyuTooltip>
    </div>
  )
}
