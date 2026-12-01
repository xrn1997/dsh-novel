# 聚合搜索的编排收进 SearchRunner

Status: accepted

`ReadingService` 同时持有搜索的参与集收窄、空集约定、分批循环与单源求值：`searchProgressive` 一整段、`searchForAi` 再写一遍收窄、`startSearchJob` 复用同一段循环。门面的私有方法因此既是业务入口又是编排测试面；后台任务要证明「与前台同一份循环」只能靠读代码。决定：编排搬进 `SearchRunner`，门面只交数据与单源求值。

## 决定

1. `services/reading/search-run.ts` 的 `SearchRunner` 拥有：`plan`（参与源 id）、`run`（参与集过滤 + 分批 + 完成序增量）、`searchForAi`（AI 参与集 + 收窄约定）。
2. UI 面约定不变：`sourceIds` 缺省**或空数组** = 未限定，搜全部参与源。AI 面约定不变：缺省 = 全部 AI 候选，显式空数组 = 零请求（`ADR-0097` 决定 3）。
3. `ReadingService.search` / `searchForAi` / `searchPlan` / `startSearchJob` 只做委托与交参（`startSearchJob` 把参与集与 `want` 的交集连同同一循环交给任务体；交集为空的轮次直接零请求收尾，不把空数组喂回「空即未限定」的 UI 约定）；`searchOne` 仍归门面（它要 `sourceRequest`、缓存与活配置），以回调交给 runner。
4. 取消语义留在 runner：`signal` 在开跑前、收尾时抛；`shouldStop` 只停新源、保留已收命中。

## 边界

- 参与集谓词仍只住 `services/reading/participation.ts`；runner 只消费，不复制「启用 ∧ 文本」或 AI 标记判据。
- 单源错误回执仍归门面的 `searchOne`（`failure.ts`）；runner 不翻译错误。
- 后台任务身份、槽位与保留期仍归 `SearchJobs`；runner 只提供运行体。
- GET 一次性 `search()` 对「点名源 ∩ 参与集 = ∅」只回空列表，不区分「没搜」与「没命中」；零请求 + `total: 0` 的语义只在后台任务入口（`startSearchJob` 的交集闸）——client 走后台任务快照，一次性 GET 的空列表没有本仓消费者。

## 被否方案

- **留在门面**：后台任务复用同一方法看似够，但门面私有方法无法独立测编排；`searchForAi` 的收窄还会与 `searchProgressive` 形成第二份。
- **让 runner 拥有 `searchOne`**：会把源请求、缓存与活配置拖进编排缝，runner 从纯编排退化成第二个门面。
- **给后台任务再写一个循环**：两份循环的停止/完成序语义迟早分叉。

## 后果

- `tests/services/reading/search-run.test.ts` 可在假源与假单源求值上直接钉参与集、收窄、完成序、停止与取消。
- 门面的搜索动词变成一行委托；后台任务与前台共享同一个 `run`。
- 新增搜索面（例如别的筛选轴）先问 runner 是否该开一个方法，而不是在门面里加循环。

锚点：`src/services/reading/search-run.ts` 的 `SearchRunner` / `SearchRunnerParts` / `run` / `searchForAi` / `plan`；`src/services/reading/reading.ts` 的 `SearchRunner` 字段 / `search` / `searchForAi` / `searchPlan` / `startSearchJob` / `searchOne`；`src/services/reading/participation.ts`；`tests/services/reading/search-run.test.ts`；`tests/services/reading/reading.test.ts`；`ADR-0032` / `ADR-0046` / `ADR-0097`。
