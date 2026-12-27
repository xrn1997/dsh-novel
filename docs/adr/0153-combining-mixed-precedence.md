# 混用组合符与算符交错：compat 一律解析期拒，extended 只收 `||`/`&&` 且 `&&` 紧于 `||`

Status: accepted

一条规则链里出现第二种连接符（`||` / `&&` / `%%`）时，compat 判语义冲突、解析期拒；但组合符还会与 `@`、`##`/`###`、`{{…}}`/`@get`、`!`、`$n`、AllInOne 的 `:`、链首 `-`/`+` 交错，这些交错有的已被裁决、有的只是实现顺序的巧合。现在把 14 对边界逐对钉成一份裁决表，并给 extended 一个显式的优先级方言：compat 继续拒混用，extended 只接受 `||` 与 `&&` 且 `&&` 紧于 `||`，`%%` 两模式都不参与混用。理由：同一串的段界、尾界、保护区界与组合符结合方式必须各只有一份判据，放开混用只能由一个显式文法档承担。

## 决定

总序只有一条：**保护区先于一切，`@` 先于组合符，尾内字面不重判，AllInOne 内不解析组合符，compat 混用一律拒，extended 的优先级是本仓方言**。

1. **保护区先于一切**：`<js>…</js>`、`{{…}}`、`@put:{…}` 三类区在切分支、切段、切尾、判行组模板之前整段跳过。区内的 `||` / `&&` / `%%` / `##` / `@` 是代码或表达式内容，不是规则算符。判据住 `engine/grammar.ts` 的 `jsBlockEnd` / `jsRegionEnd` / `braceRegion` / `putRegionEnd`；解析器复用同一份区判据（列在下面 14 对里）。
2. **`@` 先于组合符**：分支先按组合符切，`@` 只是段界，不参与连接符判定；链首 `-` 反序与 list 用途的 `+` 列表入口是**链首位移前缀**，在组合符切分之前剥除，且只在链首。
3. **尾内字面不重判**：`parseTails` 按受保护区切出 `##` 尾之后，pattern 与 replacement 里的组合符、`@`、`##` 不再按规则文法解释；尾是纯文本，求值期只做正则替换。
4. **AllInOne 内不解析组合符**：list 用途下 `:` 开头的整链按 AllInOne 读，`&&` 是阶段分隔（裸切的阶段切分，见 `ADR-0149`），`||` / `%%` 不在 AllInOne 内被解释为连接符。
5. **compat 混用一律拒**：一条链只许一种连接符；换符残片同样拒，不给「先出现的算符赢」一类的宽容读法。拒收带 `facet` / `segmentIndex` / `segmentRaw`，与 `ADR-0001` 的解析期拒同口径。
6. **extended 只接受 `||` 与 `&&`，`&&` 紧于 `||`（同符左结合）**：这是**本仓方言**，不采用「首算符族切分」的旧式做法；`%%` 不进优先级表。
7. **`%%` 两模式都不与其它符混用**：zip 的驱动长度是首个参与分支，与短路、并集的结合顺序不可交换；没有真实样本支持把它纳入优先级表。

14 对裁决逐对如下：

| 对 | 裁决 |
| --- | --- |
| `@` × <code>&#124;&#124;</code> / `&&` / `%%` / `##` | `@` 不是连接符：先按组合符切支，`@` 再在支内切段；保护区里的 `@` 不切。`parseTails` 先圈出 `##` 之后的 pattern/replacement，尾前的 `@` 才在支内成段界；尾内 `@` 是字面，保护区内同不切。 |
| <code>&#124;&#124;</code> × `&&` | compat 解析期拒；extended 下 `&&` 紧于 <code>&#124;&#124;</code>、左结合。现库真实混用样本只落在这一对（读数与矩阵行 `a-combining-mixed` 同家）。 |
| <code>&#124;&#124;</code> × `%%` | compat 解析期拒；extended 不把 `%%` 纳入优先级，仍拒。 |
| `&&` × `%%` | 同上：`%%` 两模式都不与另符混用。 |
| `##` × `###` | 两者都在组合符之前由 `parseTails` 切：`###` 只作尾末 OnlyOne 标志（先剥尾一个 `#` 再配对），不另成替换步。 |
| `##` × js | 保护区先于尾切：受保护区内的 `##` 是内容；`选择器##尾` 后跟 js 块时，js 块并进尾还是另成片段属 piece-level 尾，不在此裁（见矩阵行 `a-js-block-after-tail`）。 |
| `!` × 位置索引 | `!` 是排除标记，只挂在段的位置后缀与方括号后缀上，不是连接符；与连接符同级不可混用。 |
| `$n` × 组合符 / 尾 | `$n` 在替换串内是正则分组引用；只有行组模板（AllInOne 行 / `matches` 行）里才按行组取值；它不参与组合符或尾的切分判定。 |
| `{{}}` / `@get` × 组合符 / 尾 | 模板区是受保护区，区内组合符与 `##` 是表达式内容；模板态下纯文本段按字面、`@` 不切段（矩阵行 `a-template-plain-segments`）。 |
| AllInOne `:` × `&&` / <code>&#124;&#124;</code> | `:` 是整链短路（只属 list 用途）；`&&` 是 AllInOne 内的阶段分隔，<code>&#124;&#124;</code> / `%%` 不解释为连接符。 |
| `-` / `+` × 组合符 | 链首 `-` / `+` 是位移前缀，先于组合符剥除且只在链首；支内的 `-` / `+` 是普通选择器文本。 |

## 边界

- 不实现 extended 文法本身：本决定只钉裁决与优先级，extended 的解析/IR/求值落地由 `ADR-0157` 与 `ADR-0158` 承接，缺省路径触达不到。
- 不改 compat 的拒收集、错误类与段级定位，也不改 `ParsedRule` / `RuleIR` 形状。
- 不改 `%%` 的 zip 语义，也不把它并入优先级表。
- 不裁片级尾的求值顺序（`##` 尾之后的 js 块归属，另篇 `ADR-0156`）与 `##`/`###` 尾的配对形态（另篇 `ADR-0155`）。
- 不在 ADR 里复述读数：混用与尾的现量住矩阵行 `a-combining-mixed` / `a-js-block-after-tail` / `a-replace-tail-single-pair`。

## 代价

- compat 下混用仍拒：现库真实混用样本只能继续被拒收或走 extended，缺省路径拿不到它们。
- extended 的优先级是本仓自造的方言：同一串在不同结合策略下的优先级不同，没有共同基准可对拍；证据只能来自合成语料与 conformance，不能声称兼容。
- 保护区、尾、AllInOne 三处都靠「先跳过再切」的顺序：任何新增切分点必须继承同一份区域判据，否则同一串会分裂出第二语义。
- `%%` 被排除在优先级之外：它不是不可用，而是不可与其它算符组合；要组合得先证明 zip 的驱动长度语义在嵌套下仍成立。

## 被否方案

- **混用一律拒且不设 extended 档**：现库真实混用样本（全是 `a||b&&c` 型）只能被拒收；但 extended 是显式 opt-in，不会把缺省行为改坏。
- **照「首算符族切分」定优先级**：那不是本仓要兼容的行为，且与 `&&` 紧于 `||` 不同轴；只抄结合方式会造出第三种读法，兼容票面应连同其错误面与边界一起兼容。
- **让 `%%` 进优先级表**：zip 的驱动长度取首个参与分支，与短路/并集的结合顺序不对易；没有真实样本支持，收进来只会把不可解释的形态伪装成已支持。
- **把片级尾与尾配对形态一起在本篇裁掉**：那是另一件决定，牵动求值单元与产物形状；混在混用 ADR 里会让一篇回答两个问题。

锚点：`src/engine/compiler.ts` 的 `compileRulePlan`；`src/engine/rule/parser.ts` 的 `splitTopScan` / `splitElementsScan` / `PARSE_MIXED_COMBINATOR`；`src/engine/rule/constants.ts` 的 `maskRegions`；`src/engine/grammar.ts` 的 `parseTails` / `jsBlockEnd` / `jsRegionEnd` / `braceRegion` / `putRegionEnd`；`src/engine/rule/semantic.ts` 的 `analyze`；`tests/engine/rule-parse-behavior.test.ts` 的「混用算符抛 UnsupportedRuleError」「受保护区不切 ## 替换尾」「模板态：纯文本段按字面」；`tests/engine/allinone.test.ts` 的「多阶段 &&」；`tests/engine/rule-parser.test.ts`；`tests/legado-coverage/matrix.ts` 的 `a-combining-mixed` / `a-js-region-protected` / `a-template-plain-segments` / `a-js-block-after-tail` / `a-replace-tail-single-pair`；`ADR-0001`；`ADR-0149`；`ADR-0155`；`ADR-0157`；`ADR-0158`。
