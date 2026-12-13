import { describe, expect, it } from 'vitest'
import { EngineError, UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { lex } from '@dsh-novel/engine/rule/lexer.js'
import { parseCst } from '@dsh-novel/engine/rule/parser.js'
import type { CstNode } from '@dsh-novel/engine/rule/parser.js'
import { analyze } from '@dsh-novel/engine/rule/semantic.js'
import type { RuleIR } from '@dsh-novel/engine/rule/ir.js'
import { printCanonical, printLossless } from '@dsh-novel/engine/rule/printer.js'
import { lower } from '@dsh-novel/engine/rule/lowering.js'
import type { RuleUsage } from '@dsh-novel/engine/types.js'
import { CASES, type ConformanceCase } from './rule-conformance/cases.js'
import { stripSpans } from '../support/rule-spans.js'

/**
 * Printer 双模式的 property 门：**无损回写（CST → 原串逐字节）** 与 **规范打印（IR → 可重读串）**。
 *
 * 口径（R5 收窄后的现状）：
 * - 无损：先序遍历叶 `text` 顺序拼接 ≡ 原串；CST 是 trivia 与受保护区都保留的无损树，故对任意串恒成立。
 * - 规范：`printCanonical` 必然换串（前缀规范化、OnlyOne 收口、`@@` 折叠重编码），故判据是
 *   「打印串重读的 IR **去 span 投影** 深等于原 IR」+ 幂等，不是字节等价。
 *   `lower` 的 Plan 门由 IR 镜像门与 conformance 门钉住；本文件另钉「规范串重读后的 `lower` 与重读前
 *   `lower(ir)` 深等」——打印只该换串，不该换 Plan。
 * - 规范打印的段文本取自 `raws`：IR 的 raws 是错误定位合同（与 segments 一一对应、逐字保留原文），
 *   raws 进等价判据（去 span 深等含 raws）；纯按语义字段重排会改 raws（如 `tag.a.-2` 与 `tag.a[-2]`
 *   同段不同 raw），round-trip 就不再等价。因此「规范形」落在**分隔符与构词**（组合符、反序 `-`、
 *   `##` 尾、`###`、`@@` 折叠重编码）上；段文本取 raw 原样、不按语义字段重排。
 * - JSON 模式：`printCanonical` 的 `modeHint` 必须与 `analyze` 同一值——IR 不携带模式，而 JSON 模式的
 *   jsonpath 支 raw 是支文本原文（`@json:` 前缀、`@` 开头），compat 的 `@@` 折叠在 raws 上与之同形；
 *   不区分就会静默错串（raws 变、`@@` 每轮翻倍）。
 * - 拒收串不进 round-trip：语料 throw 条按冻结的 name/facet/segmentIndex 断言，段级定位必须落在原串内。
 * - fuzz 不变量：语料变异 + 文法引导合成，前端要么产出值要么具名抛错（不 panic）；凡产出 IR 的输入，
 *   规范串重读 IR 去 span 深等于原 IR；超长（≥100k 字符）与深嵌套（≥200 段/支）用显式死线断言。
 */

// ── 断言辅助 ──────────────────────────────────────────────────────────

function analyzeText(rule: string, usage: RuleUsage, mode?: 'json'): ReturnType<typeof analyze> {
  return analyze(parseCst(lex(rule), 'rule'), 'rule', usage, mode)
}

function analyzeCase(c: ConformanceCase): ReturnType<typeof analyze> {
  return analyzeText(c.rule, c.usage ?? 'list', c.mode)
}

/** 语料 case 的 modeHint（缺省不传；`mode:'json'` 才传）。 */
function modeHintOf(c: ConformanceCase): 'json' | undefined {
  return c.mode
}

/** 规范串重读：打印（带同一 modeHint）→ lex → parseCst → analyze，返回 IR。 */
function reanalyzeCanonical(ir: RuleIR, mode?: 'json'): RuleIR {
  return analyze(parseCst(lex(printCanonical(ir, mode)), 'rule'), 'rule', ir.usage, mode).ir
}

// ── ① 无损回写 ────────────────────────────────────────────────────────

describe('Printer：无损回写（CST → 原串）', () => {
  for (const c of CASES) {
    it(`${c.id}：printLossless(parseCst(lex(rule))) 逐字节等于 rule`, () => {
      expect(printLossless(parseCst(lex(c.rule), 'rule'))).toBe(c.rule)
    })
  }

  it('无损：trivia / 受保护区 / `@@` 折叠都原样保留（不裁剪、不重排）', () => {
    const samples = [
      '',
      '  \n\t  ',
      '  @css:a  ||  @text ',
      '@@css:.x',
      '<js>a@@b||c</js>',
      '{{ @@h1@text }}',
      '@put:{k:"v##w"}',
      'a\n b\n',
      '第$1章 $2',
    ]
    for (const sample of samples) {
      expect(printLossless(parseCst(lex(sample), 'rule')), `无损回写：${JSON.stringify(sample)}`).toBe(sample)
    }
  })

  it('无损：随机采样的 40 条串逐字节往返（叶 text 顺序拼接恒等于原串）', () => {
    let state = 0x2f6e2b1
    const random = (): number => {
      state = (state * 1103515245 + 12345) >>> 0
      return state / 0x1_0000_0000
    }
    const pool = '@#|&%~<>{}[]()"\'/.:-+$0123456789abcXYZ \n\t'
    for (let i = 0; i < 40; i++) {
      const length = Math.floor(random() * 60)
      let sample = ''
      for (let k = 0; k < length; k++) sample += pool.charAt(Math.floor(random() * pool.length))
      expect(printLossless(parseCst(lex(sample), 'rule')), `随机串：${JSON.stringify(sample)}`).toBe(sample)
    }
  })
})

// ── ② 规范 round-trip：去 span 深等 + 幂等 + 构词表 ─────────────────────

describe('Printer：规范打印 round-trip（去 span 投影）与幂等', () => {
  for (const c of CASES) {
    if (c.expect.kind !== 'plan') continue
    it(`${c.id}：规范串重读 IR 去 span 投影 ≡ 原 IR`, () => {
      const ir = analyzeCase(c).ir
      expect(stripSpans(reanalyzeCanonical(ir, modeHintOf(c))), `规则「${c.rule}」`).toEqual(stripSpans(ir))
    })
    it(`${c.id}：规范打印幂等（重读再打印逐字节同）`, () => {
      const ir = analyzeCase(c).ir
      const canonical = printCanonical(ir, modeHintOf(c))
      expect(printCanonical(reanalyzeCanonical(ir, modeHintOf(c)), modeHintOf(c))).toBe(canonical)
    })
  }

  it('分支首 raw 以前导空白开头：规范串重读保留该空白（`@\\tcss:.x` 形态，逐字节）', () => {
    // 形态来源：P2b T1 探针 `@\tcss:.x`——`@` 段界后紧跟制表/空白，首个 raw 就以空白开头。
    // 根级 trim（以及链首 `-` 后的 trim）会把规范串开头的这段空白当 trivia 剥掉，raw 随之变形，
    // round-trip 就不再深等。判据：重读的 token 序列拼回原串逐字节一致 + 去 span 深等 + 幂等。
    // 非首支本来就不受根级 trim 影响：这格钉住修复不在那里多补 `@`（规范形仍按「段界不写」的旧投影）。
    const cases = [
      { rule: '@\tcss:.x', usage: 'value' as const, canonical: '@\tcss:.x', keepTokens: true },
      { rule: '@  class.item', usage: 'list' as const, canonical: '@  class.item', keepTokens: true },
      { rule: '@\n\tclass.item', usage: 'value' as const, canonical: '@\n\tclass.item', keepTokens: true },
      { rule: '-@\tcss:.x', usage: 'value' as const, canonical: '-@\tcss:.x', keepTokens: true },
      { rule: 'text||@\tcss:.x', usage: 'value' as const, canonical: 'text||\tcss:.x', keepTokens: false },
    ]
    for (const c of cases) {
      const ir = analyzeText(c.rule, c.usage).ir
      const canonical = printCanonical(ir)
      expect(canonical, `规则「${JSON.stringify(c.rule)}」的规范串`).toBe(c.canonical)
      if (c.keepTokens) {
        expect(
          lex(canonical).map((token) => token.text),
          `规则「${JSON.stringify(c.rule)}」的 token 序列`,
        ).toEqual(lex(c.rule).map((token) => token.text))
      }
      const reread = reanalyzeCanonical(ir)
      expect(stripSpans(reread), `规则「${JSON.stringify(c.rule)}」重读 IR 去 span`).toEqual(stripSpans(ir))
      expect(printCanonical(reread), `规则「${JSON.stringify(c.rule)}」规范打印幂等`).toBe(canonical)
    }
  })

  it('lower(规范串重读 IR) 深等于 lower(原 IR) 与语料冻结 plan：lowering 闭环（Task 10 解锁）', () => {
    for (const c of CASES) {
      if (c.expect.kind !== 'plan') continue
      const ir = analyzeCase(c).ir
      // 分工：`lower(ir)` 本身等于 plan 由 rule-ir-mirror 的镜像门与 rule-conformance 的基线回放钉住；
      // 这里钉「规范打印不改变 Plan」——重读后的 IR 既等于原 IR 的 lower，也回到语料冻结 plan。
      const rereadLower = lower(reanalyzeCanonical(ir, modeHintOf(c)))
      expect(rereadLower, `规则「${c.rule}」：重读 lower 与原 IR lower`).toEqual(lower(ir))
      expect(rereadLower, `规则「${c.rule}」：重读 lower 回到语料 plan`).toEqual(c.expect.plan)
    }
  })

  interface CanonicalCase {
    rule: string
    usage: RuleUsage
    mode?: 'json'
    canonical: string
  }
  const CANONICAL_CASES: readonly CanonicalCase[] = [
    // 组合符：|| → first / && → and / %% → zip；空支被丢弃后组合符仍回写（`first` 与缺省同档不写）
    { rule: 'text', usage: 'value', canonical: 'text' },
    { rule: 'text||html', usage: 'value', canonical: 'text||html' },
    { rule: 'text&&href', usage: 'value', canonical: 'text&&href' },
    { rule: 'text%%href', usage: 'value', canonical: 'text%%href' },
    { rule: 'text&&', usage: 'value', canonical: 'text&&' },
    { rule: '&&', usage: 'value', canonical: '&&' },
    // 反序 `-` 与 `+` 前缀：`+` 只在 list 用途剥（IR 无此信息，value 用途的 `+` 留在第一 raw）
    { rule: '-class.item@text', usage: 'list', canonical: '-class.item@text' },
    { rule: '+class.item@text', usage: 'list', canonical: 'class.item@text' },
    { rule: '+class.item@text', usage: 'value', canonical: '+class.item@text' },
    // 净化尾两两配对 / OnlyOne 收口 / 奇数残项补空 replacement / 链体末尾空白属 raw
    { rule: 'class.item@text##甲##乙', usage: 'value', canonical: 'class.item@text##甲##乙' },
    { rule: 'class.item@text ##x', usage: 'value', canonical: 'class.item@text ##x##' },
    { rule: 'a##甲##乙 ##丙', usage: 'value', canonical: 'a##甲##乙 ##丙##' },
    { rule: 'a##x', usage: 'value', canonical: 'a##x##' },
    // pattern 以 `#` 结尾且替换为空：尾 `##` 会被 parseTails 的 `###` 前瞻读成 OnlyOne（尾 `#` 被当分隔符），
    // 故这一形省略尾分隔符（`##pattern`）；IR 本来就 onlyOne 的 `a####`（pattern 恰为 `#`）则把标志缩成一个 `#`
    { rule: 'a##x#', usage: 'value', canonical: 'a##x#' },
    { rule: 'a####', usage: 'list', canonical: 'a####' },
    { rule: '##:author"[^"]+"([^"]*)##$1###', usage: 'value', canonical: '##:author"[^"]+"([^"]*)##$1###' },
    // 段规范形：索引 / 排除 / 显式前缀剥后 raw / JSON 模式
    { rule: 'li[-1:0]', usage: 'list', canonical: 'li[-1:0]' },
    { rule: 'tag.a.-2', usage: 'value', canonical: 'tag.a.-2' },
    { rule: 'tag.a!0:-1', usage: 'value', canonical: 'tag.a!0:-1' },
    { rule: '@css:li.clearfix', usage: 'list', canonical: 'css:li.clearfix' },
    { rule: 'data[*]', usage: 'list', mode: 'json', canonical: 'data[*]' },
    { rule: '@json:$.a.b', usage: 'list', mode: 'json', canonical: '@json:$.a.b' },
    // 受保护区文本原样：js 块 / {{…}} / @put 值区 / @get 变量 / 模板态整支
    { rule: '<js>a||b##c</js>', usage: 'list', canonical: '<js>a||b##c</js>' },
    { rule: '{{@@h1@text}}', usage: 'list', canonical: '{{@@h1@text}}' },
    { rule: '@put:{k##v}', usage: 'value', canonical: 'put:{k##v}' },
    { rule: '@get:{n}', usage: 'value', canonical: '@get:{n}' },
    { rule: '最近更新：@get:{time}', usage: 'value', canonical: '最近更新：@get:{time}' },
    // `@@` 折叠：重读仍得一个 `@`
    { rule: '@@css:.x', usage: 'value', canonical: '@@css:.x' },
    // XPath 头里的字面 `@`（顶层字面 `@` 一律折叠重编码成 `@@`，重读仍得一个 `@`）
    { rule: '@XPath:.//a/text()', usage: 'value', canonical: '@@XPath:.//a/text()' },
    { rule: '//div[@id="x"]/a/@href', usage: 'value', canonical: '//div[@id="x"]/a/@@href' },
    // 全形特殊串：零分支 / 裸前缀
    { rule: '', usage: 'list', canonical: '' },
    { rule: '-', usage: 'list', canonical: '-' },
    { rule: '@', usage: 'list', canonical: '' },
    { rule: '###', usage: 'list', canonical: '###' },
    // AllInOne / regexRow：整支按原文成段（段 raw 取支文本，`@` 是文本内字面）
    { rule: ':a@b', usage: 'list', canonical: ':a@b' },
    { rule: '@cs]:.$3', usage: 'value', canonical: '@cs]:.$3' },
  ]

  for (const c of CANONICAL_CASES) {
    it(`构词表：${JSON.stringify(c.rule)} → ${JSON.stringify(c.canonical)}`, () => {
      const ir = analyzeText(c.rule, c.usage, c.mode).ir
      const canonical = printCanonical(ir, c.mode)
      expect(canonical).toBe(c.canonical)
      // 构词表同样过 round-trip 与幂等（构词不是自说自话）
      const reread = reanalyzeCanonical(ir, c.mode)
      expect(stripSpans(reread)).toEqual(stripSpans(ir))
      expect(printCanonical(reread, c.mode)).toBe(canonical)
    })
  }

  it('规范打印不修改输入 IR，也不依赖 span（打印同一 IR 的浅拷贝结果一致）', () => {
    const ir = analyzeText('class.item@text##甲##乙', 'value').ir
    const before = JSON.stringify(stripSpans(ir))
    const canonical = printCanonical(ir)
    expect(JSON.stringify(stripSpans(ir))).toBe(before)
    const copy: RuleIR = { ...ir, span: { start: { offset: 0, line: 1, col: 1 }, end: { offset: 0, line: 1, col: 1 } } }
    expect(printCanonical(copy)).toBe(canonical)
  })
})

// ── ②b JSON 模式同形 IR：`modeHint` 区分（审查复现的三条反例）───────────

describe('Printer：JSON 模式同形 IR 由 modeHint 区分（可重读、不翻倍）', () => {
  /** 多轮「打印 → 重读 → 再打印」：每轮串必须相同（`@@` 不得翻倍），每轮 IR 去 span 必须与首轮相等。 */
  function expectStable(ir: RuleIR, mode: 'json' | undefined, expected: string): void {
    let current = ir
    for (let round = 0; round < 3; round++) {
      const canonical = printCanonical(current, mode)
      expect(canonical, `第 ${round + 1} 轮规范串`).toBe(expected)
      current = reanalyzeCanonical(current, mode)
      expect(stripSpans(current), `第 ${round + 1} 轮重读 IR 去 span`).toEqual(stripSpans(ir))
    }
  }

  it('compat `@@json:$.a`：compat 侧折叠重编码成 `@@`，重读同形、多轮不翻倍', () => {
    expectStable(analyzeText('@@json:$.a', 'value').ir, undefined, '@@json:$.a')
  })

  it('json `@json:$.a` 与 compat `@@json:$.a` 产出同形 IR，靠 modeHint 分别回写', () => {
    const compat = analyzeText('@@json:$.a', 'value').ir
    const json = analyzeText('@json:$.a', 'value', 'json').ir
    expect(stripSpans(json), '两种模式同形 IR（IR 不携带 mode）').toEqual(stripSpans(compat))
    expect(printCanonical(compat), 'compat 侧：顶层 `@` 折叠').toBe('@@json:$.a')
    expect(printCanonical(json, 'json'), 'JSON 侧：支文本原文').toBe('@json:$.a')
    expectStable(compat, undefined, '@@json:$.a')
    expectStable(json, 'json', '@json:$.a')
  })

  it('json `data[*].@type`：JSON 侧原文、多轮不翻倍；compat 读法才会折成 `@@`', () => {
    const ir = analyzeText('data[*].@type', 'list', 'json').ir
    expect(printCanonical(ir, 'json')).toBe('data[*].@type')
    expect(printCanonical(ir), '不给 modeHint 的 compat 读法（说明为什么必须传）').toBe('data[*].@@type')
    expectStable(ir, 'json', 'data[*].@type')
  })

  it('json `a@b`：JSON 侧原文、多轮不翻倍', () => {
    expectStable(analyzeText('a@b', 'value', 'json').ir, 'json', 'a@b')
  })
})

// ── ③ Task 7/8 交接样例：CASES 之外的边界也过 round-trip ─────────────────

describe('Printer：交接样例 round-trip（CASES 之外的边界）', () => {
  interface HandoverCase {
    rule: string
    usage: RuleUsage
    mode?: 'json'
  }
  // `+` 前缀四种形态 / AllInOne / regexRow / 尾与空白 / 受保护区 / JSON 模式 / 隐式 JSONPath
  const HANDOVER_CASES: readonly HandoverCase[] = [
    { rule: '+class.item@text', usage: 'value' },
    { rule: '+class.item@text', usage: 'list' },
    { rule: '+@css:.x', usage: 'value' },
    { rule: '+@css:.x', usage: 'list' },
    { rule: '+@put:{k:"v"}', usage: 'value' },
    { rule: '+//div[1]/@href', usage: 'value' },
    { rule: '+//div[1]/@href', usage: 'list' },
    { rule: '+@@css:.x', usage: 'value' },
    { rule: '+a @text', usage: 'value' },
    { rule: '+class.item@text ##x', usage: 'value' },
    { rule: '+', usage: 'value' },
    { rule: ':href="(/read[^"]*html)">([^<]*)', usage: 'list' },
    { rule: ':a||b&&c', usage: 'list' },
    { rule: '第$1章 $2', usage: 'list' },
    { rule: '第$1章@$2', usage: 'list' },
    { rule: '$0', usage: 'list' },
    { rule: '<js>{{x}}</js>', usage: 'value' },
    { rule: '{{a$1b}}', usage: 'list' },
    { rule: '最近更新：@get:{time}', usage: 'value' },
    { rule: 'data[*]', usage: 'list', mode: 'json' },
    { rule: '@json:$.a.b', usage: 'list', mode: 'json' },
    { rule: 'a||b', usage: 'list', mode: 'json' },
    { rule: 'a<js>b{{x}}', usage: 'value' },
    { rule: '.[?(@.bookName)]', usage: 'list' },
    { rule: 'class.item@text##甲##乙##丙##丁', usage: 'value' },
    { rule: 'a##x##', usage: 'value' },
    { rule: 'li[-1:0]', usage: 'list' },
  ]

  for (const c of HANDOVER_CASES) {
    it(`${JSON.stringify(c.rule)}（${c.usage}${c.mode === undefined ? '' : `/${c.mode}`}）：无损 + 去 span round-trip + 幂等`, () => {
      const cst = parseCst(lex(c.rule), 'rule')
      expect(printLossless(cst)).toBe(c.rule)
      const ir = analyze(cst, 'rule', c.usage, c.mode).ir
      const canonical = printCanonical(ir, c.mode)
      const reread = reanalyzeCanonical(ir, c.mode)
      expect(stripSpans(reread)).toEqual(stripSpans(ir))
      expect(printCanonical(reread, c.mode)).toBe(canonical)
    })
  }
})

// ── ④ 拒收串同抛口径 ──────────────────────────────────────────────────

describe('Printer：语料 throw 条的拒收定位与冻结基线一致', () => {
  it('语料条数与 conformance 基线一致（66 条：60 plan / 6 throw）', () => {
    expect(CASES).toHaveLength(66)
    expect(CASES.filter((c) => c.expect.kind === 'plan')).toHaveLength(60)
    expect(CASES.filter((c) => c.expect.kind === 'throw')).toHaveLength(6)
  })

  for (const c of CASES) {
    if (c.expect.kind !== 'throw') continue
    const expected = c.expect
    it(`${c.id}：拒收 name/facet/segmentIndex 与冻结基线同、段级定位落在原串`, () => {
      let caught: unknown
      try {
        analyzeCase(c)
      } catch (error) {
        caught = error
      }
      expect(caught, `语料 ${c.id}：前端应拒收`).toBeInstanceOf(UnsupportedRuleError)
      if (!(caught instanceof EngineError)) throw new Error(`语料 ${c.id}：抛出物不是 EngineError`)
      expect(caught.name).toBe(expected.name)
      expect(caught.facet).toBe(expected.facet)
      expect(caught.segmentIndex).toBe(expected.segmentIndex)
      expect(caught.segmentRaw, `语料 ${c.id}：段级定位原文非空`).not.toBe('')
      expect(c.rule.includes(caught.segmentRaw), `语料 ${c.id}：segmentRaw 是原串切片`).toBe(true)
      expect(caught.message, `语料 ${c.id}：拒收消息非空`).not.toBe('')
    })
  }
})

// ── ⑤ RF5 fuzz 不变量 + 超长/深嵌套死线 ────────────────────────────────

/** 确定性 RNG（mulberry32）：同一 seed 的 fuzz 输入逐次可复现，不靠 Math.random。 */
function seedRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const FUZZ_CHARS = '@#|&%~<>{}[]()"\'/.:-+$0123456789abcXYZ \n\t_'

/** 语料变异：插 / 删 / 换字符，每处 1 次、每串 1–3 处。 */
function mutate(rule: string, random: () => number, ops: number): string {
  let out = rule
  for (let k = 0; k < ops; k++) {
    const op = Math.floor(random() * 3)
    const at = Math.floor(random() * (out.length + 1))
    const ch = FUZZ_CHARS.charAt(Math.floor(random() * FUZZ_CHARS.length))
    if (op === 0) out = `${out.slice(0, at)}${ch}${out.slice(at)}`
    else if (op === 1) out = at < out.length ? `${out.slice(0, at)}${out.slice(at + 1)}` : out
    else out = at < out.length ? `${out.slice(0, at)}${ch}${out.slice(at + 1)}` : `${out}${ch}`
  }
  return out
}

interface FuzzInput {
  rule: string
  usage: RuleUsage
  mode?: 'json'
}

function pick<T>(random: () => number, items: readonly T[], fallback: T): T {
  return items[Math.floor(random() * items.length)] ?? fallback
}

/** 文法引导合成：前缀 + 变体链 + 尾，词池覆盖受保护区 / 模板态 / 索引排除 / 模板字面段。 */
function synthesize(random: () => number): FuzzInput {
  const prefixes = ['', '-', '+', '@', '@css:', '@XPath:', '@json:', '@get:{n}', '@put:{k:"v"}', '@@'] as const
  const segments = [
    'text',
    'html',
    'class.item',
    'li[-1:0]',
    'tag.a.-2',
    '$.a.b',
    'data[*]',
    '//div[@id="x"]',
    '<js>x</js>',
    '{{a||b}}',
    'put:{k:"v"}',
    '第$1章',
    'https://e.com/{{page}}',
    'bookId',
    'li[!a:b]',
  ] as const
  const combinators = ['', '||', '&&', '%%'] as const
  const tails = ['', '##甲##乙', '##甲', '###', '##<!--[\\s\\S]*?-->##'] as const

  const prefix = pick(random, prefixes, '')
  const left = pick(random, segments, 'text')
  const firstCombinator = pick(random, combinators, '')
  const right = pick(random, segments, 'text')
  const secondCombinator = pick(random, combinators, '')
  const third = pick(random, segments, 'text')
  const tail = pick(random, tails, '')
  const chain =
    firstCombinator === ''
      ? left
      : secondCombinator === ''
        ? `${left}${firstCombinator}${right}`
        : `${left}${firstCombinator}${right}${secondCombinator}${third}`
  const usage: RuleUsage = random() < 0.5 ? 'value' : 'list'
  const fuzz: FuzzInput = { rule: `${prefix}${chain}${tail}`, usage }
  if (random() < 0.12) fuzz.mode = 'json'
  return fuzz
}

describe('Printer：RF5 fuzz 不变量与死线（超长 / 深嵌套）', () => {
  it('CASES 变异 + 文法引导合成 ≥200 条：前端要么产出值要么具名抛错；无损回写恒等；规范串重读同形且幂等', () => {
    const random = seedRandom(20261204)
    const seen = new Map<string, FuzzInput>()
    let mutated = 0
    for (const c of CASES) {
      for (let i = 0; i < 6; i++) {
        const rule = mutate(c.rule, random, 1 + Math.floor(random() * 3))
        const input: FuzzInput = { rule, usage: c.usage ?? 'list' }
        if (c.mode !== undefined) input.mode = c.mode
        const key = `${input.usage}|${input.mode ?? ''}|${rule}`
        if (!seen.has(key)) seen.set(key, input)
        mutated++
      }
    }
    let synthesized = 0
    for (let i = 0; i < 400; i++) {
      const input = synthesize(random)
      const key = `${input.usage}|${input.mode ?? ''}|${input.rule}`
      if (!seen.has(key)) seen.set(key, input)
      synthesized++
    }
    // 固定变体：分支首 raw 以前导空白开头（P2b T1 探针形态 `@\tcss:.x` 一族）。不消耗 RNG，只补覆盖，
    // 不位移既有 fuzz 输入流；前导空白在规范串里必须留在段内，重读不得当 root trivia 剥走。
    for (const rule of ['@\tcss:.x', '@  class.item', '@\n\tclass.item', '-@\tcss:.x', 'text||@\tcss:.x']) {
      const input: FuzzInput = { rule, usage: rule === '@  class.item' ? 'list' : 'value' }
      const key = `${input.usage}|${input.mode ?? ''}|${input.rule}`
      if (!seen.has(key)) seen.set(key, input)
    }
    // 固定变体 2：pattern 尾 `#` / `###` 边界（P2b T5b 复现串）。同样不消耗 RNG；规范打印曾把 `##x#`
    // 补成 `##x###`，重读翻成 onlyOne + `x→`（语料现量原串 pattern 尾 `#+#` 即此形）。
    for (const rule of ['a##x#', 'a####', 'a##x###', '.chapter-content@tml##+!--[\\S]*?-->#+#']) {
      const input: FuzzInput = { rule, usage: 'value' }
      const key = `${input.usage}|${input.mode ?? ''}|${input.rule}`
      if (!seen.has(key)) seen.set(key, input)
    }
    const inputs = [...seen.values()]
    expect(mutated).toBeGreaterThanOrEqual(250)
    expect(synthesized).toBeGreaterThanOrEqual(400)
    expect(inputs.length, '去重后的 fuzz 输入').toBeGreaterThanOrEqual(200)

    let sawValue = 0
    let sawThrow = 0
    for (const input of inputs) {
      const label = `fuzz 输入（usage=${input.usage}，mode=${input.mode ?? ''}）：${JSON.stringify(input.rule)}`
      const started = Date.now()

      let cst: CstNode
      try {
        cst = parseCst(lex(input.rule), 'rule')
      } catch (error) {
        throw new Error(`${label} → CST 阶段 panic：${String(error)}`, { cause: error })
      }
      expect(printLossless(cst), `无损回写恒等：${label}`).toBe(input.rule)

      let analyzed: ReturnType<typeof analyze> | null = null
      try {
        analyzed = analyze(cst, 'rule', input.usage, input.mode)
      } catch (error) {
        if (!(error instanceof UnsupportedRuleError)) {
          throw new Error(`${label} → 前端非具名拒收（panic）：${String(error)}`, { cause: error })
        }
        sawThrow++
      }
      if (analyzed !== null) {
        sawValue++
        let canonical: string
        try {
          canonical = printCanonical(analyzed.ir, input.mode)
        } catch (error) {
          throw new Error(`${label} → 规范打印 panic：${String(error)}`, { cause: error })
        }
        // 不变量：规范串重读（同一 modeHint）必须得到同形 IR（去 span 深等），且再打印逐字节同（不翻倍）。
        // 重读若具名拒收也算「前端不 panic」，但那就断了 round-trip，故这里按失败处理。
        let reread: ReturnType<typeof analyze> | null = null
        try {
          reread = analyze(parseCst(lex(canonical), 'rule'), 'rule', input.usage, input.mode)
        } catch (error) {
          if (!(error instanceof UnsupportedRuleError)) {
            throw new Error(`${label} → 规范串重读非具名拒收（panic）：${String(error)}`, { cause: error })
          }
        }
        expect(reread, `${label} → 规范串重读应产出 IR（不是拒收）`).not.toBeNull()
        if (reread !== null) {
          expect(stripSpans(reread.ir), `${label} → 规范串重读 IR 去 span 不等`).toEqual(stripSpans(analyzed.ir))
          expect(printCanonical(reread.ir, input.mode), `${label} → 规范打印不幂等`).toBe(canonical)
        }
      }

      const elapsed = Date.now() - started
      expect(elapsed, `${label} 单条 fuzz 超过死线`).toBeLessThan(1_000)
    }
    expect(sawValue, 'fuzz 不能全拒收（空转）').toBeGreaterThan(0)
    expect(sawThrow, 'fuzz 不能全受理（没摸到拒收路径）').toBeGreaterThan(0)
  }, 60_000)

  it('超长（≥100k 字符）不挂死：无损回写 + 规范打印 + 规范串重读都在死线内', () => {
    const longWord = 'a'.repeat(100_000)
    const longProtected = `<js>${'a'.repeat(100_000)}</js>`
    const longChain = `@css:.x@text${'||@css:.x@text'.repeat(9_000)}`
    for (const rule of [longWord, longProtected, longChain]) {
      expect(rule.length, '超长样例长度').toBeGreaterThanOrEqual(100_000)
      const started = Date.now()
      const cst = parseCst(lex(rule), 'rule')
      expect(printLossless(cst), `超长 ${rule.length} 字符无损回写`).toBe(rule)
      const { ir } = analyze(cst, 'rule', 'list')
      const canonical = printCanonical(ir)
      analyze(parseCst(lex(canonical), 'rule'), 'rule', 'list')
      const elapsed = Date.now() - started
      expect(elapsed, `超长 ${rule.length} 字符全链超过死线`).toBeLessThan(5_000)
    }
  }, 30_000)

  it('深嵌套（≥200 段 / ≥200 支）不挂死：解析 + 规范打印 + 重读都在死线内', () => {
    const deepSegments = `@css:.x${'@text'.repeat(299)}`
    const deepBranches = `text${'||text'.repeat(299)}`
    for (const rule of [deepSegments, deepBranches]) {
      const started = Date.now()
      const { ir } = analyze(parseCst(lex(rule), 'rule'), 'rule', 'list')
      const branch = ir.branches[0]
      if (branch === undefined) throw new Error(`深嵌套样例缺分支：${JSON.stringify(rule.slice(0, 40))}`)
      if (rule === deepSegments) expect(branch.segments.length, '深嵌套段数').toBeGreaterThanOrEqual(200)
      else expect(ir.branches.length, '深嵌套支数').toBeGreaterThanOrEqual(200)
      const canonical = printCanonical(ir)
      const reread = analyze(parseCst(lex(canonical), 'rule'), 'rule', 'list').ir
      expect(stripSpans(reread)).toEqual(stripSpans(ir))
      const elapsed = Date.now() - started
      expect(elapsed, `深嵌套 ${rule.length} 字符超过死线`).toBeLessThan(5_000)
    }
  }, 30_000)
})

// ── ⑥ pattern 尾 `#` 与尾 `##`/`###` 的边界：规范打印不得翻转 onlyOne ──────

describe('Printer：pattern 尾 # / ### 边界的 onlyOne 翻转（P2b T5b 复现）', () => {
  interface HashBoundaryCase {
    rule: string
    usage: RuleUsage
  }
  const HASH_BOUNDARY_CASES: readonly HashBoundaryCase[] = [
    // 最小复现：奇数残项 `pattern=x#` 换空串。规范打印曾补成 `##x###`，重读翻成 onlyOne + `x→`。
    { rule: 'a##x#', usage: 'value' },
    // 语料现量原串（T5 报告 concerns 1，pattern 尾 `#+#`）：`onlyOne false→true`、`#+#→#+`。
    { rule: '.chapter-content@tml##+!--[\\S]*?-->#+#', usage: 'value' },
    // 反方向：IR 本来就 onlyOne，pattern 恰为 `#` 换空串（`####` = 分隔 `##` + pattern 尾 `#` + 标志 `#`）。
    { rule: 'a####', usage: 'list' },
    // onlyOne + 空替换的普通形（尾 `##` 是空替换分隔符、不是 pattern 内容）：现状已对，回归不翻。
    { rule: 'a##x###', usage: 'value' },
  ]

  for (const c of HASH_BOUNDARY_CASES) {
    it(`${JSON.stringify(c.rule)}（${c.usage}）：规范串重读 lower 深等重读前 lower(ir) + IR 去 span 深等 + 幂等`, () => {
      const ir = analyzeText(c.rule, c.usage).ir
      const before = lower(ir)
      const canonical = printCanonical(ir)
      const reread = reanalyzeCanonical(ir)
      expect(stripSpans(reread)).toEqual(stripSpans(ir))
      expect(lower(reread), '规范串重读后的产物深等重读前 lower(ir)').toEqual(before)
      expect(printCanonical(reread), '规范打印幂等').toBe(canonical)
    })
  }

  it('onlyOne 语义位不因尾 # 串翻转（显式断言两向）', () => {
    const plain = analyzeText('a##x#', 'value').ir
    expect(plain.onlyOne).toBe(false)
    const plainReread = reanalyzeCanonical(plain)
    expect(plainReread.onlyOne).toBe(false)
    expect(plainReread.replaces).toEqual([{ pattern: 'x#', flags: '', replacement: '' }])
    const flagged = analyzeText('a####', 'list').ir
    expect(flagged.onlyOne).toBe(true)
    const flaggedReread = reanalyzeCanonical(flagged)
    expect(flaggedReread.onlyOne).toBe(true)
    expect(flaggedReread.replaces).toEqual([{ pattern: '#', flags: '', replacement: '' }])
  })
})
