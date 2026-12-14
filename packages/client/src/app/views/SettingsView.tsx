import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { NovelConfigCard } from '../../sources/config-page.js'
import { useSettingsSurface } from '../settings-surface.js'

/** 项目入口的事实源：仓库主页与新建 issue 页（均在新标签页打开）。 */
const PROJECT_URL = 'https://github.com/xrn1997/dsh-novel'
const ISSUE_URL = `${PROJECT_URL}/issues/new/choose`

/**
 * 小说面板「设置」tab：把宿主插件详情页里那份「运行参数」表单搬进主界面。
 *
 * 两个口径：
 * ① **一份表单**：不复制字段表 / 草稿机 / 版式，直接挂 `NovelConfigCard`；`withStyles={false}`
 *    让面板根（`NovelView` 的 `NovelStyles`）成为唯一样式层。
 * ② **设置面可选**：`remote.settings` 由 `apply` 的可选 inject 递到 `settings-surface`；缺席时
 *    tab 仍在（IA 固定），页内报「宿主没有提供设置服务」，不把整页吞掉。
 * ③ **项目入口常驻**：页脚的问题反馈与 GitHub Star 属于插件自己，不随宿主设置面缺席消失。
 */
export function SettingsView(): ReactNode {
  const t = useCopy()
  const surfaceState = useSettingsSurface()
  return (
    <div className="novel-view" data-novel-view="settings">
      {surfaceState.status === 'pending' ? (
        <p className="novel-cfg-note" role="status" data-settings-surface="pending">
          {t('config.settingsPending')}
        </p>
      ) : surfaceState.status === 'absent' ? (
        <p className="novel-cfg-note" role="status" data-settings-surface="absent">
          {t('config.settingsUnavailable')}
        </p>
      ) : (
        <NovelConfigCard
          t={t}
          remote={surfaceState.surface.remote}
          onEffectiveValue={surfaceState.surface.refresh}
          withStyles={false}
        />
      )}
      <footer className="novel-about" data-novel-about>
        <a href={ISSUE_URL} target="_blank" rel="noopener noreferrer">
          {t('nav.about.issue')}
        </a>
        <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer">
          <svg
            className="novel-about-star"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            aria-hidden="true"
            focusable="false"
          >
            <path
              fill="currentColor"
              d="M12 2.6l2.86 5.8 6.4.93-4.63 4.51 1.09 6.37L12 17.2l-5.72 3.01 1.09-6.37L2.74 9.33l6.4-.93L12 2.6z"
            />
          </svg>
          {t('nav.about.star')}
        </a>
      </footer>
    </div>
  )
}
