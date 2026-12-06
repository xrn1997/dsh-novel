# extended 求值树为什么让 `||` 惰性短路、`&&` 逐支求值、延迟错误叶只在被求值到时抛

Status: accepted

extended 前端的 `||`/`&&` 已在 Plan 里成树，但求值若按 compat 的「先求全部支再合并」做，`ADR-0157` 收下的延迟 error 叶就没有意义；于是给 extended 配一棵按短路语义走的求值树：`||` 命中即停、`&&` 全求值后合并、error 叶只在**被求值到**时抛，片级收口仍复用 `finalizePiece`。`RULE_VERSION` 不动——这次只动求值面，不改任何前端产物形状。

## 决定

1. **`||` 从左到右短路**：操作数的值既非 Miss 也非空 List 即命中并返回，后续操作数（含其中的 error 叶）一律不求值；全部不中才用 `combine(values, 'first')` 收口（Miss ≠ 空 List 的区分原样保留）。短路是「值已经够用就停」，不是「先证明后支坏再跳」。
2. **`&&` 不短路**：逐支求值后 `combine(values, 'and')` 合并——合并语义要全部值，任何一支被提前跳过都会把缺支当成成功。
3. **error 叶惰性**：`error` 节点只在求值树真的走到它时抛原 `UnsupportedRuleError`（复用解析期 `diagnostic.message` 与 `loc` 的段级定位，不重定位）；没被求值到的坏支不得静默吞成空值或 Miss。error 叶的 code 是 `DIAG_CODES` 中登记的具名 code（`EXT_UNSUPPORTED_BRANCH`），不再借错误类名。
4. **片级收口同源**：逐片求值树后仍走 `finalizePiece`（combine → reverse → 取值转串 → replaces/OnlyOne → 末片 `html`/`all` 拼接），不另立第二套收口。树里「产出该值的那一支」只用于末片 `html`/`all` 拼接判定；`&&` 合并出的值没有单支可指，不参与该拼接。
5. **零段空支按种子读**：空链片（独立净化尾 / js 片之后的 `##tail` 片）以 `initial` 为底（片 1 无种子时从页面文本起步），与片级尾的求值种子一致。
6. **入口唯一、缺省面不动**：extended 只能从 `evaluateExtended`（字符串先经 `compileExtendedRule`，已编译 Plan 直接求值）进入，无 `EvalContext` 开关、无环境变量；`evaluate` / `evaluateWithTrace` / `RuleCompiler` 的签名与产物逐字节不变，compat 仍 eager。

## 边界

- compat 与缺省路径的拒收面不改：混用组合符仍解析期拒；单连接符的 `||` 在 compat 里仍先求全部支。
- 延迟错误叶只存在于 `||` 的非最左操作数（可被短路跳过的位置）；可跳过位置之外仍解析期抛（宁炸不猜）。`%%` 不进树；链首位移前缀与树混用仍拒。
- `evaluateExtended` 不产 trace：短路与 skip 的段级留痕没有入口，排障只能看值与错误。
- error 叶的 `loc.segmentIndex` 是**支内相对段号**（`analyzeBranchNode` 每支从 0 起算），跨支不连续；与 compat 的「全规则连续段号」不同轴，排障时按支看。
- `combine` 的各操作数共用一个 `offset`、不递增偏移（组合符本身也不占段号），不同支里的 `segmentIndex` 会重复；extended 没有按段留痕的入口，这组坐标只服务 error 叶定位。
- `evaluateExtended` 不识别 `@webjs:`：extended 未接产品路径，`@webjs:` 的产品求值仍在 `evaluate`；不为此在 extended 里另立第二条入口。
- extended 不接产品路径、不接缓存、不读环境变量；求值树不改变前端 Plan 的形状。

## 代价

- 惰性只在 extended：同一串在 compat 立即拒、在 extended 可能「短路命中就不抛」，同一规则的拒收面因入口而异；收益要等真实 extended 源接入才能取证（现语料里没有真实惰性机会）。
- error 叶的具名 code 让诊断名册扩了一码：analyze 产出的诊断数组看不见它（它只住 extended Plan 的 error 节点），名册校验必须另走一条「extended error 叶」样例路径，否则名册会因「无 analyze 可达样例」不空转断言而红。
- 求值树不消费启发式诊断：`SEM_*` 在 extended 路径没有留痕（`analyzeBranchNode` 只回 `BranchIR`），审计要逐段因果时需扩接口。
- 片级收口复用 compat 的 `finalizePiece`，其组合参数用「单值 + 由树根 op 推出的 combinator」表达：`&&` 全不中时的 Miss 细节文案来自单值收口而非 `combineAnd`，值形状不变但 Miss 的 `detail` 文本不是逐字节同源。

## 被否方案

- **先预检整棵树、再惰性求值**：等于 eager，延迟错误叶白留；短路的价值是「坏支根本没被解释」。
- **让未被求值到的 error 叶静默成 Miss/空 List**：空结果冒充失败是本仓最高罪，坏支被吞掉后整条规则会伪装成「没取到」。
- **在 compat 里加惰性与 error 叶**：改缺省拒绝面，违反「认不出的语法解析期炸」的既有裁决（ADR-0001）；extended 的 opt-in 正是为了把它关在显式入口后面。
- **`&&` 也短路（某一支不中就跳其余）**：合并需要全部值；跳支等于把缺支当成功，且会让延迟叶把「没求值」当「没问题」。
- **每片/每支另写一份收口**：reverse/replaces/OnlyOne/末片拼接会与 compat 长出第二份抄本，迟早一处修一处漏。

锚点：`src/engine/evaluator.ts` 的 `evaluateExtended` / `extendedGen` / `extendedTreeGen` / `finalizePiece`；`src/engine/evaluate.ts` 的 `evaluateExtended`；`src/engine/rule/extended.ts` 的 `EXT_UNSUPPORTED_BRANCH` / `CombineNodeIR`；`src/engine/rule/diagnostics.ts` 的 `DIAG_CODES`；`src/engine/combine.ts` 的 `combine`；`tests/engine/rule-extended/lazy.test.ts` / `evaluate.test.ts`；`tests/engine/rule-semantic.test.ts` 的 `CODE_FIXTURES`；`tests/legado-coverage/matrix.ts` 的 `a-lazy-branch-parse`；`ADR-0149`；`ADR-0153`；`ADR-0155`；`ADR-0156`；`ADR-0157`。
