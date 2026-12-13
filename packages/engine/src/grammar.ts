import type { ReplaceStep } from './types.js'
import { pairTailSlices } from './rule-lexeme.js'

/**
 * 规则文法：同一文法的构词与解析同属一处——normalize 的构词、template 的变量词法、literal 与编译入口的
 * 解析都从这里取；改文法时只改这一处，避免「拼出来的」与「认的」分叉。本 module 持有：`##` 尾
 * （parseTails / appendTail）、Native 隐式终端构词（withImplicitText）、URL 模板 JS 形态判定（isJsForm）、
 * `{{…}}` 变量词法（splitVarExpr）与链首前缀的形态两判（hasListEntryMarker / hasExplicitValueHead）。
 * 构词期越界不进求值期：appendTail 用 parseTails 回读比对，误伤当场返回 warning，不产出求值期谜之结果。
 */

export interface ParsedTails {
  chain: string
  replaces: ReplaceStep[]
  onlyOne: boolean
}

/**
 * 解析口：剥 `##` 替换尾（OnlyOne `###` 先记标志再剥尾部一个 #）→ 链体 + 两两配对的替换步；
 * 奇数残项非空按「只有 pattern、替换为空串」收编。替换尾切分的唯一实现（编译入口第一步即经它），
 * 构词侧 round-trip 自校验对照的也是它；**配对**本身由 `rule-lexeme.ts` 的 `pairTailSlices` 收单点。
 */
/**
 * 受保护区扫描的单点：`<js>…</js>` 块 / `@put:{…}` 值区 / `{{…}}` 区。
 * `parseTails`、`splitRulePieces` 与前端 parser 的 `##` 扫描共用这一处，别在调用点各跳一遍。
 */
export interface ProtectedRegionEnd {
  end: number
  /** 块形态的 `<js>…</js>`（片界切分要单独处理它的两端）。 */
  js: boolean
}

export function protectedRegionEnd(text: string, at: number): ProtectedRegionEnd | null {
  const jsEnd = jsBlockEnd(text, at)
  if (jsEnd !== null) return { end: jsEnd, js: true }
  const putEnd = putRegionEnd(text, at)
  if (putEnd !== null) return { end: putEnd, js: false }
  const brace = braceRegion(text, at)
  if (brace !== null) return { end: brace.end, js: false }
  return null
}

export function parseTails(rule: string): ParsedTails {
  const trimmed = rule.trim()
  const onlyOne = trimmed.endsWith('###')
  const s = onlyOne ? trimmed.slice(0, -1) : trimmed
  // `##` 切分跳过受保护区：`<js>…</js>` 块内的 `##` 是 JS 文本/正则净化串，`{{…}}` 区内的 `##` 属于
  // 插值表达式，`@put:{…}` 值区内的 `##` 属于值内规则文本。只跳块形态（jsBlockEnd）：
  // `@js:code##re##rep` 的 `##` 仍按替换尾切——替换尾是链顶层的尾。
  let chain = s
  let cut = false
  const restSegs: string[] = []
  let start = 0
  let scan = 0
  while (scan < s.length) {
    const region = protectedRegionEnd(s, scan)
    if (region !== null) {
      scan = region.end
      continue
    }
    if (s.startsWith('##', scan)) {
      const body = s.slice(start, scan)
      if (cut) restSegs.push(body)
      else {
        chain = body
        cut = true
      }
      scan += 2
      start = scan
      continue
    }
    scan++
  }
  // 收尾段：出现过切点就进替换尾，否则整串就是链体
  const tail = s.slice(start)
  if (cut) restSegs.push(tail)
  else chain = tail
  // 两两配对收进唯一的配对实现（奇数残项空串不产出），本口只负责切分与链体/OnlyOne 判定
  const replaces = pairTailSlices(restSegs)
  return { chain, replaces, onlyOne }
}

export interface RulePieces {
  /** 片文本（按序、无损拼接回 `rule.trim()` 去掉尾部 `###` 三个 `#` 后的串）。 */
  pieces: string[]
  /** 整串尾部的 `###` 标志（不落进任何片文本）。 */
  onlyOne: boolean
}

/**
 * 片级尾的切分：**片边界 = 「第一个 `##` 之后出现的 JS 区」的两端**——`<js>…</js>` 块另成一片
 * （起点与 `</js>` 终点各断一次）、`@js:` 段从它的起点成片、片尾到下一顶层 `##` 或串尾；js 片之后的
 * 文本另起一片、以 js 片的结果做种子。无此形态恒一片。片 = 段序列 + 该片自己的替换尾——JS 区不再被
 * 规则级 `##` 尾吞进 pattern（矩阵 `a-js-block-after-tail`），而是独立一站、在它之前的替换尾先于它求值。
 *
 * 扫描与 `parseTails` 同序：先判尾部 `###`（先记标志、把尾部 `#` 排除出扫描串再切），再在受保护区之外
 * 切 `##`；`<js>` / `@put:{…}` / `{{…}}` 区内不切。片文本含前导 `@`（`@js:` 形态），由各片自己的
 * `parseTails` 再切尾——切分本口只按片边界断串，不改尾配对。
 *
 * 为什么 JS 区在首个 `##` **之前**不成片：那时它还在链体里，属段序列（`a<js>x</js>##p` 的 js 是链段、
 * 尾仍是根级尾）。`@js:` 的代码文本吃到下一顶层 `##` 或串尾（`##` 在 `@js:` 形态下仍是规则级尾，
 * ADR-0151），这段跳过保证代码里的 `<js>` 字面不被当片边界。
 */
export function splitRulePieces(rule: string): RulePieces {
  const trimmed = rule.trim()
  const onlyOne = trimmed.endsWith('###')
  const s = onlyOne ? trimmed.slice(0, -3) : trimmed
  const cuts: number[] = []
  const cutAt = (at: number): void => {
    if (at <= 0 || at >= s.length) return
    const last = cuts[cuts.length - 1]
    if (last === at) return
    cuts.push(at)
  }
  let seenTail = false
  let i = 0
  while (i < s.length) {
    const region = protectedRegionEnd(s, i)
    if (region !== null) {
      if (region.js && seenTail) {
        cutAt(i) // js 片起点
        cutAt(region.end) // js 片终点：其后文本另起一片、以 js 结果为种子
      }
      i = region.end
      continue
    }
    if (s.startsWith('##', i)) {
      seenTail = true
      i += 2
      continue
    }
    // `@js:` 段起点（`@` 是段界；`@@` 是字面 @，不是段界）
    if (seenTail && s.charAt(i) === '@' && (i === 0 || s.charAt(i - 1) !== '@') && startsWithAt(s, 'js:', i + 1)) {
      cutAt(i)
      // 代码文本吃到下一顶层 `##` 或串尾：区内 `<js>` / `{{…}}` 是 JS 文本，`##` 仍按规则级尾切。
      // 片尾定位用裸 `indexOf('##')`、不跳 `{{…}}` / `@put:{…}` 区——与 `parseTails` 的护区扫描是刻意
      // 不同步：`@js:` 代码段里的 `##` 一律是规则级尾（ADR-0151 的同一裸切口径），护区判据只服务
      // `parseTails` 对替换尾/链体的扫描；护区内含 `##` 的 `@js:` 代码不构成合法规则语义，本口不为它
      // 保留第二套片界读法。
      const nextTail = s.indexOf('##', i + 2)
      const end = nextTail === -1 ? s.length : nextTail
      cutAt(end) // 该片终点：## 起的尾巴另起一片（空链 + 尾），作用于 js 结果
      i = end
      continue
    }
    i++
  }
  if (cuts.length === 0) return { pieces: [s], onlyOne }
  const pieces: string[] = []
  let start = 0
  for (const cut of cuts) {
    pieces.push(s.slice(start, cut))
    start = cut
  }
  pieces.push(s.slice(start))
  return { pieces, onlyOne }
}

export interface TailResult {
  rule: string
  /** 构词期越界（粘连/OnlyOne 误伤等）→ 原 rule 不动 + 文案；调用方进 normalize warnings */
  warning: string | null
}

/**
 * 构词口：追加一个 `##pattern##replacement` 替换尾（净化语义的唯一拼串点）。round-trip 自校验：
 * 拼串后用 parseTails 回读，与「原解析 + 新增一步」逐字段比对；不等即构词越界（pattern 含 `##`、
 * 与分隔符粘连、OnlyOne 误伤等），当场拒绝并给 warning——宁可少一步净化，不产出求值期谜之结果。
 */
export function appendTail(rule: string, pattern: string, replacement: string): TailResult {
  const composed = `${rule}##${pattern}##${replacement}`
  const base = parseTails(rule)
  const back = parseTails(composed)
  const want = [...base.replaces, { pattern, flags: '', replacement }]
  const same =
    back.chain === base.chain &&
    back.onlyOne === base.onlyOne &&
    back.replaces.length === want.length &&
    back.replaces.every((r, i) => {
      const intended = want[i]
      return intended !== undefined && r.pattern === intended.pattern && r.replacement === intended.replacement
    })
  if (!same) {
    return {
      rule,
      warning:
        `净化尾构词越界：pattern「${pattern}」/replacement「${replacement}」与「##」文法粘连，` +
        `回程解析（${back.replaces.map((r) => `${r.pattern}→${r.replacement}`).join('、')}）≠ 构词意图——该尾已跳过`,
    }
  }
  return { rule: composed, warning: null }
}

/**
 * JS 段区域探测（构词与解析**共用**）：构词侧切 `||`、解析侧跳段都必须用这一份，否则 JS 体内的 `||`
 * 会被当连接符撕开。返回区域结束位置（不含）；不在 JS 段起点 → null。
 * `<js>…</js>` 块整体是一个段（任意位置可起块）；`js:`（链首或段界 @ 后）只能是末段 → 吃到链尾。
 */
export function jsBlockEnd(s: string, i: number): number | null {
  if (!startsWithAt(s, '<js>', i)) return null
  for (let j = i + 4; j + 5 <= s.length; j++) if (startsWithAt(s, '</js>', j)) return j + 5
  return null
}

/** 正则字面量判据的前缀词：这些词之后出现 `/` 是正则起点，不是除号。 */
const REGEX_PREFIX_WORDS: ReadonlySet<string> = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

/**
 * js 源码里**顶层** `##` 的切分（`<js>…</js>` 块替换尾的唯一实现）：返回 `[代码, ...替换段]`，无顶层 `##`
 * 时只有一段。消费点在求值层（`evaluator.ts` 的 js 段）——规则级 `##` 尾仍由 `parseTails` 先切，且只保护
 * `<js>…</js>` / `{{…}}` / `@put:{…}` 三类区：`@js:` 内联段的 `##` 在解析期就被当规则级替换尾（见行
 * `a-js-inline-replace-tail`）。同形字符串里的 `##` 在 `@js:` 形态下仍会被截断，本函数管不到。
 *
 * 为什么要词法扫描而不是 `code.split('##')`：`##` 在 JS 里是合法字符串/模板/正则/注释内容——源脚本拿
 * `java.getString("@css:a@text##甲##X")` 把**子规则**作为字符串交给宿主求值时，按裸 `##` 切会把代码
 * 从字符串中间截断（表现是「Invalid or unexpected token」或更坏的静默半截求值）。
 *
 * 跳过四类词法区：单引号串、双引号串、模板字面量（含 `${…}` 里的嵌套代码）、行注释与块注释；
 * 正则字面量按「前一个有效字符处于表达式位置」的近似判据识别（`(`/`,`/`=`/`:`/`[`/`!`/`&`/`|`/`?`/
 * `{`/`}`/`;` 之后，或 `return`/`typeof` 一类关键字之后）。近似失败的两个方向都以**编译期失败**显形、
 * 不静默换值：把除号误当正则起点会多扫（同行替换尾被并进正则扫描），把正则误当除号则照旧在模式内切。
 */
export function splitJsReplaceTail(code: string): string[] {
  type Frame = { t: 'code'; braces: number } | { t: 'template' }
  const out: string[] = []
  const n = code.length
  const stack: Frame[] = [{ t: 'code', braces: 0 }]
  let start = 0
  let i = 0
  // 正则/除号判别用的「上一个有效字符」与「上一个词」（return / typeof 一类前缀）
  let lastSig = ''
  let lastWord = ''
  const regexAllowedAfter = (): boolean => {
    if (lastSig === '') return true
    if ('(,=:[!&|?{};+-*%<>~^'.includes(lastSig)) return true
    return REGEX_PREFIX_WORDS.has(lastWord)
  }
  const mark = (c: string, at: number): void => {
    if (/\s/.test(c)) return
    lastSig = c
    if (!/[A-Za-z0-9_$]/.test(c)) {
      lastWord = ''
      return
    }
    let j = at
    while (j >= 0 && /[A-Za-z0-9_$]/.test(code[j] ?? '')) j--
    lastWord = code.slice(j + 1, at + 1)
  }
  while (i < n) {
    const top = stack[stack.length - 1]
    if (top === undefined) break
    const c = code[i] ?? ''
    if (top.t === 'template') {
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '`') {
        stack.pop()
        i++
        lastSig = 'x'
        lastWord = ''
        continue
      }
      if (c === '$' && code[i + 1] === '{') {
        stack.push({ t: 'code', braces: 0 })
        i += 2
        continue
      }
      i++
      continue
    }
    if (c === '\\') {
      i += 2
      continue
    }
    // 单/双引号串：整段跳过（内容里的 ## 是数据，不是替换尾）
    if (c === "'" || c === '"') {
      const quote = c
      i++
      while (i < n) {
        const ch = code[i]
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) {
          i++
          break
        }
        i++
      }
      lastSig = 'x'
      lastWord = ''
      continue
    }
    if (c === '`') {
      stack.push({ t: 'template' })
      i++
      continue
    }
    // 注释：整段跳过（注释里的 ## 不是替换尾）
    if (c === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++
      continue
    }
    if (c === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2)
      i = close === -1 ? n : close + 2
      continue
    }
    // 正则字面量：整段跳过（模式文本里的 ## 是数据）
    if (c === '/' && regexAllowedAfter()) {
      i++
      let inClass = false
      while (i < n) {
        const ch = code[i]
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === '[') inClass = true
        else if (ch === ']') inClass = false
        else if (ch === '/' && !inClass) {
          i++
          break
        } else if (ch === '\n') break
        i++
      }
      while (i < n && /[a-z]/i.test(code[i] ?? '')) i++
      lastSig = 'x'
      lastWord = ''
      continue
    }
    if (c === '#' && code[i + 1] === '#') {
      out.push(code.slice(start, i))
      i += 2
      start = i
      lastSig = '#'
      lastWord = ''
      continue
    }
    // 花括号只用于认出模板插值 `${…}` 的收尾：栈深 1 的顶层花括号不参与配对
    if (c === '{') top.braces++
    else if (c === '}') {
      if (top.braces > 0) top.braces--
      else if (stack.length > 1) stack.pop()
    }
    mark(c, i)
    i++
  }
  out.push(code.slice(start))
  return out
}

export function jsRegionEnd(s: string, i: number): number | null {
  // 前缀比对只看定宽窗口（大小写不敏感），不做整串拷贝——本函数被前端的组合/段扫描与 hasJsRegion
  // 按位调用，整串 toLowerCase 是 O(n²) 之源。
  if (startsWithAt(s, '<js>', i)) return jsBlockEnd(s, i)
  // 段首判定：链首，或前一字符是段界 @（@@ 是字面 @，不起段）
  const atSegStart = i === 0 || (s[i - 1] === '@' && s[i - 2] !== '@')
  if (atSegStart && startsWithAt(s, 'js:', i)) return s.length
  return null
}

/** 定宽窗口的大小写不敏感前缀比对（jsRegionEnd 专用） */
function startsWithAt(s: string, prefix: string, i: number): boolean {
  if (i + prefix.length > s.length) return false
  for (let k = 0; k < prefix.length; k++) {
    const a = s.charCodeAt(i + k)
    const b = prefix.charCodeAt(k)
    if (a === b || (a >= 65 && a <= 90 && a + 32 === b)) continue
    return false
  }
  return true
}

/**
 * `@put:{…}` 区域终点（`@put:{…}` 在任何切分之前先剥离，所以体内 `@` 不是段界；让段扫描进到
 * 体内会把值撕成段、解析期当场抛错）。吃到第一个 `}` 为止：不嵌套，值里带 `}` 的规则本就不合法。
 * 只在段首成立（链首或前一字符是段界 `@`；`@@` 是字面 @）。
 */
export function putRegionEnd(s: string, i: number): number | null {
  if (s[i] !== 'p' && s[i] !== 'P') return null
  const atSegStart = i === 0 || (s[i - 1] === '@' && s[i - 2] !== '@')
  if (!atSegStart) return null
  const rest = s.slice(i)
  if (!/^put:/i.test(rest)) return null
  const open = rest.indexOf('{')
  if (open === -1) return null
  const close = rest.indexOf('}', open)
  return close === -1 ? null : i + close + 1
}

/** `{{…}}` 模板区（插值发生在任何 `@` 切分**之前**，故区内的 `@` 不是段界）。返回内容终点（`{{$.x}}`
 *  的表达式是 `$.x`）与整区终点；未闭合 → null（调用方按字面处理，不猜）。引号内的花括号不计深。
 *  **唯一一份花括号扫描**：`literal.splitLiteral` 与前端的段扫描都从这里取。 */
export interface BraceRegion {
  contentEnd: number
  end: number
}

export function braceRegion(s: string, i: number): BraceRegion | null {
  if (!s.startsWith('{{', i)) return null
  let depth = 2
  let j = i + 2
  let quote: string | null = null
  let contentEnd = -1
  while (j < s.length) {
    const ch = s[j]
    if (quote !== null) {
      if (ch === '\\') {
        j += 2
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      if (depth === 2) contentEnd = j
      depth--
    }
    if (depth === 0) return contentEnd === -1 ? null : { contentEnd, end: j + 1 }
    j++
  }
  return null
}

/** 该分支是否含 JS 区域（`<js>…</js>` 或 `js:`/`@js:` 末段）——构词侧据此不再补隐式 `@text`（JS 已是
 *  终端），解析侧据此豁免行模板判定（脚本里的 `'$1'` 是正则反向引用，不是行组）。两处必须共用这一份。 */
export function hasJsRegion(s: string): boolean {
  let i = 0
  while (i < s.length) {
    const end = jsRegionEnd(s, i)
    if (end !== null) return true
    i++
  }
  return false
}

/**
 * 构词口：链体每个 `||` 分支无 `@` 且不含 JS 区域 → 补 `@text` 终端（裸选择器即「取元素文本」）。
 * `##` 净化尾不动（只处理链体）。`||` 切分跳过 JS 区域（复用 jsRegionEnd）——`<js>return a||b</js>`
 * 不得被撕成 `<js>return a@text||b</js>@text`（正文规则一旦命中即整本书读不出正文且不报错）。
 */
export function withImplicitText(rule: string): string {
  const chainEnd = rule.indexOf('##')
  const chain = chainEnd === -1 ? rule : rule.slice(0, chainEnd)
  const rest = chainEnd === -1 ? '' : rule.slice(chainEnd)
  const branches: string[] = []
  let start = 0
  let i = 0
  while (i < chain.length) {
    const jsEnd = jsRegionEnd(chain, i)
    if (jsEnd !== null) {
      i = jsEnd
      continue
    }
    if (chain.startsWith('||', i)) {
      branches.push(chain.slice(start, i))
      i += 2
      start = i
      continue
    }
    i++
  }
  branches.push(chain.slice(start))
  return branches.map((b) => (b.includes('@') || hasJsRegion(b) ? b : `${b}@text`)).join('||') + rest
}

/** URL 模板 JS 形态判定：`@js:` / `js:` / `<js>` 开头（容前导空白）。形态面的消费方是搜索面块扫描
 *  （`search-template.ts` 的 `URL_JS_BLOCK_RE`，与本判定同判据）；本函数是这条词法事实的**登记处**。
 *  header 侧另有一把更窄的尺（`services/sources/normalize.ts` 的 `jsHeaderCodeOf`）：只认 `@js:` / `<js>`，
 *  裸 `js:` 不在其中——宽窄差是两条语义，不是漂移。 */
export function isJsForm(template: string): boolean {
  return /^\s*(?:@?js:|<js>)/i.test(template)
}

/**
 * XPath 形态判定（**规则语言侧**单点，parse.classifySegment 的 XPath 分支用）：`@xpath:`/`xpath:` 显式
 * 前缀，或 `//`/`.//`/`/` 开头**且不含插值区**（`{{…}}`/`{$.…}` 是 URL 模板不是 XPath，矩阵
 * `a-xpath-prefix-vs-url-template`）。tocUrl 位的静态 URL 短路闸（`bridge.staticTocUrl`）**另有两档
 * 口径**、结论刻意不同：规则语言里 `/static/list.html` 是 XPath，tocUrl 位上它是站点相对静态 URL；
 * 而 `//` 家族在 tocUrl 位一律按绝对 XPath 不短路（矩阵 `b-toc-url-xpath-vs-url`）。
 */
export function isXPathForm(rule: string): boolean {
  const raw = rule.trim()
  if (/^@?xpath:/i.test(raw)) return true
  if (raw.includes('{{') || raw.includes('{$')) return false
  return raw.startsWith('//') || raw.startsWith('.//') || raw.startsWith('/')
}

export interface VarExpr {
  /** `||` 前的变量名（trim） */
  name: string
  /** `||` 后的缺省值（原文，无 `||` → null） */
  fallback: string | null
}

/** `{{inner}}` 词法拆分：变量名 + 缺省值。template.interpolateUrl 与 isPlaceholderExpr 必须共用此拆分。 */
export function splitVarExpr(inner: string): VarExpr {
  const orIdx = inner.indexOf('||')
  return orIdx === -1
    ? { name: inner.trim(), fallback: null }
    : { name: inner.slice(0, orIdx).trim(), fallback: inner.slice(orIdx + 2) }
}

/**
 * 链首前缀的唯一词法主人（`parseCst` 的前缀剥除与子规则用途判据的两读全建在这一份上）：
 * 剥前缀由前端的 CST 解析做——`-` 恒剥并置反序、`+` 只在 list 用途由语义层保留剥除（不扩大豁免，理由同住编译入口）；
 * `hasListEntryMarker` / `hasExplicitValueHead` 判「剥完 `-` 后紧跟链首的那一格」，`+` 归列表入口
 * （value 求值不认它）、`@` 归显式取值头。两判都不容前导空白：调用方先经 `parseTails(rule).chain`
 * 取同一条链，不要拿原始规则串直接判。
 */
function reversePrefix(chain: string): { rest: string; reverse: boolean } {
  if (!chain.startsWith('-')) return { rest: chain, reverse: false }
  return { rest: chain.slice(1).trimStart(), reverse: true }
}

function headAfterReverse(chain: string): string {
  return reversePrefix(chain).rest.charAt(0)
}

export function hasListEntryMarker(chain: string): boolean {
  return headAfterReverse(chain) === '+'
}

export function hasExplicitValueHead(chain: string): boolean {
  return headAfterReverse(chain) === '@'
}
