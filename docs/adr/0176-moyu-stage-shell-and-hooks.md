# 摸鱼舞台拆成「壳 + 行为 hook 组」，文件规模白名单清零

Status: accepted

`views/MoyuStage.tsx` 曾是 3,057 行的单组件：状态、副作用、派生读数、子视图 JSX 与宿主菜单接线全在一处，任何一处改动都要在最长的文件里穿行。决定：**壳只做装配**（`MoyuStage.tsx` ≤1,200 行，负责 hook 组合、child 选择与 props 转发），**行为住 `views/use-moyu-*.ts`**（可达性、布局、菜单、滚动、揭示、读表、提交、章节导航、阅读位置采样），**展示叶住同目录组件**（`MoyuTurn`、`MoyuComposerSeat`、`MoyuComposerInput`、`MoyuComposerDock`、`MoyuDraftAttachments`、`MoyuFilesTree`、`MoyuStageHeader`）。

## 背景

- 舞台是浏览器半最大的单文件，几何/读表/草稿/听书四类判据混在一起，测试只能整台挂载。
- 原先 1,200 行红线检查把六个存量巨石列入白名单（该检查已迁到 `eslint.config.ts` 的 `max-lines`）；`reading.ts`、`styles/moyu.ts`、`wire.ts`、`planner/mention.ts`、`listen-session.ts` 已先后拆出，只剩舞台。
- 拆组件时若继续把 hook 留在壳里，文件仍会越过红线；而把状态搬进纯展示组件又会让「同一事实两个主人」。

## 决定

1. **壳只装配**：`MoyuStage.tsx` 只保留 hook 调用、跨 hook 的少量粘合（例如 bookKey 复位）与 JSX；不再直接实现计时、菜单层序、读表换算或草稿绑定。
2. **行为按关注点分 hook**：`use-moyu-{esc,notice,menus,scroll,streaming,layout,listen-readout,submit,dock-metrics,reading-sample,chapter-nav,visited,composer-actions,draft-binding,launch}.ts`；每个 hook 的输入/输出各是一张显式窄面，跨 hook 只传值不穿透私有 ref。
3. **展示叶 props 驱动**：`MoyuTurn` / `MoyuComposerSeat` 等接收显式 props（或 ReactNode 槽），不读舞台内部状态；文件坞仍由 `MoyuDock` 渲染。
4. **红线清零**：`eslint.config.ts` 的 `max-lines`（1,200）对全部 workspace 源码生效；原存量白名单随本次拆包退役，此后**任何**源码文件 >1,200 行即红，新增文件同样适用。

## 边界

- 不改变任何上屏读数、键盘层序、听书跟随、草稿提交或坞行为；moyu 客户端测试与 `DSH_BROWSER_GATE` 是回归门。
- hook 之间不得反向依赖舞台模块（`MoyuStage.tsx` 只 import hook，hook 不 import 舞台）。
- 展示叶不新增业务判据；判据仍住 `stream.ts` / `metrics.ts` / `stage-chrome.ts` / `draft.ts` 等既有主人。

## 被否方案

- **继续堆白名单**：红线失去意义，且下一个改动仍要在 3k 行文件里找路。
- **把状态搬进展示组件**：组件变成第二主人，测试与复用都更难。
- **用 `any`/宽 props 袋换行数**：违反类型与可审计性；本次 props 由显式接口或类型检查器生成后再人工收口。

锚点：`packages/client/src/moyu/views/MoyuStage.tsx` 与 `views/use-moyu-*.ts`；`eslint.config.ts` 的 `max-lines`；`tests/client/moyu/`；`ADR-0110` / `ADR-0124` / `ADR-0165`。
