import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/evaluate.js'
import { compileRulePlan, isPutOnlyRule } from '@dsh-novel/engine/compiler.js'
import { parseTails, splitRulePieces } from '@dsh-novel/engine/grammar.js'
import type { EvalContext, ParsedRule, RuleUsage } from '@dsh-novel/engine/types.js'
import { lex } from '@dsh-novel/engine/rule/lexer.js'
import { parseCst } from '@dsh-novel/engine/rule/parser.js'
import { analyze } from '@dsh-novel/engine/rule/semantic.js'
import { lower } from '@dsh-novel/engine/rule/lowering.js'
import { printCanonical, printLossless } from '@dsh-novel/engine/rule/printer.js'
import type { RuleIR } from '@dsh-novel/engine/rule/ir.js'
import { stripSpans } from '../support/rule-spans.js'

/**
 * 片级尾的门（C5）：`##` 替换尾**之后**仍跟 JS 区（`<js>…</js>` 块 / `@js:` 内联）时，JS 区不再被
 * 吞进替换 pattern，而是先成**片**：片 = 段序列 + 该片替换尾；求值按片序（片 1 从 null 起步、片 n 用
 * 片 n-1 的结果做种子）。
 *
 * 本文件钉住四件事：
 * 1. `splitRulePieces` 的切分表（首个 `##` 之前的 JS 区**不**成片；`###` 只记全局标志、不落片文本）；
 * 2. **编译入口与手工流水线同形**：`compileRulePlan` 与 `lower(analyze(parseCst(lex(…))))` 对同一串产物深等；
 * 3. 求值顺序：片内先切尾、再交给下一片的 JS；`@js:` 与 `<js>` 同轴；
 * 4. 规范打印逐片拼、重读回到同一 IR（含 `pieces`）。
 */

/** 新前端真入口：lex → parseCst → analyze → lower。 */
function newPlanOf(rule: string, usage: RuleUsage): ParsedRule {
  return lower(analyze(parseCst(lex(rule), 'rule'), 'rule', usage).ir)
}

/** 规范串重读的 IR（同一 usage）。 */
function reanalyze(ir: RuleIR): RuleIR {
  return analyze(parseCst(lex(printCanonical(ir)), 'rule'), 'rule', ir.usage).ir
}

/** 只取 JS 区成片的语料（每条都含「首个 `##` 之后的 JS 区」）。 */
const PIECE_RULES: ReadonlyArray<{ rule: string; usage: RuleUsage }> = [
  { rule: 'class.item@text##广告<js>result.replace(/广告/g,"")</js>', usage: 'value' },
  { rule: 'a##p@js:code', usage: 'value' },
  { rule: 'a##p##r<js>x</js>', usage: 'value' },
  { rule: 'a##甲##乙<js>result</js>###', usage: 'value' },
  { rule: 'a@text##X@js:result + "!"', usage: 'value' },
  { rule: 'a@text##X<js>result + "Y"</js>##Y', usage: 'value' },
  { rule: 'a##p@js:code##q', usage: 'value' },
  { rule: 'a##p<js>x</js>tail', usage: 'value' },
]

describe('splitRulePieces：片 = 首个 `##` 之后的 JS 区起点切一段', () => {
  it('`<js>` 块在首个 `##` 之后：块起点切片，前后两片文本无损', () => {
    expect(splitRulePieces('class.item@text##广告<js>result.replace(/广告/g,"")</js>')).toEqual({
      pieces: ['class.item@text##广告', '<js>result.replace(/广告/g,"")</js>'],
      onlyOne: false,
    })
  })

  it('`@js:` 内联在首个 `##` 之后：段起点（含前导 `@`）切片', () => {
    expect(splitRulePieces('a##p@js:code')).toEqual({ pieces: ['a##p', '@js:code'], onlyOne: false })
  })

  it('首个 `##` **之前**的 JS 区不成片（整条仍是一片）', () => {
    expect(splitRulePieces('a<js>x</js>##p')).toEqual({ pieces: ['a<js>x</js>##p'], onlyOne: false })
    expect(splitRulePieces('a@js:code##p##r')).toEqual({ pieces: ['a@js:code##p##r'], onlyOne: false })
  })

  it('`##` 可有多个尾段，JS 区在尾之后才切片', () => {
    expect(splitRulePieces('a##p##r<js>x</js>')).toEqual({ pieces: ['a##p##r', '<js>x</js>'], onlyOne: false })
  })

  it('尾部 `###` 记成全局 onlyOne，不落进片文本', () => {
    expect(splitRulePieces('a##甲##乙<js>result</js>###')).toEqual({
      pieces: ['a##甲##乙', '<js>result</js>'],
      onlyOne: true,
    })
  })

  it('多片 + 尾部 `####`（非法 OnlyOne 拼写）：`###` 记标志，第四枚 `#` 按字面留在末片', () => {
    // 合法 OnlyOne 只由构词追加 `###`；`####` 的第四枚 `#` 是字面文本——与 `parseTails` 只剥一枚 `#` 的
    // 口径同轴，本口整体去掉 `###` 三枚后把剩下的 `#` 交给末片。该形态只出现在 fuzz/手写变体里，不是
    // 合法 OnlyOne 拼写；若末片是非法 CSS 选择器，求值层照旧点名抛（宁炸不猜），不会静默换值，也不改变
    // 真实规则的片界。
    expect(splitRulePieces('a##p<js>x</js>####')).toEqual({
      pieces: ['a##p', '<js>x</js>', '#'],
      onlyOne: true,
    })
    // `@js:` 片吃到串尾：游离的 `#` 是代码文本的一部分，不另起一片。
    expect(splitRulePieces('a##p@js:code####')).toEqual({ pieces: ['a##p', '@js:code#'], onlyOne: true })
  })

  it('JS 区的两端都断片：js 片之后的文本另起一片（含 `##` 起头的尾巴片）', () => {
    expect(splitRulePieces('a##p<js>x</js>##q')).toEqual({ pieces: ['a##p', '<js>x</js>', '##q'], onlyOne: false })
    expect(splitRulePieces('a##p<js>x</js>tail')).toEqual({ pieces: ['a##p', '<js>x</js>', 'tail'], onlyOne: false })
    expect(splitRulePieces('a##p@js:code##q')).toEqual({ pieces: ['a##p', '@js:code', '##q'], onlyOne: false })
    expect(splitRulePieces('a##p<js>x</js><js>y</js>')).toEqual({
      pieces: ['a##p', '<js>x</js>', '<js>y</js>'],
      onlyOne: false,
    })
  })

  it('受保护区内的伪 JS 文本不切片：`@put:{…}` 值区里的 `<js>` 字面按区跳过', () => {
    expect(splitRulePieces('@put:{k:"<js>x</js>"}##p<js>y</js>')).toEqual({
      pieces: ['@put:{k:"<js>x</js>"}##p', '<js>y</js>'],
      onlyOne: false,
    })
  })

  it('无 JS 区形态恒一片（含 `###` 只记标志）', () => {
    expect(splitRulePieces('a##甲##乙')).toEqual({ pieces: ['a##甲##乙'], onlyOne: false })
    expect(splitRulePieces('a##p###')).toEqual({ pieces: ['a##p'], onlyOne: true })
    expect(splitRulePieces('  a##p<js>x</js>###  ')).toEqual({ pieces: ['a##p', '<js>x</js>'], onlyOne: true })
  })

  it('`@js:` 片尾用裸 `##` 切口：代码里 `{{…}}` 区中的 `##` 仍断片（与 parseTails 护区扫描刻意不同步）', () => {
    // 片尾定位只认「下一顶层 ##」的裸 `indexOf`（ADR-0151 的同一裸切口径）：`@js:` 代码文本里的 `##`
    // 一律是规则级尾，即使它落在 `{{…}}` 字面里。parseTails 则跳过护区——两处判据各自服务自己的上游
    // 顺序，不互相冒充；本用例把这条差异钉死，防以后有人把它「修正」成第二套片界读法。
    expect(splitRulePieces('a##p@js:{{x##y}}')).toEqual({
      pieces: ['a##p', '@js:{{x', '##y}}'],
      onlyOne: false,
    })
    expect(parseTails('@js:{{x##y}}')).toEqual({ chain: '@js:{{x##y}}', replaces: [], onlyOne: false })
  })
})

describe('编译入口与手工流水线同形：片级尾产物深等', () => {
  for (const { rule, usage } of PIECE_RULES) {
    it(`规则「${rule}」：lower(analyze(…)) ≡ compileRulePlan（${usage}）`, () => {
      expect(newPlanOf(rule, usage)).toEqual(compileRulePlan(rule, 'rule', usage))
    })
  }

  it('单片规则不产 `pieces`（兼容形态真缺席）', () => {
    for (const rule of ['a##甲##乙', 'class.item@text', 'a<js>x</js>##p', 'a@js:code##p##r', 'a####']) {
      for (const usage of ['value', 'list'] as const) {
        expect(compileRulePlan(rule, 'rule', usage).pieces, `单片「${rule}」（${usage}）`).toBeUndefined()
        expect(newPlanOf(rule, usage)).toEqual(compileRulePlan(rule, 'rule', usage))
      }
    }
  })
})

describe('片的结构：首片字段是根的字段、`###` 只落最后一片', () => {
  it('`a##p<js>x</js>`：根字段取首片，pieces 两片各有自己的尾语义', () => {
    const plan = compileRulePlan('a##p<js>x</js>', 'rule', 'value')
    expect(plan.pieces).toEqual([
      {
        branches: [{ segments: [{ kind: 'default', mode: 'attr', arg: 'a', index: null }], raws: ['a'] }],
        combinator: 'first',
        reverse: false,
        replaces: [{ pattern: 'p', flags: '', replacement: '' }],
        onlyOne: false,
      },
      {
        branches: [{ segments: [{ kind: 'js', code: 'x', form: 'inline' }], raws: ['<js>x</js>'] }],
        combinator: 'first',
        reverse: false,
        replaces: [],
        onlyOne: false,
      },
    ])
    // 根字段 = 首片（兼容旧读者读到的就是片 1）
    expect(plan.branches).toEqual(plan.pieces?.[0]?.branches)
    expect(plan.replaces).toEqual(plan.pieces?.[0]?.replaces)
    expect(plan.combinator).toBe('first')
    expect(plan.reverse).toBe(false)
    expect(plan.onlyOne).toBe(false)
  })

  it('`a##甲##乙<js>result</js>###`：全局 onlyOne 落最后一片，根 onlyOne 仍取首片', () => {
    const plan = compileRulePlan('a##甲##乙<js>result</js>###', 'rule', 'value')
    expect(plan.pieces).toHaveLength(2)
    expect(plan.pieces?.[0]?.onlyOne).toBe(false)
    expect(plan.pieces?.[1]?.onlyOne).toBe(true)
    expect(plan.onlyOne).toBe(false)
    expect(plan.pieces?.[1]?.replaces).toEqual([])
  })

  it('`@js:` 片：段的 form 是 at-js、raws 记剥 `@` 后的段文本', () => {
    const plan = compileRulePlan('a##p@js:code', 'rule', 'value')
    expect(plan.pieces?.[1]?.branches[0]?.segments).toEqual([{ kind: 'js', code: 'code', form: 'at-js' }])
    expect(plan.pieces?.[1]?.branches[0]?.raws).toEqual(['js:code'])
  })

  it('isPutOnlyRule：多片按全片判定（首片纯 @put、后续 js 片是取值段 → false）', () => {
    const rule = '@put:{x:1}##p<js>1</js>'
    expect(compileRulePlan(rule, 'rule').pieces, '该串应切成多片').toBeDefined()
    expect(isPutOnlyRule(rule)).toBe(false)
    // 单片纯 @put 仍是 true（既有口径逐字节不变）
    expect(isPutOnlyRule('@put:{x:1}')).toBe(true)
    expect(isPutOnlyRule('@put:{x:1}@text')).toBe(false)
  })
})

describe('求值顺序：片 1 链 → 片 1 尾 → 片 2（以片 1 结果为种子）→ 片 2 尾', () => {
  const html = '<div class="item">广告正文</div>'

  it('`<js>` 块不再被吞：片 1 替换 → 片 2 js 以替换后文本为 result（旧行为是「广告正文」且 js 未跑）', async () => {
    const value = await evaluate('class.item@text##广告<js>result.replace(/广告/g,"")</js>', { html }, 'rule', 'value')
    expect(value).toEqual({ kind: 'value', text: '正文' })
  })

  it('尾先于其后的 JS：`a@text##X<js>…` 先替换成 `xy`，再在 js 里读 `result` → `xy!`', async () => {
    const ctx: EvalContext = { html: '<div><a>xXy</a></div>' }
    expect(await evaluate('a@text##X<js>result + "!"</js>', ctx, 'rule', 'value')).toEqual({
      kind: 'value',
      text: 'xy!',
    })
  })

  it('`@js:` 与 `<js>` 同轴：同样的种子与结果', async () => {
    const ctx: EvalContext = { html: '<div><a>xXy</a></div>' }
    expect(await evaluate('a@text##X@js:result + "!"', ctx, 'rule', 'value')).toEqual({ kind: 'value', text: 'xy!' })
  })

  it('片 1 只有独立净化尾（无链体）时也从页面文本起步', async () => {
    const ctx: EvalContext = { html: '广告正文' }
    expect(await evaluate('##广告<js>result.replace(/广告/g,"").trim()</js>', ctx, 'rule', 'value')).toEqual({
      kind: 'value',
      text: '正文',
    })
  })

  it('js 片之后的文本另起一片（以 js 结果为种子）；`##tail` 片直接作用在上一片结果上', async () => {
    const ctx: EvalContext = { html: '<div><a>xXy</a></div>' }
    expect(await evaluate('a@text##X<js>result + "Y"</js>##Y', ctx, 'rule', 'value')).toEqual({
      kind: 'value',
      text: 'xy',
    })
  })

  it('`@js:` 片之后的 `##` 尾巴另起一片（空链 + 尾），作用于 js 结果', async () => {
    const ctx: EvalContext = { html: '<div><a>xXy</a></div>' }
    expect(await evaluate('a@text##X@js:result + "Y"##Y', ctx, 'rule', 'value')).toEqual({ kind: 'value', text: 'xy' })
  })
})

describe('规范打印逐片拼：重读回同一 IR（含 pieces）且幂等', () => {
  for (const { rule, usage } of PIECE_RULES) {
    it(`规则「${rule}」：printCanonical 重读去 span 深等 + 幂等`, () => {
      const ir = analyze(parseCst(lex(rule), 'rule'), 'rule', usage).ir
      expect(ir.pieces, `规则「${rule}」应解析出 pieces`).toBeDefined()
      const canonical = printCanonical(ir)
      const reread = reanalyze(ir)
      expect(stripSpans(reread)).toEqual(stripSpans(ir))
      expect(printCanonical(reread)).toBe(canonical)
    })
  }

  it('连续 js 块之间夹纯空白（`a##p##r<js>x</js>\\n<js>y</js>`）无损往返且不生成零长空 piece', () => {
    const rule = 'a##p##r<js>x</js>\n<js>y</js>'
    const cst = parseCst(lex(rule), 'rule')
    expect(printLossless(cst)).toBe(rule)
    const ir = analyze(cst, 'rule', 'value').ir
    expect(ir.pieces).toHaveLength(3)
    const canonical = printCanonical(ir)
    const reread = reanalyze(ir)
    expect(stripSpans(reread)).toEqual(stripSpans(ir))
    expect(printCanonical(reread)).toBe(canonical)
  })
})
