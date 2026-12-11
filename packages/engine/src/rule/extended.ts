import { UnsupportedRuleError } from '../errors.js'
import type { Facet, ParsedRule, ReplaceStep, RuleUsage } from '../types.js'
import type { BranchIR, Diagnostic, Dialect, ReplaceIR, Span } from './ir.js'
import { branchStartsWithAtInlineJs, childOfKindIn, prefixCharOf, tailsOf, textOfCst } from './cst.js'
import { lex } from './lexer.js'
import { lower } from './lowering.js'
import { parseCst } from './parser.js'
import type { CstNode } from './parser.js'
import { printCanonical } from './printer.js'
import { analyzeBranchNode } from './semantic.js'

/**
 * extended 组合符前端（**opt-in**，缺省路径触达不到）：CST → 嵌套组合树 IR → Plan，另带规范打印。
 *
 * 与 compat 的分工（ADR-0153 / ADR-0157）：
 *
 * - **只收 `||` 与 `&&`**：`&&` 紧于 `||`、同 op 左结合展平成一条 `combine.operands`；`%%` 不进优先级表
 *   （任何位置点名拒，纯 zip 仍走 compat）。
 * - **保护区先于一切**：`<js>…</js>` / `{{…}}` / `@put:{…}` 由 parser 整体成段，树只在区外按组合符分。
 * - **`@` 先于组合符**：`@` 只是段界，由语义层在支内切段，不参与优先级。
 * - **片级尾**：沿用片级尾（`ADR-0156`）的 `piece` 结构，逐片建树、逐片切尾；尾配对复用 `pairTailSlices`（唯一配对实现）。
 * - **错误支可留延迟叶**：只有 `||` 的**非最左**操作数（可被短路跳过）才把 `UnsupportedRuleError` 收成
 *   error 节点；其余位置编译期仍原样抛（宁炸不猜）。error 节点由 `evaluator.ts` 求值树按需抛。
 * - **空操作数按 v1 子集拒收**：组合树里的零段空支（`a||` / `||a` / `a&&` 的缺支）与其它未识别语法同路，
 *   不会以空 `BranchIR` 进入求值树；片根的空链片（独立净化尾 / `##tail` 片）仍保留空支作为种子。
 *
 * 边界：本模块**不挂 `RuleCompiler` 方法、不读档位开关、不接缓存**；compat 的
 * `RuleIR`/parser/semantic/lowering/printer 路径零改动。`dialect` 沿用 `'legado-text'`（ADR-0154：
 * extended 是同一规则子语言的第二文法档，不新增方言值）。
 */

export type CombineOp = '||' | '&&'

/** 延迟错误叶的诊断 code：已登记 `rule/diagnostics.ts` 的 `DIAG_CODES`（`evaluator.ts` 求值树按需抛）。 */
export const EXT_UNSUPPORTED_BRANCH = 'EXT_UNSUPPORTED_BRANCH'

/** 组合树节点：`branch` 是语义叶；`combine` 按 op 展平；`error` 是延迟拒收叶（求值期抛）。 */
export type CombineNodeIR =
  | { kind: 'branch'; branch: BranchIR; span: Span }
  | { kind: 'combine'; op: CombineOp; operands: readonly CombineNodeIR[]; span: Span }
  | {
      kind: 'error'
      raw: string
      diagnostic: Diagnostic
      loc: { segmentIndex: number; segmentRaw: string }
      span: Span
    }

/** 一片：组合树 + 该片替换尾/OnlyOne/反向（片级尾的同一求值单位）。 */
export interface ExtendedPieceIR {
  tree: CombineNodeIR
  replaces: ReplaceIR[]
  onlyOne: boolean
  reverse: boolean
  span: Span
}

/** 一条 extended 规则的 IR：逐片树 + 用途 + 方言/文法模式 + 整串区间。 */
export interface ExtendedRuleIR {
  pieces: ExtendedPieceIR[]
  usage: RuleUsage
  dialect: Dialect
  mode: 'extended'
  span: Span
}

/** Plan 侧的树：branch 已投影成 `ParsedRule` 的分支，combine/error 与 IR 同形。 */
export type ExtendedNodePlan =
  | { kind: 'branch'; branch: ParsedRule['branches'][number] }
  | { kind: 'combine'; op: CombineOp; operands: readonly ExtendedNodePlan[] }
  | {
      kind: 'error'
      raw: string
      diagnostic: Diagnostic
      loc: { segmentIndex: number; segmentRaw: string }
    }

/** 一片的 Plan（对外产物，供 `evaluator.ts` 的 extended 求值树消费）。 */
export interface ExtendedPiecePlan {
  tree: ExtendedNodePlan
  replaces: ReplaceStep[]
  onlyOne: boolean
  reverse: boolean
}

/** 一条 extended 规则的 Plan。 */
export interface ExtendedPlan {
  pieces: ExtendedPiecePlan[]
  usage: RuleUsage
  mode: 'extended'
}

/** 优先级表：`%%` **不在**表里（ADR-0153 决定 6/7）。 */
const COMBINE_PRECEDENCE: Readonly<Record<CombineOp, number>> = { '&&': 2, '||': 1 }

// ── 入口 ──────────────────────────────────────────────────────────────

/**
 * 规则串 → extended IR：`lex` → `parseCst(extended)` → 逐片 Pratt 建树。
 * 不读环境变量、不碰缓存；语法冲突在这里点名拒（`UnsupportedRuleError`，段级定位口径同 compat）。
 */
export function parseExtended(rule: string, facet: Facet, usage: RuleUsage): ExtendedRuleIR {
  const cst = parseCst(lex(rule), facet, { combinatorMode: 'extended' })
  const pieceNodes = cst.children.filter((child) => child.kind === 'piece')
  if (pieceNodes.length === 0) {
    const piece = parsePieceOf(cst.children, rule, facet, usage, cst.span)
    return {
      pieces: [{ ...piece, span: cst.span }],
      usage,
      dialect: 'legado-text',
      mode: 'extended',
      span: cst.span,
    }
  }
  // 首片仍由根级兄弟承载（片级尾结构）；第 2 片起取 `piece` 子树。
  const headChildren = cst.children.filter((child) => child.kind !== 'piece')
  const firstPiece = pieceNodes[0]
  if (firstPiece === undefined) throw new Error('extended：CST 的 piece 节点集合为空（parser 合同被破坏）')
  const headSpan: Span = { start: cst.span.start, end: firstPiece.span.start }
  const head = parsePieceOf(headChildren, rule, facet, usage, headSpan)
  const pieces: ExtendedPieceIR[] = [{ ...head, span: headSpan }]
  for (const node of pieceNodes) {
    const parsed = parsePieceOf(node.children, rule, facet, usage, node.span)
    pieces.push({ ...parsed, span: node.span })
  }
  return { pieces, usage, dialect: 'legado-text', mode: 'extended', span: cst.span }
}

/**
 * IR → Plan：树逐节点反向投影（branch 用 compat 的 `lower` 单点，不另造段投影）。
 * 无缓存、无共享可变状态：每次调用重建全部子对象。
 */
export function lowerExtended(ir: ExtendedRuleIR): ExtendedPlan {
  return {
    mode: 'extended',
    usage: ir.usage,
    pieces: ir.pieces.map((piece) => ({
      tree: lowerNodeOf(piece.tree),
      replaces: piece.replaces.map((step) => ({
        pattern: step.pattern,
        flags: step.flags,
        replacement: step.replacement,
      })),
      onlyOne: piece.onlyOne,
      reverse: piece.reverse,
    })),
  }
}

/**
 * extended IR → 规范串（可重读同一 IR、幂等）。
 *
 * 逐片拼：片间不加分隔符（边界由片级尾的 JS 区文本承载；片 2 起若以 `@js:` 段打头，补回片边界 `@`）。
 * 组合树递归按 op 连写（`&&` 不可能有 `||` 子节点，文法不可达即抛）；error 叶原样回写 `raw`。
 */
export function printExtended(ir: ExtendedRuleIR): string {
  let out = ''
  for (let index = 0; index < ir.pieces.length; index++) {
    const piece = ir.pieces[index]
    if (piece === undefined) throw new Error('extended：ExtendedRuleIR.pieces 有空槽（合同被破坏）')
    const tree = printNodeOf(piece.tree)
    const chain = piece.reverse ? `-${tree}` : tree
    const suffix = printCanonical({
      branches: [],
      combinator: 'first',
      usage: ir.usage,
      reverse: false,
      replaces: piece.replaces,
      onlyOne: piece.onlyOne,
      dialect: ir.dialect,
      mode: 'compat',
      span: ir.span,
    })
    out += index > 0 && startsWithAtInlineJs(piece) ? `@${chain}${suffix}` : `${chain}${suffix}`
  }
  return out
}

// ── 片 → 树 ───────────────────────────────────────────────────────────

interface PieceParse {
  tree: CombineNodeIR
  replaces: ReplaceIR[]
  onlyOne: boolean
  reverse: boolean
}

/** 一片 CST 子树 → 组合树 + 该片尾/OnlyOne/反向。 */
function parsePieceOf(
  children: readonly CstNode[],
  src: string,
  facet: Facet,
  usage: RuleUsage,
  pieceSpan: Span,
): PieceParse {
  const { replaces, onlyOne } = tailsOf(children)
  const chain = childOfKindIn(children, 'chain')
  if (chain === null) return { tree: emptyBranchOf(pieceSpan), replaces, onlyOne, reverse: false }

  const prefixes = chain.children.filter((child) => child.kind === 'prefix')
  const firstPrefix = prefixes[0]
  const reverse = firstPrefix !== undefined && prefixCharOf(firstPrefix) === '-'
  const restStart =
    firstPrefix === undefined
      ? chain.span.start.offset
      : (prefixes[prefixes.length - 1]?.span.end.offset ?? chain.span.start.offset)
  const restText = src.slice(restStart, chain.span.end.offset)

  // AllInOne 内不解析组合符（ADR-0153 决定 4）：list 用途下 `:` 打头的整链按一条正则段读，
  // 其中的 `||`/`&&` 是 pattern 文本。这条短路先于树、也先于「链首前缀 × 组合符」的 v1 拒收——
  // `-:a&&b` 的 `&&` 不是组合符，整条仍走 AllInOne（`-` 只落片级 reverse，与 compat 的 analyze 同序）。
  if (usage === 'list' && restText.startsWith(':')) {
    const branch: BranchIR = {
      segments: [{ kind: 'allinone', pattern: restText.slice(1), flags: '', span: chain.span }],
      raws: [restText],
      span: chain.span,
    }
    return { tree: { kind: 'branch', branch, span: chain.span }, replaces, onlyOne, reverse }
  }

  const hasCombinator = chain.children.some((child) => child.kind === 'combinator')
  if (prefixes.length > 0 && hasCombinator) {
    // v1 子集：链首位移前缀先于组合符剥除，但 `-`/`+` 与嵌套组合树的求值顺序没有合成语料；
    // 重开条件（首批真实混用源要带前缀）记在 ADR-0157。
    throw new UnsupportedRuleError('extended 不接受链首 -/+ 位移前缀与组合符树同用（v1 子集）', {
      facet,
      segmentIndex: 0,
      segmentRaw: src,
    })
  }

  const nodes = chain.children.filter((child) => child.kind === 'branch' || child.kind === 'combinator')
  // 片根的空链片（独立净化尾 / js 片之后的 `##tail` 片，含 `-##foo##bar` 这类剥掉前缀后为空链体的片）：
  // parser 对零长度链体仍产一个零长 branch 叶，故以剥前缀后的 `restText` 为准；
  // 组合树里的空操作数会在 `parseOperandOf` 按 v1 子集拒收，不与之混同。
  if (nodes.length === 0 || restText.trim() === '') {
    return { tree: emptyBranchOf(chain.span), replaces, onlyOne, reverse }
  }
  const state: PrattState = { nodes, src, facet, usage, index: 0 }
  const tree = parseCombineOf(state, 0, false)
  if (state.index !== state.nodes.length) {
    throw new Error(`extended：链体节点序列未消费完（剩余 ${state.nodes.length - state.index} 个，parser 合同被破坏）`)
  }
  return { tree, replaces, onlyOne, reverse }
}

interface PrattState {
  nodes: readonly CstNode[]
  src: string
  facet: Facet
  usage: RuleUsage
  index: number
}

/**
 * Pratt：`parseCombineOf(minPrec)` 吃一个操作数，再按优先级吃组合符。
 * 同 op 左结合展平（`a||b||c` 成一个节点三个操作数）；`&&` 的 minPrec 更高，故它先收口。
 * `defer=true` 表示当前处在 `||` 的非最左操作数里——整棵子树可被短路跳过，坏支可留 error 叶。
 */
function parseCombineOf(state: PrattState, minPrec: number, defer: boolean): CombineNodeIR {
  let left = parseOperandOf(state, defer)
  while (state.index < state.nodes.length) {
    const comb = state.nodes[state.index]
    if (comb === undefined) break
    if (comb.kind !== 'combinator') {
      throw new Error(`extended：链体节点序列在位置 ${state.index} 不是组合符（parser 合同被破坏）`)
    }
    const op = combineOpOf(comb, state)
    const prec = COMBINE_PRECEDENCE[op]
    if (prec < minPrec) break
    state.index += 1
    const right = parseCombineOf(state, prec + 1, defer || op === '||')
    left = combineNodeOf(op, left, right)
  }
  return left
}

/**
 * 一个操作数：必须是 `branch` 语义叶；零段空支=组合树里的**空操作数**（`a||` / `||a` / `a&&` 的缺支），
 * 按 v1 子集解析期拒收（可延迟时收成 error 叶）——不能留成空 `BranchIR`，否则求值期会以整页文本兜底
 * 静默换值。片根的空链片（独立净化尾 / `##tail` 片）不经过这里，由 `parsePieceOf` 的零长链体路径单独保住。
 */
function parseOperandOf(state: PrattState, defer: boolean): CombineNodeIR {
  const node = state.nodes[state.index]
  if (node === undefined) throw new Error('extended：组合符后缺操作数（parser 合同被破坏）')
  if (node.kind !== 'branch') {
    throw new Error(`extended：操作数不是 branch 节点（拿到 ${node.kind}，parser 合同被破坏）`)
  }
  state.index += 1
  try {
    const branch = analyzeBranchNode(node, state.facet, state.usage)
    if (branch.segments.length === 0) {
      throw new UnsupportedRuleError('extended 不接受组合树里的空操作数（v1 子集）', {
        facet: state.facet,
        segmentIndex: 0,
        segmentRaw: state.src,
      })
    }
    return { kind: 'branch', branch, span: node.span }
  } catch (error) {
    if (defer && error instanceof UnsupportedRuleError) return errorNodeOf(node, error)
    throw error
  }
}

/** 延迟错误叶：`raw` 是该支原文，`loc` 复用解析期拒收的段级坐标（求值树只按需抛，不重定位）。 */
function errorNodeOf(node: CstNode, error: UnsupportedRuleError): CombineNodeIR {
  return {
    kind: 'error',
    raw: textOfCst(node),
    diagnostic: { severity: 'error', code: EXT_UNSUPPORTED_BRANCH, message: error.message, span: node.span },
    loc: { segmentIndex: error.segmentIndex, segmentRaw: error.segmentRaw },
    span: node.span,
  }
}

/** 建一个 combine 节点：同 op 左结合展平。 */
function combineNodeOf(op: CombineOp, left: CombineNodeIR, right: CombineNodeIR): CombineNodeIR {
  const operands = left.kind === 'combine' && left.op === op ? [...left.operands, right] : [left, right]
  return { kind: 'combine', op, operands, span: { start: left.span.start, end: right.span.end } }
}

/** 组合符 token → op；`%%` 不在优先级表（任何位置都点名拒）。 */
function combineOpOf(node: CstNode, state: PrattState): CombineOp {
  if (node.text === '||') return '||'
  if (node.text === '&&') return '&&'
  if (node.text === '%%') {
    throw new UnsupportedRuleError('extended 不支持 %% 组合符（纯 zip 只能走 compat）', {
      facet: state.facet,
      segmentIndex: 0,
      segmentRaw: state.src,
    })
  }
  throw new Error(`extended：未知组合符 ${JSON.stringify(node.text)}（CST 合同被破坏）`)
}

// ── 尾 / 空支 / 片级字段 ──────────────────────────────────────────────

/** 零段空支：extended 要保住空链片（独立净化尾 / js 片之后的 `##tail` 片），不能像 compat 那样丢支。 */
function emptyBranchOf(span: Span): CombineNodeIR {
  return { kind: 'branch', branch: { segments: [], raws: [], span }, span }
}

// ── Plan 投影 ────────────────────────────────────────────────────────

function lowerNodeOf(node: CombineNodeIR): ExtendedNodePlan {
  switch (node.kind) {
    case 'branch':
      return { kind: 'branch', branch: lowerBranchOf(node.branch) }
    case 'combine':
      return { kind: 'combine', op: node.op, operands: node.operands.map(lowerNodeOf) }
    case 'error':
      return { kind: 'error', raw: node.raw, diagnostic: node.diagnostic, loc: node.loc }
  }
}

/** 一个分支的 IR → Plan：走 `lowering.lower` 的既有序（分支/段逐字段反向投影的唯一实现）。 */
function lowerBranchOf(branch: BranchIR): ParsedRule['branches'][number] {
  const plan = lower({
    branches: [branch],
    combinator: 'first',
    usage: 'list',
    reverse: false,
    replaces: [],
    onlyOne: false,
    dialect: 'legado-text',
    mode: 'compat',
    span: branch.span,
  })
  const only = plan.branches[0]
  if (only === undefined) throw new Error('extended：分支反向投影得到空集（lowering 合同被破坏）')
  return only
}

// ── 打印 ─────────────────────────────────────────────────────────────

function printNodeOf(node: CombineNodeIR): string {
  switch (node.kind) {
    case 'branch':
      return printCanonical({
        branches: [node.branch],
        combinator: 'first',
        usage: 'list',
        reverse: false,
        replaces: [],
        onlyOne: false,
        dialect: 'legado-text',
        mode: 'compat',
        span: node.span,
      })
    case 'error':
      return node.raw
    case 'combine': {
      if (node.op === '&&') {
        for (const operand of node.operands) {
          if (operand.kind === 'combine' && operand.op === '||') {
            throw new Error('extended 规范打印合同被破坏：|| 成了 && 的子节点（文法不可达）')
          }
        }
      }
      return node.operands.map(printNodeOf).join(node.op)
    }
  }
}

/** 该片是否以 `@js:` 段打头（段 raw 已剥前导 `@`，规范串要补回片边界 `@` 才能重读断片，ADR-0156）。 */
function startsWithAtInlineJs(piece: ExtendedPieceIR): boolean {
  return branchStartsWithAtInlineJs(leftmostBranchOf(piece.tree))
}

function leftmostBranchOf(node: CombineNodeIR): BranchIR | undefined {
  if (node.kind === 'branch') return node.branch
  if (node.kind === 'error') return undefined
  const first = node.operands[0]
  return first === undefined ? undefined : leftmostBranchOf(first)
}

// ── CST 取叶与节点 ────────────────────────────────────────────────────
