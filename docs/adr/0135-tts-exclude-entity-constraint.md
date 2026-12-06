# 用户清理误识别角色为什么走 exclude 约束、而不是删图谱

Status: accepted
Superseded-by: ADR-0138（边界「与导演无关」收窄为允许导演写入可撤销的低权重 `exclude-entity` 建议，用户约束与音色锁仍恒胜导演）

名册里会永久积着误识别的词，用户需要能删掉它们；决定：新增可撤销的 `exclude-entity` 约束，重放时整条连通分量从名册剔除、台词退回旁白，界面只投影未剔除的部分；理由是图谱的 append-only 与「删约束 100% 回到原样」比少写几行磁盘更重要。

## 背景

角色图谱按章累积、只合并不淘汰（`ADR-0134` 背景），误抽的实体不会被自然清除。用户看到 `计划先` 这种词时，唯一的现有出口是「合并到别人身上」——既不能删，也不能说「它根本不是人」。

物理删除看似直接，但图谱有三条既有语义依赖它现在不做删除：① 每章计划把实体并进来，删掉后下一次读同一章会重新抽出来，用户得反复删；② 用户约束按「每次从头重放」生效（`ADR-0132`），删除实体等于引入一份不可重放的增量状态；③ 同一身份跨源共用一条图谱，物理删除会连带影响另一个架位。

## 决定

1. `exclude-entity` 是**用户约束**：`a` 是实体键，`source: 'user'`、`weight: Infinity`，与 alias / not-same 同一种账。撤销就是删约束。
2. **剔除按代表键生效**：整条连通分量都不再是角色。归因到它的片段退回旁白（`attributionSource: 'fallback-narrator'`），`representativeOf` 也折回旁白——`nextCarry` 不会把下一个说话人钉在一个已不存在的键上。
3. 视图只做投影过滤，不删磁盘：`castViewOf` 用同一份 `excludedEntityIds` 剔除，计数仍照常累积。规则改了或约束撤销，下一帧就回来。
4. **判据只有一个家**：`excludedEntityIds` 住 `entity-resolver.ts`，解析器与选角视图共用；界面不自己判断。
5. 候选区可一键批量标非角色：逐条写约束（同书写口本来就串行），每条都能单独撤销。

## 边界

- 不物理删除实体，也不提供自动清理。
- 不按显示名剔除（同名不同人是两个键），只认实体键。
- 剔除不改变抽取结果与计数：图谱仍是「抽到过什么」，视图才是「哪些算角色」。
- 与导演无关：导演约束（`source: 'director'`）不能触发剔除，只有用户能。

## 被否方案

- **物理删除图谱实体**：下一次读同章会被重新抽出来，且破坏约束重放与跨源共享身份；用户得反复删，比不删更糟。
- **只在客户端隐藏**：计划仍会给幽灵分音色、台词仍指向它，两半各有一份判据。
- **独立的忽略名单文件**：长出第二个真相源，撤销、迁移与删书都要多维护一处。

## 后果

- 用户约束账会多出「标为非角色」一类；`compressConstraints` 对 user 约束全留，不担心被 500 条上限裁掉。
- 剔除后同一章重听，该角色的台词由旁白朗读；想恢复只需在「已生效的纠错」里撤销那一条。

锚点：`src/services/tts/graph/entity-resolver.ts` 的 `excludedEntityIds` / `resolveEntities`；`src/services/tts/planner/types.ts` 的 `EntityConstraint.kind`；`src/shared/wire.ts` 的 `TtsCastWritableConstraintKind` 与 `bodyOf.ttsCastConstraint`；`src/services/reading/reading.ts` 的 `castViewOf`；`src/client/tts/TtsCastDrawer.tsx` 的 `excludeEntity` / `excludeCandidates`；`tests/services/tts/graph/entity-resolver.test.ts`；`tests/api/routes.test.ts`；`docs/ui-spec.md` §3.6；`ADR-0132`、`ADR-0134`。