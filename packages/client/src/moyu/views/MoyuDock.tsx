import { Icon } from '../../ui/icons.js'
/** 文件坞（dock）的渲染叶：从 `MoyuStage.tsx` 原样搬出的 `<aside className="novel-moyu-dock">` 子树。
 *  只搬家、不改行为：坞宽拖拽把手、标签条、文件头、搜索框、打开编辑器与文件树全部按原结构渲染。
 *  状态、effect、键盘处理与 ref 仍住舞台——本组件只接 props 给出的值 / 回调 / ref，`dockRef` 也由舞台创建
 *  （父级 effect 还用它量宽与滚树）。 */
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react'
import { Fragment } from 'react'
import type { Translate } from '../../copy/index.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { MOYU_DOCK_WIDTH_STEP, clampMoyuDockWidth } from '../geometry.js'
import type { PreviewTab } from './types.js'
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

/** 坞的 props 面：字段名沿用舞台上原来的变量名，调用点按同一个字面量构造。 */
export interface MoyuDockProps {
  /** 文案取词口（与 `MoyuBody` 同形：舞台传 `useCopy()` 的结果，坞不自己取词）。 */
  t: Translate
  /** 书名：文件头 PathLabel 的路径与文件名。 */
  title: string
  /** 坞盒：舞台创建，父级 effect 仍读它，坞只挂载。 */
  dockRef: RefObject<HTMLElement | null>
  dockFullscreen: boolean
  /** 坞宽界（`geometry.ts` 的只读投影）：把手的 aria 读数与键盘 Home / End 用。 */
  dockBounds: { readonly min: number; readonly max: number }
  dockWidth: number
  dockDragRef: RefObject<{ x: number; width: number } | null>
  dragDockWidthRef: RefObject<number | null>
  /** 拖拽期的预览宽：只在 pointermove 落 state，松手才经 `commitDockWidth` 落盘。 */
  setDragDockWidth: Dispatch<SetStateAction<number | null>>
  commitDockWidth: (width: number) => void
  setDockFullscreen: Dispatch<SetStateAction<boolean>>
  setDockOpen: Dispatch<SetStateAction<boolean>>
  activeDockTab: string
  setActiveDockTab: Dispatch<SetStateAction<string>>
  previewTabs: readonly PreviewTab[]
  /** 当前 tab 的内容面（舞台按目标算好）：坞只决定它替不替文件树。 */
  activePreviewNode: ReactNode
  openEditorsOpen: boolean
  setOpenEditorsOpen: Dispatch<SetStateAction<boolean>>
  closePreviewTab: (id: string) => void
  previewTabNameOf: (tab: PreviewTab) => string
  previewTabPathOf: (tab: PreviewTab) => string
  tabIconOf: (tab: PreviewTab, base: string) => ReactNode
  chaptersOpen: boolean
  setChaptersOpen: Dispatch<SetStateAction<boolean>>
  filter: string
  setFilter: Dispatch<SetStateAction<string>>
  hideVisited: boolean
  setHideVisited: Dispatch<SetStateAction<boolean>>
  searchOpen: boolean
  setSearchOpen: Dispatch<SetStateAction<boolean>>
  searchSettingsOpen: boolean
  setSearchSettingsOpen: Dispatch<SetStateAction<boolean>>
  setQuickOpen: Dispatch<SetStateAction<boolean>>
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  /** 右键菜单落点：坞只发「tab 上下文」这一种，其余落点由舞台自己的树与菜单发。 */
  setCtxMenu: (anchor: { x: number; y: number; target: { kind: 'tab'; id: string } }) => void
  addTabBtnRef: RefObject<HTMLButtonElement | null>
  filesMoreBtnRef: RefObject<HTMLButtonElement | null>
  searchSettingsBtnRef: RefObject<HTMLButtonElement | null>
  matchCount: number
  narrowStage: boolean
  /** 文件树子树（舞台 memo 好的节点）：坞只负责摆位置。 */
  filesTreeNode: ReactNode
  stripTabsRef: RefObject<HTMLDivElement | null>
  stripScrollSides: string
  updateStripScroll: () => void
  stageWidth: number
}

/** 坞只渲染：所有 state 与回调都由舞台持有，条件挂载语义留在调用点的 `{dockOpen && ...}`。 */
export function MoyuDock(props: MoyuDockProps): ReactNode {
  const {
    t,
    title,
    dockRef,
    dockFullscreen,
    dockBounds,
    dockWidth,
    dockDragRef,
    dragDockWidthRef,
    setDragDockWidth,
    commitDockWidth,
    setDockFullscreen,
    setDockOpen,
    activeDockTab,
    setActiveDockTab,
    previewTabs,
    activePreviewNode,
    openEditorsOpen,
    setOpenEditorsOpen,
    closePreviewTab,
    previewTabNameOf,
    previewTabPathOf,
    tabIconOf,
    chaptersOpen,
    setChaptersOpen,
    filter,
    setFilter,
    hideVisited,
    setHideVisited,
    searchOpen,
    setSearchOpen,
    searchSettingsOpen,
    setSearchSettingsOpen,
    setQuickOpen,
    menu,
    setMenu,
    setCtxMenu,
    addTabBtnRef,
    filesMoreBtnRef,
    searchSettingsBtnRef,
    matchCount,
    narrowStage,
    filesTreeNode,
    stripTabsRef,
    stripScrollSides,
    updateStripScroll,
    stageWidth,
  } = props

  return (
    <aside ref={dockRef} className="novel-moyu-dock" aria-label={t('reader.moyu.files')}>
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
            commitDockWidth(next)
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            dockDragRef.current = { x: event.clientX, width: dockWidth }
            dragDockWidthRef.current = null
          }}
          onPointerMove={(event) => {
            const origin = dockDragRef.current
            if (origin === null) return
            // 拖拽期只改预览 state：每 pointermove 落一次 localStorage 会把主线程写盘当帧泵。
            const next = clampMoyuDockWidth(origin.width + origin.x - event.clientX, stageWidth)
            dragDockWidthRef.current = next
            setDragDockWidth(next)
          }}
          onPointerUp={(event) => {
            const next = dragDockWidthRef.current
            dragDockWidthRef.current = null
            if (next !== null) commitDockWidth(next)
            event.currentTarget.releasePointerCapture(event.pointerId)
          }}
          onLostPointerCapture={() => {
            dockDragRef.current = null
            dragDockWidthRef.current = null
            setDragDockWidth(null)
          }}
        />
      )}
      <div className="novel-moyu-dock-strip">
        <div
          ref={stripTabsRef}
          className="novel-moyu-dock-strip-tabs"
          role="tablist"
          data-strip-scroll={stripScrollSides || undefined}
          onScroll={updateStripScroll}
        >
          <div className={`novel-moyu-dock-tab${activeDockTab === 'files' ? ' is-on' : ''}`}>
            <button
              type="button"
              role="tab"
              aria-selected={activeDockTab === 'files'}
              className="novel-moyu-dock-tab-main"
              onClick={() => setActiveDockTab('files')}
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
              onClick={() => setDockOpen(false)}
            >
              <CloseFillIcon />
            </button>
          </div>
          {previewTabs.map((tab) => (
            <Fragment key={tab.id}>
              <div className="novel-moyu-dock-slot" aria-hidden="true" />
              <div
                className={`novel-moyu-dock-tab${activeDockTab === tab.id ? ' is-on' : ''}`}
                title={previewTabPathOf(tab)}
                onAuxClick={(event) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  closePreviewTab(tab.id)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeDockTab === tab.id}
                  className="novel-moyu-dock-tab-main"
                  onClick={() => setActiveDockTab(tab.id)}
                >
                  {tabIconOf(tab, 'novel-moyu-dock-tab-icon')}
                  <span className="novel-moyu-dock-tab-title">{previewTabNameOf(tab)}</span>
                </button>
                <button
                  type="button"
                  className="novel-moyu-dock-tab-close"
                  aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                  onClick={() => closePreviewTab(tab.id)}
                >
                  <CloseFillIcon />
                </button>
              </div>
            </Fragment>
          ))}
        </div>
        <button
          ref={addTabBtnRef}
          type="button"
          className="novel-moyu-dock-addtab"
          aria-label={t('reader.moyu.openFile')}
          aria-haspopup="menu"
          aria-expanded={menu === 'dockAdd'}
          onClick={() => {
            setQuickOpen(false)
            setMenu((value) => (value === 'dockAdd' ? null : 'dockAdd'))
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
                if (narrowStage) setDockOpen(false)
                else setDockFullscreen((value) => !value)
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
              onClick={() => setDockOpen(false)}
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
            <PathLabel path={title} dir="" name={title} />
            <div className="novel-moyu-files-actions">
              <MoyuTooltip label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}>
                <button
                  type="button"
                  className="novel-moyu-tool"
                  aria-label={chaptersOpen ? t('reader.moyu.files.collapseAll') : t('reader.moyu.files.expandAll')}
                  onClick={() => setChaptersOpen((value) => !value)}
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
                  onClick={() => setSearchOpen((value) => !value)}
                >
                  <Icon name="search" />
                </button>
              </MoyuTooltip>
              <MoyuTooltip label={t('reader.moyu.files.more')}>
                <button
                  ref={filesMoreBtnRef}
                  type="button"
                  className="novel-moyu-tool"
                  aria-label={t('reader.moyu.files.more')}
                  aria-haspopup="menu"
                  aria-expanded={menu === 'filesMore'}
                  onClick={() => setMenu((value) => (value === 'filesMore' ? null : 'filesMore'))}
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
                    ref={searchSettingsBtnRef}
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-label={t('reader.moyu.search.settings')}
                    aria-haspopup="menu"
                    aria-expanded={searchSettingsOpen}
                    onClick={() => setSearchSettingsOpen((value) => !value)}
                  >
                    <Icon name="search" />
                  </button>
                </MoyuTooltip>
                <input
                  type="search"
                  value={filter}
                  placeholder={t('reader.moyu.searchPlaceholder')}
                  aria-label={t('reader.moyu.searchPlaceholder')}
                  onChange={(event) => setFilter(event.target.value)}
                />
                <MoyuTooltip
                  label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}
                >
                  <button
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-pressed={hideVisited}
                    aria-label={hideVisited ? t('reader.moyu.search.showVisited') : t('reader.moyu.search.hideVisited')}
                    onClick={() => setHideVisited((value) => !value)}
                  >
                    {hideVisited ? <EyeOffIcon /> : <EyeIcon />}
                  </button>
                </MoyuTooltip>
                {filter !== '' && (
                  <button
                    type="button"
                    className="novel-moyu-tool novel-moyu-search-tool"
                    aria-label={t('reader.moyu.clearSearch')}
                    onClick={() => setFilter('')}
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
                onClick={() => setOpenEditorsOpen((value) => !value)}
              >
                <span className="novel-moyu-open-editors-chevron">
                  <Icon name="down" />
                </span>
                <span>{t('reader.moyu.openEditors')}</span>
              </button>
              {openEditorsOpen &&
                previewTabs.map((tab) => (
                  <div key={tab.id} className={`novel-moyu-open-row${activeDockTab === tab.id ? ' is-on' : ''}`}>
                    <button
                      type="button"
                      className="novel-moyu-open-row-main"
                      aria-label={t('reader.moyu.openEditors.open', { name: previewTabNameOf(tab) })}
                      title={previewTabPathOf(tab)}
                      onClick={() => setActiveDockTab(tab.id)}
                      onAuxClick={(event) => {
                        if (event.button !== 1) return
                        event.preventDefault()
                        closePreviewTab(tab.id)
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setCtxMenu({ x: event.clientX, y: event.clientY, target: { kind: 'tab', id: tab.id } })
                      }}
                    >
                      {tabIconOf(tab, 'novel-moyu-open-row-icon')}
                      <span className="novel-moyu-open-row-name">{previewTabNameOf(tab)}</span>
                    </button>
                    <button
                      type="button"
                      className="novel-moyu-open-row-close"
                      aria-label={t('reader.moyu.openEditors.close', { name: previewTabNameOf(tab) })}
                      onClick={() => closePreviewTab(tab.id)}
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
