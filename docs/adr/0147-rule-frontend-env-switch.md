# 前端档位为什么由 `DSH_RULE_FRONTEND` 在首用处解析，非法值为什么炸

Status: superseded by 0159

前端四档此前只有显式形参、缺省恒 `legacy`，切流只能改调用点；现在把它接成运维开关——环境变量 `DSH_RULE_FRONTEND` 在每次 `compile` 首用处解析，未设 / 空串 / 纯空白取 `legacy`，显式形参优先，非法值首用即抛普通 `Error`。理由是档位切换要能在运行期生效而不重启，而静默回落会把配置错误藏起来。

## 决定

1. **环境变量名与合法值表**：变量名 `DSH_RULE_FRONTEND`；合法值表只住 `src/engine/compiler.ts` 的 `RULE_FRONTENDS`（`legacy` / `shadow` / `dual` / `new`），类型 `RuleFrontend` 由它派生；校验、测试与文档同读这一份。**未设 / 空串 / 纯空白**表示未声明，取 `legacy`；其余值**不 trim、不猜近义词**——`' new '` 属非法值，按原值抛。
2. **每次 `compile` 调用时读（per-call），不是模块装载快照**：运行期改环境变量即生效，回退不用重启；显式 `frontend` 形参优先，给了形参就不解析环境变量（非法环境变量也不在显式档位调用上抛）。
3. **非法值首用即抛普通 `Error`**（不是 `EngineError`）：这是配置错误，不是规则拒收。消息带原值与合法值表（`JSON.stringify(raw)` + `legacy|shadow|dual|new`），一眼能看出该改成什么。
4. **缓存命名空间与回退**：`new` 的产物只住内部键（`\u0000new\u0000` 前缀 + 共享键），共享键只存 `legacy` 来源产物，四档互不污染、也不依赖调用先后。回退方式是把变量删掉或置回 `legacy`，不改代码。

## 代价

- 生产路径对环境变量敏感：误设立刻生效（下一次 `compile` 就是另一档），排障时先看环境变量而不是先怀疑规则。
- 测试必须用 `vi.stubEnv` 在用例内隔离并还原：进程级残留会让「缺省 = `legacy`」的前提静默失效。
- 档位进入缓存命名空间：同一串在 `new` 档占第二份缓存，直到旧前端退场。

## 被否方案

- **模块装载时快照**：改环境变量要重启进程才生效，且测试隔离更难（模块级常量无法按用例改）；与「运维开关」的用途正相反。
- **非法值回落 `legacy`**：静默把配置错误降级成缺省行为，用户以为切了档、实际没切；本仓对认不出的输入一律宁炸不猜。
- **新增用户配置字段**：这是运维开关、不是用户偏好；放进设置面会把一次性切换固化成长期状态，且配置面与部署面分离后读不到。

锚点：`src/engine/compiler.ts` 的 `compileRulePlan` / `RuleCompiler.compile`；`tests/engine/rule-default-frontend.test.ts` 的「档位环境变量退役：设 legacy / 非法值都不改产物、不抛」；`tests/engine/rule-coverage.test.ts`；`docs/development.md`；`ADR-0145`；`ADR-0159`。
