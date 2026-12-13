import { describe, expect, it } from 'vitest'
import { irOfParsed, wholeSpan } from '@dsh-novel/engine/rule/ir.js'
import { lower } from '@dsh-novel/engine/rule/lowering.js'
import type {
  BranchIR,
  Diagnostic,
  IndexSpecIR,
  ReplaceIR,
  RuleIR,
  RulePieceIR,
  SegmentIR,
  Span,
} from '@dsh-novel/engine/rule/ir.js'
import type { Branch, IndexSpec, ParsedRule, ReplaceStep, RulePiece, Segment } from '@dsh-novel/engine/types.js'
import { CASES } from './rule-conformance/cases.js'

/**
 * IR v1 的**镜像门**：IR 是现状 `ParsedRule` 的类型化镜像，不是重设计。本文件把它钉成四条：
 * 1. **编译期两向**：`keyof ParsedRule` ↔ RuleIR 投影键集、`Branch` ↔ BranchIR、`Segment` 十种 kind
 *    的字段集、`IndexSpec` 四变体——任一侧加/删字段或换 kind，`pnpm typecheck` 当场红（手法照
 *    `tests/server/tools/schema-contract.test.ts` 的 `_ShelfWire`）。
 * 2. **运行时键集**：对语料 C 的每条 plan case 真跑 `irOfParsed`，逐支、逐段比 `Object.keys`
 *    （含可选字段的**缺席**——`exactOptionalPropertyTypes` 下不许写 `undefined` 充数）。
 * 3. **整树投影**：`irOfParsed(plan, wholeSpan(rule))` 逐字段等于「plan 各字段 + 调用方给的整串 span」；
 *    span 口径按 R2——root/branch/segment 一律用调用方给的那一个区间，不凭 raw 猜字符偏移。
 *
 * 4. **反向等价**：`lower(irOfParsed(plan, span))` 深等于 plan（Task 10 已解锁，判据见文件末尾那条）——
 *    lowering 只做逐字段反向投影、`raws` 原样参与（R5/R31），因此它是上面三条的逆向半边。
 * 断言里不放快照：每条 case 的期望由 plan 本身逐字段推出，新增/改动字段会被上面两向断言与整树断言之一抓住。
 */

type Eq<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
type Assert<T extends true> = T

/** 段的 kind 全集：AST 与 IR 各持一份声明，下面三条 Eq 把两份声明与这个字面表两两钉住。 */
const SEGMENT_KINDS = [
  'default',
  'css',
  'jsonpath',
  'xpath',
  'allinone',
  'js',
  'put',
  'getvar',
  'literal',
  'regexRow',
] as const
const INDEX_SPEC_KINDS = ['all', 'index', 'range', 'multi'] as const
/** IR 相对现状 AST 多出的三键：方言、文法模式、整串区间（其余键必须逐一同名）。 */
const IR_ONLY_KEYS = ['dialect', 'mode', 'span'] as const
const IR_ONLY_KEY_SET: ReadonlySet<string> = new Set(IR_ONLY_KEYS)
const IR_ONLY_SORTED = [...IR_ONLY_KEYS].sort()

type IrOnlyKey = (typeof IR_ONLY_KEYS)[number]

// ── 编译期：RuleIR / BranchIR / ReplaceIR 与现状 AST 逐键对齐 ──────────────
export type _RuleKeys = Assert<Eq<keyof ParsedRule, Exclude<keyof RuleIR, IrOnlyKey>>>
export type _BranchKeys = Assert<Eq<keyof Branch, Exclude<keyof BranchIR, 'span'>>>
/** 整支形状：现状 `Branch` 的 raws + 每段补 span 后的段数组 + 支自己的 span。
 *  不写成 `Branch & { span: Span }`——现状 `Branch.segments` 的元素**没有** span，那样断的必是 false。 */
type BranchWithSegmentSpans = {
  segments: Array<Segment & { span: Span }>
  raws: Branch['raws']
  span: Span
}
export type _BranchShape = Assert<Eq<BranchIR, BranchWithSegmentSpans>>
export type _ReplaceKeys = Assert<Eq<keyof ReplaceStep, keyof ReplaceIR>>
export type _ReplaceShape = Assert<Eq<ReplaceIR, ReplaceStep>>
/** 片级尾的一片：`RulePiece` 的键集 ≡ `RulePieceIR` 去掉 `span`；整片形状 = 现状片 + span（两向）。 */
export type _RulePieceKeys = Assert<Eq<keyof RulePiece, Exclude<keyof RulePieceIR, 'span'>>>
type PieceWithSpans = {
  branches: BranchWithSegmentSpans[]
  combinator: RulePiece['combinator']
  reverse: boolean
  replaces: ReplaceStep[]
  onlyOne: boolean
  span: Span
}
export type _RulePieceShape = Assert<Eq<RulePieceIR, PieceWithSpans>>

// ── 编译期：Segment 十种 kind 与字段集两向对齐（多一种、少一种、多/少一个键都红） ──
export type _SegmentKindsTogether = Assert<Eq<Segment['kind'], SegmentIR['kind']>>
export type _SegmentKindsAst = Assert<Eq<Segment['kind'], (typeof SEGMENT_KINDS)[number]>>
export type _SegmentKindsIr = Assert<Eq<SegmentIR['kind'], (typeof SEGMENT_KINDS)[number]>>
type SegmentFieldMirror = {
  [K in Segment['kind']]: Eq<
    Exclude<keyof Extract<SegmentIR, { kind: K }>, 'span'>,
    keyof Extract<Segment, { kind: K }>
  >
}
export type _SegmentFields = Assert<SegmentFieldMirror[Segment['kind']] extends true ? true : false>
/** 每种 kind 的整段形状也必须只是「现状变体 + span」：字段值类型漂了同样红。 */
type SegmentVariantMirror = {
  [K in Segment['kind']]: Eq<Extract<SegmentIR, { kind: K }>, Extract<Segment, { kind: K }> & { span: Span }>
}
export type _SegmentVariants = Assert<SegmentVariantMirror[Segment['kind']] extends true ? true : false>

// ── 编译期：IndexSpec 四变体（含 range.step 可选与 multi 递归） ─────────────
export type _IndexKindsTogether = Assert<Eq<IndexSpec['kind'], IndexSpecIR['kind']>>
export type _IndexKindsAst = Assert<Eq<IndexSpec['kind'], (typeof INDEX_SPEC_KINDS)[number]>>
export type _IndexKindsIr = Assert<Eq<IndexSpecIR['kind'], (typeof INDEX_SPEC_KINDS)[number]>>
type IndexFieldMirror = {
  [K in IndexSpec['kind']]: Eq<keyof Extract<IndexSpecIR, { kind: K }>, keyof Extract<IndexSpec, { kind: K }>>
}
export type _IndexFields = Assert<IndexFieldMirror[IndexSpec['kind']] extends true ? true : false>
type IndexVariantMirror = {
  [K in IndexSpec['kind']]: Eq<Extract<IndexSpecIR, { kind: K }>, Extract<IndexSpec, { kind: K }>>
}
export type _IndexVariants = Assert<IndexVariantMirror[IndexSpec['kind']] extends true ? true : false>

// ── 运行时取样 ───────────────────────────────────────────────────────────

interface PlanCase {
  id: string
  rule: string
  plan: ParsedRule
}

function planCases(): PlanCase[] {
  const out: PlanCase[] = []
  for (const c of CASES) {
    if (c.expect.kind === 'plan') out.push({ id: c.id, rule: c.rule, plan: c.expect.plan })
  }
  return out
}
const PLANS = planCases()

const keysOf = (value: object): string[] => Object.keys(value).sort()
const keysWithoutSpan = (value: object): string[] => keysOf(value).filter((key) => key !== 'span')
const projectionOf = (value: object): string[] => keysOf(value).filter((key) => !IR_ONLY_KEY_SET.has(key))

const TEST_SPAN: Span = { start: { offset: 0, line: 1, col: 1 }, end: { offset: 4, line: 1, col: 5 } }

/** 把一条位置索引塞进 css 段、投影出 IR 的 IndexSpec：用来量四变体（含 multi 递归）。 */
function projectedIndex(index: IndexSpec): IndexSpecIR {
  const plan: ParsedRule = {
    branches: [{ segments: [{ kind: 'css', selector: 'a', index }], raws: ['a'] }],
    combinator: 'first',
    usage: 'list',
    reverse: false,
    replaces: [],
    onlyOne: false,
  }
  const ir = irOfParsed(plan, wholeSpan('a'))
  const branch = ir.branches[0]
  if (branch === undefined) throw new Error('IR 分支缺席')
  const segment = branch.segments[0]
  if (segment === undefined || segment.kind !== 'css') throw new Error('IR 首段不是 css 段')
  const projected = segment.index
  if (projected === undefined || projected === null) throw new Error('IR css 段丢了位置索引')
  return projected
}

function compareIndex(ast: IndexSpec, ir: IndexSpecIR): void {
  expect(keysOf(ir), `IndexSpec ${ast.kind} 的键集`).toEqual(keysOf(ast))
  expect(ir, `IndexSpec ${ast.kind} 的值`).toEqual(ast)
  if (ast.kind !== 'multi') return
  if (ir.kind !== 'multi') throw new Error(`IndexSpec multi 投影成了 ${ir.kind}`)
  expect(ir.entries, 'multi 条目数').toHaveLength(ast.entries.length)
  for (const [i, entry] of ast.entries.entries()) {
    const irEntry = ir.entries[i]
    if (irEntry === undefined) throw new Error(`multi 第 ${i} 条缺席`)
    compareIndex(entry, irEntry)
  }
}

/** 四变体全覆盖，且 range 的 step 分别取「缺席」与「在场」两形（可选字段的缺席也是镜像的一部分）。 */
const INDEX_SPEC_FIXTURES: IndexSpec[] = [
  { kind: 'all' },
  { kind: 'index', value: 2 },
  { kind: 'range', from: 0, to: -1 },
  { kind: 'range', from: -1, to: 0, step: -1 },
  {
    kind: 'multi',
    entries: [
      { kind: 'index', value: 0 },
      { kind: 'range', from: 2, to: 0, step: -1 },
    ],
  },
]

describe('IR v1 键集镜像（对现状 AST）', () => {
  it('RuleIR 投影键集 ≡ ParsedRule，IR 独有键恰为 dialect/mode/span', () => {
    expect(PLANS.length, '语料 C 没有 plan case，镜像门对着空集合报绿').toBeGreaterThan(0)
    for (const { id, rule, plan } of PLANS) {
      const ir = irOfParsed(plan, wholeSpan(rule))
      expect(projectionOf(ir), `语料 C ${id}：RuleIR 投影键集`).toEqual(keysOf(plan))
      expect(
        keysOf(ir).filter((key) => !keysOf(plan).includes(key)),
        `语料 C ${id}：IR 独有键`,
      ).toEqual(IR_ONLY_SORTED)
    }
  })

  it('BranchIR 投影键集 ≡ Branch（span 之外逐支相等）', () => {
    for (const { id, rule, plan } of PLANS) {
      const ir = irOfParsed(plan, wholeSpan(rule))
      expect(ir.branches, `语料 C ${id}：分支数`).toHaveLength(plan.branches.length)
      for (const [branchIndex, branch] of plan.branches.entries()) {
        const projected = ir.branches[branchIndex]
        if (projected === undefined) throw new Error(`语料 C ${id}：第 ${branchIndex} 支缺席`)
        expect(keysWithoutSpan(projected), `语料 C ${id} 第 ${branchIndex} 支：投影键集`).toEqual(keysOf(branch))
      }
    }
  })

  it('SegmentIR 投影键集 ≡ Segment（含可选字段缺席），且十种 kind 双向在场', () => {
    const astKinds = new Set<string>()
    const irKinds = new Set<string>()
    for (const { id, rule, plan } of PLANS) {
      const ir = irOfParsed(plan, wholeSpan(rule))
      for (const [branchIndex, branch] of plan.branches.entries()) {
        const irBranch = ir.branches[branchIndex]
        if (irBranch === undefined) throw new Error(`语料 C ${id}：第 ${branchIndex} 支缺席`)
        expect(irBranch.segments, `语料 C ${id} 第 ${branchIndex} 支：段数`).toHaveLength(branch.segments.length)
        for (const [segmentIndex, segment] of branch.segments.entries()) {
          const projected = irBranch.segments[segmentIndex]
          if (projected === undefined) throw new Error(`语料 C ${id}：第 ${segmentIndex} 段缺席`)
          expect(projected.kind, `语料 C ${id}：段 kind 序列`).toBe(segment.kind)
          expect(
            keysWithoutSpan(projected),
            `语料 C ${id} 第 ${branchIndex} 支第 ${segmentIndex} 段（${segment.kind}）：投影键集`,
          ).toEqual(keysOf(segment))
          astKinds.add(segment.kind)
          irKinds.add(projected.kind)
        }
      }
    }
    expect([...astKinds].sort(), 'Segment kind 集（现状侧）').toEqual([...SEGMENT_KINDS].sort())
    expect([...irKinds].sort(), 'SegmentIR kind 集（IR 侧）').toEqual([...SEGMENT_KINDS].sort())
  })

  it('每条 plan case：branches/raws/kind 序列逐字段等于 plan，span 全用调用方整串', () => {
    for (const { id, rule, plan } of PLANS) {
      const span = wholeSpan(rule)
      const ir = irOfParsed(plan, span)
      const expected: RuleIR = {
        branches: plan.branches.map((branch) => ({
          segments: branch.segments.map((segment) => ({ ...segment, span })),
          raws: branch.raws,
          span,
        })),
        combinator: plan.combinator,
        usage: plan.usage,
        reverse: plan.reverse,
        replaces: plan.replaces.map((step) => ({
          pattern: step.pattern,
          flags: step.flags,
          replacement: step.replacement,
        })),
        onlyOne: plan.onlyOne,
        dialect: 'legado-text',
        mode: 'compat',
        span,
        ...(plan.pieces === undefined
          ? {}
          : {
              pieces: plan.pieces.map((piece) => ({
                branches: piece.branches.map((branch) => ({
                  segments: branch.segments.map((segment) => ({ ...segment, span })),
                  raws: branch.raws,
                  span,
                })),
                combinator: piece.combinator,
                reverse: piece.reverse,
                replaces: piece.replaces.map((step) => ({
                  pattern: step.pattern,
                  flags: step.flags,
                  replacement: step.replacement,
                })),
                onlyOne: piece.onlyOne,
                span,
              })),
            }),
      }
      expect(ir, `语料 C ${id}：整树镜像`).toEqual(expected)
      for (const [branchIndex, branch] of plan.branches.entries()) {
        const irBranch = ir.branches[branchIndex]
        if (irBranch === undefined) throw new Error(`语料 C ${id}：第 ${branchIndex} 支缺席`)
        expect(
          irBranch.segments.map((segment) => segment.kind),
          `语料 C ${id} 第 ${branchIndex} 支：kind 序列`,
        ).toEqual(branch.segments.map((segment) => segment.kind))
        expect(irBranch.raws, `语料 C ${id} 第 ${branchIndex} 支：raws`).toEqual(branch.raws)
      }
    }
  })

  it('pieces：单片不产该键；多片逐片键集与值两向镜像（span 之外）', () => {
    let multi = 0
    for (const { id, rule, plan } of PLANS) {
      const ir = irOfParsed(plan, wholeSpan(rule))
      if (plan.pieces === undefined) {
        expect('pieces' in ir, `语料 C ${id}：单片规则不该有 pieces`).toBe(false)
        continue
      }
      multi += 1
      if (ir.pieces === undefined) throw new Error(`语料 C ${id}：IR 丢了 pieces`)
      expect(ir.pieces, `语料 C ${id}：片数`).toHaveLength(plan.pieces.length)
      for (const [index, piece] of plan.pieces.entries()) {
        const projected = ir.pieces[index]
        if (projected === undefined) throw new Error(`语料 C ${id}：第 ${index} 片缺席`)
        expect(keysWithoutSpan(projected), `语料 C ${id} 第 ${index} 片：投影键集`).toEqual(keysOf(piece))
        expect(projected.branches, `语料 C ${id} 第 ${index} 片：分支数`).toHaveLength(piece.branches.length)
        expect(projected.replaces, `语料 C ${id} 第 ${index} 片：替换尾`).toEqual(piece.replaces)
        expect(projected.combinator, `语料 C ${id} 第 ${index} 片：组合符`).toBe(piece.combinator)
        expect(projected.reverse, `语料 C ${id} 第 ${index} 片：反序`).toBe(piece.reverse)
        expect(projected.onlyOne, `语料 C ${id} 第 ${index} 片：OnlyOne`).toBe(piece.onlyOne)
      }
    }
    expect(multi, '语料 C 没有多片 case，pieces 镜像门对着空集合报绿').toBeGreaterThan(0)
  })

  it('irOfParsed 只用调用方给的 span，不凭 raw 猜字符偏移（R2）', () => {
    const span: Span = {
      file: 'rules.txt',
      start: { offset: 7, line: 3, col: 2 },
      end: { offset: 19, line: 3, col: 14 },
    }
    for (const { id, plan } of PLANS) {
      const ir = irOfParsed(plan, span)
      expect(ir.span, `语料 C ${id}：根 span`).toEqual(span)
      for (const [branchIndex, branch] of ir.branches.entries()) {
        expect(branch.span, `语料 C ${id} 第 ${branchIndex} 支：span`).toEqual(span)
        for (const [segmentIndex, segment] of branch.segments.entries()) {
          expect(segment.span, `语料 C ${id} 第 ${branchIndex} 支第 ${segmentIndex} 段：span`).toEqual(span)
        }
      }
    }
  })

  it('wholeSpan：单行整串区间；含换行也不解析行号（真实行/列只从分析阶段来）', () => {
    const span = wholeSpan('ab\ncd')
    expect(keysOf(span)).toEqual(['end', 'start'])
    expect('file' in span, '内存规则串没有来源文件，file 必须真缺席').toBe(false)
    expect(span.start).toEqual({ offset: 0, line: 1, col: 1 })
    expect(span.end).toEqual({ offset: 5, line: 1, col: 6 })
  })

  it('IndexSpec 四变体逐形镜像（含 multi 递归与 range.step 可选缺席）', () => {
    const seen = new Set<string>()
    for (const spec of INDEX_SPEC_FIXTURES) {
      compareIndex(spec, projectedIndex(spec))
      seen.add(spec.kind)
    }
    expect([...seen].sort(), 'IndexSpec 变体覆盖').toEqual([...INDEX_SPEC_KINDS].sort())
  })

  it('辅助类型形状：ReplaceIR 键集 ≡ ReplaceStep，Diagnostic 的 recovery 真可选', () => {
    const replace: ReplaceIR = { pattern: 'a+', flags: 'g', replacement: 'b' }
    expect(keysOf(replace)).toEqual(keysOf({ pattern: '', flags: '', replacement: '' } satisfies ReplaceStep))
    expect(replace).toEqual({ pattern: 'a+', flags: 'g', replacement: 'b' })

    const plain: Diagnostic = { severity: 'error', code: 'E_TEST', message: 'm', span: TEST_SPAN }
    const recovered: Diagnostic = {
      severity: 'warning',
      code: 'E_TEST',
      message: 'm',
      span: TEST_SPAN,
      recovery: { kind: 'entry-skip', span: TEST_SPAN },
    }
    expect(keysOf(plain)).toEqual(['code', 'message', 'severity', 'span'])
    expect('recovery' in plain, 'recovery 缺席时不许写 undefined 充数').toBe(false)
    expect(keysOf(recovered)).toEqual(['code', 'message', 'recovery', 'severity', 'span'])
    expect(recovered.recovery?.kind).toBe('entry-skip')
  })

  it('lower(irOfParsed(plan, span)) 深等于 plan（R5：反向逐字段投影，raws 参与）', () => {
    expect(PLANS.length, '语料 C 没有 plan case，反向等价门对着空集合报绿').toBeGreaterThan(0)
    for (const { id, rule, plan } of PLANS) {
      expect(lower(irOfParsed(plan, wholeSpan(rule))), `语料 C ${id}`).toEqual(plan)
    }
  })
})
