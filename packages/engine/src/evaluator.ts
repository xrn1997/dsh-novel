import type { Cheerio, CheerioAPI } from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { Branch, EngineValue, EvalContext, Facet, ParsedRule, RuleUsage, Segment, SegmentLoc } from './types.js'
import { RuleCompiler, defaultRuleCompiler } from './compiler.js'
import type { compileExtendedRule } from './compiler.js'
import { bindRegexRow } from './regex-row.js'
import { evalPut, resolveJsonData } from './variables.js'
import { evalJsonPath } from './jsonpath.js'
import { evalJs, processSession } from './js-sandbox.js'
import type { JsCall, JsHost } from './js-sandbox.js'
import { wireSessionVars } from './stores.js'
import { combine } from './combine.js'
import { applyReplaces } from './replace.js'
import { loadHtml } from './dom.js'
import { engineValueToString, textOf } from './js-utils.js'
import { isJsonContent, isJsonRule } from './mode.js'
import { subRuleOf, type SubRule } from './compiler.js'
import { splitJsReplaceTail } from './grammar.js'
import { RuleEvalError, UnsupportedRuleError } from './errors.js'

import { SegmentRegistry } from './evaluator-segments.js'
import {
  checkChainStart,
  driveAsync,
  driveSync,
  errorStepOf,
  finalizePiece,
  interpolateTemplate,
  isMissOrEmptyList,
  putStepOf,
  segmentCountOf,
  segmentCountOfNode,
  stepOf,
  tryParseJson,
} from './evaluator-support.js'

export type { SegmentEvaluator } from './evaluator-segments.js'
export { SegmentRegistry } from './evaluator-segments.js'

// ── trace 类型（冻结：服务层 / 工具面 / UI 只准用这套）──────────────────

export interface TraceStep {
  segmentIndex: number
  segmentRaw: string
  segmentKind: Segment['kind']
  /** 节点/条目数（Value 记 1、Miss 记 0）；js 段为 null */
  hits: number | null
  preview: string
  jsLogs?: string[]
  error?: { code: 'UnsupportedRuleError' | 'RuleEvalError' | 'JsSandboxError'; message: string }
}

export interface TraceResult {
  value: EngineValue
  steps: TraceStep[]
  combinator: ParsedRule['combinator']
  reverse: boolean
}

export type ChainSegment = Exclude<
  Segment,
  { kind: 'js' } | { kind: 'put' } | { kind: 'literal' } | { kind: 'regexRow' }
>

type JsOutcome = Awaited<ReturnType<typeof evalJs>>
type EvalSubRule = (parsed: ParsedRule, ctx: EvalContext, seed: EngineValue | null) => EngineValue

/** extended Plan 的求值面类型：以 `compileExtendedRule` 的返回值为单点，不在求值面抄第二份形状。 */
type ExtendedPlan = ReturnType<typeof compileExtendedRule>
type ExtendedPiece = ExtendedPlan['pieces'][number]
type ExtendedNode = ExtendedPiece['tree']
type ExtendedBranch = ParsedRule['branches'][number]

/** 一棵组合树的求值结果：值是收口值，`branch` 是产出该值的那一支（供 html/all 末片拼接判定）。 */
interface ExtendedOutcome {
  value: EngineValue
  branch: ExtendedBranch | null
}

/**
 * 单次规则求值会话：惰性持有当前求值期间的 DOM / 文本 / JSON 上下文与递归求值入口，
 * 避免对纯 JSONPath / 纯 JS 规则付出不必要的 HTML 解析成本。
 */
export class EvaluationSession {
  private api: CheerioAPI | null = null
  private page: string | null = null
  private jsonParsed = false
  private jsonValue: unknown

  readonly ctx: EvalContext
  readonly facet: Facet
  readonly usage: RuleUsage
  private readonly compileRule: (rule: string, facet: Facet, usage: RuleUsage, modeHint?: 'json') => ParsedRule
  private readonly evalParsedSync: EvalSubRule

  constructor(
    ctx: EvalContext,
    facet: Facet,
    usage: RuleUsage,
    compileRule: (rule: string, facet: Facet, usage: RuleUsage, modeHint?: 'json') => ParsedRule,
    evalParsedSync: EvalSubRule,
  ) {
    this.ctx = ctx
    this.facet = facet
    this.usage = usage
    this.compileRule = compileRule
    this.evalParsedSync = evalParsedSync
  }

  evalSubRule(sub: SubRule | { path: string; loc: SegmentLoc }, cur: EngineValue | null): EngineValue {
    // 空态是子链的输入。仍要编译子规则、读取独立变量，并让同步桥拒绝递归脚本。
    const empty = cur !== null && isMissOrEmptyList(cur) ? cur : null
    // JSON 单值插值取首项。其余列表仍按原有换行拼合规则作为整段内容交给选择器。
    const first = cur?.kind === 'list' ? cur.items[0] : undefined
    const useFirst = first !== undefined && ('path' in sub || isJsonContent({ html: first }))
    const html = cur === null ? null : useFirst ? first : engineValueToString(cur, 'outer')
    if ('path' in sub) {
      // 单括号直接走 JSONPath，保留所在模板的段号和整页解析缓存。
      const value = evalJsonPath(sub.path, html === null ? this.jsonData() : tryParseJson(html), sub.loc, this.facet)
      return empty ?? value
    }
    const subCtx = html === null ? this.ctx : { ...this.ctx, html, json: undefined }
    // 同时给出 HTML 和 JSON 时，显式 JSONPath 仍读 json，裸选择器按当前 HTML 判模式。
    const modeCtx =
      subCtx.json !== undefined && subCtx.html?.trimStart().startsWith('<') ? { html: subCtx.html } : subCtx
    const parsed = this.compileRule(sub.rule, this.facet, sub.usage, isJsonRule(sub.rule, modeCtx) ? 'json' : undefined)
    return this.evalParsedSync(parsed, subCtx, empty)
  }

  $(): CheerioAPI {
    // 服务层可以对同一片段预解析一次、多条字段规则共用（subEval 的装配缝）。句柄只在**原文同串**时
    // 生效：子规则换了片段就自动按新 html 重解析，不靠调用点记得清。
    if (this.api === null) {
      const handle = this.ctx.dom
      this.api = handle !== undefined && handle.html === this.ctx.html ? handle.api() : loadHtml(this.ctx.html ?? '')
    }
    return this.api
  }

  pageText(): string {
    return (this.page ??= this.ctx.html ?? textOf(this.ctx.json ?? ''))
  }

  jsonData(): unknown {
    if (!this.jsonParsed) {
      this.jsonParsed = true
      this.jsonValue = resolveJsonData(this.ctx)
    }
    return this.jsonValue
  }

  requireNodes(cur: EngineValue | null, loc: SegmentLoc): Cheerio<AnyNode> {
    if (cur === null) return this.$()('*')
    if (cur.kind === 'miss') {
      throw new RuleEvalError('上游结果是 Miss，无法继续选择', { ...loc, facet: this.facet, hits: 0 })
    }
    if (cur.kind === 'value') {
      return loadHtml(cur.text).root()
    }
    if (cur.kind !== 'nodes') {
      throw new RuleEvalError('上游结果不是节点集，无法继续选择', { ...loc, facet: this.facet, hits: 0 })
    }
    return cur.nodes
  }

  /** 当前内容本身是 JSON 对象时返回该对象，供裸词终端按 JSON 属性读。 */
  jsonObjectOf(cur: EngineValue | null): unknown {
    const text = cur === null ? this.pageText() : cur.kind === 'value' ? cur.text : undefined
    if (text === undefined || !text.trimStart().startsWith('{')) return undefined
    const parsed = tryParseJson(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  }

  jsCall(code: string, prev: EngineValue | null, loc: SegmentLoc): JsCall {
    return {
      code,
      host: this.jsHostOf(prev),
      ctx: this.ctx,
      loc,
      facet: this.facet,
      evaluateRef: (sub, data, origin) =>
        this.evalSubRule(sub, origin === 'result' ? prev : { kind: 'value', text: textOf(data) }),
      opts: { scriptForm: true },
    }
  }

  private jsHostOf(prev: EngineValue | null): JsHost {
    const kind = prev === null ? 'page' : prev.kind
    return {
      result: prev === null ? this.pageText() : engineValueToString(prev, 'outer'),
      resultKind: kind === 'miss' && this.usage === 'list' ? 'nodes' : kind,
      resultCtx: this.usage,
      // 列表进 JS：除旧口径的换行 join 串外，再交出**逐项原文**——沙箱据此绑成带 ArrayList 助手的数组
      // （`.toArray()/.size()/.get(i)`）。只给 list 用途：取值用途的列表仍是串。
      ...(prev !== null && prev.kind === 'list' && this.usage === 'list' ? { resultItems: prev.items } : {}),
      baseUrl: this.ctx.baseUrl ?? '',
      source: this.ctx.source ?? '',
      ...(prev === null && this.ctx.live !== undefined
        ? { resultLive: { docHtml: this.ctx.live.docHtml, path: this.ctx.live.path, html: this.pageText() } }
        : {}),
    }
  }

  interpBindings(): Record<string, string> {
    const b: Record<string, string> = {}
    const c = this.ctx
    if (c.baseUrl !== undefined) b.baseUrl = c.baseUrl
    if (c.source !== undefined) b.source = c.source
    for (const [k, v] of Object.entries(c.vars ?? {})) b[k] = v
    const book = c.book ?? {}
    for (const [k, v] of Object.entries(book)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') b[`book.${k}`] = String(v)
    }
    const chapter = c.chapter ?? {}
    for (const [k, v] of Object.entries(chapter)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') b[`chapter.${k}`] = String(v)
    }
    if (typeof chapter.title === 'string') b.title = chapter.title
    return b
  }
}

// ── 总装求值器（保持 ADR-0005 单点 generator 链语义）──────────────────

export class RuleEvaluator {
  private readonly compiler: RuleCompiler
  private readonly segments: SegmentRegistry

  constructor(
    compiler: RuleCompiler = defaultRuleCompiler,
    segments: SegmentRegistry = SegmentRegistry.createDefault(),
  ) {
    this.compiler = compiler
    this.segments = segments
  }

  async evaluate(
    rule: ParsedRule | string,
    ctx: EvalContext,
    facet: Facet = 'rule',
    usage: RuleUsage = 'list',
  ): Promise<EngineValue> {
    if (typeof rule === 'string' && /^@webjs:/i.test(rule.trim())) {
      if (ctx.evalWebJs === undefined) {
        throw new UnsupportedRuleError('@webjs 需要真浏览器 WebView（ctx.evalWebJs 未接线）', {
          facet,
          segmentIndex: 0,
          segmentRaw: rule,
        })
      }
      const text = await ctx.evalWebJs(rule.trim().slice(7), ctx.baseUrl)
      return text.trim() === '' ? { kind: 'miss', detail: '@webjs 空结果' } : { kind: 'value', text }
    }
    const parsed =
      typeof rule === 'string'
        ? this.compiler.compile(rule, facet, usage, isJsonRule(rule, ctx) ? 'json' : undefined)
        : rule
    return this.runParsed(parsed, ctx, facet, null)
  }

  /**
   * extended Plan 求值：`||` 命中即停（短路，后续支／延迟错误叶不求值），`&&` 逐支求值后合并；
   * error 叶只在**被求值到**时抛原 `UnsupportedRuleError`（未求值到的坏支不得静默吞成空）。
   * 片级收口仍走 `finalizePiece`（reverse → replaces → onlyOne → 末片拼接），与 compat 收口同源。
   */
  async evaluateExtended(
    plan: ExtendedPlan,
    ctx: EvalContext,
    facet: Facet = 'rule',
    usage: RuleUsage = 'list',
  ): Promise<EngineValue> {
    return driveAsync(this.extendedGen(plan, ctx, facet, usage))
  }

  async evaluateWithTrace(
    rule: string,
    ctx: EvalContext,
    facet: Facet = 'rule',
    usage: RuleUsage = 'list',
  ): Promise<TraceResult> {
    if (/^@webjs:/i.test(rule.trim())) {
      const value = await this.evaluate(rule, ctx, facet, usage)
      return {
        value,
        steps: [
          {
            segmentIndex: 0,
            segmentRaw: rule,
            segmentKind: 'js',
            hits: null,
            preview: value.kind === 'value' ? value.text.slice(0, 80) : value.kind,
          },
        ],
        combinator: 'first',
        reverse: false,
      }
    }
    const parsed = this.compiler.compile(rule, facet, usage, isJsonRule(rule, ctx) ? 'json' : undefined)
    const steps: TraceStep[] = []
    const value = await this.runParsed(parsed, ctx, facet, steps)
    return { value, steps, combinator: parsed.combinator, reverse: parsed.reverse }
  }

  private runParsed(
    parsed: ParsedRule,
    ctx: EvalContext,
    facet: Facet,
    collect: TraceStep[] | null,
  ): Promise<EngineValue> {
    return driveAsync(this.ruleGen(parsed, ctx, facet, collect))
  }

  private createSession(ctx: EvalContext, facet: Facet, usage: RuleUsage): EvaluationSession {
    return new EvaluationSession(
      ctx,
      facet,
      usage,
      (rule, f, u, modeHint) => this.compiler.compile(rule, f, u, modeHint),
      (parsed, subCtx, seed) => driveSync(this.ruleGen(parsed, subCtx, facet, null, seed), facet),
    )
  }

  private *ruleGen(
    parsed: ParsedRule,
    ctx: EvalContext,
    facet: Facet,
    collect: TraceStep[] | null,
    initial: EngineValue | null = null,
  ): Generator<JsCall, EngineValue, JsOutcome> {
    wireSessionVars(ctx, ctx.session ?? processSession)
    const session = this.createSession(ctx, facet, parsed.usage)
    const pieces = parsed.pieces
    if (pieces === undefined) {
      const values = yield* this.pieceGen(parsed, 0, session, collect, initial)
      return finalizePiece(parsed, values, facet, session, true)
    }
    // 首片承接子规则的空态，其余片接上片的结果。最后一片才收 html/all 拼接。
    let seed = initial
    let value: EngineValue | null = null
    let offset = 0
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index]
      if (piece === undefined) throw new Error('ParsedRule.pieces 有空槽（合同被破坏）')
      const values = yield* this.pieceGen(piece, offset, session, collect, seed)
      value = finalizePiece(piece, values, facet, session, index === pieces.length - 1)
      offset += segmentCountOf(piece.branches)
      seed = value
    }
    return value ?? { kind: 'miss', detail: '空片链' }
  }

  /** extended Plan 的逐片求值：片 1 从 null 起步，片 n 用片 n-1 的收口结果做种子；末片才拼接。 */
  private *extendedGen(
    plan: ExtendedPlan,
    ctx: EvalContext,
    facet: Facet,
    usage: RuleUsage,
  ): Generator<JsCall, EngineValue, JsOutcome> {
    wireSessionVars(ctx, ctx.session ?? processSession)
    const session = this.createSession(ctx, facet, usage)
    const pieces = plan.pieces
    if (pieces.length === 0) throw new Error('extended Plan 没有片（合同被破坏）')
    let seed: EngineValue | null = null
    let value: EngineValue | null = null
    let offset = 0
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index]
      if (piece === undefined) throw new Error('ExtendedPlan.pieces 有空槽（合同被破坏）')
      const outcome = yield* this.extendedTreeGen(piece.tree, offset, session, seed)
      value = finalizePiece(
        {
          branches: outcome.branch === null ? [] : [outcome.branch],
          combinator: piece.tree.kind === 'combine' && piece.tree.op === '&&' ? 'and' : 'first',
          reverse: piece.reverse,
          replaces: piece.replaces,
          onlyOne: piece.onlyOne,
        },
        [outcome.value],
        facet,
        session,
        index === pieces.length - 1,
      )
      offset += segmentCountOfNode(piece.tree)
      seed = value
    }
    return value ?? { kind: 'miss', detail: '空片链' }
  }

  /** 组合树递归求值：`branch` 叶走 `branchGen`；`||` 左→右短路；`&&` 全求值后合并；`error` 叶按需抛。 */
  private *extendedTreeGen(
    node: ExtendedNode,
    offset: number,
    session: EvaluationSession,
    initial: EngineValue | null,
  ): Generator<JsCall, ExtendedOutcome, JsOutcome> {
    switch (node.kind) {
      case 'branch': {
        if (node.branch.segments.length === 0) {
          // 零段空支只来自**片根**的独立空片（`parsePieceOf` 的零长链体路径：独立净化尾 /
          // js 片之后的 `##tail` 片），以 `initial`/页面文本为底。组合树**内部**的空操作数在解析期已按
          // v1 子集拒收（`parseOperandOf`），不会走到这里——不在求值层再造第二套区分判据。
          return { value: initial ?? { kind: 'value', text: session.pageText() }, branch: null }
        }
        const value = yield* this.branchGen(node.branch, offset, session, null, initial)
        return { value, branch: node.branch }
      }
      case 'error':
        throw new UnsupportedRuleError(node.diagnostic.message, {
          facet: session.facet,
          segmentIndex: node.loc.segmentIndex,
          segmentRaw: node.loc.segmentRaw,
        })
      case 'combine': {
        const values: EngineValue[] = []
        const isOr = node.op === '||'
        // ADR-0158：combine 的各操作数共用一个 offset、不递增（组合符不占段号）。
        for (const operand of node.operands) {
          const outcome = yield* this.extendedTreeGen(operand, offset, session, initial)
          values.push(outcome.value)
          if (isOr && !isMissOrEmptyList(outcome.value)) {
            return { value: outcome.value, branch: outcome.branch }
          }
        }
        // `||` 全不中仍走 `first`（Miss ≠ 空 List）；`&&` 无短路，全部求值后用 `and` 合并。
        return {
          value: combine(values, isOr ? 'first' : 'and', {
            usage: session.usage,
            loc: { facet: session.facet, segmentIndex: -1, segmentRaw: `${node.op}（组合符）` },
          }),
          branch: null,
        }
      }
    }
  }

  /** 一片的各支求值；`initial` 是上一片的收口结果（片 1 为 null）。空分支片（如独立净化尾/`##tail` 片）
  以 `initial` 为底（片 1 无种子时从页面文本起步），替换尾直接作用在上一片结果上。 */
  private *pieceGen(
    piece: { branches: Branch[] },
    offset: number,
    session: EvaluationSession,
    collect: TraceStep[] | null,
    initial: EngineValue | null,
  ): Generator<JsCall, EngineValue[], JsOutcome> {
    if (piece.branches.length === 0) {
      return [initial ?? { kind: 'value', text: session.pageText() }]
    }
    const values: EngineValue[] = []
    let branchOffset = offset
    for (const branch of piece.branches) {
      values.push(yield* this.branchGen(branch, branchOffset, session, collect, initial))
      branchOffset += branch.segments.length
    }
    return values
  }

  private *branchGen(
    branch: Branch,
    offset: number,
    session: EvaluationSession,
    collect: TraceStep[] | null,
    initial: EngineValue | null,
  ): Generator<JsCall, EngineValue, JsOutcome> {
    let cur: EngineValue | null = initial
    for (let i = 0; i < branch.segments.length; i++) {
      const seg = branch.segments[i]
      const segRaw = branch.raws[i]
      if (seg === undefined || segRaw === undefined) {
        throw new RuleEvalError('段表与段原文不同长', {
          facet: session.facet,
          segmentIndex: offset + i,
          segmentRaw: '',
          hits: 0,
        })
      }
      const loc: SegmentLoc = { segmentIndex: offset + i, segmentRaw: segRaw }
      try {
        checkChainStart(seg, i, loc, session.facet)
        if (seg.kind === 'js') {
          const prev: EngineValue | null = cur
          let code = seg.code
          if (code.includes('{{')) {
            const rewritten: EngineValue = yield* interpolateTemplate(code, cur, session, loc, {
              doubleBraceOnly: true,
            })
            if (isMissOrEmptyList(rewritten)) {
              cur = rewritten
              if (collect) collect.push(stepOf(seg, loc, rewritten))
              continue
            }
            code = engineValueToString(rewritten, 'inner')
          }
          // `##` 切分必须词法感知：js 代码里的字符串/模板/正则/注释里的 ## 是数据，不是替换尾。
          // 判据单点在文法侧（grammar.splitJsReplaceTail），这里只消费。
          const jsParts = splitJsReplaceTail(code)
          const jsCode = jsParts.at(0)
          const jsTail = jsParts.length > 1 ? jsParts.slice(1) : null
          let out: EngineValue = cur ?? { kind: 'miss', detail: '空链值' }
          let jsLogs: string[] | undefined
          if (jsCode !== undefined && jsCode.trim() !== '') {
            const outcome: JsOutcome = yield session.jsCall(jsCode, prev, loc)
            out = outcome.value
            jsLogs = outcome.logs
          }
          if (prev?.kind === 'list' && out.kind === 'value' && out.text.includes('\n')) {
            out = { kind: 'list', items: out.text.split('\n') }
          }
          if (jsTail !== null) {
            out = applyReplaces(
              out,
              [{ pattern: jsTail[0] ?? '', flags: '', replacement: jsTail[1] ?? '' }],
              jsTail.length > 2,
              { facet: session.facet },
            )
          }
          cur = out
          if (collect) collect.push(stepOf(seg, loc, out, jsLogs))
          continue
        }
        if (seg.kind === 'put') {
          evalPut(seg.pairsRaw, session.ctx, loc, session.facet, (rule) => {
            if (typeof rule !== 'string') return session.evalSubRule(rule, cur)
            const fragment = cur === null ? null : engineValueToString(cur, 'inner')
            return session.evalSubRule(
              subRuleOf(rule, session.facet),
              fragment === null ? null : { kind: 'value', text: fragment },
            )
          })
          if (collect) collect.push(putStepOf(loc, cur))
          continue
        }
        if (seg.kind === 'literal') {
          cur = yield* interpolateTemplate(seg.raw, cur, session, loc)
          if (collect) collect.push(stepOf(seg, loc, cur))
          continue
        }
        if (seg.kind === 'regexRow') {
          const row = session.ctx.regexRow
          cur = { kind: 'value', text: row === undefined ? seg.raw : bindRegexRow(seg.raw, row) }
          if (collect) collect.push(stepOf(seg, loc, cur))
          continue
        }
        const evaluator = this.segments.resolve(seg.kind)
        cur = evaluator.evaluate(seg, cur, session, loc)
        if (collect) collect.push(stepOf(seg, loc, cur))
      } catch (e) {
        if (collect) collect.push(errorStepOf(e, seg, loc))
        throw e
      }
    }
    return cur ?? { kind: 'miss', detail: '空分支' }
  }
}

export const defaultRuleEvaluator = new RuleEvaluator()
