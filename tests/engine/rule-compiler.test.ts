import { describe, expect, it } from 'vitest'
import {
  RULE_VERSION,
  RuleCompiler,
  compileRulePlan,
  isPutOnlyRule,
  subRuleOf,
  usageOfChain,
} from '@dsh-novel/engine/compiler.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { CASES } from './rule-conformance/cases.js'

/**
 * 规则编译入口的门（删旧后唯一入口）：**产物版本、缓存分键、拒收不占缓存、put-only 与用途两判**。
 *
 * 判据口径：
 * - `RULE_VERSION` 进缓存键；产物形状/语义口径变化时抬它，旧键自然失效。
 * - 缓存键 = `${usage}:${modeHint ?? ''}:legado-text:${RULE_VERSION}:${rule}`：用途两档 × modeHint 有无
 *   必须落在四个不同键上，否则同串在 value/list 或 compat/json 下会互相顶掉（静默换语义）。
 * - 解析期错误不入缓存：拒收不落键，`size` 恒 0（`UnsupportedRuleError` 不占 LRU 槽）。
 * - `isPutOnlyRule` / `usageOfChain` 与解析同住编译入口：put-only 按**全片**判，用途判据只有这一处；
 *   `subRuleOf` 把文本与已定用途绑成一个值（`SubRule`）。
 */

function throwCases() {
  return CASES.filter((c) => c.expect.kind === 'throw')
}

describe('RuleCompiler 产物版本与缓存键', () => {
  it('RULE_VERSION 常量为 5（键里带它，前端产物形状变化时要抬版本分键）', () => {
    expect(RULE_VERSION).toBe(5)
  })

  it('同串 value/list × modeHint 有/无 落四键，重复调用命中不增键', () => {
    const compiler = new RuleCompiler(16)
    const rule = 'class.item@text'
    const withHint = compiler.compile(rule, 'rule', 'value', 'json')
    const withoutHint = compiler.compile(rule, 'rule', 'value')
    const listWithHint = compiler.compile(rule, 'rule', 'list', 'json')
    const listWithoutHint = compiler.compile(rule, 'rule', 'list')
    // 四个键 = 四种产物：用途两档体现在 plan.usage，modeHint 两档体现在 JSON 支的 jsonpath 段
    expect(compiler.size, '四组形参应各自成键').toBe(4)
    expect([withHint.usage, withoutHint.usage, listWithHint.usage, listWithoutHint.usage]).toEqual([
      'value',
      'value',
      'list',
      'list',
    ])
    expect(withHint.branches[0]?.segments[0]?.kind, 'value+json 的 JSONPath 支').toBe('jsonpath')
    expect(listWithHint.branches[0]?.segments[0]?.kind, 'list+json 的 JSONPath 支').toBe('jsonpath')
    expect(withoutHint.branches[0]?.segments[0]?.kind, '无 modeHint 的 compat 读法').not.toBe('jsonpath')
    expect(listWithoutHint.branches[0]?.segments[0]?.kind, '无 modeHint 的 compat 读法').not.toBe('jsonpath')
    // 行为观测缓存命中：同形参再调不新增键，且返同一产物（LRU 命中不是重建）
    expect(compiler.compile(rule, 'rule', 'value')).toBe(withoutHint)
    expect(compiler.size, '重复调用命中既有键').toBe(4)
  })

  it('解析期拒收连续两次：size 恒 0（错误不占 LRU 槽）', () => {
    const c = throwCases()[0]
    if (c === undefined) throw new Error('语料 C 没有 throw case')
    const compiler = new RuleCompiler()
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => compiler.compile(c.rule, 'rule', c.usage ?? 'list', c.mode), `第 ${attempt + 1} 次拒收`).toThrow(
        UnsupportedRuleError,
      )
    }
    expect(compiler.size, '拒收后缓存仍空').toBe(0)
  })
})

describe('isPutOnlyRule（put-only 判据住编译入口）', () => {
  it('三态：纯 @put 真、@put 后有取值段假', () => {
    expect(isPutOnlyRule('@put:{x:1}')).toBe(true)
    expect(isPutOnlyRule('@put:{x:1}@text')).toBe(false)
  })

  it('多片按全片判定（首片纯 @put、后续 js 片是取值段 → false）', () => {
    const rule = '@put:{x:1}##p<js>1</js>'
    expect(compileRulePlan(rule, 'rule').pieces, '该串应切成多片').toBeDefined()
    expect(isPutOnlyRule(rule)).toBe(false)
  })
})

describe('usageOfChain（子规则用途判据住编译入口）', () => {
  it('三态：裸选择 → list、显式取值尾 → value、裸 XPath + 取值尾 → value', () => {
    expect(usageOfChain('div.item', 'rule')).toBe('list')
    expect(usageOfChain('tag.a@onclick', 'rule')).toBe('value')
    expect(usageOfChain('//div[@id]@text', 'rule')).toBe('value')
  })

  it('subRuleOf 把文本与已定用途绑在同一个值里，forceUsage 只收 list', () => {
    expect(subRuleOf('div.a@text', 'search')).toEqual({ rule: 'div.a@text', usage: 'value' })
    expect(subRuleOf('div.a@text', 'search', 'list')).toEqual({ rule: 'div.a@text', usage: 'list' })
  })
})
