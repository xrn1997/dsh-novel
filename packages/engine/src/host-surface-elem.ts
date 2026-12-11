/**
 * 元素影子宿主面（`__elem.*`）：沙箱元素包装对象（Element/Elements 最小仿真）的宿主侧求值。
 * 这条通道是 `JAVA_PROTOCOL` 之外的第二条宿主面——op 名册、宿主实现、片段解析缓存与沙箱侧 wrapper 源
 * 片段同住这里：加一个 op 只动这一个 module 与它的测试（否则 op 名散在 BOOTSTRAP 串与宿主 switch 里，
 * 既无名册也无直接单测）。接口只有「op 名 + JSON → JSON」；沙箱语义仍归 `ADR-0004`。
 */
import { hasChildren, isComment, isTag, isText } from 'domhandler'
import type { AnyNode, Element } from 'domhandler'
import { selectJsoup } from './css.js'
import { cleanText, firstTagNameOf, isFullHtmlDocumentOf, loadHtml, nodeAtPath, nodePathOf, nodeText } from './dom.js'
import { textOf } from './js-utils.js'
import { textOf as selectTextOf } from './select.js'

/** op 名册：**唯一来源**。宿主分派按它收窄（漏分支 = 编译错），沙箱侧 wrapper 片段的 op 字面量由测试逐一对表。 */
export const ELEM_OPS = [
  'attr',
  'text',
  'html',
  'ownText',
  'data',
  'attributes',
  'select',
  'split',
  'remove',
  // 节点导航族（活节点上下文）：`result` 是条目在原文档里的节点，父与兄弟只能回文档里找
  'parent',
  'children',
  'elementSiblingIndex',
  'nextElementSibling',
  'previousElementSibling',
  'siblings',
  'closest',
] as const
export type ElemOp = (typeof ELEM_OPS)[number]

const ELEM_OP_SET: ReadonlySet<string> = new Set(ELEM_OPS)

/** 节点导航 op：入参必须带 `docHtml` + `path`（活节点定位），没有就如实点名——片段没有父与兄弟。 */
const NAV_OPS = [
  'parent',
  'children',
  'elementSiblingIndex',
  'nextElementSibling',
  'previousElementSibling',
  'siblings',
  'closest',
] as const
type NavOp = (typeof NAV_OPS)[number]

function isNavOp(op: string): op is NavOp {
  return (NAV_OPS as readonly string[]).includes(op)
}

/** 线上来的 op 名先过名册；认不出一律点名，不落到 `switch` 的兜底当未知分支。 */
function elemOpOf(op: string): ElemOp {
  if (ELEM_OP_SET.has(op)) return op as ElemOp
  throw new Error(`未知元素桥操作：${op}`)
}

export interface ElemPayload {
  html?: unknown
  name?: unknown
  rule?: unknown
  /** 活节点定位：条目所属页面的原文（`path` 是它里面从 Document 起逐层取的下标） */
  docHtml?: unknown
  path?: unknown
}

/** 片段解析的**单条缓存**：一条 `els.get(i).text()` / `.attr(x).html()` 链会对同一段片段发起多次宿主
 *  操作，每次都重跑 `loadHtml` 等于把整段 HTML 全量解析 N 遍。只做单条、不做 Map：键是攻击者可控的
 *  HTML 串，留清单就是留内存增长口；RPC 同步进出，同一次调用内不存在交错。 */
let lastElemHtml = ''
let lastElemApi: ReturnType<typeof loadHtml> | null = null

/** 活节点文档的单条缓存：同一页上的多条字段求值共用一次解析。与片段缓存分开——键是**整页原文**，
 *  与条目片段的键不是同一层东西。 */
let lastDocHtml = ''
let lastDocApi: ReturnType<typeof loadHtml> | null = null

interface LiveRef {
  api: ReturnType<typeof loadHtml>
  node: Element
}

/** 活节点定位解析：缺 `docHtml`/`path` 返回 null（普通片段）；给了却解析不出元素则点名抛（不返回近似节点）。 */
function liveRefOf(payload: ElemPayload): LiveRef | null {
  const docHtml = typeof payload.docHtml === 'string' ? payload.docHtml : ''
  const path =
    Array.isArray(payload.path) && payload.path.every((n): n is number => typeof n === 'number') ? payload.path : null
  if (docHtml === '' || path === null) return null
  if (lastDocApi === null || docHtml !== lastDocHtml) {
    lastDocApi = loadHtml(docHtml)
    lastDocHtml = docHtml
  }
  const api = lastDocApi
  const node = nodeAtPath(api, path)
  if (node === null || !isTag(node)) {
    throw new Error(`活节点解析失败：路径 [${path.join(',')}] 在文档里取不到元素`)
  }
  return { api, node }
}

/** 节点 → 线上条目形态（片段 + 原文档位置）：元素导航的返回值都要带路径，否则再往上一步就断链。 */
function entryOf(api: ReturnType<typeof loadHtml>, node: Element): { html: string; path: number[] } {
  return { html: api.html(node), path: nodePathOf(node) }
}

/** 选择器失败的宿主面出口：文案与既有「选择器无法解析：<rule>（…）」同形，cause 链到原始错误
 *  （规则面同一次失败走 `css.ts` 的 `RuleEvalError`、带段级定位；元素面没有段级定位，按宿主错误面报）。 */
function selectorFailure(rule: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return new Error(`选择器无法解析：${rule}（${detail}）`, { cause })
}

/** 解析器补的 html/head/body 壳：片段包装对象代表的元素不算它们。 */
const STRUCTURAL_TAGS: ReadonlySet<string> = new Set(['html', 'head', 'body'])

/** 片段包装对象代表的元素：作者片段里的第一个元素（`html`/`head`/`body` 是解析器补的壳，跳过）；
 *  整页文档形态下包装对象是 Document，其根元素即 `html`。作者片段**自己就以 head/body 开头**时
 *  （活节点的 `entryOf` 会产出 `<body>…</body>`）那个标签就是元素本身，不是壳。没有元素的片段
 *  （空串、纯文本）给 null——调用方按 jsoup 的空值口径给空串/空表，不猜一个假元素。 */
function fragmentElementOf($: ReturnType<typeof loadHtml>, html: string): Element | null {
  if (isFullHtmlDocumentOf(html)) {
    const root = $('html').get(0)
    return root !== undefined && isTag(root) ? root : null
  }
  const top = firstTagNameOf(html)
  if (top === 'head' || top === 'body') {
    const el = $(top).get(0)
    if (el !== undefined && isTag(el)) return el
  }
  for (const node of $('*').toArray()) {
    if (!isTag(node)) continue
    if (STRUCTURAL_TAGS.has(node.name.toLowerCase())) continue
    return node
  }
  return null
}

/** jsoup `Element.data()` 口径：数据节点（`<script>`/`<style>` 原文）与注释内容按文档序合并，
 *  普通文本节点不算数据（`<div>正文</div>` 的 data 是空串），嵌套元素递归合并。 */
function dataOfNode(node: AnyNode): string {
  if (isComment(node)) return node.data
  const tag = isTag(node) ? node.name.toLowerCase() : ''
  const dataTag = tag === 'script' || tag === 'style'
  const kids: AnyNode[] = hasChildren(node) ? node.children : []
  let out = ''
  for (const child of kids) {
    if (isComment(child)) {
      out += child.data
    } else if (isTag(child)) {
      out += dataOfNode(child)
    } else if (dataTag && isText(child)) {
      out += child.data
    }
  }
  return out
}

function elementKidsOf(node: Element): Element[] {
  return node.children.filter(isTag)
}

/** 元素的**元素兄弟**（含自己，按文档序）：父是 Document 也算（顶层节点之间也有兄弟关系）。 */
function elementSiblingsOf(node: Element): Element[] {
  const parent = node.parent
  if (parent === null) return [node]
  const kids: AnyNode[] = hasChildren(parent) ? parent.children : []
  return kids.filter(isTag)
}

function navOpOf(op: string, live: LiveRef, payload: ElemPayload): unknown {
  const { api, node } = live
  switch (op) {
    case 'parent': {
      const parent = node.parent
      return parent !== null && isTag(parent) ? entryOf(api, parent) : null
    }
    case 'children':
      return elementKidsOf(node).map((k) => entryOf(api, k))
    case 'siblings':
      return elementSiblingsOf(node).map((k) => entryOf(api, k))
    case 'elementSiblingIndex':
      return elementSiblingsOf(node).indexOf(node)
    case 'nextElementSibling': {
      const sibs = elementSiblingsOf(node)
      const next = sibs[sibs.indexOf(node) + 1]
      return next === undefined ? null : entryOf(api, next)
    }
    case 'previousElementSibling': {
      const sibs = elementSiblingsOf(node)
      const prev = sibs[sibs.indexOf(node) - 1]
      return prev === undefined ? null : entryOf(api, prev)
    }
    case 'closest': {
      const rule = textOf(payload.rule ?? '')
      if (rule === '') return null
      // 选择器语义必须与 select 同一入口（jsoup 扩展只在 selectJsoup 认）：
      // 先在原文档上整段选一次，再沿祖先链找最近的命中节点。
      let matched: Set<AnyNode>
      try {
        matched = new Set(selectJsoup(api, api('*'), rule, { document: true }).toArray())
      } catch (e) {
        throw new Error(`选择器无法解析：${rule}（${(e as Error).message}）`, { cause: e })
      }
      let cur: AnyNode | null = node
      while (cur !== null) {
        if (isTag(cur) && matched.has(cur)) return entryOf(api, cur)
        cur = cur.parent
      }
      return null
    }
    default:
      throw new Error(`未知节点导航操作：${op}`)
  }
}

/** __elem.* 宿主实现：入参 {html, name?/rule?}（活节点另带 docHtml/path），出参纯 JSON */
export function elemHostOp(op: string, payload: ElemPayload): unknown {
  const known = elemOpOf(op)
  // 导航族与活节点上的 select 要回原文档找；其余 op 仍按片段读（快且与既有口径一致）。
  const wantsLive = known === 'select'
  if (isNavOp(known)) {
    const live = liveRefOf(payload)
    if (live === null) {
      throw new Error(`${known}() 需要活节点上下文：实参缺 docHtml/path（条目外的普通片段没有父与兄弟）`)
    }
    return navOpOf(known, live, payload)
  }
  const html = typeof payload.html === 'string' ? payload.html : ''
  // remove() 会在 Cheerio DOM 树上就地摘除节点，绝不能复用或污染只读片段缓存 lastElemApi。
  if (known === 'remove') {
    const $rm = loadHtml(html)
    const rule = textOf(payload.rule ?? '')
    const isDoc = isFullHtmlDocumentOf(html)
    // 表格作用域片段（裸 <tr> 等）解析后没有 body：壳被摘掉、顶层节点直接挂在文档根上，
    // 与 `split` 同一条兜底，否则 remove() 会回写空串（净化后的片段整片消失）。
    const body = $rm('body')
    const top = (isDoc || body.length === 0 ? $rm.root().contents() : body.contents()).toArray()
    if (rule !== '') {
      // `.select(rule).remove()` 的 remove 拿同一条规则回原片段重选：选择器语义必须与 select 同一入口，
      // 否则含 jsoup 扩展的净化链会在 remove 这步重新抛 Unknown pseudo-class。先选命中节点再逐个摘，
      // 对普通 CSS 与旧的 `$(rule).remove()` 是同一批节点。
      try {
        for (const node of selectJsoup($rm, $rm('*'), rule, { document: true }).toArray()) $rm(node).remove()
      } catch (e) {
        throw selectorFailure(rule, e)
      }
    }
    return isDoc ? $rm.html() : top.map((n) => $rm(n).toString()).join('')
  }
  let api = lastElemApi
  if (api === null || html !== lastElemHtml) {
    api = loadHtml(html)
    lastElemApi = api
    lastElemHtml = html
  }
  const $ = api
  switch (known) {
    case 'attr': {
      const name = textOf(payload.name ?? '')
      const el = fragmentElementOf($, html)
      if (el === null || name === '') return ''
      const own = el.attribs[name] ?? ''
      if (own !== '') return own
      return $(el).find(`[${name}]`).first().attr(name) ?? ''
    }
    case 'text': {
      const root = $.root().get(0)
      return root === undefined ? '' : nodeText(root)
    }
    case 'html': {
      const el = fragmentElementOf($, html)
      return el === null ? '' : ($(el).html() ?? '')
    }
    case 'ownText': {
      const el = fragmentElementOf($, html)
      // 「自身直系文本」口径复用选择器的 textOf / cleanText：与规则取值 `@ownText` 同一个判据，
      // 免得脚本里的 ownText() 与规则里的 ownText 对同一元素给出两种结果。
      return el === null ? '' : cleanText(selectTextOf($, el, 'own'))
    }
    case 'data': {
      const el = fragmentElementOf($, html)
      return el === null ? '' : dataOfNode(el)
    }
    case 'attributes': {
      const el = fragmentElementOf($, html)
      return el === null ? [] : el.attributes.map((attr) => ({ key: attr.name, value: attr.value }))
    }
    case 'select': {
      const rule = textOf(payload.rule ?? '')
      if (rule === '') return []
      const live = wantsLive ? liveRefOf(payload) : null
      if (live !== null) {
        // 活节点上的 select：回原文档里找**后代**（与片段口径一致地含自身，见 ADR-0029 的选择步含自身），
        // 每个命中带自己的路径——派生元素才有父与兄弟。选择器语义走 `css.ts` 的唯一入口（与规则面同一份）。
        const { api: docApi, node } = live
        try {
          return selectJsoup(docApi, docApi(node), rule)
            .toArray()
            .filter(isTag)
            .map((n) => entryOf(docApi, n))
        } catch (e) {
          throw selectorFailure(rule, e)
        }
      }
      try {
        // 片段口径与旧 `$(rule)` 同语义：整段（片段）文档里直达选一次，普通 CSS 零行为变化；
        // jsoup 扩展（`:matches` / `[attr~=regex]` 等）由同一个入口认。
        return selectJsoup($, $('*'), rule, { document: true })
          .toArray()
          .filter(isTag)
          .map((n) => $.html(n))
      } catch (e) {
        throw selectorFailure(rule, e)
      }
    }
    case 'split': {
      // 片段的顶层元素集（Elements.toArray 口径）。parse5 把片段挂进 body，直接取
      // root().children() 只会得到一个 html——那会让 toc 模板脚本的 result.toArray() 恒为 1 个
      // 「元素」，其 text() 反而是整段拼接（size/get/each 全错位）。
      const body = $('body')
      const kids = body.length > 0 ? body.children() : $.root().children()
      return kids
        .toArray()
        .filter((n) => isTag(n))
        .map((n) => $.html(n))
    }
    default: {
      const exhaustive: never = known
      throw new Error(`未知元素桥操作：${String(exhaustive)}`)
    }
  }
}

/** 沙箱侧 wrapper 源片段：插进 `js-sandbox.ts` 的 BOOTSTRAP 模板串，定义 `elemOps` / `wrapElems` / `mkElem`
 *  并把 `__mkElem__` / `__mkElemLive__` / `__wrapElems__` 挂到全局。插入位置：**先于** pkg 片段（其
 *  `Jsoup.parse` 引用 `mkElem`）。生成文本被当**文本**插值，故不得含反引号或美元花括号；片段只可引用
 *  BOOTSTRAP 作用域的 `g`/`call`/`ser`/`msg`。 */
export function elemWrapperSource(): string {
  return `
  // ── 元素包装对象（脚本侧 Element/Elements 表面的最小仿真）──────────────────
  // 输入脚本有 result.attr('href')、result.select('.x').first().text()、java.getElements(r).toArray()
  // 等形态：String 对象包装（字符串方法照常可用：match/replace/indexOf/模板串），
  // 属性/文本/选择器方法经 __elem.* 宿主调用（cheerio 求值，同步桥）。
  const elemOps = function (op, payload) {
    try { return JSON.parse(call('__elem.' + op, ser(payload))) } catch (e) { throw new Error(msg(e)) }
  }
  // 活节点定位随成品盒子走：box = { html, live }，live = { docHtml, path }。片段派生出来的元素没有 live
  // （父与兄弟不在数据里），节点导航方法据实抛错而不是给空——静默空集会被当成「页面上没有」。
  const mkEntry = function (entry, docHtml) {
    if (entry === null || entry === undefined) return mkElem('')
    if (typeof entry === 'object' && typeof entry.html === 'string') {
      return entry.path !== undefined && docHtml
        ? mkElem(entry.html, { docHtml: docHtml, path: entry.path })
        : mkElem(entry.html)
    }
    return mkElem(String(entry))
  }
  // owner = { box, rule, docHtml }：这个集合是「哪个片段的哪条选择器」选出来的。元素桥的片段住在
  // box.html 里（不是构造时常量），select().remove() 把摘除后的片段回写进 owner.box——
  // 产出它的那个元素此后所有读法（html/text/select/String）都看见净化后的树。
  const wrapElems = function (arr, owner) {
    const out = []
    const docHtml = owner !== undefined && owner !== null ? owner.docHtml : null
    for (let i = 0; i < arr.length; i++) out.push(mkEntry(arr[i], docHtml))
    // 集合助手挂成**不可枚举**：按脚本侧的集合 API，result.toArray() 给的是数组、for (i in list) 只遍历下标；
    // toc 模板脚本正是 for-in 形态，可枚举的助手会被当元素遍历（list[i].text is not a function）。
    // （BOOTSTRAP 是模板字符串，注释里不能出现反引号。）
    // 聚合片段住共享 box：text/attr/html/select 都从它读，select().remove() 回写它——集合级净化链
    // （el.select(...).remove(); el.html()）与单元素包装的 box 同一口径，产出它的集合此后读法看见净化后的树。
    const box = { html: out.join('\\n') }
    const all = function () { return mkElem(box.html, null, box) }   // 聚合口径共用元素桥（attr=首个、text=拼接）
    const helpers = {
      toArray: function () { return out.slice() },
      size: function () { return out.length },
      isEmpty: function () { return out.length === 0 },
      get: function (i) { return out[i] !== undefined ? out[i] : mkElem('') },
      eq: function (i) { return out[i] !== undefined ? out[i] : mkElem('') },
      first: function () { return out.length > 0 ? out[0] : mkElem('') },
      last: function () { return out.length > 0 ? out[out.length - 1] : mkElem('') },
      each: function (fn) { for (var i = 0; i < out.length; i++) fn(out[i], i); return out },
      // 脚本侧 Elements 的聚合读法：attr/text/html/select 走整段拼接后的元素桥
      attr: function (n) { return all().attr(n) },
      text: function () { return all().text() },
      html: function () { return out.length > 0 ? all().html() : '' },
      // all() 已是元素包装（mkElem.select 会带可回写的共享 box）：再包一层 wrapElems 会丢掉 owner，
      // 让集合级 el.select(...).remove() 退化成「不可回写」错误。
      select: function (rule) { return all().select(rule) },
      selectFirst: function (rule) { return all().selectFirst(rule) },
      hasClass: function (c) { return all().hasClass(c) },
      hasAttr: function (n) { var a = all().attr(n); return a !== '' && a !== undefined },
      // 集合的 remove()：没有 owner 的集合（临时聚合）背后没有可回写的片段 → 如实抛——
      // 静默 no-op 等于把脏节点当已净化交给正文。
      remove: function () {
        if (owner === undefined || owner === null) {
          throw new Error('remove() 需要可回写的宿主片段：本桥只支持 元素.select(规则).remove() 形态')
        }
        owner.box.html = elemOps('remove', { html: owner.box.html, rule: owner.rule })
        return out
      },
      toString: function () { return out.join('') },   // Elements.toString() = 各元素 outerHtml 拼接、无分隔
    }
    for (const k in helpers) Object.defineProperty(out, k, { value: helpers[k], enumerable: false, writable: true })
    return out
  }
  // jsoup Attribute / Attributes 的最小仿真：属性表按原 HTML 顺序可迭代（Array.from 照常可用），
  // 单条属性 toString() = html() = key="value"，值按属性面转义（& < > "）。助手方法不可枚举：
  // for-in 只该遍历属性下标。写法用 split/join 而不是正则字面量——BOOTSTRAP 是模板字符串，
  // 反斜杠会被模板层先吃掉。
  const attrHtmlOf = function (key, value) {
    const v = String(value).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;')
    return String(key) + '="' + v + '"'
  }
  const mkAttribute = function (row) {
    const key = String(row.key)
    const value = String(row.value)
    const html = attrHtmlOf(key, value)
    return {
      getKey: function () { return key },
      getValue: function () { return value },
      html: function () { return html },
      toString: function () { return html },
    }
  }
  const mkAttributes = function (rows) {
    const list = []
    for (let i = 0; i < rows.length; i++) list.push(mkAttribute(rows[i]))
    const htmlOf = function () {
      const parts = []
      for (let i = 0; i < list.length; i++) parts.push(list[i].html())
      return parts.join(' ')
    }
    const helpers = {
      size: function () { return list.length },
      isEmpty: function () { return list.length === 0 },
      get: function (name) {
        const key = String(name)
        for (let i = 0; i < list.length; i++) if (list[i].getKey() === key) return list[i].getValue()
        return ''
      },
      hasKey: function (name) {
        const key = String(name)
        for (let i = 0; i < list.length; i++) if (list[i].getKey() === key) return true
        return false
      },
      asList: function () { return list.slice() },
      html: htmlOf,
      toString: htmlOf,
    }
    for (const k in helpers) Object.defineProperty(list, k, { value: helpers[k], enumerable: false, writable: true })
    return list
  }
  // 元素集包装：列表路径上的 result 是元素**集合**（Elements）而非单个 Element——size()/get()/each()
  // 按顶层元素数算，不是恒 1；同时保留 String 对象身份（match/replace/模板串照常可用）。
  // 片段住 box 而非构造常量：活文档树上的摘除要能被后续读法看见。
  const mkElem = function (raw, live, boxIn) {
    const box = boxIn !== undefined && boxIn !== null
      ? boxIn
      : { html: String(raw), live: live === undefined || live === null ? null : live }
    const s = new String(box.html)
    s.toString = function () { return box.html }
    s.valueOf = function () { return box.html }
    const payloadOf = function (extra) {
      const p = { html: box.html }
      if (box.live !== undefined && box.live !== null) { p.docHtml = box.live.docHtml; p.path = box.live.path }
      if (extra !== undefined && extra !== null) { for (var k in extra) p[k] = extra[k] }
      return p
    }
    s.attr = function (name) { return elemOps('attr', { html: box.html, name: String(name) }) }
    s.text = function () { return elemOps('text', { html: box.html }) }
    s.html = function () { return elemOps('html', { html: box.html }) }
    // jsoup 的 Node/Element 读法：数据面（脚本/样式/注释）、自身直系文本、属性表。
    // 三者都按**当前片段包装的元素**求值：解析器补的 html/head/body 壳不算元素本身，
    // 整页文档形态取根元素 html；没有元素的片段按 jsoup 空值口径给空串/空表。
    s.data = function () { return elemOps('data', { html: box.html }) }
    s.ownText = function () { return elemOps('ownText', { html: box.html }) }
    s.attributes = function () { return mkAttributes(elemOps('attributes', { html: box.html })) }
    // 节点导航族的脚本侧出口：宿主按 (docHtml, path) 回原文档求值，返回带路径的条目，链不断。
    const navOp = function (op, extra) {
      if (box.live === undefined || box.live === null) {
        throw new Error(op + '() 需要活节点上下文：只有条目（result）及其派生元素带原文档位置（矩阵 h-jsoup-live-node-navigation）')
      }
      const r = elemOps(op, payloadOf(extra))
      if (typeof r === 'number') return r
      if (r === null || r === undefined) return mkElem('')
      if (Array.isArray(r)) return wrapElems(r.map(function (x) { return mkEntry(x, box.live.docHtml) }))
      return mkEntry(r, box.live.docHtml)
    }
    s.parent = function () { return navOp('parent') }
    s.children = function () { return navOp('children') }
    s.siblings = function () { return navOp('siblings') }
    s.elementSiblingIndex = function () { return navOp('elementSiblingIndex') }
    s.nextElementSibling = function () { return navOp('nextElementSibling') }
    s.previousElementSibling = function () { return navOp('previousElementSibling') }
    s.closest = function (rule) { return navOp('closest', { rule: String(rule) }) }
    s.select = function (rule) {
      return wrapElems(elemOps('select', payloadOf({ rule: String(rule) })), {
        box: box,
        rule: String(rule),
        docHtml: box.live === undefined || box.live === null ? null : box.live.docHtml,
      })
    }
    s.selectFirst = function (rule) { return s.select(rule).first() }
    s.hasClass = function (c) {
      var cls = String(s.attr('class') || '')
      return (' ' + cls + ' ').indexOf(' ' + String(c) + ' ') > -1
    }
    s.toArray = function () { return wrapElems(elemOps('split', { html: box.html })) }
    s.size = function () { return s.toArray().length }
    s.get = function (i) { var a = s.toArray(); return a[i] !== undefined ? a[i] : mkElem('') }
    s.eq = function (i) { return s.get(i) }
    s.first = function () { var a = s.toArray(); return a.length > 0 ? a[0] : mkElem('') }
    s.last = function () { var a = s.toArray(); return a.length > 0 ? a[a.length - 1] : mkElem('') }
    s.each = function (fn) { var a = s.toArray(); for (var i = 0; i < a.length; i++) fn(a[i], i); return s }
    return s
  }
  g.__mkElem__ = mkElem
  // 活节点绑定入口（js-sandbox 的 resultLive）：{ docHtml, path, html }
  g.__mkElemLive__ = function (v) { return mkElem(String(v.html), { docHtml: String(v.docHtml), path: v.path || [] }) }
  g.__wrapElems__ = wrapElems
`
}
