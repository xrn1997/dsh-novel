import { Icon } from '../../ui/icons.js'
import { useCopy } from '../../copy/index.js'
import { useMoyuRuntime, useShellSlice } from './stage-context.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { PanelIcon } from './moyu-icons.js'
import { TabLabel } from './moyu-parts.js'
import type { ReactNode } from 'react'

/** 舞台 header：面包屑、更多菜单、侧栏入口与 chat/trajectory 视图切换；只订阅自己渲染的切片。 */
export function MoyuStageHeader(): ReactNode {
  const { shell, refs, reader } = useMoyuRuntime()
  const t = useCopy()
  const menu = useShellSlice((s) => s.menu)
  const dockOpen = useShellSlice((s) => s.dockOpen)
  const activeTab = useShellSlice((s) => s.activeTab)
  return (
    <header className="novel-moyu-header">
      <div className="novel-moyu-header-leading" />
      <div className="novel-moyu-title-row">
        <div className="novel-moyu-title-cluster">
          <nav className="novel-moyu-crumbs" aria-label={t('reader.moyu.sessionHierarchy')}>
            <button type="button" className="novel-moyu-crumb" onClick={() => reader.scene.exitToShelf()}>
              {reader.title}
            </button>
            <span className="novel-moyu-crumb-sep" aria-hidden="true">
              /
            </span>
            <span className="novel-moyu-crumb is-current">{t('reader.moyu.sessionTitle')}</span>
          </nav>
        </div>
        <div className="novel-moyu-header-utilities">
          <div className="novel-moyu-menu-wrap">
            <MoyuTooltip label={t('reader.moyu.more')}>
              <button
                ref={refs.moreBtn}
                type="button"
                className="novel-moyu-icon-btn"
                aria-label={t('reader.moyu.more')}
                aria-haspopup="menu"
                aria-expanded={menu === 'more'}
                onClick={() => shell.toggleMenu('more')}
              >
                <Icon name="more" />
              </button>
            </MoyuTooltip>
          </div>
        </div>
        <div className="novel-moyu-header-corner">
          {!dockOpen && (
            <MoyuTooltip label={t('reader.moyu.openSidebar')}>
              <button
                type="button"
                className="novel-moyu-icon-btn"
                aria-label={t('reader.moyu.openSidebarAria')}
                onClick={() => shell.openDock()}
              >
                <PanelIcon mirrored />
              </button>
            </MoyuTooltip>
          )}
        </div>
      </div>
      <div className="novel-moyu-tabs-row">
        <div className="novel-moyu-view-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'chat'}
            className={`novel-moyu-tab${activeTab === 'chat' ? ' is-on' : ''}`}
            onClick={() => shell.selectViewTab('chat')}
          >
            <TabLabel label={t('reader.moyu.chatTab')} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'trajectory'}
            className={`novel-moyu-tab${activeTab === 'trajectory' ? ' is-on' : ''}`}
            onClick={() => shell.selectViewTab('trajectory')}
          >
            <TabLabel label={t('reader.moyu.trajectoryTab')} />
          </button>
        </div>
        <div className="novel-moyu-menu-wrap">
          <MoyuTooltip label={t('reader.moyu.moreViews')}>
            <button
              ref={refs.viewsBtn}
              type="button"
              className="novel-moyu-tabs-more"
              aria-label={t('reader.moyu.moreViews')}
              aria-haspopup="menu"
              aria-expanded={menu === 'views'}
              onClick={() => shell.toggleMenu('views')}
            >
              <Icon name="more" />
            </button>
          </MoyuTooltip>
        </div>
      </div>
    </header>
  )
}
