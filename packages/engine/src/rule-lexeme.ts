import type { ExcludeSpec, IndexSpec, ReplaceStep, RuleUsage } from './types.js'

/**
 * 规则词素单点：段切分（`!` 排除 / 方括号索引 / 位置后缀 / 隐式 CSS 回落 / `词.词` 链）与 `##` 尾
 * 两两配对的**纯函数与常量**。零运行时依赖：只 `import type` 形状，搬过来的是判据不是编排。
 *
 * 为什么住这里：段切分的词素单点与配对纯函数统一收口在这里，编译前端 `packages/engine/src/rule/semantic.ts`
 * 与 `packages/engine/src/rule/extended.ts` / `packages/engine/src/grammar.ts` 只消费、不抄第二份；编排树（段分类次序、错误面）留在各自上层。
 *
 * `ADR-0149` 的 usage 门控（前导伪类只属 value）与「tag+伪类与 usage 无关」口径同住本模块的 `isImplicitCss`。
 */

/** default 段白名单（选择段 + 取值段）；之外的串先过隐式 CSS 回落 `isImplicitCss`。 */
export const KNOWN_MODES = new Set([
  'text',
  'textAll',
  'ownText',
  'html',
  'all',
  'href',
  'src',
  'content',
  'textNodes',
  'class',
  'id',
  'tag',
  'child',
  'children',
])

/** HTML 标签名册（隐式 CSS 兜底判据：tag.类 / tag+伪类 / tag+空白组合的首词识别）。 */
export const HTML_TAGS = new Set([
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'audio',
  'b',
  'base',
  'bdi',
  'bdo',
  'blockquote',
  'body',
  'br',
  'button',
  'canvas',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'datalist',
  'dd',
  'del',
  'details',
  'dfn',
  'dialog',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hgroup',
  'hr',
  'html',
  'i',
  'iframe',
  'img',
  'input',
  'ins',
  'kbd',
  'label',
  'legend',
  'li',
  'link',
  'main',
  'map',
  'mark',
  'menu',
  'meta',
  'meter',
  'nav',
  'noscript',
  'object',
  'ol',
  'optgroup',
  'option',
  'output',
  'p',
  'param',
  'picture',
  'pre',
  'progress',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'script',
  'section',
  'select',
  'slot',
  'small',
  'source',
  'span',
  'strong',
  'style',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'template',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'time',
  'title',
  'tr',
  'track',
  'u',
  'ul',
  'var',
  'video',
  'wbr',
])

/** 属性名形态（链尾未知提取指令 = HTML 属性名；只在取值用途认）。含 `.` 的词.词不在此列，交词链判据。 */
export const ATTR_NAME_RE = /^[@a-zA-Z_][-\w:]*$/

/** `!` 排除语法切分（`!` 是排除，序号用 `:` 隔开，0 是第 1 个，-1 最后一个）。 */
const EXCLUDE_RE = /^(.+?)!(-?\d+(?::-?\d+)*)$/

/** 方括号索引形态（`[it,it,…]` / `[!it,…]`）：`li[-1:0]`、`tag.a[!0]`。内容只认整数 / `a:b[:c]`
 *  区间 / 逗号 / `!`（含字母即不匹配——CSS 属性选择器不误伤）。 */
const BRACKET_RE = /^(.+?)\[(!?)([-\d:\s,]+)\]$/

/** CSS 标识词（选择器接受非 ASCII 与自造 tag 名）与「词.词」链判定：每一段都是合法 CSS 标识符
 *  ⇒ 整段可交给选择器求值。数字开头的段**不算**（那是位置索引形态）。 */
const CSS_IDENT = /^[\p{L}_][\p{L}\p{N}_-]*$/u

/**
 * `!` 排除语法切分：只对选择段（css/default）合法；js 段代码里的 `!0`（布尔取反）在前缀识别时已
 * 先行返回，不进本口。
 */
export function splitExclude(raw: string): { base: string; exclude: number[] | undefined } {
  const matched = EXCLUDE_RE.exec(raw)
  if (matched === null) return { base: raw, exclude: undefined }
  const base = matched[1]
  const indexText = matched[2]
  if (base === undefined || indexText === undefined) return { base: raw, exclude: undefined }
  return { base, exclude: indexText.split(':').map(Number) }
}

/**
 * 位置后缀解析：`all` | 整数（含负） | 冒号分隔的**索引列表**（`0:2` = 第 0 与第 2 个）。集合口径：
 * 对 `.`/`:`/`!` 一律「取下一个数字进集合」，冒号不是区间运算符——不要读成半开切片（`.0:2` 正确
 * 口径出 A、C；读成 [0,1) 出 A、B），那样 `-1:10:2` 这类合法写法也会被当选择器炸掉。
 */
export function parseIndexSuffix(suffix: string): IndexSpec | null {
  if (suffix === 'all') return { kind: 'all' }
  if (/^-?\d+$/.test(suffix)) return { kind: 'index', value: Number(suffix) }
  const nums = suffix.split(':')
  if (nums.length > 1 && nums.every((num) => /^-?\d+$/.test(num))) {
    return { kind: 'multi', entries: nums.map((num) => ({ kind: 'index', value: Number(num) })) }
  }
  return null
}

/** 段尾位置后缀剥离（选择器段共用）：从最后一个 `.` 起找第一个可解析为 `IndexSpec` 的后缀。 */
export function splitIndexSuffix(raw: string): { base: string; index: IndexSpec | null } {
  for (let i = raw.length - 1; i > 0; i--) {
    if (raw[i] !== '.') continue
    const parsed = parseIndexSuffix(raw.slice(i + 1))
    if (parsed) return { base: raw.slice(0, i), index: parsed }
  }
  return { base: raw, index: null }
}

/** 单个方括号条目 → `IndexSpec`（认不出 → null，交回常规识别）。 */
function parseBracketEntry(entry: string): IndexSpec | null {
  if (/^-?\d+$/.test(entry)) return { kind: 'index', value: Number(entry) }
  const matched = /^(-?\d*):(-?\d*)(?::(-?\d+))?$/.exec(entry)
  if (matched === null || (matched[1] === '' && matched[2] === '')) return null
  const from = matched[1] === '' ? 0 : Number(matched[1])
  const to = matched[2] === '' ? Number.MAX_SAFE_INTEGER : Number(matched[2]) // 开放端 → applyIndex 钳到边界
  const step = matched[3] === undefined ? undefined : Number(matched[3])
  return step === undefined ? { kind: 'range', from, to } : { kind: 'range', from, to, step }
}

/**
 * 方括号索引形态（`[it,it,…]` / `[!it,…]`）：`li[-1:0]`、`tag.a[!0]`。v2：单条目与 `!` 排除都收
 * **区间条目**（与位置区间同口径）；多条目收成并集（去重、越界丢弃、最终按**插入序**取位，写序影响结果）。
 * 认不出的形态返回 null（整串退回常规识别——字母形态 `[!a:b]` 因此照旧落隐式 CSS，不在这里炸）。
 */
export function splitBracketSuffix(
  raw: string,
): { base: string; index: IndexSpec | null; exclude?: ExcludeSpec[] } | null {
  const matched = BRACKET_RE.exec(raw)
  if (matched === null) return null
  const base = matched[1]
  const bang = matched[2]
  const body = matched[3]
  if (base === undefined || bang === undefined || body === undefined) return null
  const entries = body
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (entries.length === 0) return null
  if (bang === '!') {
    // 整数条目保持 `number`（既有冻结口径），其余按 `a:b[:c]` 区间收；认不出的条目整串退回常规识别
    // （字母形态 `[!a:b]` 因此照旧落隐式 CSS，不在这里炸）。
    const exclude: ExcludeSpec[] = []
    for (const entry of entries) {
      if (/^-?\d+$/.test(entry)) {
        exclude.push(Number(entry))
        continue
      }
      const spec = parseBracketEntry(entry)
      if (spec === null || spec.kind !== 'range') return null
      exclude.push(spec)
    }
    return { base, index: null, exclude }
  }
  if (entries.length > 1) {
    const specs: IndexSpec[] = []
    for (const entry of entries) {
      const spec = parseBracketEntry(entry)
      if (spec === null) return null
      specs.push(spec)
    }
    return { base, index: { kind: 'multi', entries: specs } }
  }
  const only = entries[0]
  if (only === undefined) return null
  return { base, index: parseBracketEntry(only) }
}

/** 「词.词」链判定：按 `sep` 分段，每段都是合法 CSS 标识符 ⇒ 整段可交给选择器求值。 */
export function isCssWordChain(name: string, sep: string): boolean {
  const parts = name.split(sep)
  return parts.length > 0 && parts.every((part) => CSS_IDENT.test(part))
}

/**
 * 隐式 CSS 判定：`#id`/`.class` 简写、裸 tag 词、tag+属性、tag.类、tag+伪类/组合、纯属性选择器、
 * 后代/子代组合链——凡构成选择器语法的都交 css-select；仍按宁炸不猜抛错的只剩 `nonsense:x`。
 */
export function isImplicitCss(name: string, usage: RuleUsage): boolean {
  if (name.startsWith('#') || name.startsWith('.')) return true
  // 前导伪类形态（`:contains(…)` / `:matches(…)` / `:has(…)` / `:first-child`）：**只属 value 用途**——
  // 取值侧的伪类是选择器语法，认不出的伪类交给选择器引擎在求值层如实报错（宁炸不猜，不静默空）。
  // list 用途下 `:伪类` 起段仍按「无法识别的段类型」在解析期抛 UnsupportedRuleError（钉子见 `ADR-0149`）。
  if (usage === 'value' && /^:[A-Za-z][\w-]*(?:\(|$)/.test(name)) return true
  if (/^[a-zA-Z][\w-]*(?:\[[^\]]*\])*$/.test(name)) return true
  // 纯属性选择器：[class="col-12 col-md-6"]（无前导标签）
  if (name.startsWith('[') && name.endsWith(']')) return true
  // 选择器特征字符（`ul#ncp3_ul li`、`*[href*=book/chapter]`、`li[style~=width:100%;]`）：含 #/[/>+=~ 等即
  // 按 CSS 交给选择器求值——解析不了在求值层如实报错，不在解析期误报「无法识别的段类型」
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
  // （nonsense:x）依旧拒绝。伪类求值失败由选择器求值层如实报错。
  if (/^[a-zA-Z][\w-]*[:\s>]/.test(name)) {
    const head = /^[a-zA-Z][\w-]*/.exec(name)?.[0].toLowerCase() ?? ''
    if (HTML_TAGS.has(head)) return true
  }
  return false
}

/**
 * `##` 替换尾的两两配对（唯一配对实现）：相邻两片收成 `pattern → replacement`；奇数残项非空按
 * 「只有 pattern、替换为空串」收编，奇数残项恰为空串则不产出（防空替换尾）。
 */
export function pairTailSlices(slices: readonly string[]): ReplaceStep[] {
  const replaces: ReplaceStep[] = []
  for (let i = 0; i + 1 < slices.length; i += 2) {
    const pattern = slices[i]
    const replacement = slices[i + 1]
    if (pattern !== undefined && replacement !== undefined) {
      replaces.push({ pattern, flags: '', replacement })
    }
  }
  if (slices.length % 2 === 1) {
    const lone = slices[slices.length - 1]
    if (lone !== undefined && lone !== '') replaces.push({ pattern: lone, flags: '', replacement: '' })
  }
  return replaces
}
