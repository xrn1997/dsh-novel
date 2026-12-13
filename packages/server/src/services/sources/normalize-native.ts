/** Native（android-ebook 原生规则格式）→ 合并视图。 */
import { appendTail, withImplicitText } from '@dsh-novel/engine/grammar.js'
import {
  EXPLORE_GATE_SUBS,
  EXPLORE_NATIVE_SUBS,
  NATIVE_MAP,
  NATIVE_TEXT_FIELDS,
  wholeSetEnabled,
} from './rule-fields.js'
import { usableKind } from './explore-url.js'
import type { NormalizeIssue } from './normalize.js'

const NATIVE_HANDLED_SUBS: Record<string, ReadonlySet<string>> = {
  ruleBookInfo: new Set(['authorPrefix']),
}
function nativeExploreFields(f: Record<string, unknown>): {
  values: Record<string, string>
  kinds: Array<{ title: string; url: string }>
  sawChildren: boolean
} {
  const values: Record<string, string> = {}
  const put = (field: string, v: unknown): void => {
    if (typeof v === 'string' && v.length > 0) values[field] = v
  }
  put('ruleExploreUrl', f.url)
  const kinds: Array<{ title: string; url: string }> = []
  let sawChildren = false
  for (const entry of Array.isArray(f.kinds) ? f.kinds : []) {
    const k = usableKind(entry)
    if (k === null) continue
    kinds.push(k)
    const children = (entry as Record<string, unknown>).children
    if (Array.isArray(children) && children.length > 0) sawChildren = true
  }
  const own = f.ruleSearch
  if (typeof own === 'object' && own !== null && !Array.isArray(own)) {
    const o = own as Record<string, unknown>
    // 闸与子字段名都读规则字段表派生（两方言共读一张表）；f.url 与 sawChildren 留显式：它们不是条目子字段。
    if (wholeSetEnabled(o[EXPLORE_GATE_SUBS.native])) {
      for (const [sub, field] of Object.entries(EXPLORE_NATIVE_SUBS)) put(field, o[sub])
    }
  }
  return { values, kinds, sawChildren }
}

// ── Native（android-ebook 原生规则格式）────────────────────────────────

/** 判别：顶层字符串 name+url 且无 bookSourceName → Native。标准形态必带 bookSourceName，并存时标准形态优先。
 *  导出给请求层：Native 分页语义首页裁页码段（buildSearchRequest.trimFirstPage）依赖此判定。 */
export function isNativeSource(r: unknown): boolean {
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return false
  const o = r as Record<string, unknown>
  return (
    typeof o.name === 'string' &&
    o.name.length > 0 &&
    typeof o.url === 'string' &&
    o.url.length > 0 &&
    typeof o.bookSourceName !== 'string'
  )
}

/**
 * Native → 合并视图（与 flattenDialect 同构的目标位）：按原生规则格式语义映射 name/url/headers/group、
 * 三个规则对象、ruleContent.nextPage/replaceRules[]；searchUrl 的 `{{keyword}}` 改写为 `{{key}}`；
 * `authorPrefix` 追加 `##^前缀##` 净化尾；取值字段裸选择器补隐式 `@text` 终端。ruleFind 见下。
 * v1 无排序/POST 面：ruleRank/pageUrl/reverse/charset 等如实聚合 warning（宁吵不瞒）。
 */
export function flattenNative(raw: Record<string, unknown>, warnings: NormalizeIssue[]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    bookSourceName: raw.name,
    bookSourceUrl: raw.url,
  }
  const unsupported: string[] = []
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
  const put = (field: string, v: unknown): void => {
    const s = str(v)
    if (s !== null) out[field] = s
  }
  // 子字段映射：已映射位照搬；未映射且「非空/启用」的点名（空串与 false 是默认值，不报）
  for (const [objField, mapping] of Object.entries(NATIVE_MAP)) {
    const obj = raw[objField]
    if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue
    const handled = NATIVE_HANDLED_SUBS[objField]
    for (const [sub, v] of Object.entries(obj)) {
      const field = mapping[sub]
      if (field !== undefined) put(field, v)
      else if (handled?.has(sub) !== true && (str(v) !== null || v === true)) unsupported.push(`${objField}.${sub}`)
    }
  }
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  put('bookSourceGroup', raw.group)
  if (raw.headers !== undefined) out.header = raw.headers // normalizeHeader 兼容对象/JSON 字符串两形态
  const searchUrl = str(raw.searchUrl)
  if (searchUrl !== null) out.searchUrl = searchUrl.replace(/\{\{\s*keyword\s*\}\}/g, '{{key}}')
  // ruleContent：content 基底 + replaceRules[] 逐条 appendTail（##正则##替换 尾）；nextPage → nextPageUrl
  const content = raw.ruleContent
  if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
    const e = content as Record<string, unknown>
    const base = str(e.content)
    if (base !== null) out.ruleContent = nativeReplaceTails(base, e.replaceRules, warnings)
    put('nextPageUrl', e.nextPage)
    if (str(e.image) !== null) unsupported.push('ruleContent.image')
  } else {
    put('ruleContent', content) // 字符串形态直通
  }
  // authorPrefix：详情面作者规则追加 `##^前缀##` 尾（## 净化语义；前缀正则转义；拼串归 grammar.appendTail）
  const info = raw.ruleBookInfo
  if (typeof info === 'object' && info !== null && !Array.isArray(info)) {
    const prefix = str((info as Record<string, unknown>).authorPrefix)
    const author = str(out.ruleDetailAuthor)
    if (prefix !== null && author !== null) {
      const t = appendTail(author, `^${escapeRegex(prefix)}`, '')
      if (t.warning !== null) warnings.push({ field: 'ruleBookInfo.authorPrefix', message: t.warning })
      out.ruleDetailAuthor = t.rule
    }
  }
  // ruleFind（发现面）：url 模板 + kinds 分类入口；ruleSearch 是**整套**覆盖通用搜索规则（判据只看 list 非空）。
  // children 二级分类不接——如实进 warning，顶层那层照样落位。
  const find = raw.ruleFind
  if (typeof find === 'object' && find !== null && !Array.isArray(find)) {
    const mapped = nativeExploreFields(find as Record<string, unknown>)
    for (const [field, value] of Object.entries(mapped.values)) out[field] = value
    out.ruleExploreKinds = mapped.kinds // 键恒落位：消费者按 .length 读分类面
    if (mapped.sawChildren) {
      warnings.push({ field: 'ruleFind.kinds', message: 'kinds[].children（二级分类）不接，已忽略' })
    }
  }
  // 顶层未支持字段（v1 无 POST/排序面；charset 由抓取链自动识别）
  const weight = raw.weight
  if (typeof weight === 'number' && weight !== 0) unsupported.push('weight')
  if (str(raw.charset) !== null) unsupported.push('charset')
  const method = str(raw.method)
  if (method !== null && method.toUpperCase() !== 'GET') unsupported.push('method')
  for (const f of ['body', 'searchMethod', 'searchBody'] as const) if (str(raw[f]) !== null) unsupported.push(f)
  // ruleRank 不认：排行榜是功能级缺口（不是分页缺口），本仓不接，只在这里如实登记为未支持字段
  for (const block of ['ruleRank'] as const) {
    const b = raw[block]
    if (
      typeof b === 'object' &&
      b !== null &&
      !Array.isArray(b) &&
      Object.values(b as Record<string, unknown>).some(
        (v) => str(v) !== null || Array.isArray(v) || (typeof v === 'object' && v !== null),
      )
    ) {
      unsupported.push(block)
    }
  }
  if (unsupported.length > 0) {
    warnings.push({ field: '(Native 未支持字段)', message: `已忽略不支持的字段：${unsupported.join('、')}` })
  }
  // 终端语义收口：取值字段裸选择器补隐式 @text（在净化尾追加之后——withImplicitText 只处理链体，尾部不动）
  for (const f of NATIVE_TEXT_FIELDS) {
    const v = out[f]
    if (typeof v === 'string' && v.length > 0) out[f] = withImplicitText(v)
  }
  return out
}

/** replaceRules[] → 逐条 appendTail（`##正则##替换` 尾；replacement 缺省空串=删除、enabled 缺省 true 跳过 false）。
 *  构词越界（pattern 含 ## 等）由 appendTail round-trip 拦下，进 normalize warnings。 */
function nativeReplaceTails(base: string, v: unknown, warnings: NormalizeIssue[]): string {
  if (!Array.isArray(v)) return base
  let rule = base
  for (const item of v) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const o = item as Record<string, unknown>
    const pattern = typeof o.pattern === 'string' && o.pattern.length > 0 ? o.pattern : null
    if (pattern === null || o.enabled === false) continue
    const replacement = typeof o.replacement === 'string' ? o.replacement : ''
    const t = appendTail(rule, pattern, replacement)
    if (t.warning !== null) warnings.push({ field: 'ruleContent.replaceRules', message: t.warning })
    rule = t.rule
  }
  return rule
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 存量收敛：把已落盘的 `sources.json` 条目按 raw 重新推导到当前模型形状，原地修改并返回是否有改动。
 * 触发点只有 `SourceRegistry.load`；覆盖策略（哪些字段恒覆盖、哪些只填缺席、哪些键必须恒在场）的材料面住
 * `rule-fields.ts` 的字段表——按**生产者数量**分档，这里只消费，不另列名单。幂等：收敛过一次后再进来不再改动。
 */
