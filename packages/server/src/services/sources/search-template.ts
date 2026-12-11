import { RuleEvalError } from '@dsh-novel/engine/index.js'
import { isJsForm } from '@dsh-novel/engine/grammar.js'
import { isPlaceholderExpr, scanTemplateSegments } from '@dsh-novel/engine/index.js'
import type { JsOutcome } from '@dsh-novel/engine/js-sandbox.js'
import type { SourceEval } from './source-eval.js'
import type { NovelSource } from '../types.js'

/** 源求值工厂：生产是 `SourceRequest.evalFor`（fetcher 与活预算的配对），测试可给同形的假工厂。 */
export type ScriptEvalFactory = (source: NovelSource, opts?: { jsTimeoutMs?: number }) => SourceEval

/**
 * searchUrl 的 JS 形态解析（`@js:` / `<js>` 开头，沙箱求值出 URL 模板）。
 * 分工：request.ts 只持有「模板 → 请求计划」的纯组装语义，本模块持有「模板怎么来的」
 * （沙箱求值），依赖方向 request ← engine-fetch ← 本模块，无环。
 * JS 形态与纯变量词法判定归 engine/grammar（与 interpolateUrl 共用同一份 || 拆分）。
 */

/** URL 模板（含 POST body）内 `{{...}}` 全部按 JS 求值——
 *  `{{java.encodeURI(key)}}`、`{{page*2}}`、`{{java.base64Encode("/s?k="+key)}}` 等形态
 *  （只做纯变量替换会让 JS 表达式被原样拼进 URL 必炸）。**只有真正的变量占位不动**：
 *  占位判定是「标识符 **且** 在 vars 里或带 `||` 兜底」（`template.isPlaceholderExpr`）——
 *  jsLib 定义的全局（`{{host}}`）也走 JS 求值（每段 `{{…}}` 无例外地过沙箱）。 */
export async function preEvaluateUrlJs(
  source: NovelSource,
  template: string,
  key: string,
  page: number,
  evalFor: ScriptEvalFactory,
  jsTimeoutMs?: number,
  sharedVars?: Record<string, string>,
): Promise<string> {
  if (!template.includes('{{') || !template.includes('}}')) return template
  const vars = { key, page }
  // parts：字符串片段与待求值表达式交错存放（字符串直通、表达式异步求值后回填）。
  // 段扫描归 engine/template 的单点，这里只做取舍：**只有真正的变量占位不动**（原样保留，
  // 交给后续 interpolateUrl 保持既有编码口径），其余每段 `{{…}}` 无例外地过沙箱。
  const parts: Array<{ kind: 'text'; text: string } | { kind: 'js'; expr: string }> = []
  for (const seg of scanTemplateSegments(template)) {
    if (seg.kind === 'text') {
      parts.push(seg)
      continue
    }
    if (isPlaceholderExpr(seg.expr, vars)) {
      parts.push({ kind: 'text', text: seg.raw })
    } else {
      parts.push({ kind: 'js', expr: seg.expr })
    }
  }
  if (!parts.some((p) => p.kind === 'js')) return template
  let out = ''
  for (const part of parts) {
    if (part.kind === 'text') {
      out += part.text
      continue
    }
    const outcome = await scriptOf(
      source,
      part.expr,
      key,
      page,
      evalFor,
      `{{${part.expr}}}`.slice(0, 200),
      jsTimeoutMs,
      '',
      sharedVars,
    )
    const v = outcome.value
    out += v.kind === 'value' ? v.text : v.kind === 'list' ? v.items.join('\n') : ''
  }
  return out
}

/** searchUrl 统一解析入口：URL 模板里的 js 块先求值，再预求值 {{...}} JS 表达式
 *  （两步都可能产出 `url,{json}` 选项串——交由 assembleRequest 的 parseUrlOption 统一收口）。 */
export async function resolveSearchTemplate(
  source: NovelSource,
  template: string,
  key: string,
  page: number,
  evalFor: ScriptEvalFactory,
  jsTimeoutMs?: number,
  sharedVars?: Record<string, string>,
): Promise<string> {
  const base = await resolveJsSearchTemplate(source, template, key, page, evalFor, jsTimeoutMs, sharedVars)
  return preEvaluateUrlJs(source, base, key, page, evalFor, jsTimeoutMs, sharedVars)
}

/** URL 模板里的 js 块形态：`<js>…</js>` 闭区间可出现在**任意位置**；`@js:` 与**串首裸 `js:`**
 *  吃到**串尾**——都按 findAll 定位（不是「整串是 js」的前缀判定）。串首裸 `js:` 是
 *  `grammar.isJsForm` 三形态之一；不认它，整串 `js:…` 会落到 URL 上被当字面发出
 *  （与 isJsForm 同判据——`@?js:` 串首）。 */
const URL_JS_BLOCK_RE = /<js>([\s\S]*?)<\/js>|(?:@|^\s*)js:([\s\S]*)/gi

/** js 块求值的累积器：块可在任意位置；块间的字面文本参与拼接（`@result` 口径见 spliceLiteral——
 *  无占位时文本整体**取代**累积值，正合「块只做副作用、URL 是尾巴字面文本」的源），每个块拿到的
 *  `result` 全局就是当时的累积值。
 *
 *  为什么是这个口径：① 内嵌形态整串进沙箱 → 报
 *  `Unexpected token '<'`；② 尾部 `@js:` 形态连 `,{…}` 选项一起当 URL 发 → 选项被静默丢掉 +
 *  0 命中。顺序也有讲究：js 块先于 `{{...}}` 预求值，故 js 代码里的 `{{…}}` 不预先插值，
 *  留在 js **产物**上再被 preEvaluateUrlJs 处理。 */
export async function resolveJsSearchTemplate(
  source: NovelSource,
  template: string,
  key: string,
  page: number,
  evalFor: ScriptEvalFactory,
  jsTimeoutMs?: number,
  sharedVars?: Record<string, string>,
): Promise<string> {
  const blocks = [...template.matchAll(URL_JS_BLOCK_RE)]
  if (blocks.length === 0) return template
  let start = 0
  let result = template
  for (const m of blocks) {
    const at = m.index
    result = spliceLiteral(result, template.slice(start, at))
    const code = nonEmpty(m[2]) ?? nonEmpty(m[1]) ?? ''
    const outcome = await scriptOf(
      source,
      code,
      key,
      page,
      evalFor,
      m[0].slice(0, 200),
      jsTimeoutMs,
      result,
      sharedVars,
    )
    const v = outcome.value
    result = v.kind === 'value' ? v.text : v.kind === 'list' ? v.items.join('\n') : ''
    start = at + m[0].length
  }
  result = spliceLiteral(result, template.slice(start))
  const out = result.trim()
  if (out === '') {
    // 纯脚本 searchUrl（整串就是脚本、没有 URL 尾巴）求值为空时，宿主侧不会中止搜索：URL 空串按基础地址
    // 解析，页面照发一次，**列表脚本自己发请求**取数据（现库 `可阅文学` 的真形态：searchUrl 只 put 变量，
    // bookList 脚本自行取数）。本仓只对「列表规则同为脚本形态」放开这一档——否则照旧点名，
    // 免得把「脚本没写出 URL」的坏源静默放行成一次无意义抓取。落地址用书源基础地址（比宿主的相对空串
    // 更保守：同一台站点、不带任何路径猜写）。
    if (isJsForm(template) && source.rules.ruleBookList !== null && isJsForm(source.rules.ruleBookList)) {
      return source.baseUrl
    }
    throw new RuleEvalError('searchUrl @js 求值结果为空（脚本未产出 URL）', {
      facet: 'search',
      segmentIndex: -1,
      segmentRaw: template.slice(0, 200),
      hits: 0,
    })
  }
  return out
}

/** 块间/尾段字面文本的拼接（`@result` 占位口径）：trim 后非空才参与——
 *  文本里**没有** `@result` 时它整体**取代**累积值，有则把当前累积值插进去；
 *  空白段不动累积值（循环内与尾段两处共用这一份，别各写一遍）。 */
function spliceLiteral(result: string, text: string): string {
  const t = text.trim()
  return t === '' ? result : t.replace(/@result/g, result)
}

/** 空串与 undefined 同义（「未匹配则退到前一分支」的组取值语义——对读住矩阵行 `b-url-js-anywhere`） */
function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === '' ? undefined : v
}

// ── runScript 入参构造的单点（两处都必须走这一份，不要各拼一份 host/ctx）────────

function scriptOf(
  source: NovelSource,
  code: string,
  key: string,
  page: number,
  evalFor: ScriptEvalFactory,
  segmentRaw: string,
  jsTimeoutMs?: number,
  result = '',
  sharedVars?: Record<string, string>,
): Promise<JsOutcome> {
  // 重叠字段（baseUrl/source/vars/fetch/jsLib/jsTimeoutMs）走 source-eval 的上下文单点——
  // runScript 面独有的字段（code/key/page/header/result/loc/facet/scriptForm）在此补齐。
  // 预算按次覆盖：调用方没给就交给 evalFor 读活配置（不落静态缺省）
  const vars = sharedVars ?? { key, page: String(page) }
  if (sharedVars !== undefined) {
    if (!Object.hasOwn(vars, 'key')) vars.key = key
    if (!Object.hasOwn(vars, 'page')) vars.page = String(page)
  }
  return evalFor(source, jsTimeoutMs === undefined ? undefined : { jsTimeoutMs }).runScript(code, {
    baseUrl: source.baseUrl,
    vars,
    facet: 'search',
    key,
    page,
    // `result` 是 URL js 块的累积值（逐块传入）——`{{…}}` 预求值路径用不着（给空串）
    result,
    header: JSON.stringify(source.rules.header ?? {}),
    loc: { segmentIndex: -1, segmentRaw },
    scriptForm: true,
  })
}
