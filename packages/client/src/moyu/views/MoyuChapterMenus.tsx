/** 舞台底缘的三张章节 / 统计弹层：章节目录、本章详情、全书统计。
 *  从 `MoyuStage.tsx` 原样搬出的 `<MoyuMenu>` 子树，只搬家不改行为：目录的 ↑↓ / 回车键盘
 *  处理、过滤与「完整目录」跳转，详情与统计的逐格条件都保持原样。状态与 refs 仍住舞台。 */
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { MoyuMenu } from './moyu-menu.js'
import { formatTok, highlightName } from './moyu-parts.js'

/** 菜单的 props 面：字段名沿用舞台上原来的变量名，调用点按同一个字面量构造。 */
export interface MoyuChapterMenusProps {
  /** 文案取词口（舞台传 `useCopy()` 的结果，菜单不自己取词）。 */
  t: Translate
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  chapterBtnRef: RefObject<HTMLButtonElement | null>
  chapterDetailBtnRef: RefObject<HTMLButtonElement | null>
  readingStatsBtnRef: RefObject<HTMLButtonElement | null>
  chapterFilter: string
  setChapterFilter: Dispatch<SetStateAction<string>>
  /** 目录弹层的一页（舞台按当前章窗口或过滤结果算好）。 */
  chapterOptions: readonly { index: number; name: string }[]
  chapterActiveSafe: number
  setChapterActive: Dispatch<SetStateAction<number>>
  moveChapterActive: (delta: number) => void
  jump: (index: number) => void
  chapterProgressLabel: string
  toc: ChapterEntry[] | null
  chapterListRef: RefObject<HTMLDivElement | null>
  currentChapter: number
  totalChapters: number
  dockOpen: boolean
  setDockOpen: Dispatch<SetStateAction<boolean>>
  setActiveDockTab: Dispatch<SetStateAction<string>>
  currentChapterLabel: string
  hasChapterText: boolean
  chapterFraction: number
  currentContent: ChapterContent | null
  chapterChars: number
  chapterMinutes: number | null
  currentProjection: MoyuTurnProjection
  readingSlot: number
  remainingMinutes: number | null
  bookProgressDetail: string
  bookProgress: number
  bookChars: number | null
  leftChars: number | null
  averageChapterChars: number | null
}

/** 只渲染：所有 state 与回调都由舞台持有；`MoyuMenu` 关闭时自己回 `null`，挂载语义与原实现一致。 */
export function MoyuChapterMenus(props: MoyuChapterMenusProps): ReactNode {
  const {
    t,
    menu,
    setMenu,
    chapterBtnRef,
    chapterDetailBtnRef,
    readingStatsBtnRef,
    chapterFilter,
    setChapterFilter,
    chapterOptions,
    chapterActiveSafe,
    setChapterActive,
    moveChapterActive,
    jump,
    chapterProgressLabel,
    toc,
    chapterListRef,
    currentChapter,
    totalChapters,
    dockOpen,
    setDockOpen,
    setActiveDockTab,
    currentChapterLabel,
    hasChapterText,
    chapterFraction,
    currentContent,
    chapterChars,
    chapterMinutes,
    currentProjection,
    readingSlot,
    remainingMinutes,
    bookProgressDetail,
    bookProgress,
    bookChars,
    leftChars,
    averageChapterChars,
  } = props

  return (
    <>
      <MoyuMenu
        open={menu === 'chapterList'}
        trigger={chapterBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterMenu')}
        onClose={() => {
          setMenu(null)
          setChapterFilter('')
        }}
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
            setMenu(null)
            setChapterFilter('')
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
              setChapterFilter(event.target.value)
              setChapterActive(0)
            }}
          />
          <div
            ref={chapterListRef}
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
                  onFocus={() => setChapterActive(index)}
                  onMouseEnter={() => setChapterActive(index)}
                  onClick={() => {
                    setMenu(null)
                    setChapterFilter('')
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
                  setMenu(null)
                  setChapterFilter('')
                  setDockOpen(true)
                  setActiveDockTab('files')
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
        trigger={chapterDetailBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.chapterDetail')}
        onClose={() => setMenu(null)}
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
        trigger={readingStatsBtnRef.current}
        placement="above"
        align="center"
        role="dialog"
        ariaLabel={t('reader.moyu.dock.stats')}
        onClose={() => setMenu(null)}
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
