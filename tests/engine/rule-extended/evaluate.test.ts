import { describe, expect, it } from 'vitest'
import { compileExtendedRule } from '@dsh-novel/engine/compiler.js'
import { evaluate, evaluateExtended, evaluateWithTrace } from '@dsh-novel/engine/evaluate.js'

/**
 * E2 求值薄门面门：`evaluateExtended` 只从 extended 档进入（字符串走 `compileExtendedRule`，
 * Plan 直接求值）；片级收口（reverse → replaces → onlyOne）与 compat 同源，单连接符规则一值一 List
 * 都与 compat 对齐；`evaluate` / `evaluateWithTrace` 的公开签名不变。
 */

const html = '<div class="x">X</div><div class="y">Y</div>'

describe('evaluateExtended：字符串入口与已编译 Plan 等价', () => {
  it('同一串的两条入口产同一个值', async () => {
    const rule = 'div.x@text||div.y@text'
    const plan = compileExtendedRule(rule, 'rule', 'value')
    expect(await evaluateExtended(plan, { html }, 'rule', 'value')).toEqual(
      await evaluateExtended(rule, { html }, 'rule', 'value'),
    )
  })

  it('value 用途：|| 取首个命中支', async () => {
    expect(await evaluateExtended('div.x@text||div.y@text', { html }, 'rule', 'value')).toEqual({
      kind: 'value',
      text: 'X',
    })
  })

  it('list 用途：逐支推导出的列表同 compat 逐项对齐', async () => {
    const rule = 'div.x@text||div.y@text'
    expect(await evaluateExtended(rule, { html }, 'rule', 'list')).toEqual(
      await evaluate(rule, { html }, 'rule', 'list'),
    )
  })
})

describe('片级收口与 compat 同源（单连接符规则一值对齐）', () => {
  const rules = ['div.x@text||div.y@text', 'div.x@text&&div.y@text', '-div.x@text', 'div.x@text##X##Z']

  for (const rule of rules) {
    it(`${JSON.stringify(rule)}：extended 与 compat 同值（value）`, async () => {
      expect(await evaluateExtended(rule, { html }, 'rule', 'value')).toEqual(
        await evaluate(rule, { html }, 'rule', 'value'),
      )
    })
  }

  it('div.x@text||div.y@text：extended 与 compat 同值（list）', async () => {
    expect(await evaluateExtended('div.x@text||div.y@text', { html }, 'rule', 'list')).toEqual(
      await evaluate('div.x@text||div.y@text', { html }, 'rule', 'list'),
    )
  })

  it('多片 extended：`<js>` 片 + 尾 按片序求值，一值与 compat 同源', async () => {
    const ctx = { html: '<div><a>xXy</a></div>' }
    const rule = 'a@text##X<js>result + "!"</js>##Y'
    const plan = compileExtendedRule(rule, 'rule', 'value')
    expect(plan.pieces.length, '该串应切成多片（片 1 链+尾、`<js>` 片、`##Y` 尾巴片）').toBeGreaterThan(1)
    expect(await evaluateExtended(plan, ctx, 'rule', 'value')).toEqual(await evaluate(rule, ctx, 'rule', 'value'))
  })

  it('Plan 入口不传 usage：以 `plan.usage` 为准（value Plan 仍按 value 求值）', async () => {
    const plan = compileExtendedRule('div.x@text||div.y@text', 'rule', 'value')
    // 第三/四参缺省（facet='rule'、usage='list'）不得把 value Plan 当 list 求值
    expect(await evaluateExtended(plan, { html })).toEqual({ kind: 'value', text: 'X' })
    // 对照：字符串入口的 usage 仍由调用方给（缺省 list 与 compat list 同值，不跟 plan.usage 轴）
    expect(await evaluateExtended('div.x@text||div.y@text', { html })).toEqual(
      await evaluate('div.x@text||div.y@text', { html }, 'rule', 'list'),
    )
  })
})

describe('公开签名不变', () => {
  it('evaluate / evaluateWithTrace 仍是既有两个函数（thin facade 未改写）', () => {
    expect(typeof evaluate).toBe('function')
    expect(typeof evaluateWithTrace).toBe('function')
  })

  it('evaluateWithTrace 仍返回带 steps 的 trace 结果', async () => {
    const result = await evaluateWithTrace('div.x@text', { html }, 'rule', 'value')
    expect(result.value).toEqual({ kind: 'value', text: 'X' })
    expect(Array.isArray(result.steps)).toBe(true)
  })

  it('组合树非首操作数抛出错误时 segmentIndex 走支内相对段号（共享 offset 不累加，ADR-0158）', async () => {
    const bad = evaluateExtended('div.none@text@html||div.y@js:throw new Error("boom")', { html }, 'rule', 'value')
    await expect(bad).rejects.toMatchObject({ segmentIndex: 1 })
  })
})
