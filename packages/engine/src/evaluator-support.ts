import type { Cheerio } from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { Branch, EngineValue, Facet, ParsedRule, RulePiece, RuleUsage, Segment, SegmentLoc } from './types.js'
import type { JsCall, JsOutcome } from './js-sandbox.js'
import type { EvaluationSession, TraceStep } from './evaluator.js'
import type { compileExtendedRule } from './compiler.js'

type ExtendedPlan = ReturnType<typeof compileExtendedRule>
type ExtendedPiece = ExtendedPlan['pieces'][number]
type ExtendedNode = ExtendedPiece['tree']
import { combine, reverseList } from './combine.js'
import { applyReplaces } from './replace.js'
import { engineValueToString, messageOf } from './js-utils.js'
import { splitLiteral } from './literal.js'
import { lastNonPutSegment, subRuleOf } from './compiler.js'
import { evalGetVar } from './variables.js'
import { evalJsonPath } from './jsonpath.js'
import { evalJs } from './js-sandbox.js'
import { JsSandboxError, RuleEvalError, UnsupportedRuleError, isEngineError } from './errors.js'

// ── 模板插值 / 驱动器 / 收口辅助 ──────────────────────────────────────

export function* interpolateTemplate(
  raw: string,
  cur: EngineValue | null,
  session: EvaluationSession,
  loc: SegmentLoc,
  opts?: { doubleBraceOnly?: boolean },
): Generator<JsCall, EngineValue, JsOutcome> {
  let out = ''
  let missPart: EngineValue | null = null
  for (const part of splitLiteral(raw, opts)) {
    let piece: EngineValue
    switch (part.kind) {
      case 'text':
        piece = { kind: 'value', text: part.text }
        break
      case 'getvar':
        piece = evalGetVar(part.text, session.ctx)
        break
      case 'jsonpath':
        piece = evalJsonPath(part.text, session.literalJsonData(cur), loc, session.facet)
        break
      case 'rule': {
        piece = session.evalSubRule(subRuleOf(part.text, session.facet), session.literalSubCtx(cur))
        break
      }
      case 'js': {
        const outcome: JsOutcome = yield {
          code: part.text,
          host: session.jsHostOf(cur),
          ctx: session.ctx,
          loc,
          facet: session.facet,
          evaluateRef: session.evaluateRef,
          opts: { scriptForm: true },
        }
        piece = outcome.value
        break
      }
    }
    if (piece.kind === 'miss') {
      missPart = piece
      break
    }
    out += engineValueToString(piece, 'inner')
  }
  return missPart ?? { kind: 'value', text: out }
}

export async function driveAsync(gen: Generator<JsCall, EngineValue, JsOutcome>): Promise<EngineValue> {
  let step = gen.next()
  while (!step.done) {
    let outcome: JsOutcome
    try {
      outcome = await evalJs(step.value)
    } catch (e) {
      gen.throw(e)
      throw e
    }
    step = gen.next(outcome)
  }
  return step.value
}

export function driveSync(gen: Generator<JsCall, EngineValue, JsOutcome>, facet: Facet): EngineValue {
  const step = gen.next()
  if (!step.done) {
    const loc = step.value.loc
    throw new UnsupportedRuleError('子规则内不支持 js 段（java.getString 等递归求值，沙箱宿主桥为同步接口）', {
      segmentIndex: loc.segmentIndex,
      segmentRaw: loc.segmentRaw,
      facet,
    })
  }
  return step.value
}

export function checkChainStart(seg: Segment, i: number, loc: SegmentLoc, facet: Facet): void {
  if (i === 0) return
  if (seg.kind === 'allinone') {
    throw new UnsupportedRuleError('AllInOne 段必须是分支首位', { ...loc, facet })
  }
}

export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 一片（或单片规则）的收口：combine → reverse → nodes 转串（取值用途）→ 替换尾（含 OnlyOne）→ 末片拼接。 */
export function finalizePiece(
  piece: RulePiece,
  values: EngineValue[],
  facet: Facet,
  session: EvaluationSession,
  joinTail: boolean,
): EngineValue {
  let value = combine(values, piece.combinator, {
    usage: session.usage,
    loc: { facet, segmentIndex: -1, segmentRaw: '%%（组合符）' },
  })
  if (piece.reverse) value = reverseList(value)
  if (session.usage === 'value' && value.kind === 'nodes') value = nodesAsString(value.nodes)
  if (piece.replaces.length > 0) {
    value = applyReplaces(value, piece.replaces, piece.onlyOne, { facet }, session.interpBindings())
  }
  if (!joinTail) return value
  return joinHtmlAllTail(piece.branches, piece.combinator, session.usage, values, value)
}

/** 分支表的总段数（片间 trace 的段号连续编号）。 */
export function segmentCountOf(branches: readonly Branch[]): number {
  let total = 0
  for (const branch of branches) total += branch.segments.length
  return total
}

/** extended 组合树的总段数（片间段号连续编号；error 叶不占段）。 */
export function segmentCountOfNode(node: ExtendedNode): number {
  switch (node.kind) {
    case 'branch':
      return node.branch.segments.length
    case 'combine': {
      let total = 0
      for (const operand of node.operands) total += segmentCountOfNode(operand)
      return total
    }
    case 'error':
      return 0
  }
}

/** `||` 短路的判定：Miss 与空 List 都算「未命中」，继续向右（两者不折叠）。 */
export function isMissOrEmptyList(value: EngineValue): boolean {
  return value.kind === 'miss' || (value.kind === 'list' && value.items.length === 0)
}

/**
 * `html` / `all` 的拼接**时机**单点：这两个终端按条目交 List（选择层不拼），只有**取值用途**的规则才在
 * `##` 替换之后收成一个无分隔 value——先替换保住「跨元素 `.*` 只吃该条目」，再拼接保住「整组一个值」。
 * 探测器收窄：只认 `first` 组合符下**产出值的那一支**末段是 `html`/`all`；`and`/`zip` 是多支合并（收成
 * 单串会把列表字段改形），list 用途整条不收，空 List 也不折成空 value（Miss 与空态各有其形）。
 */
export function joinHtmlAllTail(
  branches: readonly Branch[],
  combinator: ParsedRule['combinator'],
  usage: RuleUsage,
  values: EngineValue[],
  value: EngineValue,
): EngineValue {
  if (usage !== 'value' || combinator !== 'first') return value
  if (value.kind !== 'list' || value.items.length === 0) return value
  const branch = producedBranchOf(branches, values)
  if (branch === null) return value
  const last = lastNonPutSegment(branch.segments)?.seg
  if (last === undefined || last.kind !== 'default') return value
  if (last.mode !== 'html' && last.mode !== 'all') return value
  return { kind: 'value', text: value.items.join('') }
}

/** `first` 口径下实际产出值的那一支——判据与 `combine` 的 `combineFirst` 相同（跳过 Miss 与空 List） */
export function producedBranchOf(branches: readonly Branch[], values: EngineValue[]): Branch | null {
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    const branch = branches[i]
    if (v === undefined || branch === undefined) return null
    if (v.kind === 'miss') continue
    if (v.kind === 'list' && v.items.length === 0) continue
    return branch
  }
  return null
}

export function nodesAsString(nodes: Cheerio<AnyNode>): EngineValue {
  const parts: string[] = []
  for (let i = 0; i < nodes.length; i++) parts.push(nodes.eq(i).toString())
  return { kind: 'value', text: parts.join('\n') }
}

export function hitsOf(v: EngineValue): number {
  switch (v.kind) {
    case 'value':
      return 1
    case 'list':
      return v.items.length
    case 'matches':
      return v.rows.length
    case 'nodes':
      return v.nodes.length
    case 'miss':
      return 0
  }
}

export function previewOf(v: EngineValue): string {
  let s: string
  switch (v.kind) {
    case 'value':
      s = v.text
      break
    case 'list':
      s = `${v.items.slice(0, 2).join(', ')}…(共${v.items.length}项)`
      break
    case 'matches':
      s = (v.rows[0] ?? []).join('\t')
      break
    case 'nodes':
      s = `${v.nodes.length}个节点`
      break
    case 'miss':
      s = `miss: ${v.detail}`
      break
  }
  return s.length > 80 ? s.slice(0, 80) : s
}

export function stepOf(seg: Segment, loc: SegmentLoc, out: EngineValue, logs?: string[]): TraceStep {
  const step: TraceStep = {
    segmentIndex: loc.segmentIndex,
    segmentRaw: loc.segmentRaw,
    segmentKind: seg.kind,
    hits: seg.kind === 'js' ? null : hitsOf(out),
    preview: previewOf(out),
  }
  if (logs && logs.length > 0) step.jsLogs = logs
  return step
}

export function putStepOf(loc: SegmentLoc, cur: EngineValue | null): TraceStep {
  return {
    segmentIndex: loc.segmentIndex,
    segmentRaw: loc.segmentRaw,
    segmentKind: 'put',
    hits: cur === null ? null : hitsOf(cur),
    preview: cur === null ? 'put 透传（链起点，无上游值）' : previewOf(cur),
  }
}

export function errorStepOf(e: unknown, seg: Segment, loc: SegmentLoc): TraceStep {
  const code: NonNullable<TraceStep['error']>['code'] =
    e instanceof UnsupportedRuleError
      ? 'UnsupportedRuleError'
      : e instanceof JsSandboxError
        ? 'JsSandboxError'
        : 'RuleEvalError'
  return {
    segmentIndex: loc.segmentIndex,
    segmentRaw: loc.segmentRaw,
    segmentKind: seg.kind,
    hits: e instanceof RuleEvalError ? e.hits : null,
    preview: '',
    error: { code, message: isEngineError(e) ? e.message : messageOf(e) },
  }
}
