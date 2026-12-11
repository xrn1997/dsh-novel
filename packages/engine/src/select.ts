import type { Cheerio, CheerioAPI } from 'cheerio'
import { hasChildren, isTag, isText } from 'domhandler'
import type { AnyNode, Element, Text } from 'domhandler'
import type { EngineValue, ExcludeSpec, Facet, IndexSpec, Segment, SegmentLoc } from './types.js'
import { RuleEvalError, UnsupportedRuleError } from './errors.js'
import { attribOf, cleanText, isNodeValue, nodeText, rawTextOf, tagNameOf } from './dom.js'

type DefaultSegment = Extract<Segment, { kind: 'default' }>

const SELECT_MODES = ['class', 'id', 'tag', 'child', 'children'] as const
const GET_MODES = ['text', 'textAll', 'ownText', 'html', 'all', 'href', 'src', 'content', 'textNodes'] as const

/** 该 default 段是否是**取值终端**（不再向下选）：attr 恒是（arg 是属性名），具名 GET mode 必须不带
 *  参数——`text.<串>` 那种带参数的「按文本选元素」是选择段。子规则用途判据消费这一份。 */
export function isValueTerminal(seg: DefaultSegment): boolean {
  return seg.mode === 'attr' || (seg.arg === null && (GET_MODES as readonly string[]).includes(seg.mode))
}

/** 链首未起链时取哪个上下文由此决定：带参数的 attr 是终端但不算「裸取值起点」，故只收不带参数的终端。 */
export function isGetValueSegment(seg: DefaultSegment): boolean {
  return seg.arg === null && isValueTerminal(seg)
}

/** 方括号区间的**唯一落位实现**（取位与 `!` 排除共用）：闭区间 + 负数从尾数 + 端点越界钳边界；
 *  step 缺省按方向自动（`[-1:0]` = 整表倒序）。取位和排除必须是同一个口径，否则同一串在两处给两种结果。 */
function rangePositions(len: number, from: number, to: number, stepRaw?: number): number[] {
  if (len === 0) return []
  const norm = (v: number): number => (v < 0 ? len + v : v)
  const start = Math.min(len - 1, Math.max(0, norm(from)))
  const end = Math.min(len - 1, Math.max(0, norm(to)))
  const step = stepRaw !== undefined && stepRaw !== 0 ? stepRaw : start > end ? -1 : 1
  const out: number[] = []
  for (let i = start; step > 0 ? i <= end : i >= end; i += step) out.push(i)
  return out
}

/** 索引条目 → **位置**集合。null/all → 整个数组；index 第 n 个（负数从尾数）；multi 条目逐个展开、去重靠
 *  Set、**保持写入序**、越界静默丢弃；range 闭区间、step 缺省按方向自动。取位为空 → 'miss'（选择失败
 *  语义，不抛、也不回退全集）。 */
function positionsFor(len: number, index: IndexSpec): number[] {
  switch (index.kind) {
    case 'all':
      return [...Array(len).keys()]
    case 'index': {
      const i = index.value < 0 ? len + index.value : index.value
      return i < 0 || i >= len ? [] : [i]
    }
    case 'multi': {
      // 条目收进 Set（去重、越界静默丢弃），取位时按**插入序**遍历——写序影响结果
      const set = new Set<number>()
      for (const spec of index.entries) for (const p of positionsFor(len, spec)) set.add(p)
      return [...set]
    }
    case 'range':
      return rangePositions(len, index.from, index.to, index.step)
    default: {
      // 形态穷尽由编译器把住：新增 IndexSpec 形态而忘了落位 ⇒ 下面这行编译不过（不留「认不出就当空集合」
      // 的兜底——那正是「空结果冒充失败」）。
      const impossible: never = index
      throw new UnsupportedRuleError(`未知索引形态 ${JSON.stringify(impossible)}`, {
        facet: 'rule',
        segmentIndex: -1,
        segmentRaw: '位置后缀',
      })
    }
  }
}

export function applyIndex<T>(arr: T[], index: IndexSpec | null): T[] | 'miss' {
  if (index === null || index.kind === 'all') return arr
  // 位置由 positionsFor 按本数组长度算出、且只产出界内项，故取位本身不会落空：断言只收回
  // noUncheckedIndexedAccess 多出来的 `| undefined`。不能改成滤空——那会静默吃掉字面的 undefined。
  const out = positionsFor(arr.length, index).map((i) => arr[i] as T)
  // 取位为空 = 「选择失败」语义 → Miss（空 List 不是节点集，中链必抛「上游结果不是节点集」）
  return out.length === 0 ? 'miss' : out
}

/** 排除条目 → 位置：**整数与区间都复用 `positionsFor` 单点**——整数按 index 口径（负数从尾数、越界静默忽略），
 *  区间与取位同一个 range 口径（闭区间、负数从尾数、端点钳到边界、step 缺省按方向）。排除不是定位，但也不
 *  另立第二套位置/区间语义。 */
function positionsOfExclude(len: number, spec: ExcludeSpec): number[] {
  return positionsFor(len, typeof spec === 'number' ? { kind: 'index', value: spec } : spec)
}

/** `!` 排除口径：从结果集去掉指定位置/区间的元素（0 是第 1 个，-1 最后一个）；整数越界位置静默忽略——
 *  排除语义是过滤，不是定位。 */
export function applyExclude<T>(arr: T[], exclude: ExcludeSpec[] | undefined): T[] {
  if (exclude === undefined || exclude.length === 0) return arr
  const drop = new Set<number>()
  for (const spec of exclude) for (const p of positionsOfExclude(arr.length, spec)) drop.add(p)
  return arr.filter((_, i) => !drop.has(i))
}

export type PickedOutcome<T> = { ok: true; items: T[] } | { ok: false; reason: 'zero' | 'excluded' | 'oob' }

/**
 * 选择结果后处理单点：exclude 过滤 → index 取位 → 空态裁决，唯一实现（default 选择段与 css 段共用——各写一份
 * 会让同一种取位在两段给两种结果）。三态皆「选择失败」，调用方按 reason 组 Miss detail；空 List 只属于取值段。
 */
export function reducePicked<T>(
  arr: T[],
  exclude: ExcludeSpec[] | undefined,
  index: IndexSpec | null,
): PickedOutcome<T> {
  if (arr.length === 0) return { ok: false, reason: 'zero' }
  const excluded = applyExclude(arr, exclude)
  if (excluded.length === 0) return { ok: false, reason: 'excluded' }
  const applied = applyIndex(excluded, index)
  if (applied === 'miss') return { ok: false, reason: 'oob' }
  return { ok: true, items: applied }
}

/** 集合型伪类按**当前结果集**解释（`:first` / `:eq` / `:scope` 等）：全文档选择与逐元素并集不等价，
 *  必须继续走慢路径。`:first-child` / `:nth-child` 等结构伪类不受影响（后缀是 `-`）。 */
const SET_SCOPED_PSEUDO = /:(?:first|last|eq|lt|gt|odd|even|nth|slice|scope)(?![\w-])/i

/** 前导组合符是相对选择器：逐元素 `find` 以每个当前元素为锚点，全文档选择没有锚点（`> li` 会零命中）。
 *  函数型伪类内部同样按当前元素解释（`:is(> li)`）。 */
const RELATIVE_SELECTOR = /(?:^|,)\s*[>+~]|\(\s*[>+~]/

/**
 * 链步命中集 = 当前元素自身（若它自己就匹配）+ 其后代命中；逐父展开、自身排在其全部后代之前、整体去重。
 * 为什么要含自身：default 选择步把当前元素自己算进命中集，只有 child 那一支不算（分叉与读数住矩阵行
 * `a-default-step-self-inclusion`）。cheerio 只有后代语义，故 `.page-link@a@href` 这种写法按本条读得出、
 * 照 cheerio 的后代语义读空（裁决见 `ADR-0029`）。顺序不是细节：含自身会把 `.0` 的取位从「第一个后代」
 * 挪到「自身」。
 */
export function selectStepWithSelf(
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  selector: string,
  fromRoot = false,
): AnyNode[] {
  // 链首 cur 是全文档 $('*')：自身 ∪ 后代的并集就是全文档匹配集，直接选一次（逐元素 is/find 在长页面上
  // 是 O(n²)）；只换「怎么找」不换「找什么」，非链首与两类例外仍走逐元素路径。
  if (fromRoot && !SET_SCOPED_PSEUDO.test(selector) && !RELATIVE_SELECTOR.test(selector)) {
    return $(selector).toArray()
  }
  // 链中段的简单复合选择器（tag / class / id 串联，无伪类、无组合符、无属性）：池上一次后代遍历 +
  // 预编译判定，替掉「逐节点 $(el).is + $(el).find」。语义与逐元素并集逐项相同（本文件顶部的
  // 命中集定义：自身在前、后代在后、整体去重）；其余形状原样落回慢路径——只换「怎么找」。两条
  // cheerio 与 DOM 树不同的边界（外来元素名、`<template>` 内容）都按 cheerio 的读数对齐。
  const compound = parseCompound(selector)
  if (compound !== null) return collectCompound(cur.toArray(), compound)
  const out: AnyNode[] = []
  const seen = new Set<AnyNode>()
  const add = (n: AnyNode): void => {
    if (!seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  for (const el of cur.toArray()) {
    const $el = $(el)
    if ($el.is(selector)) add(el)
    for (const d of $el.find(selector).toArray()) add(d)
  }
  return out
}

/** 简单复合选择器的形状：`tag` / `.cls` / `#id` 任意串联，且至少一段。`*`、组合符、伪类、属性、
 *  转义一律不收——那些继续走 cheerio 的慢路径，语义由它定。 */
const SIMPLE_COMPOUND = /^(?:[a-zA-Z][\w-]*)?(?:[.#][\w-]+)+$|^[a-zA-Z][\w-]*$/

interface CompoundSelector {
  tag: string | null
  id: string | null
  classes: readonly string[]
}

/** 解析成可判定的形状；认不出（含空串与 `*`）返回 null → 慢路径。 */
function parseCompound(selector: string): CompoundSelector | null {
  if (!SIMPLE_COMPOUND.test(selector)) return null
  let rest = selector
  let tag: string | null = null
  const tagMatch = /^[a-zA-Z][\w-]*/.exec(rest)
  if (tagMatch !== null) {
    tag = tagMatch[0].toLowerCase()
    rest = rest.slice(tagMatch[0].length)
  }
  const classes: string[] = []
  let id: string | null = null
  while (rest !== '') {
    const mark = rest[0]
    const nameMatch = /^[\w-]+/.exec(rest.slice(1))
    if ((mark !== '.' && mark !== '#') || nameMatch === null) return null
    if (mark === '.') classes.push(nameMatch[0])
    else if (id === null) id = nameMatch[0]
    else return null
    rest = rest.slice(1 + nameMatch[0].length)
  }
  return { tag, id, classes }
}

function matchesCompound(el: Element, compound: CompoundSelector): boolean {
  // tag：HTML 元素名已由 parse5 小写化，选择器也小写化后比对（`DIV` 与 `div` 同集）；外来元素
  // （SVG / MathML）保留 camelCase，且 cheerio 本就不按小写命中（`linearGradient` / `lineargradient`
  // 都选不到），再放宽就和慢路径及链首 `$(selector)` 不同集了。id 与 class 大小写敏感。
  if (compound.tag !== null && el.name !== compound.tag) return false
  if (compound.id !== null && (el.attribs['id'] ?? '') !== compound.id) return false
  if (compound.classes.length === 0) return true
  const raw = el.attribs['class']
  if (raw === undefined) return false
  if (compound.classes.length === 1) return raw.split(/\s+/).includes(compound.classes[0] as string)
  const owned = new Set(raw.split(/\s+/))
  for (const cls of compound.classes) if (!owned.has(cls)) return false
  return true
}

/** 节点类型码。domhandler 的 `ElementType` 是字符串枚举，统一在字符串面上比较（与 `xpath.ts` 同口径：
 *  枚举成员与字面量直接比会被 no-unsafe-enum-comparison 判成跨枚举比较）。 */
const nodeTypeOf = (n: AnyNode): string => n.type

/** 本根是否给 `find` 留下作用域：css-select 的 `hasContext` 只认「自身是元素、父也是元素」的上下文。
 *  有作用域时结果须沿**元素**祖先链是后代，模板内容（链上夹一枚 root 节点）被排除；没有作用域时
 *  （`html` 的父是文档根、`loadHtml(...).root()` 本身是根节点）模板内容照常命中。 */
function scopedRootOf(root: AnyNode): boolean {
  if (!isTag(root)) return false
  const parent = root.parent
  return parent !== null && isTag(parent)
}

/** 批量命中：逐根前序遍历（自身→后代），与慢路径的「逐父 is + find」同集同序；`seen` 去重覆盖
 *  嵌套根重复收集（链首 `$('*')` 与祖先/后代同在一个结果集时最容易看出差别）。 */
function collectCompound(roots: readonly AnyNode[], compound: CompoundSelector): AnyNode[] {
  const out: AnyNode[] = []
  const seen = new Set<AnyNode>()
  const visit = (node: AnyNode, scoped: boolean): void => {
    if (isTag(node)) {
      if (!seen.has(node) && matchesCompound(node, compound)) {
        seen.add(node)
        out.push(node)
      }
    }
    if (!hasChildren(node)) return
    for (const child of node.children) {
      // `<template>` 的内容挂在一枚 root 节点下：有作用域时 cheerio 的后代选择不进它，没有作用域时
      // 照进（见 `scopedRootOf`）——跳过与否必须跟慢路径的读数一致。
      if (scoped && nodeTypeOf(child) === 'root') continue
      visit(child, scoped)
    }
  }
  for (const root of roots) visit(root, scopedRootOf(root))
  return out
}

/**
 * default 段求值：选择段（class/id/tag/child/children）产出节点集；取值段（text/textAll/ownText/html/all/
 * href/src/content/textNodes/attr）产出字符串值。`text.<串>` / `ownText.<串>`（**带参数**）是选择段——
 * 把带参数的 text 当取值段会忽略参数，产出整页文本后 `@href` 落空。
 */
export function evalDefault(
  seg: DefaultSegment,
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  loc: SegmentLoc,
  facet: Facet,
  /** 链首（cur 为全文档 `$('*')`）：仅等价形态的 class/id/tag 直达，child/children 仍按当前集求值 */
  fromRoot = false,
): EngineValue {
  if (!isNodeValue(cur)) {
    throw new RuleEvalError('上游结果不是节点集，无法继续选择', { ...loc, facet, hits: 0 })
  }

  // 按文本选元素（选择段语义）：text.x = 含该文本的元素（own text 包含、忽略大小写）；ownText.x 是对称形态
  // （此形态落到 CSS 上恒零命中，故本仓自定为「后代文本包含」）。
  if ((seg.mode === 'text' || seg.mode === 'ownText') && seg.arg !== null && seg.arg !== '') {
    const picked = textContaining($, cur, seg.arg, seg.mode === 'text' ? 'own' : 'descendant')
    return pickNodes(seg, $, picked.toArray(), `${seg.mode}.${seg.arg}`)
  }

  if (!(SELECT_MODES as readonly string[]).includes(seg.mode)) {
    if (seg.mode === 'attr' || (GET_MODES as readonly string[]).includes(seg.mode)) {
      return getValue(seg, $, cur)
    }

    throw new RuleEvalError('未知 default 段模式', { ...loc, facet, hits: 0 })
  }

  // 选择段实参：解析层只在 `x.y` 形态给 arg，裸 `x` 形态为 null。cheerio 对 null 与 '' 同义，故统一按空串取。
  const arg = seg.arg ?? ''
  let picked: Cheerio<AnyNode>
  try {
    switch (seg.mode) {
      // `class.x y` = 同时含所有类 → CSS `.x.y` 链（直译后代选择器恒零命中；把整串当**一个**类名同样读不出
      // ——本仓这一侧更宽，矩阵行 `a-class-multi-token-arg`）
      case 'class':
        picked = $(selectStepWithSelf($, cur, '.' + arg.trim().split(/\s+/).filter(Boolean).join('.'), fromRoot))
        break
      case 'id':
        picked = $(selectStepWithSelf($, cur, '#' + arg, fromRoot))
        break
      case 'tag':
        picked = $(selectStepWithSelf($, cur, arg, fromRoot))
        break

      case 'child':
        picked = cur.children(arg)
        break
      default:
        picked = cur.children()
        break // children
    }
  } catch (e) {
    throw new RuleEvalError(`选择器无法解析：${seg.mode}.${seg.arg ?? ''}（${(e as Error).message}）`, {
      ...loc,
      facet,
      hits: 0,
    })
  }

  return pickNodes(seg, $, picked.toArray(), `${seg.mode}.${seg.arg ?? ''}`)
}

function pickNodes(seg: DefaultSegment, $: CheerioAPI, pickedArr: AnyNode[], label: string): EngineValue {
  const reduced = reducePicked(pickedArr, seg.exclude, seg.index)
  if (!reduced.ok) {
    const detail =
      reduced.reason === 'zero'
        ? `选择 ${label} 未命中节点`
        : reduced.reason === 'excluded'
          ? `选择 ${label} 排除 ${JSON.stringify(seg.exclude)} 后为空`
          : `位置 ${JSON.stringify(seg.index)} 全部越界（原集合 ${pickedArr.length} 项）`
    return { kind: 'miss', detail }
  }
  return { kind: 'nodes', nodes: $(reduced.items) }
}

/**
 * 按文本选元素：候选 = 当前节点集的全部后代元素（含自身，文档序）；own 口径 = 元素**直系文本**包含
 * needle（忽略大小写）；descendant 口径 = 全部后代文本包含 needle。
 */
function textContaining(
  $: CheerioAPI,
  cur: Cheerio<AnyNode>,
  needle: string,
  scope: 'own' | 'descendant',
): Cheerio<AnyNode> {
  const candidates: AnyNode[] = []
  const seen = new Set<AnyNode>()
  // cur 的节点子树互相重叠（链首 $('*') 就是全集）——逐节点下钻必须去重，否则同一元素被祖先子树反复
  // 收集（`text.下一页@href` 这类形态会让同一个 href 出好几份）
  const visit = (n: AnyNode): void => {
    if (seen.has(n)) return
    seen.add(n)
    if (isTag(n)) candidates.push(n)
    if (hasChildren(n)) for (const c of n.children) visit(c)
  }
  for (const n of cur.toArray()) visit(n)
  return $(candidates.filter((el) => containsText(textOf($, el, scope), needle)))
}

/** 元素文本按口径取：own = 直系文本节点合并，descendant = 全部后代文本。`text.x`/`ownText.x` 选择段与
 *  `:contains`/`:containsOwn` 文本伪类共用——「直系文本」与「子树文本」的定义各只住一处。 */
export function textOf($: CheerioAPI, el: AnyNode, scope: 'own' | 'descendant'): string {
  return scope === 'own' ? directText($, el) : rawTextOf(el)
}

/** 「文本包含」判定单点：忽略大小写的**字面**包含（非正则）——各折各的会让 `li:contains(x)` 与 `text.x`
 *  对同一可见文本选出不同元素集。 */
export function containsText(hay: string, needle: string): boolean {
  return hay.toLowerCase().includes(needle.toLowerCase())
}

/**
 * 取值段：单节点 → Value；多节点 → List；零节点/取位失败 → Miss；取到空（合法零条目）→ 空 List。
 * 空态/取位裁决复用 reducePicked 单点——不要在本函数自写，那会与选择段分叉（切片裁空在选择段给 Miss、
 * 取值段给空 List）。oob 也归「取位失败」→ Miss；「元素在、取值全空」仍是空 List。
 */
function getValue(seg: DefaultSegment, $: CheerioAPI, cur: Cheerio<AnyNode>): EngineValue {
  const arr = cur.toArray()
  const reduced = reducePicked(arr, seg.exclude, seg.index)
  if (!reduced.ok) {
    const detail =
      reduced.reason === 'zero'
        ? '取值时上游节点集为空'
        : reduced.reason === 'excluded'
          ? `取值排除 ${JSON.stringify(seg.exclude)} 后为空`
          : `位置 ${JSON.stringify(seg.index)} 全部越界（原集合 ${arr.length} 项）`
    return { kind: 'miss', detail }
  }
  const applied = reduced.items

  // attr 终端：取元素自身属性，空则向下兜底第一个含该属性的后代（与 href/src 同口径，html/body 包装不
  // 兜底）；**空值丢弃 + 去重**。ruleBookUrl 存在以 `@onclick`、`@value`、`@_src` 取属性的形态。
  if (seg.mode === 'attr') {
    const name = seg.arg ?? ''
    const seen = new Set<string>()
    const out: string[] = []
    for (const el of applied) {
      const v = attrFallback($, el, name)
      if (v === '' || seen.has(v)) continue
      seen.add(v)
      out.push(v)
    }
    if (out.length === 0) return { kind: 'list', items: [] } // 元素在、取值全空 → 空 List（非 Miss）
    const only = out[0]
    // out 非空（上一行已返回空集）⇒ 首项必在；判空只为让编译器跟上这条界内证明
    if (only !== undefined && applied.length === 1 && arr.length === 1) return { kind: 'value', text: only }
    return { kind: 'list', items: out }
  }

  if (seg.mode === 'textNodes') {
    const items: string[] = []
    for (const el of applied) {
      const textNodes: Text[] = []
      collectTextNodes(el, textNodes)
      for (const node of textNodes) {
        const t = cleanText(node.data)
        if (t !== '') items.push(t)
      }
    }
    return { kind: 'list', items }
  }

  const texts: string[] = []
  // 属性型终端（href/src/content）与 attr 同口径：**空值丢弃 + 去重**。漏去重是错数据：同一条目里多个 <a>
  // 指向同一 href，收多份后服务层以 \n 拼接、`new URL()` 吃掉换行 → 书 URL 路径重复。text/html/all 等
  // **具名**分支不去重。
  const dedupe = seg.mode === 'href' || seg.mode === 'src' || seg.mode === 'content'
  const seenVal = new Set<string>()
  for (const el of applied) {
    const t = extract($, el, seg.mode)
    if (t === '') continue
    if (dedupe) {
      if (seenVal.has(t)) continue
      seenVal.add(t)
    }
    texts.push(t)
  }
  if (texts.length === 0) return { kind: 'list', items: [] } // 取到空（合法零条目），区别于 Miss
  // 多元素按条目给 List，**不在选择层拼**：`##` 替换尾对 List 逐条目应用，拼成整串再替换会让跨元素
  // `.*` 从「逐条目首匹配」放大成「整串匹配」（整段正文被吃空）。拼接见 `evaluator.ts` 的 `finalizePiece`。
  const only = texts[0]
  if (only !== undefined && applied.length === 1 && arr.length === 1) return { kind: 'value', text: only }
  return { kind: 'list', items: texts }
}

function collectTextNodes(node: AnyNode, out: Text[]): void {
  if (isText(node)) {
    out.push(node)
    return
  }
  if (hasChildren(node)) for (const c of node.children) collectTextNodes(c, out)
}

function directText($: CheerioAPI, el: AnyNode): string {
  return $(el)
    .contents()
    .filter((_, node) => isText(node))
    .text()
}

function attrFallback($: CheerioAPI, el: AnyNode, name: string, fallbackSel?: string): string {
  const own = attribOf(el, name) ?? ''
  if (own !== '') return own
  const tag = tagNameOf(el)
  if (tag === 'html' || tag === 'body') return ''
  if (fallbackSel !== undefined) return $(el).find(fallbackSel).first().attr(name) ?? ''
  // 属性名可含冒号（`isAttrName` 放行 `xlink:href` 这类命名空间形态），拼成 CSS 属性选择器会炸成逃逸
  // 错误分类的裸 Error——按「第一个含该属性的后代」口径直接遍历取值。
  for (const node of $(el).find('*').toArray()) {
    const v = attribOf(node, name)
    if (v !== undefined && v !== '') return v
  }
  return ''
}

/** 元素（含自身）外层 HTML——`all` 的取值口；多元素在求值收口的替换之后按无分隔拼接（见 `finalizePiece`）。 */
function outerHtmlOf($: CheerioAPI, el: AnyNode): string {
  return $.html(el)
}

/** 外层 HTML 且**元素自身或后代 script/style 已除去**——在**克隆**上删，绝不就地改文档（一次求值共享同一棵树，
 *  就地删会被多分支/多字段放大成事故）。元素自身就是 script/style 时整段为空（否则 `<script>@html`
 *  会把脚本原文当正文交出去）。 */
function outerHtmlWithoutScriptStyle($: CheerioAPI, el: AnyNode): string {
  const cloned = $(el).clone()
  // 自身是 script/style：没有可保留的外层（`.find` 只删后代，删不掉自己）
  if (cloned.is('script,style')) return ''
  cloned.find('script').remove()
  cloned.find('style').remove()
  const node = cloned.get(0)
  return node === undefined ? '' : outerHtmlOf($, node)
}

function extract($: CheerioAPI, el: AnyNode, mode: string): string {
  switch (mode) {
    // text：**全部后代文本**，块级边界落成换行。不要按「严格直系文本」收（那与 ownText 同义）：正文规则
    // `.con@text` 里全是 <p> 子元素 → 直系文本为空 → 零命中。
    case 'text':
      return nodeText(el)
    // ownText：严格直系文本节点（<p>外<b>内</b>尾</p> → 外尾）；与 text 的区别就在这里，无直系文本
    // → 空，不做后代兜底。
    case 'ownText':
      return cleanText(directText($, el))
    case 'textAll':
      return cleanText(rawTextOf(el))
    // html：**元素自身的外层 HTML**，且后代 `script`/`style` 已除去（取值终端按**外层**读，不是内层；
    // 剥这两个标签的口径见 `outerHtmlWithoutScriptStyle`）。
    case 'html':
      return outerHtmlWithoutScriptStyle($, el)
    // all：外层 HTML，不剥任何后代；多元素同样在求值收口拼接（见 `finalizePiece`）。
    case 'all':
      return outerHtmlOf($, el)
    // 原样属性值（相对 URL 的绝对化由 service 层负责）。自身属性为空时向下兜底——href/src 取第一个含该属性
    // 的后代，content 取第一个 meta 的 content。html/body 是片段加载的人造包装，不兜底：链首 $('*') 上下文
    // 里它们兜底会与目标元素重复出多份同值（@href ×3 → \n 拼接 → URL 解析成事故）。
    case 'href':
    case 'src':
      return attrFallback($, el, mode)
    case 'content':
      return attrFallback($, el, 'content', 'meta[content]')
    default:
      return cleanText(rawTextOf(el))
  }
}
