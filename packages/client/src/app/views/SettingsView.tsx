import type { ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { NovelConfigCard } from '../../sources/config-page.js'
import { useSettingsSurface } from '../settings-surface.js'

/**
 * 小说面板「设置」tab：把宿主插件详情页里那份「运行参数」表单搬进主界面。
 *
 * 两个口径：
 * ① **一份表单**：不复制字段表 / 草稿机 / 版式，直接挂 `NovelConfigCard`；`withStyles={false}`
 *    让面板根（`NovelView` 的 `NovelStyles`）成为唯一样式层。
 * ② **设置面可选**：`remote.settings` 由 `apply` 的可选 inject 递到 `settings-surface`；缺席时
 *    tab 仍在（IA 固定），页内报「宿主没有提供设置服务」，不把整页吞掉。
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
    </div>
  )
}
