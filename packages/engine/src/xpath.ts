import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import type { Cheerio, CheerioAPI } from 'cheerio'
import { hasChildren, isText } from 'domhandler'
import type { AnyNode, Element } from 'domhandler'
import type { EngineValue, Facet, Segment, SegmentLoc } from './types.js'
import { RuleEvalError, UnsupportedRuleError } from './errors.js'
import { attribOf, cleanText, firstTagNameOf, isFullHtmlDocumentOf, rawTextOf, tagNameOf } from './dom.js'

type XPathSegment = Extract<Segment, { kind: 'xpath' }>

/** 节点类型码。domhandler 的 `ElementType` 是**字符串枚举**（运行时取值就是 `'tag'` / `'text'`），统一在
 *  字符串面上比较（枚举成员与字面量直接比会被 no-unsafe-enum-comparison 判成跨枚举比较）。注意它与
 *  `isTag` 不等价：`isTag` 还认 script/style，而 `'tag'` 只认纯元素（`//script` 不当元素步命中）。 */
const nodeType = (n: AnyNode): string => n.type

/**
 * XPath 子集求值器（边界裁决见矩阵行 `a-xpath-subset`）：
 * - 路径：`//` 与 `.//`（上下文内后代——条目作用域语义）/ `/`（子步）；节点测试：元素名 / `*` / `text()` /
 *   `@attr`（仅限末段——中段属性步宁炸不猜）；
 * - 轴：child（默认）/ parent（`..`）/ following-sibling / preceding-sibling；`preceding-sibling` 为逆向轴，
 *   位置谓词按逆文档序编号（XPath 1.0 §2.4）：`[1]`=最近前序兄弟；
 * - 谓词：位置数字、`@attr='v'`、`text()='v'`、`contains` / `starts-with` / `not`、`position()` 比较
 *   （`position()`/`last()` 可在比较任一侧，另一侧可为 `last()±N` / 纯数字，比较符含 `!=`）、子元素
 *   存在、相对路径存在性（节点集谓词，非空即真）、`and`/`or`；白名单外函数与认不出的算术操作数形态
 *   → UnsupportedRuleError。
 * 直接在 domhandler 节点树上求值（HTML→XML 重解析会错位）。近似：谓词里的 text() 用元素 textContent。
 *
 * 单 `/` 的起点按当前内容裁决（「当前内容节点即根节点」）：链首段（`cur === null`）由调用方随上下文给
 * 内容原文（`contentHtml`）——原文是**片段**（没有 doctype / `<html>` 骨架）时从片段根元素的子步起步
 * （`/a/p[1]/text()` ≡ 片段根下 a 子元素里的 p[1]；书源在条目 outerHTML 片段上就这么写）；原文是**整页**
 * 时保持「从 document 根」，`/html/…` 不变。链路中段（`cur` 非 null）的单 `/` 仍从当前节点走子步。
 */
const parsedPaths = new Map<string, Step[]>()

export function evalXPath(
  seg: XPathSegment,
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  loc: SegmentLoc,
  facet: Facet,
  contentHtml?: string,
): EngineValue {
  let steps: Step[]
  try {
    const cached = lruTouch(parsedPaths, seg.path)
    steps = cached ?? parseXPath(seg.path, loc, facet)
    if (cached === undefined && seg.path.length <= 4096) lruInsert(parsedPaths, seg.path, steps, 256)
  } catch (e) {
    if (e instanceof UnsupportedRuleError) throw e
    throw new RuleEvalError(`XPath 无法解析：${seg.path}（${(e as Error).message}）`, { ...loc, facet, hits: 0 })
  }

  let candidates: AnyNode[] = cur.toArray()
  // 链首段把内容原文交给起点裁决：整页/片段判据主人是 `dom.ts` 的 `isFullHtmlDocumentOf`；认不出按片段处理
  // （宁可按片段子步走，也不拿重新解析出的文档根冒充内容根）。
  if (contentHtml !== undefined && isSingleSlashPath(seg.path) && !isFullHtmlDocumentOf(contentHtml)) {
    candidates = fragmentRootsOf($, contentHtml)
  }
  for (const [si, step] of steps.entries()) {
    if (candidates.length === 0) break
    candidates = stepForward(candidates, step)
    if (si !== steps.length - 1) continue
    // 先按轴和谓词取位，后读值。位置越界是 Miss，命中父元素但无可读值才给空 List。
    if (step.preds.length > 0 && candidates.length === 0) break
    const test = step.test
    if (test.kind === 'attr') return valuesList(candidates.map((n) => attribOf(n, test.name) ?? '').filter(Boolean))
    if (test.kind === 'text')
      return valuesList(
        candidates
          .filter(isText)
          .map((n) => cleanText(n.data))
          .filter(Boolean),
      )
  }
  if (candidates.length === 0) return { kind: 'miss', detail: `XPath ${seg.path} 零命中` }
  return { kind: 'nodes', nodes: $(candidates as Element[]) }
}

function valuesList(values: string[]): EngineValue {
  if (values.length === 0) return { kind: 'list', items: [] }
  const only = values[0]
  // 单值位只在长度恰为 1 时成立，那时首项必在（空集已在上面返回）——判空只为让编译器跟上
  if (values.length === 1 && only !== undefined) return { kind: 'value', text: only }
  return { kind: 'list', items: values }
}

// ── 起点裁决：片段 / 整页 ──────────────────────────────────────────────

/** 单 `/` 开头的绝对路径（`//` / `.//` 不是；trim 后判，段原文可能带空白）。 */
function isSingleSlashPath(path: string): boolean {
  const p = path.trim()
  return p.startsWith('/') && !p.startsWith('//')
}

/** 片段根元素集：普通片段的顶层被 cheerio 套进 `<html><body>…`，片段根在 body 的元素子节点里；表格作用域
 *  片段（`loadHtml` 摘掉 `<table>` 壳）没有 html/body，顶层元素直接挂在文档根上。作者片段**自己以
 *  `<head>`/`<body>` 开头**时那标签就是片段根元素（与元素面 `fragmentElementOf` 同一认法），首步从它走
 *  子步。非元素顶层不进集合——首步是元素 / 属性测试，文本顶层天然选不到。 */
function fragmentRootsOf($: CheerioAPI, contentHtml: string): AnyNode[] {
  const top = firstTagNameOf(contentHtml)
  if (top === 'head' || top === 'body') {
    const el = $(top).get(0)
    return el !== undefined && nodeType(el) === 'tag' ? [el] : []
  }
  const root = $.root().get(0)
  if (root === undefined || !hasChildren(root)) return []
  const tops = root.children.filter((n) => nodeType(n) === 'tag')
  const only = tops.length === 1 ? tops[0] : undefined
  if (only === undefined || tagNameOf(only)?.toLowerCase() !== 'html') return tops
  const body = nodeChildren(only).find((n) => nodeType(n) === 'tag' && tagNameOf(n)?.toLowerCase() === 'body')
  return body === undefined ? [] : nodeChildren(body).filter((n) => nodeType(n) === 'tag')
}

// ── 解析（词法：路径 → 步骤序列）────────────────────────────────────────

type Test = { kind: 'elem'; name: string } | { kind: 'star' } | { kind: 'text' } | { kind: 'attr'; name: string }
type Axis = 'child' | 'descendant' | 'parent' | 'fwd' | 'bwd'
interface Step {
  axis: Axis
  test: Test
  preds: Predicate[]
}

/** 位置比较符（XPath 1.0 的数值比较六种）。 */
type PosComparison = '=' | '!=' | '>' | '<' | '>=' | '<='
/** 位置比较的一侧操作数：`position()`（候选组内文档序 1 起的位置）、`last()±N`（候选组大小±N）、纯数字。 */
type PosOperand = { kind: 'position' } | { kind: 'last'; offset: number } | { kind: 'number'; value: number }

type Predicate =
  | { kind: 'pos'; op: PosComparison; lhs: PosOperand; rhs: PosOperand }
  | { kind: 'attrExists'; attr: string }
  | { kind: 'textExists' }
  | { kind: 'elemExists'; name: string }
  | { kind: 'attrEq'; attr: string; lit: string }
  | { kind: 'textEq'; lit: string }
  | { kind: 'fn'; fn: 'contains' | 'starts-with'; target: 'text' | { attr: string }; lit: string }
  | { kind: 'not'; inner: Predicate }
  | { kind: 'and'; parts: Predicate[] }
  | { kind: 'or'; parts: Predicate[] }
  | { kind: 'pathExists'; steps: Step[] }

function parseXPath(path: string, loc: SegmentLoc, facet: Facet): Step[] {
  const p = path.trim()
  if (p === '' || p === '//') throw new UnsupportedRuleError('XPath 路径为空', { ...loc, facet })
  // 起始形态：// 或 .// → 上下文内后代起步；/ → 子步起步；裸元素名等 → 子步起步
  let rest: string
  let firstAxis: Axis
  if (p.startsWith('.//') || p.startsWith('//')) {
    rest = p.replace(/^\.?\/\//, '')
    firstAxis = 'descendant'
  } else if (p.startsWith('/')) {
    rest = p.slice(1)
    firstAxis = 'child'
  } else {
    rest = p
    firstAxis = 'child'
  }
  if (rest === '') throw new UnsupportedRuleError('XPath 路径为空', { ...loc, facet })
  const tokens = splitBySteps(rest)
  return tokens.map((t, i) => {
    if (t.text === '') throw new UnsupportedRuleError('XPath 含空步骤', { ...loc, facet })
    const step = parseStep(t.text, i === 0 ? firstAxis : t.axis, loc, facet)
    if (i < tokens.length - 1 && step.test.kind === 'attr') {
      throw new UnsupportedRuleError(`XPath 属性步 ${t.text} 只能作为路径末步，不能继续下钻`, { ...loc, facet })
    }
    return step
  })
}

/** 按 / 与 // 切步骤（引号与括号深度感知——字符串字面量与谓词内的 / 不切）。返回的 axis 是「该步前方分隔符」的轴
 *  （首步占位 child，由 parseXPath 覆盖）。 */
function splitBySteps(s: string): Array<{ text: string; axis: Axis }> {
  // 每条结果带的是「该步**前方分隔符**」的轴：首步没有分隔符，占位 child（由 parseXPath 覆盖）
  const out: Array<{ text: string; axis: Axis }> = []
  let prevAxis: Axis = 'child'
  let depth = 0
  let quote = ''
  let start = 0
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (quote !== '') {
      if (c === quote) quote = ''
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      i++
      continue
    }
    if (c === '[') depth++
    else if (c === ']') depth--
    else if (c === '/' && depth === 0) {
      out.push({ text: s.slice(start, i), axis: prevAxis })
      const isDouble = s[i + 1] === '/'
      prevAxis = isDouble ? 'descendant' : 'child'
      i += isDouble ? 2 : 1
      start = i
      continue
    }
    i++
  }
  out.push({ text: s.slice(start), axis: prevAxis })
  return out
}

const AXIS_NAMES: Record<string, Axis> = { 'following-sibling': 'fwd', 'preceding-sibling': 'bwd' }

function parseStep(token: string, axis: Axis, loc: SegmentLoc, facet: Facet): Step {
  const preds: Predicate[] = []
  // 正向扫描配对尾随 `[...]` 谓词块（引号感知：字面量里的 `[` / `]` 不计数）
  const spans: Array<{ start: number; end: number }> = []
  let depth = 0
  let spanStart = -1
  let quote = ''
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '[') {
      if (depth === 0) spanStart = i
      depth++
    } else if (ch === ']') {
      depth--
      if (depth < 0) throw new Error(`谓词括号不配平: ${token}`)
      if (depth === 0 && spanStart !== -1) {
        spans.push({ start: spanStart, end: i })
        spanStart = -1
      }
    }
  }
  if (depth !== 0 || quote !== '') {
    throw new UnsupportedRuleError(`谓词括号或引号不配平: ${token}`, { ...loc, facet })
  }
  let body = token
  const lastSpan = spans[spans.length - 1]
  if (lastSpan !== undefined && lastSpan.end === token.length - 1) {
    let firstPred = spans.length - 1
    while (firstPred > 0) {
      const prevSpan = spans[firstPred - 1]
      const currSpan = spans[firstPred]
      if (prevSpan === undefined || currSpan === undefined || prevSpan.end + 1 !== currSpan.start) break
      firstPred--
    }
    const splitAt = spans[firstPred]?.start
    if (splitAt !== undefined) {
      body = token.slice(0, splitAt)
      for (let k = firstPred; k < spans.length; k++) {
        const sp = spans[k]
        if (sp !== undefined) preds.push(parsePredicate(token.slice(sp.start + 1, sp.end), loc, facet))
      }
    }
  }
  let test = body
  let effAxis = axis
  // 父步 `..`：axis 换成 parent，节点测试用 `*`（文档根不是元素，自然被 filter 掉 → 零命中而非猜成 html）
  if (body === '..') return { axis: 'parent', test: { kind: 'star' }, preds }
  const dbl = test.indexOf('::')
  if (dbl !== -1) {
    const name = test.slice(0, dbl)
    const mapped = AXIS_NAMES[name]
    if (mapped === undefined) {
      throw new UnsupportedRuleError(
        `XPath 轴不支持: ${name}::（子集：child/parent(..)/following-sibling/preceding-sibling）`,
        { ...loc, facet },
      )
    }
    effAxis = mapped
    test = test.slice(dbl + 2)
  }

  const parsed = parseTest(test, token, loc, facet)
  if (parsed.kind === 'attr' && effAxis !== 'child' && effAxis !== 'descendant') {
    throw new UnsupportedRuleError(`XPath 属性步不支持兄弟轴: ${token}`, { ...loc, facet })
  }
  if ((parsed.kind === 'attr' || parsed.kind === 'text') && !preds.every(positionOnly)) {
    throw new UnsupportedRuleError(`XPath 文本和属性步只支持位置谓词: ${token}`, { ...loc, facet })
  }
  return { axis: effAxis, test: parsed, preds }
}

function positionOnly(p: Predicate): boolean {
  if (p.kind === 'not') return positionOnly(p.inner)
  if (p.kind === 'and' || p.kind === 'or') return p.parts.every(positionOnly)
  return p.kind === 'pos'
}

function parseTest(test: string, token: string, loc: SegmentLoc, facet: Facet): Test {
  if (test === '*') return { kind: 'star' }
  if (test === 'text()') return { kind: 'text' }
  if (test.startsWith('@')) {
    const name = test.slice(1)
    if (!/^[A-Za-z_][\w.-]*$/.test(name)) throw new UnsupportedRuleError(`非法属性名: ${test}`, { ...loc, facet })
    return { kind: 'attr', name }
  }
  if (/^[A-Za-z_][\w.-]*$/.test(test)) return { kind: 'elem', name: test }
  throw new UnsupportedRuleError(`XPath 步骤不支持: ${token}（子集：元素/*/text()/@attr）`, { ...loc, facet })
}

// ── 谓词解析与求值 ─────────────────────────────────────────────────────

function parsePredicate(content: string, loc: SegmentLoc, facet: Facet): Predicate {
  const orSplit = splitTop(content, ' or ')
  if (orSplit.length > 1) return { kind: 'or', parts: orSplit.map((p) => parsePredicate(p, loc, facet)) }
  const andSplit = splitTop(content, ' and ')
  if (andSplit.length > 1) return { kind: 'and', parts: andSplit.map((p) => parsePredicate(p, loc, facet)) }
  const c = content.trim()
  if (c === '') throw new Error('空谓词')
  if (c.startsWith('not(') && c.endsWith(')')) return { kind: 'not', inner: parsePredicate(c.slice(4, -1), loc, facet) }

  // 位置比较：`position()`/`last()` 在任一侧、另一侧是数字或 `last()±N` 的算术形态。认不出形态时
  // 返回 null 交给下面的普通谓词分支——这里不抛，末尾兜底会带着原文给段级定位。
  const posCompare = parsePosComparison(c)
  if (posCompare !== null) return posCompare
  // 裸位置操作数：XPath 1.0 规定谓词求值为数字时按 position() = 该数字 判定，故 `[2]` / `[last()]` /
  // `[last()-1]` 都映射到「位置 = 该操作数」。
  const bareOperand = parsePosOperand(c)
  if (bareOperand !== null) return { kind: 'pos', op: '=', lhs: { kind: 'position' }, rhs: bareOperand }

  const fn = /^(contains|starts-with)\s*\((.+)\)$/.exec(c)
  if (fn) {
    const fnName = fn[1]
    // 组 1 的备选就这两个名字（同一模式字面量钉住）——用比较判形，代替「捕获转字面量联合」的断言
    if (fnName !== 'contains' && fnName !== 'starts-with') throw new Error(`函数名不合法: ${c}`)
    const argsRaw = fn[2]
    if (argsRaw === undefined) throw new Error(`函数参数缺失: ${c}`)
    const inner = splitTop(argsRaw, ',')
    const [targetRaw, litRaw] = inner
    if (inner.length !== 2 || targetRaw === undefined || litRaw === undefined) {
      throw new Error(`函数参数不是二元: ${fnName}`)
    }
    const target = targetRaw.trim()
    const lit = parseLiteral(litRaw.trim())
    if (target === 'text()') return { kind: 'fn', fn: fnName, target: 'text', lit }
    if (target.startsWith('@')) return { kind: 'fn', fn: fnName, target: { attr: target.slice(1) }, lit }
    throw new UnsupportedRuleError(`XPath 函数目标不支持: ${target}（仅 text()/@attr）`, { ...loc, facet })
  }

  const attrEq = /^@([\w.-]+)\s*=\s*(.+)$/.exec(c)
  if (attrEq) {
    const attr = attrEq[1]
    const litRaw = attrEq[2]
    // 两组都是必选段；取不到按本函数已有的「谓词无法识别」抛，不拿空名字去取值
    if (attr === undefined || litRaw === undefined) throw new Error(`属性谓词形态不合法: ${c}`)
    return { kind: 'attrEq', attr, lit: parseLiteral(litRaw.trim()) }
  }
  if (/^@[\w.-]+$/.test(c)) return { kind: 'attrExists', attr: c.slice(1) }

  const textEq = /^text\(\)\s*=\s*(.+)$/.exec(c)
  if (textEq) {
    const litRaw = textEq[1]
    if (litRaw === undefined) throw new Error(`text() 谓词形态不合法: ${c}`)
    return { kind: 'textEq', lit: parseLiteral(litRaw.trim()) }
  }
  if (c === 'text()') return { kind: 'textExists' }

  if (/^[A-Za-z_][\w.-]*$/.test(c)) return { kind: 'elemExists', name: c }
  // 未知函数 → 「函数不支持」。position()/last() 本身在子集内：它们落到这里说明是参与算术的**操作数
  // 形态**没认（`last()*2`、`3/2`），不能报成「函数不支持」——否则文案与子集清单自相矛盾。
  if (/^[A-Za-z-]+\s*\(/.test(c)) {
    const open = c.indexOf('(')
    // 上一条模式保证括号在场，切出的前半段就是认不出的那个函数名
    const fnName = c.slice(0, open).trim()
    if (fnName !== 'position' && fnName !== 'last') {
      throw new UnsupportedRuleError(
        `XPath 函数不支持: ${fnName}（子集：contains/starts-with/not；位置函数 position()/last() 只参与位置比较）`,
        { ...loc, facet },
      )
    }
  }
  // 位置函数以认不出的算术形态出现（`last()*2`、`2 * position() > 1`、`last()/2`）；先于路径存在性
  // 分支判——否则带 `/` 的形态会被当成相对路径去解析，报出与位置谓词无关的步骤错误。字符串字面量里
  // 的 `position(` 字样不算（剥掉引号内文本再判）。
  if (hasPosFnCall(stripQuoted(c))) {
    throw new UnsupportedRuleError(
      `XPath 谓词操作数形态不支持: ${content}（位置比较仅支持 position()/last()/last()±N/数字）`,
      { ...loc, facet },
    )
  }
  // 相对路径存在性谓词（XPath 1.0 的节点集谓词：**非空即真**，输入里有 `li[.//a]` 形态）。属性步按
  // 属性节点存在性判，故 [a/@href] 同样成立。`//` 起步在谓词里是**文档根**绝对轴，本求值器手里只有
  // 上下文节点，不猜成后代——如实抛。
  if (c.startsWith('//')) {
    throw new UnsupportedRuleError(
      `谓词路径起步不支持: ${content}（谓词内 // 要从文档根取，本求值器只在上下文节点内走轴）`,
      { ...loc, facet },
    )
  }
  if (c.startsWith('.//') || c.startsWith('./') || (/^[A-Za-z_@*]/.test(c) && c.includes('/'))) {
    return { kind: 'pathExists', steps: parseXPath(c.startsWith('./') ? c.slice(1) : c, loc, facet) }
  }
  throw new Error(`谓词无法识别: ${content}`)
}

const POS_COMPARISONS = new Set<string>(['=', '!=', '>', '<', '>=', '<='])

function isPosComparison(op: string): op is PosComparison {
  return POS_COMPARISONS.has(op)
}

/** 位置比较的一侧操作数：`position()`、`last()`、`last()±N`、纯数字；其余形态返回 null（交给兜底报错，
 *  不错位成别的谓词分支）。`last()±N` 的偏移是实数——单元素集上 `last()-1 = 0`，与位置 1 比较自然落空。 */
function parsePosOperand(raw: string): PosOperand | null {
  const s = raw.trim()
  if (s === 'position()') return { kind: 'position' }
  if (s === 'last()') return { kind: 'last', offset: 0 }
  const shifted = /^last\(\)\s*([+-])\s*(\d+)$/.exec(s)
  if (shifted !== null) {
    const sign = shifted[1]
    const digits = shifted[2]
    if (sign !== undefined && digits !== undefined) {
      const n = Number(digits)
      return { kind: 'last', offset: sign === '-' ? -n : n }
    }
  }
  if (/^\d+$/.test(s)) return { kind: 'number', value: Number(s) }
  return null
}

/** 位置比较：`<操作数> <比较符> <操作数>`，两侧都必须是位置操作数。判形失败返回 null——比较符也出现在
 *  `@attr='v'` / `text()='v'` 这些谓词里，不能在这里抢先接管。 */
function parsePosComparison(c: string): Predicate | null {
  const m = /^(.*?)\s*(!=|>=|<=|=|>|<)\s*(.*)$/.exec(c)
  if (m === null) return null
  const lhsRaw = m[1]
  const op = m[2]
  const rhsRaw = m[3]
  if (lhsRaw === undefined || op === undefined || rhsRaw === undefined || !isPosComparison(op)) return null
  const lhs = parsePosOperand(lhsRaw)
  const rhs = parsePosOperand(rhsRaw)
  if (lhs === null || rhs === null) return null
  return { kind: 'pos', op, lhs, rhs }
}

/** 剥掉谓词里的字符串字面量内容（引号与配对状态感知）：判定「这一串里有没有位置函数调用」时，字面量里
 *  的 `position(` 字样是数据不是语法。 */
function stripQuoted(s: string): string {
  let out = ''
  let quote = ''
  for (const ch of s) {
    if (quote !== '') {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

/** 顶层是否出现位置函数调用（`position(` / `last(`）。 */
function hasPosFnCall(s: string): boolean {
  return /(?:^|[^\w-])(?:position|last)\s*\(/.test(s)
}

function parseLiteral(s: string): string {
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1)
  throw new Error(`字面量必须带引号: ${s}`)
}

/** 顶层切分（引号与括号深度感知）；单段原样返回 */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote !== '') {
      if (c === quote) quote = ''
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      continue
    }
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    if (depth === 0 && s.startsWith(sep, i)) {
      out.push(s.slice(start, i))
      i += sep.length - 1
      start = i + 1
    }
  }
  if (out.length === 0) return [s]
  out.push(s.slice(start))
  return out.map((x) => x.trim()).filter((x) => x !== '')
}

// ── 求值 ───────────────────────────────────────────────────────────────

function nodeChildren(n: AnyNode): AnyNode[] {
  return hasChildren(n) ? n.children : []
}

/** 深层嵌套页面也按先序展开。合并多个轴时只回访命中节点到根的路径。 */
function preorder(roots: AnyNode[], paths?: ReadonlySet<AnyNode>): AnyNode[] {
  const out: AnyNode[] = []
  const pending = roots.slice().reverse()
  for (let n = pending.pop(); n; n = pending.pop()) {
    if (paths && !paths.has(n)) continue
    out.push(n)
    if (!hasChildren(n)) continue
    for (let i = n.children.length - 1; i >= 0; i--) {
      const child = n.children[i]
      if (child) pending.push(child)
    }
  }
  return out
}

function axisPool(ctx: AnyNode, axis: Axis): AnyNode[] {
  switch (axis) {
    case 'child':
      return nodeChildren(ctx)
    case 'descendant':
      return preorder(nodeChildren(ctx))
    case 'parent': {
      const p = ctx.parent
      return p ? [p] : []
    }
    case 'fwd': {
      const parent = ctx.parent
      if (parent === null) return []
      const sibs = nodeChildren(parent)
      const i = sibs.indexOf(ctx)
      return i === -1 ? [] : sibs.slice(i + 1)
    }
    case 'bwd': {
      const parent = ctx.parent
      if (parent === null) return []
      const sibs = nodeChildren(parent)
      const i = sibs.indexOf(ctx)
      // preceding-sibling 是**逆向轴**：XPath 1.0 §2.4 规定其位置按逆文档序编号——池按逆文档序（最近的
      // 在前），谓词位置才与规范一致（`[1]`=最近者，`[last()]`=最远者）。不要按文档序切片或编号。
      return i === -1 ? [] : sibs.slice(0, i).reverse()
    }
  }
}

function testNode(n: AnyNode, test: Test): boolean {
  switch (test.kind) {
    case 'text':
      return isText(n)
    case 'attr':
      return nodeType(n) === 'tag' && attribOf(n, test.name) !== undefined
    case 'star':
      return nodeType(n) === 'tag'
    case 'elem':
      return nodeType(n) === 'tag' && tagNameOf(n)?.toLowerCase() === test.name.toLowerCase()
  }
}

function applyPredicates(nodes: AnyNode[], preds: Predicate[]): AnyNode[] {
  let hits = nodes
  for (const pred of preds) hits = hits.filter((n, i, group) => evalPredicate(pred, n, i + 1, group.length))
  return hits
}

/** 目录的同层条目通常已按文档序到达。沿两条祖先链同步上溯，只有分叉处为顺向兄弟才能确认。 */
function inOrder(left: AnyNode, right: AnyNode): boolean {
  while (left.parent !== right.parent) {
    if (!left.parent || !right.parent) return false
    left = left.parent
    right = right.parent
  }
  for (let n = left.next; n; n = n.next) if (n === right) return true
  return false
}

function documentOrder(hits: Set<AnyNode>): AnyNode[] {
  const nodes = [...hits]
  const ordered = nodes.every((n, i) => {
    const prev = nodes[i - 1]
    return !prev || inOrder(prev, n)
  })
  if (ordered) return nodes
  const paths = new Set<AnyNode>()
  const roots: AnyNode[] = []
  for (const hit of hits) {
    for (let n: AnyNode | null = hit; n !== null && !paths.has(n); n = n.parent) {
      paths.add(n)
      if (n.parent === null) roots.push(n)
    }
  }
  return preorder(roots, paths).filter((n) => hits.has(n))
}

/** 轴序只决定谓词的上下文。后代步 //dd[2] 取每父第 2 个 dd，兄弟逆向轴则从最近者起算。
 *  每组独立筛完后按文档序并集，主链和谓词内的相对路径共用这一份。 */
function stepForward(candidates: AnyNode[], step: Step): AnyNode[] {
  const hits = new Set<AnyNode>()
  // 属性节点用其属主表示。/@name 读当前元素，//@name 还读所有后代；每个属主最多一个同名属性。
  if (step.test.kind === 'attr') {
    for (const ctx of candidates) {
      const owners = step.axis === 'descendant' ? preorder([ctx]) : [ctx]
      for (const n of owners) {
        if (testNode(n, step.test) && step.preds.every((p) => evalPredicate(p, n, 1, 1))) hits.add(n)
      }
    }
    return step.axis === 'descendant' && candidates.length > 1 ? documentOrder(hits) : [...hits]
  }
  const groupByParent = step.axis === 'descendant' && step.preds.length > 0
  for (const ctx of candidates) {
    const matched = axisPool(ctx, step.axis).filter((n) => testNode(n, step.test))
    if (!groupByParent) {
      for (const node of applyPredicates(matched, step.preds)) hits.add(node)
      continue
    }
    const groups = new Map<AnyNode, AnyNode[]>()
    for (const n of matched) {
      const parent = n.parent ?? n
      const group = groups.get(parent)
      if (group === undefined) groups.set(parent, [n])
      else group.push(n)
    }
    for (const group of groups.values()) for (const node of applyPredicates(group, step.preds)) hits.add(node)
  }
  return candidates.length === 1 && !groupByParent && step.axis !== 'bwd' ? [...hits] : documentOrder(hits)
}

/** 谓词内相对路径的命中集（existence 判据 = 非空，属性存在但值为空串时也成立）。 */
function pathHits(ctx: AnyNode, steps: Step[]): AnyNode[] {
  let cur: AnyNode[] = [ctx]
  for (const step of steps) {
    cur = stepForward(cur, step)
    if (cur.length === 0) return cur
  }
  return cur
}

/** 谓词内 text() 口径：元素 textContent（拼接后代文本 trim）——近似已文档化，与 `:contains` 同一份实现。 */
function predText(n: AnyNode): string {
  return cleanText(rawTextOf(n))
}

/** 位置操作数在当前候选组（按父分组）里的实数值：position() = 组内 1 起位置，last() = 组大小。 */
function posOperandValue(o: PosOperand, pos: number, size: number): number {
  switch (o.kind) {
    case 'position':
      return pos
    case 'last':
      return size + o.offset
    case 'number':
      return o.value
  }
}

function evalPredicate(p: Predicate, n: AnyNode, pos: number, size: number): boolean {
  switch (p.kind) {
    case 'pos': {
      const lhs = posOperandValue(p.lhs, pos, size)
      const rhs = posOperandValue(p.rhs, pos, size)
      switch (p.op) {
        case '=':
          return lhs === rhs
        case '!=':
          return lhs !== rhs
        case '>':
          return lhs > rhs
        case '<':
          return lhs < rhs
        case '>=':
          return lhs >= rhs
        case '<=':
          return lhs <= rhs
      }
      return false
    }
    case 'attrExists':
      return nodeType(n) === 'tag' && attribOf(n, p.attr) !== undefined
    case 'textExists':
      return predText(n) !== ''
    case 'elemExists':
      return nodeChildren(n).some((c) => nodeType(c) === 'tag' && tagNameOf(c)?.toLowerCase() === p.name.toLowerCase())
    case 'pathExists':
      return pathHits(n, p.steps).length > 0
    case 'attrEq':
      return nodeType(n) === 'tag' && (attribOf(n, p.attr) ?? '') === p.lit
    case 'textEq':
      return predText(n) === p.lit
    case 'fn': {
      const subject =
        p.target === 'text' ? predText(n) : nodeType(n) === 'tag' ? (attribOf(n, p.target.attr) ?? '') : ''
      return p.fn === 'contains' ? subject.includes(p.lit) : subject.startsWith(p.lit)
    }
    case 'not':
      return !evalPredicate(p.inner, n, pos, size)
    case 'and':
      return p.parts.every((x) => evalPredicate(x, n, pos, size))
    case 'or':
      return p.parts.some((x) => evalPredicate(x, n, pos, size))
  }
}
