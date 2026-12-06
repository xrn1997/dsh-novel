import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnsupportedRuleError } from '../../../src/engine/errors.js'
import { compileExtendedRule } from '../../../src/engine/compiler.js'
import { evaluate, evaluateExtended } from '../../../src/engine/evaluate.js'
import { DIAG_CODES } from '../../../src/engine/rule/diagnostics.js'
import { EXT_UNSUPPORTED_BRANCH } from '../../../src/engine/rule/extended.js'
import type { ExtendedNodePlan } from '../../../src/engine/rule/extended.js'

/**
 * E2 / C6 惰性分支门：`||` 命中即停、坏支（延迟错误叶）只在被求值到时抛；
 * `&&` 逐支求值不短路；调用计数证明被短路的后支一次求值都没有发生；compat 同串仍解析期拒。
 *
 * 「坏支」取 `<js>foo`（内联 js 缺 `</js>`）：它是 analyze 拒收 → 只有 `||` 非最左操作数才收成
 * error 叶。`:badge(` 的坏支形态**因用途而异**（value 用途下 `:伪类(` 是选择器语法、不是解析期拒收，
 * 见 `semantic.analyzePieceBody` 的 AllInOne 短路与 `ADR-0149`），故 `:badge(` 的惰性用例走 list 用途。
 */

/** 被 js 沙箱求值的次数（`evalJs` 包装只在测试里计数，其余行为透传真实现）。 */
let jsCallCount = 0

vi.mock('../../../src/engine/js-sandbox.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/engine/js-sandbox.js')>()
  return {
    ...actual,
    evalJs: async (call: Parameters<typeof actual.evalJs>[0]) => {
      jsCallCount += 1
      return actual.evalJs(call)
    },
  }
})

afterEach(() => {
  jsCallCount = 0
})

const html = '<div class="x">OK</div>'

/** 组合树里全部 error 叶的 diagnostic code（先序）。 */
function collectErrorCodes(node: ExtendedNodePlan | undefined): string[] {
  if (node === undefined) return []
  if (node.kind === 'error') return [node.diagnostic.code]
  if (node.kind === 'combine') return node.operands.flatMap(collectErrorCodes)
  return []
}

describe('extended || 惰性：命中即停，坏支不求值', () => {
  it('good||bad：好支命中，后支的未识别语法一次都不抛', async () => {
    const value = await evaluateExtended('div.x@text||<js>foo', { html }, 'rule', 'value')
    expect(value).toEqual({ kind: 'value', text: 'OK' })
  })

  it('good||bad（list 用途的 `:badge(` 形态）：好支命中即返回单值，坏支不抛', async () => {
    const value = await evaluateExtended('div.x@text||:badge(', { html }, 'rule', 'list')
    expect(value).toEqual({ kind: 'value', text: 'OK' })
  })

  it('bad||good：坏支在可跳过位置之外，编译期先抛（宁炸不猜）', async () => {
    await expect(evaluateExtended('<js>foo||div.x@text', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('bad：没有可短路的前支可躲，直接抛', async () => {
    await expect(evaluateExtended('<js>foo', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('good||emptyBad：好支未命中（空好支）时继续到坏支，坏支被求值到即抛', async () => {
    await expect(evaluateExtended('div.none@text||<js>foo', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('good||（右空操作数）：好支命中即短路，空操作数的延迟 error 叶不求值', async () => {
    const value = await evaluateExtended('div.x@text||', { html }, 'rule', 'value')
    expect(value).toEqual({ kind: 'value', text: 'OK' })
  })

  it('empty||（右空操作数）：好支未命中时坏叶被求值到即抛，不静默返回整页文本', async () => {
    // 修前：`||` 右侧空支在扩展树求值里以页面文本兜底，好支 Miss 时静默把整页当结果。
    await expect(evaluateExtended('div.none@text||', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('bad&&good：&& 逐支求值（无短路），坏支抛', async () => {
    await expect(evaluateExtended('<js>foo&&div.x@text', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('brief 的 `&&:badge(` 形态走 list 用途：错误不在可跳过位置，编译期抛', async () => {
    await expect(evaluateExtended('div.x@text&&:badge(', { html }, 'rule', 'list'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('good||bad&&bad2：&& 整棵子树可被前支短路，坏叶不抛', async () => {
    const value = await evaluateExtended('div.x@text||div.y@text&&<js>foo', { html }, 'rule', 'value')
    expect(value).toEqual({ kind: 'value', text: 'OK' })
  })

  it('好支未命中时 && 子树被求值到坏叶：抛（短路只放过真的没被求值到的支）', async () => {
    await expect(evaluateExtended('div.none@text||div.x@text&&<js>foo', { html }, 'rule', 'value'))
      .rejects.toThrow(UnsupportedRuleError)
  })

  it('error 叶的 diagnostic.code 在 DIAG_CODES 名册内（T4 带回的 Important）', () => {
    const tree = compileExtendedRule('a||<js>foo', 'rule', 'value').pieces[0]?.tree
    const codes = collectErrorCodes(tree)
    expect(codes).toEqual([EXT_UNSUPPORTED_BRANCH])
    expect(DIAG_CODES[EXT_UNSUPPORTED_BRANCH]).toEqual({ severity: 'error', radius: 'throw' })
  })

  it('compat 对同一串仍解析期拒（惰性只在 extended opt-in 档）', async () => {
    await expect(evaluate('a||b&&c', { html })).rejects.toThrow(UnsupportedRuleError)
  })
})

describe('extended 惰性：调用计数证明后支未被解释', () => {
  it('好支命中：后支 js 一次求值都没有发生', async () => {
    const value = await evaluateExtended('div.x@text||<js>1</js>', { html }, 'rule', 'value')
    expect(value).toEqual({ kind: 'value', text: 'OK' })
    expect(jsCallCount).toBe(0)
  })

  it('好支未命中：后支 js 才求值一次（对照，证明计数真的在计）', async () => {
    await evaluateExtended('div.none@text||<js>1</js>', { html }, 'rule', 'value')
    expect(jsCallCount).toBe(1)
  })

  it('&& 无短路：两支 js 各求值一次', async () => {
    await evaluateExtended('<js>1</js>&&<js>2</js>', { html }, 'rule', 'value')
    expect(jsCallCount).toBe(2)
  })

  it('好支是空 List（非 Miss）：不短路，后支 js 求值一次并接续其值', async () => {
    // 空 List ≠ Miss：`||` 只短路「命中」，空 List 要继续向右，否则空首支会吞掉后支。
    // 取值用途下 `div.x@data-missing` 是空 List（列表用途下同一串是 Miss，两值不折叠）。
    expect(await evaluate('div.x@data-missing', { html }, 'rule', 'value'))
      .toEqual({ kind: 'list', items: [] })
    const value = await evaluateExtended('div.x@data-missing||<js>1</js>', { html }, 'rule', 'value')
    expect(jsCallCount).toBe(1)
    expect(value).toEqual({ kind: 'value', text: '1' })
  })
})
