import type { DiagnosticSeverity } from './ir.js'

/**
 * 诊断 code 名册（基线**只减不增**）——诊断 taxonomy 的唯一登记处。
 *
 * `radius` 是「这个 code 的失败半径」三档，对齐现状服务层失败半径（`services/bridge.ts`，判据仍住那里，
 * 本处只做诊断侧的登记，不改 bridge）：
 *
 * - `field-drop`：辅助字段读不出来就留空、书目照收（`metaFieldOf` 的 catch→null）；
 * - `throw`：核心字段（name/author/bookUrl）读不出来裸抛穿透（再由调用方决定条目隔离/整次失败）；
 * - `entry-skip`：逐条目求值时单条坏只跳过该条（`hitsOfContexts` 的条目隔离）。
 *
 * 本名册**不重复** bridge 的判据，只把「该 code 落到哪一档」登记下来；求值/服务侧照旧按它自己的主语执行。
 *
 * ## 启发式归属（模式判定收单点）
 *
 * `analyze` 产出的段 kind 判定/模式判定只有一个收单点：`semantic.ts` 的 `analyze`。它 import 复用唯一词素单点，不抄第二份逻辑：
 *
 * - **隐式 CSS 回落**：`rule-lexeme.ts` 的 `isCssWordChain`（semantic 值 import）；
 * - **子规则用途**：`compiler.ts` 的 `usageOfChain`（`analyze` 只吃调用方的
 *   `usage`，用途判据只有一个主人）。
 *
 * **整条 JSON 模式**不算解析期启发式：`mode.ts` 的 `isJsonRule` 要页面上下文（`ctx.json`/`ctx.html`），
 * `analyze` 只吃调用方 `modeHint`。名册因此没有「整条 JSON 模式」的 code——它本来就不是解析期判定。
 *
 * ## 拒收为什么不进名册
 *
 * 不可恢复的语法错误（无法识别的段类型 / 内联 js 段缺 `</js>` / 位置索引与 `!` 排除并存 / 混用组合符）
 * 在 compat 下仍按现状**抛** `UnsupportedRuleError`（宁炸不猜），不产诊断对象；名册只登记两类
 * 「能在 CST error 节点 / analyze 诊断数组里观察到」的 code：
 *
 * - `LEX_UNCLOSED_JS_BLOCK`：词法层（`lexer.ts`）的未闭合 `<js>`；可被字面段容忍时 analyze 返回它并带
 *   `error-node` recovery（只是留痕、不参与求值），落到段首形态则在 analyze 换算成「缺少 `</js>`」拒收。
 * - `PARSE_MIXED_COMBINATOR`：parser 的混用组合符 error 节点；analyze 换算成带段级定位的
 *   `UnsupportedRuleError` 拒收，不产诊断对象。
 *
 * `SEM_*` 是 analyze 侧启发式判定的留痕 code（severity 恒 `info`）：诊断只记录「这条规则靠哪条启发式读的」，
 * 不改变求值结果（error 节点之外不新增恢复路径）。
 *
 * `EXT_*` 是 extended opt-in 前端的延迟拒收 code：解析期只产 error 节点（不进 analyze 的诊断数组），
 * 求值期由 extended 求值树按需抛——登记它是为了让 error 叶有稳定具名 code，名册不按 code 分派就无从校验。
 */
export const DIAG_CODES: Record<
  string,
  { severity: DiagnosticSeverity; radius: 'field-drop' | 'entry-skip' | 'throw' }
> = {
  // ── 词法/语法层（code 本体由 lexer.ts / parser.ts 定义，本处只登记半径）──
  LEX_UNCLOSED_JS_BLOCK: { severity: 'error', radius: 'throw' },
  PARSE_MIXED_COMBINATOR: { severity: 'error', radius: 'throw' },
  // extended 延迟错误叶（`||` 非最左操作数）：解析期收成 error 节点，只在被求值到的那支抛。
  EXT_UNSUPPORTED_BRANCH: { severity: 'error', radius: 'throw' },
  // ── 语义层启发式（analyze 逐段判定时留痕；判定口径见 semantic.ts 的同名注释）──
  // 隐式 CSS 回落：无选择器特征的串交 css-select（判据主干 = rule-lexeme.ts isCssWordChain + 属性/词链特征）。
  SEM_IMPLICIT_CSS: { severity: 'info', radius: 'field-drop' },
  // value 用途链尾裸词按 HTML 属性名读（用法决定语义；用途判据主人 = compiler.ts usageOfChain）。
  SEM_ATTR_TERMINAL: { severity: 'info', radius: 'field-drop' },
  // 隐式 JSONPath（`.[…]` / `[*]` / `[?(…)]` 形态，未写 `$`/`json:` 前缀）。
  SEM_IMPLICIT_JSONPATH: { severity: 'info', radius: 'field-drop' },
  // 模板态分支（受保护区之外出现 `{{…}}` / `@get:{…}`，`@` 是字面、整支按字面/插值产出）。
  SEM_TEMPLATE_BRANCH: { severity: 'info', radius: 'field-drop' },
  // AllInOne 行模板支（支文本含 `$n`）：值按当前行绑定（`$0` = 整段），半径按条目隔离。
  SEM_REGEX_ROW: { severity: 'info', radius: 'entry-skip' },
}
