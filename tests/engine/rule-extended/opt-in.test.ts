import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnsupportedRuleError } from '../../../src/engine/errors.js'
import { defaultRuleCompiler, RULE_VERSION, compileExtendedRule } from '../../../src/engine/compiler.js'
import { evaluate } from '../../../src/engine/evaluate.js'
import { lex } from '../../../src/engine/rule/lexer.js'
import { parseCst } from '../../../src/engine/rule/parser.js'
import type { CstNode } from '../../../src/engine/rule/parser.js'

/**
 * opt-in 隔离门：extended 只能经 `compiler.compileExtendedRule`（唯一独立入口）进入，
 * **不挂 `RuleCompiler` 方法、不读档位开关、不接缓存**；默认 compat 路径零改动。
 */

/** 一颗 CST 里 error 节点的数量（递归取全部节点）。 */
function errorNodeCount(node: CstNode): number {
  let count = node.kind === 'error' ? 1 : 0
  for (const child of node.children) count += errorNodeCount(child)
  return count
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('compileExtendedRule：唯一独立入口', () => {
  it('a||b&&c 产出 mode=extended 的嵌套 Plan（只此入口收）', () => {
    const plan = compileExtendedRule('a||b&&c')
    expect(plan.mode).toBe('extended')
    expect(plan.pieces).toHaveLength(1)
    expect(plan.pieces[0]?.tree).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'combine', op: '&&' }],
    })
  })

  it('不挂 RuleCompiler 方法（组合根不把 opt-in 扩成缺省档）', () => {
    expect('compileExtendedRule' in defaultRuleCompiler).toBe(false)
  })

  it('不接档位开关：档位环境变量已退役，设任何值都不影响 extended 入口', () => {
    vi.stubEnv('DSH_RULE_FRONTEND', 'bogus')
    const first = compileExtendedRule('a||b&&c')
    vi.stubEnv('DSH_RULE_FRONTEND', 'new')
    expect(compileExtendedRule('a||b&&c')).toEqual(first)
  })

  it('不接缓存：同一串两次调用返回两个独立产物（深等但不同一）', () => {
    const first = compileExtendedRule('a||b&&c')
    const second = compileExtendedRule('a||b&&c')
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second.pieces[0]).not.toBe(first.pieces[0])
  })
})

describe('默认 compat 路径零改动', () => {
  const mixed = 'a||b&&c'

  it('parseCst 缺省与显式 combinatorMode=compat 逐字段同值（默认行为未被改写）', () => {
    expect(parseCst(lex(mixed), 'rule')).toEqual(parseCst(lex(mixed), 'rule', { combinatorMode: 'compat' }))
  })

  it('compat CST 仍把混用裹成 error 节点；extended CST 不裹', () => {
    expect(errorNodeCount(parseCst(lex(mixed), 'rule'))).toBe(1)
    expect(errorNodeCount(parseCst(lex(mixed), 'rule', { combinatorMode: 'extended' }))).toBe(0)
  })

  it('缺省 RuleCompiler 对混用串仍解析期拒（extended 未接线到缺省档）', () => {
    expect(() => defaultRuleCompiler.compile(mixed, 'rule', 'list')).toThrow(UnsupportedRuleError)
  })

  it('evaluate 缺省入口对混用串仍拒（求值面未启用 extended）', async () => {
    await expect(evaluate(mixed, { html: '' })).rejects.toThrow(UnsupportedRuleError)
  })

  it('RULE_VERSION 抬到 5（extended 产物的代际分键；键模板不动）', () => {
    expect(RULE_VERSION).toBe(5)
  })
})
