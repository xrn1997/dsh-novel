import type { JsonValue } from './config-settings.js'

export type OnEffectiveValue = (value: Record<string, JsonValue>) => void

/**
 * 小说面板「设置」tab 的「运行参数」表单：值走宿主设置面（`ctx.remote.settings` 的
 * `describe` / `mutate`，宿主 `settingsController` 的编目契约）。
 *
 * 为什么不是宿主表单原语：宿主页面校验清单不许页面/面板 import 任何宿主 client 包；本仓的
 * 跨插件协作一律走 cordis 服务（见 `ADR-0067`）。原语只是这层服务之上的表单状态包装，所以本页
 * 自己持有字段表（`config-fields`）、草稿（`config-draft`）与索引现场（`config-index`），写协议仍归宿主。
 *
 * 本页只拥有：字段清单的呈现（哪个字段、叫什么、单位与人话换算）与版式。**值域归 schema**：
 * 本地只判「是不是合法数字」这类类型错；上下界、代理形状由宿主在写入时裁决，拒绝即原样显示
 * 宿主给的失败原因，草稿保留。所以控件不自带 min / max / step——那等于在本页抄第二份值域。
 *
 * 职责边界：宿主壳（标题、可用/只读、保存中/失败）由本页自绘；`dataDir` 等非活值不进表单
 * （改它等价于重启，见 `ADR-0035`）。设置 tab 常驻，宿主没有设置面（`remote.settings` 缺席）时
 * 由 `SettingsView` 在页内报不可用——页面不再由宿主槽位按能力注册/撤除。
 */

/** Loader 行 id（`cordis.patch.yml` 的 `id`），也是设置面命名空间的键。 */
export const ENTRY_ID = 'dsh-novel'
