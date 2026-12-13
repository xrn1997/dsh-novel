import type { ExcludeSpec, IndexSpec, ParsedRule, ReplaceStep, RulePiece, RuleUsage, Segment } from '../types.js'

/**
 * 规则前端的 **IR v1**：现状 `ParsedRule` 的**类型化镜像**，不是重设计。
 *
 * 三层方向是「无损 CST → IR → Plan（现状 `ParsedRule`，对外 API 不变）」；本层只是把现状 AST 的
 * 每个字段按同一名字搬过来，再补上定位信息（`span`）、方言（`dialect`）与文法模式（`mode`）。
 * 因此本层**不做语义判断**：段 kind 怎么判仍归解析/语义分析，IR 不持有第二份判据。
 *
 * span 口径：`irOfParsed` 的 span 由调用方给——root/branch/segment 一律用那**一个**整串区间，
 * IR 层不凭段原文反猜字符偏移；真实字符级区间由语义分析阶段产出（`wholeSpan` 只服务「一条规则一个
 * 区间」的镜像/测试场景，不做换行解析）。lowering 等价判据只比对产物，span 不参与。
 */

/** 字符位置：`offset` 是 UTF-16 码元偏移（与 `String#length` 同口径），`line`/`col` 均 1 起。 */
export interface Pos {
  offset: number
  line: number
  col: number
}

/** 源区间：半开区间 `[start, end)`——`text.slice(start.offset, end.offset)` 拼回原文。 */
export interface Span {
  /** 规则串的来源文件；内存里的规则串没有来源文件，此键**真缺席**（不写 `undefined`）。 */
  file?: string
  start: Pos
  end: Pos
}

/** 方言：只登记规则子语言 provenance（`legado-text`；对象容器与选择器方言永不进 IR，见 `ADR-0154`）。 */
export type Dialect = 'legado-text'

/** 文法模式：`compat` 照现状单一组合符文法；`extended`（嵌套组合符/优先级，见 `ADR-0157`）由独立 opt-in 入口产出。 */
export type RuleMode = 'compat' | 'extended'

/**
 * 位置索引的 IR 镜像：与现状 `IndexSpec` 四变体一一对应。
 */
export type IndexSpecIR =
  | { kind: 'all' }
  | { kind: 'index'; value: number }
  // 方括号索引区间（`[a:b[:c]]`）：**闭区间**，step 缺省按方向自动（from>to → -1）；负数从尾数。
  // `[-1:0]` = 整表倒序（`tag.div[-1:0]` 可在任意位置让列表反向）
  | { kind: 'range'; from: number; to: number; step?: number }
  // 多条目并集：点号/冒号形态 `.0:2` 与方括号形态 `[0,2]` 都收成它——两条路都是**逐个数字累进**集合，
  // 冒号不是区间符。取位按**插入序**，去重靠 Set、越界静默丢弃。
  | { kind: 'multi'; entries: IndexSpecIR[] }

/**
 * 排除条目的 IR 镜像：与现状 `ExcludeSpec` 同形（整数 / 区间两种条目）。
 * type-only 别名，镜像门的逐字段 Eq 因此恒真——本层不另立第二种条目形状。
 */
export type ExcludeSpecIR = ExcludeSpec

/**
 * 段的 IR 镜像：与现状 `Segment` 十种 kind 一一对应，各带自己的 `span`。
 * 可选字段的**缺席**同样镜像（例如 css 段没位置后缀时就没有 `index` 键），不写 `undefined`。
 */
export type SegmentIR =
  | {
      kind: 'default'
      mode: string
      arg: string | null
      index: IndexSpecIR | null
      exclude?: ExcludeSpecIR[]
      span: Span
    }
  // css 段位置后缀（隐式 CSS 回落 `a.0`/`.odd.0`——选择器 + 取第 n 个；@css: 显式形态恒 null）
  | { kind: 'css'; selector: string; exclude?: ExcludeSpecIR[]; index?: IndexSpecIR | null; span: Span }
  | { kind: 'jsonpath'; path: string; span: Span }
  | { kind: 'xpath'; path: string; span: Span }
  | { kind: 'allinone'; pattern: string; flags: string; span: Span }
  | { kind: 'js'; code: string; form: 'at-js' | 'inline'; span: Span }
  | { kind: 'put'; pairsRaw: string; span: Span }
  | { kind: 'getvar'; name: string; span: Span }
  // 模板字面段：URL/文本模板——`{{expr}}` 与 `{$.path}` 插值后整段产出 Value
  | { kind: 'literal'; raw: string; span: Span }
  // AllInOne 行模板段（矩阵 a-allinone-group-zero）：整支是「行组引用模板」——值 = 用当前行把 `$n` 绑好后
  // 的原文（`$0` = 整段），**不再按规则解析**；没有行时给原文。
  | { kind: 'regexRow'; raw: string; span: Span }

/** IR 分支：`raws` 与 `segments` 一一对应（现状合同，供错误定位）。 */
export interface BranchIR {
  segments: SegmentIR[]
  raws: string[]
  span: Span
}

/**
 * 净化尾一步的 IR 镜像：字段与现状 `ReplaceStep` 同形。
 * 净化尾不携带独立源区间，span 只覆盖 rule/branch/segment。
 */
export interface ReplaceIR {
  pattern: string
  flags: string
  replacement: string
}

/** 诊断严重度。 */
export type DiagnosticSeverity = 'error' | 'warning' | 'info'

/** 诊断恢复档：错误节点内继续、丢该字段、跳过该条目（半径对齐现状失败半径）。 */
export type RecoveryKind = 'error-node' | 'field-drop' | 'entry-skip'

/** 诊断的恢复点：kind 与它所覆盖的区间。 */
export interface DiagnosticRecovery {
  kind: RecoveryKind
  span: Span
}

/** 一条诊断：`code` 进名册，`span` 是区间，`recovery` 缺席 = 不可恢复。 */
export interface Diagnostic {
  severity: DiagnosticSeverity
  code: string
  message: string
  span: Span
  recovery?: DiagnosticRecovery
}

/**
 * 片级尾的一片的 IR 镜像：与现状 `RulePiece` 逐字段同形（`branches`/`combinator`/`reverse`/`replaces`/
 * `onlyOne`），另带该片自己的源区间。多片规则才有 `RuleIR.pieces`；单片规则的 `pieces` 键真缺席。
 */
export interface RulePieceIR {
  branches: BranchIR[]
  combinator: ParsedRule['combinator']
  reverse: boolean
  replaces: ReplaceIR[]
  onlyOne: boolean
  span: Span
}

/**
 * 一条规则的 IR：分支树 + 组合符 + 用途 + 反序/净化尾/OnlyOne + 方言与文法模式 + 整串区间。
 * 组合符与用途**复用现状类型**（`ParsedRule['combinator']` / `RuleUsage`），不另立枚举。
 * `pieces` 只在多片规则在场——根上的 `branches`/`replaces`/`onlyOne` 仍是**首片**的字段。
 */
export interface RuleIR {
  branches: BranchIR[]
  combinator: ParsedRule['combinator']
  usage: RuleUsage
  reverse: boolean
  replaces: ReplaceIR[]
  onlyOne: boolean
  dialect: Dialect
  mode: RuleMode
  span: Span
  pieces?: RulePieceIR[]
}

/**
 * 单行文本的整串区间（`[0, length)`，`line` 恒 1）——供镜像断言与「一条规则一个区间」的调用方使用。
 *
 * **不做换行解析**：含换行的规则串其 `end` 仍落在第 1 行。需要真实行/列的字符级定位，归语义分析
 * 阶段（它拿到的是 lexer/CST 的逐 token 区间），别在 IR 层凭原文再算一遍。
 */
export function wholeSpan(text: string): Span {
  return {
    start: { offset: 0, line: 1, col: 1 },
    end: { offset: text.length, line: 1, col: text.length + 1 },
  }
}

/**
 * 现状 AST → IR v1 的**逐字段投影**。
 *
 * - span 全部用调用方给的这一个整串区间（root/branch/segment 同一份），不猜偏移；
 * - `raws` 原样保留；`replaces`/`exclude` 取副本、`IndexSpec` 递归重建——IR 不与 AST 共享可变子对象；
 * - `dialect` 恒 `legado-text`、`mode` 恒 `compat`：`ParsedRule` 是 compat/lowering 的通用 Plan，投影本身只走兼容文法。
 */
export function irOfParsed(p: ParsedRule, span: Span): RuleIR {
  return {
    branches: p.branches.map((branch) => branchIr(branch, span)),
    combinator: p.combinator,
    usage: p.usage,
    reverse: p.reverse,
    replaces: p.replaces.map((step) => replaceIr(step)),
    onlyOne: p.onlyOne,
    dialect: 'legado-text',
    mode: 'compat',
    span,
    ...(p.pieces === undefined ? {} : { pieces: p.pieces.map((piece) => pieceIr(piece, span)) }),
  }
}

/** 片级尾的一片：逐字段搬 + 该片整串区间（span 口径与根一致，由调用方给）。 */
function pieceIr(piece: RulePiece, span: Span): RulePieceIR {
  return {
    branches: piece.branches.map((branch) => branchIr(branch, span)),
    combinator: piece.combinator,
    reverse: piece.reverse,
    replaces: piece.replaces.map((step) => replaceIr(step)),
    onlyOne: piece.onlyOne,
    span,
  }
}

function branchIr(branch: ParsedRule['branches'][number], span: Span): BranchIR {
  return {
    segments: branch.segments.map((segment) => segmentIr(segment, span)),
    raws: [...branch.raws],
    span,
  }
}

function replaceIr(step: ReplaceStep): ReplaceIR {
  return { pattern: step.pattern, flags: step.flags, replacement: step.replacement }
}

export function indexIr(spec: IndexSpec): IndexSpecIR {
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
      return { kind: 'multi', entries: spec.entries.map((entry) => indexIr(entry)) }
  }
}

/** 排除条目取副本：整数原样、区间浅拷贝——IR 不与 AST 共享可变子对象（与 `replaces` 同口径）。 */
function excludeIrOf(exclude: ExcludeSpec[]): ExcludeSpecIR[] {
  return exclude.map((entry) => (typeof entry === 'number' ? entry : { ...entry }))
}

function segmentIr(seg: Segment, span: Span): SegmentIR {
  switch (seg.kind) {
    case 'default':
      return {
        kind: 'default',
        mode: seg.mode,
        arg: seg.arg,
        index: seg.index === null ? null : indexIr(seg.index),
        span,
        ...(seg.exclude === undefined ? {} : { exclude: excludeIrOf(seg.exclude) }),
      }
    case 'css':
      return {
        kind: 'css',
        selector: seg.selector,
        span,
        ...(seg.exclude === undefined ? {} : { exclude: excludeIrOf(seg.exclude) }),
        ...(seg.index === undefined ? {} : { index: seg.index === null ? null : indexIr(seg.index) }),
      }
    case 'jsonpath':
      return { kind: 'jsonpath', path: seg.path, span }
    case 'xpath':
      return { kind: 'xpath', path: seg.path, span }
    case 'allinone':
      return { kind: 'allinone', pattern: seg.pattern, flags: seg.flags, span }
    case 'js':
      return { kind: 'js', code: seg.code, form: seg.form, span }
    case 'put':
      return { kind: 'put', pairsRaw: seg.pairsRaw, span }
    case 'getvar':
      return { kind: 'getvar', name: seg.name, span }
    case 'literal':
      return { kind: 'literal', raw: seg.raw, span }
    case 'regexRow':
      return { kind: 'regexRow', raw: seg.raw, span }
  }
}
