import { Icon } from '../../ui/icons.js'
import type { Dispatch, SetStateAction } from 'react'
import type { RefObject } from 'react'
import type { Translate } from '../../copy/index.js'
import type { MoyuMenuKey } from '../stage-chrome.js'
import { MoyuTooltip } from './moyu-tooltip.js'
import { PanelIcon } from './moyu-icons.js'
import { TabLabel } from './moyu-parts.js'

export interface MoyuStageHeaderProps {
  t: Translate
  title: string
  onExitToShelf: () => void
  menu: MoyuMenuKey
  setMenu: Dispatch<SetStateAction<MoyuMenuKey>>
  moreBtnRef: RefObject<HTMLButtonElement | null>
  dockOpen: boolean
  setDockOpen: (open: boolean) => void
  activeTab: 'chat' | 'trajectory'
  setActiveTab: (tab: 'chat' | 'trajectory') => void
  viewsBtnRef: RefObject<HTMLButtonElement | null>
}

/** 舞台 header：面包屑、更多菜单、侧栏入口与 chat/trajectory 视图切换。 */
export function MoyuStageHeader(props: MoyuStageHeaderProps) {
  const {
    t,
    title,
    onExitToShelf,
    menu,
    setMenu,
    moreBtnRef,
    dockOpen,
    setDockOpen,
    activeTab,
    setActiveTab,
    viewsBtnRef,
  } = props
  return (
    <header className="novel-moyu-header">
      <div className="novel-moyu-header-leading" />
      <div className="novel-moyu-title-row">
        <div className="novel-moyu-title-cluster">
          <nav className="novel-moyu-crumbs" aria-label={t('reader.moyu.sessionHierarchy')}>
            <button type="button" className="novel-moyu-crumb" onClick={() => onExitToShelf()}>
              {title}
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
                ref={moreBtnRef}
                type="button"
                className="novel-moyu-icon-btn"
                aria-label={t('reader.moyu.more')}
                aria-haspopup="menu"
                aria-expanded={menu === 'more'}
                onClick={() => setMenu((value) => (value === 'more' ? null : 'more'))}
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
                onClick={() => setDockOpen(true)}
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
            onClick={() => setActiveTab('chat')}
          >
            <TabLabel label={t('reader.moyu.chatTab')} />
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'trajectory'}
            className={`novel-moyu-tab${activeTab === 'trajectory' ? ' is-on' : ''}`}
            onClick={() => setActiveTab('trajectory')}
          >
            <TabLabel label={t('reader.moyu.trajectoryTab')} />
          </button>
        </div>
        <div className="novel-moyu-menu-wrap">
          <MoyuTooltip label={t('reader.moyu.moreViews')}>
            <button
              ref={viewsBtnRef}
              type="button"
              className="novel-moyu-tabs-more"
              aria-label={t('reader.moyu.moreViews')}
              aria-haspopup="menu"
              aria-expanded={menu === 'views'}
              onClick={() => setMenu((value) => (value === 'views' ? null : 'views'))}
            >
              <Icon name="more" />
            </button>
          </MoyuTooltip>
        </div>
      </div>
    </header>
  )
}
