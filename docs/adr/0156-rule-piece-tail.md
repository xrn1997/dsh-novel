# `##` 尾之后的 JS 区先成片：每片各自切尾并按片序求值

Status: accepted

本仓此前把「`##` 尾之后跟 JS 区」的整段文本并进替换 pattern——js 既不求值、pattern 又含 js 字面量，净化为静默少做。现在改为**片级尾**：JS 区先独立成片，其前的替换尾先于它求值；这样既保住尾的净化语义，又让 js 真正执行，且不把两件事压成根级一次 apply。

## 决定

1. **片边界 = 首个 `##` 之后出现的 JS 区的两端**：`<js>…</js>` 块各自成一片（块起点与 `</js>` 终点各断一次，块后文本另起一片）；`@js:` 段从其起点成片、片尾到下一顶层 `##` 或串尾。首个 `##` **之前**的 JS 区不成片（那时它还在链体里，属段序列）。无此形态恒一片。
2. **片 = 段序列 + 该片自己的替换尾**：每片独立按 `parseTails` 的同一配对口径切尾；`###` 只落最后一片的 OnlyOne 标志（片文本不吞 `#`）。根上的 `branches`/`combinator`/`reverse`/`replaces`/`onlyOne` 是**首片**字段——单片规则因此逐字节不变，多片规则只多 `pieces`。
3. **求值按片序**：片 1 从 null 起步；片 n 用片 n-1 的收口结果做种子、从该片链首段继续。空链片（独立净化尾、js 片之后的 `##tail` 片）直接以种子为底做替换。`html`/`all` 的末段拼接只看最后一片；`compat` 单片时即首片。
4. **两棵前端同批**：旧前端抽 `planChainOf` 逐片消费，新前端 `parser.ts` 把第 2 片起裹成 `piece` 子树、`semantic.ts` 逐片跑同一套段分类；`RuleIR.pieces` 与 `ParsedRule.pieces` 互为镜像。只改一侧会留「默认档仍吞块、new 档已修」的双行为分叉。
5. **`RULE_VERSION` 抬到 4**：解析产物形状变了（`ParsedRule`/IR 新增可选 `pieces`），旧缓存整代失效。抬版本后原有旧缓存自然出局，覆盖闭环与真实审计按新产物重算。
6. **规范打印逐片拼**：`printChain` + 逐片尾，片间不加分隔符（边界由 JS 区文本承载）；片 2 起若以 `@js:` 段打头，补回那个段界 `@` 才可从规范串重新断片。`printLossless` 一字不动。

## 边界

- 不改 `parseTails` / `appendTail` 的配对与 round-trip 自校验、不改 `applyReplaces` 的 OnlyOne 分支；本决定只决定「哪些文本成片、按什么顺序求值」。
- 不把 `@put:{…}` 当片边界：值区内的 `@`/`##`/`<js>` 仍是字面（受保护区先于一切）。`@js:` 的代码文本仍吃到下一顶层 `##` 或串尾（其内 `##` 仍是规则级尾，见 `ADR-0151`）。
- 不把 `##` 尾切分搬进求值层：尾仍在解析期单点切完，求值期只见每片的 `ReplaceStep`。
- 段级错误定位不改口径：多片规则仍用**全规则连续段号**（跨片累计），`segmentRaw` 取**整串原文**——片只切求值单位与尾的归属，不把错误坐标降级成片内相对。两个前端曾共用同一份累计与同一份原文；删旧后只余 `parseCst→analyze` 一条（`ADR-0159`）。
- 不碰规范形末段空白的 trim 语义（矩阵 `a-printer-canonical-trailing-blank` 仍按自己的口径）。
- 多片规则尾部的 `###` 只设最后一片；末片若是不带自己替换尾的纯 JS 片，`onlyOne` 没有替换步可作用，成为空操作（`###` 的「先截取首个匹配、再在其内替换」只对替换尾成立）。

## 代价

- **默认行为改变（最大风险）**：此前「`##` 尾吞 js」的规则在旧链路上多数只是不净化（有的还能碰巧读出字段）；修后 js 会真的执行、片序也会改变后段文本的种子，结果随脚本与规则写法而变。在同参前后对照（全语料兼容性回放与正文链路内容审计）下：**正文面（stage 主题面、字段到货、失败分桶）无本改动引起的退化**（读数住矩阵行 `a-js-block-after-tail` / `a-replace-tail-trailing-js`，本 ADR 只记定性结论）。
- 片间空白不再进任何尾段 raw，改由根级 trivia 承载：无损回写不变，但规范串会收掉片间空白（规范形本就不保证字节等价）。
- 片级求值让每片各自 combine/reverse/替换：跨片的组合符语义不再有「整链一个组合符」的单点，`combinator` 取首片；混用检测仍在片内独立做（跨片不构成混用，`##` 与 js 不改变组合符族）。
- 每片一个 `RulePiece` 让 `ParsedRule` 与 IR 多一层数组；单片的可选字段必须**真缺席**，否则旧读者会在 `onlyOne` 之外多读一层空语义。

## 被否方案

- **只改新前端、不动默认旧前端**：默认档仍吞块，new 档才修——同一串两处读法不同，且产品路径默认走 legacy，等于没修。
- **把尾统一挂根级、js 求值后再净化**：`ParsedRule.replaces` 是根级最后一次性 apply，表达不了「尾先于其后的 js」；顺序反了会先把 js 结果当被净化文本。
- **把 `@put:{…}` 值区也当片边界**：值区里的 `@`/`##`/`<js>` 是值内文本，先切片会把合法值撕成段，属受保护区先于片边界。
- **把 `@js:` 代码里的 `##` 扩成词法保护（不切规则尾）**：`@js:` 与 `<js>` 两形的 `##` 都按规则级尾切是本仓既有口径（`ADR-0151`）；为片级尾去动它会改变合法替换尾的读法。

锚点：`src/engine/grammar.ts` 的 `splitRulePieces` / `parseTails`；`src/engine/types.ts` 的 `RulePiece` / `ParsedRule.pieces`；`src/engine/compiler.ts` 的 `compileRulePlan`；`src/engine/rule/parser.ts` 的 `piece` 节点；`src/engine/rule/semantic.ts` 的 `analyze`；`src/engine/rule/ir.ts` 的 `RulePieceIR` / `irOfParsed`；`src/engine/rule/lowering.ts` 的 `lower`；`src/engine/rule/printer.ts` 的 `printCanonical`；`src/engine/evaluator.ts` 的 `ruleGen` / `pieceGen` / `finalizePiece`；`src/engine/compiler.ts` 的 `RULE_VERSION`；`tests/engine/rule-piece.test.ts`；`tests/engine/rule-conformance/cases.ts` 的 `rf3-js-block-swallowed` / `a-js-at-inline-after-tail`；`tests/legado-coverage/matrix.ts` 的 `a-js-block-after-tail` / `a-replace-tail-trailing-js`；`ADR-0151`；`ADR-0155`。
