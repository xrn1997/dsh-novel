# 同章 `X` 与 `X+称谓` 为什么按结构派生别名归并、且不写进约束账

Status: accepted

规则抽取把称谓后缀保留在整名里（`王林` 与 `王林师兄`、`林远` 与 `林远师兄`），同一角色在名册与选角里各占一行；决定：`resolveEntities` 在重放时只对同一命名空间、名字整段等于「短名 + 称谓后缀」的两条已知键派生一条最低优先级 `rule` 别名边，不落盘、不改计数，显式 `alias` 与 `not-same` 仍压过它；理由是这条关系是结构包含、可重放，写进账本反而把派生数据变成用户事实。

## 背景

称谓后缀是抽取期的事实：`朱铁长老` 不会被截成 `朱铁`，否则「长老」会被当成另一个人。代价是同一角色常以长、短两键出现——章内一句叫 `王林`、另一句叫 `王林师兄`，规则层没有证据把两者判成一人，于是名册刷出两行、选角分两次，用户还得手动合并。只在界面折叠解决不了：计划与选角仍按两键工作，两半还各持一份判据。

## 决定

1. **派生边只活在重放里**：`entity-resolver.ts` 的 `buildEntityEquivalence` 在把约束折成别名边之后，对已知键派生 `auto-title:<base>:<key>` 边，字段固定 `source: 'rule'`、最低 weight，不写盘、不改图谱 `schemaVersion`；`resolveEntities`、`excludedEntityIds` 与 `userProtectedKeys` 共用同一套等价类构造。删掉用户阻断后重放即恢复，符合 `ADR-0132` 的重放语义。
2. **判据是结构包含 + 称谓表**：`mention.ts` 的 `stripTitleSuffix` 剥掉整段称谓后与已有键同形才算一条边；只认 `TITLE_SUFFIXES` 里的整段后缀，不做字符串相似度、尾字吞并或任意前缀截断（`林明` 与 `林明远` 不并）。
3. **命名空间是硬边界**：派生边只在同一侧成立——`global:*` 不并 `ch<N>:*`，反之亦然。
4. **冲突优先级不变**：用户 `alias` 与 `not-same` 压过派生边；代表名仍由现有 `entityOf` 排序定，派生边不决定谁当主名。
5. **判据只有一个家**：浏览器半不抄第二份合并规则；本章计划（归因与本章实体）与选角读 `resolveEntities` 的输出，而 `castViewOf`、`directorCatalogOf` 与导演写口在读磁盘账本时把既有实体键传给 `excludedEntityIds` / `userProtectedKeys`，与规划重放按同一条连通分量做剔除与保护；名册视图仍只投影磁盘账本行，历史行合并与清理仍不在这里做。

## 边界

- 不跨章猜别名：派生只读本次重放的提及键，跨章称呼差异仍交给用户的 `alias`。
- 不合并「有对白证据的独立长名」：尾字吞并这类需要计数证据的启发式不在本决定内。
- 不改抽取与计数，也不物理改写图谱：这只是重放期的边，不是磁盘状态。
- 不合并磁盘账本里的历史行：跨章代表键漂移留下的旧行不在这里清理。

## 被否方案

- **写进约束账**：派生数据会变成用户事实，撤销语义、跨源共享与压缩上限都要为它多养一条路径；名册容易删不干净。
- **抽取期直接合并**：计划随名册漂移，同一章同一输入的确定性失效，计划缓存也会被名册状态污染。
- **只在界面折叠**：选角仍把两键当两人，Node / 浏览器还会各抄一份判据。
- **按相似度或尾字吞并自动合并**：误并真长名的代价高于收益，且没有独立的对白证据闸就只是字符串猜测。

## 后果

- 本章计划与选角不再把长短名当两人；对任一变体（如 `王林师兄`）标为非角色或锁定音色时，视图与导演按同一连通分量隐藏或保护 `王林` 整条分量；名册账本仍保留历史行，用户误并时可用 `not-same` 拆开，两行随重放立刻分开。
- 约束账与图谱格式不变，旧图谱零迁移；派生边随每次重放现算。

锚点：`src/services/tts/graph/entity-resolver.ts` 的 `resolveEntities` / `excludedEntityIds` / `userProtectedKeys` / `compareAliases`；`src/services/tts/planner/mention.ts` 的 `stripTitleSuffix` / `TITLE_SUFFIXES`；`src/services/reading/reading.ts` 的 `castViewOf` / `directorCatalogOf`；`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin`；`tests/services/tts/graph/entity-resolver.test.ts` 的「同章称谓自动合并」与「视图与解析器共用称谓等价类」；`tests/api/routes.test.ts`；`ADR-0132`（决定2 由本篇收窄）。