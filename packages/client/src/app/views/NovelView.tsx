import { Icon } from '../../ui/icons.js'
import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { useCopy } from '../../copy/index.js'
import type { CopyKey } from '../../copy/index.js'
import { resetPanelShelf } from '../../shelf/panel-shelf.js'
import { setPanelMounted } from '../panel-presence.js'
import { navigate, routeStore, useStore } from '../store.js'
import type { ViewRoute } from '../store.js'
import { NovelStyles } from '../../styles.js'
import { CityView } from '../../shelf/views/CityView.js'
import { ReaderView } from '../../reader/views/ReaderView.js'
import { SearchView } from '../../search/views/SearchView.js'
import { SettingsSection } from '../../sources/views/SettingsSection.js'
import { ShelfView } from '../../shelf/views/ShelfView.js'
import { SettingsView } from './SettingsView.js'

/** 「小说」view 根：顶部 tab 导航 + 按 routeStore 分发六分支；样式层全局注入一次。
 *  IA：书架 | 书城 | 书源管理 | 设置 **并列 tab**——选择即切换下方内容；
 *  书源管理 = 宿主设置「小说」区块整体（单一归属：
 *  轮询单实例、现场 store 单份）。运行参数只在设置 tab 编辑（ADR-0137），表单由宿主提供（ADR-0192）。
 *  书城 = 分类浏览（左栏点名一个源、再点它自己声明的分类，右区是
 *  该源这一类的书单；跨源视野只在书籍详情浮层里手动发起，见 CityView）。
 *  reader/search 是 tab 之下的沉浸内容流：顶部 tab 不随行，返回固定落书架。
 *  布局钉死：根 = flex 列；视图区（flex:1 + overflowY:auto）——不要给视图区写 height:100%，
 *  那会被挤出视口。 */

/** tab 常量：key = ViewRoute['name'] 的 tab 子集；labelKey 指向字典（t 在渲染时取，tab 常量不持文案）；
 *  route 是无参路由对象（点击即 navigate） */
const TABS: Array<{ key: 'shelf' | 'city' | 'sources' | 'settings'; labelKey: CopyKey; route: ViewRoute }> = [
  { key: 'shelf', labelKey: 'nav.tabs.shelf', route: { name: 'shelf' } },
  { key: 'city', labelKey: 'nav.tabs.city', route: { name: 'city' } },
  { key: 'sources', labelKey: 'nav.tabs.sources', route: { name: 'sources' } },
  { key: 'settings', labelKey: 'nav.tabs.settings', route: { name: 'settings' } },
]

/** 问题反馈入口：顶部 tab 行最右，新标签页打开。 */
const ISSUE_URL = 'https://github.com/xrn1997/dsh-novel/issues/new/choose'

export function NovelView(): ReactNode {
  const t = useCopy()
  const { route } = useStore(routeStore)
  // 投影的生命周期就是面板：视图内切 tab 不卸载本根，现场照旧保留；宿主切走面板会卸载
  // 这棵树，投影随卸载丢弃（下次进入重新取）。在途响应由 panel-shelf 的代际守卫丢弃。
  useEffect(() => {
    setPanelMounted(true)
    return () => {
      setPanelMounted(false)
      resetPanelShelf()
    }
  }, [])
  const tabbed =
    route.name === 'shelf' || route.name === 'city' || route.name === 'sources' || route.name === 'settings'
  return (
    <div data-novel data-novel-root data-novel-scope className="novel-root">
      <NovelStyles />
      {tabbed ? (
        <div className="novel-tabs" role="group" aria-label={t('nav.tabs.label')}>
          <div className="novel-tab-strip">
            {TABS.map((tab) => (
              <button
                key={tab.key}
                className={route.name === tab.key ? 'on' : undefined}
                aria-pressed={route.name === tab.key}
                onClick={() => navigate(tab.route)}
              >
                <Icon name={tab.key} className="novel-tabs-icon" />
                {t(tab.labelKey)}
              </button>
            ))}
          </div>
          <a
            className="novel-tabs-issue"
            href={ISSUE_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t('nav.about.issue')}
            title={t('nav.about.issue')}
          >
            <Icon name="feedback" size={15} />
            <span className="novel-tabs-issue-label">{t('nav.about.issue')}</span>
          </a>
        </div>
      ) : null}
      <div data-novel-main className="novel-main">
        {route.name === 'reader' ? (
          <ReaderView sourceId={route.sourceId} bookKey={route.bookKey} title={route.title} />
        ) : route.name === 'search' ? (
          <SearchView />
        ) : route.name === 'city' ? (
          <CityView />
        ) : route.name === 'sources' ? (
          // 样式层本视图根已注入（`<NovelStyles/>` 在上面），这里显式让位——两处各注一份
          // 就是同一份 CSS 在 DOM 里出现两遍（SettingsSection 单飞时仍自带，默认 true）
          <SettingsSection withStyles={false} />
        ) : route.name === 'settings' ? (
          <SettingsView />
        ) : (
          <ShelfView />
        )}
      </div>
    </div>
  )
}
