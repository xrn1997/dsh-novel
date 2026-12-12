# 运行参数为什么从宿主插件详情页搬进小说面板的「设置」tab

Status: accepted

`ADR-0035` 把运行参数挂在宿主「插件」页的 `plugins.bundle.config` 槽；那页是按 npm 包名找占用者的通用位置，而这几格实际是小说自己的运行面（听书缺省、章节导演、搜索/导出节奏），用户在**读着书的时候**最想改它。决定：**设置成为小说面板的第四个平级 tab，整份运行参数表搬进去；宿主插件页的 `plugins.bundle.config` 注册删除。**

## 决定

- **IA：四个平级 tab**：`src/client/app/views/NovelView.tsx` 的 `TABS` 变为 **书架 | 书城 | 书源管理 | 设置**；`src/client/app/store.ts` 的 `ViewRoute` 增加 `{ name: 'settings' }`。设置与三个内容 tab 同级，不用齿轮/工具位（用户明确选了平级 tab）。
- **一份表单，不复制**：`src/client/app/views/SettingsView.tsx` 直接挂 `client/sources/config-page.tsx` 的 `NovelConfigCard`；字段表、草稿机、分区索引、保存条与每一行的几何都仍归原模块。面板根（`NovelView`）已注入样式层，故传 `withStyles={false}`，同一棵树里不允许两份 `NOVEL_CSS`。
- **设置面经可选桥交接**：`main` 槽注册得比 `ctx.inject(['remote', 'remote.settings'], …)` 早，且不能为一个可选服务卡住面板。`src/client/app/settings-surface.ts` 持有模块级 store，区分 `pending`（等待宿主交付，宽限期 `SETTINGS_SURFACE_WAIT_MS`）/ `ready` / `absent` 三态：启动时先进入 `pending`，inject 到了就 `setSettingsSurface({ remote, refresh })` 并把 disposer 交给 `ctx.effect`，超期未到或收到空面才落 `absent`；读侧是 `useSettingsSurface`。
- **宿主插件页不再注册配置**：删除 `registerConfigPage` 与 `plugins.bundle.config` 的槽注册。插件详情页不再出现「运行参数」；设置入口唯一在小说面板。
- **设置面缺席 ≠ 页面消失**：设置 tab 常驻；`remote.settings` 缺席时页内显示「宿主没有提供设置服务」并保留其余功能（这条收窄 `ADR-0067` 的「能力缺席即退让：配置页不出现」）。
- **值协议不变**：读写仍经 `ctx.remote.settings` 的 `describe` / `mutate`，值域仍归宿主 schema；`dataDir` / `apiAllowHosts` 仍不进表单。`ADR-0035` 的活值 ref 与 `ADR-0067` 的「不 import 宿主 client 包」继续成立。
- **全量搬，不按部署/日常分组**：十八项都进设置 tab；左导航已按搜索 / 阅读与导出 / 存储上限 / 网络 / AI 工具 / 听书分区，不再另造「部署项」第二套入口。

## 边界

- **只有一个 UI 入口**：宿主插件详情页不再重列一份；发现路径是小说面板的「设置」tab，README 与 ui-spec 同步改口。
- **面板必须在场**：Node-only 的 profile 本来就没有浏览器半，设置页随面板一起不存在，不是这次收窄的后果；配置文件仍可手改。
- **不跟随会话**：运行参数是全局的，不按会话 / 按书分叉；阅读偏好仍住阅读设置面板，两处不合并。
- **样式层单点**：设置页在面板里必须 `withStyles={false}`；单独挂 `NovelConfigCard` 的测试与几何门保留默认自带一份。
- **设置面不可用时 tab 仍在**：不为了「看起来完整」把 tab 藏掉——藏掉会让用户以为插件没有设置，而实际是宿主没提供设置服务。

## 被否方案

- **第四个内容 tab 改成齿轮/工具位**：用户明确要平级「设置」菜单；齿轮更省横向空间，但会把设置降成附属操作，与「日常可调」的定位不符。
- **保留宿主插件页作为第二入口**：同一份表单两处挂载会带来两套发现路径与两处 revision 写者；这次直接删，只留面板。
- **按「日常项 / 部署项」拆两页**：用户要全量搬；左导航的分区已经承担分组，再拆一层会把「这项在哪」变成两个地方找。
- **在面板里另写一套设置表单**：字段表、草稿机、保存条与几何都是现成的；复制一份等于让两处各自漂移。
- **把 `ctx.remote.settings` 改成硬依赖**：宿主不提供设置面时整个浏览器半会装不上，代价远大于设置页不可用。

## 后果

- 插件详情页不再有配置区；设置从「插件管理」位移到「小说面板」，用户读着书就能调。
- 设置 tab 常驻：宿主设置面未到时先报「正在等待宿主设置服务就绪…」，超期或确认为缺席时再落「宿主没有提供设置服务」，首帧不再把「未到」与「缺席」混为一谈；`config.settingsPending` 与 `config.settingsUnavailable` 是对应文案。
- 测试的挂载方式变了：配置页用例改挂 `main` 面板并先 `navigate({ name: 'settings' })`，模块级设置面用 `resetSettingsSurfaceForTests` 清场；宿主槽位断言删除。
- 版式上设置页住进 `.novel-main` 的滚动区（与阅读器同一条 scrollport），保存条仍用 `watchSavebarPin` 贴在可视底边；几何门继续量 `NovelConfigPageView` 本身。

锚点：`src/client/app/views/NovelView.tsx` 的 `TABS`；`src/client/app/views/SettingsView.tsx` 的 `SettingsView`；`src/client/app/settings-surface.ts` 的 `setSettingsSurface` / `beginSettingsSurfaceWait` / `useSettingsSurface` / `SETTINGS_SURFACE_WAIT_MS`；`src/client/sources/config-page.tsx` 的 `NovelConfigCard` / `NovelConfigPageView` / `ENTRY_ID`；`src/client/app/store.ts` 的 `ViewRoute`；`src/client/index.tsx` 的 `ctx.inject(['remote', 'remote.settings'], …)`；`tests/client/sources/config-page.test.tsx`；`tests/client/smoke.test.tsx`；`tests/browser/config-page-layout.test.tsx`；`ADR-0035`、`ADR-0067`。