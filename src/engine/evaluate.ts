import type { EngineValue, EvalContext, Facet, ParsedRule, RuleUsage } from './types.js'
import { defaultRuleEvaluator } from './evaluator.js'
import type { TraceResult, TraceStep } from './evaluator.js'

export type { TraceStep, TraceResult }

/**
 * 总装求值薄门面：委托给面向对象内核 `defaultRuleEvaluator`。
 * 保持 `evaluate` / `evaluateWithTrace` 既有公开签名不变。
 */
export function evaluate(
  rule: ParsedRule | string,
  ctx: EvalContext,
  facet: Facet = 'rule',
  usage: RuleUsage = 'list',
): Promise<EngineValue> {
  return defaultRuleEvaluator.evaluate(rule, ctx, facet, usage)
}

/** 带段级 trace 的求值：委托给 `defaultRuleEvaluator`。 */
export function evaluateWithTrace(
  rule: string,
  ctx: EvalContext,
  facet: Facet = 'rule',
  usage: RuleUsage = 'list',
): Promise<TraceResult> {
  return defaultRuleEvaluator.evaluateWithTrace(rule, ctx, facet, usage)
}
