# 章节导演为什么可写性别修正：回执扩为五类、用户性别锁按实体键优先，取消先于写盘

Status: accepted

规则链给提及打的性别线索仍会长尾犯错，而性别直接决定选角的声音方向；让用户逐条找错再手动改，正是显式「AI 整理」要替人做的机械清理。决定：**导演回执新增 `genderUpdates`（五类结构化回执），写入低权重、可撤销的 `kind: 'gender'` 约束；用户性别约束按实体键优先；显式「AI 整理」的取消是写盘前硬闸。**

## 背景

`ADR-0138` 把导演回执定为四类（片段补丁 / 新实体 / 别名 / 剔除），演员表只把性别读成图谱累积分，用户此前没有一键改性的入口。规则链的性别线索仍会读错：称谓与同位语、跨引号代词、宾语代词都属长尾；方向错了，选角就会把女声配给男性角色。模型写性别必须和别名同一条纪律：白名单、用户优先、可撤销、幂等；否则一次整理就会把用户的显式纠错盖掉。

## 决定

1. **回执五类**：`genderUpdates` 只收目录内或本批新增的实体，值仅 `male` / `female`；旁白、非法性别、`unknown`、重复与超上限条目逐条丢弃并计数，不拖垮整批。
2. **导演只作顾问级更正**：写入 `kind: 'gender'` / `source: 'director'` / `weight: 10`，id 按实体键稳定哈希，重跑幂等覆盖；用户来源的性别约束永远优先，同一 `alias` 分量视为同一实体键，`global:` 与 `ch<章号>:` 仍是硬边界（`ADR-0132`）。导演的性别写口在写盘前先查用户锁，同一分量已有用户性别表态就整条跳过。
3. **取消先于写盘**：显式整理被调用方取消后，即使模型回执已经返回，也不再 parse / 写图谱。调度层只抑制响应，拦不住已经落进图谱的约束，所以取消判据必须住 `ChapterDirectorPlugin.organize` 的写盘之前。
4. **撤销仍走同一账**：导演性别约束与别名 / 剔除一样可逐条撤销；演员表的一键切换写用户约束（服务端按实体键铸稳定 id，反复切换只留一行），两者都经 `effectiveEntityOverrideLookup` 在投影期生效。图谱累积分只收规则线索：覆盖不许写进 `genderScore`，否则删约束就回不到撤销前；显式 `unknown` 是中性读数，不按「本章没证据」回退历史。

## 边界

- 不改选角、归因与时间轴：性别修正只改静态画像的方向输入，说话人映射与计划版本语义不动。
- 导演不新增用户级硬约束：`speaker-override` / `alias` / `exclude-entity` / 新实体之外，`gender` 只作 weight 10 的顾问级软修正；用户已显式改过的性别不被覆写。
- 性别线索的缺席不是中性：图谱的性别累积分只由规则提及线索累积，后续章节没有新线索不稀释已有方向；覆盖只叠加在投影读数上。
- 不改准入：性别约束不改变实体是否被抽取；用户写约束即表态的准入语义仍归 `entity-admission.ts`（`ADR-0134`）。
- 取消只在显式「AI 整理」生效；后台自动导演仍按卸载与计划版本作废，不新增用户可见入口。

## 被否方案

- **只在客户端按规则重算性别、不改图谱**：投影层没有新证据，改不动判据；用户一键切换也需要一条可撤销的约束记录。
- **让导演直接覆写图谱里的 `genderScore`**：失去「删除约束即 100% 回到撤销前」的重放语义，也绕不过用户优先（`ADR-0132`）。
- **取消只丢响应、不回滚已写约束**：用户看到的是「已取消」，图谱却已经变了；下次重放才显形，等于把一次取消写成静默数据变更。

## 后果

- 演员表的性别可被模型按上下文修正，也可被用户一键覆盖；两者都可撤销、都不改原始提及证据。
- 回执多一类，送审预算、白名单与 dropped 计数同批扩张；`ADR-0138` 的决定 2 / 3 由本篇局部收窄。
- 取消成为写盘前硬闸：晚到回执不落图谱，也不刷新视图。
- 兼容：本篇之前，客户端没有性别写口，但经 API 写过的用户性别约束可能已把方向值混进累积分。旧图谱不自动回填（原始提及不可重建）；需要彻底复原时删除该约束并重读相关章节，新记录只按规则线索合并。

锚点：`src/services/tts/director/schema.ts` 的 `parseDirectorResponse` / `DirectorGenderUpdate`；`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin`；`src/services/tts/director/prompt.ts` 的 `buildDirectorPrompt`；`src/services/tts/graph/entity-resolver.ts` 的 `effectiveEntityOverrideLookup` / `userGenderLockLookup` / `canonicalKey`；`src/services/tts/graph/book-graph-store.ts` 的 `mergeGenderScore` / `applyDirectorBatch` / `removeDirectorConstraint` / `peekRecord`；`src/services/tts/planner/types.ts` 的 `ResolvedEntity.ruleGenderScore` / `genderOverride`；`src/services/reading/reading.ts` 的 `ttsOrganizeCast` / `directorCatalogOf` / `userGenderConstraintId`；`src/services/tts/casting/slot-caster.ts` 的 `effectiveGenderScoreOf`；`src/shared/cast-gender.ts` 的 `genderOfCastScore` / `castGenderScoreOf`；`src/shared/wire.ts` 的 `TtsCastOrganizeSummary`；`src/client/tts/TtsCastDrawer.tsx` 的 `TtsCastDrawer`；`docs/ui-spec.md` 的「演员表与纠错」；`tests/services/tts/director/director-plugin.test.ts`、`tests/services/tts/director/schema.test.ts`、`tests/services/tts/graph/entity-resolver.test.ts`、`tests/services/tts/graph/book-graph-store.test.ts`、`tests/services/tts/graph/entity-admission.test.ts`、`tests/services/tts/casting/slot-caster.test.ts`、`tests/api/routes.test.ts`；`ADR-0132`、`ADR-0134`、`ADR-0138`。