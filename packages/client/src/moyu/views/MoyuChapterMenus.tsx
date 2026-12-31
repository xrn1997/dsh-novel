/** 舞台底缘的三张章节 / 统计弹层：章节目录、本章详情、全书统计。
 *  保留原 DOM 语义与键盘口径；状态、读数与跳章命令全部从舞台上下文 / 切片取。 */
import { useRef } from 'react'
import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { displayChapterTitle } from '../../app/util.js'
import { useChapterIndex } from './moyu-chapter-index.js'
import { useChatSlice, useMoyuRuntime, useShellSlice } from './stage-context.js'
import { useMoyuDockMetrics } from './stage-shell-view.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { formatTok, highlightName } from './moyu-parts.js'
import { MoyuMenu } from './moyu-menu.js'

const EMPTY_VISITED = new Set<number>()
const EMPTY_FILTER = ''
const EMPTY_CHAPTER_FILTER = ''
const EMPTY_PROJECTIONS: MoyuTurnProjection[] = []

export function MoyuChapterMenus(): ReactNode {
  const runtime = useMoyuRuntime()
  const { shell, refs, reader, chat } = runtime
  const t = useCopy()
  const menu = useShellSlice((s) => s.menu)
  const chapterFilter = useShellSlice((s) => s.chapterFilter)
  const chapterActive = useShellSlice((s) => s.chapterActive)
  const dockOpen = useShellSlice((s) => s.dockOpen)
  const revealed = useChatSlice((s) => s.revealed)
  const streaming = useChatSlice((s) => s.streaming)
  const readingPos = useChatSlice((s) => s.readingPos)
  const chapterTail = useChatSlice((s) => s.chapterTail)

  const { toc, state, currentProjection, turnProjections } = reader
  void turnProjections
  const currentChapter = state.currentChapter
  const currentContent = reader.currentContent
  const currentChapterLabel = displayChapterTitle(toc?.[currentChapter]?.name ?? '', currentChapter, t)

  const { chapterOptions } = useChapterIndex({
    toc,
    t,
    currentChapter,
    visited: EMPTY_VISITED,
    filter: EMPTY_FILTER,
    hideVisited: false,
    searchScope: 'name',
    turnProjections: EMPTY_PROJECTIONS,
    chapterFilter,
  })

  const {
    totalChapters,
    hasChapterText,
    chapterFraction,
    chapterChars,
    chapterMinutes,
    readingSlot,
    remainingMinutes,
    bookProgressDetail,
    bookProgress,
    bookChars,
    leftChars,
    averageChapterChars,
    chapterProgressLabel,
  } = useMoyuDockMetrics({
    t,
    revealed,
    totalChars: reader.totalChars,
    toc,
    currentChapter,
    currentContent,
    currentProjection,
    readingPos,
    chapterTail,
    streaming,
    turnProjections,
  })

  const chapterActiveSafe = Math.min(chapterActive, Math.max(0, chapterOptions.length - 1))
  const optionsRef = useRef(chapterOptions)
  optionsRef.current = chapterOptions
  const currentChapterRef = useRef(currentChapter)
  currentChapterRef.current = currentChapter

  const moveChapterActive = (delta: number): void => {
    const options = optionsRef.current
    if (options.length === 0) return
    const active = Math.min(chapterActive, Math.max(0, options.length - 1))
    const next = Math.min(options.length - 1, Math.max(0, active + delta))
    shell.selectChapterActive(next)
    const list = refs.chapterList.current
    const row = list?.children[next]
    if (!(row instanceof HTMLElement)) return
    if (list?.contains(document.activeElement) === true) row.focus()
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
  }

  useIsomorphicLayoutEffect(() => {
    if (menu !== 'chapterList') return
    const at = optionsRef.current.findIndex((entry) => entry.index === currentChapterRef.current)
    shell.selectChapterActive(at >= 0 ? at : 0)
    const frame = window.requestAnimationFrame(() => {
      const list = refs.chapterList.current
      const row = list?.querySelector<HTMLElement>('.novel-moyu-dock-item.is-current') ?? null
      if (list !== null && row !== null) {
        const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
        list.scrollTop = Math.max(0, top - list.clientHeight / 2 + row.offsetHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [menu, refs, shell])

  const jump = (index: number): void => {
    chat.jump(index)
  }
  const closeChapterMenu = (): void => {
    shell.closeMenu()
    shell.setChapterSearch(EMPTY_CHAPTER_FILTER)
  }

  return (
    <>
      <MoyuMenu
        open={menu === 'chapterList'}
        trigger={refs.chapterBtn.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterMenu')}
        onClose={closeChapterMenu}
      >
        <div
          className="novel-moyu-dock-panel novel-moyu-dock-chapters"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              if (chapterOptions.length === 0) return
              event.preventDefault()
              moveChapterActive(event.key === 'ArrowDown' ? 1 : -1)
              return
            }
            if (event.key !== 'Enter') return
            // 回车只认搜索框与章节行：脚注的「完整目录」也是一颗按钮，别被这里抢掉原生激活。
            // 行上回车＝跳**焦点那一行**（Tab 走到第 5 行就该去第 5 章）；只有搜索框里才认上下选的激活行。
            const target = event.target
            const row = target instanceof Element ? target.closest<HTMLElement>('.novel-moyu-dock-item') : null
            if (!(target instanceof HTMLInputElement) && row === null) return
            const picked = row === null ? chapterOptions[chapterActiveSafe] : chapterOptions[Number(row.dataset.slot)]
            if (picked === undefined) return
            event.preventDefault()
            closeChapterMenu()
            jump(picked.index)
          }}
        >
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.chapterMenu')}</span>
            <span className="novel-moyu-dock-panel-sub">{chapterProgressLabel}</span>
          </div>
          <input
            type="search"
            data-dialog-initial
            className="novel-moyu-dock-search"
            value={chapterFilter}
            placeholder={t('reader.moyu.dock.chapterSearch')}
            aria-label={t('reader.moyu.dock.chapterSearch')}
            onChange={(event) => {
              shell.setChapterSearch(event.target.value)
              shell.selectChapterActive(0)
            }}
          />
          <div
            ref={refs.chapterList}
            className="novel-moyu-dock-list"
            role="listbox"
            aria-label={t('reader.moyu.dock.chapterMenu')}
          >
            {toc === null ? (
              <div className="novel-moyu-dock-empty">{t('reader.tocLoading')}</div>
            ) : chapterOptions.length === 0 ? (
              <div className="novel-moyu-dock-empty">{t('reader.moyu.search.empty')}</div>
            ) : (
              chapterOptions.map((entry, index) => (
                <button
                  key={entry.index}
                  type="button"
                  role="option"
                  aria-selected={index === chapterActiveSafe}
                  data-slot={index}
                  className={[
                    'novel-moyu-dock-item',
                    entry.index === currentChapter ? 'is-current' : '',
                    index === chapterActiveSafe ? 'is-active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onFocus={() => shell.selectChapterActive(index)}
                  onMouseEnter={() => shell.selectChapterActive(index)}
                  onClick={() => {
                    closeChapterMenu()
                    jump(entry.index)
                  }}
                >
                  <span className="novel-moyu-dock-item-no">{String(entry.index + 1).padStart(3, '0')}</span>
                  <span className="novel-moyu-dock-item-name">{highlightName(entry.name, chapterFilter)}</span>
                </button>
              ))
            )}
          </div>
          <div className="novel-moyu-dock-panel-foot">
            {totalChapters > 0 && <span>{t('reader.moyu.dock.chapterMenuFoot', { total: totalChapters })}</span>}
            {!dockOpen && (
              <button
                type="button"
                className="novel-moyu-dock-foot-link"
                onClick={() => {
                  closeChapterMenu()
                  shell.openDock()
                  shell.selectDockTab('files')
                }}
              >
                {t('reader.moyu.dock.openFiles')}
              </button>
            )}
          </div>
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'chapterDetail'}
        trigger={refs.chapterDetailBtn.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterDetail')}
        onClose={() => shell.closeMenu()}
      >
        <div className="novel-moyu-dock-panel">
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.chapterDetail')}</span>
            <span className="novel-moyu-dock-panel-sub" title={currentChapterLabel}>
              {currentChapterLabel}
            </span>
          </div>
          {hasChapterText && (
            <div className="novel-moyu-dock-bar" role="presentation">
              <i style={{ width: `${Math.round(chapterFraction * 100)}%` }} />
            </div>
          )}
          <div className="novel-moyu-dock-rows">
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.chars')}</span>
              <b>{currentContent === null ? '—' : t('reader.moyu.unit.chars', { n: formatTok(chapterChars, t) })}</b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.estimate')}</span>
              <b>
                {chapterMinutes === null ? '—' : t('reader.moyu.dock.estimateMinutes', { minutes: chapterMinutes })}
              </b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.position')}</span>
              <b>
                {currentProjection.paragraphCount === 0 || readingSlot < 0
                  ? '—'
                  : t('reader.moyu.dock.positionValue', {
                      percent: Math.round(chapterFraction * 100),
                      n: readingSlot + 1,
                      total: currentProjection.paragraphCount,
                    })}
              </b>
            </div>
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.remainingRow')}</span>
              <b>
                {!hasChapterText
                  ? '—'
                  : remainingMinutes === null
                    ? t('reader.moyu.dock.remainingDone')
                    : t('reader.moyu.dock.remaining', { minutes: remainingMinutes })}
              </b>
            </div>
          </div>
        </div>
      </MoyuMenu>

      <MoyuMenu
        open={menu === 'readingStats'}
        trigger={refs.readingStatsBtn.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.stats')}
        onClose={() => shell.closeMenu()}
      >
        <div className="novel-moyu-dock-panel">
          <div className="novel-moyu-dock-panel-head">
            <span className="novel-moyu-dock-panel-title">{t('reader.moyu.dock.stats')}</span>
            <span className="novel-moyu-dock-panel-sub">{bookProgressDetail}</span>
          </div>
          <div className="novel-moyu-dock-bar" role="presentation">
            <i style={{ width: `${bookProgress}%` }} />
          </div>
          <div className="novel-moyu-dock-rows">
            <div className="novel-moyu-dock-row">
              <span>{t('reader.moyu.dock.statsPosition')}</span>
              <b>{chapterProgressLabel}</b>
            </div>
            {bookChars !== null && (
              <div className="novel-moyu-dock-row">
                <span>{t('reader.moyu.dock.statsBookChars')}</span>
                <b>{t('reader.moyu.dock.bookChars', { value: formatTok(bookChars, t) })}</b>
              </div>
            )}
            {leftChars !== null && (
              <div className="novel-moyu-dock-row">
                <span>{t('reader.moyu.dock.statsLeftChars')}</span>
                <b>{t('reader.moyu.dock.bookChars', { value: formatTok(leftChars, t) })}</b>
              </div>
            )}
          </div>
          {averageChapterChars === null && (
            <div className="novel-moyu-dock-note">{t('reader.moyu.dock.statsNeedMore')}</div>
          )}
        </div>
      </MoyuMenu>
    </>
  )
}
