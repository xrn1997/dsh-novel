import { braceRegion, jsRegionEnd, protectedRegionEnd, putRegionEnd, splitRulePieces } from '../grammar.js'
import type { Facet } from '../types.js'
import { maskRegions, TEMPLATE_MARK, XPATH_HEAD } from './constants.js'
import type { Diagnostic, Pos, Span } from './ir.js'
import type { Token, TokenKind } from './lexer.js'

/**
 * 规则 parser（书源规则编译前端的第二层）：**无损 token 流 → 无损 CST**。
 *
 * CST 是**语法树**，不是语义 IR：段 kind 判定、模式启发式与产物等价性归语义分析（`semantic.ts`）；
 * 本层只做**结构**——链体/分支/段/尾子树的边界、组合符与段界算符的落点、trivia 与全量 span。
 * 硬合同（下游语义分析与 lowering 依赖）：
 *
 * - **无损**：先序遍历的全部叶（带 `text`、无子节点者）的 `text` 顺序拼接**逐字节**等于 `tokens` 拼出的原串；
 *   叶的 span 首尾相接、无空洞无重叠，`src.slice(start.offset, end.offset) === text`。
 * - **peekable 结构**：`chain > branch > segment` 与 `rule > tail` 都是显式子树；组合符（`combinator`）、
 *   段界（`segmentSep`）、`##`（`tailSep`）、`###` 的尾 `#`（`onlyOne`）、链首位移前缀（`prefix`）、
 *   `@@` 折叠（`atLiteral`）各自有可定位的节点，语义层不必再拿字符串重扫一遍。
 * - **error 节点**（`kind:'error'`，带 `Diagnostic`）**不吞兄弟**：未闭合 `<js>` 只把它自己那 4 个字符裹成
 *   段内错误点、不切段；混用组合符只裹「从第一枚异族组合符起」的残片，前面已解析的分支仍是兄弟。
 *   语义层再按既定定位口径把 error 节点换算成 `UnsupportedRuleError`（本层不抛）。
 *   恢复点（sync 集）就是段界的自然边界：顶层 `@`、组合符、串尾——未闭合 `<js>` 不打断扫描，后续文本照
 *   普通段继续成子树；混用组合符的残片已整条规则拒收，只在链尾收口不会波及前缀兄弟。
 *
 * 上下文重建：lexer 的 `default` 模式对引号/方括号深度、XPath 头、模板态、链内联 `js:` 段一律**不感知**
 * （它们都是同一 `word`/`op` 切分里的字符）。本层从 token 流拼回原串、按规则语法重扫，
 * 于是 `a[href="x||y"]` 的 `||`、`//div[@id="x"]/a` 的 `@`、模板态下的 `@`、链内联 `js:` 段里的 `@`/`||`
 * 都不会被误判为段界/组合符。受保护区（`<js>…</js>` / `{{…}}` / `@put:{…}`）的端点判据**复用**
 * `grammar.ts` 的既有符号（不是抄第二份扫描）。
 *
 * 位移前缀口径：`-`（反序）恒剥、`+`（list 入口）也剥——CST 取**最大剥离**（按 list 用途先剥尽 `-`/`+`），
 * 并用 `prefix` 节点记下原字符与其后的 trim 空白；`usage='value'` 时不剥 `+`，由语义层从 prefix 节点还回第一 raw。
 * 本层拿不到 usage（接口只有 tokens + facet），所以这里只记事实、不做用法裁决。
 *
 * 节点 kind 名册（下游语义分析与打印消费的公开词表，改动即破坏下游）：
 *
 * | kind | 形态 | 含义 |
 * | --- | --- | --- |
 * | `rule` | 内部 | 树根；children = 前导 trivia + chain/tail/onlyOne +（片级尾时）`piece` + 尾随 trivia |
 * | `chain` | 内部 | 链体（本片第一个 `##` 之前）；children = prefix… + branch/combinator 交替 |
 * | `piece` | 内部 | 片级尾的第 2 片起：children 与单片同形（chain + tailSep/tail + 可选 onlyOne） |
 * | `prefix` | 内部 | 链首 `-`/`+` 前缀**区**（含其后 trim 空白）；叶是 `prefixChar` 与 trivia |
 * | `branch` | 内部 | 一个 `||`/`&&`/`%%` 分支；children = segment / segmentSep / 段间 trim 空片（trivia 叶） |
 * | `segment` | 内部 | 一个段；叶顺序拼接（`atLiteral` 除外）就是语义层视角的段 raw |
 * | `combinator` | 叶 | `||`/`&&`/`%%` 组合符 token（混用拒收的定位点） |
 * | `segmentSep` | 叶 | 段界 `@`（不属于任何段 raw；模板态里被剥掉的 js 标记 @ 也落在这里） |
 * | `atLiteral` | 叶 | `@@` 折叠成**一个**字面 `@`：`text` 是原文两个 `@`，语义 raw 记一个 |
 * | `tail` | 内部 | `##` 之后的一个替换尾片（pairing 由语义层按 `pairTailSlices` 语义配对） |
 * | `tailSep` | 叶 | `##` 分隔符 |
 * | `onlyOne` | 叶 | `###` 的尾 `#`（OnlyOne 标志） |
 * | `error` | 叶/内部 | 解析期错误点（带 `Diagnostic`；混用组合符时内部含残片） |
 * | `prefixChar` | 叶 | `prefix` 区里的那一个 `-`/`+` 字符 |
 * | `trivia`/`word`/`op`/`protected`/`invalid` | 叶 | 直承 lexer token 的叶（`invalid` 只在保护区整体吞掉 opener 的位置出现） |
 */

/**
 * CST 节点：`text` 只在叶上出现（叶 = 带 `text` 且 `children` 为空）；空 `branch`/`tail`/`chain` 是
 * 没有 `text` 的结构节点（它们贡献零个字符，但不是叶）。`error` 只在 error 节点上出现。
 */
export interface CstNode {
  kind: string
  span: Span
  children: CstNode[]
  text?: string
  error?: Diagnostic
}

/**
 * 混用组合符（compat 文法拒收）的诊断 code。`DIAG_CODES` 名册按此名登记、并由语义层换算成与
 * compat 定位一致的 `UnsupportedRuleError`；别在别处另立同义码。
 */
export const PARSE_MIXED_COMBINATOR = 'PARSE_MIXED_COMBINATOR'

const COMBINATOR_TOKENS = ['||', '&&', '%%'] as const
const TRIVIA = /\s/
const NO_FOLDS: ReadonlySet<number> = new Set()
const NO_ERRORS: ReadonlyMap<number, Diagnostic> = new Map()

/**
 * 组合符文法的两档（`parseCst` 的可选形参）：`compat` 照现状把换符残片裹成 error 节点；
 * `extended`（opt-in）保留原始 `branch`/`combinator` 序列，由 `extended.ts` 的 Pratt 建树。
 * 缺省 = `compat`：不传形参的调用点逐字节等于改前。
 */
export type CombinatorMode = 'compat' | 'extended'

/** 解析期共享状态：原串、行首表、token 流、facet（错误诊断用）、文法档与未闭合 `<js>` 的诊断查表。 */
interface ParseState {
  src: string
  lineStarts: number[]
  tokens: Token[]
  facet: Facet
  combinatorMode: CombinatorMode
  invalidErrors: Map<number, Diagnostic>
}

/** 规则串 → 无损 CST。`facet` 只用于 error 诊断文案（错误定位口径归语义层）；`opts` 缺省 compat。 */
export function parseCst(tokens: Token[], facet: Facet, opts?: { combinatorMode?: CombinatorMode }): CstNode {
  const src = tokens.map((token) => token.text).join('')
  const state: ParseState = {
    src,
    lineStarts: lineStartsOf(src),
    tokens,
    facet,
    combinatorMode: opts?.combinatorMode ?? 'compat',
    invalidErrors: invalidErrorsOf(tokens),
  }
  return { kind: 'rule', span: spanOf(state, 0, src.length), children: ruleChildren(state) }
}

// ── 位置与 span ───────────────────────────────────────────────────────

/** 行首偏移表：第 1 行的行首是 0，其后每个 `\n` 的下一个偏移是一行行首。 */
function lineStartsOf(src: string): number[] {
  const starts = [0]
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** offset → 行列；口径与 lexer 的 `advance` 一致（1 起、`\n` 行 +1 列归 1，其余列 +1）。 */
function posAt(state: ParseState, offset: number): Pos {
  const starts = state.lineStarts
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const start = starts[mid]
    if (start !== undefined && start <= offset) lo = mid
    else hi = mid - 1
  }
  const lineStart = starts[lo] ?? 0
  return { offset, line: lo + 1, col: offset - lineStart + 1 }
}

function spanOf(state: ParseState, start: number, end: number): Span {
  return { start: posAt(state, start), end: posAt(state, end) }
}

/** 内部节点：span 由区间给出（children 必然落在区间内，见文件的 span 覆盖合同）。 */
function internalNode(state: ParseState, kind: string, start: number, end: number, children: CstNode[]): CstNode {
  return { kind, span: spanOf(state, start, end), children }
}

/** 普通叶：`text` 就是原文切片。 */
function leafNode(state: ParseState, kind: string, start: number, end: number): CstNode {
  return { kind, span: spanOf(state, start, end), children: [], text: state.src.slice(start, end) }
}

/** error 叶：保留原文切片并挂诊断。 */
function errorLeaf(state: ParseState, start: number, end: number, error: Diagnostic): CstNode {
  return { kind: 'error', span: spanOf(state, start, end), children: [], text: state.src.slice(start, end), error }
}

/** 全串未闭合 `<js>` 诊断查表（键 = opener 的绝对起点）。 */
function invalidErrorsOf(tokens: readonly Token[]): Map<number, Diagnostic> {
  const errors = new Map<number, Diagnostic>()
  for (const token of tokens) {
    if (token.kind !== 'invalid' || token.error === undefined) continue
    errors.set(token.span.start.offset, token.error)
  }
  return errors
}

// ── 叶的切分（token 边界 / 折叠标记 / 错误点） ─────────────────────────

/** 叶的 token kind 查表：二分到第一个结束位置在 offset 之后的 token。 */
function tokenIndexAt(state: ParseState, offset: number): number {
  const tokens = state.tokens
  let lo = 0
  let hi = tokens.length - 1
  let ans = tokens.length
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const token = tokens[mid]
    if (token === undefined) break
    if (token.span.end.offset > offset) {
      ans = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return ans
}

function tokenKindAt(state: ParseState, offset: number): TokenKind {
  const index = tokenIndexAt(state, offset)
  const token = state.tokens[index]
  if (token === undefined || token.span.start.offset > offset || token.span.end.offset <= offset) {
    throw new Error(`offset ${offset} 不落在任何 token 里（CST 叶切分越界）`)
  }
  return token.kind
}

/**
 * 把 `[start, end)` 切成叶：token 边界 + `@@` 折叠标记 + 未闭合 `<js>` 错误点。
 * 区间必须按叶可切分（结构边界都落在 token/标记边界上），否则 token kind 查表会炸而不是悄悄错位。
 */
function mintLeaves(
  state: ParseState,
  start: number,
  end: number,
  foldStarts: ReadonlySet<number>,
  errorStarts: ReadonlyMap<number, Diagnostic>,
): CstNode[] {
  if (start >= end) return []
  const bounds = new Set<number>([start, end])
  for (const fold of foldStarts) {
    if (fold >= start && fold + 2 <= end) {
      bounds.add(fold)
      bounds.add(fold + 2)
    }
  }
  for (const errorStart of errorStarts.keys()) {
    if (errorStart >= start && errorStart + 4 <= end) {
      bounds.add(errorStart)
      bounds.add(errorStart + 4)
    }
  }
  // 折叠对/错误点是不可分的整块：落在其中的 token 边界不能把叶切开。
  // 标记长度固定（`@@` 折 2 字符、error 点 4 字符），故按「边界是否落在某标记内」反查标记起点即可，
  // 不在每个 token 边界上遍历全部标记——`@@` 富集串上那样是超线性的。
  const isInsideMarker = (offset: number): boolean =>
    foldStarts.has(offset - 1) ||
    errorStarts.has(offset - 1) ||
    errorStarts.has(offset - 2) ||
    errorStarts.has(offset - 3)
  let index = tokenIndexAt(state, start)
  while (index < state.tokens.length) {
    const token = state.tokens[index]
    if (token === undefined) break
    const tokenStart = token.span.start.offset
    const tokenEnd = token.span.end.offset
    if (tokenStart >= end) break
    if (tokenStart > start && !isInsideMarker(tokenStart)) bounds.add(tokenStart)
    if (tokenEnd < end && !isInsideMarker(tokenEnd)) bounds.add(tokenEnd)
    if (tokenEnd >= end) break
    index++
  }
  const sorted = [...bounds].sort((a, b) => a - b)
  const out: CstNode[] = []
  for (let k = 0; k + 1 < sorted.length; k++) {
    const from = sorted[k]
    const to = sorted[k + 1]
    if (from === undefined || to === undefined || from >= to) continue
    if (foldStarts.has(from) && to === from + 2) {
      out.push(leafNode(state, 'atLiteral', from, to))
      continue
    }
    const diagnostic = errorStarts.get(from)
    if (diagnostic !== undefined && to === from + 4) {
      out.push(errorLeaf(state, from, to, diagnostic))
      continue
    }
    out.push(leafNode(state, tokenKindAt(state, from), from, to))
  }
  return out
}

/** 无标记区的叶切分（trivia 片、`##` 尾片、prefix 区尾随空白）。 */
function rawLeaves(state: ParseState, start: number, end: number): CstNode[] {
  return mintLeaves(state, start, end, NO_FOLDS, NO_ERRORS)
}

// ── rule 层：trim + `##` 尾子树 ───────────────────────────────────────

/** 树根 children：前导 trivia + 链体/尾子树 + 尾随 trivia（legacy 先对整串 `trim()`，故 body 是 trim 区间）。 */
function ruleChildren(state: ParseState): CstNode[] {
  const { src, tokens } = state
  if (src.length === 0) return []
  let first = -1
  let last = -1
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === undefined || token.kind === 'trivia') continue
    if (first === -1) first = i
    last = i
  }
  if (first === -1) return rawLeaves(state, 0, src.length)
  const firstToken = tokens[first]
  const lastToken = tokens[last]
  if (firstToken === undefined || lastToken === undefined) return rawLeaves(state, 0, src.length)
  const bodyStart = firstToken.span.start.offset
  const bodyEnd = lastToken.span.end.offset
  const children: CstNode[] = []
  children.push(...rawLeaves(state, 0, bodyStart))
  children.push(...bodyChildren(state, bodyStart, bodyEnd))
  children.push(...rawLeaves(state, bodyEnd, src.length))
  return children
}

/**
 * trim 后的 body → 子树。
 *
 * **单片**（规则里首个 `##` 之后没有 JS 区）：`chain` 节点 + 兄弟 `tailSep`/`tail` 子树，逐字节等于改前。
 * **片级尾**（`grammar.splitRulePieces` 切出 ≥2 片）：首片仍是根级 `chain` + 兄弟 `tail`（不改既有 roster），
 * 第 2 片起各裹一个 `piece` 节点；`<js>` 块与 `@js:` 段各自成片，其后文本另起一片（以 js 结果为种子）。
 * 片间/片缘空白落 root 级 trivia（片文本按 `parseTails` 先 trim 再切尾，空白不属于任何尾段 raw）。
 *
 * `##` 切分照现状 `parseTails` 语义：先判尾部 `###`（OnlyOne：先记标志、把尾 `#` 排除出扫描串），
 * 再在**受保护区之外**切 `##`；尾片按出现序逐片成 `tail` 子树（含空片——pairing 与「奇数残项」的
 * 位置事实由语义层按 `parseTails` 规则消费，parser 不替它配对）。
 */
function bodyChildren(state: ParseState, bodyStart: number, bodyEnd: number): CstNode[] {
  const body = state.src.slice(bodyStart, bodyEnd)
  const split = splitRulePieces(body)
  if (split.pieces.length <= 1) return pieceChildren(state, bodyStart, bodyEnd)
  const children: CstNode[] = []
  const lastIndex = split.pieces.length - 1
  let offset = bodyStart
  for (let index = 0; index <= lastIndex; index++) {
    const pieceLength = split.pieces[index]?.length ?? 0
    const rawEnd = index === lastIndex ? bodyEnd : offset + pieceLength
    const start = index === 0 ? offset : trimLeadingTrivia(state.src, offset, rawEnd)
    const end = index === lastIndex ? rawEnd : trimTrailingTrivia(state.src, start, rawEnd)
    if (start > offset) children.push(...rawLeaves(state, offset, start))
    if (index === 0) {
      children.push(...pieceChildren(state, start, end))
    } else if (start < end) {
      children.push(internalNode(state, 'piece', start, end, pieceChildren(state, start, end)))
    }
    if (end < rawEnd) children.push(...rawLeaves(state, end, rawEnd))
    offset = rawEnd
  }
  return children
}

/** 片首空白（与 `parseTails` 的先 trim 同口径）：它不进该片任何段 raw，改由 root 级 trivia 承载保住无损。 */
function trimLeadingTrivia(src: string, start: number, end: number): number {
  let i = start
  while (i < end && TRIVIA.test(src.charAt(i))) i++
  return i
}

/** 片尾空白（与 `parseTails` 的先 trim 同口径）：它不进该片任何尾段 raw，改由 root 级 trivia 承载保住无损。 */
function trimTrailingTrivia(src: string, start: number, end: number): number {
  let i = end
  while (i > start && TRIVIA.test(src.charAt(i - 1))) i--
  return i
}

/** 单片子树：`chain` + (`tailSep` + `tail`)… + (`onlyOne`)。片级尾的每一片也用它（第 2 片起外面再裹 `piece`）。 */
function pieceChildren(state: ParseState, bodyStart: number, bodyEnd: number): CstNode[] {
  const { src } = state
  const onlyOne = bodyEnd - bodyStart >= 3 && src.slice(bodyEnd - 3, bodyEnd) === '###'
  const scanEnd = onlyOne ? bodyEnd - 1 : bodyEnd
  const cuts = tailCuts(src.slice(bodyStart, scanEnd))
  const chainEnd = cuts.length === 0 ? scanEnd : bodyStart + (cuts[0] ?? 0)
  const children: CstNode[] = [chainNode(state, bodyStart, chainEnd)]
  for (let k = 0; k < cuts.length; k++) {
    const cut = bodyStart + (cuts[k] ?? 0)
    const next = k + 1 < cuts.length ? bodyStart + (cuts[k + 1] ?? 0) : scanEnd
    children.push(leafNode(state, 'tailSep', cut, cut + 2))
    children.push(internalNode(state, 'tail', cut + 2, next, rawLeaves(state, cut + 2, next)))
  }
  if (onlyOne) children.push(leafNode(state, 'onlyOne', bodyEnd - 1, bodyEnd))
  return children
}

/**
 * `parseTails` 的 `##` 扫描（返回 `##` 的局部起点）：跳过 `<js>…</js>` 块、`@put:{…}` 值区、`{{…}}` 区。
 * 与现状同序：只跳块形态（`jsBlockEnd`）——`@js:` 内联段里的 `##` 仍是规则级替换尾。
 */
function tailCuts(s: string): number[] {
  const cuts: number[] = []
  let scan = 0
  while (scan < s.length) {
    const region = protectedRegionEnd(s, scan)
    if (region !== null) {
      scan = region.end
      continue
    }
    if (s.startsWith('##', scan)) {
      cuts.push(scan)
      scan += 2
      continue
    }
    scan++
  }
  return cuts
}

// ── chain 层：位移前缀 + 组合符切分 ───────────────────────────────────

interface PrefixPlan {
  nodes: CstNode[]
  restStart: number
}

/** 链首位移前缀（`-` 恒剥、`+` 按最大剥离也剥）：各成一个 `prefix` 区节点，返回链体 rest 的起点。 */
function prefixPlan(state: ParseState, start: number, end: number): PrefixPlan {
  const nodes: CstNode[] = []
  let p = start
  if (p < end && state.src.charAt(p) === '-') {
    const after = skipTrivia(state.src, p + 1, end)
    nodes.push(prefixNode(state, p, after))
    p = after
  }
  if (p < end && state.src.charAt(p) === '+') {
    const after = skipTrivia(state.src, p + 1, end)
    nodes.push(prefixNode(state, p, after))
    p = after
  }
  return { nodes, restStart: p }
}

/** 一个 prefix 区：`-`/`+` 那一格 + 其后属于 trim 的空白（语义层还原 value 用法首 raw 时要用到）。 */
function prefixNode(state: ParseState, start: number, end: number): CstNode {
  const children: CstNode[] = [leafNode(state, 'prefixChar', start, start + 1), ...rawLeaves(state, start + 1, end)]
  return internalNode(state, 'prefix', start, end, children)
}

/** 跳过 `\s`（与 legacy `trimStart` 同口径）。 */
function skipTrivia(src: string, from: number, limit: number): number {
  let i = from
  while (i < limit && TRIVIA.test(src.charAt(i))) i++
  return i
}

/**
 * 链体节点：prefix 区 + `branch`/`combinator` 交替；按旧前端入口的分支语义切分（引号/括号深度、三类受保护区
 * 与链内联 `js:` 都不切）。compat 下混用组合符族时把「从第一枚异族组合符起」的残片裹成一个 error 节点；
 * extended（opt-in）**不裹**——原始节点序列交给 `extended.ts` 的 Pratt 建树，语法冲突由 extended 前端按
 * 自己的错误面处理（`%%` 与链首位移前缀在那一侧点名拒）。
 */
function chainNode(state: ParseState, start: number, end: number): CstNode {
  const plan = prefixPlan(state, start, end)
  const children: CstNode[] = [...plan.nodes]
  const parts = splitTopScan(state.src.slice(plan.restStart, end))
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k]
    if (part === undefined) continue
    if (k > 0) {
      const previous = parts[k - 1]
      const combStart = plan.restStart + (previous === undefined ? part.start - 2 : previous.end)
      const combEnd = plan.restStart + part.start
      children.push(leafNode(state, 'combinator', combStart, combEnd))
    }
    const branchStart = plan.restStart + part.start
    const branchEnd = plan.restStart + part.end
    children.push(branchNode(state, branchStart, branchEnd))
  }
  if (state.combinatorMode === 'compat') wrapMixedCombinators(state, children)
  return internalNode(state, 'chain', start, end, children)
}

interface TopPart {
  /** 相对链体 rest 的局部区间。 */
  start: number
  end: number
}

/**
 * 旧前端入口分支切分的等价扫描：从左到右按 `||`/`&&`/`%%` 切（算符不嵌套）。
 * 三种受保护区整体跳过；引号（含反引号与 `\` 转义）与方括号/圆括号深度内的算符是字面；
 * 链内联 `js:` 段（段首起算）吃到串尾——区内 `||` 是 JS 运算。
 */
function splitTopScan(s: string): TopPart[] {
  const parts: TopPart[] = []
  let start = 0
  let depth = 0
  let quote = ''
  let i = 0
  while (i < s.length) {
    const jsEnd = jsRegionEnd(s, i)
    if (jsEnd !== null) {
      i = jsEnd
      continue
    }
    const putEnd = putRegionEnd(s, i)
    if (putEnd !== null) {
      i = putEnd
      continue
    }
    const brace = braceRegion(s, i)
    if (brace !== null) {
      i = brace.end
      continue
    }
    const ch = s.charAt(i)
    if (quote !== '') {
      if (ch === '\\' && i + 1 < s.length) {
        i += 2
        continue
      }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (ch === '[' || ch === '(') {
      depth++
      i++
      continue
    }
    if (ch === ']' || ch === ')') {
      if (depth > 0) depth--
      i++
      continue
    }
    if (depth === 0) {
      const token = combinatorAt(s, i)
      if (token !== null) {
        parts.push({ start, end: i })
        start = i + token.length
        i = start
        continue
      }
    }
    i++
  }
  parts.push({ start, end: s.length })
  return parts
}

/** `||`/`&&`/`%%` 的最长匹配（与旧前端入口的 `COMBINATOR_TOKENS` 同序）。 */
function combinatorAt(s: string, i: number): string | null {
  for (const candidate of COMBINATOR_TOKENS) {
    if (s.startsWith(candidate, i)) return candidate
  }
  return null
}

/** 混用组合符族（compat 文法拒收）：从第一枚异族组合符起到链尾裹成一个 error 节点，前缀兄弟保留。 */
function wrapMixedCombinators(state: ParseState, children: CstNode[]): void {
  let firstFamily: string | null = null
  let badIndex = -1
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child === undefined || child.kind !== 'combinator') continue
    const family = child.text
    if (family === undefined) throw new Error('parser：combinator 节点缺 text（CST 合同被破坏）')
    if (firstFamily === null) {
      firstFamily = family
      continue
    }
    if (family !== firstFamily) {
      badIndex = i
      break
    }
  }
  if (badIndex === -1) return
  const fragment = children.splice(badIndex)
  const first = fragment[0]
  const last = fragment[fragment.length - 1]
  if (first === undefined || last === undefined) return
  const start = first.span.start.offset
  const end = last.span.end.offset
  const span = spanOf(state, start, end)
  const error: Diagnostic = {
    severity: 'error',
    code: PARSE_MIXED_COMBINATOR,
    message: `[${state.facet}] 一条规则混用了多个连接符（|| / && / %%）`,
    span,
  }
  children.push({ kind: 'error', span, children: fragment, error })
}

// ── branch 层：`@` 段界与段内上下文 ──────────────────────────────────

/** 一个分支：`@` 段界切成若干 `segment`，段界与 trim 空片留在 branch 级。 */
function branchNode(state: ParseState, start: number, end: number): CstNode {
  if (start >= end) return internalNode(state, 'branch', start, end, [])
  const text = state.src.slice(start, end)
  const errorStarts = new Map<number, Diagnostic>()
  const pieces = splitElementsScan(state, text, start, errorStarts)
  const children: CstNode[] = []
  for (const piece of pieces) {
    if (piece.kind === 'segment') {
      const folds = new Set(piece.folds)
      children.push(
        internalNode(
          state,
          'segment',
          piece.start,
          piece.end,
          mintLeaves(state, piece.start, piece.end, folds, errorStarts),
        ),
      )
      continue
    }
    if (piece.kind === 'sep') {
      children.push(leafNode(state, 'segmentSep', piece.start, piece.end))
      continue
    }
    children.push(...rawLeaves(state, piece.start, piece.end))
  }
  return internalNode(state, 'branch', start, end, children)
}

interface ElementPiece {
  kind: 'segment' | 'sep' | 'trivia'
  /** 绝对偏移。 */
  start: number
  end: number
  /** 该段内 `@@` 折叠对的绝对起点（只有 segment 会带）。 */
  folds: number[]
}

/**
 * 旧前端入口段切分的等价扫描（branch 文本 → 段片）。逐字符重建 lexer 看不到的上下文：
 *
 * - **受保护区**：`<js>…</js>` 块与 `put:{…}` 值区整体成段并强制断段（模板态下先剥掉紧邻的 `@` 标记）；
 *   `{{…}}` 区整段留在当前段；链内联 `js:`/`@js:` 吃到分支尾。
 * - **模板态**（受保护区之外出现 `@get:{` 或字面 `{{`）：`@` 是字面字符，不切段。
 * - **XPath 头**（`@XPath:`/`//`/`.//`/`/`）：谓词 `[@id]` 与属性步 `/@href` 的 `@` 是字面；裸 `@` 终端才切段。
 * - **引号/方括号深度**：深度内/引号内的 `@` 是字面；深度 0 的 `@@` 折成一个字面 `@`（`atLiteral` 标记）。
 * - **未闭合 `<js>`**：legacy 不在此切段（整串照字面收进当前段），只把 opener 记为 error 点（有 lexer 诊断时）。
 */
function splitElementsScan(
  state: ParseState,
  text: string,
  base: number,
  errorStarts: Map<number, Diagnostic>,
): ElementPiece[] {
  const pieces: ElementPiece[] = []
  const template = TEMPLATE_MARK.test(maskRegions(text))
  let xpathPending = XPATH_HEAD.test(text)
  let depth = 0
  let quote = ''
  let i = 0
  let curStart = -1
  let curEnd = -1
  let curLast = ''
  let folds: number[] = []

  const resetCur = (): void => {
    curStart = -1
    curEnd = -1
    curLast = ''
    folds = []
  }
  const pushPiece = (kind: ElementPiece['kind'], from: number, to: number, localFolds: number[]): void => {
    pieces.push({ kind, start: base + from, end: base + to, folds: localFolds.map((fold) => base + fold) })
  }
  const appendChar = (index: number): void => {
    if (curStart < 0) curStart = index
    curEnd = index + 1
    curLast = text.charAt(index)
  }
  const flushCur = (): void => {
    if (curStart < 0 || curStart >= curEnd) {
      resetCur()
      return
    }
    const raw = renderElement(text, curStart, curEnd, folds)
    if (raw.trim() === '') {
      // 旧前端入口段切分末尾的 trim 过滤会丢掉纯空白段；CST 把它降成 branch 级 trivia 保住字符（lossless）
      pushPiece('trivia', curStart, curEnd, [])
    } else {
      pushPiece('segment', curStart, curEnd, folds)
    }
    resetCur()
  }
  /** js 块 / put 值区：先断当前段，区整体成段；模板态且紧邻 `@` 时把那个 `@` 剥出当前段。 */
  const takeRegion = (from: number, to: number): void => {
    let dropped = -1
    if (template && curLast === '@' && curStart >= 0) {
      dropped = curEnd - 1
      curEnd -= 1
    }
    flushCur()
    if (dropped >= 0) pushPiece('sep', dropped, dropped + 1, [])
    curStart = from
    curEnd = to
    curLast = text.charAt(to - 1)
    folds = []
    if (template || (to < text.length && text.charAt(to) !== '@')) flushCur()
    i = to
  }

  while (i < text.length) {
    const jsEnd = jsRegionEnd(text, i)
    if (jsEnd !== null) {
      takeRegion(i, jsEnd)
      continue
    }
    const putEnd = putRegionEnd(text, i)
    if (putEnd !== null) {
      takeRegion(i, putEnd)
      continue
    }
    const brace = braceRegion(text, i)
    if (brace !== null) {
      if (curStart < 0) curStart = i
      curEnd = brace.end
      curLast = text.charAt(brace.end - 1)
      i = brace.end
      continue
    }
    const ch = text.charAt(i)
    if (ch === '<' && text.slice(i, i + 4).toLowerCase() === '<js>') {
      // 已闭合的块已在 jsRegionEnd 分支被整段取走；走到这里只可能是未闭合 opener（legacy 不切段）
      const diagnostic = state.invalidErrors.get(base + i)
      if (diagnostic !== undefined) errorStarts.set(base + i, diagnostic)
    }
    if (ch === '@') {
      if (template) {
        appendChar(i)
        i++
        continue
      }
      if (depth > 0 || quote !== '') {
        appendChar(i)
        i++
        continue
      }
      if (text.charAt(i + 1) === '@') {
        if (curStart < 0) curStart = i
        folds.push(i)
        curEnd = i + 2
        curLast = '@'
        i += 2
        continue
      }
      if (xpathPending && !(i > 0 && text.charAt(i - 1) !== '/')) {
        appendChar(i)
        i++
        continue
      }
      flushCur()
      pushPiece('sep', i, i + 1, [])
      xpathPending = false
      i++
      continue
    }
    if (quote !== '') {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '[' || ch === '(') {
      depth++
    } else if (ch === ']' || ch === ')') {
      depth--
    }
    appendChar(i)
    i++
  }
  flushCur()
  return pieces
}

/** 段的语义文本（`@@` 折叠对按一个 `@` 渲染）——只服务 trim 判空与模板态「末尾是 @」判定。 */
function renderElement(text: string, start: number, end: number, folds: readonly number[]): string {
  if (folds.length === 0) return text.slice(start, end)
  let out = ''
  let cursor = start
  for (const fold of folds) {
    out += `${text.slice(cursor, fold)}@`
    cursor = fold + 2
  }
  return out + text.slice(cursor, end)
}
