import { describe, expect, it } from 'vitest'
import { EngineError } from '@dsh-novel/engine/errors.js'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import type { ParsedRule } from '@dsh-novel/engine/types.js'
import { CASES, type ConformanceCase } from './rule-conformance/cases.js'

/**
 * 规则前端 conformance **语料 C** 的回放器——characterization 基线，钉住冻结基线的可观察行为。
 *
 * 本文件只做两件事：
 * 1. 逐条回放 `CASES`：`plan` 型深相等；`throw` 型断言 `name` / `facet` / `segmentIndex` 逐字相等。
 * 2. 自检语料本身（id 唯一、条数下限）——语料被 Task 2 落盘、被 Task 5/7/9/10 消费，空表/重 id 必须当场红。
 *
 * 期望值不是本文件推的：它们来自冻结基线的真跑值（2026-12-04 冻结，见 `cases.ts` 头注释）。
 * 前端换代时若这里红，先分清是「新前端不等价（要修）」还是「旧基线本来就错（要重取并在 cases.ts 写明）」；
 * 不许为了让测试变绿去改这里的断言口径。
 */
const MIN_CASES = 35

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

  it('语料 C 自身：id 唯一、条数不少于 brief 的 35 条', () => {
    expect(CASES.length).toBeGreaterThanOrEqual(MIN_CASES)
    const ids = CASES.map((c) => c.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
