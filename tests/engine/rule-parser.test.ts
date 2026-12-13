import { describe, expect, it } from 'vitest'
import { LEX_UNCLOSED_JS_BLOCK, lex } from '@dsh-novel/engine/rule/lexer.js'
import { PARSE_MIXED_COMBINATOR, parseCst } from '@dsh-novel/engine/rule/parser.js'
import type { CstNode } from '@dsh-novel/engine/rule/parser.js'
import { CASES } from './rule-conformance/cases.js'

/**
 * 规则 parser 的门：**无损 CST**（叶 text 顺序拼接 = 原串、span 逐字节覆盖）+ **段界上下文**（引号/方括号
 * 深度、XPath 头、模板态、链内联 `js:`、`@@`、未闭合 `<js>`）与 **compat 拒收对齐**（混用组合符产 error 节点、
 * 段级坏点不吞兄弟）。
 *
 * 本文件只钉 parser 的**结构事实**：段 kind 判定、模式启发式、现状 `ParsedRule` 的等价性归 Task 8/10。
 * 故这里的断言是「CST 里有哪个节点、它的 span 覆盖哪一段、叶怎么拼回原文」，不是「解析产物等于什么」。
 */

// ── 取叶与拼串 ────────────────────────────────────────────────────────

/** 取一个叶的 text；缺了直接抛——测试里不写非空断言，也不把「叶缺 text」读成通过。 */
function leafText(leaf: CstNode): string {
  if (leaf.text === undefined) throw new Error(`叶 ${leaf.kind} 没有 text（span ${JSON.stringify(leaf.span)}）`)
  return leaf.text
}

/** 先序遍历取全部叶（有 `text` 且没有子节点的节点即叶；空 branch/tail 这类结构节点不算叶）。 */
function leaves(node: CstNode): CstNode[] {
  if (node.text !== undefined && node.children.length === 0) return [node]
  const out: CstNode[] = []
  for (const child of node.children) out.push(...leaves(child))
  return out
}

/** 无损拼串：叶 text 顺序拼接。 */
function concatLeafText(node: CstNode): string {
  return leaves(node).map(leafText).join('')
}

/** 取指定 kind 的全部后代（含自身）。 */
function nodesOfKind(node: CstNode, kind: string): CstNode[] {
  const out: CstNode[] = []
  const walk = (n: CstNode): void => {
    if (n.kind === kind) out.push(n)
    for (const child of n.children) walk(child)
  }
  walk(node)
  return out
}

/** 取唯一一个指定 kind 的节点；多了/少了都炸，免得「找到第一个就算」。 */
function nodeOfKind(node: CstNode, kind: string): CstNode {
  const found = nodesOfKind(node, kind)
  if (found.length !== 1) throw new Error(`期望恰好 1 个 ${kind} 节点，实际 ${found.length} 个`)
  const first = found[0]
  if (first === undefined) throw new Error(`期望 1 个 ${kind} 节点，实际 0 个`)
  return first
}

/** 唯一 `chain` 节点。 */
function chainOf(node: CstNode): CstNode {
  return nodeOfKind(node, 'chain')
}

/** 节点的直接 branch 子节点（CST 没有嵌套 branch）。 */
function branchesOf(node: CstNode): CstNode[] {
  return node.children.filter((child) => child.kind === 'branch')
}

/** 第一个 branch 子节点；缺了直接抛，不拿父节点当替身。 */
function firstBranch(node: CstNode): CstNode {
  const branch = branchesOf(node)[0]
  if (branch === undefined) throw new Error('缺 branch 节点')
  return branch
}

/** 段节点的 Task 8 视角 raw：`@@` 折叠叶按语义记一个 `@`，其余叶按原文。 */
function segmentRaw(segment: CstNode): string {
  return leaves(segment)
    .map((leaf) => (leaf.kind === 'atLiteral' ? '@' : leafText(leaf)))
    .join('')
}

/** 分支里全部段的 raw（按出现序，跳过段界与 trim 空片）。 */
function branchRaws(branch: CstNode): string[] {
  return branch.children.filter((child) => child.kind === 'segment').map(segmentRaw)
}

/** 字符串在规则里的偏移（`indexOf` 可读性比硬编码数字安全）。 */
function at(rule: string, needle: string, from = 0): number {
  const index = rule.indexOf(needle, from)
  if (index === -1) throw new Error(`规则串「${rule}」里找不到「${needle}」`)
  return index
}

/** 节点 span 覆盖的原文。 */
function spanText(rule: string, node: CstNode): string {
  return rule.slice(node.span.start.offset, node.span.end.offset)
}

/** offset → 行列（与 lexer 同口径：1 起、`\n` 换行、列归 1）。 */
function posOf(rule: string, offset: number): { offset: number; line: number; col: number } {
  let line = 1
  let col = 1
  for (let i = 0; i < offset; i++) {
    if (rule.charCodeAt(i) === 10) {
      line++
      col = 1
    } else {
      col++
    }
  }
  return { offset, line, col }
}

/**
 * 无损前置全量断言：根 kind/span、叶逐字节覆盖原串、相邻叶首尾相接、行列与 lexer 同口径、
 * 每个内部节点的 span 覆盖其子节点的 span。
 */
function expectLossless(rule: string): CstNode {
  const cst = parseCst(lex(rule), 'rule')

  expect(cst.kind).toBe('rule')
  expect(cst.span.start).toEqual({ offset: 0, line: 1, col: 1 })
  expect(cst.span.end).toEqual(posOf(rule, rule.length))
  expect('file' in cst.span).toBe(false)

  const checkSpans = (n: CstNode): void => {
    for (const child of n.children) {
      expect(child.span.start.offset, `${child.kind} 起点越出父 ${n.kind}`).toBeGreaterThanOrEqual(n.span.start.offset)
      expect(child.span.end.offset, `${child.kind} 终点越出父 ${n.kind}`).toBeLessThanOrEqual(n.span.end.offset)
      checkSpans(child)
    }
  }
  checkSpans(cst)

  let cursor = 0
  for (const leaf of leaves(cst)) {
    const text = leafText(leaf)
    expect(leaf.span.start.offset, `叶 ${leaf.kind} 起点与前一叶首尾不相接`).toBe(cursor)
    expect(rule.slice(leaf.span.start.offset, leaf.span.end.offset), `叶 ${leaf.kind} span 切片 ≠ text`).toBe(text)
    expect(leaf.span.start).toEqual(posOf(rule, leaf.span.start.offset))
    expect(leaf.span.end).toEqual(posOf(rule, leaf.span.end.offset))
    cursor = leaf.span.end.offset
  }
  expect(cursor).toBe(rule.length)
  expect(concatLeafText(cst)).toBe(rule)
  return cst
}

// ── ① lossless：CASES 全量 ────────────────────────────────────────────

describe('CST 无损前置：语料 C 全量（66 条，plan 与 throw 同列）', () => {
  for (const c of CASES) {
    it(`${c.id}：叶 text 拼接逐字节等于原串`, () => {
      expectLossless(c.rule)
    })
  }

  it('语料条数与 brief 的 66 条一致（不许悄悄缩表）', () => {
    expect(CASES).toHaveLength(66)
  })

  it('空串与纯空白：零叶或整段 trivia，根 span 仍覆盖原串', () => {
    const empty = expectLossless('')
    expect(empty.children).toEqual([])
    const blank = expectLossless('  \n  ')
    expect(blank.children.every((child) => child.kind === 'trivia')).toBe(true)
  })

  it('多行规则的行列位置与 lexer 同口径（`@js:` 段跨行）', () => {
    const rule = '@js:var k = key || "";\nreturn k'
    const cst = expectLossless(rule)
    expect(cst.span.end.line).toBe(2)
    const segment = nodeOfKind(cst, 'segment')
    expect(segment.span.end.line).toBe(2)
    expect(posOf(rule, segment.span.end.offset).line).toBe(2)
  })
})

// ── 链体 / 分支 / 段 / 位移前缀 / 尾子树结构 ───────────────────────────

describe('CST 结构：chain → branch → segment', () => {
  it('`text||html`：两个 branch 夹一个 combinator 叶', () => {
    const rule = 'text||html'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    expect(chain.children.map((child) => child.kind)).toEqual(['branch', 'combinator', 'branch'])
    const comb = nodeOfKind(chain, 'combinator')
    expect(leafText(comb)).toBe('||')
    expect(comb.span).toEqual({ start: posOf(rule, 4), end: posOf(rule, 6) })
    expect(branchesOf(chain).map(concatLeafText)).toEqual(['text', 'html'])
  })

  it('分支段 raw 保留段内空白（`a @ text` → `a ` 与 ` text`）', () => {
    const rule = 'a @ text'
    const cst = expectLossless(rule)
    const branch = firstBranch(chainOf(cst))
    expect(branchRaws(branch)).toEqual(['a ', ' text'])
    // 段界 @ 与中间被 trim 掉的空段都保留成 branch 级 trivia / sep，不并入任何段
    expect(nodesOfKind(branch, 'segmentSep').map(leafText)).toEqual(['@'])
  })

  it('`-` 与 `+` 链首前缀各自成 prefix 节点（Task 8 据此还 reverse / list 入口）', () => {
    const minus = expectLossless('-class.item@text')
    const minusChain = chainOf(minus)
    expect(minusChain.children[0]?.kind).toBe('prefix')
    expect(leaves(nodeOfKind(minusChain, 'prefix')).map(leafText)).toEqual(['-'])
    expect(branchRaws(firstBranch(minusChain))).toEqual(['class.item', 'text'])

    const plus = expectLossless('+class.item@text')
    const plusChain = chainOf(plus)
    expect(plusChain.children[0]?.kind).toBe('prefix')
    expect(leaves(nodeOfKind(plusChain, 'prefix')).map(leafText)).toEqual(['+'])
    // 最大剥离：branch 从 `class.item` 起（usage=value 时 Task 8 从 prefix 节点把 `+` 还回第一 raw）
    expect(branchRaws(firstBranch(plusChain))).toEqual(['class.item', 'text'])
  })

  it('`##` 尾：tailSep / tail 逐片成子树（多步尾与尾片 pairing 的定位点）', () => {
    const rule = 'class.item@text##甲##乙##丙##丁'
    const cst = expectLossless(rule)
    const tails = nodesOfKind(cst, 'tail')
    expect(tails.map(concatLeafText)).toEqual(['甲', '乙', '丙', '丁'])
    expect(nodesOfKind(cst, 'tailSep').map(leafText)).toEqual(['##', '##', '##', '##'])
    expect(nodesOfKind(cst, 'onlyOne')).toEqual([])
  })

  it('空替换尾保留成零宽 tail 节点（`##` 收尾 / 奇数残项都由 Task 8 按 parseTails 配对）', () => {
    const rule = '.chapter-content@html##<!--[\\s\\S]*?-->##'
    const cst = expectLossless(rule)
    const tails = nodesOfKind(cst, 'tail')
    expect(tails).toHaveLength(2)
    const last = tails[1]
    if (last === undefined) throw new Error('缺第二个 tail')
    expect(last.children).toEqual([])
    expect(last.span.start.offset).toBe(rule.length)
  })

  it('`###` OnlyOne：尾 `#` 单独成 onlyOne 叶，`##` 分隔照旧', () => {
    const rule = 'a##x##y###'
    const cst = expectLossless(rule)
    const onlyOne = nodeOfKind(cst, 'onlyOne')
    expect(leafText(onlyOne)).toBe('#')
    expect(onlyOne.span).toEqual({ start: posOf(rule, rule.length - 1), end: posOf(rule, rule.length) })
    expect(nodesOfKind(cst, 'tailSep').map(leafText)).toEqual(['##', '##', '##'])
    expect(nodesOfKind(cst, 'tail').map(concatLeafText)).toEqual(['x', 'y', ''])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual(['a'])
  })

  it('`||a`：空分支保留成零宽 branch 节点（Task 8 再按「分支照吞」丢它）', () => {
    const rule = '||a'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    expect(chain.children.map((child) => child.kind)).toEqual(['branch', 'combinator', 'branch'])
    const first = branchesOf(chain)[0]
    if (first === undefined) throw new Error('缺空分支')
    expect(first.children).toEqual([])
    expect(first.span.start.offset).toBe(0)
    expect(first.span.end.offset).toBe(0)
    const second = branchesOf(chain)[1]
    if (second === undefined) throw new Error('缺第二个分支')
    expect(branchRaws(second)).toEqual(['a'])
  })
})

// ── ③ Review Focus 3：片级尾（`##` 尾之后的 `<js>` 块另起一片） ────────────

describe('CST：片级尾把 `##` 之后的 `<js>` 块断成第二片（Review Focus 3 重取）', () => {
  const rule = 'class.item@text##广告<js>result.replace(/广告/g,"")</js>'

  it('首片尾只有 `广告`；js 块是独立 `piece` 子树的段，不再归入 pattern 尾片', () => {
    const cst = expectLossless(rule)
    // 首片仍是根级 chain + 兄弟 tail（与改前同形）；js 块另起 `piece` 包装
    const tails = nodesOfKind(cst, 'tail')
    expect(tails).toHaveLength(1)
    const patternTail = tails[0]
    if (patternTail === undefined) throw new Error('缺 pattern 尾片')
    expect(concatLeafText(patternTail)).toBe('广告')

    const pieces = nodesOfKind(cst, 'piece')
    expect(pieces).toHaveLength(1)
    const piece = pieces[0]
    if (piece === undefined) throw new Error('缺第二片的 piece 子树')
    expect(concatLeafText(piece)).toBe('<js>result.replace(/广告/g,"")</js>')
    expect(nodesOfKind(piece, 'protected')).toHaveLength(1)
    expect(leafText(nodeOfKind(piece, 'protected'))).toBe('<js>result.replace(/广告/g,"")</js>')
    // js 块在第二片里成段；首片链体仍只有两个 default 段（js 不在首片链体里）
    expect(nodesOfKind(piece, 'segment')).toHaveLength(1)
    const rootChain = cst.children.find((child) => child.kind === 'chain')
    if (rootChain === undefined) throw new Error('缺首片 chain 节点')
    expect(branchRaws(firstBranch(rootChain))).toEqual(['class.item', 'text'])
    expect(nodesOfKind(rootChain, 'protected')).toEqual([])
  })
})

// ── ⑤ 段界上下文例外（真实语料样例） ─────────────────────────────────

describe('CST 段界上下文：① 引号/方括号深度', () => {
  it('`a[href="x||y"]`：`||` 在引号+方括号里，是字面不是组合符', () => {
    const rule = 'a[href="x||y"]'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    expect(nodesOfKind(chain, 'combinator')).toEqual([])
    const branch = firstBranch(chain)
    expect(branchRaws(branch)).toEqual([rule])
    expect(
      leaves(branch)
        .filter((leaf) => leaf.kind === 'op')
        .map(leafText),
    ).toEqual(['||'])
  })

  it('方括号里的 `@@` 不折叠（深度 > 0 时两个 @ 都按字面）', () => {
    const rule = 'a[href="@@x"]'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'atLiteral')).toEqual([])
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })
})

describe('CST 段界上下文：② XPath 头（谓词 @ 与 /@href 不切段）', () => {
  it('`//div[@id="x"]/a/@href`：整条一个 xpath 段，无段界无组合符', () => {
    const rule = '//div[@id="x"]/a/@href'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    expect(nodesOfKind(chain, 'combinator')).toEqual([])
    expect(nodesOfKind(chain, 'segmentSep')).toEqual([])
    const branch = firstBranch(chain)
    expect(branchRaws(branch)).toEqual([rule])
    expect(leaves(branch).filter((leaf) => leaf.kind === 'op' && leafText(leaf) === '@')).toHaveLength(2)
  })

  it('`@XPath:.//a/text()`：`@XPath:` 的 @ 是 xpath 头的一部分（不切段）', () => {
    const rule = '@XPath:.//a/text()'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })

  it('`//div[1]@html`：裸 `@` 终端仍是下一段（XPath 头只豁免谓词/属性步）', () => {
    const rule = '//div[1]@html'
    const cst = expectLossless(rule)
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual(['//div[1]', 'html'])
  })
})

describe('CST 段界上下文：③ 模板态（`@get:{…}` 下 @ 是字面）', () => {
  it('`最近更新：@get:{time}`：整支一个 literal 段，@ 不切段', () => {
    const rule = '最近更新：@get:{time}'
    const cst = expectLossless(rule)
    expect(nodesOfKind(chainOf(cst), 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })

  it('`@get:{n}`：花括号形态在 @ 之后，段 raw 从 `@get:` 起算（模板态不切 @）', () => {
    const cst = expectLossless('@get:{n}')
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual(['@get:{n}'])
  })

  it('模板态里 `@@` 也是字面（不折成 @）：`最近更新：@get:{x}@@y`', () => {
    const rule = '最近更新：@get:{x}@@y'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'atLiteral')).toEqual([])
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })
})

describe('CST 段界上下文：④ 链内联 `js:` 段吞到链尾', () => {
  it('`@js:var k = key || "";\\nreturn k`：整条一个 at-js 段，`||` 是 JS 文本', () => {
    const rule = '@js:var k = key || "";\nreturn k'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    expect(nodesOfKind(chain, 'combinator')).toEqual([])
    const branch = firstBranch(chain)
    expect(branchRaws(branch)).toEqual(['js:var k = key || "";\nreturn k'])
    expect(nodesOfKind(branch, 'segmentSep').map(leafText)).toEqual(['@'])
  })

  it('`@css:.x@text@js:result.replace(/a/,"b")`：前段照常切，js 段吃剩尾', () => {
    const rule = '@css:.x@text@js:result.replace(/a/,"b")'
    const cst = expectLossless(rule)
    const branch = firstBranch(chainOf(cst))
    expect(branchRaws(branch)).toEqual(['css:.x', 'text', 'js:result.replace(/a/,"b")'])
    expect(nodesOfKind(cst, 'combinator')).toEqual([])
  })
})

describe('CST 段界上下文：⑤ `@@` 折成一个字面 @（`@@<rule>` 强制按 Default 处理形态）', () => {
  it('`@@css:.x`：一个 segment，叶保留两个 @、段语义 raw 是一个 @', () => {
    const rule = '@@css:.x'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    const branch = firstBranch(chainOf(cst))
    expect(branchRaws(branch)).toEqual(['@css:.x'])
    const fold = nodeOfKind(branch, 'atLiteral')
    expect(leafText(fold)).toBe('@@')
    expect(fold.span).toEqual({ start: posOf(rule, 0), end: posOf(rule, 2) })
  })
})

describe('CST 段界上下文：受保护区（`@put:` 与 `{{…}}`、`<js>` 块）', () => {
  it('`@put:{bid:"123"}`（R24）：`@` 是段界，put 段从 `put:` 起算、不额外断段', () => {
    const rule = '@put:{bid:"123"}'
    const cst = expectLossless(rule)
    const branch = firstBranch(chainOf(cst))
    expect(branchRaws(branch)).toEqual(['put:{bid:"123"}'])
    expect(nodesOfKind(branch, 'segmentSep').map(leafText)).toEqual(['@'])
    expect(leafText(nodeOfKind(branch, 'protected'))).toBe('put:{bid:"123"}')
  })

  it('`@put:{l:"[a]@content||[b]@content"}`：值区里的 @ 与 || 不切段/不切分支', () => {
    const rule = '@put:{l:"[a]@content||[b]@content"}'
    const cst = expectLossless(rule)
    const branch = firstBranch(chainOf(cst))
    expect(branchRaws(branch)).toEqual(['put:{l:"[a]@content||[b]@content"}'])
    expect(nodesOfKind(cst, 'combinator')).toEqual([])
    expect(nodesOfKind(branch, 'segmentSep')).toHaveLength(1)
  })

  it('`{{@@h1@text}}`：整块 protected，区内 @ 不折也不切段', () => {
    const rule = '{{@@h1@text}}'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'atLiteral')).toEqual([])
    expect(nodesOfKind(cst, 'segmentSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })

  it('`<js>a||b##c</js>`：块本身一段，区内的 || / ## 不产组合符/尾', () => {
    const rule = '<js>a||b##c</js>'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'combinator')).toEqual([])
    expect(nodesOfKind(cst, 'tailSep')).toEqual([])
    expect(branchRaws(firstBranch(chainOf(cst)))).toEqual([rule])
  })
})

// ── ⑥ 未闭合 <js>：不是段界 + 恢复不吞兄弟 ────────────────────────────

describe('CST 恢复：未闭合 `<js>` 只造 error 节点，不切段、不吞兄弟', () => {
  it('`a<js>b`：legacy 在 opener 处不切段，仍是一段，段内带 error 节点', () => {
    const rule = 'a<js>b'
    const cst = expectLossless(rule)
    const segments = nodesOfKind(cst, 'segment')
    expect(segments).toHaveLength(1)
    const segment = segments[0]
    if (segment === undefined) throw new Error('缺段')
    expect(segmentRaw(segment)).toBe(rule)
    const error = nodeOfKind(segment, 'error')
    expect(error.error?.code).toBe(LEX_UNCLOSED_JS_BLOCK)
    expect(spanText(rule, error)).toBe('<js>')
  })

  it('`<js>b@text`：坏段（段 0）产 error 节点，后续段仍是独立子树', () => {
    const rule = '<js>b@text'
    const cst = expectLossless(rule)
    const segments = nodesOfKind(cst, 'segment')
    expect(segments).toHaveLength(2)
    const bad = segments[0]
    const good = segments[1]
    if (bad === undefined || good === undefined) throw new Error('缺段')
    expect(segmentRaw(bad)).toBe('<js>b')
    expect(segmentRaw(good)).toBe('text')
    expect(nodesOfKind(good, 'error')).toEqual([])
    const error = nodeOfKind(bad, 'error')
    expect(error.error?.code).toBe(LEX_UNCLOSED_JS_BLOCK)
    expect(spanText(rule, error)).toBe('<js>')
    // error 节点不吞兄弟：它是坏段内的叶级错误，不含后面的段
    expect(spanText(rule, error)).not.toContain('text')
  })

  it('`a<js>b@c`：opener 不切段（第一段 `a<js>b`），@ 才切段', () => {
    const rule = 'a<js>b@c'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'segment').map(segmentRaw)).toEqual(['a<js>b', 'c'])
  })
})

// ── ② compat 拒收：混用组合符 ────────────────────────────────────────

describe('CST compat 拒收：混用组合符产 error 节点（Task 8 再换算成抛错 loc）', () => {
  it('`a||b&&c`：error 节点覆盖混用残片 `&&c`，已解析的前支不被吞', () => {
    const rule = 'a||b&&c'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    const error = nodeOfKind(chain, 'error')
    expect(error.error?.code).toBe(PARSE_MIXED_COMBINATOR)
    expect(error.error?.severity).toBe('error')
    expect(spanText(rule, error)).toBe('&&c')
    expect(error.span.start.offset).toBe(at(rule, '&&'))
    expect(error.span.end.offset).toBe(rule.length)
    // error 节点不吞已在它之前的兄弟：branch a、combinator ||、branch b 仍在 chain 下
    expect(chain.children.map((child) => child.kind)).toEqual(['branch', 'combinator', 'branch', 'error'])
  })

  it('混用族只在混用残片处开 error：同族多枚组合符不报', () => {
    const cst = expectLossless('a||b||c')
    expect(nodesOfKind(cst, 'error')).toEqual([])
    expect(nodesOfKind(cst, 'combinator').map(leafText)).toEqual(['||', '||'])
  })

  it('语料 C 的 throw 型里，只有混用族那条产 PARSE_MIXED_COMBINATOR（其余拒收归 Task 8）', () => {
    const mixed: string[] = []
    for (const c of CASES) {
      const cst = parseCst(lex(c.rule), 'rule')
      for (const error of nodesOfKind(cst, 'error')) {
        if (error.error?.code === PARSE_MIXED_COMBINATOR) mixed.push(c.id)
      }
    }
    expect(mixed).toEqual(['b-mixed-reject'])
  })
})

// ── 结构保真：prefix / combinator / tail 的信息都在树里 ────────────────

describe('CST 保留 Task 8 复现现状 ParsedRule 所需的定位信息', () => {
  it('- 反序与 + 列表入口都记在 prefix 节点；`-  +a@text` 最大剥离到 `a`', () => {
    const rule = '-  +a@text'
    const cst = expectLossless(rule)
    const chain = chainOf(cst)
    const prefixes = chain.children.filter((child) => child.kind === 'prefix')
    expect(prefixes).toHaveLength(2)
    expect(prefixes.map(concatLeafText)).toEqual(['-  ', '+'])
    expect(branchRaws(firstBranch(chain))).toEqual(['a', 'text'])
  })

  it('组合符叶的 text 就是族名（|| / && / %%）', () => {
    expect(nodesOfKind(parseCst(lex('a%%b'), 'rule'), 'combinator').map(leafText)).toEqual(['%%'])
    expect(nodesOfKind(parseCst(lex('a&&b'), 'rule'), 'combinator').map(leafText)).toEqual(['&&'])
  })

  it('尾片内的 `##` 不被再切（尾按 parseTails 语义成片，不再分支/切段）', () => {
    const rule = 'a##b##c'
    const cst = expectLossless(rule)
    expect(nodesOfKind(cst, 'tail').map(concatLeafText)).toEqual(['b', 'c'])
  })
})

// ── 超长输入不死线 ────────────────────────────────────────────────────

describe('超长输入不死线：标记反查是常数时间', () => {
  it('`@@` × 5e4（10 万字符）不挂死：无损回写与折叠计数仍在死线内', () => {
    const rule = '@@'.repeat(50_000)
    expect(rule.length, '超长样例长度').toBeGreaterThanOrEqual(100_000)
    const started = Date.now()
    const cst = parseCst(lex(rule), 'rule')
    expect(concatLeafText(cst), '超长 @@ 富集串无损回写').toBe(rule)
    expect(nodesOfKind(cst, 'atLiteral'), '每对 @@ 折成一个 atLiteral 叶').toHaveLength(50_000)
    const elapsed = Date.now() - started
    // 宽松上限：只钉「不随标记数超线性」的事实，不拿精确毫秒当判据
    expect(elapsed, `${rule.length} 字符 @@ 富集串超过死线（${String(elapsed)}ms）`).toBeLessThan(5_000)
  }, 30_000)
})
