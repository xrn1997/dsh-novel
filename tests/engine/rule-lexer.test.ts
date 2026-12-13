import { describe, expect, it } from 'vitest'
import { LEX_UNCLOSED_JS_BLOCK, lex } from '@dsh-novel/engine/rule/lexer.js'
import type { Token } from '@dsh-novel/engine/rule/lexer.js'
import type { Diagnostic } from '@dsh-novel/engine/rule/ir.js'

/**
 * 规则 lexer 的门：**无损前置**（`concat(token.text) === 原串`、每个 token 的 offset 区间切片等于其 text、
 * 相邻 token 首尾相接）+ **受保护区原子性**（`<js>…</js>` / `{{…}}` / `@put:{…}` 区内不产 op、不被撕开）
 * + **模式栈**（组合符与顶层 `@` 只在 default 模式识别）。
 *
 * 这里只钉词法事实：段界、替换尾配对、引号/括号上下文归 parser（Task 7）——故本文件对 default 模式内的
 * `#`/`||` 一律按字符切分，不预设 parser 的上下文判据。
 */

/** 取第 index 个 token；缺了直接抛——测试里不写非空断言。 */
function tok(tokens: readonly Token[], index: number): Token {
  const token = tokens[index]
  if (token === undefined) throw new Error(`第 ${index} 个 token 不存在（共 ${tokens.length} 个）`)
  return token
}

/** 取 error 诊断；没有就抛，免得测试把「诊断缺席」读成通过。 */
function errorOf(token: Token): Diagnostic {
  if (token.error === undefined) throw new Error(`token「${token.text}」上没有 error 诊断`)
  return token.error
}

/** 无损前置：逐字节拼回原串 + 每个 token 的 offset 区间对得上原文 + 相邻 token 首尾相接（无空洞、无重叠）。 */
function expectLossless(rule: string, tokens: readonly Token[]): void {
  expect(tokens.map((t) => t.text).join('')).toBe(rule)
  let cursor = 0
  for (const token of tokens) {
    expect(token.span.start.offset).toBe(cursor)
    expect(rule.slice(token.span.start.offset, token.span.end.offset)).toBe(token.text)
    cursor = token.span.end.offset
  }
  expect(cursor).toBe(rule.length)
}

/** 逐个 token 比 kind 序列（测试断言的主形态）。 */
function kinds(tokens: readonly Token[]): string[] {
  return tokens.map((t) => t.kind)
}

const LOSSLESS_RULES = [
  '',
  'a',
  '  a\t\n b ',
  'a||b&&c%%d',
  'a##pat##rep###',
  '<js>a||b##c</js>',
  '{{a||b}}',
  '{{@x}}@text',
  '@put:{k##v}',
  'put:{k##v}',
  'name@put:{nid:nid}@text',
  'a<js>return a || b</js>||c',
  'text<js>x</js>$.[*]',
  'a@@b@c',
  '#id.class',
  'a[href="x||y"]',
  '{{a\n"b"}}',
  '<js>const s = "a##b";\nreturn s || 1</js>',
  'a<js>b##c',
  '<JS>x',
  'a<js></js>b',
  '@put:{l:"[a]@content||[b]@content"}',
]

describe('规则 lexer：受保护区原子 token（Review Focus 1）', () => {
  it('`<js>…</js>` 整体是一个 protected token，区内的 || / ## 不产 op', () => {
    const tokens = lex('<js>a||b##c</js>')
    expect(tokens).toHaveLength(1)
    const js = tok(tokens, 0)
    expect(js.kind).toBe('protected')
    expect(js.mode).toBe('js-block')
    expect(js.text).toBe('<js>a||b##c</js>')
    expect(tokens.filter((t) => t.kind === 'op')).toEqual([])
    expectLossless('<js>a||b##c</js>', tokens)
  })

  it('`{{…}}` 整体是一个 protected token，区内的 || / @ 不产 op', () => {
    const tokens = lex('{{a||b@c}}')
    expect(tokens).toHaveLength(1)
    const brace = tok(tokens, 0)
    expect(brace.kind).toBe('protected')
    expect(brace.mode).toBe('brace')
    expect(brace.text).toBe('{{a||b@c}}')
    expect(tokens.filter((t) => t.kind === 'op')).toEqual([])
    expectLossless('{{a||b@c}}', tokens)
  })

  it('`@put:{…}`：顶层 @ 是段界 op，值区是单个 protected token，区内 ## 不产 op', () => {
    const tokens = lex('@put:{k##v}')
    expect(kinds(tokens)).toEqual(['op', 'protected'])
    expect(tok(tokens, 0).text).toBe('@')
    expect(tok(tokens, 0).mode).toBe('default')
    const put = tok(tokens, 1)
    expect(put.mode).toBe('put')
    expect(put.text).toBe('put:{k##v}')
    expectLossless('@put:{k##v}', tokens)
  })

  it('`@put:` 值区内的 || / @ 不产 op（值内是值自己的一套规则文本）', () => {
    const tokens = lex('@put:{l:"[a]@content||[b]@content"}')
    expect(kinds(tokens)).toEqual(['op', 'protected'])
    expect(tok(tokens, 1).text).toBe('put:{l:"[a]@content||[b]@content"}')
    expectLossless('@put:{l:"[a]@content||[b]@content"}', tokens)
  })

  it('protected token 的 mode 是岛模式；其余 token 恒为 default', () => {
    const tokens = lex('a<js>x</js>{{y}}@put:{z}')
    expect(kinds(tokens)).toEqual(['word', 'protected', 'protected', 'op', 'protected'])
    expect(tok(tokens, 1).mode).toBe('js-block')
    expect(tok(tokens, 2).mode).toBe('brace')
    expect(tok(tokens, 4).mode).toBe('put')
    for (const token of tokens.filter((t) => t.kind !== 'protected')) expect(token.mode).toBe('default')
  })

  it('保护区起点不必以 @ 衔接：`text<js>…</js>` 的块也是独立 token（种间强制断段留给 parser）', () => {
    const tokens = lex('text<js>x</js>')
    expect(kinds(tokens)).toEqual(['word', 'protected'])
    expect(tok(tokens, 1).text).toBe('<js>x</js>')
    expectLossless('text<js>x</js>', tokens)
  })
})

describe('规则 lexer：default 模式的组合符与 # 形态', () => {
  it('default 模式识别 || / && / %%', () => {
    const tokens = lex('a||b&&c%%d')
    expect(kinds(tokens)).toEqual(['word', 'op', 'word', 'op', 'word', 'op', 'word'])
    expect(tokens.filter((t) => t.kind === 'op').map((t) => t.text)).toEqual(['||', '&&', '%%'])
    expectLossless('a||b&&c%%d', tokens)
  })

  it('`##` 与 `###`：`###` 是 `##` + 单个 `#`（OnlyOne 的残项由 parser 认）', () => {
    const tokens = lex('a##x##y###')
    expect(kinds(tokens)).toEqual(['word', 'op', 'word', 'op', 'word', 'op', 'op'])
    expect(tokens.filter((t) => t.kind === 'op').map((t) => t.text)).toEqual(['##', '##', '##', '#'])
    expectLossless('a##x##y###', tokens)
  })

  it('单个 `#` 在 default 模式恒为 op（`#id` 里的选择器 # 由 parser 从 token 重组）', () => {
    const tokens = lex('a#id')
    expect(kinds(tokens)).toEqual(['word', 'op', 'word'])
    expect(tok(tokens, 1).text).toBe('#')
    expect(tok(tokens, 2).text).toBe('id')
    expectLossless('a#id', tokens)
  })

  it('@put: 与普通 @ 分得开：`a@text` 是 op + word，`a@put:{…}` 是 op + put 岛', () => {
    const plain = lex('a@text')
    expect(kinds(plain)).toEqual(['word', 'op', 'word'])
    expect(tok(plain, 2).text).toBe('text')

    const put = lex('a@put:{k}')
    expect(kinds(put)).toEqual(['word', 'op', 'protected'])
    expect(tok(put, 2).text).toBe('put:{k}')
    expectLossless('a@put:{k}', put)
  })

  it('`@@` 是字面 @ 的词法形态（两个 op，不认作 put 区起点；与现状 putRegionEnd 的段首口径一致）', () => {
    const tokens = lex('a@@put:{k}')
    expect(kinds(tokens)).toEqual(['word', 'op', 'op', 'word'])
    expect(tok(tokens, 3).text).toBe('put:{k}')
    expectLossless('a@@put:{k}', tokens)
  })

  it('链首裸 `put:{…}` 也是 put 岛（putRegionEnd 的段首口径：串首成立）', () => {
    const tokens = lex('put:{k##v}')
    expect(kinds(tokens)).toEqual(['protected'])
    expect(tok(tokens, 0).mode).toBe('put')
    expectLossless('put:{k##v}', tokens)
  })
})

describe('规则 lexer：trivia 保留', () => {
  it('空白与换行原样成 trivia token（lossless 前置）', () => {
    const rule = '  a\t\n b '
    const tokens = lex(rule)
    expect(kinds(tokens)).toEqual(['trivia', 'word', 'trivia', 'word', 'trivia'])
    expect(tokens.map((t) => t.text)).toEqual(['  ', 'a', '\t\n ', 'b', ' '])
    expectLossless(rule, tokens)
  })

  it('全空白串只有一个 trivia token；空串零 token', () => {
    expect(kinds(lex(' \t\n '))).toEqual(['trivia'])
    expect(lex('')).toEqual([])
  })
})

describe('规则 lexer：span 区间与 lossless', () => {
  it('每条语料都逐字节拼回原串、offset 切片与相邻首尾相接', () => {
    for (const rule of LOSSLESS_RULES) expectLossless(rule, lex(rule))
  })

  it('含引号/方括号的 default 文本不炸（上下文判据归 parser，词法只切字符）', () => {
    const rule = 'a[href="x||y#z"]'
    const tokens = lex(rule)
    expectLossless(rule, tokens)
    expect(tokens.filter((t) => t.kind === 'protected')).toEqual([])
  })

  it('line/col 1 起、`\\n` 换行、跨行规则逐 token 对得上', () => {
    const tokens = lex('a ||\n  b')
    expect(tokens.map((t) => ({ text: t.text, span: t.span }))).toEqual([
      { text: 'a', span: { start: { offset: 0, line: 1, col: 1 }, end: { offset: 1, line: 1, col: 2 } } },
      { text: ' ', span: { start: { offset: 1, line: 1, col: 2 }, end: { offset: 2, line: 1, col: 3 } } },
      { text: '||', span: { start: { offset: 2, line: 1, col: 3 }, end: { offset: 4, line: 1, col: 5 } } },
      { text: '\n  ', span: { start: { offset: 4, line: 1, col: 5 }, end: { offset: 7, line: 2, col: 3 } } },
      { text: 'b', span: { start: { offset: 7, line: 2, col: 3 }, end: { offset: 8, line: 2, col: 4 } } },
    ])
  })

  it('含换行的 protected token 仍是单个原子，end 位置落到第二行', () => {
    const rule = '<js>const s = "a##b";\nreturn s || 1</js>'
    const tokens = lex(rule)
    expect(tokens).toHaveLength(1)
    const js = tok(tokens, 0)
    expect(js.span.end.line).toBe(2)
    expect(js.span.end.offset).toBe(rule.length)
    expectLossless(rule, tokens)
  })

  it('span 不带 file 键（内存规则串没有来源文件）；普通 token 不带 error 键', () => {
    const tokens = lex('a')
    const first = tok(tokens, 0)
    expect('file' in first.span).toBe(false)
    expect('error' in first).toBe(false)
  })
})

describe('规则 lexer：未闭合 <js> 的平衡扫描', () => {
  it('未闭合 `<js>` 产 invalid token 且带 error 诊断，不 panic、不吞后续', () => {
    const rule = 'a<js>b##c'
    const tokens = lex(rule)
    expect(kinds(tokens)).toEqual(['word', 'invalid', 'word', 'op', 'word'])
    const bad = tok(tokens, 1)
    expect(bad.text).toBe('<js>')
    expect(bad.mode).toBe('default')
    expect(bad.span.start.offset).toBe(1)
    expect(bad.span.end.offset).toBe(5)
    const error = errorOf(bad)
    expect(error.severity).toBe('error')
    expect(error.code).toBe(LEX_UNCLOSED_JS_BLOCK)
    expect(error.message).toContain('</js>')
    expect(error.span).toEqual(bad.span)
    expect('recovery' in error).toBe(false)
    // 后续文本照常按 default 词法切（恢复点只落在 opener 这一格）
    expect(tok(tokens, 3).text).toBe('##')
    expectLossless(rule, tokens)
  })

  it('大小写不敏感的 `<JS>` 同样认作未闭合', () => {
    const tokens = lex('<JS>x')
    expect(kinds(tokens)).toEqual(['invalid', 'word'])
    expect(tok(tokens, 0).text).toBe('<JS>')
    expect(errorOf(tok(tokens, 0)).code).toBe(LEX_UNCLOSED_JS_BLOCK)
    expectLossless('<JS>x', tokens)
  })

  it('已闭合的 `<js>` 不产 invalid；未闭合的 `{{` / `@put:{` 不是错误（按字面文本走 default 词法）', () => {
    expect(lex('a<js>x</js>').filter((t) => t.kind === 'invalid')).toEqual([])

    const brace = lex('a{{b')
    expect(kinds(brace)).toEqual(['word'])
    expectLossless('a{{b', brace)

    const put = lex('a@put:{b')
    expect(kinds(put)).toEqual(['word', 'op', 'word'])
    expectLossless('a@put:{b', put)
  })
})
