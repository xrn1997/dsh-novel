import { UnsupportedRuleError } from '../errors.js'
import { isXPathForm } from '../grammar.js'
import { isLiteralForm } from '../literal.js'
import { normalizeJsonPath } from '../jsonpath.js'
import {
  ATTR_NAME_RE,
  HTML_TAGS,
  KNOWN_MODES,
  isCssWordChain,
  isImplicitCss,
  splitBracketSuffix,
  splitExclude,
  splitIndexSuffix,
} from '../rule-lexeme.js'
import { GROUP_TOKEN } from '../regex-row.js'
import type { ExcludeSpec, Facet, IndexSpec, ParsedRule, RuleUsage } from '../types.js'
import { maskRegions, TEMPLATE_MARK } from './constants.js'
import { DIAG_CODES } from './diagnostics.js'
import type { BranchIR, Diagnostic, Pos, ReplaceIR, RuleIR, RulePieceIR, SegmentIR, Span } from './ir.js'
import { indexIr } from './ir.js'
import { childOfKindIn, leafTextOf, leavesOf, prefixCharOf, tailsOf, textOfCst } from './cst.js'
import { lex } from './lexer.js'
import { PARSE_MIXED_COMBINATOR, parseCst } from './parser.js'
import type { CstNode } from './parser.js'

/**
 * 语义分析（书源规则编译前端第三层）：**CST → IR**，模式/段 kind 判定的唯一收单点。
 *
 * parser 只给结构事实（链/分支/段/尾/前缀/error 节点）；本层把段判成十种 `SegmentIR`、把 `##` 尾按
 * `grammar.parseTails` 语义配对、把 `-`/`+` 前缀换算成 `reverse` 与「value 用途还回 `+`」、把 error 节点
 * 换算成与旧前端入口逐条同 name/facet/segmentIndex/segmentRaw 的 `UnsupportedRuleError`。
 *
 * 判据来源与复用边界：
 *
 * - **跨模块启发式 import 复用，不抄第二份**：隐式 CSS 回落的词链判据取 `rule-lexeme.ts` 的
 *   `isCssWordChain`（段切分词素单点，`HEURISTIC_SYMBOLS` 登记同一符号）；子规则用途判据住在
 *   `compiler.ts` 的 `usageOfChain`（`analyze` 的 `usage` 由调用方声明，本层不重判；用途判据只有一个主人）。
 * - **整条 JSON 模式不在此判定**：`mode.ts` 的 `isJsonRule` 需要页面上下文（`ctx.json`/`ctx.html`），
 *   解析期拿不到；`analyze` 只吃调用方 `modeHint`（`mode === 'json'` 时整支当一条 JSONPath）。
 * - **段 kind 判定**：白名单/属性终端/隐式 CSS/模板态的段分类判定统一收口在本层；新增语法只改这里。
 *
 * 错误恢复：error 节点**只留痕、不直接求值**——能在字面语义下继续的（如字面段里的
 * 未闭合 `<js>`）产 `Diagnostic`（带 `error-node` recovery）并返回 IR；不可恢复的语法错抛 `UnsupportedRuleError`。
 *
 * span 口径：branch/segment 一律用 CST 的真实字符区间（含 `file` 缺席、行/列与 lexer 同口径）；
 * 根的 span 用 CST 根区间（offset 覆盖整串；单行规则即 `wholeSpan`）。lowering 与等价测试分别比对含 span 与去 span 投影。
 */

/**
 * 启发式符号归属表：模式判定用到的**可复用旧启发式**，值为 import 进来的同一个函数对象（不是复制品）。
 * 下游/审查可据此断言「用途判据、词链判据只有一个主人」，避免长成第二份逻辑。
 */
export const HEURISTIC_SYMBOLS = {
  /** 隐式 CSS 回落的「词.词」链判据（主人 `rule-lexeme.ts`；本层只消费同一函数对象）。 */
  implicitCss: isCssWordChain,
} as const

// ── 词素单点（段判据与常量由 `rule-lexeme.ts` 持有，本层只消费）─────────────

/** 纯符号提示：`+` 前缀还原用的守卫字符（前后各一个，只用于借 parser 重切段，不进入任何 raw）。 */
const GUARD_HEAD = 'x'
const GUARD_TAIL = 'y'

// ── 分析入口 ──────────────────────────────────────────────────────────

/**
 * 一片的 IR 字段（`RulePieceIR` 去掉 span）。
 */
interface PieceBody {
  branches: BranchIR[]
  combinator: ParsedRule['combinator']
  reverse: boolean
  replaces: ReplaceIR[]
  onlyOne: boolean
}

/**
 * CST → IR。`facet`/`usage` 由调用方声明（用途判据的主人仍是 `compiler.usageOfChain`，解析期只声明）；
 * `mode='json'` 时每支整支当一条 JSONPath（旧前端入口的 JSON 分支口径）。拒收抛 `UnsupportedRuleError`
 * （name/facet/segmentIndex/segmentRaw/message 与旧前端入口逐条同）。
 *
 * 片级尾（parser 按 `grammar.splitRulePieces` 把第 2 片起裹成 `piece` 节点）：**逐片**跑同一套段分类，
 * 根上的 `branches`/combinator/reverse/replaces/onlyOne 取**首片**、`pieces` 逐片投影。单片（无 `piece`
 * 节点）走同一口但不产 `pieces`，产物与改前逐字节同。
 */
export function analyze(
  cst: CstNode,
  facet: Facet,
  usage: RuleUsage,
  mode?: 'json',
): { ir: RuleIR; diagnostics: Diagnostic[] } {
  const src = srcInfoOf(cst)
  const pieceNodes = cst.children.filter((child) => child.kind === 'piece')
  if (pieceNodes.length === 0) {
    const { body, diagnostics } = analyzePieceBody(src, cst.children, facet, usage, 0, mode)
    return { ir: { ...body, usage, dialect: 'legado-text', mode: 'compat', span: cst.span }, diagnostics }
  }
  // 首片仍是根级 `chain` + 兄弟 `tail` 节点（不改既有节点 roster）；第 2 片起由 `piece` 包装。
  const headChildren = cst.children.filter((child) => child.kind !== 'piece')
  const firstPiece = pieceNodes[0]
  if (firstPiece === undefined) throw new Error('CST 的 piece 节点集合为空（parser 合同被破坏）')
  const head = analyzePieceBody(src, headChildren, facet, usage, 0, mode)
  const headSpan = spanOfOffsets(src, cst.span.start.offset, firstPiece.span.start.offset)
  const pieces: RulePieceIR[] = [{ ...head.body, span: headSpan }]
  const diagnostics: Diagnostic[] = [...head.diagnostics]
  // 段号跨片连续（与旧前端入口的同一份累计口径）：第 n 片的 `counter` 从前一片收口值起。
  let counter = head.counter
  for (const node of pieceNodes) {
    const analyzed = analyzePieceBody(src, node.children, facet, usage, counter, mode)
    counter = analyzed.counter
    pieces.push({ ...analyzed.body, span: node.span })
    diagnostics.push(...analyzed.diagnostics)
  }
  return {
    ir: {
      branches: head.body.branches,
      combinator: head.body.combinator,
      usage,
      reverse: head.body.reverse,
      replaces: head.body.replaces,
      onlyOne: head.body.onlyOne,
      dialect: 'legado-text',
      mode: 'compat',
      span: cst.span,
      pieces,
    },
    diagnostics,
  }
}

/**
 * 单支分类（extended 前端的逐叶入口）：吃一个 CST `branch` 子树，产 `BranchIR`。
 *
 * 与 `analyze` 的差别只有「无共享可变状态」：每次调用新建分类上下文（`counter` 从 0 起、
 * `template` 由本支自算），故 span/segmentIndex 只以本支为坐标系，不继承同片前支的计数器。
 * extended 的 `||` 非最左操作数要能单独留成延迟错误叶，故这里把它抠成可独立调用的纯函数；
 * compat 的 `analyze` 仍按旧口径跨支累加 `counter`（产物逐字节不变）。
 *
 * 拒收与 compat 同口径抛 `UnsupportedRuleError`（由本支上下文算 name/facet/segmentIndex/segmentRaw）；
 * 启发式诊断只留痕、不进返回值（extended IR 不携带诊断数组）。零段空支返回空 `BranchIR`
 * ——extended 的**片根**要保住空链片（独立净化尾 / js 片之后的 `##tail` 片），不能像 compat 那样丢支；
 * 组合树**内部**的空操作数由 `extended.parseOperandOf` 按 v1 子集解析期拒收（不在这里区分，避免第二份判据）。
 */
export function analyzeBranchNode(branch: CstNode, facet: Facet, usage: RuleUsage): BranchIR {
  const ctx: ClassifyCtx = { facet, usage, counter: 0, template: false, diagnostics: [] }
  const view: BranchView = { text: textOfCst(branch), span: branch.span, elements: elementsOf(branch) }
  const built = compatBranchOf(ctx, view)
  return built ?? { segments: [], raws: [], span: branch.span }
}

/**
 * 一片（或单片规则的全部）CST 子树 → 片体：尾配对 → 前缀 → AllInOne / 剥空短路 → 分支视图 → 段分类。
 * 旧 `analyze` 的单片语义逐行搬来；片级尾只是对同一函数逐次调用（首片拿根级兄弟，其余拿 `piece` 子节点）。
 *
 * `counterStart` 是前序片已消费的段数：`analyze` 逐片把它传进来再取返回的收口值，段号因此**跨片连续**
 * （片内仍按既有口径跨支累加）。
 */
function analyzePieceBody(
  src: SrcInfo,
  children: readonly CstNode[],
  facet: Facet,
  usage: RuleUsage,
  counterStart: number,
  mode?: 'json',
): { body: PieceBody; diagnostics: Diagnostic[]; counter: number } {
  const { replaces, onlyOne } = tailsOf(children)
  const chain = childOfKindIn(children, 'chain')
  const prefixes = chain === null ? [] : chain.children.filter((child) => child.kind === 'prefix')
  const firstPrefix = prefixes[0]
  const reverse = firstPrefix !== undefined && prefixCharOf(firstPrefix) === '-'
  const rest = restPlanOf(src, chain, prefixes, usage)
  const base = { reverse, replaces, onlyOne }

  // ① 剥完尾/前缀后仍以 `:` 开头 → 整链一条 AllInOne 正则段（旧前端入口的同一短路，先于混用检测）。
  // **只属 list 用途**（判据见 `ADR-0149`，与旧前端入口逐行同构）：value 用途的 `:伪类(…)` 是选择器语法。
  if (usage === 'list' && rest.text.startsWith(':')) {
    const span = spanOfOffsets(src, rest.startOffset, rest.endOffset)
    const segment: SegmentIR = { kind: 'allinone', pattern: rest.text.slice(1), flags: '', span }
    // AllInOne 的语义就是「整条原文当 pattern」：其中的混用组合符不参与规则级结构，旧前端也受理。
    // 该 error 节点只说明「parser 曾看到混用」，不能当成本条规则的拒收码留给下游（radius=throw 会误记）。
    const diagnostics = errorNodeDiagnostics(children).filter(
      (diagnostic) => diagnostic.code !== PARSE_MIXED_COMBINATOR,
    )
    return {
      body: { ...base, branches: [{ segments: [segment], raws: [rest.text], span }], combinator: 'first' },
      diagnostics,
      counter: counterStart,
    }
  }

  // ② 剥空（独立净化形态）：零分支；替换尾/OnlyOne 照旧（旧前端入口的第二短路）
  if (rest.text === '') {
    return {
      body: { ...base, branches: [], combinator: 'first' },
      diagnostics: errorNodeDiagnostics(children),
      counter: counterStart,
    }
  }

  // ③/④ 分支视图（混用组合符在该步换算成拒收；`+` 的 value 用途要按还原后的文本重切段）
  if (chain === null) throw new Error('非空 rest 却没有链体节点（CST 合同被破坏）')
  const view = chainViewOf(src, chain, rest, facet, reverse)
  const ctx: ClassifyCtx = { facet, usage, counter: counterStart, template: false, diagnostics: [] }
  const branches: BranchIR[] = []
  for (const branch of view.branches) {
    if (mode === 'json') {
      const jsonBranch = jsonBranchOf(branch)
      if (jsonBranch !== null) branches.push(jsonBranch)
      continue
    }
    const built = compatBranchOf(ctx, branch)
    if (built !== null) branches.push(built)
  }
  // error 节点（未闭合 `<js>` 等）只留痕：旧口径没拒收就带诊断返回，不参与求值
  for (const diagnostic of errorNodeDiagnostics(children)) ctx.diagnostics.push(diagnostic)
  return {
    body: { ...base, branches, combinator: view.combinator },
    diagnostics: ctx.diagnostics,
    counter: ctx.counter,
  }
}

// ── 源串与位置 ────────────────────────────────────────────────────────

interface SrcInfo {
  text: string
  lineStarts: number[]
}

/** 树根叶顺序拼接 = 原规则串（CST 无损合同）；行首表供 `+` 前缀还原后的位置换算。 */
function srcInfoOf(cst: CstNode): SrcInfo {
  const text = textOfCst(cst)
  const lineStarts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1)
  }
  return { text, lineStarts }
}

/** offset → 行列（与 lexer 的推进同口径：1 起、`\n` 行 +1 列归 1）。 */
function posAt(src: SrcInfo, offset: number): Pos {
  const starts = src.lineStarts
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

function spanOfOffsets(src: SrcInfo, start: number, end: number): Span {
  return { start: posAt(src, start), end: posAt(src, end) }
}

// ── CST 取叶与节点 ───────────────────────────────────────────────────

/** 段语义 raw：`atLiteral` 折叠成一个字面 `@`，其余叶按原文——与旧前端入口的元素 raw 同口径。 */
function segmentRawOf(segment: CstNode): string {
  return leavesOf(segment)
    .map((leaf) => (leaf.kind === 'atLiteral' ? '@' : leafTextOf(leaf)))
    .join('')
}

function childOfKind(node: CstNode, kind: string): CstNode | null {
  for (const child of node.children) if (child.kind === kind) return child
  return null
}

// ── 位移前缀与 rest 文本 ─────────────────────────────────────────────

interface RestPlan {
  /** 剥掉按 usage 该剥的前缀后的链体文本（value 用途的 `+` 留在文本里，供还原）。 */
  text: string
  /** 该文本在规则串里的区间。 */
  startOffset: number
  endOffset: number
  /** value 用途下 `+` 前缀的起点（非 null ⇒ 需要按还原后的文本重切分支/段）；否则 null。 */
  plusStart: number | null
}

/**
 * 前缀 → rest 文本：`-` 恒剥（反序）；`+` 只在 list 用途剥。CST 取**最大剥离**，故 value 用途的 `+`
 * 需由 `plusStart` 标出并把还原后的整段文本交给重切路径——这样 `+//…` 的 XPath 头、`+@css:` 的段界
 * 都按旧口径（剥前缀前的真实文本）重判。
 */
function restPlanOf(src: SrcInfo, chain: CstNode | null, prefixes: readonly CstNode[], usage: RuleUsage): RestPlan {
  if (chain === null) return { text: '', startOffset: 0, endOffset: 0, plusStart: null }
  const chainStart = chain.span.start.offset
  const chainEnd = chain.span.end.offset
  if (usage === 'list') {
    const last = prefixes[prefixes.length - 1]
    const start = last === undefined ? chainStart : last.span.end.offset
    return { text: src.text.slice(start, chainEnd), startOffset: start, endOffset: chainEnd, plusStart: null }
  }
  const first = prefixes[0]
  if (first === undefined) {
    return { text: src.text.slice(chainStart, chainEnd), startOffset: chainStart, endOffset: chainEnd, plusStart: null }
  }
  if (prefixCharOf(first) === '-') {
    const second = prefixes[1]
    if (second !== undefined) {
      const start = second.span.start.offset
      return { text: src.text.slice(start, chainEnd), startOffset: start, endOffset: chainEnd, plusStart: start }
    }
    return {
      text: src.text.slice(first.span.end.offset, chainEnd),
      startOffset: first.span.end.offset,
      endOffset: chainEnd,
      plusStart: null,
    }
  }
  return {
    text: src.text.slice(first.span.start.offset, chainEnd),
    startOffset: first.span.start.offset,
    endOffset: chainEnd,
    plusStart: first.span.start.offset,
  }
}

// ── 分支视图（普通路径与 `+` 还原路径）────────────────────────────────

interface Element {
  raw: string
  span: Span
}
interface BranchView {
  text: string
  span: Span
  elements: Element[]
}
interface ChainView {
  branches: BranchView[]
  combinator: ParsedRule['combinator']
  reverse: boolean
}

/** 分支视图：普通路径直接取 CST 分支/段；`+` 还原路径借 parser 对还原文本重切。 */
function chainViewOf(src: SrcInfo, chain: CstNode, rest: RestPlan, facet: Facet, reverse: boolean): ChainView {
  if (rest.plusStart !== null) return plusRestoredView(src, rest.plusStart, rest.endOffset, facet, reverse)
  throwIfMixedCombinators(chain, facet, src.text)
  const branches: BranchView[] = []
  for (const child of chain.children) {
    if (child.kind !== 'branch') continue
    branches.push({ text: textOfCst(child), span: child.span, elements: elementsOf(child) })
  }
  return { branches, combinator: combinatorOf(chain, facet, src.text), reverse }
}

/** 一个分支里的元素（旧前端入口过滤后的元素）：段节点按出现序；分支级 trivia 是被丢的空白元素。 */
function elementsOf(branch: CstNode): Element[] {
  const out: Element[] = []
  for (const child of branch.children) {
    if (child.kind !== 'segment') continue
    const raw = segmentRawOf(child)
    if (raw.trim() === '') continue
    out.push({ raw, span: child.span })
  }
  return out
}

/**
 * value 用途的 `+` 前缀还原：CST 已按 list 口径剥掉 `+`，但旧口径 value 用途不剥——把从 `+` 起的
 * 原文交回 parser 重切分支/段。守卫字符（首尾各一个普通词字符）只防 root 的 trim/前缀误判，重切后
 * 从首段剥头、从末段剥尾；span 逐偏移映射回原串（`+` 与原段的相对上下文因此按**还原后文本**重判，
 * 例：`+//div[1]/@href` 的 `/@href` 在这里断段，而 `//…` 形态不断）。
 */
function plusRestoredView(
  src: SrcInfo,
  plusStart: number,
  chainEnd: number,
  facet: Facet,
  reverse: boolean,
): ChainView {
  const restored = src.text.slice(plusStart, chainEnd)
  const guarded = GUARD_HEAD + restored + GUARD_TAIL
  const synthetic = parseCst(lex(guarded), 'rule')
  const syntheticChain = childOfKind(synthetic, 'chain')
  if (syntheticChain === null) throw new Error('`+` 前缀还原：合成串解析没有链体（CST 合同被破坏）')
  if (syntheticChain.span.start.offset !== 0 || syntheticChain.span.end.offset !== guarded.length) {
    throw new Error('`+` 前缀还原：守卫字符没能挡住 root 的 trim/前缀剥离（CST 合同被破坏）')
  }
  throwIfMixedCombinators(syntheticChain, facet, src.text)
  const branches: BranchView[] = []
  for (const child of syntheticChain.children) {
    if (child.kind !== 'branch') continue
    let text = textOfCst(child)
    if (child.span.start.offset === 0) text = text.slice(1)
    if (child.span.end.offset === guarded.length) text = text.slice(0, -1)
    const elements: Element[] = []
    for (const segment of child.children) {
      if (segment.kind !== 'segment') continue
      let raw = segmentRawOf(segment)
      if (segment.span.start.offset === 0) raw = raw.slice(1)
      if (segment.span.end.offset === guarded.length) raw = raw.slice(0, -1)
      if (raw.trim() === '') continue
      elements.push({ raw, span: relocatedSpan(src, segment.span, plusStart, chainEnd, guarded.length) })
    }
    branches.push({ text, span: relocatedSpan(src, child.span, plusStart, chainEnd, guarded.length), elements })
  }
  return { branches, combinator: combinatorOf(syntheticChain, facet, src.text), reverse }
}

/** 合成串坐标 → 原串坐标：守卫头占一格，守卫尾映射到链体终点。 */
function relocatedSpan(src: SrcInfo, span: Span, plusStart: number, chainEnd: number, guardedLength: number): Span {
  const startOffset = span.start.offset === 0 ? plusStart : plusStart + span.start.offset - 1
  const endOffset = span.end.offset === guardedLength ? chainEnd : plusStart + span.end.offset - 1
  return { start: posAt(src, startOffset), end: posAt(src, endOffset) }
}

/** 混用组合符（compat 拒收）：CST 把它裹成 error 节点；换算成与旧前端入口同 loc 的抛错。 */
function throwIfMixedCombinators(chain: CstNode, facet: Facet, segmentRaw: string): void {
  for (const child of chain.children) {
    const error = child.error
    if (child.kind !== 'error' || error === undefined || error.code !== PARSE_MIXED_COMBINATOR) continue
    throw new UnsupportedRuleError('一条规则混用了多个连接符（|| / && / %%）', { facet, segmentIndex: 0, segmentRaw })
  }
}

/** 组合符族 → IR 的 `combinator`（全链同一族；混用已在上一步拒收）。 */
function combinatorOf(chain: CstNode, facet: Facet, segmentRaw: string): ParsedRule['combinator'] {
  let family: string | null = null
  for (const child of chain.children) {
    if (child.kind !== 'combinator' || child.text === undefined) continue
    if (family === null) {
      family = child.text
      continue
    }
    if (family !== child.text) {
      throw new UnsupportedRuleError('一条规则混用了多个连接符（|| / && / %%）', { facet, segmentIndex: 0, segmentRaw })
    }
  }
  if (family === null) return 'first'
  if (family === '||') return 'first'
  if (family === '&&') return 'and'
  if (family === '%%') return 'zip'
  throw new Error(`未知组合符 ${JSON.stringify(family)}（CST 合同被破坏）`)
}

// ── 分支 → BranchIR ─────────────────────────────────────────────────

interface ClassifyCtx {
  facet: Facet
  usage: RuleUsage
  /** 全规则连续段号（与旧 `ParseCtx.counter` 同口径：跨分支累加）。 */
  counter: number
  /** 当前分支是否模板态（受保护区之外的插值标记）。 */
  template: boolean
  diagnostics: Diagnostic[]
}

/** JSON 模式分支：整支一条 JSONPath（raws 留原文；显式 `@json:`/`json:` 前缀剥掉再归一）。 */
function jsonBranchOf(branch: BranchView): BranchIR | null {
  const raw = branch.text.trim().replace(/^@?json:/i, '')
  if (raw === '') return null
  return {
    segments: [{ kind: 'jsonpath', path: normalizeJsonPath(raw), span: branch.span }],
    raws: [branch.text],
    span: branch.span,
  }
}

/** compat 分支：AllInOne 行模板判定 → 模板态 → 逐元素段分类。空支照旧吞掉（零段分支丢弃）。 */
function compatBranchOf(ctx: ClassifyCtx, branch: BranchView): BranchIR | null {
  const hasMark = GROUP_TOKEN.test(branch.text) || TEMPLATE_MARK.test(branch.text)
  const marked = hasMark ? maskRegions(branch.text) : branch.text
  if (hasMark && GROUP_TOKEN.test(marked)) {
    report(
      ctx,
      'SEM_REGEX_ROW',
      branch.span,
      `[${ctx.facet}] 支文本含 $n 行组引用，按 AllInOne 行模板整支收（不再按段语法切分）`,
    )
    return {
      segments: [{ kind: 'regexRow', raw: branch.text.trim(), span: branch.span }],
      raws: [branch.text],
      span: branch.span,
    }
  }
  ctx.template = hasMark && TEMPLATE_MARK.test(marked)
  if (branch.elements.length === 0) return null
  if (ctx.template) {
    report(
      ctx,
      'SEM_TEMPLATE_BRANCH',
      branch.span,
      `[${ctx.facet}] 受保护区之外的插值标记把整支按模板态读（@ 是字面，段按字面产出）`,
    )
  }

  // `@put` 不产出新值：其前一个非 put 段才是取值链尾；再跳过尾随 js 段，供取值终端识别
  let lastNonPutIdx = -1
  let lastValueIdx = -1
  for (const [index, element] of branch.elements.entries()) {
    const trimmed = element.raw.trim()
    const normalized = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
    if (/^put:/i.test(normalized)) continue
    lastNonPutIdx = index
    if (!/^(?:js:|<js>)/i.test(normalized)) lastValueIdx = index
  }

  const segments: SegmentIR[] = []
  const raws: string[] = []
  for (const [index, element] of branch.elements.entries()) {
    const isLast = index === lastNonPutIdx
    const isBeforeJs = index === lastValueIdx && !isLast
    segments.push(classifySegment(element, ctx, isLast, isBeforeJs))
    raws.push(element.raw)
    ctx.counter += 1
  }
  return { segments, raws, span: branch.span }
}

// ── 段分类（旧 classifySegment/classifyDefault 口径）────────────────────

/** 位置索引与 `!` 排除对同一段给出两套取位 → 解析期点名（两语法互斥）。 */
function rejectIndexWithExclude(
  ctx: ClassifyCtx,
  element: Element,
  exclude: ExcludeSpec[] | undefined,
  index: IndexSpec | null,
): void {
  if (exclude === undefined || index === null) return
  throw unsupported('位置索引与 ! 排除语法不并存（两语法互斥）', element, ctx)
}

function unsupported(message: string, element: Element, ctx: ClassifyCtx): UnsupportedRuleError {
  return new UnsupportedRuleError(message, {
    facet: ctx.facet,
    segmentIndex: ctx.counter,
    segmentRaw: element.raw,
  })
}

/** 段分类：同一棵判据树，返回 IR 段（span 用元素/段的真实字符区间）。 */
function classifySegment(element: Element, ctx: ClassifyCtx, isLast: boolean, isBeforeJs: boolean): SegmentIR {
  const span = element.span
  let raw = element.raw.trim()
  if (raw.startsWith('@')) raw = raw.slice(1) // `@@` 显式声明形态：剥一个 @
  const low = raw.toLowerCase()

  if (low.startsWith('css:')) {
    const { base, exclude } = splitExclude(raw.slice(4))
    return exclude === undefined
      ? { kind: 'css', selector: base, span }
      : { kind: 'css', selector: base, exclude: [...exclude], span }
  }
  if (low.startsWith('json:')) return { kind: 'jsonpath', path: normalizeJsonPath(raw.slice(5)), span }
  if (raw.startsWith('$')) return { kind: 'jsonpath', path: raw, span }
  // XPath 形态判定单点（grammar.isXPathForm）：`/` 开头但含插值区的是 URL 模板，落到字面段
  if (isXPathForm(raw)) return { kind: 'xpath', path: raw.replace(/^@?xpath:/i, ''), span }
  if (low.startsWith('js:')) return { kind: 'js', code: raw.slice(3), form: 'at-js', span }
  if (low.startsWith('put:')) return { kind: 'put', pairsRaw: raw.slice(4), span }
  if (low.startsWith('get:')) {
    const name = raw
      .slice(4)
      .trim()
      .replace(/^\{(.*)\}$/, '$1')
      .trim()
    return { kind: 'getvar', name, span }
  }
  if (low.startsWith('<js>')) {
    if (!raw.toLowerCase().endsWith('</js>')) throw unsupported('内联 js 段缺少 </js> 结束标记', element, ctx)
    return { kind: 'js', code: raw.slice(4, -5), form: 'inline', span }
  }
  // 模板字面段（URL 模板 / `{{…}}` / `{$.path}`）——识别判据单点在 engine/literal.ts
  if (isLiteralForm(raw)) return { kind: 'literal', raw, span }
  // 含 `<js>` 但既非整段 `<js>…</js>` 又非模板字面量：未闭合或嵌入了选择器的非法内联 js，不能落进隐式 CSS
  if (low.includes('<js>')) throw unsupported('内联 js 标记缺少 </js> 结束标记或非法嵌入选择器段', element, ctx)
  // 隐式 JSONPath（`.[?(@.x)]` / `list[*]` / `data.list[?(@.ok)]`）——避免误判成隐式 CSS
  if (isImplicitJsonPath(raw)) {
    report(
      ctx,
      'SEM_IMPLICIT_JSONPATH',
      span,
      `[${ctx.facet}] 段「${element.raw.trim()}」按隐式 JSONPath 读（未写 $/json: 前缀）`,
    )
    return { kind: 'jsonpath', path: normalizeJsonPath(raw), span }
  }
  const { base, exclude } = splitExclude(raw)
  return classifyDefault(base, exclude, element, span, ctx, isLast, isBeforeJs)
}

function classifyDefault(
  raw: string,
  exclude: ExcludeSpec[] | undefined,
  element: Element,
  span: Span,
  ctx: ClassifyCtx,
  isLast: boolean,
  isBeforeJs: boolean,
): SegmentIR {
  // 方括号索引优先于点号后缀：`li[-1:0]` → css `li` + range
  const bracket = splitBracketSuffix(raw)
  const target = bracket === null ? raw : bracket.base
  const bracketExclude = bracket?.exclude
  const effExclude = exclude ?? bracketExclude
  const { base: rawName, index: dotIndex } = splitIndexSuffix(target)
  // 尾点号剥离：`!` 排除切走后 base 可能是 `tag.li.`；只剥尾部点号（class.note.clearfix 的整体保留）
  const name = rawName.replace(/\.+$/, '')
  const index = bracket?.index ?? dotIndex

  const dot = name.indexOf('.')
  const mode = dot === -1 ? name : name.slice(0, dot)
  const arg = dot === -1 ? null : name.slice(dot + 1)

  if (KNOWN_MODES.has(mode)) {
    // 裸选择词做**取值终端**时按属性名读（`i svg@class` = 取 svg 的 class 属性）：词本身两义
    if (
      ctx.usage === 'value' &&
      (isLast || isBeforeJs) &&
      arg === null &&
      index === null &&
      effExclude === undefined &&
      (mode === 'class' || mode === 'id' || mode === 'tag')
    ) {
      report(
        ctx,
        'SEM_ATTR_TERMINAL',
        span,
        `[${ctx.facet}] 段「${element.raw.trim()}」在取值用途链尾按 HTML 属性名读（用法启发式）`,
      )
      return defaultSegment('attr', name, null, undefined, span)
    }
    rejectIndexWithExclude(ctx, element, effExclude, index)
    return defaultSegment(mode, arg, index, effExclude, span)
  }

  // 属性终端：取值用途 +（链尾 | 紧邻尾随 js 段且非 HTML 标签）的未知提取指令 = HTML 属性名
  if (
    ctx.usage === 'value' &&
    ATTR_NAME_RE.test(name) &&
    (isLast || (isBeforeJs && !HTML_TAGS.has(name.toLowerCase())))
  ) {
    rejectIndexWithExclude(ctx, element, effExclude, index)
    report(
      ctx,
      'SEM_ATTR_TERMINAL',
      span,
      `[${ctx.facet}] 段「${element.raw.trim()}」在取值用途链尾按 HTML 属性名读（用法启发式）`,
    )
    return defaultSegment('attr', name, index, effExclude, span)
  }

  // 隐式 CSS 回落（简写形态：#page/.txt-list/li/div[itemscope] 都是选择器）；位置后缀随 css 段带走
  if (isImplicitCss(name, ctx.usage)) {
    rejectIndexWithExclude(ctx, element, effExclude, index)
    report(
      ctx,
      'SEM_IMPLICIT_CSS',
      span,
      `[${ctx.facet}] 段「${element.raw.trim()}」无选择器特征，按隐式 CSS 回落（isCssWordChain 启发式）`,
    )
    return cssSegment(name, effExclude, index, span)
  }

  // 模板态：白名单之外的段是**字面文本**，原样拼进结果（不做选择器求值）
  if (ctx.template) return { kind: 'literal', raw: element.raw.trim(), span }
  throw unsupported('无法识别的段类型（default 段白名单之外）', element, ctx)
}

/** default 段的 IR 精确形态：`exclude` 缺席时不带该键（镜像 `Segment` 的 AST 口径）。 */
function defaultSegment(
  mode: string,
  arg: string | null,
  index: IndexSpec | null,
  exclude: ExcludeSpec[] | undefined,
  span: Span,
): SegmentIR {
  const mappedIndex = index === null ? null : indexIr(index)
  return exclude === undefined
    ? { kind: 'default', mode, arg, index: mappedIndex, span }
    : { kind: 'default', mode, arg, index: mappedIndex, exclude: [...exclude], span }
}

/** css 段：`exclude` 缺席即无该键；`index` 仅在非 null 时在场（显式 `@css:` 恒无）。 */
function cssSegment(
  selector: string,
  exclude: ExcludeSpec[] | undefined,
  index: IndexSpec | null,
  span: Span,
): SegmentIR {
  return {
    kind: 'css',
    selector,
    span,
    ...(exclude === undefined ? {} : { exclude: [...exclude] }),
    ...(index === null ? {} : { index: indexIr(index) }),
  }
}

// ── 词素单点之外的段判据（`!` 排除 / 索引后缀 / 隐式 CSS 已迁 `rule-lexeme.ts`）──────

function isImplicitJsonPath(raw: string): boolean {
  if (raw.startsWith('.[')) return true
  return /\[\*\]|\[\?\(/.test(raw)
}

// ── 诊断产出 ──────────────────────────────────────────────────────────

/**
 * 诊断对象构造：severity/radius 一律从 `DIAG_CODES` 取（名册驱动，代码不另持一份 severity），
 * recovery 与半径对齐：field-drop/entry-skip 直接映射；`throw` 档只有可恢复的词法 error 节点会
 * 走到这里（拒收型 code 在抛错路径不产诊断），按 `error-node` 留痕。
 */
function diagnosticOf(code: string, message: string, span: Span): Diagnostic {
  const meta = DIAG_CODES[code]
  if (meta === undefined) throw new Error(`诊断 code 「${code}」未登记进 DIAG_CODES（名册与代码不一致）`)
  const kind = meta.radius === 'throw' ? 'error-node' : meta.radius
  return { severity: meta.severity, code, message, span, recovery: { kind, span } }
}

/** 记一条启发式留给痕诊断（span 用该判定覆盖的真实区间）。 */
function report(ctx: ClassifyCtx, code: string, span: Span, message: string): void {
  ctx.diagnostics.push(diagnosticOf(code, message, span))
}

/** 一组 CST 子树里全部 error 节点 → 诊断（先序；只留痕，不改求值）。 */
function errorNodeDiagnostics(children: readonly CstNode[]): Diagnostic[] {
  const out: Diagnostic[] = []
  const walk = (node: CstNode): void => {
    const error = node.error
    if (error !== undefined) out.push(diagnosticOf(error.code, error.message, error.span))
    for (const child of node.children) walk(child)
  }
  for (const child of children) walk(child)
  return out
}
