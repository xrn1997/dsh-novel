import { useMemo } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { ReadingPosition } from '../../reader/reading-probe.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { nextPhase } from '../stream.js'
import { paragraphSlotOf } from '../../reader/reader-paragraph.js'
import {
  averageChapterCharsOf,
  bookCharsOf,
  bookProgressOf,
  chapterFractionForView,
  remainingCharsOf,
  remainingMinutesOf,
} from '../metrics.js'

export interface DockMetricsInput {
  t: Translate
  revealed: number
  totalChars: number
  toc: ChapterEntry[] | null
  currentChapter: number
  currentContent: ReaderSessionState['chapters'][number]
  currentProjection: MoyuTurnProjection
  readingPos: ReadingPosition | null
  chapterTail: { chapter: number; tail: boolean }
  streaming: boolean
  turnProjections: MoyuTurnProjection[]
}

/** 状态坞四格读数：章号 / 本章剩余 / 全书进度 / 章末判定，换算全住 `metrics.ts`，不读墙钟。 */
export function useMoyuDockMetrics(input: DockMetricsInput) {
  const {
    t,
    revealed,
    totalChars,
    toc,
    currentChapter,
    currentContent,
    currentProjection,
    readingPos,
    chapterTail,
    streaming,
    turnProjections,
  } = input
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
  const readingSlot =
    readingPos !== null && readingPos.chapterIndex === currentChapter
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
  const leftChars =
    averageChapterChars === null
      ? null
      : remainingCharsOf(averageChapterChars, currentChapter, chapterFraction, totalChapters)
  const chapterProgressLabel =
    totalChapters > 0 ? t('reader.moyu.dock.chapters', { current: currentChapter + 1, total: totalChapters }) : '—'
  const chapterProgressAria =
    totalChapters > 0
      ? t('reader.moyu.dock.chaptersAria', { current: currentChapter + 1, total: totalChapters })
      : t('reader.moyu.dock.chapterMenu')
  /* 总章数未知（目录还没取到）时这一格给 `—`：0% 是编出来的读数，与新坞「每格都是真读数」相反。 */
  const bookProgressLabel = totalChapters > 0 ? `${bookProgress}%` : '—'
  const bookProgressPercentText =
    totalChapters > 0 ? t('reader.moyu.dock.progressAria', { percent: bookProgress }) : null
  const bookProgressAria = bookProgressPercentText ?? t('reader.moyu.dock.stats')
  const bookProgressDetail = bookProgressPercentText ?? '—'
  const remainingAria = !hasChapterText
    ? t('reader.moyu.dock.chapterDetail')
    : remainingMinutes === null
      ? t('reader.moyu.dock.remainingDone')
      : t('reader.moyu.dock.remainingAria', { minutes: remainingMinutes })
  return {
    phase,
    totalChapters,
    chapterChars,
    hasChapterText,
    chapterParagraphStarts,
    chapterParagraphChars,
    readingSlot,
    atChapterTail,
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
    bookProgressPercentText,
    bookProgressAria,
    bookProgressDetail,
    remainingAria,
  }
}
