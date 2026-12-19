# 小说工具授权改走宿主 pre-execute 与 guard

Status: accepted

授权门原先包在工具 `execute` 内部并自行请求审批，宿主策略看到的顺序、结构化拒绝与审批流程都和标准扩展点不一致；现在由宿主 `tools/pre-execute` 决定放行 / 拒绝 / 询问，`ctx.tools.guard` 在审批后做单调复核，工具执行体只做业务。

## 决定

1. **策略前移**：`packages/server/src/tools/write-gate.ts` 的 `createAgentGate` 为六个工具登记策略目标（严格化后的参数 schema 与按动作的必填校验）；`preExecute` 读当前 `ResolvedConfig` 与可见性判据，非法参数在询问前抛 `ToolArgsError`，无权限 / 不可见返回带结构化 `info` 的 `deny`，需询问返回 `ask` 与目标详情（`reason` / `displayReason`）。宿主 `tools/pre-execute` 事件负责调用它。
2. **审批交还宿主**：插件不再直接调用 `approval.request`，也不自行探测审批服务；`ask` 由宿主 pipeline 的 `ctx.approval` 处理，缺席或拒绝由宿主折成拒绝。插件只取下游更严格决策（下游 `deny` / `cancel` 覆盖本插件的 `ask`）。
3. **单调复核**：`ctx.tools.guard` 注册 `guard`，在审批通过后、工具执行前重读当前可见性与权限；与 `pre-execute` 记录的访问级相比，`allow` 变 `ask`、`ask` 变 `deny` 或可见性撤销都会拒绝本次调用，使审批期间的配置变化失效。为避免只按 `pre-execute` 路径假设，未经过本插件 `pre-execute` 的调用只有 `allow` 才放行，需询问的直接拒绝。
4. **工具定义回归纯业务**：`buildTools` 不再返回包装 `execute` 的定义，只把隐式开放参数根收成 `additionalProperties: false` 并把策略目标交给 sink；`defineTool` 的验形仍留在执行体，但审批前的参数校验由 `pre-execute` 承担。跨宿主兼容靠宿主公开契约（`0.2.2` 起已有 `tools/pre-execute` 与 `guard`；`guard` 返回字符串以兼容旧宿主）。

## 边界

- 工具名、参数与输出 schema、render、服务调用形状不变；策略仍只按 `AGENT_CAPABILITIES` 的动作与来源拆分。
- `agentTools` 关闭或全部拒绝时仍由 `permitted` 在注册期撤下工具 / 技能；可见性判据仍只有 `exposure.visible` 一份。
- 插件不再持有跨调用的 `AbortController` 去中止已开始的读取（宿主只允许 around-dispatch 替换 `signal`）；审批期间撤权由 `guard` 拒绝，已提交的写操作仍如实回报。

## 被否方案

- **继续把门包在 `execute` 内部**：审批、参数前置校验与拒绝形态都绕开宿主策略管线，宿主看到的顺序与结构化错误也不一致。
- **改用 `tools/execute` 环绕包装器**：它在策略与审批之后运行，无法返回 `ask` 或结构化拒绝。
- **在 `pre-execute` 里直接调用 `approval.request`**：重复实现宿主审批与错误码，丢失宿主策略的组合顺序。
- **只靠注册期过滤**：已有会话里的工具声明与热改权限都可能在两次声明间变化，托管给宿主策略管线的每调用复核才是边界。

## 后果

- 宿主策略顺序统一为 `pre-execute` → 宿主审批 → `guard` → 工具体；`ask` 与审批错误走宿主标准结果。
- 参数校验与结构化拒绝发生在审批前；guard 返回纯文本理由以兼容旧宿主。
- 测试从直接调用包装后的 `tool.execute` 改为直接验证 `preExecute` / `guard`，并覆盖下游拒绝、审批期权限收紧与冻结参数。

锚点：`packages/server/src/tools/write-gate.ts` 的 `createAgentGate` / `preExecute` / `guard` / `capabilityOf`；`packages/server/src/tools/tools.ts` 的 `buildTools` / `ToolPolicyTarget`；`packages/plugin/src/index.ts` 的 `apply`；`tests/server/tools/write-gate.test.ts`；`tests/plugin/index.test.ts`；ADR-0173；ADR-0189。
