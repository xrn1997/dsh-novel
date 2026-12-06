import { braceRegion, jsBlockEnd, putRegionEnd } from '../grammar.js'
import type { Diagnostic, Pos, Span } from './ir.js'

/**
 * 规则词法（书源规则编译前端的入口）：`rule` 串 → **无损 token 流**。
 *
 * 本模块只做切分，不做语义：段界、替换尾配对、引号/括号上下文判据归 parser，
 * 段 kind 判定归语义分析（`semantic.ts`）。无损前置是本层对下游的硬合同：
 *
 * - 所有 token 的 `text` 顺序拼接 **逐字节** 等于原串（trivia 也保留成 token，不丢空白/换行）；
 * - `token.span` 是半开字符区间 `[start.offset, end.offset)`，相邻 token 首尾相接、无空洞无重叠，
 *   且 `rule.slice(start.offset, end.offset) === text`；`line`/`col` 1 起、`\n` 换行。
 *
 * 词法模式（island grammar）只四门：
 *
 * | 模式 | 谁进 | 区内文本 |
 * | --- | --- | --- |
 * | `default` | 其余全部 | 按本文件规则切 trivia / op / word |
 * | `js-block` | `<js>…</js>`（含大小写变体） | 对规则文法不透明，整段原样交沙箱 |
 * | `brace` | `{{…}}` | 表达式文本，交 literal 子解析器（`grammar.splitVarExpr`） |
 * | `put` | `put:{…}`（段界 `@` 之后起算，见下） | 值内规则文本，不算符、不切尾 |
 *
 * 三类保护区各产 **一个原子 protected token**：区内 `##` / `||` / `@` 一律不产 op、不被撕开。
 * 组合符与顶层 `@` 只在 `default` 模式识别。
 *
 * 区判据**复用** `grammar.ts` 的既有符号（`jsBlockEnd` / `braceRegion` / `putRegionEnd`），本层不写
 * 第二份端点扫描；`@put:{…}` 的 `@` 是段界从而单独成 op，保护区从 `putRegionEnd` 起算的 `put:` 起
 * ——与旧前端入口的段切分「先切 `@` 段界、再整体跳过 put 区」同序，故 protected token 文本是
 * `put:{…}`（不含 `@`）。
 *
 * 平衡扫描：未闭合的 `<js>` 产 `kind:'invalid'` 的 opener token（带 `error` 诊断），**不抛错、不吞后续**
 * ——恢复点只落在 opener 这一格，后面的文本照常按 default 词法切（parser 据此造 error 节点、`semantic.ts`
 * 换算成带段级定位的 `UnsupportedRuleError`）。未闭合的 `{{` / `put:{` 不是错误：与现状
 * 一样按字面文本处理（区内算符因此仍可能成 op），不在这里替 parser 猜。
 */

/** 词法模式：四门，见文件头表格。 */
export type LexMode = 'default' | 'js-block' | 'brace' | 'put'

/** token 种类：trivia（空白/换行）、protected（保护区原子段）、op（组合符/`@`/`#`）、word（其余文本）、invalid。 */
export type TokenKind = 'trivia' | 'protected' | 'op' | 'word' | 'invalid'

/** 一个无损 token。 */
export interface Token {
  kind: TokenKind
  /** 原文切片；全部 token 顺序拼接 = 原规则串。 */
  text: string
  /** 字符级区间（半开）；file 键真缺席（内存规则串无来源文件）。 */
  span: Span
  /** 本 token 开始处的词法模式；protected token 记它所在的岛模式。 */
  mode: LexMode
  /** `kind:'invalid'` 时附带的诊断（目前只有未闭合 `<js>` 一种）；其余 token 真缺席该键。 */
  error?: Diagnostic
}

/** 未闭合 `<js>` 块的诊断 code（`diagnostics.ts` 的名册按此名登记，别另立同义码）。 */
export const LEX_UNCLOSED_JS_BLOCK = 'LEX_UNCLOSED_JS_BLOCK'

/** 空白/换行判据：`\s`（含 `\t` `\n` `\r`、全角空格等）——trivia 的唯一边界。 */
const TRIVIA = /\s/

/** 保护区探测结果：已闭合的岛（带由 grammar 符号给出的终点）或未闭合的 `<js>` 起点。 */
interface Island {
  mode: LexMode
  end: number
}

interface UnclosedJs {
  unclosedJs: true
}

type IslandProbe = Island | UnclosedJs

/**
 * 在 i 处探测保护区起点。三类判据全部取自 `grammar.ts`（值 import，方向 rule → engine 属引擎内向下），
 * 本函数据此确定「这里是哪种岛、终点在哪」。
 */
function probeIsland(rule: string, i: number): IslandProbe | null {
  const jsEnd = jsBlockEnd(rule, i)
  if (jsEnd !== null) return { mode: 'js-block', end: jsEnd }
  const brace = braceRegion(rule, i)
  if (brace !== null) return { mode: 'brace', end: brace.end }
  // `putRegionEnd` 的段首判据内含「前一字符是 `@` 且再前一字符不是 `@`」（`@@` 是字面 @），
  // 且只在串首/`@` 之后起算；这里只做便宜的发起门，不重写那条判据。
  const ch = rule.charAt(i)
  if ((ch === 'p' || ch === 'P') && (i === 0 || rule.charAt(i - 1) === '@')) {
    const putEnd = putRegionEnd(rule, i)
    if (putEnd !== null) return { mode: 'put', end: putEnd }
  }
  // `jsBlockEnd` 只回答「已闭合块的终点」，无法区分「不是块」与「块缺结束标记」。起点这 4 个字符
  // 用同一字面做定宽门即可：过门而 jsBlockEnd 为 null ⇒ 缺的正是结束标记（诊断用）。
  if (rule.slice(i, i + 4).toLowerCase() === '<js>') return { unclosedJs: true }
  return null
}

/** default 模式下的 op 识别（最长匹配；`@@` 是两个 `@` op，`###` 是 `##` + 一个 `#`）。 */
function opAt(rule: string, i: number): string | null {
  if (rule.startsWith('||', i)) return '||'
  if (rule.startsWith('&&', i)) return '&&'
  if (rule.startsWith('%%', i)) return '%%'
  if (rule.startsWith('##', i)) return '##'
  if (rule.charAt(i) === '#') return '#'
  if (rule.charAt(i) === '@') return '@'
  return null
}

/** word 的右边界：下一个 trivia / op / 保护区起点 / 未闭合 `<js>` 起点。 */
function isWordBoundary(rule: string, i: number): boolean {
  const ch = rule.charAt(i)
  if (TRIVIA.test(ch)) return true
  if (ch === '#' || ch === '@') return true
  // 单字符 `|` / `&` / `%` 不是 op，留在词里；成对才是组合符
  if ((ch === '|' || ch === '&' || ch === '%') && rule.charAt(i + 1) === ch) return true
  if (ch === '<') return rule.slice(i, i + 4).toLowerCase() === '<js>'
  if (ch === '{') return braceRegion(rule, i) !== null
  return false
}

/** 当前词法模式（栈顶）：本文件里「当前在哪门词法里」的唯一读取点。 */
function currentMode(modes: readonly LexMode[]): LexMode {
  return modes[modes.length - 1] ?? 'default'
}

/** 行/列推进：offset 按 UTF-16 码元累加；`\n` 行 +1、列归 1，其余字符列 +1。 */
function advance(from: Pos, text: string): Pos {
  let line = from.line
  let col = from.col
  for (let k = 0; k < text.length; k++) {
    if (text.charCodeAt(k) === 10) {
      line++
      col = 1
    } else {
      col++
    }
  }
  return { offset: from.offset + text.length, line, col }
}

/** 产出 token 并返回它的终点位置；`error` 缺席时真不写 `error` 键（`exactOptionalPropertyTypes`）。 */
function emit(
  tokens: Token[],
  kind: TokenKind,
  text: string,
  start: Pos,
  mode: LexMode,
  error?: Diagnostic,
): Pos {
  const end = advance(start, text)
  const token: Token = {
    kind,
    text,
    span: { start, end },
    mode,
    ...(error === undefined ? {} : { error }),
  }
  tokens.push(token)
  return end
}

/** 未闭合 `<js>` 的 error token：文本只覆盖 opener 这 4 个字符（不吞后续）。 */
function emitUnclosedJs(tokens: Token[], rule: string, i: number, start: Pos): Pos {
  const text = rule.slice(i, i + 4)
  const end = advance(start, text)
  const error: Diagnostic = {
    severity: 'error',
    code: LEX_UNCLOSED_JS_BLOCK,
    message: '<js> 块未闭合：规则串在遇到配对的 </js> 之前就结束了',
    span: { start, end },
  }
  return emit(tokens, 'invalid', text, start, 'default', error)
}

/** 单趟扫描：`rule` → token 流（无损）。 */
export function lex(rule: string): Token[] {
  const tokens: Token[] = []
  const modes: LexMode[] = ['default']
  let pos: Pos = { offset: 0, line: 1, col: 1 }
  let i = 0
  while (i < rule.length) {
    const ch = rule.charAt(i)

    // trivia：空白/换行保留成 token（lossless 前置；Printer 从 token 重放原文）
    if (TRIVIA.test(ch)) {
      let j = i + 1
      while (j < rule.length && TRIVIA.test(rule.charAt(j))) j++
      pos = emit(tokens, 'trivia', rule.slice(i, j), pos, 'default')
      i = j
      continue
    }

    const probe = probeIsland(rule, i)
    if (probe !== null) {
      if ('unclosedJs' in probe) {
        pos = emitUnclosedJs(tokens, rule, i, pos)
        i += 4
        continue
      }
      // 模式栈：入栈记下岛模式 → 整段切片成一个原子 protected token → 出栈。token 的 mode 取自
      // 栈顶（当前词法模式只有这一处读取点），故区内 `##`/`||`/`@` 不会产 op；保护区对规则文法
      // 不透明、也不互相嵌套，栈深恒 1——保留栈是照 island grammar 的口径给「当前模式」留唯一落点。
      modes.push(probe.mode)
      const text = rule.slice(i, probe.end)
      pos = emit(tokens, 'protected', text, pos, currentMode(modes))
      modes.pop()
      i = probe.end
      continue
    }

    const op = opAt(rule, i)
    if (op !== null) {
      pos = emit(tokens, 'op', op, pos, 'default')
      i += op.length
      continue
    }

    // word：首字符无条件收下（i 处已不是 trivia/op/岛起点），向右吃到下一个边界
    let j = i + 1
    while (j < rule.length && !isWordBoundary(rule, j)) j++
    pos = emit(tokens, 'word', rule.slice(i, j), pos, 'default')
    i = j
  }
  return tokens
}
