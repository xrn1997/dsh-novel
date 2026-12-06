# 书城、设置与书源管理为什么统一采用两层平铺工作台，而不是嵌套层板卡片

Status: accepted

把设置搬进小说面板后，书城、书源管理与设置三个工作区若继续各套一层大圆角凸起层板（`--novel-layer-1` / `--novel-layer-2` 叠卡片），在深色宿主打底上会形成笨重的「箱中箱」与孤悬面板。决定：**三个工作区统一改为「底面平铺 + 发丝线切分 + 仅交互叶节点轻抬一层」的两层平铺工作台**，选中与高亮统一跟随宿主自适应的 `--novel-business*`；理由是把结构分隔还给发丝线、把表面抬升留给真正可操作的元素，既消除深色模式层板厚重感，也与 `ADR-0126` 的宿主标度同源。

## 背景

早先设置表单挂在宿主插件详情页（`ADR-0035`）、书城与书源管理在窄面板下以独立卡片收口：外框带圆角与边框、左栏与右区各自铺一层 `--novel-layer-1`/`--novel-layer-2`，列表与表单行再往上抬一层 `--novel-layer-3`。当 `ADR-0137` 把设置搬进全幅面板、与书城和书源管理并排成为平级 tab 后，这套三层叠卡片在深色模式下立刻露出两个问题：整块右区像浮在宿主打底上的厚重面板，且各页面对选中色（`--novel-brand` vs `--novel-business`）与圆角/内边距各写一套，切换 tab 时观感明显分裂。

## 决定

1. **底面平铺，结构分隔归发丝线**：书城（`CITY_CSS`）、设置（`CONFIG_PAGE_CSS`）与书源管理（`SOURCES_CSS`）的外框、左导航栏、右内容区、保存条与待办箱统一铺在宿主底色（`transparent` / `--novel-bg`）上，去掉大块外框圆角与投影；栏间、页头与列表分隔一律使用 `--novel-border-faint` 1px 发丝线。
2. **仅交互叶节点轻抬一层**：只有真正承载输入或选择动作的叶节点（书卡、待办卡片、筛选输入框 / 下拉框、配置输入控件与表格表头）轻抬到 `--novel-layer-2` 并配细描边，不再为容器本身叠第二张背景板；深色模式下原生 `<select>` 显式给 `option` / `optgroup` 绑定不透明层板底色，避免系统弹出层出现白底浅字。
3. **满高双栏独立滚动与正文限宽**：书城与设置采用同一套满高双栏工作台骨架（左栏 236px 与右内容区各自独立 `overflow-y: auto`），设置右侧正文限宽 860px、书城卡片网格按 `auto-fill` 自适应列宽，超宽屏下拉不出空沟。
4. **交互高亮统一跟宿主 `--novel-business*`**：导航激活项、筛选激活态、批量选中条与焦点环统一消费随宿主深浅自适应的 `--novel-business*`（`TOKENS_CSS` 派生），不再在工作台内部混用亮蓝或硬编码色值。

## 边界

- **只管工作台三页，不改沉浸阅读器与摸鱼台**：书架封面网格、阅读器纸面与摸鱼对话流各有自己的表面语义（纸色现算、宿主对话流），不套用工作台平铺骨架。
- **不新增第三套 token**：只消费 `TOKENS_CSS` 已登记的 `--novel-bg`、`--novel-layer-2`、`--novel-border-faint` 与 `--novel-business*`（`ADR-0126`），不在各 CSS 块里自造颜色常量。
- **窄档折叠口径不变**：容器宽度不足时的左栏折顶与表格列收敛仍归各模块自己的 `@container` 查询与布局门。

## 被否方案

- **保持既有三层嵌套卡片**：容器、分组、控件各占一层 `--novel-layer-*`，深色模式下层板对比生硬且横向空间被多层内边距层层吃掉。
- **只重绘设置页、不动书城与书源管理**：同面板三个相邻的工作台 tab 会出现两套表面层级与两套高亮色，以后新增工作台也没有单一口径可循。
- **把工作台全部压成单层无区分**：去掉书卡、输入框与筛选框的 `--novel-layer-2` 抬升后，可点卡片与空白背景缺乏边界，扫视成本升高。

## 后果

- 书城、书源管理与设置共用一套「平铺底面 + 发丝线 + `--novel-layer-2` 交互叶节点 + `--novel-business*` 高亮」的表面语言，切 tab 时视觉层级一致。
- 以后再调整层板语义或宿主自适应高亮，只改 `TOKENS_CSS` 与这三份样式块的同源口径；代价是三个工作台的布局几何继续由各自的浏览器门分别守护。

锚点：`src/client/styles/city.ts` 的 `CITY_CSS`；`src/client/styles/config-page.ts` 的 `CONFIG_PAGE_CSS`；`src/client/styles/sources.ts` 的 `SOURCES_CSS`；`src/client/styles/tokens.ts` 的 `TOKENS_CSS`；`src/client/styles/shell.ts`；`tests/browser/config-page-layout.test.tsx`；`tests/browser/source-list-layout.test.tsx`；`tests/browser/city-sheet-layout.test.tsx`；`docs/ui-spec.md` 的 §1、§3.2、§3.3 与 §5；`ADR-0126`、`ADR-0137`。
