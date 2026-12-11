# AllInOne 只属 list 用途：value 的前导伪类交给选择器读，多阶段 `&&` 裸切递归

Status: accepted

本仓此前把任何以 `:` 开头的整链都当 AllInOne 正则（解析与语义两层同一处短路），而这条形态只在列表侧成立；取值侧的 `:contains(…)` / `:containsOwn(…)` 这类文本伪类因此被读成整页正则、静默取空。现在 `:` 短路只允许 `usage === 'list'`，value 的前导伪类按隐式 CSS 读；同批把 `&&` 按阶段裸切、按「非末段拼 group(0)、末段每匹配一行」递归提取。

## 决定

1. **门控只在 `usage === 'list'`**：`semantic.ts` 的段判定逐行同构地加 `usage === 'list'`。列表侧的 `getElements` / `getElement`（本仓沙箱桥方法名）恒按整链正则收，取值侧的 `getString` / `getStringList` 用缺省——本仓此前无条件短路是把两种用法混同，不是多给了能力。
2. **前导 `:伪类` 进隐式 CSS 候选，且判据带 usage**：`src/engine/rule-lexeme.ts` 的 `isImplicitCss` 加一条 `usage === 'value' && /^:[A-Za-z][\w-]*(?:\(|$)/`（词素单点统一承载，删旧前端后已收为唯一实现）。value 用途下认不出的伪类不在解析期硬判「段类型未知」，交给选择器引擎在求值层如实报错——与「宁炸不猜」同向：炸在能定位的求值层，而不是静默空。list 用途下 `:伪类` 起段（`a@:contains(…)`、`x@:eq(0)`）仍按段识别在解析期抛 `UnsupportedRuleError`：判据带用途，不是只按串形放宽。
3. **多阶段 `&&` 是裸切 + 递归拼接**：`stagesOf` 只做 `split('&&')`、逐段 trim、滤空，不做字符类 / 引号 / 正则字面量防护；非末段把该阶段全部匹配的 group(0) 按文档序拼接作为下一段输入文本，末段每条匹配产一行 group0..groupN；单阶段保留单正则快路径；任一段零匹配 → 空 List（阶段链短路，不把空串喂给下一段正则）；裸切后一个可执行阶段都没有（pattern 只是 `&&`）→ 带段级定位的 `RuleEvalError`（不静默空）。
4. **末段取 getElements 口径（每匹配一行），不退化成 getElement**：后者只取首匹配，那是 value 用途的读法，而 value 已由决定 1 门控掉 AllInOne；两种口径混在一处会让 list 目录只剩第一条。

## 边界

- 不改 `isImplicitCss` 的其余判据（裸 tag、类、属性、组合器链）：前导伪类只是新增一条候选，不是放宽全部未知串。
- 不改 `matches.rows` 的二维形状与 group 0 的位置（字段规则 `$n` 绑定仍按行组号）；多阶段只改「喂给下一段什么」与「产多少行」。
- `&&` 的切分不进解析层：AllInOne 的 pattern 原样保留 `&&`，解析层不负责阶段划分（否则解析产物与求值口径各存一份阶段语义）。
- 非 list 用途、且形不成伪类形态的 `:` 串（`:foo bar` 这类）改判为解析期 `UnsupportedRuleError`（此前静默 AllInOne 空）：门控不是「认不全就放过」。

## 代价

- **拒收面新增**：value 用途里以 `:` 开头的串不再一律当 AllInOne 静默空——能成伪类形态的按 CSS 读、认不出的在求值层如实报错；形不成伪类形态的（`:foo bar`）改判为解析期 `UnsupportedRuleError`（此前静默 AllInOne 空）。可受理面只增不减（`nonsense:x` 的拒收边界不动）。
- **`RULE_VERSION` 抬到 3**：`ParsedRule` / IR 的段 kind 在 value 用途上变了（allinone → css），旧缓存产物整代失效——宁可全量重算，也不把旧产物喂给新代码。
- **同源目录章数会变**：多阶段接上后同一源目录从零命中变正命中，必须以真机对照为准。主收益未在本机取证（2026-12-05）；过程读数留报告。
- **裸切不保护正则里的 `&&`**：字符类里的 `[&&]`、引号里的 `"&&"` 也会被当阶段符。这是裸切的代价；词法感知的切分会造第二语义（同一个 `&&` 在两处读法不同）。

## 被否方案

- **不门控、继续静默空**：取值侧的 `:contains(下一页)@href` 是现库真实形态；静默空把「取不到下一页」写成「没有下一页」，分页正文整段丢失且不报错——空结果冒充失败是本仓的最高罪。
- **把 `&&` 切分做成词法感知（跳过字符类 / 引号 / 正则字面量）**：AllInOne 一直在文本上裸切；本仓多一份防护会让同一串在两处读法不同，书源无从判断何时该转义。
- **value 用途保留 AllInOne、只在求值层把空结果报错**：报错面变大了却没修根因（首段本应是 CSS 选择器），且把「认不出」与「没命中」混为一谈。

锚点：`src/engine/compiler.ts` 的 `compileRulePlan`；`src/engine/rule/semantic.ts` 的 `analyze`；`src/engine/rule-lexeme.ts` 的 `isImplicitCss`；`src/engine/allinone.ts` 的 `evalAllInOne` / `stagesOf`；`src/engine/compiler.ts` 的 `RULE_VERSION`；`tests/engine/allinone.test.ts` 的「多阶段 &&」；`tests/engine/content-facet.test.ts` 的「AllInOne 用法门控」；`tests/engine/rule-parse-behavior.test.ts` 的「AllInOne 用法门控」；`tests/engine/rule-conformance/cases.ts` 的 `e-value-leading-pseudo` / `e-allinone-list-multistage`；`tests/legado-coverage/matrix.ts` 的 `a-allinone` / `a-allinone-usage-gate`；`ADR-0145`。
