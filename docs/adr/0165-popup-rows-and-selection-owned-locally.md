# 摸鱼输入卡的宿主命令弹窗：显示行与选中落点归本仓，宿主只留选项与动作

Status: accepted

宿主的弹出选择器按自己的行序解释 `highlight` / `select` 的下标；本仓渲染的是自己的行。决定：宿主 `search` 恒留空，**行序由此等于原始分组序**，本仓自己筛选、排序、管高亮，选中时只把该行在原始序里的下标交回宿主——不再与宿主内部的评分行序对赌。

## 背景

摸鱼输入卡里的 `/model` 等命令弹出的是宿主的 `PopupSelectController`；本仓为保持摸鱼台视觉统一自己渲染行，但 `highlight(index)` / `select(index)` 内部取的是 `filterOptions(options, search)[index]`。新宿主的 `filterOptions` 会拆多词、按词首/子串/模糊评分并在组内重排，本仓的显示行只能近似，于是搜索态下「看到的行」与「选中的行」可能错位；用户直调、恢复会话这类场景也不会走本仓的近似判据。这是`ADR-0163` 那批宿主换代后才显形的接口错配，不是本仓筛选函数的标点问题。

## 决定

1. **一行只认一个下标**：`PopupRow.baseIndex` 是这一行在「宿主空搜索行序」里的下标。宿主 `search` 恒为空字符串，因此它的 `filterOptions(options, '')` 就是 `groupOptions(options)` 的扁平序（0.2.x 及之后带分组选项的口径；0.1.7 的 `SelectOption` 没有 `group`，空搜索直接是原序，两边在当前用法下等价）；本仓 `popupRows` 用同一分组规则（组按首次出现、组内保序）生成 baseIndex，选中只回传 `baseIndex`。
2. **显示面归本仓**：哪些行留下、组内按什么序、当前高亮哪一行，全住 `client/moyu/popup-nav.ts`。判据：多词 AND（每个词都要命中）、单行分数「前缀 < label 子串 < detail 子串 < label 模糊子序列」、同分按原始序；组序不变。
3. **动作面仍归宿主**：选项加载、`onSelect` 执行、风险确认（`confirming` / `acknowledge` / `confirm`）、`submitting`、失败与重试、关闭与还焦都不碰。本仓只调用 `select(baseIndex)`，不知道也不关心动作内容。
4. **一份导航跨两处键盘**：输入框（`MoyuStage`）与弹窗面（`MoyuCommandMenu`）各有一处 keydown，按弹窗实例共用同一份本地状态（搜索词、高亮行）；`popupNavOf` 用 `WeakMap` 按控制器缓存，菜单负责在打开 / 切换命令时复位。
5. **不 import 宿主 client 值、不复刻评分**：`filterOptions` 是宿主 client 包的值，取它等于第二份实现（`ADR-0109`）；复刻评分则要背 fuzzysort 的内部行为与版本差。留空搜索让两套行序在**根上一致**，本地评分只决定显示顺序，不参与下标换算。
6. **初值跟宿主当前值**：选项就绪时把本地高亮播种到宿主 `active`——打开命令时它通常指向「当前值」那一行，直接按回车就是当前选择（与改动前一致）；用户输入搜索词或移动之后以本地为准。

## 边界

- 不改宿主弹窗的选项来源、动作、确认流程、`submitting` 与错误回执；也不改插件自己的模型 chip 下拉（那是另一套本地菜单）。
- 本地导航沿用宿主的 gating：`submitting` / `confirming` / 非 `ready` 时同样不动搜索词与高亮（搜索框同步 `readOnly`）。
- 宿主自己的弹窗壳若在同一控制器上同时渲染（本仓不渲染它），会看到未筛选的完整列表；当前摸鱼台只渲染本仓的行，且宿主搜索恒空。
- 搜索判据本仓自持后，旧宿主与新的宿主的筛选表现一致；不再读取旧快照的 `searchMode` 字段。

## 后果

- 搜索态下高亮与命中不再错位；多词查询「无结果」时回车也不会选中一个没显示出来的选项。
- 行序与评分从此是本仓的口径，改动要连 `popupRows` 与其测试一起改；宿主的评分变化不再影响显示。
- 多一处只在本仓内部的状态（搜索词、高亮行），随弹窗控制器生命周期创建与复位，不落盘。

## 被否方案

- **继续调 `setSearch` 并传本地行号**：宿主按它自己的 `filterOptions` 解释下标，错位照旧；本地行序越接近宿主，bug 越隐蔽。
- **import 宿主的 `filterOptions` 在本地复算**：宿主 client 值 import 被 `ADR-0109` 禁，且把行序绑到宿主内部评分。
- **复刻 `TextSearchIndex`**：等于把 fuzzysort 的行为搬进本仓，宿主一变就要跟着改，且永远无法逐分对齐。
- **每个命令各写一套（只修 `/model`）**：权限等其它弹窗照旧错位，动作与确认还要复制一遍宿主流程。

## 代价

- 宿主 `select(index)` 的契约（空搜索时下标 = 分组扁平序；0.1.7 上原序即分组序）成为本仓的隐含依赖；锚点测试钉住 baseIndex 映射，真机仍需手验一次。
- 搜索评分本仓自持，多词/模糊的用户预期与宿主官方弹窗不再逐字一致（本仓的更简单、可解释）。

锚点：`src/client/moyu/popup-nav.ts`（`popupRows` / `popupNavOf` / `PopupRow.baseIndex`）；`src/client/moyu/views/moyu-command-menu.tsx`（渲染与弹窗 keydown）；`src/client/moyu/views/MoyuStage.tsx`（输入框 keydown）；`tests/client/moyu/moyu-popup-nav.test.ts`；`tests/client/moyu/moyu-command-menu.test.tsx`；`ADR-0109`。
