import type { Cheerio, CheerioAPI } from 'cheerio'
import { hasChildren, isTag } from 'domhandler'
import type { AnyNode } from 'domhandler'
import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import type { EngineValue, Facet, Segment, SegmentLoc } from './types.js'
import { cleanText } from './dom.js'
import { RegexDeadlineError, RuleEvalError } from './errors.js'
import { compileUserRegex, guardedFilter } from './regex-guard.js'
import { containsText, reducePicked, selectStepWithSelf, textOf } from './select.js'

type CssSegment = Extract<Segment, { kind: 'css' }>

/**
 * 文本伪类四件套（脚本侧方言）：`:contains(文本)` / `:containsOwn(文本)` 是**字面包含、忽略大小写**，
 * 后者只看元素自己的直接文本；`:matches(正则)` / `:matchesOwn(正则)` 按**正则部分匹配**（文本里出现
 * 即命中，不是全串匹配），后者同样只看直接文本。cheerio 全都不认识，故在解析期改写、求值前标记
 * （见 `parseSelector` 与 `selectJsoup`）。
 *
 * 取参不能再用一条正则了事：正则参数里的 `(`/`)` 是模式自身语法（分组、行内标志），必须按平衡括号
 * 扫到配对的那个 `)`（反斜杠转义不参与计数）；字面文本参数仍是双引号 / 单引号 / 无引号三形态
 * （无引号不跨 `)`）。空参数如实抛错，正则非法与选择器写错同档，都不静默零命中。
 *
 * 文本口径：包含族与 `text.x` 共用 `select.ts` 的原始拼接文本；正则族匹配前先归一空白
 * （`^`/`$` 与空白模式不该被源码缩进换行拆岔）。正则构造走 `regex-guard` 的唯一构造口，
 * 规则里的 Java 版首行内标志（`(?i)` 等）与 `[attr~=regex]` 同一待遇。
 */
const JSOUP_TEXT_PSEUDOS: ReadonlyMap<string, { own: boolean; regex: boolean }> = new Map([
  ['contains', { own: false, regex: false }],
  ['containsown', { own: true, regex: false }],
  ['matches', { own: false, regex: true }],
  ['matchesown', { own: true, regex: true }],
])

/** 伪类名标识符字符：按完整名字查表，不做前缀匹配（`:contains-x(` 不能被当成 `:contains` 截掉半截）。 */
const PSEUDO_NAME_CHAR = /[A-Za-z0-9_-]/

/**
 * 文本伪类在 `plain` 里的**标记属性前缀**：解析时把伪类原位改写成 `[data-dsh-jsoup-t-<n>]`，
 * 求值前按同一份谓词把命中元素标上该属性，cheerio 照常解组合器、`:not` / `:has` 嵌套与位置伪类。
 * 只有「标记」这一步依赖元素属性，标记在 `finally` 里按原值还原，调用方看到的树不变。
 */
const TEXT_MARK_PREFIX = 'data-dsh-jsoup-t'
/** `[attr~=regex]` 的标记属性前缀：与文本伪类同一套标记机制，谓词分别是文本 / 属性值。 */
const ATTR_MARK_PREFIX = 'data-dsh-jsoup-a'

type TextFilter =
  | { kind: 'contains'; own: boolean; text: string; marker: string; label: string }
  | { kind: 'matches'; own: boolean; re: RegExp; marker: string; label: string }
type AttrFilter = { attr: string; re: RegExp; marker: string }

interface ParsedSelector {
  plain: string
  textFilters: TextFilter[]
  attrFilters: AttrFilter[]
}

/**
 * 选择器 → 标记改写结果，**按选择器原文缓存**（同一段规则每页/每条目都要评一次，改写只依赖文本）。
 * 只缓存成功解析——失败仍每次现抛。键来自规则文本，长期运行会随导入源累积，走上限 LRU。
 */
const PARSED_SELECTOR_CACHE_MAX = 2048
const parsedSelectors = new Map<string, ParsedSelector>()

/** 在 `at` 处认一个文本伪类头（`:名字(`）；不是文本伪类就返回 null。 */
function textPseudoAt(
  selector: string,
  at: number,
): { own: boolean; regex: boolean; name: string; argStart: number } | null {
  if (selector.charAt(at) !== ':') return null
  let end = at + 1
  while (end < selector.length && PSEUDO_NAME_CHAR.test(selector.charAt(end))) end += 1
  const name = selector.slice(at + 1, end)
  const kind = JSOUP_TEXT_PSEUDOS.get(name.toLowerCase())
  if (kind === undefined || selector.charAt(end) !== '(') return null
  return { own: kind.own, regex: kind.regex, name, argStart: end + 1 }
}

/** 字面文本参数：跳过前导空白后，双引号 / 单引号形态读引号内原文，无引号形态读到第一个 `)`；
 *  返回闭合 `)` 之后的下标。 */
function readLiteralArg(selector: string, argStart: number, name: string): { value: string; end: number } {
  let at = argStart
  while (at < selector.length && /\s/.test(selector.charAt(at))) at += 1
  const quote = selector.charAt(at)
  if (quote === '"' || quote === "'") {
    const close = selector.indexOf(quote, at + 1)
    if (close < 0) throw new Error(`:${name}(…) 的引号未闭合`)
    let after = close + 1
    while (after < selector.length && /\s/.test(selector.charAt(after))) after += 1
    if (selector.charAt(after) !== ')') throw new Error(`:${name}(…) 的引号后还有多余字符`)
    return { value: selector.slice(at + 1, close).trim(), end: after + 1 }
  }
  const close = selector.indexOf(')', at)
  if (close < 0) throw new Error(`:${name}(…) 缺右括号`)
  return { value: selector.slice(argStart, close).trim(), end: close + 1 }
}

/** 正则参数：从 `(` 之后扫到配对的 `)`。括号可嵌套；反斜杠转义的下一字符不参与计数；
 *  字符类 `[…]` 里的括号是字面量（`[)]` / `[(]` 不是分组），故类内不计深度。 */
function readRegexArg(selector: string, argStart: number, name: string): { value: string; end: number } {
  let depth = 1
  let inClass = false
  let at = argStart
  while (at < selector.length) {
    const ch = selector.charAt(at)
    if (ch === '\\') {
      at += 2
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
    } else if (ch === '[') {
      inClass = true
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth -= 1
      if (depth === 0) return { value: selector.slice(argStart, at).trim(), end: at + 1 }
    }
    at += 1
  }
  throw new Error(`:${name}(…) 缺右括号`)
}

interface AttrSelectorRead {
  /** `]` 之后的下标 */
  end: number
  /** jsoup 的 `[attr~=regex]`：属性名与正则模式；标准 CSS 属性选择器为 null（原样照抄） */
  regex: { attr: string; pattern: string } | null
}

/** 读一个属性选择器。
 *  jsoup 的 `[attr~=regex]` 值本身是**正则**：字符组 `[...]` 计入嵌套（所以 `[href~=[^a-z]page[^a-z]]`
 *  的收尾是最后一个 `]` 而不是字符组里的那个），反斜杠转义的下一字符不参与计数。`~=` 之外的
 *  标准 CSS 属性选择器按 CSS 口径扫：引号里的 `]` 不算结束（`[title="a]b"]` 是合法选择器）。 */
function readAttrSelector(selector: string, at: number): AttrSelectorRead {
  let nameEnd = at + 1
  while (nameEnd < selector.length && /[\w:.-]/.test(selector.charAt(nameEnd))) nameEnd += 1
  const attr = selector.slice(at + 1, nameEnd)
  let opAt = nameEnd
  while (opAt < selector.length && /\s/.test(selector.charAt(opAt))) opAt += 1
  const isJsoupRegex = attr !== '' && selector.charAt(opAt) === '~' && selector.charAt(opAt + 1) === '='
  if (isJsoupRegex) {
    let depth = 1
    let i = opAt + 2
    while (i < selector.length) {
      const ch = selector.charAt(i)
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '[') {
        depth += 1
      } else if (ch === ']') {
        depth -= 1
        if (depth === 0) return { end: i + 1, regex: { attr, pattern: selector.slice(opAt + 2, i) } }
      }
      i += 1
    }
    throw new Error(`[${attr}~=…] 的属性选择器未闭合`)
  }
  let quote: string | null = null
  let i = at + 1
  while (i < selector.length) {
    const ch = selector.charAt(i)
    if (quote !== null) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '\\') {
      i += 2
      continue
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === ']') {
      return { end: i + 1, regex: null }
    }
    i += 1
  }
  throw new Error(`属性选择器未闭合：${selector.slice(at)}`)
}

/**
 * 选择器 → `plain`（cheerio 认得的选择器）加两张谓词表。jsoup 扩展不在求值后按「最终结果集」过滤，
 * 而是在**原位**换成标记属性选择器：文本伪类 `:matchesOwn(^$)>a` 里伪类限定的是祖辈、`:not(:matches(…))`
 * 里是否定，后置过滤会把判据搬到错误的层级上（真实目录脚本正是这两种形态）。标记保证 cheerio 自己
 * 解组合器与嵌套，判据只有这一处实现。
 */
function parseSelector(selector: string): ParsedSelector {
  const hit = lruTouch(parsedSelectors, selector)
  if (hit !== undefined) return hit
  const textFilters: TextFilter[] = []
  const attrFilters: AttrFilter[] = []
  let plain = ''
  let at = 0
  while (at < selector.length) {
    const ch = selector.charAt(at)
    if (ch === '\\') {
      // 转义序列整体照抄（`\.` / `\:` 是类名里的普通字符，不参与伪类识别）。
      plain += selector.slice(at, at + 2)
      at += 2
      continue
    }
    if (ch === ':') {
      const pseudo = textPseudoAt(selector, at)
      if (pseudo === null) {
        plain += ch
        at += 1
        continue
      }
      const arg = pseudo.regex
        ? readRegexArg(selector, pseudo.argStart, pseudo.name)
        : readLiteralArg(selector, pseudo.argStart, pseudo.name)
      if (arg.value === '') throw new Error(`:${pseudo.name}(…) 的参数为空`)
      const marker = `${TEXT_MARK_PREFIX}-${textFilters.length}`
      if (pseudo.regex) {
        let re: RegExp
        try {
          re = compileUserRegex(arg.value, '')
        } catch (e) {
          throw new Error(`:${pseudo.name}(…) 的正则非法：${(e as Error).message}`, { cause: e })
        }
        textFilters.push({ kind: 'matches', own: pseudo.own, re, marker, label: pseudo.name })
      } else {
        textFilters.push({ kind: 'contains', own: pseudo.own, text: arg.value, marker, label: pseudo.name })
      }
      plain += `[${marker}]`
      at = arg.end
      continue
    }
    if (ch === '[') {
      const read = readAttrSelector(selector, at)
      if (read.regex === null) {
        plain += selector.slice(at, read.end)
      } else {
        const { attr, pattern } = read.regex
        let re: RegExp
        try {
          re = compileUserRegex(pattern, '')
        } catch (e) {
          throw new Error(`[${attr}~=…] 的正则非法：${(e as Error).message}`, { cause: e })
        }
        const marker = `${ATTR_MARK_PREFIX}-${attrFilters.length}`
        attrFilters.push({ attr, re, marker })
        plain += `[${marker}]`
      }
      at = read.end
      continue
    }
    plain += ch
    at += 1
  }
  const parsed: ParsedSelector = { plain, textFilters, attrFilters }
  lruInsert(parsedSelectors, selector, parsed, PARSED_SELECTOR_CACHE_MAX)
  return parsed
}

/**
 * 正则死线甩出的超时（与「选择器无法解析」不同档）：规则面按既有 `CSS … 求值超时` 文案原样包成
 * 带段级定位的 `RuleEvalError`；沙箱元素面没有段级定位，与其余失败一样包成宿主错误。
 */
class JsoupTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'JsoupTimeoutError'
  }
}

/** 候选元素：`document` / `fromRoot` 是整篇文档 `$('*')`（与链首同物）；否则是当前节点集及其后代。
 *  标记只该标在选择可能落到的元素上——批处理的规模随上下文收窄。 */
function candidatesUnder($: CheerioAPI, cur: Cheerio<AnyNode>, wholeDocument: boolean): AnyNode[] {
  if (wholeDocument) return $('*').toArray()
  const out: AnyNode[] = []
  const seen = new Set<AnyNode>()
  const visit = (node: AnyNode): void => {
    if (seen.has(node)) return
    seen.add(node)
    if (isTag(node)) out.push(node)
    if (hasChildren(node)) for (const child of node.children) visit(child)
  }
  for (const node of cur.toArray()) visit(node)
  return out
}

/** 本次求值开始前被标记属性占用的原值（元素 → 标记 → 原值；`undefined` = 原本没有这个属性）。
 *  页面自带同名属性时不能拿「存在即命中」冒充谓词命中，求值结束也要按原值还原而不是一律删除。 */
type MarkerBackup = Map<AnyNode, Map<string, string | undefined>>

/** 给命中元素打标记（存在即命中：属性值为空串）。 */
function mark(node: AnyNode, marker: string): void {
  if (!isTag(node)) return
  node.attribs[marker] = ''
}

/** 标记前先腾空：记下页面原有同名属性的值并摘掉，让「属性存在 = 本次命中」成立。 */
function stashMarkers(nodes: readonly AnyNode[], markers: readonly string[]): MarkerBackup {
  const backup: MarkerBackup = new Map()
  for (const node of nodes) {
    if (!isTag(node)) continue
    const perNode = new Map<string, string | undefined>()
    for (const marker of markers) {
      if (!Object.hasOwn(node.attribs, marker)) continue
      perNode.set(marker, node.attribs[marker])
      Reflect.deleteProperty(node.attribs, marker)
    }
    if (perNode.size > 0) backup.set(node, perNode)
  }
  return backup
}

/** 摘掉本次求值打上的全部标记，并还原页面原有同名属性：调用方看到的树必须与求值前一样。 */
function restoreMarkers(backup: MarkerBackup, nodes: readonly AnyNode[], markers: readonly string[]): void {
  for (const node of nodes) {
    if (!isTag(node)) continue
    const perNode = backup.get(node)
    for (const marker of markers) {
      const original = perNode?.get(marker)
      if (original === undefined) Reflect.deleteProperty(node.attribs, marker)
      else node.attribs[marker] = original
    }
  }
}

/** 文本伪类标记：包含族走字面包含（忽略大小写），正则族走死线守卫 + 归一空白文本。 */
function markTextMatches($: CheerioAPI, candidates: readonly AnyNode[], filter: TextFilter, selector: string): void {
  const scope = filter.own ? 'own' : 'descendant'
  let kept: AnyNode[]
  if (filter.kind === 'contains') {
    kept = candidates.filter((el) => containsText(textOf($, el, scope), filter.text))
  } else {
    try {
      kept = guardedFilter(candidates, filter.re, (el) => cleanText(textOf($, el, scope)))
    } catch (e) {
      if (!(e instanceof RegexDeadlineError)) throw e
      throw new JsoupTimeoutError(`CSS 文本正则求值超时（疑似灾难性回溯）：${selector}（:${filter.label}(…)）`)
    }
  }
  for (const el of kept) mark(el, filter.marker)
}

/** `[attr~=regex]` 标记：属性值按正则部分匹配（不是 CSS 标准的词表包含），一批候选一趟死线守卫。 */
function markAttrMatches($: CheerioAPI, candidates: readonly AnyNode[], filter: AttrFilter, selector: string): void {
  let kept: AnyNode[]
  try {
    kept = guardedFilter(candidates, filter.re, (el) => $(el).attr(filter.attr))
  } catch (e) {
    if (!(e instanceof RegexDeadlineError)) throw e
    throw new JsoupTimeoutError(`CSS 属性正则求值超时（疑似灾难性回溯）：${selector}（[${filter.attr}~=…]）`)
  }
  for (const el of kept) mark(el, filter.marker)
}

/** 选择范围的两种口径：`document` = 整段文档直达（沙箱片段元素面与旧 `$(rule)` 同语义）；
 *  其余按链步口径（`fromRoot` 为链首等价直达，否则逐当前元素取「自身 ∪ 后代」）。 */
export interface JsoupSelectScope {
  /** 链首：`cur` 是全文档 `$('*')`，与 `selectStepWithSelf` 的链首口径一致 */
  fromRoot?: boolean
  /** 整段文档直达：`plain` 直接交给 cheerio 选一次（普通 CSS 与旧沙箱 `$(rule)` 零行为变化） */
  document?: boolean
}

/**
 * jsoup 选择器 → 命中节点的**唯一入口**：规则语言侧 `@css:` 求值与沙箱元素面的 `.select()` /
 * `.selectFirst()` / `.select(…).remove()` 共用。
 *
 * 分工：普通 CSS 原样交给 cheerio（零行为变化）；jsoup 扩展（四族文本伪类与 `[attr~=regex]`）在
 * 解析期原位改写成标记属性选择器，求值前把谓词命中标到候选元素上，再让 cheerio 按它自己的组合器 /
 * 嵌套语义选——`:not(:matches(…))`、`:has(:matchesOwn(…))`、`伪类>子元素` 这些真实形态因此不会把判据
 * 搬到错误的层级。标记在 `finally` 里按求值前的原值还原（页面自带同名属性不会冒充命中，也不会被删掉）。
 *
 * 命中集：链步口径下每个当前元素自身（若自身匹配）排在它的全部后代之前（ADR-0029 的选择步含自身）。
 * 失败：抛裸 `Error`（文案写「坏在哪」）或 `JsoupTimeoutError`；段级定位与错误档位由调用方包
 * （规则面转 `RuleEvalError`，沙箱元素面转带 cause 的「选择器无法解析」）。
 */
export function selectJsoup(
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  selector: string,
  scope: JsoupSelectScope = {},
): Cheerio<AnyNode> {
  const { plain, textFilters, attrFilters } = parseSelector(selector)
  const wholeDocument = scope.document === true || scope.fromRoot === true
  const pick = (): Cheerio<AnyNode> =>
    scope.document === true ? $(plain) : $(selectStepWithSelf($, cur, plain, scope.fromRoot === true))
  if (textFilters.length === 0 && attrFilters.length === 0) return pick()
  const candidates = candidatesUnder($, cur, wholeDocument)
  const markers = [...textFilters, ...attrFilters].map((filter) => filter.marker)
  const backup = stashMarkers(candidates, markers)
  try {
    for (const filter of attrFilters) markAttrMatches($, candidates, filter, selector)
    for (const filter of textFilters) markTextMatches($, candidates, filter, selector)
    return pick()
  } finally {
    restoreMarkers(backup, candidates, markers)
  }
}

/**
 * @css 选择器段求值：在当前节点集内选（命中集含当前元素自身，见 `selectStepWithSelf`）；链首由 fromRoot 走
 * 等价直达。选择器解析 / 求值失败按既有档位包成带段级定位的 `RuleEvalError`——jsoup 扩展的解析改写与
 * 标记求值都在 `selectJsoup` 一处，这里只做错误转译。`!` 排除、位置后缀与空态裁决走 reducePicked 单点
 * （与 default 选择段同口径）；css 显式形态无位置后缀，隐式 CSS 回落（a.0/.odd.0）按携带的后缀取位。
 */
export function evalCss(
  seg: CssSegment,
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  loc: SegmentLoc,
  facet: Facet,
  fromRoot = false,
): EngineValue {
  let picked: Cheerio<AnyNode>
  try {
    picked = selectJsoup($, cur, seg.selector, { fromRoot })
  } catch (e) {
    if (e instanceof JsoupTimeoutError) throw new RuleEvalError(e.message, { ...loc, facet, hits: 0 })
    throw new RuleEvalError(`CSS 选择器无法解析：${seg.selector}（${(e as Error).message}）`, {
      ...loc,
      facet,
      hits: 0,
    })
  }
  const reduced = reducePicked(picked.toArray(), seg.exclude, seg.index ?? null)
  if (!reduced.ok) {
    // reason 只有三态（`PickedOutcome`）：zero / excluded / oob——本层没有「切片」取位；不要新增第四态。
    const detail =
      reduced.reason === 'zero'
        ? `css 选择器 ${seg.selector} 零命中`
        : reduced.reason === 'excluded'
          ? `css 选择器 ${seg.selector} 排除 ${JSON.stringify(seg.exclude)} 后为空`
          : `位置 ${JSON.stringify(seg.index)} 越界`
    return { kind: 'miss', detail }
  }
  return { kind: 'nodes', nodes: $(reduced.items) }
}
