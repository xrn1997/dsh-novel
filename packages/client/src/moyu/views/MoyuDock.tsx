import { Fragment, useCallback, useEffect, useMemo } from 'react'
import type { ReactNode } from 'react'
import { Icon } from '../../ui/icons.js'
import { useCopy } from '../../copy/index.js'
import { useChapterIndex } from './moyu-chapter-index.js'
import { isNarrowMoyuStageOf, narrowBasisWidthOf, MOYU_DOCK_WIDTH_STEP } from '../geometry.js'
import { useMoyuRuntime, useShellSlice } from './stage-context.js'
import { dockMetricsOf } from './stage-shell-view.js'
import type { MoyuCtxMenu, PreviewTab } from './types.js'
import {
  previewNodeOf,
  previewTabNameOf as previewTabNameOfOf,
  previewTabPathOf as previewTabPathOfOf,
  tabIconOf as tabIconOfOf,
} from './moyu-preview-view.js'
import { MoyuFilesTree } from './MoyuFilesTree.js'
import {
  CloseFillIcon,
  CollapseAllIcon,
  EyeIcon,
  EyeOffIcon,
  FolderSheetIcon,
  FullscreenIcon,
  PanelIcon,
  PlusIcon,
} from './moyu-icons.js'
import { PathLabel } from './moyu-preview.js'
import { MoyuTooltip } from './moyu-tooltip.js'

/** 文件坞：只订阅自己渲染的坞切片（宽/标签/搜索/文件树）并用外壳语义命令驱动；
 *  坞宽拖拽与落盘归外壳模块，不再由舞台摊 46 个 props 与拖拽 ref。 */
export function MoyuDock(): ReactNode {
  const runtime = useMoyuRuntime()
  const { shell, refs, reader, chat } = runtime
  const t = useCopy()
  const stageRect = useShellSlice((s) => s.stageRect)
  const savedDockWidth = useShellSlice((s) => s.savedDockWidth)
  const dragDockWidth = useShellSlice((s) => s.dragDockWidth)
  const dockFullscreen = useShellSlice((s) => s.dockFullscreen)
  const activeDockTab = useShellSlice((s) => s.activeDockTab)
  const previewTabs = useShellSlice((s) => s.previewTabs)
  const activePreview = useShellSlice((s) => s.activePreview)
  const openEditorsOpen = useShellSlice((s) => s.openEditorsOpen)
  const chaptersOpen = useShellSlice((s) => s.chaptersOpen)
  const filter = useShellSlice((s) => s.filter)
  const hideVisited = useShellSlice((s) => s.hideVisited)
  const searchOpen = useShellSlice((s) => s.searchOpen)
  const searchSettingsOpen = useShellSlice((s) => s.searchSettingsOpen)
  const searchScope = useShellSlice((s) => s.searchScope)
  const chapterFilter = useShellSlice((s) => s.chapterFilter)
  const menu = useShellSlice((s) => s.menu)
  const stripScrollSides = useShellSlice((s) => s.stripScrollSides)
  const activeDockTabId = activeDockTab
  const visited = useShellSlice((s) => s.visited)

  const { dockBounds, dockWidth } = dockMetricsOf({ stageRect, savedDockWidth, dragDockWidth })
  const narrowStage = isNarrowMoyuStageOf(narrowBasisWidthOf(stageRect?.width ?? null))
  const currentChapter = reader.state.currentChapter
  const toc = reader.state.toc
  const chapters = reader.state.chapters

  const { filteredChapters, filteredRootRows } = useChapterIndex({
    toc,
    t,
    currentChapter,
    visited,
    filter,
    hideVisited,
    searchScope,
    turnProjections: reader.turnProjections,
    chapterFilter,
  })

  const matchCount = filteredChapters.length + filteredRootRows.length

  const previewTabNameOf = useCallback((tab: PreviewTab): string => previewTabNameOfOf(tab, toc), [toc])
  const previewTabPathOf = useCallback((tab: PreviewTab): string => previewTabPathOfOf(tab, toc), [toc])
  const tabIconOf = useCallback((tab: PreviewTab, base: string): ReactNode => tabIconOfOf(tab, base, t), [t])

  const activePreviewNode = useMemo(
    () =>
      previewNodeOf({
        activePreview,
        activeDockTab: activeDockTabId,
        t,
        title: reader.title,
        toc,
        importNotesCount: reader.importNotesCount,
        setActiveDockTab: (id: string) => shell.selectDockTab(id),
        turnProjections: reader.turnProjections,
        chapters,
        openInReader: chat.openInReader,
      }),
    [
      activePreview,
      activeDockTabId,
      t,
      reader.title,
      toc,
      reader.importNotesCount,
      shell,
      reader.turnProjections,
      chapters,
      chat,
    ],
  )

  const setChaptersOpen = useCallback(
    (fn: (open: boolean) => boolean): void => {
      const current = shell.state.chaptersOpen
      if (fn(current) !== current) shell.toggleChaptersOpen()
    },
    [shell],
  )
  const setCtxMenu = useCallback(
    (next: MoyuCtxMenu | null): void => {
      if (next === null) shell.closeCtxMenu()
      else shell.openCtxMenu(next)
    },
    [shell],
  )

  const updateStripScroll = useCallback((): void => {
    const el = refs.stripTabs.current
    if (el === null) return
    const start = el.scrollLeft > 1
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    shell.setStripScrollSides([start ? 'start' : '', end ? 'end' : ''].filter(Boolean).join(' '))
  }, [refs, shell])

  useEffect(() => {
    updateStripScroll()
  }, [previewTabs.length, updateStripScroll])

  const filesTreeNode = (
    <MoyuFilesTree
      treeRef={refs.tree}
      chaptersOpen={chaptersOpen}
      setChaptersOpen={setChaptersOpen}
      filteredChapters={filteredChapters}
      filteredRootRows={filteredRootRows}
      currentChapter={currentChapter}
      visited={visited}
      filter={filter}
      jumpFromTree={chat.jumpFromTree}
      openPreviewTab={(target) => shell.openPreviewTab(target)}
      setCtxMenu={setCtxMenu}
      t={t}
    />
  )

  return (
    <aside ref={refs.dock} className="novel-moyu-dock" aria-label={t('reader.moyu.files')}>
      {/* 0 宽布局把手：绝对定位骑在坞左规 0.5px 边线上，不劈断会话头分隔线。 */}
      {!dockFullscreen && (
        <div
          className="novel-moyu-dock-sep"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('reader.moyu.dockResize')}
          aria-valuemin={dockBounds.min}
          aria-valuemax={dockBounds.max}
          aria-valuenow={dockWidth}
          tabIndex={0}
          onKeyDown={(event) => {
            // 键盘一次性提交：每一步是一次明确落盘（拖拽才是「松手才落」）。
            const next =
              event.key === 'ArrowLeft'
                ? dockWidth + MOYU_DOCK_WIDTH_STEP
                : event.key === 'ArrowRight'
                  ? dockWidth - MOYU_DOCK_WIDTH_STEP
                  : event.key === 'Home'
                    ? dockBounds.min
                    : event.key === 'End'
                      ? dockBounds.max
                      : undefined
            if (next === undefined) return
            event.preventDefault()
            shell.commitDockWidth(next)
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            shell.beginDockResize(event.clientX, dockWidth)
          }}
          onPointerMove={(event) => {
            shell.previewDockResize(event.clientX)
          }}
          onPointerUp={(event) => {
            shell.finishDockResize()
            event.currentTarget.releasePointerCapture(event.pointerId)
          }}
          onLostPointerCapture={() => {
            shell.cancelDockResize()
          }}
        />
      )}
      <div className="novel-moyu-dock-strip">
        <div
          ref={refs.stripTabs}
          className="novel-moyu-dock-strip-tabs"
          role="tablist"
          data-strip-scroll={stripScrollSides || undefined}
          onScroll={updateStripScroll}
        >
          <div className={`novel-moyu-dock-tab${activeDockTabId === 'files' ? ' is-on' : ''}`}>
            <button
              type="button"
              role="tab"
              aria-selected={activeDockTabId === 'files'}
              className="novel-moyu-dock-tab-main"
              onClick={() => shell.selectDockTab('files')}
            >
              <span className="novel-moyu-dock-tab-icon is-folder" aria-hidden="true">
                <FolderSheetIcon />
              </span>
              <span className="novel-moyu-dock-tab-title">{t('reader.moyu.files')}</span>
            </button>
            <button
              type="button"
              className="novel-moyu-dock-tab-close"
              aria-label={t('reader.moyu.collapseSidebar')}
              onClick={() => shell.closeDock()}
            >
              <CloseFillIcon />
            </button>
          </div>
          {previewTabs.map((tab) => (
            <Fragment key={tab.id}>
              <div className="novel-moyu-dock-slot" aria-hidden="true" />
              <div
                className={`novel-moyu-dock-tab${activeDockTabId === tab.id ? ' is-on' : ''}`}
                title={previewTabPathOf(tab)}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  shell.closePreviewTab(tab.id)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  shell.openCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeDockTabId === tab.id}
                  className="novel-moyu-dock-tab-main"
                  onClick={() => shell.selectDockTab(tab.id)}
                >
                  {tabIconOf(tab, 'novel-moyu-dock-tab-icon')}
                  <span className="novel-moyu-dock-tab-title">{previewTabNameOf(tab)}</span>
                </button>
                <button
                  type="button"
                  className="novel-moyu-dock-tab-close"
                  aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                  onClick={() => shell.closePreviewTab(tab.id)}
                >
                  <CloseFillIcon />
                </button>
              </div>
            </Fragment>
          ))}
        </div>
        <button
          ref={refs.addTabBtn}
          type="button"
          className="novel-moyu-dock-addtab"
          aria-label={t('reader.moyu.openFile')}
          aria-haspopup="menu"
          aria-expanded={menu === 'dockAdd'}
          onClick={() => {
            shell.closeQuickOpen()
            shell.toggleMenu('dockAdd')
          }}
        >
          <PlusIcon />
        </button>
        <div className="novel-moyu-dock-strip-fill" />
        <div className="novel-moyu-dock-strip-chrome">
          <MoyuTooltip label={dockFullscreen ? t('reader.moyu.exitFullscreen') : t('reader.moyu.fullscreen')}>
            <button
              type="button"
              className="novel-moyu-icon-btn"
              aria-label={dockFullscreen ? t('reader.moyu.exitFullscreen') : t('reader.moyu.fullscreen')}
              onClick={() => {
                // 窄屏坞本来就是整栏覆盖：全屏开关无意义，点它＝收起抽屉。
                if (narrowStage) shell.closeDock()
                else shell.toggleDockFullscreen()
              }}
            >
              <FullscreenIcon exit={dockFullscreen} />
            </button>
          </MoyuTooltip>
          <MoyuTooltip label={t('reader.moyu.collapseSidebar')}>
            <button
              type="button"
              className="novel-moyu-icon-btn"
              aria-label={t('reader.moyu.collapseSidebarAria')}
              onClick={() => shell.closeDock()}
            >
              <PanelIcon mirrored />
            </button>
          </MoyuTooltip>
        </div>
      </div>
      {activePreviewNode !== null ? (
        activePreviewNode
      ) : (
        <>
          <div className="novel-moyu-files-header">
            <PathLabel path={reader.title} dir="" name={reader.title} />
            <div className="novel-moyu-files-actions">
              <MoyuTooltip label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}>
                <button
                  type="button"
                  className="novel-moyu-tool"
                  aria-label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}
                  onClick={() => shell.toggleChaptersOpen()}
                >
                  <CollapseAllIcon />
                </button>
              </MoyuTooltip>
              <MoyuTooltip label={t('reader.moyu.searchPlaceholder')}>
                <button
                  type="button"
                  className="novel-moyu-tool"
                  aria-label={t('reader.moyu.searchPlaceholder')}
                  aria-expanded={searchOpen}
                  onClick={() => shell.toggleFileSearch()}
                >
                  <Icon name="search" />
                </button>
              </MoyuTooltip>
              <MoyuTooltip label={t('reader.moyu.files.more')}>
                <button
                  ref={refs.filesMoreBtn}
                  type="button"
                  className="novel-moyu-tool"
                  aria-label={t('reader.moyu.files.more')}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'filesMore'}
                  onClick={() => shell.toggleMenu('filesMore')}
                >
                  <Icon name="more" />
                </button>
              </MoyuTooltip>
            </div>
          </div>
          {searchOpen && (
            <div className="novel-moyu-files-search">
              <div className="novel-moyu-files-search-field">
                <MoyuTooltip label={t('reader.moyu.search.settings')}>
                  <button
                    ref={refs.searchSettingsBtn}
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-label={t('reader.moyu.search.settings')}
                    aria-haspopup="menu"
                    aria-expanded={searchSettingsOpen}
                    onClick={() => shell.toggleSearchSettings()}
                  >
                    <Icon name="search" />
                  </button>
                </MoyuTooltip>
                <input
                  type="search"
                  value={filter}
                  placeholder={t('reader.moyu.searchPlaceholder')}
                  aria-label={t('reader.moyu.searchPlaceholder')}
                  onChange={(event) => shell.setFileFilter(event.target.value)}
                />
                <MoyuTooltip
                  label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}
                >
                  <button
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-pressed={hideVisited}
                    aria-label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}
                    onClick={() => shell.toggleHideVisited()}
                  >
                    {hideVisited ? <EyeOffIcon /> : <EyeIcon />}
                  </button>
                </MoyuTooltip>
                {filter !== '' && (
                  <button
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-label={t('reader.moyu.clearSearch')}
                    onClick={() => shell.clearFileFilter()}
                  >
                    <Icon name="close" />
                  </button>
                )}
              </div>
            </div>
          )}
          <div className="novel-moyu-search-status">
            {searchOpen && filter !== '' && (
              <span className="novel-moyu-search-status-line">
                {matchCount === 0
                  ? t('reader.moyu.search.empty')
                  : t('reader.moyu.search.results', { count: matchCount })}
              </span>
            )}
          </div>
          {previewTabs.length > 0 && (
            <div className="novel-moyu-open-editors" data-open={openEditorsOpen ? 'true' : 'false'}>
              <button
                type="button"
                className="novel-moyu-open-editors-head"
                aria-expanded={openEditorsOpen}
                onClick={() => shell.toggleOpenEditors()}
              >
                <span className="novel-moyu-open-editors-chevron">
                  <Icon name="down" />
                </span>
                <span>{t('reader.moyu.openEditors')}</span>
              </button>
              {openEditorsOpen &&
                previewTabs.map((tab) => (
                  <div key={tab.id} className={`novel-moyu-open-row${activeDockTabId === tab.id ? ' is-on' : ''}`}>
                    <button
                      type="button"
                      className="novel-moyu-open-row-main"
                      aria-label={t('reader.moyu.openEditors.open', { name: previewTabNameOf(tab) })}
                      title={previewTabPathOf(tab)}
                      onClick={() => shell.selectDockTab(tab.id)}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return
                        event.preventDefault()
                        shell.closePreviewTab(tab.id)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        shell.openCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                      }}
                    >
                      {tabIconOf(tab, 'novel-moyu-open-row-icon')}
                      <span className="novel-moyu-open-row-name">{previewTabNameOf(tab)}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-open-row-close"
                      aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                      onClick={() => shell.closePreviewTab(tab.id)}
                    >
                      <CloseFillIcon />
                    </button>
                  </div>
                ))}
            </div>
          )}
          {filesTreeNode}
        </>
      )}
    </aside>
  )
}
