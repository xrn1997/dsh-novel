# 方言边界三轴分开：来源容器与选择器方言都不进 `RuleIR`，`Dialect` 只登记规则子语言

Status: accepted

「方言」在仓内至少指三件事：书源导入的容器形态（legado 平铺 / legado 对象 / 原生对象）、规则串自己的规则子语言、选择器在求值侧的行为差异。此前它们没有被逐轴点名，容易被读成同一个维度，从而把 `RuleIR` 撑出一个它并不承担的字段。现在把三轴拆开：来源容器与选择器方言都不进 IR；`Dialect` 单值 `'legado-text'` 只做规则子语言 provenance。理由：IR 是**规则串**的镜像，容器差异在导入期折成同一字段集，选择器差异落在求值结果与读数行，两者都不属于规则串的文法。

## 决定

1. **三轴各有主人**：
   - **来源容器**：书源 JSON 的容器形态（legado 平铺 / legado 对象（`ruleSearch`、`ruleBookInfo`…）/ 原生对象）。主人是导入期——`services/sources/rule-fields.ts` 的 `RULE_FIELD_SPECS` / `DIALECT_MAP` / `NATIVE_MAP` 与 `services/sources/normalize.ts` 的 `normalizeSource` / `flattenDialect` / `isNativeSource`。容器差异在这里被折平成同一 `NormalizedRules` 字段集。
   - **规则子语言**：规则串自身的词法/文法。当前只有 `legado-text`，住 `engine/rule/ir.ts` 的 `Dialect`。
   - **选择器方言**：选择器在求值侧的行为差异（大小写折叠不敏感的选择器行为；本仓 `~=` 按正则（矩阵 `a-css-attr-regex`），不是 CSS 标准的词表包含；常规选择器走 CSS/cheerio、jsoup 扩展另登记——这类差异只进矩阵、不进 IR）。主人是求值器与矩阵行，不进 IR。
2. **`RuleIR.dialect` 单值只做规则子语言 provenance**：`Dialect = 'legado-text'`，语义是「这条规则串属于唯一的现役规则子语言」。`lower` 不把它投影进 `ParsedRule`（对外产物没有这一维）；编译缓存键里的方言维由它承担（`engine/compiler.ts` 的 `DIALECT`）。extended 的 IR 同带此值，**不新增方言值**。
3. **来源容器不进 IR**：同一规则串在不同容器里由导入期折成同一模型字段后语义相同；把容器塞进 IR 会让同一语义长出两个编译产物与两个缓存键，而 `lower` 还得把它丢掉。容器语义只能靠导入期字段投影承载。
4. **选择器方言不进 IR**：选择器差异不在规则串文本里，是「这条规则在某个选择器实现上读出什么」的结果口径；它由矩阵行登记（`a-css-case-insensitive-match` / `a-css-attr-regex` / `a-css-jsoup-text-pseudos` 等），不为它加 IR 维度。
5. **重开条件**：出现**第二种规则子语言**真正进 IR（独立的规则串文法作为一类输入）时，才新增 `Dialect` 值；容器或选择器差异不触发加值。

## 边界

- 不改导入期字段表与展平实现（`RULE_FIELD_SPECS` / `normalizeSource`）；本决定只写归属，不动行为。
- 不为选择器方言改 `engine/css.ts`：「大小写不敏感匹配」只在审计出现真零命中时才重开，裁决住矩阵行（`a-css-case-insensitive-match`），不在这里预先造 IR 维度。
- `Dialect` 不是「格式名」的同义词：导入面术语「方言」指容器形态，IR 这一维读作「规则子语言」；同词两义是本决定的代价，收窄命名留到导入面独立类型时。
- 不为容器差异预留 `dialect` 枚举值，也不为选择器差异预留字段。

## 代价

- 「方言」在导入面与 IR 面各指一件事：读者必须看主语；两义合流时（例如讨论「方言要不要进缓存键」）要指明是哪一轴。
- 容器差异只能靠导入期字段投影：若某容器的语义无法投影（例如容器自带不同的隐式终端），只能在导入期显式补一条映射；IR 不会为它留下第二维度。
- 选择器差异只能靠矩阵行与真零命中审计：没有 IR 维意味着同一规则串的编译产物不随选择器实现变化——这保住了缓存，但也让选择器差异永远不能被「重编译」修好。
- 单值 `Dialect` 眼下只是一个未来接缝：没有第二种规则子语言时，它的唯一作用是让缓存键与 IR 投影在类型上有出处。

## 被否方案

- **把来源容器塞进 `RuleIR.dialect` 做多值**：同一规则串会在键与产物上分叉，而语义其实相同；`lower` 还得把它丢掉，等于加了一个不消费的维度，还会把「同一规则语义」拆成两份等价判据。
- **把选择器方言也做成 IR 维度**：IR 是规则串的镜像，选择器行为不在串里；加维度会让「同一串的产物」依赖求值器版本，编译缓存失去意义。
- **现在就把 `Dialect` 扩成 `'legado-text' | 'native' | 'rss'`**：没有第二种规则子语言进 IR 的真实需求；预留值会被当成已支持，变成不消费的枚举。
- **在 `ParsedRule` 上补一个方言字段**：对外产物是求值面的输入，方言/文法模式是前端内部信息；投影进去等于把内部维度泄漏给所有消费方，并与 `ADR-0145` 的 lowering 口径冲突。
- **原生对象方言进 IR**：把容器结构搬进 IR，让原生对象的容器差异也在 IR 里成维度；这会与「来源容器不进 IR」相反，同一容器语义在导入期与 IR 各长一份，`lower` 还得把它丢掉。这是对早先猜想的反驳。

锚点：`src/engine/rule/ir.ts` 的 `Dialect` / `RuleIR.dialect` / `irOfParsed`；`src/engine/compiler.ts` 的 `DIALECT`；`src/engine/rule/lowering.ts` 的 `lower`；`src/services/sources/rule-fields.ts` 的 `RULE_FIELD_SPECS` / `DIALECT_MAP` / `NATIVE_MAP`；`src/services/sources/normalize.ts` 的 `normalizeSource` / `flattenDialect` / `isNativeSource`；`tests/engine/rule-ir-mirror.test.ts` 的「RuleIR 投影键集 ≡ ParsedRule，IR 独有键恰为 dialect/mode/span」；`tests/services/sources/normalize.test.ts` 的「对象形态方言（legado 嵌套导出）」；`tests/legado-coverage/matrix.ts` 的 `a-css-case-insensitive-match` / `a-css-attr-regex` / `a-css-jsoup-text-pseudos`；`ADR-0044`；`ADR-0145`。
