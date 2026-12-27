import { Icon } from '../../ui/icons.js'
import type { ReactNode, RefObject } from 'react'
import type { ChapterEntry, NavigationItem, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { plural, useCopy } from '../../copy/index.js'
import { ReaderNavigation } from './ReaderNavigation.js'

/**
 * 目录抽屉：0 宽 sticky 槽 + absolute 本体（锚视口、不切走正文宽度）。本组件只出壳与检索头，
 * 条目树归 `ReaderNavigation`，开合/当前项/居中落位归视图。
 *
 * 两条口径：
 *  ① **`drawerRef` 交给视图**：当前项居中要滚抽屉自己（扣吸顶头高），量的是本组件根节点；
 *  ② **检索词由视图持有**：Esc 清词但**不关抽屉**是抽屉内的局部键盘语义，词本身仍参与视图的
 *     过滤与当前项重算——组件只发 `onQueryChange`。
 */
export function ReaderTocDrawer(props: {
  drawerRef: RefObject<HTMLDivElement | null>
  darkController: boolean
  toc: ChapterEntry[] | null
  items: NavigationItem[]
  matchedLeaves: number
  totalLeaves: number
  query: string
  activeId: string | null
  onQueryChange: (value: string) => void
  onLocateCurrent: () => void
  onClose: () => void
  onNavigate: (target: ReadingTarget) => void
}): ReactNode {
  const {
    drawerRef,
    darkController,
    toc,
    items,
    matchedLeaves,
    totalLeaves,
    query,
    activeId,
    onQueryChange,
    onLocateCurrent,
    onClose,
    onNavigate,
  } = props
  const t = useCopy()
  return (
    <div className={darkController ? 'novel-drawer-slot novel-dark' : 'novel-drawer-slot'}>
      <div ref={drawerRef} className="novel-drawer" role="dialog" aria-label={t('reader.contents')}>
        <div className="novel-drawer-top" data-novel-drawer-header>
          <div className="novel-panel-head">
            <span className="novel-panel-head-title">
              {t('reader.contents')}
              {toc !== null && (
                <span className="novel-panel-head-sub">
                  {plural(t, toc.length, 'reader.export.chapterCount.one', 'reader.export.chapterCount.other', {
                    total: toc.length,
                  })}
                </span>
              )}
            </span>
            <button
              type="button"
              className="novel-panel-close"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={onClose}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
          <div className="novel-toc-toolbar">
            <div className="novel-toc-search">
              <Icon name="search" className="novel-toc-search-ic" />
              <input
                type="search"
                value={query}
                placeholder={t('reader.tocSearchPlaceholder')}
                aria-label={t('reader.tocSearchPlaceholder')}
                onChange={(e) => onQueryChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && query !== '') {
                    e.preventDefault()
                    e.stopPropagation()
                    e.nativeEvent.stopPropagation()
                    onQueryChange('')
                  }
                }}
              />
              {query !== '' && (
                <button
                  type="button"
                  className="novel-toc-clear"
                  aria-label={t('reader.tocSearchClear')}
                  title={t('reader.tocSearchClear')}
                  onClick={() => onQueryChange('')}
                >
                  <Icon name="close" size={12} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="novel-toc-locate"
              aria-label={t('reader.tocLocateCurrent')}
              title={t('reader.tocLocateCurrent')}
              onClick={onLocateCurrent}
            >
              <Icon name="locate" />
            </button>
          </div>
          {query.trim() !== '' && (
            <div className="novel-toc-count">{t('reader.tocMatchCount', { n: matchedLeaves, total: totalLeaves })}</div>
          )}
        </div>
        <ReaderNavigation
          items={items}
          activeId={activeId}
          // 目录点击是纯导航：先收抽屉，再由场景分流目标
          onNavigate={onNavigate}
          emptyText={query.trim() !== '' ? t('reader.tocNoMatch') : undefined}
        />
      </div>
    </div>
  )
}
