import { describe, expect, it } from 'vitest'
import type { CombineNodeIR, ExtendedRuleIR } from '../../../src/engine/rule/extended.js'
import { parseExtended, printExtended } from '../../../src/engine/rule/extended.js'
import { EXTENDED_CASES } from './cases.js'

/**
 * 规范打印门：extended IR → 规范串 → 重读 IR（去 span 深等）+ 幂等。
 *
 * 规范形不是字节等价：段文本取 `raws` 原样、尾按两两配对重建（`@` 段界前缀可能被收掉）。
 * 判据是重读后 IR 逐字段同值、且第二次打印与第一次逐字节同。
 */

/** 去掉全部 `span` 键后的 JSON 视图（IR 的 span 只在解析现场有意义；重读串的偏移天然不同）。 */
function withoutSpans(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key: string, val: unknown) => (key === 'span' ? undefined : val))) as unknown
}

/** `&&` 节点下不得出现 `||` 子节点（优先级文法不可达；破合同即抛）。 */
function assertNoOrUnderAnd(node: CombineNodeIR): void {
  if (node.kind !== 'combine') return
  if (node.op === '&&') {
    for (const operand of node.operands) {
      if (operand.kind === 'combine' && operand.op === '||') {
        throw new Error('规范打印合同被破坏：|| 成了 && 的子节点（文法不可达）')
      }
    }
  }
  for (const operand of node.operands) assertNoOrUnderAnd(operand)
}

function reread(printed: string, usage: 'list' | 'value'): ExtendedRuleIR {
  return parseExtended(printed, 'rule', usage)
}

describe('规范打印：重读去 span 深等 + 幂等', () => {
  for (const c of EXTENDED_CASES) {
    it(`${c.id}：${JSON.stringify(c.rule)}（${c.usage}）`, () => {
      const ir = parseExtended(c.rule, 'rule', c.usage)
      const printed = printExtended(ir)
      const rereadIr = reread(printed, c.usage)
      expect(withoutSpans(rereadIr), `规范串 ${JSON.stringify(printed)}`).toEqual(withoutSpans(ir))
      expect(printExtended(rereadIr), '规范打印幂等').toBe(printed)
      for (const piece of ir.pieces) assertNoOrUnderAnd(piece.tree)
    })
  }

  it('保护区的 || 原样留在串里（不被当组合符）', () => {
    const printed = printExtended(parseExtended('a||b&&c<js>x||y</js>', 'rule', 'list'))
    expect(printed).toContain('<js>x||y</js>')
  })

  it('error 叶原样回写 raw', () => {
    const printed = printExtended(parseExtended('a||:badge(', 'rule', 'list'))
    expect(printed).toBe('a||:badge(')
    // 重读仍是同一错误叶，打印不再漂移
    expect(printExtended(parseExtended(printed, 'rule', 'list'))).toBe(printed)
  })

  it('片尾：## 两两配对、### 收口都从规范串重读得到', () => {
    const tailed = printExtended(parseExtended('a||b&&c##p##r', 'rule', 'list'))
    expect(tailed).toBe('a||b&&c##p##r')
    const onlyOne = printExtended(parseExtended('a||b&&c###', 'rule', 'list'))
    expect(onlyOne).toBe('a||b&&c###')
  })

  it('规范串的树保持优先级（|| 的子节点 && 不丢层）', () => {
    const tree = parseExtended(printExtended(parseExtended('a||b&&c', 'rule', 'list')), 'rule', 'list').pieces[0]?.tree
    expect(tree).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'combine', op: '&&' }],
    })
  })

  it('多片：逐片打印/重读保住片界、片尾与 `<js>`/`@js:` 片', () => {
    for (const rule of ['a||b##p<js>x</js>##q', 'a||b##p@js:result']) {
      const ir = parseExtended(rule, 'rule', 'list')
      expect(ir.pieces.length, `规则「${rule}」应切成多片`).toBeGreaterThan(1)
      const printed = printExtended(ir)
      const rereadIr = parseExtended(printed, 'rule', 'list')
      expect(rereadIr.pieces, `规范串 ${JSON.stringify(printed)} 的片数`).toHaveLength(ir.pieces.length)
      expect(withoutSpans(rereadIr), `规范串 ${JSON.stringify(printed)}`).toEqual(withoutSpans(ir))
      expect(printExtended(rereadIr), '多片规范打印幂等').toBe(printed)
    }
  })

  it('片根带位移前缀的纯尾片（-##foo##bar / +##foo##bar）正常成空支并往返', () => {
    for (const rule of ['-##foo##bar', '+##foo##bar']) {
      const ir = parseExtended(rule, 'rule', 'value')
      expect(ir.pieces[0]?.replaces).toEqual([{ pattern: 'foo', flags: '', replacement: 'bar' }])
      const printed = printExtended(ir)
      const rereadIr = parseExtended(printed, 'rule', 'value')
      expect(withoutSpans(rereadIr)).toEqual(withoutSpans(ir))
    }
  })
})
