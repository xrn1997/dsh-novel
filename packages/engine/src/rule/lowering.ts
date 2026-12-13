import type { ExcludeSpec, IndexSpec, ParsedRule, ReplaceStep, RulePiece, Segment } from '../types.js'
import type { BranchIR, ExcludeSpecIR, IndexSpecIR, ReplaceIR, RuleIR, RulePieceIR, SegmentIR } from './ir.js'

/**
 * Lowering（规则编译前端收口）：**IR v1 → `ParsedRule` 的逐字段反向投影**。
 *
 * 判据：`lower(analyze(parseCst(lex(rule)), facet, usage, modeHint).ir)` 与 conformance 基线产物
 * **深相等**；`raws` 原样保留并进等价判据（IR 的 raws 是错误定位合同，不在这一侧剔、不按语义字段重排）。
 * span 不在 `ParsedRule` 里，自然不参与；方言 `dialect` 与文法模式 `mode` 只服务前端内部，不进入产物。
 *
 * 与 `irOfParsed`（`ir.ts`）互为镜像：两边都只搬字段、不做语义判断。IR 任一字段改名/增删时，
 * 镜像门（`tests/engine/rule-ir-mirror.test.ts`）与 conformance 门（`tests/engine/rule-conformance.test.ts`）会同时红。
 */
export function lower(ir: RuleIR): ParsedRule {
  return {
    branches: ir.branches.map(lowerBranch),
    combinator: ir.combinator,
    usage: ir.usage,
    reverse: ir.reverse,
    replaces: ir.replaces.map(lowerReplace),
    onlyOne: ir.onlyOne,
    // 片级尾：IR 有 `pieces` 才投影（单片规则的键真缺席，不写 undefined 充数）
    ...(ir.pieces === undefined ? {} : { pieces: ir.pieces.map(lowerPiece) }),
  }
}

/** 片级尾的一片：与 `pieceIr` 互为镜像，逐字段反向投影（span 不在 `RulePiece` 里，自然不参与）。 */
function lowerPiece(piece: RulePieceIR): RulePiece {
  return {
    branches: piece.branches.map(lowerBranch),
    combinator: piece.combinator,
    reverse: piece.reverse,
    replaces: piece.replaces.map(lowerReplace),
    onlyOne: piece.onlyOne,
  }
}

/** 分支：`raws` 原样（与 segments 一一对应的错误定位合同），span 不投影。 */
function lowerBranch(branch: BranchIR): ParsedRule['branches'][number] {
  return {
    segments: branch.segments.map(lowerSegment),
    raws: [...branch.raws],
  }
}

/** 净化尾：三字段同形，`ReplaceIR` 没有第四种信息。 */
function lowerReplace(step: ReplaceIR): ReplaceStep {
  return { pattern: step.pattern, flags: step.flags, replacement: step.replacement }
}

/** 归一步：字段不可变，防御性重建。 */
function lowerIndex(spec: IndexSpecIR): IndexSpec {
  switch (spec.kind) {
    case 'all':
      return { kind: 'all' }
    case 'index':
      return { kind: 'index', value: spec.value }
    case 'range':
      return spec.step === undefined
        ? { kind: 'range', from: spec.from, to: spec.to }
        : { kind: 'range', from: spec.from, to: spec.to, step: spec.step }
    case 'multi':
      return { kind: 'multi', entries: spec.entries.map(lowerIndex) }
  }
}

/** 排除条目反向同一份：整数原样、区间浅拷贝（与 `ir.ts` 的取副本互为镜像）。 */
function lowerExclude(exclude: ExcludeSpecIR[]): ExcludeSpec[] {
  return exclude.map((entry) => (typeof entry === 'number' ? entry : { ...entry }))
}

/**
 * 段：十种 kind 逐一反向投影。可选字段的**缺席**同样镜像（IR 没 `exclude`/`index` 键时产物也不带该键，
 * 不写 `undefined` 充数——`exactOptionalPropertyTypes` 与旧 AST 的 `toEqual` 口径都按此）。
 */
function lowerSegment(seg: SegmentIR): Segment {
  switch (seg.kind) {
    case 'default': {
      const segment: Extract<Segment, { kind: 'default' }> = {
        kind: 'default',
        mode: seg.mode,
        arg: seg.arg,
        index: seg.index === null ? null : lowerIndex(seg.index),
      }
      if (seg.exclude !== undefined) segment.exclude = lowerExclude(seg.exclude)
      return segment
    }
    case 'css': {
      const segment: Extract<Segment, { kind: 'css' }> = { kind: 'css', selector: seg.selector }
      if (seg.exclude !== undefined) segment.exclude = lowerExclude(seg.exclude)
      if (seg.index !== undefined) segment.index = seg.index === null ? null : lowerIndex(seg.index)
      return segment
    }
    case 'jsonpath':
      return { kind: 'jsonpath', path: seg.path }
    case 'xpath':
      return { kind: 'xpath', path: seg.path }
    case 'allinone':
      return { kind: 'allinone', pattern: seg.pattern, flags: seg.flags }
    case 'js':
      return { kind: 'js', code: seg.code, form: seg.form }
    case 'put':
      return { kind: 'put', pairsRaw: seg.pairsRaw }
    case 'getvar':
      return { kind: 'getvar', name: seg.name }
    case 'literal':
      return { kind: 'literal', raw: seg.raw }
    case 'regexRow':
      return { kind: 'regexRow', raw: seg.raw }
  }
}
