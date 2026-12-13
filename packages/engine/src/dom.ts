import * as cheerio from 'cheerio'
import type { Cheerio } from 'cheerio'
import { hasChildren, isDocument, isTag, isText } from 'domhandler'
import type { AnyNode, Element } from 'domhandler'
import type { DomHandle } from './types.js'

/**
 * 表格作用域片段的天然上下文。条目（书源列表规则命中的一行）在求值时是**脱离文档的 outerHTML
 * 片段**：`<tr>`/`<td>`/`<tbody>` 这类标签只允许出现在表格内部，body 上下文解析会按 HTML 规范把它们
 * 整片丢掉（parse5 的 foster 行为），于是 `td@text` 这类字段规则恒空命中——发现面整页 0 本、搜索面
 * 作者列静默为空。对策：按最小表格上下文包一层再解析，解析完把包装壳摘掉——包装节点**不进选择集**
 * （否则 `tbody@tr` 这类规则会出真页面上不存在的伪命中）。
 *
 * 手感与边界：只认**开头的第一个标签**（前导空白与注释不计），整页（`<html>`/`<!doctype>`）与
 * `<table>` 片段都不在此列；片段里若前置裸文本再跟表格标签，按非表格片段处理（宁可维持旧口径，
 * 不替调用方猜它的上下文）。
 */
const TABLE_FRAGMENT_CONTEXT: Readonly<Record<string, { open: string; close: string; host: string }>> = {
  tr: { open: '<table><tbody>', close: '</tbody></table>', host: 'table > tbody' },
  td: { open: '<table><tbody><tr>', close: '</tr></tbody></table>', host: 'table > tbody > tr' },
  th: { open: '<table><tbody><tr>', close: '</tr></tbody></table>', host: 'table > tbody > tr' },
  tbody: { open: '<table>', close: '</table>', host: 'table' },
  thead: { open: '<table>', close: '</table>', host: 'table' },
  tfoot: { open: '<table>', close: '</table>', host: 'table' },
  caption: { open: '<table>', close: '</table>', host: 'table' },
  colgroup: { open: '<table>', close: '</table>', host: 'table' },
  col: { open: '<table><colgroup>', close: '</colgroup></table>', host: 'table > colgroup' },
}

/** 片段开头第一个标签名的表格作用域上下文；不是表格标签开头就给 null（整页 / 普通片段原样解析）。 */
function tableFragmentContextOf(html: string): { open: string; close: string; host: string } | null {
  const tag = firstTagNameOf(html)
  if (tag === null) return null
  return TABLE_FRAGMENT_CONTEXT[tag] ?? null
}

/** 内容原文里第一个**作者标签**的名字：前导空白与注释不计（表格作用域判定沿用这一份扫描；
 *  `<!doctype …>` 不是标签，故有 doctype 的整页在这里给 null——整页判据另行认 doctype）。
 *  认不出开头标签（空串 / 纯文本）→ null。 */
const LEADING_TAG_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*<([a-zA-Z][\w-]*)/
export function firstTagNameOf(html: string): string | null {
  const m = LEADING_TAG_RE.exec(html)
  return m?.[1]?.toLowerCase() ?? null
}

/** 内容原文是不是**整页**：开头（跳过空白 / 注释）是 `<!doctype …>`，或其作者标签是 `html`。
 *  cheerio 会把片段也包成 `<html><body>…`，DOM 形状分不出「片段」与「没写骨架的整页」，只能看原文。
 *  认不出按片段处理。 */
const DOCTYPE_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[\s>]/i
export function isFullHtmlDocumentOf(html: string): boolean {
  return DOCTYPE_RE.test(html) || firstTagNameOf(html) === 'html'
}

export function loadHtml(html: string): cheerio.CheerioAPI {
  const scope = tableFragmentContextOf(html)
  if (scope === null) return cheerio.load(html)
  const $ = cheerio.load(scope.open + html + scope.close)
  const host = $(scope.host).get(0) as Element | undefined
  const root = $.root().get(0)
  if (host === undefined || root === undefined) return $
  // 摘壳：把包装壳的孩子提成文档根的孩子，并重连 parent / prev / next（`tr + tr` 这类兄弟选择器
  // 靠 prev/next 走，只换 children 会让它们静默错位）。壳本身从此不在任何选择路径上。
  const kids = host.children.slice()
  for (const [i, kid] of kids.entries()) {
    kid.parent = root
    kid.prev = i === 0 ? null : (kids[i - 1] ?? null)
    kid.next = i === kids.length - 1 ? null : (kids[i + 1] ?? null)
  }
  root.children = kids
  return $
}

/**
 * 懒解析的文档句柄（`EvalContext.dom` 的构造口）：构造不解析，首次 `api()` 才 `loadHtml`，同柄内复用。
 * 纯 JSONPath / 纯 JS 规则根本不调 `$()`，因此一次都不解析；`html` 是失效键，引擎只在它与当前
 * `EvalContext.html` 同串时使用这棵树。服务层按片段缓存句柄（`subEval`），别为每条字段规则新建柄。
 */
export function domHandleOf(html: string): DomHandle {
  let api: cheerio.CheerioAPI | null = null
  return { html, api: () => (api ??= loadHtml(html)) }
}

/**
 * 节点在整篇文档里的**路径**（从 Document 的 children 起逐层取下标）。活节点导航靠它把「文档 + 位置」
 * 带过沙箱边界：条目在求值时会变成脱离文档的片段，父与兄弟只能回到原文档里找。节点已脱链时给空数组
 * （调用方按「没有活节点位置」处理，不猜一个假路径）。
 */
export function nodePathOf(node: AnyNode): number[] {
  const path: number[] = []
  let cur: AnyNode = node
  while (!isDocument(cur)) {
    const parent = cur.parent
    if (parent === null) return []
    const kids: AnyNode[] = parent.children
    const idx = kids.indexOf(cur)
    if (idx < 0) return []
    path.unshift(idx)
    cur = parent
  }
  return path
}

/** 路径 → 节点（`nodePathOf` 的逆）：路径任一段越界或指到非容器节点即 null，不返回近似节点。 */
export function nodeAtPath($: cheerio.CheerioAPI, path: readonly number[]): AnyNode | null {
  let cur: AnyNode | undefined = $.root().get(0)
  for (const i of path) {
    if (cur === undefined || !hasChildren(cur)) return null
    cur = cur.children[i]
    if (cur === undefined) return null
  }
  return cur ?? null
}

/** 文本清洗：全角空格（U+3000）→ 半角空格、连续空白折叠为单空格、去首尾空白 */
export function cleanText(s: string): string {
  return s
    .replace(/\u3000/g, ' ')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim()
}

/**
 * 节点子树原始文本（cheerio `.text()` 口径：含脚本/样式文本、不含注释）——**判定用**的文本只这一份：喂
 * `:contains` 与 XPath 谓词（换行与实体规约会把比对拆岔）。正文产出走 `nodeText`（块级边界落成 \n）。
 * 不做子树文本缓存：引擎零内部状态（`ARCHITECTURE.md` 的「包与发布形态」），而缓存要在每个遍历到的后代上留一份子树
 * 文本——驻留量随嵌套深度乘全文长度，命中却只在同一节点被重复判定时才有。
 */
export function rawTextOf(node: AnyNode): string {
  if (isText(node)) return node.data
  const children = (node as { children?: AnyNode[] }).children
  if (children === undefined) return ''
  let out = ''
  for (const child of children) out += rawTextOf(child)
  return out
}

/** 元素属性读取：非元素节点没有 `attribs`（`as Element` 只是取口的形状声称）。 */
export function attribOf(node: AnyNode, name: string): string | undefined {
  return isTag(node) ? node.attribs[name] : undefined
}

export function tagNameOf(node: AnyNode): string | undefined {
  return isTag(node) ? node.name : undefined
}

export function isNodeValue(v: unknown): v is Cheerio<AnyNode> {
  return typeof v === 'object' && v !== null && 'length' in v && typeof (v as { text?: unknown }).text === 'function'
}

// ── 块级感知的纯文本（本插件的正文契约：按 \n 分段）─────────────────────
//
// 为什么不是 cheerio 的 .text()：它把整棵子树拼成一整行（`<p>a</p><p>b</p>` → `ab`），阅读器/导出按 \n 分段
// 就只剩一个巨型段落。本插件不丢字，只把块级边界落成换行。

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'section',
  'article',
  'aside',
  'header',
  'footer',
  'nav',
  'main',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'figure',
  'figcaption',
  'dl',
  'dt',
  'dd',
  'pre',
  'hr',
  'form',
  'fieldset',
  'address',
])

const INLINE_TAGS = [
  'br',
  'span',
  'a',
  'em',
  'strong',
  'b',
  'i',
  'u',
  's',
  'font',
  'img',
  'sub',
  'sup',
  'small',
  'code',
  'mark',
  'wbr',
]

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'svg',
  'canvas',
  'audio',
  'video',
  'head',
  'title',
  'meta',
  'link',
  'base',
  'input',
  'button',
  'select',
  'textarea',
  'option',
])

/**
 * 节点子树 → 纯文本：块级边界换行、行内标签只留文本、实体解码、逐行收敛空白（空行不留）。直接吃 domhandler
 * 节点。`keepImages`（正文面专用）：`<img src>`（缺 src 取 data-src）输出为独立行的图片地址——漫画/图片章节
 * 不再整章零命中。
 */
export function nodeText(node: AnyNode, opts?: { keepImages?: boolean }): string {
  const keepImages = opts?.keepImages === true
  const lines: string[] = []
  let buf = ''
  /** 收当前行：nbsp/全角空格归一为空格、空白折叠、trim；空行不入列 */
  const flush = (): void => {
    const line = buf
      .replace(/[\u00a0\u3000]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (line !== '') lines.push(line)
    buf = ''
  }
  const visit = (n: AnyNode): void => {
    if (isText(n)) {
      buf += n.data
      return
    }
    if (!isTag(n)) {
      // Document/片段容器（cheerio 的 root）：无标签语义，继续下钻子节点
      const kids = (n as { children?: AnyNode[] }).children
      if (kids !== undefined) for (const child of kids) visit(child)
      return
    }
    const el = n
    const tag = el.name.toLowerCase()
    if (tag === 'img') {
      if (keepImages) {
        // img 取址三形态：src / data-src / 任意 data-*——懒加载漫画图存在 src 空着、只有
        // data-original 之类的形态
        const a = el.attribs
        const src =
          a.src ??
          a['data-src'] ??
          a['data-original'] ??
          a['data-echo'] ??
          a['data-url'] ??
          a['data-page-image-url'] ??
          firstDataAttr(a)
        if (src.trim() !== '') {
          flush()
          lines.push(src.trim())
        }
      }
      return
    }
    if (tag === 'noscript' && keepImages) {
      // 懒加载站点把真实 <img> 藏在 <noscript> 里（SKIP_TAGS 会整棵丢弃，正文面要取回）。domhandler 把
      // noscript 内容按 **raw text** 解析（children 只有一个 text 节点），直接下钻等于把字面
      // `<img src="…">` 当正文吐给读者——故把那层文本再当 HTML 解析一次再走同一套行规约。
      const raw = el.children.map((c) => (isText(c) ? c.data : '')).join('')
      if (raw.trim() === '') return
      flush()
      const inner = loadHtml(raw).root().get(0)
      if (inner !== undefined) visit(inner)
      flush()
      return
    }
    if (SKIP_TAGS.has(tag)) return
    const block = BLOCK_TAGS.has(tag)
    if (block || tag === 'br') flush() // 换行点：先收上一行
    if (tag === 'br') return
    for (const child of el.children) visit(child)
    if (block) flush()
  }
  visit(node)
  flush()
  return lines.join('\n')
}

/** 「这是一段 HTML 标记」判据：白名单标签名 + **真正的属性语法**。属性段按 ASCII 属性名/值文法收，
 *  故 `<b 不是标签>` 这类正文里的尖括号内容不算标签——判错的方向选保守：漏判只是标签原样显示，
 *  误判会吃掉正文文字。 */
const ATTR = String.raw`(?:\s+[a-zA-Z_:][-\w:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*`
const TAG_NAME = `(?:${[...BLOCK_TAGS, ...INLINE_TAGS].join('|')})`
const HTML_TAG_RE = new RegExp(`</?${TAG_NAME}${ATTR}\\s*/?>`, 'i')

/** 串里是否含真 HTML 标签（白名单口径） */
export function looksLikeHtml(s: string): boolean {
  return HTML_TAG_RE.test(s)
}

function firstDataAttr(attribs: Record<string, string>): string {
  for (const [k, v] of Object.entries(attribs)) {
    if (k.startsWith('data-') && v.trim() !== '') return v
  }
  return ''
}

/** 把命中节点列表逐条序列化成 outerHTML 片段（UTF-8 原文，仅转义 &<>）。 */
export function renderNodesHtml(nodes: Cheerio<AnyNode>): string[] {
  const $ = cheerio.load('')
  return nodes.toArray().map((n) => $.html(n, { xml: { xmlMode: false, encodeEntities: 'utf8' } }))
}

/** HTML 片段 → 纯文本（块级边界换行；keepImages 见 nodeText） */
export function htmlToText(html: string, opts?: { keepImages?: boolean }): string {
  const $ = cheerio.load(html)
  const root = $.root().get(0)
  return root === undefined ? '' : nodeText(root, opts)
}
