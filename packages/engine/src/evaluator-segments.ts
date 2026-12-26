import type { ChainSegment } from './evaluator.js'
import type { EngineValue, SegmentLoc } from './types.js'
import type { EvaluationSession } from './evaluator.js'
import { evalCss } from './css.js'
import { evalDefault, isGetValueSegment } from './select.js'
import { evalJsonPath } from './jsonpath.js'
import { evalXPath } from './xpath.js'
import { evalAllInOne } from './allinone.js'
import { evalGetVar } from './variables.js'
import { engineValueToString } from './js-utils.js'
import { RuleEvalError } from './errors.js'
import { hitsOf, isMissOrEmptyList, tryParseJson } from './evaluator-support.js'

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
  evaluate(
    seg: Extract<ChainSegment, { kind: 'css' }>,
    cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue {
    if (cur !== null && isMissOrEmptyList(cur)) return cur
    return evalCss(seg, session.$(), session.requireNodes(cur, loc), loc, session.facet, cur === null)
  }
}

class XPathSegmentEvaluator implements SegmentEvaluator<'xpath'> {
  readonly kind = 'xpath'
  evaluate(
    seg: Extract<ChainSegment, { kind: 'xpath' }>,
    cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue {
    if (cur !== null && isMissOrEmptyList(cur)) return cur
    const ctxNodes = cur === null ? session.$().root() : session.requireNodes(cur, loc)
    // 链首段（cur === null）的当前内容就是整段上下文原文：单 `/` 的片段 / 整页起点裁决要看原文（cheerio
    // 把片段也包成 html，DOM 分不出两者）。其余段的单 `/` 仍从当前节点走子步，故只在链首段给原文。
    return evalXPath(seg, session.$(), ctxNodes, loc, session.facet, cur === null ? session.pageText() : undefined)
  }
}

class DefaultSegmentEvaluator implements SegmentEvaluator<'default'> {
  readonly kind = 'default'
  evaluate(
    seg: Extract<ChainSegment, { kind: 'default' }>,
    cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue {
    if (cur !== null && isMissOrEmptyList(cur)) return cur
    const propName =
      seg.mode === 'attr'
        ? seg.arg
        : (seg.mode === 'href' ||
              seg.mode === 'src' ||
              seg.mode === 'id' ||
              seg.mode === 'class' ||
              seg.mode === 'tag' ||
              seg.mode === 'text' ||
              seg.mode === 'content') &&
            (seg.arg === null || seg.arg === '')
          ? seg.mode
          : null
    const jsonBase = propName !== null && seg.index === null && !seg.exclude ? session.jsonObjectOf(cur) : undefined
    if (jsonBase !== undefined) return evalJsonPath(`$.${propName}`, jsonBase, loc, session.facet)
    const nodes = cur === null && isGetValueSegment(seg) ? session.$().root() : session.requireNodes(cur, loc)
    return evalDefault(seg, session.$(), nodes, loc, session.facet, cur === null)
  }
}

class JsonPathSegmentEvaluator implements SegmentEvaluator<'jsonpath'> {
  readonly kind = 'jsonpath'
  evaluate(
    seg: Extract<ChainSegment, { kind: 'jsonpath' }>,
    cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue {
    if (cur?.kind === 'miss') return cur
    if (cur === null) return evalJsonPath(seg.path, session.jsonData(), loc, session.facet)
    if (cur.kind === 'value') return evalJsonPath(seg.path, tryParseJson(cur.text), loc, session.facet)
    if (cur.kind === 'list') {
      const items: string[] = []
      let misses = 0
      for (const it of cur.items) {
        const v = evalJsonPath(seg.path, tryParseJson(it), loc, session.facet)
        if (v.kind === 'miss') {
          misses++
          continue
        }
        if (v.kind === 'list') {
          items.push(...v.items)
          continue
        }
        items.push(engineValueToString(v, 'inner'))
      }
      if (cur.items.length === 0) return { kind: 'list', items: [] }
      return misses === cur.items.length
        ? { kind: 'miss', detail: 'jsonpath 中链逐项求值全部未命中' }
        : { kind: 'list', items }
    }
    throw new RuleEvalError('jsonpath 段上游是节点集/正则结果，无法按 JSON 求值', {
      ...loc,
      facet: session.facet,
      hits: hitsOf(cur),
    })
  }
}

class AllInOneSegmentEvaluator implements SegmentEvaluator<'allinone'> {
  readonly kind = 'allinone'
  evaluate(
    seg: Extract<ChainSegment, { kind: 'allinone' }>,
    _cur: EngineValue | null,
    session: EvaluationSession,
    loc: SegmentLoc,
  ): EngineValue {
    return evalAllInOne(seg, session.pageText(), loc, session.facet)
  }
}

class GetVarSegmentEvaluator implements SegmentEvaluator<'getvar'> {
  readonly kind = 'getvar'
  evaluate(
    seg: Extract<ChainSegment, { kind: 'getvar' }>,
    _cur: EngineValue | null,
    session: EvaluationSession,
  ): EngineValue {
    return evalGetVar(seg.name, session.ctx)
  }
}

export class SegmentRegistry {
  private readonly evaluators: { [K in ChainSegment['kind']]?: SegmentEvaluator<K> } = {}

  register<K extends ChainSegment['kind']>(evaluator: SegmentEvaluator<K>): this {
    Object.assign(this.evaluators, { [evaluator.kind]: evaluator })
    return this
  }

  resolve<K extends ChainSegment['kind']>(kind: K): SegmentEvaluator<K> {
    const evaluator = this.evaluators[kind]
    if (evaluator === undefined) {
      throw new Error(`未注册的链段求值器：${kind}`)
    }
    return evaluator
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
