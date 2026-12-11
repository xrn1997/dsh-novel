# agent 工具按需暴露：三档活值配置，缺省按需

Status: accepted
Superseded-by: ADR-0163（决定2 的「判据逐 step 读当前档」收窄为按宿主代际投递：旧宿主仍是逐 step 判据，新宿主改为逐 agent 可见集）

六个 `dshnovel_` 工具此前无条件注册，每个请求都带着它们的 schema；现在按配置分三档、缺省按需：常驻成本压成 skill 目录里一行，模型加载 skill 后才声明工具。

## 背景

工具的描述与参数 schema 是请求前缀的一部分，插件挂上就一直在——即便这个会话根本不读书。宿主的工具契约提供了逐 step 判据（`register(def, { when })`）：判据为 false 时工具既不进声明也不可调用。宿主自身的 office 工具已用「skill 加载成功 → 给该 agent 打标 → `when` 放行」实现同一件事，并用上一份 request header 兜底 resume / fork；本仓照这条既有范式做，不另造机制。档位需要在小说面板「设置」tab 里直接切，而宿主的设置面只编辑声明为 volatile 的字段，所以档位不是一个静态配置。

## 决定

1. **三档活值配置 `agentTools`**：`always` / `on-demand`（缺省）/ `off`。取值表 `AGENT_TOOLS_MODES` 是唯一清单：schema 与类型由它派生；三档判据在 `tools/exposure.ts` 按档实现（新增一档要同批改判据）；配置页候选在浏览器半镜像（`packages/client/src/sources/config-fields.ts` 的 `FIELDS`），由 `tests/client/sources/config-fields.test.ts` 对读——浏览器半不 import Node 半配置。它是 volatile 字段：设置 tab 的「运行参数」里改完即生效，不重启。
2. **三档都不在注册期取舍**：六个工具恒注册，判据逐 step 读当前档——`always` 恒 true，`off` 恒 false，`on-demand` 看打标。热切档位不重挂工具，只换判据答案。
3. **`on-demand` 由内嵌 skill `novel-reading` 触发**：模型可加载，也允许用户在输入框直接打 `/novel-reading`；两条路给的是同一份正文与同一条暴露判据（`skill` 工具结果按 agent 打标，用户直调的 `user/message` 只有 session 身份，故按会话打标、判据再认 `agent.session`）。正文只写「何时加载 + 调用顺序 + 口径」，不复述工具 schema。用户直调比模型自加载多一条消息的延迟：宿主在 step 准备期先定工具表、后由 `agent/pre-step` 注入用户 skill 正文，所以注入那一步的工具表里还没有 `dshnovel_`；正文与 README 都写明这一点。skill 的在场跟着档位走（档位热更时 `sync` 挂上或摘掉）；可选服务的发现与更替交给宿主公开的 `ctx.inject` 生命周期（服务出现时挂、卸装 / 换实例时随子 fiber 卸载并重跑）。宿主 `skills` 服务缺席时按需档退化为常驻并留痕，注册抛错同样退化——宁可常驻，不留永远不可达的工具。
4. **打标与可见性**：`tools/result` 里成功的 `skill` 调用命中 `novel-reading` → 记该 agent；判据 = 已打标 ∨ 上一份 request header 已声明 `dshnovel_` 工具。宿主在 step 准备期求值，所以第一步加载、下一步可见。
5. **旧宿主**：不支持 `when` 时三档都表现为常驻（声明不受判据约束）；按需与 `off` 在旧宿主上不生效，但挂载与调用都不炸。

## 边界

- 不改工具名、参数与输出 schema、执行体与 render；`/novel-api` 与界面的行为不受影响——工具面独立。
- 不做工具合并（`import` 合进 `source`）：那是工具面契约变化，另行决定。描述瘦身只动文案与 action 行，不动形状。
- `deferLoading` 不是省上下文的开关：没有 tool-search 能激活被 defer 的声明，不支持的路由还会把标记剥掉；PTC 把 schema 换成 SDK 声明，同样整块进 prompt。两者都不解决这件事。

## 后果

- **默认按需**：升级后六个工具默认不进工具表，模型要先加载 skill 才看得见；发版说明与 README 必须写明这是行为变化。
- 配置页多一行下拉；热切当场生效，工具不重挂，skill 随档位挂上或摘掉。
- 恢复 / fork 的会话在上一份 request header 已声明工具时不必重新加载 skill；header 里没有的（含 PTC 路线：header 只有 `run_code`）要加载一次。反过来，从 `always` 切到 `on-demand` 后，已声明过工具的老会话会继续可见——header 兜底以「会话已见过工具」为界，不按当前档位重算。
- `skills` 服务交给公开的 `ctx.inject` 生命周期：晚挂时回调自动挂 skill；卸装 / 换实例时子 fiber 卸载、服务再出现时按当前档位重挂。切换空窗里按需档退回常驻，不把工具藏成不可达。
- 按需档多一跳：模型先调用 `skill`，下一步才看得见工具；读书时付一次 skill 正文，不读书的会话只付 skill 目录里一行。

## 被否方案

- **非活值 + 只改 YAML**：用户明确要页面控件，而宿主设置面只收 volatile 字段——非活值进不了页面。
- **静态 `off`（注册期不注册）**：页面热切就无从谈起；切档要重挂工具。
- **默认保持常驻**：多数会话不读书，却让每次请求都带着六个 schema。
- **`deferLoading` / PTC**：见「边界」。
- **砍描述了事**：省得有限，还动到「空结果不冒充没找到」这类判据文案，风险不对等。

锚点：`packages/server/src/config.ts`（`AGENT_TOOLS_MODES` / `agentTools` / `choiceField` / `VOLATILE_CONSUMERS`）；`packages/server/src/tools/exposure.ts`（`NOVEL_TOOL_SKILL` / `installExposure` / `headerDeclaresNovelTools`）；`packages/server/src/tools/tools.ts`（`buildTools` / `registerTools` / `ToolWhen`）；`packages/client/src/sources/config-fields.ts`（`FIELDS` 的 `agentTools` 项）；`packages/client/src/sources/config-page.tsx`；`tests/server/tools/exposure.test.ts`；`tests/client/sources/config-page.test.tsx`；`tests/plugin/index.test.ts`。
