# 规则前端三层：词法 → 语法（无损 CST）→ 语义（IR），lowering 收口成 Plan

Status: accepted
Superseded-by: ADR-0147（决定 4 的「缺省 = legacy」读法收窄为未设环境变量时）
Superseded-by: ADR-0147（边界「不接前端档位的环境变量」同样收窄）
Superseded-by: ADR-0159（决定 4 的四档与回退通道收窄为删旧后的 `git revert`）
Superseded-by: ADR-0159（决定 6 的内部缓存键随删旧取消，缓存只剩共享键）

规则文本此前由手写扫描器一次成型、模式启发式散在几处各持一份判据、解析期失败只有段号；现在把规则前端固定为一条单向流水线——词法 → 语法（产无损 CST）→ 语义（产镜像 IR v1）→ lowering（收口成 Plan），三层表示是 CST / IR / Plan，现状 `ParsedRule` 仍是唯一 Plan 与对外 API，新旧前端以四档开关逐步切流。

## 背景

现状把两类工作混在一处：一边是手写的段切分与组合切分（`engine/grammar.ts` 的区域剥离、`packages/engine/src/rule/` 的段识别与分类），一边是隐式 CSS 回落、用途判定这类启发式，各自持一份「这条规则该怎么读」的判断。后果有三重：改一处语法要同时动扫描器与分类器；同一串在不同用途下读成不同形状时，没有一份类型化中间产物可供逐字段对照；解析期失败只说得出「第几段坏了」，说不出坏在词法、语法还是语义。

规则前端要重做，但求值面（`packages/engine/src/evaluator.ts`）与对外 Plan 形状（`engine/types.ts` 的 `ParsedRule`）不能跟着换：书源读取、离线普查与全部现有钉子都以它为底座。

## 决定

1. **三层归属与单向依赖**：模块口径是词法（`packages/engine/src/rule/lexer.ts`）→ 语法（`packages/engine/src/rule/parser.ts`，产无损 CST）→ 语义（`packages/engine/src/rule/semantic.ts`，由 CST 产 IR v1）；`packages/engine/src/rule/lowering.ts` 是收口一步，把 IR 反向投影成现状 `ParsedRule`（Plan）。表示口径的三层是 CST → IR → Plan；两个口径是同一条流水线的模块视图与产物视图，不另立第二套编号。`packages/engine/src/rule/ir.ts` 是类型根，下面各模块都可以 import 它，它不 import 任何兄弟。语义层允许 import 旧前端已导出的两条启发式符号（隐式 CSS 回落的词链判据、子规则用途判据）复用同一函数对象；除此之外，前端不回头读旧 `parseRule` 的实现。
2. **IR v1 是现状 AST 的镜像，不预先嵌套 combine**：`RuleIR` / `BranchIR` / `SegmentIR` 逐字段镜像 `ParsedRule` / `Branch` / `Segment`，只多出 `dialect` / `mode` / `span`；组合符仍是扁平的 `combinator` 字段，不把 `A||B&&C` 提前折成树。镜像让 `lower(ir)` 与旧 `parseRule` 的深等价可以逐字段验证；预嵌套会把「组合符怎么驱动」这一求值语义提前搬进前端，与 `engine/combine.ts` 的唯一主人冲突，也让等价判据失去对照物。
3. **compat 保持单一组合符 + 混用解析期拒，extended 留后续阶段**：compat 文法照现状——一条链只认一种连接符，混用是语义冲突、解析期点名拒（`ADR-0001`）；`IR.mode` 当前恒 `compat`。extended（嵌套组合符与优先级）落地时必然要扩展 IR（组合符从扁平变树），届时另篇裁决，不在 IR v1 里预埋节点形状。
4. **迁移走四档 frontend + 白名单外 0 diff + 删旧三条件**：`packages/engine/src/compiler.ts` 的 `RuleCompiler.compile` 的 `frontend` 参数取 `legacy`（未设环境变量时，逐字节现状）/ `shadow`（真算新前端、丢弃结果）/ `dual`（两侧都算：plan 深等或拒收的 `name`/`facet`/`segmentIndex` 同则返旧，否则抛 `RuleFrontendDiffError`）/ `new`（返回新前端产物）。切流判据是全语料双跑白名单外 0 diff；删除旧前端要三个条件同时成立：① 覆盖 ≥99% 且连续 **3** 轮白名单外 0 diff；② 真机可用率与同轮旧路径**配对对照**相比不降；③ ADR 记删除理由。**白名单为空**只是切流的前置条件，不能替代①②——它说明「现语料上没有待裁差异」，不说明覆盖率与真机可用率。各状态门红皆可回退 `LEGACY_ONLY`（feature flag）；**extended 源出现后的回退是有损的**：那些源被旧解析器拒收留痕，不静默。
5. **诊断 code 名册与失败半径对齐现状三档**：`packages/engine/src/rule/diagnostics.ts` 的 `DIAG_CODES` 收口诊断 taxonomy——词法/语法层 code 由 `lexer`/`parser` 定义、名册只登记 severity 与半径，语义层启发式留痕记 `SEM_*`。半径三档 `field-drop` / `entry-skip` / `throw` 与 `services/bridge.ts` 的现行失败半径同义；名册只登记归属、不复述判据，执行仍归服务层。拒收不走诊断：不可恢复的语法错误照旧抛 `UnsupportedRuleError`。
6. **编译缓存键加方言 + 产物版本**：共享键形如 `${usage}:${modeHint ?? ''}:${dialect}:${RULE_VERSION}:${rule}`，方言当前只有 `legado-text`。新前端产物落内部命名空间键（`\u0000new\u0000` 前缀 + 共享键），绝不写共享键。同一串在不同用途、模式、方言与产物形状下语义不同，少一维就互相顶掉；前缀命名空间单射，内部键同时保证 `dual` 不与旧侧同源、`new` 不污染缺省档。
7. **打印两模式：无损与规范，规范需 modeHint**：`printLossless(cst)` 按叶序拼接、逐字节等于原串，是「CST 无损」的出口判据；`printCanonical(ir, modeHint?)` 按 IR 构词成一条可重读的串。规范形必然换串（链首 `-` 显式化、`##` 尾按两两配对重建、顶层字面 `@` 折成 `@@`），判据是重读 IR 去 span 深等 + 幂等；JSON 模式下同形 IR 的 compat 与 json 读法靠 `modeHint` 区分回写，不给同一 hint 会产出静默错串。

## 边界

- 不接前端档位的环境变量：`frontend` 只是形参、缺省 `legacy`，应用内切流留到切流阶段。
- 旧前端已退役：段切分与分类只经 `packages/engine/src/rule/` 前端与 `packages/engine/src/compiler.ts` 的唯一入口，`engine/grammar.ts` 的区界与拼串仍是共用文法单点。
- 求值面不动：`packages/engine/src/evaluator.ts`、`engine/combine.ts`、`engine/select.ts` 与宿主面无改动，Plan 字段一个不增。
- 旧解析依赖已收口：`packages/engine/src/rule/semantic.ts` 与 `packages/engine/src/compiler.ts` 的 `usageOfChain` 共用同一份用途判据；求值面（`packages/engine/src/evaluator.ts`、`packages/engine/src/js-protocol.ts`）经 `compiler.ts` 的 `subRuleOf` 取同一份判据。`packages/engine/src/rule/` 之外已无规则串重扫点，fitness 门的豁免名册为空，且以集合相等断言钉住只减不增。
- extended 语法未实现：`mode` 只产出 `compat`，嵌套组合符与优先级不解析、也不静默近似。

## 被否方案

- **语言优先重写**：把规则串另立一门小语言（新语法、新 AST、新求值）。本仓只读既有书源，规则串的写法由外部输入决定，语言优先改的是输入面而不是解析面，还要重写求值层与全部书源回归；收益只在新写规则，与「彻底兼容既有格式」直接相反。
- **只做工具**：把现状解析器抽成格式化/检查工具，规则引擎仍走原路径。工具与引擎共享的正是「怎么读」这一份判据，两份实现立刻漂移；诊断、定位与切流也没法验。
- **纯 AST 无 CST**：不保留无损中间层，直接由扫描器产 AST。没有 CST 就没有逐字节回写与段界恢复的落点，语法错误只能报到段级；无损 CST 也是「改语法但不改语义」的唯一回归对照。
- **IR v1 直接预嵌套 combine**：在 IR 里先把组合符折成树。见决定 2——它把求值语义搬进前端，破坏 `engine/combine.ts` 的唯一主人，且让等价判据失去扁平对照物。

## 后果

- 规则前端的词法、语法、语义、IR、lowering、printer 与诊断名册全部住在 `packages/engine/src/rule/`，对外经 `packages/engine/src/compiler.ts` 的唯一入口（`compileRulePlan` / `RuleCompiler` / `compileExtendedRule`；四档开关与 `RuleFrontendDiffError` 已随 `ADR-0159` 退役）。
- 接入面收在已注册的扩展点：编译入口、错误类、方向表（`eslint.config.ts` 的 `ENGINE_FRONTEND`）与覆盖矩阵；不扩散到求值面与服务层。新增语法/终端 = lexer + parser + IR + lowering + conformance 五处注册扩展点（≤5 文件）。
- 诊断只留痕、不参与求值：`error` 级 code 换算成与旧前端同定位的拒收，`info` 级 code 只记录这条规则靠哪条启发式读的，不改变任何读取结果。
- 删旧前端的条件见决定 4；未满足前旧路径是缺省路径，`new` / `dual` 只供对比与切流验证；删旧门红时按决定 4 回退 `LEGACY_ONLY`。
- 读数不在正文复述：文末 `锚点：` 段把读数锚指向矩阵行与测试文件，读数的家是该行的 `note`。

## 代价

- IR v1 不加 `readonly`：镜像要能与现状 AST 逐字段对读，先按可变形状落地；改 readonly 要等旧前端退场后另裁。
- 新前端产物住内部缓存键：这是切流的前置条件——两套产物必须互不污染；代价是同一串在 `new` 档占两份缓存，直到删旧。
- 内部缓存键是前缀命名空间：以 `\u0000new\u0000${共享键}` 打头的内部键与共享键互不相等，规则原文含 NUL 也不会撞（前缀命名空间单射）；回归钉在 `tests/engine/rule-compiler.test.ts`。
- `DIAG_CODES` 只减不增的约束：新增 code 要走裁决，不能顺着实现顺手加。

锚点：`packages/engine/src/rule/lexer.ts`（`lex` / `Token` / `LexMode`）；`packages/engine/src/rule/parser.ts`（`parseCst` / `CstNode`）；`packages/engine/src/rule/semantic.ts`（`analyze` / `HEURISTIC_SYMBOLS`）；`packages/engine/src/rule/diagnostics.ts`（`DIAG_CODES`）；`packages/engine/src/rule/ir.ts`（`RuleIR` / `BranchIR` / `SegmentIR` / `irOfParsed` / `wholeSpan`）；`packages/engine/src/rule/printer.ts`（`printLossless` / `printCanonical`）；`packages/engine/src/rule/lowering.ts`（`lower`）；`packages/engine/src/compiler.ts`（`compileRulePlan` / `RuleCompiler` / `RULE_VERSION`）；`tests/engine/rule-conformance.test.ts`；`tests/engine/rule-coverage.test.ts`；`tests/engine/rule-lexer.test.ts`；`tests/engine/rule-parser.test.ts`；`tests/engine/rule-semantic.test.ts`；`tests/engine/rule-printer.test.ts`；`tests/engine/rule-ir-mirror.test.ts`；`tests/engine/rule-compiler.test.ts`；`tests/engine/rule-fitness.test.ts`；`eslint.config.ts` 的 `ENGINE_FRONTEND` 方向表；`tests/legado-coverage/matrix.ts` 的 `a-frontend-conformance-corpus` / `a-frontend-cst-lossless` / `a-frontend-ir-mirror` / `a-frontend-print-dual-mode` / `a-frontend-dual-switch` / `a-frontend-direction-fitness`；`ADR-0001`；`ADR-0143`；`ADR-0159`。
