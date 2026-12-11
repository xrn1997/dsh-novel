import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  isCssWordChain,
  isImplicitCss,
  pairTailSlices,
  parseIndexSuffix,
  splitBracketSuffix,
  splitExclude,
  splitIndexSuffix,
} from '@dsh-novel/engine/rule-lexeme.js'

/**
 * 词素单点（`packages/engine/src/rule-lexeme.ts`）等价门：段切分 / 词链 / 索引后缀 / `!` 排除 / `##` 尾配对。
 *
 * 等价判据 = **冻结旧实现的逐字段输出**（同一输入，含边界与错误形态）；端到端一致性另由
 * `rule-parse-behavior.test.ts` / `rule-semantic.test.ts`（编译入口两侧）与
 * conformance 门把住。这里不重写实现，只钉「搬出去的那一份」的输出口径。
 */

describe('词素单点 · splitExclude（`!` 排除）', () => {
  it('整数序列表：冒号分隔、负序', () => {
    expect(splitExclude('li!0:2:-1')).toEqual({ base: 'li', exclude: [0, 2, -1] })
  })
  it('单个排除项', () => {
    expect(splitExclude('a!0')).toEqual({ base: 'a', exclude: [0] })
  })
  it('无排除标记 → 原样返回，exclude 缺席', () => {
    expect(splitExclude('li[0]')).toEqual({ base: 'li[0]', exclude: undefined })
  })
  it('非整数后缀不认（`a!b` 落回原串）', () => {
    expect(splitExclude('a!b')).toEqual({ base: 'a!b', exclude: undefined })
  })
})

describe('词素单点 · splitIndexSuffix / parseIndexSuffix（位置后缀）', () => {
  it('最后一个可解析点号后缀', () => {
    expect(splitIndexSuffix('tag.a.-2')).toEqual({ base: 'tag.a', index: { kind: 'index', value: -2 } })
  })
  it('冒号分隔的索引列表（集合口径）', () => {
    expect(splitIndexSuffix('li.0:2')).toEqual({
      base: 'li',
      index: {
        kind: 'multi',
        entries: [
          { kind: 'index', value: 0 },
          { kind: 'index', value: 2 },
        ],
      },
    })
  })
  it('`all` 后缀', () => {
    expect(splitIndexSuffix('a.all')).toEqual({ base: 'a', index: { kind: 'all' } })
  })
  it('整串是名称时不在第一个点号截断（class.note.clearfix）', () => {
    expect(splitIndexSuffix('class.note.clearfix')).toEqual({ base: 'class.note.clearfix', index: null })
  })
  it('前导点号不是位置后缀（.0 落回名称）', () => {
    expect(splitIndexSuffix('.0')).toEqual({ base: '.0', index: null })
  })
  it('parseIndexSuffix 边界：整数 / 列表 / 认不出', () => {
    expect(parseIndexSuffix('all')).toEqual({ kind: 'all' })
    expect(parseIndexSuffix('-2')).toEqual({ kind: 'index', value: -2 })
    expect(parseIndexSuffix('0:2')).toEqual({
      kind: 'multi',
      entries: [
        { kind: 'index', value: 0 },
        { kind: 'index', value: 2 },
      ],
    })
    expect(parseIndexSuffix('foo')).toBeNull()
    expect(parseIndexSuffix('0:foo')).toBeNull()
  })
})

describe('词素单点 · splitBracketSuffix（方括号索引 / 排除）', () => {
  it('`!` 区间条目 → index 为 null、exclude 收 range', () => {
    expect(splitBracketSuffix('li[!0:4:2]')).toEqual({
      base: 'li',
      index: null,
      exclude: [{ kind: 'range', from: 0, to: 4, step: 2 }],
    })
  })
  it('`!` 整数条目 → exclude 收 number', () => {
    expect(splitBracketSuffix('tag.a[!0]')).toEqual({ base: 'tag.a', index: null, exclude: [0] })
  })
  it('字母形态 `[!a:b]` 整串退回（照旧落隐式 CSS）', () => {
    expect(splitBracketSuffix('li[!a:b]')).toBeNull()
  })
  it('单条目区间', () => {
    expect(splitBracketSuffix('li[-1:0]')).toEqual({
      base: 'li',
      index: { kind: 'range', from: -1, to: 0 },
    })
  })
  it('多条目收成并集（multi）', () => {
    expect(splitBracketSuffix('li[0,2]')).toEqual({
      base: 'li',
      index: {
        kind: 'multi',
        entries: [
          { kind: 'index', value: 0 },
          { kind: 'index', value: 2 },
        ],
      },
    })
  })
  it('空条目 / 无方括号 → null（交回常规识别）', () => {
    expect(splitBracketSuffix('li[]')).toBeNull()
    expect(splitBracketSuffix('li')).toBeNull()
  })
})

describe('词素单点 · isCssWordChain（词.词链）', () => {
  it('每段都是合法 CSS 标识符 → true', () => {
    expect(isCssWordChain('li.chapter', '.')).toBe(true)
    expect(isCssWordChain('li', '.')).toBe(true)
  })
  it('数字开头 / 含空白 / 空串 → false', () => {
    expect(isCssWordChain('a.0', '.')).toBe(false)
    expect(isCssWordChain('li.cha pter', '.')).toBe(false)
    expect(isCssWordChain('', '.')).toBe(false)
  })
})

describe('词素单点 · isImplicitCss（隐式 CSS 回落）', () => {
  it('id / class 简写 → true', () => {
    expect(isImplicitCss('#page', 'list')).toBe(true)
    expect(isImplicitCss('.txt-list', 'value')).toBe(true)
  })
  it('裸 tag 词 / tag.类 / tag+属性', () => {
    expect(isImplicitCss('li', 'list')).toBe(true)
    expect(isImplicitCss('li.chapter', 'list')).toBe(true)
    expect(isImplicitCss('div[itemscope]', 'list')).toBe(true)
  })
  it('前导伪类：usage 门控不丢（value 收、list 拒）', () => {
    expect(isImplicitCss(':contains(next)', 'value')).toBe(true)
    expect(isImplicitCss(':contains(next)', 'list')).toBe(false)
  })
  it('tag+伪类：与 usage 无关（旧判据如此，本任务只搬运不改）', () => {
    expect(isImplicitCss('a:contains(next)', 'value')).toBe(true)
    expect(isImplicitCss('a:contains(next)', 'list')).toBe(true)
  })
  it('非标签首词的伪类形态 → false（宁炸不猜边界不外扩）', () => {
    expect(isImplicitCss('nonsense:x', 'value')).toBe(false)
    expect(isImplicitCss('nonsense:x', 'list')).toBe(false)
  })
})

describe('词素单点 · pairTailSlices（`##` 尾两两配对）', () => {
  it('空片 → 空替换步', () => {
    expect(pairTailSlices([])).toEqual([])
  })
  it('奇数残项非空 → pattern + 空替换', () => {
    expect(pairTailSlices(['甲'])).toEqual([{ pattern: '甲', flags: '', replacement: '' }])
  })
  it('成对与残项（旧 parseTails 同口径）', () => {
    expect(pairTailSlices(['甲', '乙', '丙'])).toEqual([
      { pattern: '甲', flags: '', replacement: '乙' },
      { pattern: '丙', flags: '', replacement: '' },
    ])
  })
  it('奇数残项为空串 → 不产出替换步（防空替换尾）', () => {
    expect(pairTailSlices(['甲', '乙', ''])).toEqual([{ pattern: '甲', flags: '', replacement: '乙' }])
  })
  it('两对以上按序', () => {
    expect(pairTailSlices(['a', 'b', 'c', 'd', 'e'])).toEqual([
      { pattern: 'a', flags: '', replacement: 'b' },
      { pattern: 'c', flags: '', replacement: 'd' },
      { pattern: 'e', flags: '', replacement: '' },
    ])
  })
})

describe('词素单点 · 纯度', () => {
  it('零值 import：只许一条类型 import（不引运行时模块）', () => {
    const src = readFileSync(new URL('../../packages/engine/src/rule-lexeme.ts', import.meta.url), 'utf8')
    // 按行切分容忍工作区换行风格：仓内 checkout 可能是 CRLF（core.autocrlf），判据只认 import 行本身
    expect(src.split(/\r?\n/).filter((line) => line.startsWith('import '))).toEqual([
      "import type { ExcludeSpec, IndexSpec, ReplaceStep, RuleUsage } from './types.js'",
    ])
  })
})
