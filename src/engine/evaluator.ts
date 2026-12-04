import type { Cheerio, CheerioAPI } from 'cheerio'
import type { AnyNode } from 'domhandler'
import type { Branch, EngineValue, EvalContext, Facet, ParsedRule, RuleUsage, Segment, SegmentLoc } from './types.js'
import { RuleCompiler, defaultRuleCompiler } from './compiler.js'
import { bindRegexRow } from './regex-row.js'
import { evalCss } from './css.js'
import { evalDefault, isGetValueSegment } from './select.js'
import { evalJsonPath } from './jsonpath.js'
import { evalXPath } from './xpath.js'
import { evalAllInOne } from './allinone.js'
import { evalPut, evalGetVar, resolveJsonData } from './variables.js'
import { evalJs, processSession } from './js-sandbox.js'
import type { EvaluateRef, JsCall, JsHost } from './js-sandbox.js'
import { wireSessionVars } from './stores.js'
import { combine, reverseList } from './combine.js'
import { applyReplaces } from './replace.js'
import { loadHtml } from './dom.js'
import { engineValueToString, messageOf, textOf } from './js-utils.js'
import { splitLiteral } from './literal.js'
import { isJsonRule } from './mode.js'
import { subRuleOf, type SubRule } from './sub-rule.js'
import { splitJsReplaceTail } from './grammar.js'
import { JsSandboxError, RuleEvalError, UnsupportedRuleError, isEngineError } from './errors.js'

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

export type ChainSegment = Exclude<Segment, { kind: 'js' } | { kind: 'put' } | { kind: 'literal' } | { kind: 'regexRow' }>

type JsOutcome = Awaited<ReturnType<typeof evalJs>>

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
  private readonly evalParsedSync: (parsed: ParsedRule, ctx: EvalContext, facet: Facet) => EngineValue
  readonly evaluateRef: EvaluateRef

  constructor(
    ctx: EvalContext,
    facet: Facet,
    usage: RuleUsage,
    compileRule: (rule: string, facet: Facet, usage: RuleUsage, modeHint?: 'json') => ParsedRule,
    evalParsedSync: (parsed: ParsedRule, ctx: EvalContext, facet: Facet) => EngineValue,
  ) {
    this.ctx = ctx
    this.facet = facet
    this.usage = usage
    this.compileRule = compileRule
    this.evalParsedSync = evalParsedSync
    // 子规则对「给定数据」求值：data 作为子规则的 html 上下文（与 host.result 同源）。json 必须摘掉：
    // 外层是 JSON 页时子规则拿到 HTML 片段，留着 ctx.json 会让 isJsonRule 把 `div.x` 判成 JSONPath 而静默 Miss。
    this.evaluateRef = (sub, data) =>
      this.evalSubRule(sub, { ...this.ctx, html: textOf(data ?? ''), json: undefined })
  }

  evalSubRule(sub: SubRule, subCtx: EvalContext): EngineValue {
    const parsed = this.compileRule(sub.rule, this.facet, sub.usage, isJsonRule(sub.rule, subCtx) ? 'json' : undefined)
    return this.evalParsedSync(parsed, subCtx, this.facet)
  }

  $(): CheerioAPI {
    return (this.api ??= loadHtml(this.ctx.html ?? ''))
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

  literalJsonData(cur: EngineValue | null): unknown {
    if (cur?.kind === 'value') return tryParseJson(cur.text)
    if (cur?.kind === 'list') {
      const first = cur.items.at(0)
      if (first !== undefined) return tryParseJson(first)
    }
    return this.jsonData()
  }

  literalSubCtx(cur: EngineValue | null): EvalContext {
    if (cur?.kind === 'value') return { ...this.ctx, html: cur.text }
    return this.ctx
  }

  jsHostOf(prev: EngineValue | null): JsHost {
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

// ── 链段求值策略接口与可插拔注册表 ──────────────────────────────────

export interface SegmentEvaluator<K extends ChainSegment['kind'] = ChainSegment['kind']> {
  readonly kind: K
  evaluate(
    seg: Extract<ChainSegment, { kind: K }>,
    cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue
}

class CssSegmentEvaluator implements SegmentEvaluator<'css'> {
  readonly kind = 'css'
  evaluate(seg: Extract<ChainSegment, { kind: 'css' }>, cur: EngineValue | null, session: EvaluationSession, loc: SegmentLoc): EngineValue {
    if (cur?.kind === 'miss') return cur
    return evalCss(seg, session.$(), session.requireNodes(cur, loc), loc, session.facet, cur === null)
  }
}

class XPathSegmentEvaluator implements SegmentEvaluator<'xpath'> {
  readonly kind = 'xpath'
  evaluate(seg: Extract<ChainSegment, { kind: 'xpath' }>, cur: EngineValue | null, session: EvaluationSession, loc: SegmentLoc): EngineValue {
    if (cur?.kind === 'miss') return cur
    const ctxNodes = cur === null ? session.$().root() : session.requireNodes(cur, loc)
    // 链首段（cur === null）的当前内容就是整段上下文原文：单 `/` 的片段 / 整页起点裁决要看原文（cheerio
    // 把片段也包成 html，DOM 分不出两者）。其余段的单 `/` 仍从当前节点走子步，故只在链首段给原文。
    return evalXPath(seg, session.$(), ctxNodes, loc, session.facet, cur === null ? session.pageText() : undefined)
  }
}

class DefaultSegmentEvaluator implements SegmentEvaluator<'default'> {
  readonly kind = 'default'
  evaluate(seg: Extract<ChainSegment, { kind: 'default' }>, cur: EngineValue | null, session: EvaluationSession, loc: SegmentLoc): EngineValue {
    if (cur?.kind === 'miss') return cur
    const propName = seg.mode === 'attr' ? seg.arg
      : (seg.mode === 'href' || seg.mode === 'src' || seg.mode === 'id' || seg.mode === 'class'
        || seg.mode === 'tag' || seg.mode === 'text' || seg.mode === 'content') && (seg.arg === null || seg.arg === '')
        ? seg.mode
        : null
    const jsonBase = propName !== null && seg.index === null && !seg.exclude
      ? session.jsonObjectOf(cur)
      : undefined
    if (jsonBase !== undefined) return evalJsonPath(`$.${propName}`, jsonBase, loc, session.facet)
    const nodes = cur === null && isGetValueSegment(seg) ? session.$().root() : session.requireNodes(cur, loc)
    return evalDefault(seg, session.$(), nodes, loc, session.facet, cur === null)
  }
}

class JsonPathSegmentEvaluator implements SegmentEvaluator<'jsonpath'> {
  readonly kind = 'jsonpath'
  evaluate(seg: Extract<ChainSegment, { kind: 'jsonpath' }>, cur: EngineValue | null, session: EvaluationSession, loc: SegmentLoc): EngineValue {
    if (cur?.kind === 'miss') return cur
    if (cur === null) return evalJsonPath(seg.path, session.jsonData(), loc, session.facet)
    if (cur.kind === 'value') return evalJsonPath(seg.path, tryParseJson(cur.text), loc, session.facet)
    if (cur.kind === 'list') {
      const items: string[] = []
      let misses = 0
      for (const it of cur.items) {
        const v = evalJsonPath(seg.path, tryParseJson(it), loc, session.facet)
        if (v.kind === 'miss') { misses++; continue }
        if (v.kind === 'list') { items.push(...v.items); continue }
        items.push(engineValueToString(v, 'inner'))
      }
      if (cur.items.length === 0) return { kind: 'list', items: [] }
      return misses === cur.items.length
        ? { kind: 'miss', detail: 'jsonpath 中链逐项求值全部未命中' }
        : { kind: 'list', items }
    }
    throw new RuleEvalError('jsonpath 段上游是节点集/正则结果，无法按 JSON 求值', { ...loc, facet: session.facet, hits: hitsOf(cur) })
  }
}

class AllInOneSegmentEvaluator implements SegmentEvaluator<'allinone'> {
  readonly kind = 'allinone'
  evaluate(seg: Extract<ChainSegment, { kind: 'allinone' }>, _cur: EngineValue | null, session: EvaluationSession, loc: SegmentLoc): EngineValue {
    return evalAllInOne(seg, session.pageText(), loc, session.facet)
  }
}

class GetVarSegmentEvaluator implements SegmentEvaluator<'getvar'> {
  readonly kind = 'getvar'
  evaluate(seg: Extract<ChainSegment, { kind: 'getvar' }>, _cur: EngineValue | null, session: EvaluationSession): EngineValue {
    return evalGetVar(seg.name, session.ctx)
  }
}

export class SegmentRegistry {
  private readonly evaluators = new Map<ChainSegment['kind'], SegmentEvaluator>()

  register<K extends ChainSegment['kind']>(evaluator: SegmentEvaluator<K>): this {
    this.evaluators.set(evaluator.kind, evaluator as unknown as SegmentEvaluator)
    return this
  }

  resolve<K extends ChainSegment['kind']>(kind: K): SegmentEvaluator<K> {
    const evaluator = this.evaluators.get(kind)
    if (evaluator === undefined) {
      throw new Error(`未注册的链段求值器：${kind}`)
    }
    return evaluator as unknown as SegmentEvaluator<K>
  }

  static createDefault(): SegmentRegistry {
    return new SegmentRegistry()
      .register(new CssSegmentEvaluator())
      .register(new XPathSegmentEvaluator())
      .register(new DefaultSegmentEvaluator())
      .register(new JsonPathSegmentEvaluator())
      .register(new AllInOneSegmentEvaluator())
      .register(new GetVarSegmentEvaluator())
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
          facet, segmentIndex: 0, segmentRaw: rule,
        })
      }
      const text = await ctx.evalWebJs(rule.trim().slice(7), ctx.baseUrl)
      return text.trim() === '' ? { kind: 'miss', detail: '@webjs 空结果' } : { kind: 'value', text }
    }
    const parsed = typeof rule === 'string'
      ? this.compiler.compile(rule, facet, usage, isJsonRule(rule, ctx) ? 'json' : undefined)
      : rule
    return this.runParsed(parsed, ctx, facet, null)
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
        steps: [{
          segmentIndex: 0, segmentRaw: rule, segmentKind: 'js', hits: null,
          preview: value.kind === 'value' ? value.text.slice(0, 80) : value.kind,
        }],
        combinator: 'first', reverse: false,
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

  private runParsedSync(parsed: ParsedRule, ctx: EvalContext, facet: Facet): EngineValue {
    return driveSync(this.ruleGen(parsed, ctx, facet, null), facet)
  }

  private createSession(ctx: EvalContext, facet: Facet, usage: RuleUsage): EvaluationSession {
    return new EvaluationSession(
      ctx,
      facet,
      usage,
      (rule, f, u, modeHint) => this.compiler.compile(rule, f, u, modeHint),
      (parsed, subCtx, subFacet) => this.runParsedSync(parsed, subCtx, subFacet),
    )
  }

  private *ruleGen(
    parsed: ParsedRule,
    ctx: EvalContext,
    facet: Facet,
    collect: TraceStep[] | null,
  ): Generator<JsCall, EngineValue, JsOutcome> {
    wireSessionVars(ctx, ctx.session ?? processSession)
    const session = this.createSession(ctx, facet, parsed.usage)
    if (parsed.branches.length === 0) {
      return finalize(parsed, [{ kind: 'value', text: session.pageText() }], facet, session)
    }
    const values: EngineValue[] = []
    let offset = 0
    for (const branch of parsed.branches) {
      values.push(yield* this.branchGen(branch, offset, session, collect))
      offset += branch.segments.length
    }
    return finalize(parsed, values, facet, session)
  }

  private *branchGen(
    branch: Branch,
    offset: number,
    session: EvaluationSession,
    collect: TraceStep[] | null,
  ): Generator<JsCall, EngineValue, JsOutcome> {
    let cur: EngineValue | null = null
    for (let i = 0; i < branch.segments.length; i++) {
      const seg = branch.segments[i]
      const segRaw = branch.raws[i]
      if (seg === undefined || segRaw === undefined) {
        throw new RuleEvalError('段表与段原文不同长', {
          facet: session.facet, segmentIndex: offset + i, segmentRaw: '', hits: 0,
        })
      }
      const loc: SegmentLoc = { segmentIndex: offset + i, segmentRaw: segRaw }
      try {
        checkChainStart(seg, i, loc, session.facet)
        if (seg.kind === 'js') {
          const prev: EngineValue | null = cur
          let code = seg.code
          if (code.includes('{{')) {
            const rewritten: EngineValue = yield* interpolateTemplate(code, cur, session, loc, { doubleBraceOnly: true })
            if (rewritten.kind === 'miss') {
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
            const outcome: JsOutcome = yield {
              code: jsCode,
              host: session.jsHostOf(prev),
              ctx: session.ctx,
              loc,
              facet: session.facet,
              evaluateRef: session.evaluateRef,
              opts: { scriptForm: true },
            }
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
          evalPut(seg.pairsRaw, session.ctx, loc, session.facet,
            (rule) => session.evaluateRef(
              subRuleOf(rule, session.facet),
              cur === null ? session.pageText() : engineValueToString(cur, 'inner'),
            ))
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

// ── 模板插值 / 驱动器 / 收口辅助 ──────────────────────────────────────

function* interpolateTemplate(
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
      case 'text': piece = { kind: 'value', text: part.text }; break
      case 'getvar': piece = evalGetVar(part.text, session.ctx); break
      case 'jsonpath': piece = evalJsonPath(part.text, session.literalJsonData(cur), loc, session.facet); break
      case 'rule': {
        piece = session.evalSubRule(
          subRuleOf(part.text, session.facet),
          session.literalSubCtx(cur),
        )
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
    if (piece.kind === 'miss') { missPart = piece; break }
    out += engineValueToString(piece, 'inner')
  }
  return missPart ?? { kind: 'value', text: out }
}

async function driveAsync(gen: Generator<JsCall, EngineValue, JsOutcome>): Promise<EngineValue> {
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

function driveSync(gen: Generator<JsCall, EngineValue, JsOutcome>, facet: Facet): EngineValue {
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

function checkChainStart(seg: Segment, i: number, loc: SegmentLoc, facet: Facet): void {
  if (i === 0) return
  if (seg.kind === 'allinone') {
    throw new UnsupportedRuleError('AllInOne 段必须是分支首位', { ...loc, facet })
  }
}

function tryParseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

function finalize(parsed: ParsedRule, values: EngineValue[], facet: Facet, session: EvaluationSession): EngineValue {
  let value = combine(values, parsed.combinator, {
    usage: parsed.usage,
    loc: { facet, segmentIndex: -1, segmentRaw: '%%（组合符）' },
  })
  if (parsed.reverse) value = reverseList(value)
  if (session.usage === 'value' && value.kind === 'nodes') value = nodesAsString(value.nodes)
  if (parsed.replaces.length > 0) {
    value = applyReplaces(value, parsed.replaces, parsed.onlyOne, { facet }, session.interpBindings())
  }
  return value
}

function nodesAsString(nodes: Cheerio<AnyNode>): EngineValue {
  const parts: string[] = []
  for (let i = 0; i < nodes.length; i++) parts.push(nodes.eq(i).toString())
  return { kind: 'value', text: parts.join('\n') }
}

function hitsOf(v: EngineValue): number {
  switch (v.kind) {
    case 'value': return 1
    case 'list': return v.items.length
    case 'matches': return v.rows.length
    case 'nodes': return v.nodes.length
    case 'miss': return 0
  }
}

function previewOf(v: EngineValue): string {
  let s: string
  switch (v.kind) {
    case 'value': s = v.text; break
    case 'list': s = `${v.items.slice(0, 2).join(', ')}…(共${v.items.length}项)`; break
    case 'matches': s = (v.rows[0] ?? []).join('\t'); break
    case 'nodes': s = `${v.nodes.length}个节点`; break
    case 'miss': s = `miss: ${v.detail}`; break
  }
  return s.length > 80 ? s.slice(0, 80) : s
}

function stepOf(seg: Segment, loc: SegmentLoc, out: EngineValue, logs?: string[]): TraceStep {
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

function putStepOf(loc: SegmentLoc, cur: EngineValue | null): TraceStep {
  return {
    segmentIndex: loc.segmentIndex,
    segmentRaw: loc.segmentRaw,
    segmentKind: 'put',
    hits: cur === null ? null : hitsOf(cur),
    preview: cur === null ? 'put 透传（链起点，无上游值）' : previewOf(cur),
  }
}

function errorStepOf(e: unknown, seg: Segment, loc: SegmentLoc): TraceStep {
  const code: NonNullable<TraceStep['error']>['code'] =
    e instanceof UnsupportedRuleError ? 'UnsupportedRuleError'
      : e instanceof JsSandboxError ? 'JsSandboxError'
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
