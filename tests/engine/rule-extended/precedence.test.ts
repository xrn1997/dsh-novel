import { describe, expect, it } from 'vitest'
import { UnsupportedRuleError } from '../../../src/engine/errors.js'
import { analyze } from '../../../src/engine/rule/semantic.js'
import type { CombineNodeIR } from '../../../src/engine/rule/extended.js'
import { parseExtended } from '../../../src/engine/rule/extended.js'
import { lex } from '../../../src/engine/rule/lexer.js'
import { parseCst } from '../../../src/engine/rule/parser.js'
import { EXTENDED_CASES } from './cases.js'

/**
 * E1 的优先级门：`&&` 紧于 `||`（左结合、同 op 展平），`%%` 不进优先级表，
 * 链首位移前缀不与组合符树同用（v1 子集），compat 对同一串仍解析期拒。
 *
 * 树形摘要不是断言源以外的东西：`shapeOf` 就是走同一棵 Return 树，cases 的 `tree`
 * 是人工可读的期望；两者同时比对，任何一侧漂移都会红。
 */

function treeOf(rule: string): CombineNodeIR | undefined {
  return parseExtended(rule, 'rule', 'list').pieces[0]?.tree
}

function shapeOf(node: CombineNodeIR): string {
  switch (node.kind) {
    case 'branch':
      return 'branch'
    case 'error':
      return 'error'
    case 'combine':
      return `${node.op}(${node.operands.map(shapeOf).join(', ')})`
  }
}

describe('extended 优先级：&& 紧于 ||、同 op 左结合展平', () => {
  it('a||b&&c：|| 为根，右操作数是 && 子树', () => {
    expect(treeOf('a||b&&c')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'combine', op: '&&' }],
    })
  })

  it('a&&b||c：|| 为根，左操作数是 && 子树', () => {
    expect(treeOf('a&&b||c')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'combine', op: '&&' }, { kind: 'branch' }],
    })
  })

  it('a||b||c：同 op 展平成三个操作数（不嵌套同 op）', () => {
    expect(treeOf('a||b||c')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'branch' }, { kind: 'branch' }],
    })
  })

  it('a&&b&&c：同 op 展平成三个操作数', () => {
    const tree = treeOf('a&&b&&c')
    expect(tree).toMatchObject({
      kind: 'combine',
      op: '&&',
      operands: [{ kind: 'branch' }, { kind: 'branch' }, { kind: 'branch' }],
    })
  })

  it('三层嵌套：a&&b||c&&d 的根仍是 ||、两个 && 子树', () => {
    expect(treeOf('a&&b||c&&d')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [
        { kind: 'combine', op: '&&', operands: [{ kind: 'branch' }, { kind: 'branch' }] },
        { kind: 'combine', op: '&&', operands: [{ kind: 'branch' }, { kind: 'branch' }] },
      ],
    })
  })

  it('a||b&&c||d：|| 同 op 展平跨过 && 子树', () => {
    expect(treeOf('a||b&&c||d')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'combine', op: '&&' }, { kind: 'branch' }],
    })
  })
})

describe('extended 拒收边界：%% 与链首位移前缀', () => {
  it('a%%b：%% 不进优先级表，任何位置都拒（纯 zip 走 compat）', () => {
    expect(() => parseExtended('a%%b', 'rule', 'list')).toThrowError(/%%/)
    expect(() => parseExtended('a||b%%c', 'rule', 'list')).toThrowError(/%%/)
    expect(() => parseExtended('a&&b%%c', 'rule', 'list')).toThrowError(/%%/)
  })

  it('-a||b / +a&&b：链首位移前缀与组合符树不混（v1 子集，ADR-0157）', () => {
    expect(() => parseExtended('-a||b', 'rule', 'list')).toThrowError(/-/)
    expect(() => parseExtended('+a&&b', 'rule', 'list')).toThrowError(/\+/)
    // 没有组合符时前缀仍可用（片级反向不依赖树）
    expect(() => parseExtended('-a', 'rule', 'list')).not.toThrow()
  })

  it('-:a&&b（list）：AllInOne 短路先于「前缀 × 组合符」拒收，`&&` 是 pattern 文本、`-` 落 reverse', () => {
    const piece = parseExtended('-:a&&b', 'rule', 'list').pieces[0]
    expect(piece?.reverse).toBe(true)
    expect(piece?.tree).toMatchObject({
      kind: 'branch',
      branch: { segments: [{ kind: 'allinone', pattern: 'a&&b', flags: '' }] },
    })
    // value 用途的 `:` 是选择器语法，不走 AllInOne → 前缀 × 组合符仍按 v1 拒收
    expect(() => parseExtended('-:a&&b', 'rule', 'value')).toThrow(UnsupportedRuleError)
  })
})

describe('extended 拒收边界：组合树里的空操作数（v1 子集，不静默求值成整页文本）', () => {
  it('a||：可短路的右操作数缺支 → 延迟 error 叶（不是空 BranchIR）', () => {
    expect(treeOf('a||')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [{ kind: 'branch' }, { kind: 'error' }],
    })
  })

  it('||a：最左空操作数不可短路 → 编译期原样抛', () => {
    expect(() => parseExtended('||a', 'rule', 'value')).toThrowError(UnsupportedRuleError)
  })

  it('a&&：&& 无短路，右空操作数编译期原样抛', () => {
    expect(() => parseExtended('a&&', 'rule', 'value')).toThrowError(UnsupportedRuleError)
  })

  it('片根的空链片（独立净化尾 / `##tail` 片）不在此列：空支仍保留作为种子', () => {
    const pieces = parseExtended('a@text##X<js>1</js>##q', 'rule', 'value').pieces
    expect(pieces).toHaveLength(3)
    expect(pieces[2]?.tree).toMatchObject({ kind: 'branch', branch: { segments: [] } })
  })
})

describe('extended 错误分支：只在 || 的非最左操作数留 error 叶', () => {
  it('a||:badge(：右支拒收留 error 叶，不拖垮整条', () => {
    expect(treeOf('a||:badge(')).toMatchObject({
      kind: 'combine',
      op: '||',
      operands: [
        { kind: 'branch' },
        { kind: 'error', raw: ':badge(', loc: { segmentRaw: ':badge(' } },
      ],
    })
  })

  it('a&&:badge(：&& 无短路，错误不在可跳过位置，编译期原样抛', () => {
    expect(() => parseExtended('a&&:badge(', 'rule', 'list')).toThrow(UnsupportedRuleError)
  })

  it('a&&:badge(||b：&& 子树整体不可跳过，仍原样抛', () => {
    expect(() => parseExtended('a&&:badge(||b', 'rule', 'list')).toThrow(UnsupportedRuleError)
  })
})

describe('EXTENDED_CASES：树形期望与归因逐条在场', () => {
  for (const c of EXTENDED_CASES) {
    it(`${c.id}：${JSON.stringify(c.rule)}（${c.usage}）`, () => {
      expect(c.rationale).toMatch(/ADR-0153/)
      const tree = parseExtended(c.rule, 'rule', c.usage).pieces[0]?.tree
      if (tree === undefined) throw new Error(`${c.id}：extended 没有产出首片树`)
      expect(shapeOf(tree)).toBe(c.tree)
    })
  }
})

describe('compat 对同一串仍解析期拒（extended 不污染缺省路径）', () => {
  it('analyze(parseCst(...)) 对 a||b&&c 抛 UnsupportedRuleError', () => {
    expect(() => analyze(parseCst(lex('a||b&&c'), 'rule'), 'rule', 'list')).toThrow(UnsupportedRuleError)
  })
})
