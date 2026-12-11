# 章节导演的模型为什么必须由用户显式选择，且启用即必须选齐

Status: accepted
Superseded-by: ADR-0138（边界「只改路由，不改外送内容」中的外送载荷由低置信片段窗口扩展为受预算限制的压缩剧本，并复用显式路由服务于「AI 整理」）

ADR-0132 定了「导演默认关闭、只作后台增量复核、失败 100% 退回规则版」，但没有回答「复核交给哪个模型」。旧实现按宿主 `llm` 服务的注册顺序取第一个 provider 的第一个 model：这既不是用户选过的模型，也不检查凭据是否可用；失败只 warn，然后静默退回规则版。把章节文本外送给谁因此由注册顺序决定，而用户既没有选择权也没有知情权。决定：**模型路由是用户的显式选择，启用章节导演就得把服务商与模型选齐；系统不替用户猜。**

## 决定

- **两格显式配置**：`src/config.ts` 的 `ttsDirectorProvider` / `ttsDirectorModel` 都是活值，缺省未选；`services/tts/director/llm-bridge.ts` 的 `normalizeDirectorLlm` 只接受调用方传入的 `DirectorLlmRoute`，`stream` 请求里的 `provider` / `model` 就是这两格。删掉「`listProviders()` 第一条 + `listModels()` 第一个」的自动解析与按服务实例的永久路由缓存。
- **启用即必须选齐**：设置页的跨字段闸住 `client/sources/config-draft.ts` 的 `blockedOf`——`ttsDirectorEnabled === true` 且服务商或模型为空时，保存按钮禁用、保存条常显原因。只挡结果状态，不要求这两个字段本次非改不可：盘上已经是坏组合时也要先修好才能保存。
- **运行时同一条判据**：`services/reading/reading.ts` 的 `directorRouteOf` 把两格读成 `route | null`；`ChapterDirectorPlugin.schedule` 在 `route === null` 时不排任务、只 warn 一次（配置状态不是每章都要刷的重复错误），规则版照常。选中的组合在宿主里不可用时由宿主 `stream` 失败，仍走「只 warn + 保留规则版」。
- **目录读面只服务选择**：`llm-bridge.ts` 的 `readDirectorModels` 读宿主 `listProviders` × `listModels`，经 `GET /novel-api/tts/director/models` 交给配置页出下拉。只在章节导演子页真的可见（切到这一页，或搜索命中这一页）时读取；读失败不折叠成空目录，一家 `listModels` 失败只剪这一家并计数（失败半径 = 该服务商）。
- **服务缺席与目录为空是两回事**：`DirectorModelCatalog.available === false` = 宿主没有可认的 `llm` 服务（导演整条不可用）；`available === true && providers.length === 0` = 服务在、只是没配模型。设置页两种文案分开，不互相冒充。

## 边界

- **只改路由，不改外送内容**：送审片段仍只截当前章低置信度窗口（`ttsDirectorMaxFragments`），超时、回执白名单、计划版本核对与用户约束优先级都不动。
- **不继承会话模型选择**：宿主 GUI 的 `/model` 是 per-session 的，导演没有 session；`agentDefaultModel` 只是「新 agent 的默认」，不是「当前会话刚切的模型」。两者都不作为导演的自动兜底，文案也不暗示会跟随。
- **不预填、不猜默认**：不拿宿主默认模型预填这两格。用户没选就是没选，保存闸与运行时闸各自留痕。
- **目录读失败不阻塞已有选择**：已经保存了服务商与模型、只是这次目录没读出来时，两格保留原值、保存其他字段照常；只有「启用 + 空选择」才阻塞。
- **模型能力位不下沉**：不在插件里按上下文窗口 / reasoning 能力筛目录；适配器声明什么就列什么，选中的模型不认请求时由宿主失败、导演退回规则版。
- **没有路由缓存**：显式路由每次请求直接使用；目录每次子页可见时重读。宿主增删服务商 / 模型不需要重启插件，也不存在「缓存把用户改选择盖回去」。

## 被否方案

- **按注册顺序自动选第一条**：这就是旧行为。注册顺序不是用户意图，凭据缺失时还会静默空转；「没有选择」不等于「没有决定」，决定只是被顺序做了。
- **自由文本模型 id**：模型 id 由适配器拥有、会变，拼错只会静默退回规则版；用户无法从界面知道当前发给谁，比不给选择更糟。
- **预填宿主默认模型**：看起来省一步，实际把「系统替我选了」重新引进来；用户不点开这一页就不知道自己外送给了谁。
- **照搬会话域模型选择**：`/model` 与 `agentDefaultModel` 的归属是 agent / session，导演是书的横切后台任务，没有 session 可挂；强行复用会把「当前会话」的语义带进一条与会话无关的路径。
- **把目录读取并进调度路径**：每次开章都打 `listModels` 会把配置面成本压到起播路径上；目录只属于设置页，调度只读已选好的两格。

## 后果

- 章节导演的隐私面完整：谁收到章节文本由用户点的两格决定，界面同时列出宿主实时目录与读取失败原因。
- 宿主没有 `llm` 服务、或用户没选模型时，章节导演无法被启用（设置页挡住）；已经开着但配置被手改成空选择时，运行时 warn 一次且规则版照常，下一次保存必须先把选择修好。
- 新增一条只读路由与两格活配置；配置页多两种控件（原生 select）与一条跨字段保存闸，路由目录只在子页可见时读取。
- `ADR-0132` 的其余决定（规则优先、零首句阻塞、导演不改时间轴、失败全量退回）保持不变。

锚点：`src/config.ts` 的 `ttsDirectorProvider` / `ttsDirectorModel`；`src/services/tts/director/llm-bridge.ts` 的 `normalizeDirectorLlm` / `DirectorLlmRoute` / `readDirectorModels`；`src/services/tts/director/director-plugin.ts` 的 `ChapterDirectorPlugin.schedule`；`src/services/reading/reading.ts` 的 `directorRouteOf` / `directorModels`；`src/client/sources/config-draft.ts` 的 `blockedOf`；`src/client/sources/director-models.ts` 的 `useDirectorModelCatalog`；`src/client/sources/config-page.tsx` 的 `ConfigRow` / `NovelConfigPageView`；`src/shared/wire.ts` 的 `DirectorModelCatalog` / `ttsDirectorModels`；`tests/services/tts/director/llm-bridge.test.ts`；`tests/services/tts/director/director-plugin.test.ts`；`tests/client/sources/config-page.test.tsx`；`tests/client/sources/config-fields.test.ts`；`ADR-0132`。