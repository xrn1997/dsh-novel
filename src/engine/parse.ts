import type { Branch, Facet, IndexSpec, ParsedRule, RuleUsage, Segment } from './types.js'
import { UnsupportedRuleError } from './errors.js'
import { braceRegion, isXPathForm, jsRegionEnd, parseTails, putRegionEnd, stripChainPrefixes } from './grammar.js'
import { GROUP_TOKEN } from './regex-row.js'
import { isLiteralForm } from './literal.js'
import { normalizeJsonPath } from './jsonpath.js'

/**
 * parseRule 词法流水线（纯词法：字符串 → ParsedRule AST，零 IO）。切分次序（钉死）：② 剥 `##` 替换尾
 * （含 OnlyOne `###`，只在受保护区之外切）→ ③ 剥链首 `-` 反序前缀（③b 列表用途的 `+` 链首）→ ① 剩余仍以
 * `:` 开头即 AllInOne 整链 → ④ 分支切分（|| / && / %%，混用抛错）→ ⑤⑥ 段切分与识别（globalIndex 连续编号）。
 * 支文本在受保护区之外含 `{{…}}` / `@get:{…}` → 翻成**模板态**（文本段按字面、`@` 不切段）。
 */

// default 段白名单（选择段 + 取值段）；之外的串先过隐式 CSS 回落 isImplicitCss——只有无选择器特征的
// 未知串（`nonsense:x`）才在解析期 UnsupportedRuleError，不留给 eval 兜底。
const KNOWN_MODES = new Set([
  'text', 'textAll', 'ownText', 'html', 'all', 'href', 'src', 'content', 'textNodes',
  'class', 'id', 'tag', 'child', 'children',
])

const COMBINATOR_TOKENS = ['||', '&&', '%%'] as const
type CombToken = (typeof COMBINATOR_TOKENS)[number]
const COMBINATOR_MAP: Record<CombToken, ParsedRule['combinator']> = {
  '||': 'first', '&&': 'and', '%%': 'zip',
}

/** 解析期共享状态：facet 用于错误面，counter 是全规则连续段号，usage 决定链尾未知词语义，
 *  template 标记当前分支是否模板态（受保护区之外含 `{{…}}`/`@get:{…}`）。 */
interface ParseCtx { facet: Facet; counter: number; usage: RuleUsage; template: boolean }

export function parseRule(
  rule: string,
  facet: Facet = 'rule',
  usage: RuleUsage = 'list',
  mode?: 'json',
): ParsedRule {
  // ② 剥 ## 替换尾（含 OnlyOne ###）——文法口 parseTails 单点
  const { chain, replaces, onlyOne } = parseTails(rule)

  // ③/③b 链首前缀（`-` 反序、list 用途的 `+` 列表入口），剥除与形态两判同住 grammar.ts。`+` 不剥则落成
  // CSS/属性段 ⇒ 恒 Miss ⇒ 列表与目录一条都不出；只在 list 用途剥，不扩大豁免。
  const { rest, reverse } = stripChainPrefixes(chain, usage)

  // ① 剥完替换尾与反序前缀后仍以 : 开头 → 整链一个 allinone 段
  if (rest.startsWith(':')) {
    const segment: Segment = { kind: 'allinone', pattern: rest.slice(1), flags: '' }
    return {
      branches: [{ segments: [segment], raws: [rest] }],
      combinator: 'first', reverse, replaces, onlyOne, usage,
    }
  }

  // 独立净化形态（## 开头）或剥空：branches 为空，求值时对 all 结果替换
  if (rest === '') {
    return { branches: [], combinator: 'first', reverse, replaces, onlyOne, usage }
  }

  // ④ 分支切分 + 混用检测（切分跳过 JS 段与 `{{…}}` 模板区——其中的 ||/&&/%% 是代码/表达式）
  const parts = splitTop(rest)
  const seen = new Set(parts.slice(1).map(p => p.comb))
  if (seen.size > 1) {
    throw new UnsupportedRuleError('一条规则混用了多个连接符（|| / && / %%）', { facet, segmentIndex: 0, segmentRaw: rule })
  }
  const combinator: ParsedRule['combinator'] =
    seen.size === 1 ? COMBINATOR_MAP[[...seen][0] as CombToken] : 'first'

  // ⑤⑥ 段切分与识别。**空白分支照吞掉**：切分不过滤空串，`A&&&&B` 产出 `["A","","B"]`，而空规则取值是
  // 空列表、合并时自然不贡献——等价于丢分支。全空与「剥空」同路：零分支。
  const ctx: ParseCtx = { facet, counter: 0, usage, template: false }
  const branches = parts
    .map(p => (mode === 'json' ? parseJsonBranch(p.text) : parseBranch(p.text, ctx)))
    .filter((b): b is Branch => b !== null)
  return { branches, combinator, reverse, replaces, onlyOne, usage }
}

/** JSON 模式分支：整支就是一条 JSONPath，不再按选择器/段语法切分。显式 `json:` 前缀在默认解析里
 *  已由 classifySegment 剥掉；这里再剥一次是为 `parseRule(...,'json')` 的直接调用方。 */
function parseJsonBranch(text: string): Branch | null {
  const raw = text.trim().replace(/^@?json:/i, '')
  if (raw === '') return null
  return { segments: [{ kind: 'jsonpath', path: normalizeJsonPath(raw) }], raws: [text] }
}

// ── ④ 分支切分 ─────────────────────────────────────────────────────────

interface TopPart { text: string; comb: CombToken | null }

/** 按 || / && / %% 从左到右切分（算符不嵌套）。三种受保护区整体跳过，区内的算符是代码/表达式而
 *  不是连接符：JS 段、`{{…}}` 模板区、`@put:{…}` 值区（探测住 grammar.ts，此处只消费）。 */
function splitTop(s: string): TopPart[] {
  const parts: TopPart[] = []
  let start = 0
  let pending: CombToken | null = null
  let depth = 0
  let quote = ''
  let i = 0
  while (i < s.length) {
    const jsEnd = jsRegionEnd(s, i)
    if (jsEnd !== null) { i = jsEnd; continue }
    // `@put:{…}` 整体跳过：值里的算符是值内规则文本。splitTop 与 splitElements 都必须先认
    // putRegionEnd，否则 `@put:{l:"[a]@content||[b]@content"}` 会被撕开。
    const putEnd = putRegionEnd(s, i)
    if (putEnd !== null) { i = putEnd; continue }
    const brace = braceRegion(s, i)
    if (brace !== null) { i = brace.end; continue }
    const ch = s.charAt(i)
    if (quote !== '') {
      if (ch === '\\' && i + 1 < s.length) { i += 2; continue }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      i++
      continue
    }
    if (ch === '[' || ch === '(') {
      depth++
      i++
      continue
    }
    if (ch === ']' || ch === ')') {
      if (depth > 0) depth--
      i++
      continue
    }
    if (depth === 0) {
      const tok = COMBINATOR_TOKENS.find(t => s.startsWith(t, i))
      if (tok) {
        parts.push({ text: s.slice(start, i), comb: pending })
        pending = tok
        i += tok.length
        start = i
        continue
      }
    }
    i++
  }
  parts.push({ text: s.slice(start), comb: pending })
  return parts
}

/** 受保护区掩码：`<js>…</js>` 块、`{{…}}` 区、`@put:{…}` 值区各替换为等长空格。判「支里有没有 `$n`」之前必须
 *  先把这三区摘出去（矩阵 `a-js-region-protected`）：脚本里的 `'$1'` 是正则反向引用、值内规则自己的 `$1`
 *  属于替换尾——都不该把整支判成行组模板。js 区用 `jsRegionEnd`（含 `@js:` 吃到串尾），比 `parseTails`
 *  只认块形态宽——那里的 `##` 已被规则级切掉、只剩块形态的会走到这里，两处判据各自对着自己的上游顺序。 */
function maskRegions(s: string): string {
  let out = ''
  let i = 0
  while (i < s.length) {
    const jsEnd = jsRegionEnd(s, i)
    if (jsEnd !== null) { out += ' '.repeat(jsEnd - i); i = jsEnd; continue }
    const putEnd = putRegionEnd(s, i)
    if (putEnd !== null) { out += ' '.repeat(putEnd - i); i = putEnd; continue }
    const brace = braceRegion(s, i)
    if (brace !== null) { out += ' '.repeat(brace.end - i); i = brace.end; continue }
    out += s.charAt(i)
    i++
  }
  return out
}

/** 模板态标记（`@get:{…}` 与 `{{…}}`） */
const TEMPLATE_MARK = /@get:\{|{{/

// ── ⑤⑥ 段切分与识别 ───────────────────────────────────────────────────

/** 按 @ 切分分支段：单个 @ 是段边界；连续 @@ 是字面 @；首个空串跳过。XPath 主导规则（//、.//、/、@XPath:）：
 *  谓词里的 `[@id]` 与斜杠属性步 `/@href` 不是段边界，但**裸 @ 终端**（`//div[1]@html`）是下一级规则。 */
const XPATH_HEAD = /^(@xpath:|\/\/|\.\/\/|\/)/i

function splitElements(s: string, template = false): string[] {
  const out: string[] = []
  let cur = ''
  // 括号/引号深度：XPath 主导链里 `[@id="x"]` 的 @ 是选择器的一部分，不是段界——先把平衡组整体拉出，
  // @ 才在深度 0 处成为段界。
  let depth = 0
  let quote = ''
  let xpathPending = XPATH_HEAD.test(s)
  let i = 0
  while (i < s.length) {
    // JS 区域整体跳过：<js>…</js> 块内与 @js: 链尾段内的 @ 是 JS 代码，不是段界。`<js>` 可出现在任意位置
    // （`text<js>…</js>` 无 @ 直接衔接的形态）：块起始即隐式段界，块结束若紧跟内容（非 @）同样断段。
    const jsEnd = jsRegionEnd(s, i)
    if (jsEnd !== null) {
      // 模板态下 `@` 是字面字符（不切段），行尾的 `@` 属于 js 标记——剥掉再收；块后推送条件在模板态恒成立
      if (template && cur.endsWith('@')) cur = cur.slice(0, -1)
      if (cur !== '') out.push(cur)
      cur = s.slice(i, jsEnd)
      i = jsEnd
      if (template || (i < s.length && s[i] !== '@')) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    // `@put:{…}` 整体是一段：体内 `@` 是值里的选择器/终端，不是段界（grammar.putRegionEnd）
    const putEnd = putRegionEnd(s, i)
    if (putEnd !== null) {
      if (template && cur.endsWith('@')) cur = cur.slice(0, -1)
      if (cur !== '') out.push(cur)
      cur = s.slice(i, putEnd)
      i = putEnd
      if (template || (i < s.length && s[i] !== '@')) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    // `{{…}}` 模板区整体留在当前段：区内的 `@`（`{{@@h1@text}}`）不是段界——插值先于任何 `@` 切分。
    const brace = braceRegion(s, i)
    if (brace !== null) {
      cur += s.slice(i, brace.end)
      i = brace.end
      continue
    }
    if (s[i] === '@') {
      // 模板态：`@` 是字面字符（插值先于一切切分；`@get:` 等插值点在字面段内部由 splitLiteral 认）
      if (template) { cur += s.charAt(i); i++; continue }
      if (depth > 0 || quote !== '') { cur += s.charAt(i); i++; continue }
      if (s[i + 1] === '@') { cur += '@'; i += 2; continue }
      // 吃掉两个 @：只进一位会让第二个 @ 变成段界，于是 `@@css:.x`（「`@@<rule>` 强制按 Default 处理」形态）
      // 被切成 ['@', 'css:.x'] 两段，第一段认不出就抛错——链首形态必炸。
      if (xpathPending && !(i > 0 && s[i - 1] !== '/')) {
        cur += s.charAt(i) // 谓词 @class / 属性步 /@href：字面保留
        i++
        continue
      }
      out.push(cur)
      cur = ''
      xpathPending = false
      i++
    } else {
      const ch = s.charAt(i)
      if (quote !== '') { if (ch === quote) quote = '' }
      else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '[' || ch === '(') depth++
      else if (ch === ']' || ch === ')') depth--
      cur += ch
      i++
    }
  }
  out.push(cur)
  return out.filter((el) => el.trim() !== '')
}

function parseBranch(text: string, ctx: ParseCtx): Branch | null {
  // AllInOne 行模板（矩阵 a-allinone-group-zero）：支文本里出现 `$\d{1,2}` → 整支是行组引用模板，值由求值层
  // 用当前行绑定。判在切段之前；受保护区豁免见 maskRegions。判定只看支文本形状、不看规则是否出自 AllInOne。
  // 掩码只把区内字符换成空格、**不会造出标记**，故可先用原文廉价测一遍、命中才掩（掩码是 O(n) 串构造）。
  const hasMark = GROUP_TOKEN.test(text) || TEMPLATE_MARK.test(text)
  const marked = hasMark ? maskRegions(text) : text
  if (hasMark && GROUP_TOKEN.test(marked)) {
    const raw = text.trim()
    return { segments: [{ kind: 'regexRow', raw }], raws: [text] }
  }
  // 模板态（在此翻面）：受保护区**之外**出现 `{{…}}` 或 `@get:{…}` 时文本段按字面、`@` 不是段界
  // ——先做插值再谈切分。只看掩码后：js 块里的 `{{baseUrl}}` 从不触发翻转。
  ctx.template = hasMark && TEMPLATE_MARK.test(marked)
  const els = splitElements(text, ctx.template)
  if (els.length === 0) return null
  // `@put` 是不产出新值的副作用段，其前一个非 `@put` 段才是真正的取值链尾（如 `name@put:{nid:nid}`）。
  // `lastValueIdx` 再跳过尾随 `js:` / `<js>` 后处理段，供 `@onclick@js:...` 等「脚本前属性终端」识别。
  let lastNonPutIdx = -1
  let lastValueIdx = -1
  for (let idx = 0; idx < els.length; idx++) {
    const rawEl = els[idx]?.trim() ?? ''
    const normalizedEl = rawEl.startsWith('@') ? rawEl.slice(1) : rawEl
    if (!/^put:/i.test(normalizedEl)) {
      lastNonPutIdx = idx
      if (!/^(?:js:|<js>)/i.test(normalizedEl)) lastValueIdx = idx
    }
  }
  const segments: Segment[] = []
  const raws: string[] = []
  for (const [i, el] of els.entries()) {
    const isLast = i === lastNonPutIdx
    const isBeforeJs = i === lastValueIdx && !isLast

    // 链尾没有「(jsCode) 表达式形态」这一切法——`/` 开头整条就是 XPath（`/text()` 原样进求值），切分遇到
    // `(` 是整体跳过平衡组而不是切分点；切成 `/text`+`()` 后脚本编译会炸。
    const seg = classifySegment(el, ctx, isLast, isBeforeJs)
    segments.push(seg)
    raws.push(el)
    ctx.counter++
  }
  return { segments, raws }
}

/** `!` 排除语法切分（! 是排除，序号用 : 隔开，0 是第 1 个，-1 最后一个）。只对选择段（css/default）
 *  合法；js 段代码里的 `!0`（布尔取反）在前缀识别时已先行返回。 */
const EXCLUDE_RE = /^(.+?)!(-?\d+(?::-?\d+)*)$/

function splitExclude(el: string): { base: string; exclude: number[] | undefined } {
  const m = EXCLUDE_RE.exec(el)
  if (m === null) return { base: el, exclude: undefined }
  const base = m[1]
  const indexText = m[2]
  if (base === undefined || indexText === undefined) return { base: el, exclude: undefined }
  return { base, exclude: indexText.split(':').map(Number) }
}

function classifySegment(el: string, ctx: ParseCtx, isLast: boolean, isBeforeJs = false): Segment {
  /** 段内前后空白修剪（`<js>…</js>\n$.[*]` 的段间换行不 trim 会让 `.` 开头判定全失效）；raws 仍记原文 */
  let raw = el.trim()
  if (raw.startsWith('@')) raw = raw.slice(1) // @@ 显式声明形态：剥一个 @

  const low = raw.toLowerCase()
  if (low.startsWith('css:')) {
    const { base, exclude } = splitExclude(raw.slice(4))
    return exclude === undefined ? { kind: 'css', selector: base } : { kind: 'css', selector: base, exclude }
  }
  if (low.startsWith('json:')) return { kind: 'jsonpath', path: normalizeJsonPath(raw.slice(5)) }
  if (raw.startsWith('$')) return { kind: 'jsonpath', path: raw }
  // XPath（形态判定单点 grammar.isXPathForm：`@xpath:`/`xpath:` 前缀，或 `//`/`.//`/`/` 开头且无
  // 插值区）。`/` 开头但含插值区（`{{…}}` / `{$.…}`）→ 是 URL 模板不是 XPath：插值优先于前缀判定，
  // 落到下方 isLiteralForm 成为字面段。
  if (isXPathForm(raw)) {
    return { kind: 'xpath', path: raw.replace(/^@?xpath:/i, '') }
  }
  if (low.startsWith('js:')) return { kind: 'js', code: raw.slice(3), form: 'at-js' }
  if (low.startsWith('put:')) return { kind: 'put', pairsRaw: raw.slice(4) }
  if (low.startsWith('get:')) {
    const name = raw.slice(4).trim().replace(/^\{(.*)\}$/, '$1').trim()
    return { kind: 'getvar', name }
  }
  if (low.startsWith('<js>')) {
    if (!raw.toLowerCase().endsWith('</js>')) {
      throw new UnsupportedRuleError('内联 js 段缺少 </js> 结束标记', { facet: ctx.facet, segmentIndex: ctx.counter, segmentRaw: el })
    }
    return { kind: 'js', code: raw.slice(4, -5), form: 'inline' }
  }
  // 模板字面段（URL 模板 / {{…}} 插值 / {$.path} 内嵌）——识别判据单点在 engine/literal.ts
  if (isLiteralForm(raw)) return { kind: 'literal', raw }
  // 隐式 JSONPath 段（如 `.[?(@.bookName)]`、`list[*]`、`data.list[?(@.ok)]`），避免被误判为隐式 CSS
  if (isImplicitJsonPath(raw)) return { kind: 'jsonpath', path: normalizeJsonPath(raw) }
  // 其余段：先切 ! 排除，再走 default 识别（含隐式 CSS 回落、属性终端）
  const { base, exclude } = splitExclude(raw)
  return classifyDefault(base, exclude, el, ctx, isLast, isBeforeJs)
}

function isImplicitJsonPath(raw: string): boolean {
  if (raw.startsWith('.[')) return true
  return /\[\*\]|\[\?\(/.test(raw)
}

const HTML_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'audio', 'b', 'base', 'bdi', 'bdo', 'blockquote', 'body',
  'br', 'button', 'canvas', 'caption', 'cite', 'code', 'col', 'colgroup', 'data', 'datalist', 'dd',
  'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'em', 'embed', 'fieldset', 'figcaption',
  'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr',
  'html', 'i', 'iframe', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li', 'link', 'main',
  'map', 'mark', 'menu', 'meta', 'meter', 'nav', 'noscript', 'object', 'ol', 'optgroup', 'option',
  'output', 'p', 'param', 'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby', 's', 'samp',
  'script', 'section', 'select', 'slot', 'small', 'source', 'span', 'strong', 'style', 'sub',
  'summary', 'sup', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time',
  'title', 'tr', 'track', 'u', 'ul', 'var', 'video', 'wbr',
])

/** 隐式 CSS 判定：`#id`/`.class` 简写、裸 tag 词、tag+属性、tag.类、tag+伪类/组合、纯属性选择器、后代/子代
 *  组合链——凡构成选择器语法的都交 css-select；仍按宁炸不猜抛错的只剩 `nonsense:x`、`nonsense span`。 */
/** CSS 标识词（cheerio 接受非 ASCII 与自造 tag 名）与「词.词」链判定：每一段都是合法 CSS 标识符
 *  ⇒ 整段可交给选择器求值。数字开头的段**不算**（那是位置索引形态）。 */
const CSS_IDENT = /^[\p{L}_][\p{L}\p{N}_-]*$/u
function isCssWordChain(name: string, sep: string): boolean {
  const parts = name.split(sep)
  return parts.length > 0 && parts.every(p => CSS_IDENT.test(p))
}

function isImplicitCss(name: string): boolean {
  if (name.startsWith('#') || name.startsWith('.')) return true
  if (/^[a-zA-Z][\w-]*(?:\[[^\]]*\])*$/.test(name)) return true
  // 纯属性选择器：[class="col-12 col-md-6"]（无前导标签）
  if (name.startsWith('[') && name.endsWith(']')) return true
  // 选择器特征字符（`ul#ncp3_ul li`、`*[href*=book/chapter]`、`li[style~=width:100%;]`）：含 #/[/>+=~ 等即
  // 按 CSS 交给 css-select 求值——解析不了在求值层如实 RuleEvalError，不在解析期误报「无法识别的段类型」
  if (name.startsWith('*')) return true
  if (/[#[\]>+~=,]/.test(name)) return true
  // tag.类 组合（li.chapter / a.list-group-item）：**兜底口径**——首词不必是合法 HTML 标签，错字 tag 与
  // 中文 tag 也整段当 CSS，零命中就是 Miss。
  if (isCssWordChain(name, '.')) return true
  const dotIdx = name.indexOf('.')
  if (dotIdx > 0) {
    const head = name.slice(0, dotIdx).toLowerCase()
    if (HTML_TAGS.has(head)) return true
  }
  // tag+伪类/空白组合（a:contains(x) / li:first-child a）：首词是合法标签名 → CSS；非标签首词
  // （nonsense:x）依旧拒绝。伪类求值失败由 css-select 在求值层如实报错。
  if (/^[a-zA-Z][\w-]*[:\s>]/.test(name)) {
    const head = /^[a-zA-Z][\w-]*/.exec(name)?.[0].toLowerCase() ?? ''
    if (HTML_TAGS.has(head)) return true
  }
  return false
}

/** 段尾位置后缀剥离（选择器段共用）：从最后一个 . 起找第一个可解析为 IndexSpec 的后缀 */
function splitIndexSuffix(raw: string): { base: string; index: IndexSpec | null } {
  for (let i = raw.length - 1; i > 0; i--) {
    if (raw[i] !== '.') continue
    const parsed = parseIndexSuffix(raw.slice(i + 1))
    if (parsed) return { base: raw.slice(0, i), index: parsed }
  }
  return { base: raw, index: null }
}

// 属性名形态（链尾未知提取指令 = HTML 属性名，如 onclick/value/_src；只在取值用途认）。
// 含 `.` 的「词.词」不在此列——由 `isCssWordChain` 兜底交 CSS。
function isAttrName(name: string): boolean {
  return /^[@a-zA-Z_][-\w:]*$/.test(name)
}

/** 方括号索引形态（`[it,it,…]` / `[!it,…]`）：`li[-1:0]`、`tag.a[!0]`。内容只认整数 / `a:b[:c]`
 *  区间 / 逗号 / `!`（含字母即不匹配——CSS 属性选择器不误伤）。v1：单条目与 `!` 整数排除收；
 *  **多条目收成并集**（去重、越界丢弃、最终按**插入序**取位，写序影响结果）。 */
const BRACKET_RE = /^(.+?)\[(!?)([-\d:\s,]+)\]$/

/** 单个方括号条目 → IndexSpec（认不出 → null，交回常规识别） */
function parseBracketEntry(e: string): IndexSpec | null {
  if (/^-?\d+$/.test(e)) return { kind: 'index', value: Number(e) }
  const sm = /^(-?\d*):(-?\d*)(?::(-?\d+))?$/.exec(e)
  if (sm === null || (sm[1] === '' && sm[2] === '')) return null
  const from = sm[1] === '' ? 0 : Number(sm[1])
  const to = sm[2] === '' ? Number.MAX_SAFE_INTEGER : Number(sm[2]) // 开放端 → applyIndex 钳到边界
  const step = sm[3] === undefined ? undefined : Number(sm[3])
  return step === undefined ? { kind: 'range', from, to } : { kind: 'range', from, to, step }
}

function splitBracketSuffix(
  raw: string,
): { base: string; index: IndexSpec | null; exclude?: number[] } | null {
  const m = BRACKET_RE.exec(raw)
  if (m === null) return null
  const base = m[1]
  const bang = m[2]
  const body = m[3]
  if (base === undefined || bang === undefined || body === undefined) return null
  const entries = body.split(',').map((s) => s.trim()).filter((s) => s !== '')
  if (entries.length === 0) return null
  if (bang === '!') {
    const nums: number[] = []
    for (const e of entries) {
      if (!/^-?\d+$/.test(e)) return null // 排除区间形态 v1 不支持 → 交回常规识别（求值层如实报错）
      nums.push(Number(e))
    }
    return { base, index: null, exclude: nums }
  }
  if (entries.length > 1) {
    const specs: IndexSpec[] = []
    for (const e of entries) {
      const spec = parseBracketEntry(e)
      if (spec === null) return null
      specs.push(spec)
    }
    return { base, index: { kind: 'multi', entries: specs } }
  }
  const only = entries[0]
  if (only === undefined) return null
  return { base, index: parseBracketEntry(only) }
}

/** `!` 排除与位置索引对同一段给出两套取位，混写没有一致语义 → 解析期点名（唯一判据，别在分支里抄第二份）。 */
function rejectIndexWithExclude(
  ctx: ParseCtx, el: string, exclude: number[] | undefined, index: IndexSpec | null,
): void {
  if (exclude === undefined || index === null) return
  throw new UnsupportedRuleError('位置索引与 ! 排除语法不并存（两语法互斥）', { facet: ctx.facet, segmentIndex: ctx.counter, segmentRaw: el })
}

/** default 段的 AST 精确形态：`exclude` 缺席时**不带**该字段（`toEqual` 口径与 `parse` 测试都按此）。 */
function defaultSegment(
  mode: string, arg: string | null, index: IndexSpec | null, exclude: number[] | undefined,
): Segment {
  return exclude === undefined
    ? { kind: 'default', mode, arg, index }
    : { kind: 'default', mode, arg, index, exclude }
}

function classifyDefault(
  raw: string, exclude: number[] | undefined, el: string, ctx: ParseCtx, isLast: boolean, isBeforeJs = false,
): Segment {
  // 方括号索引（`[a:b]`/`[!0]` 形态）优先于点号后缀：`li[-1:0]` → css `li` + range
  const bracket = splitBracketSuffix(raw)
  const target = bracket === null ? raw : bracket.base
  const bracketExclude = bracket?.exclude
  const effExclude = exclude ?? bracketExclude

  // 位置后缀：从最后一个 . 起取第一个能解析为 IndexSpec 的后缀；都不成立则整串是名称
  // （class.note.clearfix → arg 'note.clearfix'，不许在第一个 . 截断）
  const { base: rawName, index: dotIndex } = splitIndexSuffix(target)
  // 尾点号剥离：!排除 切走后 base 是 `tag.li.`——名字按 `.` 分段后逐段取用，尾部空串自然丢弃；把 `li.`
  // 整段喂给 css-select 会炸「Expected name, found .」。只剥**尾部**点号。
  const name = rawName.replace(/\.+$/, '')
  const index = bracket?.index ?? dotIndex

  const dot = name.indexOf('.')
  const mode = dot === -1 ? name : name.slice(0, dot)
  const arg = dot === -1 ? null : name.slice(dot + 1)

  if (KNOWN_MODES.has(mode)) {
    // 裸选择词做**取值终端**时按属性名读（`i svg@class` = 取 svg 的 class 属性，`a@id` 同理）：
    // 选择段本来要一个实参（`class.x`/`tag.li`），不带实参的裸词在取值链尾没有可选语义——
    // 按选择段求值只会炸「Expected name, found .」，而书源写的正是属性名。已知三词与
    // `isAttrName` 白名单外的词分两路，理由不同：前者是「词本身两义」的裁决，后者是「未知词默认属性」。
    // 带位置后缀 / `!` 排除的形态不是「裸词」（`class.0` 的 `.0` 是选择段的取位，混进属性终端只会静默换义），
    // 不在此列，走下面的原语义（选择段求值会如实报错）。
    if (
      ctx.usage === 'value' && (isLast || isBeforeJs) && arg === null && index === null && effExclude === undefined
      && (mode === 'class' || mode === 'id' || mode === 'tag')
    ) {
      return defaultSegment('attr', name, null, undefined)
    }
    rejectIndexWithExclude(ctx, el, effExclude, index)
    return defaultSegment(mode, arg, index, effExclude)
  }

  // 属性终端：**取值用途 + (链尾 | 紧邻尾随 js 段且非 HTML 标签)** 的未知提取指令 = HTML 属性名 / JSON 键名
  // （如 `bookUrl: "@onclick@js:..."`、`bookId@js:...`）；已知 HTML 标签（如 `a@js:result.attr(...)`）仍交 CSS。
  if (
    ctx.usage === 'value'
    && isAttrName(name)
    && (isLast || (isBeforeJs && !HTML_TAGS.has(name.toLowerCase())))
  ) {
    rejectIndexWithExclude(ctx, el, effExclude, index)
    return defaultSegment('attr', name, index, effExclude)
  }

  // 隐式 CSS 回落（简写形态：#page/.txt-list/li/a/div[itemscope] 都是选择器）。位置后缀随 css 段带走
  // （`a.0` = 选择 a 再取第 0 个）——不要把后缀并进选择器：`a.0` 会被当成 class 选择 → 恒零命中 →
  // 首条书名为空。无索引时不带 index 字段（AST 精确形态，toEqual 口径）。
  if (isImplicitCss(name)) {
    rejectIndexWithExclude(ctx, el, effExclude, index)
    const seg: Segment = { kind: 'css', selector: name }
    if (effExclude !== undefined) seg.exclude = effExclude
    if (index !== null) seg.index = index
    return seg
  }

  // 模板态：白名单之外的段是**字面文本**，原样拼进结果（`最近更新：@get:{time}` 的 `最近更新：`），
  // 不做选择器求值
  if (ctx.template) return { kind: 'literal', raw: el.trim() }
  // 纯索引段（`kind: "0"` 这类）**未实现**：裸索引＝根的子元素再取索引，但本仓的 `children` 在根上下文
  // 上已与之分叉（见矩阵 `a-bare-index-segment`）——不把映射接在可疑基座上，先修 `children` 再放行。
  // 白名单之外、又不构成选择器形态（含空格/非法字符）→ 解析期抛（宁炸不猜）
  throw new UnsupportedRuleError('无法识别的段类型（default 段白名单之外）', { facet: ctx.facet, segmentIndex: ctx.counter, segmentRaw: el })
}

/** 位置后缀解析：`all` | 整数（含负） | 冒号分隔的**索引列表**（`0:2` = 第0与第2个）。集合口径：
 *  对 `.`/`:`/`!` 一律「取下一个数字进集合」，冒号不是区间运算符——不要读成半开切片（`.0:2` 正确
 *  口径出 A、C；读成 [0,1) 出 A、B），那样 `-1:10:2` 这类合法写法也会被当选择器炸掉。 */
function parseIndexSuffix(suffix: string): IndexSpec | null {
  if (suffix === 'all') return { kind: 'all' }
  if (/^-?\d+$/.test(suffix)) return { kind: 'index', value: Number(suffix) }
  const nums = suffix.split(':')
  if (nums.length > 1 && nums.every((n) => /^-?\d+$/.test(n))) {
    return { kind: 'multi', entries: nums.map((n) => ({ kind: 'index', value: Number(n) })) }
  }
  return null
}

/**
 * 这条规则是否**只设变量**（全链只有 `@put` 段，没有任何取值段）。`@put:{…}` 在切分之前就被整体
 * 剥掉，剥完为空 ⇒ 取不到新根，于是「纯 @put 的 init」= 只设变量、不换根；当「零命中」报错就是拿
 * 合法形状冒充规则失效（现量与名单只登记在矩阵 `c-rule-book-info-init`，注释不带数）。
 */
export function isPutOnlyRule(rule: string, facet: Facet = 'rule'): boolean {
  const parsed = parseRule(rule, facet)
  return parsed.branches.length > 0
    && parsed.branches.every((b) => b.segments.length > 0 && b.segments.every((s) => s.kind === 'put'))
}
