# `###` OnlyOne 维持本仓建模、`##` 尾仍两两配对；第 4 段 replaceFirst 只登记不实现

Status: accepted

本仓把 `##` 尾读成「可多步、两两配对」的净化链，`###` 是 OnlyOne（先截取首个匹配、再在其内替换）；legado 单对 replaceFirst 约定只认一对 `##`、第 4 段是 replaceFirst 开关、第 5 段起忽略。现在维持本仓建模：两两配对仍是唯一配对，`###` 保持显式的 OnlyOne 标志，第 4 段 replaceFirst 只登记、不实现。理由：改配对视同重定两套现有语义（`###` 与导入期多步承载），而现库没有 replaceFirst 的真实样本；把期望改成单对开关形态不是修复。

## 决定

1. **两两配对仍是唯一配对**：`parseTails` 切出的尾段按出现序两两成 `pattern` / `replacement`，末尾奇数残项非空时按「只有 pattern、替换为空串」收编。没有 replaceFirst 模式，也没有第 4 段开关这一读法。
2. **`###` OnlyOne 维持本仓建模**：尾末三字符 `###` 只置 OnlyOne 标志（先剥尾一个 `#` 再配对），求值时先截取首个匹配、再在其内做替换。它是本仓对「只替换一处」的显式表示，与第 4 段 replaceFirst 不是同一形态——**不把一对 `##` 冒充 OnlyOne，也不把 `###` 解释成 replaceFirst 的同义词**。
3. **第 4 段 replaceFirst 只登记**：导入期与解析期都不解释第 4 段为 replaceFirst；它按普通尾段参与两两配对。矩阵行 `a-replace-tail-single-pair` 记口径与重开条件，本决定不预判收口方向。
4. **重开条件**：出现「第 4 段即 replaceFirst 开关」语义的真实规则或真实源，且收益大于同时重定 `###` OnlyOne 与导入期多步承载的成本。

## 边界

- 不动 `parseTails` / `appendTail` 的配对与 round-trip 自校验，也不动求值侧 `applyReplaces` 的 OnlyOne 分支。
- 不改导入期把 `ruleContent.replaceRegex` 折进 `##` 尾的多步承载（矩阵行 `c-content-replace-regex-stage`）。
- 不把尾切分搬进求值层：尾在解析期单点切完，求值期只见 `ReplaceStep`。
- 不覆盖「`##` 尾之后跟 js 块」的片归属：那是 piece-level 尾的另一件决定（矩阵行 `a-js-block-after-tail` / `a-replace-tail-trailing-js`）。

## 代价

- 与单对 replaceFirst 约定不同轴：同样写 `##` 的规则在两种读法下成不同步数；`###` 是本仓独有形态。矩阵行必须长期解释这条差异，读者不能拿外部文档直接推断本仓行为。
- 多步两两配对意味着「只写一对 `##`」在本仓读成一步、不产生歧义；但若真出现 replaceFirst 源，现有配对会把第 4 段当替换串吃掉。
- 保持 OnlyOne 的显式建模让「多步替换」与「只替换一处」有两种尾形；一旦收口，两种尾形要一起重定，不能只改一处。

## 被否方案

- **改成单对 `##` + 第 4 段 replaceFirst**：要同时重定 `###` OnlyOne 与导入期多步承载，还会把现库可用的多步尾读丢；现库没有 replaceFirst 真实样本，改期望冒充修复。
- **只加 replaceFirst 而不动 OnlyOne**：同一「只替换一处」会有两种写法、两套语义，同一串在两处读法不同，违反一份判据。
- **把 `###` 直接解释成第 4 段 replaceFirst**：形态不同（尾标记 vs 第 4 段串），且会改变现有多步尾与 `###` 尾的解析，属于有损翻案。
- **把多步承载挪出导入期、改由求值末梢承担**：那会牵动 `##` 尾的承载与矩阵另一行，属另一件决定；本决定只钉现存建模与重开条件。

锚点：`src/engine/grammar.ts` 的 `parseTails` / `appendTail`；`src/engine/replace.ts` 的 `applyReplaces`；`src/engine/evaluator.ts` 的 `jsTail`；`src/engine/types.ts` 的 `ReplaceStep`；`tests/engine/replace.test.ts` 的「OnlyOne 先截取首个匹配、再在该匹配内替换」「循环替换」；`tests/engine/rule-parse-behavior.test.ts`；`tests/legado-coverage/matrix.ts` 的 `a-replace-tail` / `a-replace-only-one` / `a-replace-tail-single-pair` / `c-content-replace-regex-stage`；`ADR-0001`。
