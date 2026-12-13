import { describe, expect, it } from 'vitest'
import { EngineError, UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { isCssWordChain } from '@dsh-novel/engine/rule-lexeme.js'
import { splitRulePieces } from '@dsh-novel/engine/grammar.js'
import { LEX_UNCLOSED_JS_BLOCK, lex } from '@dsh-novel/engine/rule/lexer.js'
import { PARSE_MIXED_COMBINATOR, parseCst } from '@dsh-novel/engine/rule/parser.js'
import type { CstNode } from '@dsh-novel/engine/rule/parser.js'
import { HEURISTIC_SYMBOLS, analyze } from '@dsh-novel/engine/rule/semantic.js'
import { DIAG_CODES } from '@dsh-novel/engine/rule/diagnostics.js'
import { EXT_UNSUPPORTED_BRANCH, parseExtended } from '@dsh-novel/engine/rule/extended.js'
import type { CombineNodeIR } from '@dsh-novel/engine/rule/extended.js'
import { irOfParsed, wholeSpan } from '@dsh-novel/engine/rule/ir.js'
import type { Diagnostic, Pos, RuleIR, Span } from '@dsh-novel/engine/rule/ir.js'
import type { RuleUsage } from '@dsh-novel/engine/types.js'
import { CASES, type ConformanceCase } from './rule-conformance/cases.js'
import { stripSpans } from '../support/rule-spans.js'

/**
 * 语义分析（CST → IR）的门：**逐条等价 + 真实 span + 拒收同定位 + 诊断名册/半径分档**。
 *
 * 等价判据按 R2/R27：analyze 产的是**真实字符级 span**（来自 CST），`irOfParsed` 全部用整串区间，
 * 故深等价比较前逐节点剥掉 `span`（去 span 投影）；span 正确性另由「子区间 ⊂ 父区间、offset 单调、
 * 每个 Pos 与按原串重算的行列一致、根区间 = wholeSpan 的区间」钉住。最终含 span 的全等价由 Task 10
 * 的 lower 深等价门兜住。
 *
 * 拒收对齐：throw 型 case 断 name/facet/segmentIndex（语料冻结值）+ 段级定位原文必须落在原串内，不是「抛了就够了」。
 */

// ── 断言辅助 ──────────────────────────────────────────────────────────

/** 与 lexer/CST 同口径的行列：offset 为 UTF-16 码元、`\n` 换行、行/列 1 起。 */
function posOf(rule: string, offset: number): Pos {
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

/** 语料 case 的用法 / 模式（语料每条都显式写 usage，缺省只是兜底）。 */
function analyzeCase(c: ConformanceCase): ReturnType<typeof analyze> {
  return analyze(parseCst(lex(c.rule), 'rule'), 'rule', c.usage ?? 'list', c.mode)
}

/** IR 里出现过的全部诊断 code（含按段/分支展开）。 */
function diagnosticCodes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((d) => d.code)
}

/**
 * span 健全性：根区间 = 整串、子区间 ⊂ 父区间、offset 单调、Pos 与按原串重算的行列逐字段一致、
 * 每段 span 非空，且**段 span 切片与段 raw 对应**（`@@` 折叠口径：`atLiteral` 叶在 raw 里记一个 `@`，
 * 源串切片仍是原文两个 `@`；`+` 还原路径的 relocated span 也按同一口径落在原串上）。
 * 这些是「span 来自 CST 真实字符位置」的可观察证据，与去 span 投影互补。
 */
function expectSpanSanity(rule: string, ir: RuleIR): void {
  const checkPos = (span: Span, label: string): void => {
    expect(span.start, `${label} start Pos`).toEqual(posOf(rule, span.start.offset))
    expect(span.end, `${label} end Pos`).toEqual(posOf(rule, span.end.offset))
    expect(span.start.offset, `${label} start ≤ end`).toBeLessThanOrEqual(span.end.offset)
    expect(span.start.line, `${label} line 1 起`).toBeGreaterThanOrEqual(1)
    expect(span.start.col, `${label} col 1 起`).toBeGreaterThanOrEqual(1)
  }

  expect(ir.span.start.offset, '根 span 起点').toBe(0)
  expect(ir.span.end.offset, '根 span 终点').toBe(rule.length)
  expect(ir.span.start, '根 span 起点行列').toEqual({ offset: 0, line: 1, col: 1 })
  if (!rule.includes('\n') && !rule.includes('\r')) {
    expect(ir.span, '单行规则根 span = wholeSpan').toEqual(wholeSpan(rule))
  }
  checkPos(ir.span, '根')

  let branchCursor = 0
  for (const [branchIndex, branch] of ir.branches.entries()) {
    checkPos(branch.span, `第 ${branchIndex} 支`)
    expect(branch.span.start.offset, `第 ${branchIndex} 支起点不早于上一支终点（或根起点）`).toBeGreaterThanOrEqual(
      branchCursor,
    )
    expect(branch.span.end.offset, `第 ${branchIndex} 支终点 ⊂ 根`).toBeLessThanOrEqual(rule.length)
    expect(branch.raws, `第 ${branchIndex} 支 raws 与 segments 一一对应`).toHaveLength(branch.segments.length)

    let segmentCursor = branch.span.start.offset
    for (const [segmentIndex, segment] of branch.segments.entries()) {
      const label = `第 ${branchIndex} 支第 ${segmentIndex} 段（${segment.kind}）`
      checkPos(segment.span, label)
      expect(segment.span.start.offset, `${label} 起点 ⊂ 支`).toBeGreaterThanOrEqual(branch.span.start.offset)
      expect(segment.span.end.offset, `${label} 终点 ⊂ 支`).toBeLessThanOrEqual(branch.span.end.offset)
      expect(segment.span.start.offset, `${label} 与上一段不重叠`).toBeGreaterThanOrEqual(segmentCursor)
      const covered = rule.slice(segment.span.start.offset, segment.span.end.offset)
      expect(covered.length, `${label} span 覆盖非空原文`).toBeGreaterThan(0)
      // span ↔ raw 对应：常规段逐字相等；带 `atLiteral` 折叠的段，源串切片把折叠的一个 `@` 还原成 `@@`
      const raw = branch.raws[segmentIndex]
      if (raw === undefined) throw new Error(`${label} 缺对应 raw（raws/segments 不平行）`)
      if (covered !== raw) {
        expect(covered.replace(/@@/g, '@'), `${label} span 切片与 raw（@@ 折叠归一口径）`).toBe(raw)
      }
      segmentCursor = segment.span.end.offset
    }
    branchCursor = branch.span.end.offset
  }
}

/** 前端抛出物收窄成 `EngineError`；不抛或抛别的形状都算判据失效。 */
function rejectOf(rule: string, usage: RuleUsage, mode?: 'json'): EngineError {
  try {
    analyze(parseCst(lex(rule), 'rule'), 'rule', usage, mode)
  } catch (error) {
    if (!(error instanceof EngineError)) {
      throw new Error(`规则「${rule}」抛出物不是 EngineError：${String(error)}`, { cause: error })
    }
    return error
  }
  throw new Error(`规则「${rule}」应拒收但没有抛`)
}

// ── ① 语料 C 全量（60 plan / 6 throw）─────────────────────────────────

describe('语义分析：语料 C 全量等价（去 span 投影）', () => {
  for (const c of CASES) {
    if (c.expect.kind === 'plan') {
      const plan = c.expect.plan
      it(`${c.id}：IR 去 span 投影 ≡ irOfParsed(plan)`, () => {
        const { ir } = analyzeCase(c)
        expect(stripSpans(ir)).toEqual(stripSpans(irOfParsed(plan, wholeSpan(c.rule))))
      })
      it(`${c.id}：span 健全性`, () => {
        const { ir } = analyzeCase(c)
        expectSpanSanity(c.rule, ir)
      })
      continue
    }
    const expected = c.expect
    it(`${c.id}：拒收 loc 与冻结基线逐条同`, () => {
      const caught = rejectOf(c.rule, c.usage ?? 'list', c.mode)
      // 语料冻结的三项 + 段级定位必须落在原串（不再与旧前端真跑值对读）
      expect(caught.name).toBe(expected.name)
      expect(caught.facet).toBe(expected.facet)
      expect(caught.segmentIndex).toBe(expected.segmentIndex)
      expect(caught.segmentRaw, `语料 C ${c.id}：段级定位原文非空`).not.toBe('')
      expect(c.rule.includes(caught.segmentRaw), `语料 C ${c.id}：segmentRaw 是原串切片`).toBe(true)
      expect(caught.message, `语料 C ${c.id}：拒收消息非空`).not.toBe('')
    })
  }

  it('语料条数与 conformance 基线一致（本文件不悄悄缩表）', () => {
    expect(CASES).toHaveLength(66)
    expect(CASES.filter((c) => c.expect.kind === 'plan')).toHaveLength(60)
    expect(CASES.filter((c) => c.expect.kind === 'throw')).toHaveLength(6)
  })
})

// ── ② 片级定位与尾配对的结构断言（等价性由 conformance CASES 承担）──

describe('语义分析：片级定位与尾配对的结构断言', () => {
  it('尾配对输出 ≡ 冻结字面量：`pairTailSlices` 单点（语义层不再持第二份配对）', () => {
    const cases: ReadonlyArray<{
      rule: string
      replaces: ReadonlyArray<{ pattern: string; flags: string; replacement: string }>
    }> = [
      { rule: 'a##', replaces: [] },
      { rule: 'a##甲', replaces: [{ pattern: '甲', flags: '', replacement: '' }] },
      { rule: 'a##甲##', replaces: [{ pattern: '甲', flags: '', replacement: '' }] },
      {
        rule: 'a##甲##乙##丙',
        replaces: [
          { pattern: '甲', flags: '', replacement: '乙' },
          { pattern: '丙', flags: '', replacement: '' },
        ],
      },
      {
        rule: 'a##甲##乙##丙##丁',
        replaces: [
          { pattern: '甲', flags: '', replacement: '乙' },
          { pattern: '丙', flags: '', replacement: '丁' },
        ],
      },
    ]
    for (const c of cases) {
      const { ir } = analyze(parseCst(lex(c.rule), 'rule'), 'rule', 'value')
      expect(ir.replaces, `规则「${c.rule}」：配对输出 ≡ 冻结字面量`).toEqual(c.replaces)
    }
  })

  it('多片 + 第 2/3 片不可识别段：段号跨片连续，定位逐项同冻结值', () => {
    const cases: ReadonlyArray<{ rule: string; pieces: number; segmentIndex: number; segmentRaw: string }> = [
      // 片 1「a@text」消费 2 段 → js 片（第 3 段）→ 末片「@ab<cd」的坏段绝对段号 3（0 起）
      { rule: 'a@text##X<js>1</js>@ab<cd', pieces: 3, segmentIndex: 3, segmentRaw: 'ab<cd' },
      // 片 1 消费 2 段、js 片第 3 段、片 3「x」第 4 段、js 片第 5 段 → 末片坏段绝对段号 5
      { rule: 'a@text##X<js>1</js>x<js>2</js>@ab<cd', pieces: 5, segmentIndex: 5, segmentRaw: 'ab<cd' },
    ]
    for (const c of cases) {
      expect(splitRulePieces(c.rule).pieces, `规则「${c.rule}」应切成多片`).toHaveLength(c.pieces)
      const error = rejectOf(c.rule, 'value')
      expect(error.name, `规则「${c.rule}」拒收类名`).toBe('UnsupportedRuleError')
      expect(error.segmentIndex, `规则「${c.rule}」段号`).toBe(c.segmentIndex)
      expect(error.segmentRaw, `规则「${c.rule}」段原文`).toBe(c.segmentRaw)
    }
  })

  it('多片 + 末片混用组合符：`segmentRaw` 是整串原文（不降级成片文本）', () => {
    const rule = 'a@text##X<js>1</js>a||b&&c'
    expect(splitRulePieces(rule).pieces, '该串应切成多片').toHaveLength(3)
    expect(rejectOf(rule, 'value').segmentRaw, '多片混用错误取整串原文').toBe(rule)
  })
})

// ── ③ 诊断名册：code 在册、名册不空转、半径/severity 基线 ───────────────

/** 名册基线（只减不增）：新增/删除 code 必须同批改这里与 DIAG_CODES。 */
const EXPECTED_CODES: Readonly<
  Record<string, { severity: 'error' | 'warning' | 'info'; radius: 'field-drop' | 'entry-skip' | 'throw' }>
> = {
  [LEX_UNCLOSED_JS_BLOCK]: { severity: 'error', radius: 'throw' },
  [PARSE_MIXED_COMBINATOR]: { severity: 'error', radius: 'throw' },
  [EXT_UNSUPPORTED_BRANCH]: { severity: 'error', radius: 'throw' },
  SEM_IMPLICIT_CSS: { severity: 'info', radius: 'field-drop' },
  SEM_ATTR_TERMINAL: { severity: 'info', radius: 'field-drop' },
  SEM_IMPLICIT_JSONPATH: { severity: 'info', radius: 'field-drop' },
  SEM_TEMPLATE_BRANCH: { severity: 'info', radius: 'field-drop' },
  SEM_REGEX_ROW: { severity: 'info', radius: 'entry-skip' },
}

/**
 * 每个 code 的「可达样例」：diagnostic = analyze 返回的诊断里出现该 code；
 * throw = 该 code 属拒收路径（CST error 节点 → analyze 换算成 UnsupportedRuleError），不产诊断对象；
 * extended = extended opt-in 前端的延迟错误叶（解析期不抛，求值期才由 T5 求值树按需抛）。
 */
interface CodeFixture {
  rule: string
  usage: RuleUsage
  mode?: 'json'
  outcome: 'diagnostic' | 'throw' | 'extended'
}

const CODE_FIXTURES: Readonly<Record<string, CodeFixture>> = {
  [LEX_UNCLOSED_JS_BLOCK]: { rule: 'a<js>b{{x}}', usage: 'value', outcome: 'diagnostic' },
  [PARSE_MIXED_COMBINATOR]: { rule: 'a||b&&c', usage: 'value', outcome: 'throw' },
  [EXT_UNSUPPORTED_BRANCH]: { rule: 'a||<js>foo', usage: 'value', outcome: 'extended' },
  SEM_IMPLICIT_CSS: { rule: 'li[-1:0]', usage: 'list', outcome: 'diagnostic' },
  SEM_ATTR_TERMINAL: { rule: 'bookId', usage: 'value', outcome: 'diagnostic' },
  SEM_IMPLICIT_JSONPATH: { rule: '.[?(@.bookName)]', usage: 'list', outcome: 'diagnostic' },
  SEM_TEMPLATE_BRANCH: { rule: '最近更新：@get:{time}', usage: 'value', outcome: 'diagnostic' },
  SEM_REGEX_ROW: { rule: '第$1章 $2', usage: 'list', outcome: 'diagnostic' },
}

describe('诊断名册：DIAG_CODES 与语义分析产出的 code 一致（不空转）', () => {
  it('名册基线冻结：键集与逐 code 的 severity/radius', () => {
    expect(DIAG_CODES).toEqual(EXPECTED_CODES)
    expect(Object.keys(DIAG_CODES).sort()).toEqual(Object.keys(EXPECTED_CODES).sort())
  })

  it('名册三档半径齐全，severity 都是首定的三档之一', () => {
    const radii = new Set(Object.values(DIAG_CODES).map((meta) => meta.radius))
    expect([...radii].sort()).toEqual(['entry-skip', 'field-drop', 'throw'])
    for (const [code, meta] of Object.entries(DIAG_CODES)) {
      expect(['error', 'warning', 'info'], `${code} 的 severity`).toContain(meta.severity)
    }
  })

  it('每个在册 code 都有可达样例（名册不空转）', () => {
    expect(Object.keys(CODE_FIXTURES).sort()).toEqual(Object.keys(DIAG_CODES).sort())
  })

  it('每个样例真跑到该 code：诊断命中或拒收（CST error 节点在册）', () => {
    for (const [code, fixture] of Object.entries(CODE_FIXTURES)) {
      const cst = parseCst(lex(fixture.rule), 'rule')
      if (fixture.outcome === 'throw') {
        // 拒收型 code 的载体是 CST error 节点；analyze 换算成同 loc 的具名错误
        const carriers = collectErrorCodes(cst)
        expect(carriers, `${code}：CST error 节点在册`).toContain(code)
        expect(() => analyze(cst, 'rule', fixture.usage, fixture.mode), `${code}：应拒收`).toThrow(UnsupportedRuleError)
        continue
      }
      if (fixture.outcome === 'extended') {
        // extended 延迟错误叶：解析期不产诊断对象，code 只在 Plan 的 error 节点上可观察
        const codes = collectExtendedErrorCodes(parseExtended(fixture.rule, 'rule', fixture.usage).pieces[0]?.tree)
        expect(codes, `${code}：extended error 叶在册`).toContain(code)
        continue
      }
      const { diagnostics } = analyze(cst, 'rule', fixture.usage, fixture.mode)
      expect(diagnosticCodes(diagnostics), `${code}：诊断命中`).toContain(code)
    }
  })

  it('语料 C 与交接样例里出现的诊断 code 全部在册（无未登记 code）', () => {
    const observed = new Set<string>()
    for (const c of CASES) {
      if (c.expect.kind !== 'plan') continue
      for (const code of diagnosticCodes(analyzeCase(c).diagnostics)) observed.add(code)
    }
    for (const fixture of Object.values(CODE_FIXTURES)) {
      if (fixture.outcome !== 'diagnostic') continue
      const { diagnostics } = analyze(parseCst(lex(fixture.rule), 'rule'), 'rule', fixture.usage, fixture.mode)
      for (const code of diagnosticCodes(diagnostics)) observed.add(code)
    }
    for (const code of observed) expect(DIAG_CODES[code], `未登记诊断 code：${code}`).toBeDefined()
    expect(observed.size).toBeGreaterThan(0)
  })

  it('启发式归属：isCssWordChain import 复用（同一符号，不抄第二份）', () => {
    expect(HEURISTIC_SYMBOLS.implicitCss).toBe(isCssWordChain)
    expect(typeof HEURISTIC_SYMBOLS.implicitCss).toBe('function')
  })
})

// ── ④ AllInOne 短路先于混用报错（顺序不变量，非 oracle）───────────────────

/**
 * 短路顺序不变量：剥完尾/前缀后仍以 `:` 开头的链在 list 用途下整条收成 AllInOne（`semantic.ts` 的第一
 * 短路），**先于**混用组合符的拒收换算。故 `:a||b&&c` 里的 `||`/`&&` 是 pattern 文本，parser 裹出的混用
 * error 节点不得当 `throw` 档诊断留下；同一串在 value 用途没有这条短路，混用仍照旧解析期拒收。
 */
describe('AllInOne 短路先于混用报错（顺序不变量）', () => {
  it('list 用途的 `:a||b&&c` 收成单条 allinone，且不产 throw 档诊断', () => {
    const { ir, diagnostics } = analyze(parseCst(lex(':a||b&&c'), 'rule'), 'rule', 'list')
    expect(ir.branches).toHaveLength(1)
    expect(ir.branches[0]?.segments.map((segment) => segment.kind)).toEqual(['allinone'])
    const thrown = diagnostics.filter((diagnostic) => DIAG_CODES[diagnostic.code]?.radius === 'throw')
    expect(thrown, 'AllInOne 短路后的混用 error 节点不得当拒收码留在诊断里').toEqual([])

    // 判据真判别力：filter 本身抓得到 throw 档（未闭合 `<js>` 的 error-node 诊断即 throw 档），不是恒空
    const unclosed = analyze(parseCst(lex('a<js>b{{x}}'), 'rule'), 'rule', 'value').diagnostics
    expect(unclosed.filter((diagnostic) => DIAG_CODES[diagnostic.code]?.radius === 'throw')).not.toHaveLength(0)
    // 顺序不变量不是「混用被放行」：同一串在 value 用途没有 AllInOne 短路，仍解析期拒收
    expect(() => analyze(parseCst(lex(':a||b&&c'), 'rule'), 'rule', 'value')).toThrow(UnsupportedRuleError)
  })
})

/** CST 里全部 error 节点的 code（先序）。 */
function collectErrorCodes(node: CstNode): string[] {
  const out: string[] = []
  const walk = (n: CstNode): void => {
    if (n.error !== undefined) out.push(n.error.code)
    for (const child of n.children) walk(child)
  }
  walk(node)
  return out
}

/** extended Plan 的树里全部 error 叶的 diagnostic code（先序）。 */
function collectExtendedErrorCodes(node: CombineNodeIR | undefined): string[] {
  if (node === undefined) return []
  if (node.kind === 'error') return [node.diagnostic.code]
  if (node.kind === 'combine') return node.operands.flatMap(collectExtendedErrorCodes)
  return []
}

describe('半径分档：诊断的 recovery kind 与 bridge 三档对齐（只断言名册，不改 bridge）', () => {
  it('辅助字段丢该字段 = field-drop；裸抛核心字段 = throw；条目隔离 = entry-skip', () => {
    // bridge.metaFieldOf 的 catch→null 对应 field-drop；name/author/bookUrl 裸抛对应 throw；
    // hitsOfContexts 的单条坏条目隔离对应 entry-skip（判据住 bridge.ts，本任务只登记半径档）。
    expect(DIAG_CODES[LEX_UNCLOSED_JS_BLOCK]?.radius).toBe('throw')
    expect(DIAG_CODES[PARSE_MIXED_COMBINATOR]?.radius).toBe('throw')
    expect(DIAG_CODES.SEM_IMPLICIT_CSS?.radius).toBe('field-drop')
    expect(DIAG_CODES.SEM_ATTR_TERMINAL?.radius).toBe('field-drop')
    expect(DIAG_CODES.SEM_IMPLICIT_JSONPATH?.radius).toBe('field-drop')
    expect(DIAG_CODES.SEM_TEMPLATE_BRANCH?.radius).toBe('field-drop')
    expect(DIAG_CODES.SEM_REGEX_ROW?.radius).toBe('entry-skip')
  })

  it('analyze 返回的每条诊断：recovery.kind 与名册半径对齐（throw 档只以 error-node 留痕）', () => {
    const rules: Array<{ rule: string; usage: RuleUsage; mode?: 'json' }> = [
      ...CASES.filter((c) => c.expect.kind === 'plan').map((c) => ({
        rule: c.rule,
        usage: c.usage ?? 'list',
        ...(c.mode === undefined ? {} : { mode: c.mode }),
      })),
      { rule: 'a<js>b{{x}}', usage: 'value' },
      { rule: 'li[-1:0]', usage: 'list' },
      { rule: 'bookId', usage: 'value' },
      { rule: '.[?(@.bookName)]', usage: 'list' },
      { rule: '最近更新：@get:{time}', usage: 'value' },
      { rule: '第$1章 $2', usage: 'list' },
    ]
    let seen = 0
    for (const { rule, usage, mode } of rules) {
      const { diagnostics } = analyze(parseCst(lex(rule), 'rule'), 'rule', usage, mode)
      for (const diagnostic of diagnostics) {
        const meta = DIAG_CODES[diagnostic.code]
        if (meta === undefined) throw new Error(`诊断 code 未在册：${diagnostic.code}`)
        expect(diagnostic.severity, `${diagnostic.code} severity 与名册`).toBe(meta.severity)
        expect(diagnostic.recovery, `${diagnostic.code} recovery 在场`).toBeDefined()
        const expectedKind = meta.radius === 'throw' ? 'error-node' : meta.radius
        expect(diagnostic.recovery?.kind, `规则「${rule}」的 ${diagnostic.code} recovery kind`).toBe(expectedKind)
        seen += 1
      }
    }
    expect(seen, '半径分档断言不能空转').toBeGreaterThan(0)
  })
})
