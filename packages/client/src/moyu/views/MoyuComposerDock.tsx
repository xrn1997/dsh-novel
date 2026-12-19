import { Icon } from '../../ui/icons.js'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ListenScope } from '../../tts/listen-scope.js'
import type { TtsPlayerState } from '../../tts/listen-session-types.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { BookProgressRing, formatTok } from './moyu-parts.js'
import { AudiobookPlayingIcon, DatabaseIcon, GaugeIcon } from './moyu-icons.js'

export interface MoyuComposerDockProps {
  t: Translate
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  setChapterFilter: (value: string) => void
  chapterBtnRef: RefObject<HTMLButtonElement | null>
  chapterDetailBtnRef: RefObject<HTMLButtonElement | null>
  readingStatsBtnRef: RefObject<HTMLButtonElement | null>
  listenBtnRef: RefObject<HTMLButtonElement | null>
  chapterProgressAria: string
  chapterProgressLabel: string
  remainingAria: string
  hasChapterText: boolean
  remainingMinutes: number | null
  chapterChars: number
  bookProgress: number
  bookChars: number | null
  bookProgressAria: string
  bookProgressLabel: string
  listen: ListenScope
  tts: TtsPlayerState
  listenAria: string
  listenHalted: number | null
  listenLiveSegments: boolean
  listenRate: string
  miniSegmentLabel: (st: TtsPlayerState, t: Translate) => string
  setListenPanelOpen: (open: boolean) => void
}

/** 状态坞只展示章节进度、剩余、全书和听书。揭示速度由动画设定，不能推算阅读速度或模型用量。
 *  听书单独占一格，避免同一按钮既打开统计又控制播放。 */
export function MoyuComposerDock(props: MoyuComposerDockProps) {
  const {
    t,
    menu,
    setMenu,
    setChapterFilter,
    chapterBtnRef,
    chapterDetailBtnRef,
    readingStatsBtnRef,
    listenBtnRef,
    chapterProgressAria,
    chapterProgressLabel,
    remainingAria,
    hasChapterText,
    remainingMinutes,
    chapterChars,
    bookProgress,
    bookChars,
    bookProgressAria,
    bookProgressLabel,
    listen,
    tts,
    listenAria,
    listenHalted,
    listenLiveSegments,
    listenRate,
    miniSegmentLabel,
    setListenPanelOpen,
  } = props
  return (
    <div className="novel-moyu-composer-dock">
      <MoyuTooltip label={chapterProgressAria} side="top" delayMs={200} disabled={menu === 'chapterList'}>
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
      <MoyuTooltip label={remainingAria} side="top" delayMs={200} disabled={menu === 'chapterDetail'}>
        <button
          ref={chapterDetailBtnRef}
          type="button"
          className="novel-moyu-stat-pill is-btn"
          data-composer-stat="chapter-remaining"
          aria-haspopup="dialog"
          aria-expanded={menu === 'chapterDetail'}
          aria-label={remainingAria}
          onClick={() => setMenu((value) => (value === 'chapterDetail' ? null : 'chapterDetail'))}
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
          ref={readingStatsBtnRef}
          type="button"
          className="novel-moyu-stat-pill is-btn"
          data-composer-stat="progress"
          aria-haspopup="dialog"
          aria-expanded={menu === 'readingStats'}
          aria-label={bookProgressAria}
          onClick={() => setMenu((value) => (value === 'readingStats' ? null : 'readingStats'))}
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
