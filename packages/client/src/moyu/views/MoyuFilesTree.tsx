import { Icon } from '../../ui/icons.js'
import { WindowedRows } from '../../app/WindowedRows.js'
import { memo } from 'react'
import type { RefObject } from 'react'
import type { Translate } from '../../copy/index.js'
import { TsBadgeIcon } from './moyu-icons.js'
import { highlightName } from './moyu-parts.js'
import type { PreviewTargetReadme, PreviewTargetProject } from './types.js'

export interface MoyuFilesTreeProps {
  treeRef: RefObject<HTMLDivElement | null>
  chaptersOpen: boolean
  setChaptersOpen: (fn: (open: boolean) => boolean) => void
  filteredChapters: Array<{ index: number; fileName: string }>
  filteredRootRows: Array<{
    id: string
    name: string
    iconClass: string
    icon: React.ReactNode
    target: PreviewTargetReadme | PreviewTargetProject
  }>
  currentChapter: number
  visited: Set<number>
  filter: string
  jumpFromTree: (index: number) => void
  openPreviewTab: (target: PreviewTargetReadme | PreviewTargetProject) => void
  setCtxMenu: (
    menu: {
      x: number
      y: number
      target: PreviewTargetReadme | PreviewTargetProject | { kind: 'chapter'; index: number }
    } | null,
  ) => void
  t: Translate
}

/** 文件坞的目录树：章节在前、布景文件在后；行上下文菜单由舞台的 `setCtxMenu` 接管。 */
export const MoyuFilesTree = memo(function MoyuFilesTree(props: MoyuFilesTreeProps) {
  const {
    treeRef,
    chaptersOpen,
    setChaptersOpen,
    filteredChapters,
    filteredRootRows,
    currentChapter,
    visited,
    filter,
    jumpFromTree,
    openPreviewTab,
    setCtxMenu,
    t,
  } = props
  return (
    <div ref={treeRef} className="novel-moyu-files-tree" tabIndex={-1}>
      <ul className="novel-moyu-tree-level">
        <li className="novel-moyu-tree-item">
          <div className="novel-moyu-tree-row">
            <button
              type="button"
              className="novel-moyu-tree-action"
              aria-expanded={chaptersOpen}
              onClick={() => setChaptersOpen((value) => !value)}
            >
              <span className="novel-moyu-tree-folder">
                <Icon name={chaptersOpen ? 'folderOpen' : 'folderClosed'} />
              </span>
              <span className="novel-moyu-tree-name">{t('reader.moyu.readme.meta.chapters')}</span>
            </button>
          </div>
          {chaptersOpen && (
            <ul className="novel-moyu-tree-level">
              <WindowedRows
                list
                rows={filteredChapters}
                active={filteredChapters.findIndex((c) => c.index === currentChapter)}
                rowHeight={24}
              >
                {({ index, fileName }) => (
                  <li key={index} className="novel-moyu-tree-item">
                    <div
                      className={`novel-moyu-tree-row${index === currentChapter ? ' is-current' : ''}`}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'chapter', index } })
                      }}
                    >
                      <button
                        type="button"
                        className="novel-moyu-tree-action"
                        data-chapter-file={index}
                        data-visited={visited.has(index) ? 'true' : 'false'}
                        aria-current={index === currentChapter ? 'true' : undefined}
                        onClick={() => jumpFromTree(index)}
                      >
                        <span className="novel-moyu-tree-file ts">
                          <TsBadgeIcon />
                        </span>
                        <span className="novel-moyu-tree-name">{highlightName(fileName, filter)}</span>
                      </button>
                      {visited.has(index) && (
                        <span className="novel-moyu-tree-dot" role="img" aria-label={t('reader.moyu.visited')} />
                      )}
                    </div>
                  </li>
                )}
              </WindowedRows>
            </ul>
          )}
        </li>
        {filteredRootRows.map((row) => (
          <li key={row.id} className="novel-moyu-tree-item">
            <div
              className="novel-moyu-tree-row"
              data-root-file={row.id}
              onContextMenu={(event) => {
                event.preventDefault()
                setCtxMenu({ x: event.clientX, y: event.clientY, target: row.target })
              }}
            >
              <button type="button" className="novel-moyu-tree-action" onClick={() => openPreviewTab(row.target)}>
                <span className={`novel-moyu-tree-file ${row.iconClass}`}>{row.icon}</span>
                <span className="novel-moyu-tree-name">{highlightName(row.name, filter)}</span>
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
})
