# 工具面按宿主代际分叉投递：旧宿主逐 step 判据，新宿主逐 agent 可见集

Status: accepted

宿主新一代撤掉了逐 step 判据 `ctx.tools.register(def, { when })`，换成「每个 Agent 一份可见集」的 `AgentToolRegistry`；本插件把三档暴露（`ADR-0144`）的**投递**改成按宿主代际二选一，判据仍只有一份，两条路径都读它。

## 背景

`ADR-0144` 的按需暴露建在宿主当时的公开面上：`register(def, { when })` 逐 step 求值，判据 false 时工具不进声明也不可调用。新宿主的升级指南把这个口整个删了：新的做法是先建一张 `AgentToolRegistry`，六个工具注册进去，再 `ctx.tools.include(registry)` 进调用作用域，之后由 `set(agent, names)` 逐 agent 定可见集；`when`、`resolve()`、`executable()` 等一并移除。

有替代方案的是工具这一条：新 API 只在新宿主上有，而本仓的 peer 区间仍覆盖一整条旧宿主线，且 `dshReleases` 里那些旧版本是真跑过的。

## 决定

1. **判据与投递分开**：`tools/exposure.ts` 只回答「这一格现在该不该看见工具」——`visible(agent)` 是唯一答案，`when` 由它派生，供旧路径用。新路径把同一个 `visible` 包成 `set(agent, names)`。两条路径不会各长一套可见性规则。
2. **投递按宿主代际分叉，不按版本号猜**：`ctx.tools.include` 是否存在就是代际判据（它和 `AgentToolRegistry` 同一批进宿主）。有它 → `AgentToolRegistry` + `set`；没有 → 原来的 `register(def, when)`。不解析宿主版本号、不读 `dshReleases`。
3. **注册表构造口动态 import**：`@deepseek-ai/dsh-tools/pipeline` 在旧宿主上没有这个导出，静态 import 会让整棵插件树在装载期崩掉，「旧宿主退化」这条后备根本来不及跑。取不到 → 走旧路径并留一次痕（宿主若连 `when` 也忽略，三档表现为常驻——`ADR-0144` 决定5 的口径）。
4. **变化驱动重算**：新路径下可见集不会自己变，必须有人在正确的时刻写 `set`。三处来源收进同一根线：`agent/created` 给新 agent 定值、`skills` 打标与用户直调打标后重算那一格（用户直调只给会话身份，按会话 id 找回活 agent，找不回就留给 `agent/created`）、档位热更 / skill 在场变化后全量重算。打标事件的过滤仍归 `exposure`，投递面只订阅「可见性可能变了」的通知，不重抄判据。
5. **热挂载补齐既有 agent**：插件可能晚于会话挂载（HMR 重挂就是这一种），启动时按 `ctx.agents.list()` 逐个定值；`agents` 是可选服务，缺席只意味着没有既有 agent 要补，不影响注册。

## 边界

- 不改工具名、参数与输出 schema、执行体与 render：工具面契约不变，变的只是「哪条路把它送进模型可见集」。
- `off` 与 `on-demand` 的**语义**不变：新路径用空集表达「这一行看不见」，旧路径用判据恒 false。注册期仍不取舍，档位热更只重算集合、不重挂工具。
- PTC 根不在本仓：`include` 进的是调用作用域，根怎么绑定归宿主；本仓只保证注册与可见集。
- 没有 `include` 的旧宿主仍走 `when`：`on-demand` / `off` 照旧生效（`ADR-0144` 决定2）；连 `when` 都不支持的更早宿主才是三档常驻（决定5）。这次没有让这些宿主支持逐 agent 可见集。

## 后果

- 新宿主上，「按需」真正生效：未加载 skill 的会话看不见六个工具的 schema；加载后下一步可见；档位热切当场生效。
- 没有 `include` 的旧宿主上行为与 `ADR-0144` 一致：`when` 仍在，三档照旧；忽略 `when` 的更早宿主三档常驻。
- 多了一条只在装载期跑一次的动态 import；失败只降级投递面，不影响路由、听书与阅读主路径。
- 新增一个窄镜像面（`AgentSurfaceHost`：`register` / `include?` / `get('agents')` / `on('agent/created')`），宿主再换代时改动面收在 `tools/agent-surface.ts` 一处。

## 被否方案

- **只跟新宿主、把 peer 下界抬到有分面注册表的那一代**：等于把「装得进去但按需不生效」的那批旧宿主用户直接关在门外；peer 区间是安装闸，收窄的代价比多一条退化路径大（`ADR-0020`）。
- **静态 import `AgentToolRegistry`，用 try/catch 包住 import 失败**：静态 import 的失败发生在模块求值之前，catch 包不住——整棵树的装载会先炸。
- **自己实现一份 `ToolRegistry`（`get` / `getAll` 按 agent 过滤）**：宿主的 `AgentToolRegistry` 只有几十行，但它和 `ctx.tools` 的作用域、限制、目录视图语义咬在一起；照抄一份等于把「宿主的事」搬进本仓，宿主下一次调整就多一处要跟。
- **继续只传 `when`，靠新宿主忽略第二实参**：新宿主上等于所有会话常驻六个工具 schema——把这次升级最该恢复的东西（省上下文）丢了。

## 代价

- 两条投递路径各要一份机器面测试；判据只有一份这一点靠 `exposure.visible` 的结构保证，不靠人记得同时改两处。
- 新路径的可见集是**写时**状态：漏掉一次重算就是「工具该出现却没出现」。补偿是把所有变化源收进 `exposure` 的通知口，并在启动时全量补一次。

锚点：`src/tools/agent-surface.ts`（`installAgentToolSurface` / `loadAgentToolRegistry` / `AgentSurfaceHost`）；`src/tools/exposure.ts`（`InstalledExposure.visible` / `ExposureChange`）；`src/tools/tools.ts`（`registerToolDefinitions`）；`src/index.ts`（`dsh-novel: agent tools` 的接线）；`tests/tools/agent-surface.test.ts`；`tests/tools/exposure.test.ts`；`ADR-0144`。
