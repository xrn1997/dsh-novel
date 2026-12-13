import { load } from 'cheerio'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { evalJsonPath } from '@dsh-novel/engine/jsonpath.js'
import { lex } from '@dsh-novel/engine/rule/lexer.js'
import { parseCst } from '@dsh-novel/engine/rule/parser.js'
import type { CstNode } from '@dsh-novel/engine/rule/parser.js'
import { analyze } from '@dsh-novel/engine/rule/semantic.js'
import { evalXPath } from '@dsh-novel/engine/xpath.js'

const SEED = 20261213

function concatLeaves(node: CstNode): string {
  if (node.children.length === 0) return node.text ?? ''
  return node.children.map(concatLeaves).join('')
}

describe('规则引擎属性测试（PBT #1）', () => {
  it('CST 叶子拼接对任意规则串无损还原', () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom('a', '1', '.', '/', '@', '[', ']', "'", '"', '|', '&', '%', '{', '}', '<', '>', ' '),
          minLength: 0,
          maxLength: 48,
        }),
        (raw) => {
          const cst = parseCst(lex(raw), 'rule')
          expect(concatLeaves(cst)).toBe(raw)
        },
      ),
      { seed: SEED, numRuns: 120 },
    )
  })

  it('选择器内含未闭合 <js> 始终在语义期抛 UnsupportedRuleError，不回落 CSS', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', 'b', 'c', '1', '_', '-'), minLength: 1, maxLength: 10 }),
        fc.string({ unit: fc.constantFrom('a', '1', '(', ')', ';', ' '), minLength: 0, maxLength: 12 }),
        (prefix, tail) => {
          const rule = `${prefix}<js>${tail}`
          const cst = parseCst(lex(rule), 'rule')
          expect(() => analyze(cst, 'rule', 'list')).toThrow(UnsupportedRuleError)
        },
      ),
      { seed: SEED, numRuns: 50 },
    )
  })

  it('XPath 引号内的 / 与 [ ] 不分裂步骤且定位透传真实 segmentIndex', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', 'b', '0', '1', '/', '[', ']', ' '), minLength: 1, maxLength: 14 }),
        fc.integer({ min: 0, max: 9 }),
        (attrVal, segIdx) => {
          const $ = load(`<div id="r"><a data-v="${attrVal}">ok</a></div>`)
          const res = evalXPath(
            { kind: 'xpath', path: `//a[@data-v='${attrVal}']/text()` },
            $,
            $.root(),
            { segmentIndex: segIdx, segmentRaw: `//a[@data-v='${attrVal}']/text()` },
            'toc',
          )
          expect(res).toEqual({ kind: 'value', text: 'ok' })

          try {
            evalXPath(
              { kind: 'xpath', path: '//a/@href/span' },
              $,
              $.root(),
              { segmentIndex: segIdx, segmentRaw: '//a/@href/span' },
              'toc',
            )
            throw new Error('应当抛出 UnsupportedRuleError')
          } catch (e) {
            expect(e).toBeInstanceOf(UnsupportedRuleError)
            expect((e as UnsupportedRuleError).segmentIndex).toBe(segIdx)
            expect((e as UnsupportedRuleError).facet).toBe('toc')
          }
        },
      ),
      { seed: SEED, numRuns: 50 },
    )
  })

  it('XPath 命中空属性容器返回空列表、零元素路径返回 miss', () => {
    const $ = load('<div><a>no-attr</a></div>')
    const emptyAttr = evalXPath(
      { kind: 'xpath', path: '//a/@href' },
      $,
      $.root(),
      { segmentIndex: 0, segmentRaw: '//a/@href' },
      'detail',
    )
    expect(emptyAttr).toEqual({ kind: 'list', items: [] })

    const missingElem = evalXPath(
      { kind: 'xpath', path: '//span/@href' },
      $,
      $.root(),
      { segmentIndex: 0, segmentRaw: '//span/@href' },
      'detail',
    )
    expect(missingElem.kind).toBe('miss')
  })

  it('JSONPath 带括号的引号属性名正确读取，脚本括号继续拒绝', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: fc.constantFrom('a', 'b', '1', '_', '-'), minLength: 1, maxLength: 8 }),
        fc.string({ unit: fc.constantFrom('c', 'd', '2'), minLength: 1, maxLength: 6 }),
        fc.string({ minLength: 1, maxLength: 16 }),
        (left, right, val) => {
          const key = `${left}(${right})`
          const data = { [key]: val, obj: {} }
          const res = evalJsonPath(`$['${key}']`, data, { segmentIndex: 0, segmentRaw: `$['${key}']` }, 'detail')
          expect(res).toEqual({ kind: 'value', text: val })

          const emptyObjWild = evalJsonPath('$.obj.*', data, { segmentIndex: 0, segmentRaw: '$.obj.*' }, 'search')
          expect(emptyObjWild).toEqual({ kind: 'list', items: [] })

          expect(() => evalJsonPath('$[(a)]', data, { segmentIndex: 0, segmentRaw: '$[(a)]' }, 'detail')).toThrow(
            UnsupportedRuleError,
          )
        },
      ),
      { seed: SEED, numRuns: 50 },
    )
  })
})
