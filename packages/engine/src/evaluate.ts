import type { EngineValue, EvalContext, Facet, ParsedRule, RuleUsage } from './types.js'
import { compileExtendedRule } from './compiler.js'
import { defaultRuleEvaluator } from './evaluator.js'
import type { TraceResult, TraceStep } from './evaluator.js'

export type { TraceStep, TraceResult }

/** extended Plan 的入口类型：以 `compileExtendedRule` 的返回值为单点。 */
type ExtendedPlan = ReturnType<typeof compileExtendedRule>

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

/**
 * extended 求值唯一入口：字符串先经 `compileExtendedRule`（独立 opt-in 入口，不进缓存）编译成 Plan，
 * 已编译 Plan 直接求值。不读写缺省档、不设 `EvalContext` 开关；`||` 惰性由求值树负责。
 */
export async function evaluateExtended(
  rule: ExtendedPlan | string,
  ctx: EvalContext,
  facet: Facet = 'rule',
  usage: RuleUsage = 'list',
): Promise<EngineValue> {
  if (typeof rule === 'string') {
    const plan = compileExtendedRule(rule, facet, usage)
    return defaultRuleEvaluator.evaluateExtended(plan, ctx, facet, usage)
  }
  // Plan 已带编译期用途：以 `plan.usage` 为准，不让缺省形参把 value Plan 当 list 求值
  // （字符串入口的 usage 仍由调用方给，保持既有签名与语义）。
  return defaultRuleEvaluator.evaluateExtended(rule, ctx, facet, rule.usage)
}
