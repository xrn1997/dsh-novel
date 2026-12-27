import { describe, expect, it } from 'vitest'
import { EngineError } from '@dsh-novel/engine/errors.js'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import type { ParsedRule } from '@dsh-novel/engine/types.js'
import { CASES, type ConformanceCase } from './rule-conformance/cases.js'

function parseCase(c: ConformanceCase): ParsedRule {
  return compileRulePlan(c.rule, 'rule', c.usage, c.mode)
}

/**
 * 取解析期抛出的错误，并把它收窄成 `EngineError`：`throw` 型期望的前提是「带段级定位的引擎错误」，
 * 若抛的是别的形状（原生 TypeError、字符串……），在 `id` 可定位的报错里失败，而不是断言到一半才炸。
 */
function thrownOf(c: ConformanceCase): EngineError {
  try {
    parseCase(c)
  } catch (err) {
    if (!(err instanceof EngineError)) {
      throw new Error(`语料 C ${c.id}：抛出物不是 EngineError（实际类型 ${typeof err}）`, { cause: err })
    }
    return err
  }
  expect.unreachable(`语料 C ${c.id}：期望解析期抛错，实际返回了计划`)
}

describe('规则前端 conformance 基线（语料 C，冻结）', () => {
  for (const c of CASES) {
    it(`语料 C ${c.id}`, () => {
      if (c.expect.kind === 'plan') {
        expect(parseCase(c)).toEqual(c.expect.plan)
        return
      }
      const err = thrownOf(c)
      expect(err.name).toBe(c.expect.name)
      expect(err.facet).toBe(c.expect.facet)
      expect(err.segmentIndex).toBe(c.expect.segmentIndex)
    })
  }

  it('语料标识唯一，覆盖成功与拒收、列表与取值、普通与 JSON 模式', () => {
    expect(new Set(CASES.map((c) => c.expect.kind))).toEqual(new Set(['plan', 'throw']))
    expect(new Set(CASES.map((c) => c.usage ?? 'list'))).toEqual(new Set(['list', 'value']))
    expect(CASES.some((c) => c.mode === 'json')).toBe(true)
    const ids = CASES.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
