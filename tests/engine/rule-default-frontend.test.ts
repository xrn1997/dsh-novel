import { afterEach, describe, expect, it, vi } from 'vitest'
import { RuleCompiler, compileRulePlan } from '@dsh-novel/engine/compiler.js'
import { RuleEvaluator } from '@dsh-novel/engine/evaluator.js'

/**
 * 唯一编译入口的调用面钉子（删旧后）：
 * - 生产 `compile` 的形参是**四参**（rule / facet / usage / modeHint），没有第 5 档位形参；
 * - 档位环境变量随删旧退役：`DSH_RULE_FRONTEND` 设任何值（含 `legacy` 与非法值）都不改产物、不抛。
 *   回退通道不再是环境变量，而是回到删旧前的提交（`git revert`）。
 */
describe('RuleCompiler 唯一入口的调用面', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('生产两处直调不传档位（compile(rule, facet, usage, modeHint) 四参）', async () => {
    const arity: number[] = []
    const plan = compileRulePlan('div.a@text')
    const double = {
      size: 0,
      clear() {
        /* 替身不需要缓存 */
      },
      compile(...args: unknown[]) {
        arity.push(args.length)
        return plan
      },
    }
    const ev = new RuleEvaluator(double as never)
    await ev.evaluate('div.a@text', { html: '<div class="a">x</div>' }, 'rule', 'list')
    await ev.evaluateWithTrace('div.a@text', { html: '<div class="a">x</div>' }, 'rule', 'list')
    expect(arity).toEqual([4, 4])
  })

  it('档位环境变量退役：设 legacy / 非法值都不改产物、不抛', () => {
    const rule = 'class.item@text##x'
    for (const value of ['legacy', 'shadow', 'dual', 'bogus', ' new ']) {
      vi.stubEnv('DSH_RULE_FRONTEND', value)
      const compiler = new RuleCompiler()
      expect(
        () => compiler.compile(rule, 'rule', 'value'),
        `环境变量 ${JSON.stringify(value)} 不应再被读`,
      ).not.toThrow()
      expect(compiler.compile(rule, 'rule', 'value'), `环境变量 ${JSON.stringify(value)} 不改产物`).toEqual(
        compileRulePlan(rule, 'rule', 'value'),
      )
    }
  })
})
