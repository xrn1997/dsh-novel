import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/index.js'
import { evalAllInOne } from '@dsh-novel/engine/allinone.js'
import { applyReplaces } from '@dsh-novel/engine/replace.js'
import { compileFullMatchUserRegex, compileUserRegex, normalizeUserRegex } from '@dsh-novel/engine/regex-guard.js'
import { RuleEvalError } from '@dsh-novel/engine/errors.js'
import type { ReplaceStep } from '@dsh-novel/engine/types.js'
import { rowsOf, valueTextOf } from './value.js'

/**
 * Java `Pattern` 的行内标志组（`(?i)` / `(?m)` / `(?s)` / `(?im)`…）在 JS `RegExp` 里没有等价写法，
 * 直接编译会抛 `Invalid group`。判据与剥除只住 `packages/engine/src/regex-guard.ts` 的归一化构造口
 * （`normalizeUserRegex` / `compileUserRegex`）——这里从**行为面**钉住它：直连归一化口、`##` 替换尾、
 * AllInOne 三条用户正则路径，外加「不得误剥 `(?:` / `(?<name>`」「式中不剥」「不支持的字母不猜」这些边界。
 */

const L = { segmentIndex: 0, segmentRaw: ':pattern' }

const step = (pattern: string, replacement = '', flags = ''): ReplaceStep => ({ pattern, flags, replacement })

/** 走 `applyReplaces` 的 value 支：把「替换尾执行后的文本」取出来 */
const apply = (text: string, steps: ReplaceStep[], onlyOne = false): string =>
  valueTextOf(applyReplaces({ kind: 'value', text }, steps, onlyOne))

describe('regex-guard：Java 行内标志归一化（用户正则的唯一构造口）', () => {
  it('版首一组 (?m) 剥除并入 flags，模式其余部分逐字保留', () => {
    expect(normalizeUserRegex('(?m)^甲$', 'g')).toEqual({ pattern: '^甲$', flags: 'gm' })
  })

  it('多组连续行内标志全部剥除；重复字母只并入一次', () => {
    expect(normalizeUserRegex('(?i)(?m)(?i)abc', 'g')).toEqual({ pattern: 'abc', flags: 'gim' })
  })

  it('(?: 非捕获组与 (?<name> 命名组原样保留——不得当行内标志误剥', () => {
    expect(normalizeUserRegex('(?:甲)', '')).toEqual({ pattern: '(?:甲)', flags: '' })
    expect(normalizeUserRegex('(?<n>甲)', '')).toEqual({ pattern: '(?<n>甲)', flags: '' })
    expect(compileUserRegex('(?<n>甲)', '').exec('甲')?.groups?.n).toBe('甲')
  })

  it('行内标志只在整个正则最开头生效：式中 (?m) 不剥，照旧编译失败', () => {
    expect(() => compileUserRegex('^甲(?m)$', '')).toThrow(SyntaxError)
  })

  it('没见过的 Java 字母（x / d / U）不剥：不猜语义，仍由 RegExp 抛 Invalid group', () => {
    expect(() => compileUserRegex('(?x)甲', '')).toThrow(SyntaxError)
    expect(() => compileUserRegex('(?d)甲', '')).toThrow(SyntaxError)
    expect(() => compileUserRegex('(?U)甲', '')).toThrow(SyntaxError)
    // 混合已知/未知字母同样整组不剥——部分剥会把「Java 合法、JS 无等价」读成假支持
    expect(() => compileUserRegex('(?ix)甲', '')).toThrow(SyntaxError)
  })

  it('compileFullMatchUserRegex 先归一版首标志再包全串锚（bookUrlPattern 口径）', () => {
    const re = compileFullMatchUserRegex('(?i)book/(\\d+)', '')
    expect(re.test('BOOK/12')).toBe(true)
    expect(re.test('/book/12.html')).toBe(false)
    expect(() => compileFullMatchUserRegex('(?i)', '')).toThrow(/归一化后为空/)
  })

  it('无标志时归一化是恒等，编译结果与原生构造一致', () => {
    expect(normalizeUserRegex('^甲$', 'gim')).toEqual({ pattern: '^甲$', flags: 'gim' })
    const re = compileUserRegex('^Abc$', 'im')
    expect(re.flags).toBe('im')
    expect(re.test('abc')).toBe(true)
  })

  it('只有行内标志没有正文 → 归一化为空模式（空 pattern 口径由各调用点自己收）', () => {
    expect(normalizeUserRegex('(?i)', 'g')).toEqual({ pattern: '', flags: 'gi' })
  })

  it('归一化后为空 → compileUserRegex 拒绝编译成空正则（空正则配 g 匹配一切位置）', () => {
    expect(() => compileUserRegex('(?i)', 'g')).toThrow(/归一化后为空/)
  })
})

describe('## 替换尾：Java 行内标志经同一构造口归一化', () => {
  it('钉住：@css:a@text##(?m)^甲$##乙 不再抛「## 替换正则非法」', async () => {
    const v = await evaluate('@css:a@text##(?m)^甲$##乙', { html: '<a>甲</a>' }, 'content', 'value')
    expect(valueTextOf(v)).toBe('乙')
  })

  it('(?i)：大小写不敏感替换', () => {
    expect(apply('ABC abc', [step('(?i)abc', 'X')])).toBe('X X')
  })

  it('(?s)：dotAll 让 `.` 跨行', () => {
    expect(apply('a\nb', [step('(?s)a.b', 'X')])).toBe('X')
  })

  it('混合 (?im)：`^…$` 按多行 + 不敏感匹配', () => {
    expect(apply('ABC\nabc\ndef', [step('(?im)^abc$', 'X')])).toBe('X\nX\ndef')
  })

  it('(?u) 沿用既有 AllInOne 字母表，不额外造语义（成本为零、不回归）', () => {
    expect(apply('甲', [step('(?u)甲', '乙')])).toBe('乙')
  })

  it('标志出现在式中不剥：照旧抛 RuleEvalError，段级定位与 hits 不丢', () => {
    try {
      apply('甲', [step('^甲(?m)$', '乙')])
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(RuleEvalError)
      expect((e as Error).message).toContain('## 替换正则非法')
      expect((e as RuleEvalError).segmentIndex).toBe(0)
      expect((e as RuleEvalError).hits).toBe(0)
    }
  })

  it('剥掉行内标志后仍非法：照旧抛「## 替换正则非法」（不许吞）', () => {
    expect(() => apply('甲', [step('(?i)(', '乙')])).toThrow(RuleEvalError)
  })

  it('整条模式只有行内标志（##(?i)##X）：与空 pattern 同口径整步跳过，不把 replacement 插满整串', () => {
    expect(apply('abc', [step('(?i)', 'X')])).toBe('abc')
  })

  it('OnlyOne（###）路径同样走归一化', () => {
    // OnlyOne 口径：先截首个匹配那一段再替换——第一个 'ABC' 被截出后替换成 'X'
    expect(apply('ABC abc', [step('(?i)abc', 'X')], true)).toBe('X')
  })

  it('无标志替换不回归', () => {
    expect(apply('甲乙', [step('甲', '乙')])).toBe('乙乙')
  })
})

describe('AllInOne：Java 行内标志经同一构造口归一化', () => {
  it('(?s) 剥离 → dotAll（既有钉住用例经新构造口仍绿）', () => {
    const v = evalAllInOne(
      { kind: 'allinone', pattern: '(?s)a\\nhref="([^"]*)"', flags: '' },
      'a\nhref="/c/1.html">第一章',
      L,
      'toc',
    )
    expect(rowsOf(v)).toEqual([['a\nhref="/c/1.html"', '/c/1.html']])
  })

  it('多组连续 (?i)(?m) 全部剥除（旧判据只剥一组）', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: '(?i)(?m)^abc$', flags: '' }, 'ABC\nabc', L, 'toc')
    expect(rowsOf(v)).toEqual([['ABC'], ['abc']])
  })

  it('(?: 非捕获组与 (?<name> 命名组原样保留', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: '(?<n>甲)(?:乙?)', flags: '' }, '甲乙', L, 'toc')
    expect(rowsOf(v)).toEqual([['甲乙', '甲']])
  })

  it('剥后仍非法 / 式中标志 → RuleEvalError（消息含原 pattern，段级定位照旧）', () => {
    expect(() => evalAllInOne({ kind: 'allinone', pattern: '(?i)(', flags: '' }, 'x', L, 'toc')).toThrow(RuleEvalError)
    try {
      evalAllInOne({ kind: 'allinone', pattern: '^甲(?m)', flags: '' }, '甲', L, 'toc')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(RuleEvalError)
      expect((e as Error).message).toContain('^甲(?m)')
      expect((e as RuleEvalError).segmentIndex).toBe(L.segmentIndex)
    }
  })

  it('无标志不回归', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: '(\\d+)', flags: '' }, 'a1 b22', L, 'toc')
    expect(rowsOf(v)).toEqual([
      ['1', '1'],
      ['22', '22'],
    ])
  })

  it('evaluate 端到端：`:(?i)…` 与 `:(?im)…` 走同一构造口', async () => {
    expect(rowsOf(await evaluate(':(?i)abc', { html: 'ABC' }, 'toc'))).toEqual([['ABC']])
    expect(rowsOf(await evaluate(':(?im)^abc$', { html: 'ABC\nabc' }, 'toc'))).toEqual([['ABC'], ['abc']])
  })
})
