# 摸鱼舞台按「状态壳 + 视图叶」拆开：状态、effect 与 Esc 装配留舞台，正文 / 文件坞 / 菜单只吃 props

Status: accepted

`MoyuStage.tsx` 一个组件把轮次投影、正文排版、文件坞、四张菜单与输入卡全塞在一棵渲染树里：揭示 tick 高频触发整树重算，任何一处浮层改动都要在同一个文件里找落点，单测只能整台挂载。决定：只搬「按 props 渲染的叶片」——状态、effect、计时与 Esc 层序装配仍住舞台壳。

## 决定

1. **拆分判据是「状态在哪」**：叶只收 props / 回调，不持有跨渲染的 effect、timer 与 ref 生命周期；需要读 store 的叶自己订阅。状态、导航、揭示预算与滚动量法仍住 `MoyuStage`。
2. **搬哪些叶**：章轮正文 `views/MoyuBody.tsx`（揭示预算 → 可见块 → 排版节点）、文件坞 `views/MoyuDock.tsx`（`dockRef` 仍由舞台建，父级 effect 还用它量宽与滚树）、菜单叶 `views/MoyuChapterMenus.tsx` / `views/MoyuChromeMenus.tsx` / `views/MoyuListenMenu.tsx` 与 `views/MoyuQuickOpen.tsx`。
3. **非状态件住特性根**：盒量法、Esc 层序表、过程组时长与摘要搬进 `client/moyu/stage-chrome.ts`（与 `stream.ts` / `geometry.ts` 同层）；视图件仍住 `views/`，不新开无规则的子目录。舞台模块 re-export 值 / 类型，公开面不变。
4. **叶可以持有只在其在场时有意义的交互态**：快速打开的过滤词与选中项住 `MoyuQuickOpen` 内部；开合仍由舞台的 `MoyuLayerSource` 决定，Esc 层序不因此多一个真源。
5. **本轮不动揭示 tick**：tick 仍住舞台，壳还会随揭示重渲染；叶只把「投影 → 排版」这段重算挪出壳。把 tick 搬进叶留作后续。

## 边界

- 不改行为：JSX 结构、`className`、tick 周期、Esc 层序、几何常数与滚动量法都不动；叶的 props 名沿用舞台上原来的变量名，调用点按同一个字面量构造。
- 不拆工作区草稿与输入卡：宿主附件 / 命令 / 引用管线仍归 `draft.ts` / `host.ts`（`ADR-0108` / `ADR-0112`），舞台仍是它们的编排者。
- 不改公开面：`MoyuStage` 继续 re-export `deriveMoyuEscState` / `escLayerOf` / `EscStopSequence` / `measureMoyuStageRect` 与层源类型，测试仍从舞台模块取（`ADR-0124` 的窄 props 判据不变）。
- 不新造状态容器：叶之间不共享 context，也不互相 import。

## 被否方案

- **继续单文件**：一处浮层改动要在同一棵树上找落点；揭示 tick 与任何 props 变化都重算整棵树。
- **把状态一起搬进叶（完全受控组件化）**：揭示预算、菜单层源与滚动量法会被拆成两三份真源，Esc 与听书跟章要跨叶同步。
- **用 context 传舞台状态**：叶的依赖面从 props 上消失，测试与审阅都看不出谁读了什么，与 `ADR-0124`「props 只收动词」相反。
- **整文件搬进 `views/` 子目录**：`views/` 只放视图件；几何 / 层序 / 计时不是视图，住特性根与 `stream.ts` / `geometry.ts` 同层。

## 后果

- 加一张浮层 = 加一个叶文件 + 舞台一处状态；改 Esc 层序仍只改 `MoyuLayerSource` / `deriveMoyuEscState` / `uiRef` 三处字面（`ADR-0124`）。
- 舞台壳的体积降到「状态 + 编排 + 装配」，单测可以只挂叶；真浏览器几何门仍按舞台整台量。
- 拆分余项：揭示 tick 进叶、输入卡与草稿叶化，各按需另开篇目。

锚点：`src/client/moyu/views/MoyuStage.tsx` 的 `MoyuStageProps` / `uiRef` / `handleStageEsc` / `turnProjections`；叶 `src/client/moyu/views/MoyuBody.tsx` / `MoyuDock.tsx` / `MoyuChapterMenus.tsx` / `MoyuChromeMenus.tsx` / `MoyuListenMenu.tsx` / `MoyuQuickOpen.tsx`；非状态件 `src/client/moyu/stage-chrome.ts`；`tests/client/moyu/moyu-stage.test.tsx`；`tests/browser/moyu-stage-layout.test.tsx`；`ADR-0107` / `ADR-0110` / `ADR-0114` / `ADR-0124`。
