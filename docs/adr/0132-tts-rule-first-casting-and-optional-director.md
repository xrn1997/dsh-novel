# 选角以规则为先、约束可重放，大模型导演只作可选后台复核

Status: accepted
Superseded-by: ADR-0138（压缩剧本送审范围、新实体发现与显式「AI 整理」入口收窄并扩充本篇决定4 的增量复核形态）
Superseded-by: ADR-0140（决定2「`alias` 只有显式约束才 union」收窄为「同命名空间、称谓后缀整段命中的派生别名边也参与 union；显式 `alias` / `not-same` 仍是硬约束」）

听书的首句起播不能押在一次外部模型往返上；角色归因又必须允许用户纠错、并且纠错能精确撤销。决定：说话人归因与选角走一条同步纯计算的规则链，人工约束以「每次从头重放」的方式生效；大模型只做默认关闭的后台增量复核，失败就退回规则版。

## 决定

- **规则优先，首句不等模型**：`src/services/tts/planner/chapter-planner.ts` 的 `planChapter` 是一条同步纯计算——切分（`splitter.ts`）、提及抽取（`mention.ts`）、说话人归因（`constraints.ts` 的 `attributeSpeakers`）都在这条链里，不发起任何网络请求。归因用强动词闸区分说话标签与反应句，并用跨段 `inQuote` 携带（只接相邻章，非连续阅读冷启动），使 `朱铁长老皱起眉头，沉声道：` 这类句子不会被反应人物抢走。T0 走快速旁路，只出整段旁白。
- **实体消歧 = 命名空间隔离 + 约束重放**：`src/services/tts/graph/entity-resolver.ts` 的 `resolveEntities` 每次调用都从头重放并查集，不维护增量撤销日志。`global:<名>` 与 `ch<章号>:<名>` 是硬边界，两个同名章内角色不会因字符串相同自动合并；`alias` 只有显式约束才 union，`not-same` 是禁止集。用户约束的优先级是 `Infinity`（`priorityOf`），导演只有 `weight: 10` 的顾问权，规则最低；因此删掉一条 `alias` 再重放，连通分量与片段说话人映射 100% 回到撤销前，`speaker-override` 还能精确钉到 `fragmentId`。
- **选角读静态画像 + 主角保护 + 滑窗 + 显式碰撞预算**：`src/services/tts/casting/slot-caster.ts` 的 `SlotCaster` 用 `voice-presets.ts` 的 `lookupVoicePreset` / `inferVoiceLanguage` / `countVoicesForLanguage` 建同语种池，按性别方向与年龄档拟合静态画像；排序先读全书累积的 `mentionCount`（主角保护），章内临时角色永不进 MAIN。`ConflictWindowState` 只活在内存，按最近 6 条对白（`CAST_WINDOW_SIZE`）避让别人的音色，非连续跳章清空；活跃说话人数达到或超过池大小时计划显式带 `collisionBudgetExceeded`，EXTRA 角色只在非 MAIN 槽按 LRU 复用。音色锁按 `engineId` 分开存，换引擎不删旧锁。
- **导演是可选后台增量复核**：`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin.schedule` 只做同步判定并 fire-and-forget 起飞，规则计划已经由门面返回；默认关闭（`DEFAULT_TTS_DIRECTOR_ENABLED`），只把当前章置信度低的片段截到 `ttsDirectorMaxFragments` 条送审，`ttsDirectorTimeoutMs` 到点即 abort。宿主没有可选的 `llm` 服务时整条路径静默不可用，绝不进 `inject`。回执要过 `parseDirectorResponse` 的白名单，并且只有 `planKey` 仍在场、`planVersion` 未更新、片段 id / 文本 / 类型与起飞快照一致才写回；任何超时、坏 JSON 或写回失败都只 warn，规则版 100% 照常播放。

## 边界

- 导演不改时间轴：文本、段号、片序、字数偏移与停顿一律不动，客户端只替换「尚未发起合成」的尾部。
- 导演不覆盖用户约束：`speaker-override` / `not-same` / 别名先于导演生效。
- 规则链不承诺文学级准确率；低置信度是显式事实（`isLowConfidence`），不是被藏起来的猜测。
- 选角预算超限是可见读数（`collisionBudgetExceeded`），不在界面假装「每个角色都有独立音色」。

## 被否方案

- **首句起播等一次大模型归因**：网络与模型延迟直接压到「点听书到出声」的路径上，离线或宿主无 `llm` 时整块不可用。
- **用增量并查集 + 撤销日志**：撤销一条 `alias` 要回滚级联合并的副作用，日志漏一笔就再也对不上；重放更便宜也更可证。
- **按登场顺序轮转发音色**：主角与路人抢槽，跨章换声；静态画像与 `mentionCount` 主角保护就是为这两件事。
- **导演默认开启**：把整章正文外送给宿主模型应当是用户显式选择，默认关闭是隐私姿态。
- **导演失败时阻塞或报错给播放**：导演只是增量复核，失败必须无损退回规则版。

## 后果

- 首句起播只受本地 CPU 与合成请求影响；规则版的计划是确定性的，同一章同一能力位可复现。
- 人工纠错成为可审计列表：每条约束带来源、权重与创建序，演员表能逐条撤销。
- 导演开启后计划可能先出规则版、后台再更新 `PlanStore`；客户端只替换未合成尾部，已出声的片段不重排。

锚点：`src/services/tts/planner/chapter-planner.ts` 的 `planChapter`；`src/services/tts/planner/mention.ts` 的 `extractMentions`；`src/services/tts/planner/constraints.ts` 的 `attributeSpeakers`；`src/services/tts/planner/splitter.ts` 的 `splitParagraphs`；`src/services/tts/planner/emotion.ts` 的 `classifyEmotion` / `projectInstruction` / `computePauseMs`；`src/services/tts/graph/entity-resolver.ts` 的 `resolveEntities`；`src/services/tts/casting/slot-caster.ts` 的 `SlotCaster` / `ConflictWindowState` / `CAST_WINDOW_SIZE`；`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin` / `DEFAULT_TTS_DIRECTOR_ENABLED`；`src/services/tts/director/schema.ts` 的 `parseDirectorResponse`；`src/services/tts/director/llm-bridge.ts` 的 `normalizeDirectorLlm`；`tests/services/tts/planner/chapter-planner.test.ts`；`tests/services/tts/planner/constraints.test.ts`；`tests/services/tts/graph/entity-resolver.test.ts`；`tests/services/tts/casting/slot-caster.test.ts`；`tests/services/tts/director/director-plugin.test.ts`；`ADR-0077`。
