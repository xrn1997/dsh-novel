# 章节导演为什么送压缩剧本而非孤立片段，并允许软剔除与显式「AI 整理」

Status: accepted
Superseded-by: ADR-0166（决定2 的「四类结构化回执」扩为五类：新增 `genderUpdates`）
Superseded-by: ADR-0166（决定3 的导演可写约束增加 `kind: 'gender'`，仍受白名单与用户优先约束）

早期章节导演只截取 `isLowConfidence` 的孤立窗口、且被禁发掘新角色与剔除误抽非角色词，导致跨章别称、旁白误抽与长链指代仍需要人工在演员表里逐条擦除。决定：**导演改为接收「全章对白 + 邻接旁白」的压缩剧本与人物圣经，支持新实体发现、别名合并与可撤销的导演级软剔除；同时在播放章尾预解析下一章计划，并在演员表提供显式「AI 整理」按需触发入口。**

## 背景

`ADR-0132` 把首句起播与规则确定性守住了，但真书检验显示规则链单独工作时仍有三类结构性长尾问题：孤立的低置信度片段缺乏对话上下文难以判断谁刚接话、规则漏抽的特殊称呼（如冷僻名、角色外号）在旧约束下无从补录、纯叙述名词进入名册后只能靠用户逐个点击「这不是角色」。`ADR-0135` 早先限制「只有用户能写 `exclude-entity`」，`ADR-0136` 则把外送正文固定为低置信度片段窗口。

## 决定

1. **压缩剧本载荷代替孤立低置信窗口**：`src/services/tts/director/prompt.ts` 的 `buildDirectorPrompt` 按章内片序压出「全部对白（优先 `needsReview`）+ ±1 邻接旁白」并受单批字符预算（`SCRIPT_CHAR_BUDGET`）与片段上限钳制；仍只传人物圣经四格，不带音色与计数。人物圣经取准入后的名册；只有显式「AI 整理」才连未确认实体一起带上，免得把一次性误抽外送。
2. **四类结构化回执严格白名单校验**：`src/services/tts/director/schema.ts` 的 `parseDirectorResponse` 除 `fragmentPatches` 与 `aliasSuggestions` 外，新增可发掘遗漏角色的 `newEntities` 与可清理目录误抽词的 `excludeEntities`，并允许把误标给角色的旁白或群演对白改派回 `__narrator__`。越界条目逐条丢弃并计数，绝不拖垮整批。
3. **导演级软剔除低权重可撤销，且用户锁永胜导演**：`ChapterDirectorPlugin` 允许写入 `source: 'director'` / `weight: 10` 的 `exclude-entity` 与实体补充（`BookGraphStore.appendDirectorEntities`）；`src/services/tts/graph/entity-resolver.ts` 的 `excludedEntityIds` 强制用户锁音色（`userProtectedIds`）与用户约束引用优先于导演级剔除。用户在演员表「纠错记录」区能随时一键撤销任一条 `AI` 来源约束。
4. **章尾 N+1 预解析保首句无缝命中**：分片播放进入章尾窗口（且 `prefetchParagraphs > 0`、当前章导演复核已完成）时，`ListenSession.prefetchNextChapterPlan` 对下一章 fire-and-forget 触发 `fetchPlan`，让后台导演在跨章前完成，下一章自首句起即用目录与复核后的成品计划。
5. **演员表显式「AI 整理」复用显式模型路由**：新增 `POST /novel-api/tts/cast/organize`（`ReadingService.ttsOrganizeCast`）与 `TtsCastDrawer` 的「AI 整理」按钮；仍严格要求设置页已选定 `ttsDirectorProvider` + `ttsDirectorModel`（`ADR-0136`），未选齐或宿主 `llm` 缺席时明确报错，不自动挑模型、也不改写用户音色锁。

## 边界

- 不在后台路径阻塞播放：默认关闭姿态（`DEFAULT_TTS_DIRECTOR_ENABLED = false`）与首句零阻塞红线不变，时间轴偏移与切片文字一律不动。
- **整理沿用用户的两格预算，只有超时留一个下限**：送审片段数就是设置页那一格（文案承诺「共用一个上限」，悄悄抬到 60 等于替用户放宽外送面）；单次超时仍取 `max(配置, DEFAULT_ORGANIZE_TIMEOUT_MS)`——用户点的是一次同步等待的动作，被 2 秒的省电档当场掐断只会得到「整理超时」，不是更保守。下限常量按宿主模型的常规往返延迟定，不随后台复核的省电档漂移。
- 后台异步导演写入 `tts-graph` 仍不递增 `graphRevision`（不作废在播章计划键）；只有用户显式点击「AI 整理」时才递增 `graphRevision` 并失效旧缓存，使演员表立即可见。
- `ADR-0132`（规则先导与不可变时间轴）、`ADR-0135`（非物理删图谱与 `exclude-entity` 可重放撤销语义）与 `ADR-0136`（显式模型选择）的其余决定保持有效。

## 被否方案

- **仅在客户端按规则黑名单硬删人物卡**：无法利用上下文语义识别地名/器物误抽，也无法同步让服务端停止为幽灵分配独立音色。
- **直接发送整章全文给模型**：长章旁白会迅速撑爆 token 预算并挤占对话窗口，触发超时退回的概率上升；压缩剧本将成本锁死在预算内。
- **点击「AI 整理」时自动挑选首个可用宿主模型**：破坏 `ADR-0136` 定下的隐私边界——外送书名、角色名册与章节对白给哪家模型必须由用户先在设置里显式选定。

## 后果

- 后台自动导演与手动「AI 整理」共用同一套 `prompt` / `schema` / 约束写入纪律；既能随读渐进清洗多章历史积累的非角色词与别名，也能在需要时由用户一点即整。
- N+1 预解析让下一章从第一句对话起即可享受导演归因结果，无需等到第 3 片才切声线。

锚点：`src/services/tts/director/prompt.ts` 的 `buildDirectorPrompt` / `selectDirectorCandidates`；`src/services/tts/director/schema.ts` 的 `parseDirectorResponse` / `DirectorNewEntity`；`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin.organize` / `DEFAULT_ORGANIZE_TIMEOUT_MS`；`src/services/tts/graph/entity-resolver.ts` 的 `excludedEntityIds`；`src/services/tts/graph/book-graph-store.ts` 的 `applyDirectorBatch` / `appendDirectorEntities` / `appendDirectorConstraints`；`src/services/reading/reading.ts` 的 `ttsOrganizeCast` / `directorCatalogOf`；`src/shared/wire.ts` 的 `ttsCastOrganize` / `TtsCastOrganizeResult`；`src/client/tts/listen-session.ts` 的 `ListenSession`；`src/client/tts/TtsCastDrawer.tsx`；`tests/services/tts/director/schema.test.ts`；`tests/services/tts/director/prompt.test.ts`；`tests/services/tts/director/director-plugin.test.ts`；`tests/services/reading/tts-director-integration.test.ts`；`tests/client/tts/TtsCastDrawer.test.tsx`；`ADR-0132`、`ADR-0135`、`ADR-0136`。
