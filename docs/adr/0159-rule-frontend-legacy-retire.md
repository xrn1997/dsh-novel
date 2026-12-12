# 删旧规则前端：唯一编译入口、四档切流退役，回退只走 `git revert`

Status: accepted

规则前端曾有两套实现并存（旧手写扫描器 + 三层前端）与四档切流开关；覆盖闭环与连续三轮全语料对照达标后，双实现只剩维护成本。现在删掉旧实现、四档 frontend 与差异错误，规则串只经 `compileRulePlan` 一条路编译，运行期档位开关退役、回退退化为回到删旧前的提交。删旧求的是「一条规则怎么读」只有一份实现，不是省代码行。

## 删旧三条件

下列判据在删旧前同时成立；其中两条的前端对照机制随后一并退役，它们的机器读数只剩归档，回归由仍活的覆盖门与冻结 conformance 基线承担。

| 条件 | 机器判据 | 读数的家 |
| --- | --- | --- |
| ① 覆盖 ≥ 99% | `tests/engine/rule-coverage.test.ts`（`DSH_RULE_COVERAGE=1`）：分母 = 语料 A site 集，解析覆盖（CST 无 error 节点）与语义覆盖（受理成 Plan）两比值各 ≥ 0.99、panic = 0；门仍可跑 | 矩阵行 `a-frontend-coverage-closure` 的 note |
| ① 连续三轮白名单外 0 diff | 删旧前的全语料双跑门（`DSH_RULE_DUAL_FULL=1`）：`outside === 0`，轮次由 `DSH_RULE_ROUND` 从 `1/3` 点名到 `3/3`；门随四档同批退役，不再可跑 | 三轮记录归档于矩阵行 `a-frontend-coverage-closure` 的 note 与本机过程台账（不入库） |
| ② 真机配对不降 | 删旧前两审计门的配对臂（`DSH_RULE_PAIR=1` 配 `DSH_REPROBE=1` 或 `DSH_CONTENT_AUDIT=1`）：`engineDegradations === 0`、`unattributed === 0`、`usableEngineFresh >= usableEngineOld`，网络/站点回落逐条点名、不折算成前端退化；配对机制随删旧退役，只读归档读数 | 两门三轮读数归档于矩阵行 note 与本机过程台账；删除后真机判据只剩两门单臂审计 |
| ③ 理由入 ADR | 本篇 + `docs/adr/README.md` 一行 | 本索引 |

白名单为空只是切流的前置条件，不能替代 ①②：它说明「现语料上没有待裁差异」，不说明覆盖率与真机可用率。

## 决定

1. **四档与差异错误退役**：删旧同时删 `RULE_FRONTENDS` / `RuleFrontend` / `frontendOfEnv` / `RuleCompiler.compile` 的第 5 个 `frontend` 形参 / 内部缓存键（`\u0000new\u0000…` 前缀）/ `RuleFrontendDiffError`，以及旧实现的两份文件。编译缓存只剩共享键（用途 / 模式提示 / 方言 / 产物版本四维），拒收不占缓存。理由：档位与内部键是「两套产物并存」的机械，双实现一退场，它们只会让缓存多出一维、让同一串在读法上有第二个答案。`RULE_VERSION` 不抬——这是删实现，不是换产物形状。

2. **用途/put-only 判据搬进编译入口**：`usageOfChain` / `isPutOnlyRule` / `subRuleOf` / `SubRule` 与解析同住 `src/engine/compiler.ts`；`HEURISTIC_SYMBOLS.usage` 随旧家删除，归属登记改指编译器。理由：这些判据本来就是对同一串的第二次扫描，留在旧入口就得跨模块回调，删旧后没有第二个家可放。

3. **回退通道（写死）**：
   - 删旧前：`DSH_RULE_FRONTEND=legacy` 直达旧产物（缺省档已切 `new`），不改代码即可回退。
   - 删旧后：`DSH_RULE_FRONTEND` 不再被读（`tests/engine/rule-default-frontend.test.ts` 用真断言钉住「设任何档位值都不改产物、不抛」）；回退 = `git revert` 删旧提交（若整批实现与删旧压扁在同一个提交中，则按整批提交粒度回退，不再单独恢复旧前端与运行期开关）。
   - 设计档里的 `LEGACY_ONLY` 就是 `DSH_RULE_FRONTEND=legacy`，不另立名字；extended 源出现后的回退仍有损：旧入口会拒收它们并留痕，不静默。
   - 删旧后的回退要动提交、重建产物，不能只改环境变量：这是把「运行期开关」换成「一条编译路」付出的操作代价，不是可以顺手补回的开关。

4. **不随删旧动的账**：`canonical-trailing-blank` latent 不修（printer 的规范串尾空白重读时仍被 `trim()` 吃掉；矩阵行保持 `open`，重开 = 真实规则命中或 printer 收口）；extended 仍 opt-in、无真实源、不接产品路径（矩阵行 `a-lazy-branch-parse` 保持 `open`）；类名/属性值大小写仍走 CSS 的敏感语义、不改 `css.ts`（矩阵行 `a-css-case-insensitive-match` 保持 `open`）；`@webjs:` 仍只由 `evaluate` 首段短路处理，extended 不识别它的现状不改（ADR-0158）。

## 边界

- 只删前端，不改求值语义：`src/engine/evaluator.ts`、`src/engine/combine.ts`、`src/engine/select.ts` 与 `ParsedRule` 字段一个不增；extended 的独立入口 `compileExtendedRule` 与求值树不动。
- 不重开第二个前端：再引入第二产物族要另篇裁决并重建双跑门与白名单；不复活旧实现，也不把删掉的判据当现状。
- 读数的家不变：ADR 只写判据形态与归档去向，具体比值、分母与轮次住矩阵行 `a-frontend-coverage-closure` 的 note 与本机台账。
- 删除后不再有跨前端对照：真机判据只剩 `DSH_REPROBE` / `DSH_CONTENT_AUDIT` 的单臂审计；「配对不降」是删旧前的事实，不是删旧后可重跑的断言。

## 后果

- 规则串只剩一条编译路：`lex → parseCst → analyze → lower` 全在 `compileRulePlan` 内；`parseRule` 与旧前端文件不再存在，`usageOfChain` / `subRuleOf` / `isPutOnlyRule` 全在 `src/engine/compiler.ts`。
- `DSH_RULE_FRONTEND` 成为历史名：读它不生效，测试钉死退役行为；`docs/development.md` 的操作口径改成「唯一入口，回退 = `git revert`」。
- 回归判据换代：删旧后由覆盖门 + 冻结 conformance 基线 + 单臂真机审计承担；删旧前的「双跑白名单外 0 diff」与「配对不降」只能作为归档证据被引用。
- 矩阵两行档位能力改为 `not-applicable`，其余证据行改指还活着的家（编译入口、语义层、parser 与覆盖门）。

## 代价

- 回退变重：运行期开关消失，回退要回滚提交并重建；排障时不能再用一个环境变量把旧读法叫回来。
- 两条删旧判据不可再生：没有第二前端后，三轮 0 diff 与配对不降无法在本仓重跑，只能凭归档读数；这是删旧换来的判据可复算性损失。
- 旧产物不再有仓内对照物：若将来发现新前端某形态读错，只能靠冻结 conformance 基线 + 真实源回归反推，不能再与旧实现逐条对拍。

## 重开条件

- 需要第二个规则前端（新产物族、新语法代际）时：另篇裁决，重建双跑门、白名单与配对对照；不复活旧实现。
- 覆盖门跌破阈值、出现无代表的拒收桶，或冻结基线不再覆盖真实源形态时：先修判据与基线，不拿旧前端当止损。
- 真实规则命中 `canonical-trailing-blank` 的形态，或 printer 收口排期：按矩阵行 `a-printer-canonical-trailing-blank` 重开。
- 首批真实 extended 源接入：按 `ADR-0157` / `ADR-0158` 的 opt-in 边界重开，不把 extended 接成隐藏档位。

锚点：`src/engine/compiler.ts` 的 `compileRulePlan` / `RuleCompiler` / `RULE_VERSION` / `compileExtendedRule` / `subRuleOf` / `usageOfChain` / `isPutOnlyRule`；`src/engine/rule/semantic.ts` 的 `analyze` / `classifyDefault`；`src/engine/rule/lowering.ts` 的 `lower`；`tests/engine/rule-coverage.test.ts`；`tests/engine/rule-compiler.test.ts`；`tests/engine/rule-default-frontend.test.ts`；`tests/engine/rule-conformance.test.ts`；`tests/engine/rule-fitness.test.ts`；`tests/layering.test.ts`；`tests/legado-coverage/matrix.ts` 的 `a-frontend-coverage-closure` / `a-frontend-dual-switch` / `a-frontend-env-switch` / `a-printer-canonical-trailing-blank` / `a-lazy-branch-parse` / `a-css-case-insensitive-match`；`docs/development.md`；`ADR-0145`；`ADR-0147`；`ADR-0156`；`ADR-0157`；`ADR-0158`。