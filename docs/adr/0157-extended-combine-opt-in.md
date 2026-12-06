# extended 组合符前端只做 opt-in：`&&` 紧于 `||`、`%%` 不进优先级、compat 逐字节不变

Status: accepted

compat 对一条链里混用第二种连接符一律解析期拒，现库真实混用样本又只落在 `||` 与 `&&` 这一对；于是把嵌套组合符收进一条**显式 opt-in 的独立前端**，而不放开缺省路径。决定：extended 只接受 `||`/`&&`、`&&` 紧于 `||`，经 `compileExtendedRule` 独立入口进入，不挂编译器方法、不读环境变量、不接缓存；compat 的 IR、Parser、Evaluator 与产物逐字节不变。

## 决定

1. **opt-in 是唯一入口**：extended 只从 `compiler.compileExtendedRule`（`lex → parseCst(extended) → parseExtended → lowerExtended`）进入，产 `ExtendedPlan`。不挂 `RuleCompiler` 方法、不读 `DSH_RULE_FRONTEND`、不接来源与 `EvalContext`，也不进 `RuleCompiler` 的缓存（不写共享键、不设内部键）。缺省档只有唯一编译入口（`compileRulePlan`，`ADR-0159`），`compile` 的产物与拒收口径逐字节不变。
2. **优先级是本仓方言**：`COMBINE_PRECEDENCE = { '&&': 2, '||': 1 }`，同 op 左结合并展平成同一 `combine.operands`（`a||b||c` 是一个节点三个操作数）。`%%` **不进优先级表**：组合树/优先级表内任何位置都点名拒（消息含 `%%`），纯 zip 仍走 compat。
3. **v1 子集只收无位移前缀的组合树**：链首 `-`/`+` 与组合符树同用时解析期拒（`-`/`+` 先于组合符剥离、再与树的求值顺序合成没有真实样本）。没有组合符时 `-` 仍只落片级 `reverse`。重开条件见决定 8。
4. **保护区先于一切、`@` 先于组合符**：`<js>…</js>` / `{{…}}` / `@put:{…}` 由 parser 整体成段，区内的 `||`/`&&`/`%%` 是内容；`@` 只作段界由语义层在支内切段；list 用途下 `:` 打头的整链按 AllInOne 读、其中的组合符不参与优先级（ADR-0153 的总序在本前端原样继承）。AllInOne 短路**先于**「链首位移前缀 × 组合符树」的 v1 拒收：`-:a&&b` 的 `&&` 是 pattern 文本，整条仍是 AllInOne、`-` 只落片级 `reverse`。
5. **片级尾同一求值单位**：沿用片级尾（`ADR-0156`）的 `piece` 结构逐片建树；每片自带 `replaces`/`onlyOne`/`reverse`，尾配对复用 `rule-lexeme.pairTailSlices`（唯一配对实现，不写第二份）。`dialect` 仍是 `'legado-text'`，`mode: 'extended'` 只作前端内部代际（ADR-0154：不新增方言值）。
6. **错误支只在可跳过位置延迟**：`parseExtended` 吃一个 `branch` 语义叶；仅 `||` 的**非最左**操作数（可被短路跳过）把 `UnsupportedRuleError` 收成 error 节点（`raw`=该支原文、`diagnostic`、`loc`=解析期段级坐标），其余位置编译期原样抛——宁炸不猜，求值期是否真抛由求值树（`ADR-0158`）按短路结果决定。组合树里的**空操作数**（`a||` / `||a` / `a&&` 的缺支）同属 v1 拒收面，不进求值树；只有片根的空链片保留空支作为种子。
7. **规范打印可重读**：逐片 `printTree` + 该片尾/OnlyOne；`&&` 的子节点不可能是 `||`（优先级文法不可达，破合同即抛）；error 叶原样回写 `raw`；规范化判据是「重读 IR 去 span 深等 + 幂等」，不是字节等价（`@` 段界前缀、`+` 前缀可能被收掉）。
8. **收益不可证、故默认关**：现库混用需求只有 `a||b&&c` 型（读数住矩阵行 `a-combining-mixed`），合成语料之外没有真实 extended 样本，收益只能声明为「文法能力已就位、默认不启用」。重开条件 = 首批真实 extended 源接入，或出现真实混用需求源 ≥1；届时按真实规则重取语料与审计，不再只靠合成串。

## 边界

- 不接求值层副作用：本决定只落 IR/Plan 与打印；`||` 短路、`&&` 全求值、延迟错误叶何时抛均由 `ADR-0158` 的求值树承担，本模块只把 `loc` 备好。
- 不接产品路径：exporter/服务/缺省 `evaluate` 都触达不到 extended；不存在环境变量开关。
- 不改 compat：`RuleIR` / `BranchIR` / `SegmentIR` 形状、`parseCst` 缺省形参、`analyze` 的跨支计数器、`RuleCompiler` 的产物与共享缓存键模板都不动；混用串在缺省路径仍解析期拒。
- 不把 `%%` 并入优先级，不改 zip 的驱动长度语义；不新增 `Dialect` 值；不把 extended 产物写进 conformance 基线 `CASES`（计数住测试断言与矩阵行 `a-frontend-conformance-corpus`）。
- 不借用 ops 之外的尾/保护区判据：端点仍由 `parser.ts`/`constants.ts` 复用既有的 `grammar` 单点。

## 代价

- extended 的结合方式是**本仓自造方言**，没有传统首算符族基准可直接对拍；同一串在不同结合策略下可能结果不同，证据只能是合成语料 + 语法合同，不能声称兼容。
- 延迟错误叶把「什么时候拒」从解析期挪到求值期：同一串在 compat 立即拒、在 extended 可能「短路命中就不抛」；这是惰性分支的语义，但也意味着 extended 的拒收面必须由求值树（`ADR-0158`）补齐，否则坏支会被静默吞掉。
- v1 子集排除位移前缀、AllInOne 之外的空支等形态；用到了要等重开条件成立，不能靠改一处优先级表偷放行。
- `RULE_VERSION` 抬到 5 会让旧编译缓存整代失效（extended Plan 是新的产物族代际）；extended 本身不接缓存，故它自己的调用者拿不到跨调用复用。
- 零段空支在 extended 里**只在片根**保留为空 `BranchIR`（不像 compat 丢支），这是片级尾（独立净化尾 / js 片之后的 `##tail` 片）的求值种子的需要；组合树**内部**的空操作数按 v1 子集解析期拒收（可延迟时成 error 叶），不以整页文本兜底静默换值。代价是 extended 树里片根「空支」有显式位置，打印/求值都必须认它。
- `analyzeBranchNode` 每次调用新建分类上下文、只回 `BranchIR`：extended 的 IR/Plan 没有 diagnostics 数组，`SEM_*` 启发式留痕在 extended 路径不可见（求值树只消费 error 叶的 code/message/loc）。重开条件：extended 审计需要逐段因果留痕时扩接口。
- value 用途的链首 `+` 前缀：extended 在建树前把链首前缀统一剥除（`-` 只落 `reverse`），`+` 因此不再只属于 list 入口——compat 的 value 用途不剥 `+`，两侧在该边角不同。重开条件：出现 value 用途带 `+` 前缀的真实 extended 规则。
- `printExtended` 的片级 OnlyOne 收口复用空支 `printCanonical` 合成：`###` 与零段空支/零尾同时出现时的规范串可重读性只有合成用例覆盖，未接真实样本。重开条件：出现零段空支且带 OnlyOne 的真实规则。

## 被否方案

- **把 extended 接成 `RuleCompiler` 的第五档 / 用运行期档位开关选择读法**：会让缺省路径或环境变量悄悄改读法，compat 的「混用即拒」不再是无条件前提；opt-in 的价值正是把新语法关在显式入口后面。
- **在 compat 里对混用串宽容地先出现的算符赢**：没有真实样本支持这种读法，会让同一串在缺省路径产生第二种语义（ADR-0001 的解析期拒本来就是为了不猜）。
- **把 `%%` 纳入优先级表**：zip 的驱动长度取首个参与分支，与短路/并集的结合顺序不可交换；收进来只会把不可解释的形态伪装成已支持。
- **extended 产物进 `RuleCompiler` 缓存或共享键**：键模板里没有 extended 维度，写进去会与 compat 产物互顶；为它开内部键又等于让 opt-in 复用旧代际，抬版就失去意义。
- **在 extended 里重写一份尾配对/保护区判据**：同一配对规则若有两份抄本，迟早一处修一处漏；复用 `pairTailSlices` 与 parser 的区界是唯一可审查的形态。
- **把链首位移前缀与组合树一起放行**：`-`/`+` 先于组合符剥离，树内顺序与片级反向的合成没有真实样本；v1 先拒，等真实源出现再按样本裁。

锚点：`src/engine/rule/extended.ts` 的 `parseExtended` / `lowerExtended` / `printExtended` / `COMBINE_PRECEDENCE`；`src/engine/compiler.ts` 的 `compileExtendedRule` / `RULE_VERSION`；`src/engine/rule/parser.ts` 的 `parseCst` / `CombinatorMode`；`src/engine/rule/semantic.ts` 的 `analyzeBranchNode`；`src/engine/rule-lexeme.ts` 的 `pairTailSlices`；`tests/engine/rule-extended/cases.ts` / `precedence.test.ts` / `opt-in.test.ts` / `roundtrip.test.ts`；`tests/engine/rule-compiler.test.ts` 的 `RULE_VERSION` 常量为 5；`tests/layering.test.ts` 的 `RULE_FRONTEND_DIRECTION`；`ADR-0153`；`ADR-0154`；`ADR-0156`；`ADR-0159`。
