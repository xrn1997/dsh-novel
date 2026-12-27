import { interpolateUrl, expandPageAngleList, URL_OPTION_SPLIT } from '@dsh-novel/engine/index.js'
import iconv from 'iconv-lite'
import { parseObjectJson, stringTableOf } from '../sources/normalize.js'
import { log } from './log.js'
import { overlayHeaders } from './fetcher.js'
import { absUrl, splitUrlOption } from './url.js'

/** 书源 URL 模板的请求形态（三种）：① 纯 URL：`/search?q={{key}}`（支持相对 URL，按 bookSourceUrl 解析）；
 *  ② URL+选项：`url,{"method":"POST",...}`（选项 JSON 允许单引号形态；headers 可为双重编码的 JSON 字符串）。 */
export interface RequestOption {
  method?: string
  body?: string
  jsonBody?: boolean
  charset?: string
  headers?: Record<string, string>
  /** 非 2xx 的额外重试次数（URL 选项的 `retry` 键；连接层异常不重） */
  retry?: number | string
  /** 真浏览器抓取（Playwright + 本机 Edge/Chrome） */
  webView?: boolean
  /** 在页面里执行的 JS，返回值作为正文（与 webView 一起用） */
  webJs?: string
  /** 请求前脚本钩子（Legado `UrlOption.js`）：编排完 URL/头之后、发出之前执行；脚本侧有 `java.url`
   *  与可变 `java.headerMap`，完成值（非空串）替换请求地址。 */
  js?: string
}

/** 请求计划：模板 + 变量 + baseUrl 的**唯一**可执行形态。选项语义只在 assembleRequest 解释一遍，别处不再写副本。 */
export interface RequestPlan {
  url: string
  /** 携带选项的原始请求规格。已完成变量插值，尚未求动态头、执行改址脚本。 */
  urlWithOptions?: string
  /** 插值并按请求 charset 编码（GET query 可能已重编码）后、绝对化前的规则 URL（供 `loginCheckJs` 的 `java.ruleUrl` 读取） */
  ruleUrl?: string
  /** 三态：GET（缺省）/ POST（带 body）/ HEAD（只看响应头、不带 body） */
  method: 'GET' | 'POST' | 'HEAD'
  headers: Record<string, string>
  body?: string
  /** 声明的响应 charset（如 gbk）——解码优先级高于 Content-Type/嗅探 */
  charset?: string
  /** 非 2xx 的额外重试次数（缺省 0） */
  retry?: number
  webView: boolean
  webJs?: string
  /** 请求前脚本钩子（执行点在 `services/sources/source-request.ts` 的出站装配缝） */
  js?: string
}

/** searchUrl → { URL 部分, 选项 }（不含 `,{` → undefined）。切分单点在 `engine/template.ts` 的 `URL_OPTION_SPLIT`，本文件与 js-protocol 共用。 */
export function parseUrlOption(template: string): { urlPart: string; option: RequestOption | undefined } {
  const m = URL_OPTION_SPLIT.exec(template)
  if (m === null) return { urlPart: template, option: undefined }
  // 切分口径：`\s*,\s*(?=\{)` 命中即**无条件切分** URL——选项 JSON 是否合法只决定「拿没拿到选项」，不决定 URL 干不干净。
  // 不要把整串（含 `,{…}`）当 URL 发出，否则站点 404（矩阵行 `b-split-unconditional`）。
  const urlPart = template.slice(0, m.index).trimEnd()
  const declared = parseObjectJson(template.slice(m.index + m[0].length))
  if (declared === undefined) {
    // 留痕（同 normalize 的 header 口径）：让「选项没生效」可见，但不改变已切分的 URL。
    log.warn(`URL 选项不是合法 JSON，按无选项请求（URL 已切分）：${JSON.stringify(template)}`)
    return { urlPart, option: undefined }
  }
  // 未知键只在读取声明时留痕，核对重访地址不重复报告（矩阵行 `b-opt-unknown-keys`）。
  const unknown = Object.keys(declared).filter((k) => !KNOWN_OPTION_KEYS.includes(k))
  if (unknown.length > 0) log.warn(`URL 选项含本插件未实现的键，已忽略：${unknown.join('、')}`)
  return { urlPart, option: optionOf(declared) }
}

/** 选项 JSON 的宽松引号解析归 `normalize.parseObjectJson` 单点。本插件实现的 URL 选项键集（书源格式更大）——
 *  书源面按「留痕后忽略未实现键」。**严格消费面不能直接用这一份**：`js` 钩子的执行点只在书源请求缝，
 *  别的链（朗读引擎）认了它也只会丢掉，见 `STRICT_OPTION_KEYS`。 */
export const KNOWN_OPTION_KEYS: readonly string[] = [
  'method',
  'body',
  'charset',
  'headers',
  'retry',
  'webView',
  'webJs',
  'js',
]

/** 严格消费面（不跑 `SourceRequest` 出站缝的请求链，现为朗读引擎）可接受的键集：`js` 去掉——它会在书源链上
 *  改 URL/头，对不执行它的链就是「静默发错请求」，必须继续当未实现键拒收。 */
export const STRICT_OPTION_KEYS: readonly string[] = KNOWN_OPTION_KEYS.filter((k) => k !== 'js')

function optionOf(obj: Record<string, unknown>): RequestOption {
  const option: RequestOption = {}
  if (typeof obj.method === 'string') option.method = obj.method
  if (typeof obj.body === 'string') {
    option.body = obj.body
  } else if (obj.body !== null && typeof obj.body === 'object') {
    option.body = JSON.stringify(obj.body)
    option.jsonBody = true
  }
  if (typeof obj.charset === 'string') option.charset = obj.charset.toLowerCase()
  if (typeof obj.retry === 'number' || typeof obj.retry === 'string') option.retry = obj.retry
  if (obj.webView === true) option.webView = true
  if (typeof obj.webJs === 'string') option.webJs = obj.webJs
  if (typeof obj.js === 'string' && obj.js.trim() !== '') option.js = obj.js
  const headers = parseHeaders(obj.headers)
  if (headers !== undefined) option.headers = headers
  return option
}

/** headers 两形态：对象直通；字符串（双重编码 JSON）再宽松解析一次；非法 → undefined（不猜）。「哪些键活着」走 `normalize.stringTableOf`。 */
function parseHeaders(v: unknown): Record<string, string> | undefined {
  const obj = parseObjectJson(v)
  if (obj === undefined) return undefined
  return stringTableOf(obj)
}

/**
 * 表单体按声明 charset 转义：`option.charset` 在场即转义（当前没有「这份 body 是不是表单」的形状判别；「只在体非 JSON/XML 且未显式
 * 声明 Content-Type 才转义」是还没落地的意图，子集差异登记在矩阵 `b-opt-charset-form-fidelity`）。为什么只重编码**非 ASCII**：本仓的体
 * 已过 interpolateUrl 的 UTF-8 转义，整串按 charset 重编码会把 `%E4%B9%A6` 二次编码成 `%25E4%B9%A6`；故转义段先按 UTF-8 解码、再按
 * charset 逐字节转义。UTF-8 别名与 iconv 认不出的 charset 原样返回（由解码链的 DecodeError 点名）。
 */
function encodeFormCharset(body: string, charset: string): string {
  if (!iconv.encodingExists(charset) || /^utf-?8$/i.test(charset.replace(/_/g, '-'))) return body
  const encode = (text: string): string =>
    [...iconv.encode(text, charset)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')
  return body.replace(/%[0-9A-Fa-f]{2}(?:%[0-9A-Fa-f]{2})*|[^\p{ASCII}]+/gu, (run) => {
    const text = run.startsWith('%') ? decodePercentRun(run) : run
    if (text === null || /^[\p{ASCII}]*$/u.test(text)) return run
    return encode(text)
  })
}

/**
 * GET 的 query 按声明 charset 重编码（与表单体共用 `encodeFormCharset` 的「转义段解码后重编码」口径）：
 * 只动 `?` 之后、`#` 之前的 query 段，scheme/host/path 与 fragment 一字不改。POST/HEAD 不在此改——
 * 宿主的 `<charset>` GET 口径只覆盖 query，POST 参数在体里，由 `encodeFormCharset` 处理。
 * 模板插值时还不知道最终方法和字符集。提前编码整条 URL 还会改写路径，导致旧站点找不到资源。
 */
function encodeQueryCharset(url: string, charset: string): string {
  if (!iconv.encodingExists(charset) || /^utf-?8$/i.test(charset.replace(/_/g, '-'))) return url
  const hash = url.indexOf('#')
  const end = hash === -1 ? url.length : hash
  const q = url.indexOf('?')
  if (q === -1 || q >= end) return url
  return `${url.slice(0, q + 1)}${encodeFormCharset(url.slice(q + 1, end), charset)}${url.slice(end)}`
}

/** 转义段按 UTF-8 解码；不是合法 UTF-8（早已被别的编码器编过的字节）→ null，调用方原样保留 */
function decodePercentRun(run: string): string | null {
  const hex = run.match(/%[0-9A-Fa-f]{2}/g) ?? []
  const bytes = Buffer.from(hex.map((h) => parseInt(h.slice(1), 16)))
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function isJsonBodyText(option: RequestOption, headers: Record<string, string>): boolean {
  if (option.jsonBody === true) return true
  if (Object.entries(headers).some(([k, v]) => k.toLowerCase() === 'content-type' && /application\/json/i.test(v))) {
    return true
  }
  return option.body !== undefined && /^\s*[[{]/.test(option.body) && option.charset === undefined
}

function escapeJsonString(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

/** 书架按完整地址识别同一本书。旧式插值若仍能重放本次请求，保留原有键序、引号与空白。
 *  JSON 体需要不同的转义，或插值会连带改掉请求头/脚本时，才用实际的请求声明重建后缀。 */
function revisitSuffix(
  suffix: string,
  option: RequestOption,
  body: string | undefined,
  vars: Record<string, string | number>,
): string {
  if (body === undefined || body === option.body) return suffix
  const candidate = interpolateUrl(suffix, vars)
  const decoded = parseObjectJson(candidate.slice(candidate.indexOf('{')))
  if (decoded !== undefined && JSON.stringify(optionOf(decoded)) === JSON.stringify({ ...option, body })) {
    return candidate
  }
  const { jsonBody, ...declared } = option
  const specBody = jsonBody === true ? (JSON.parse(body) as unknown) : body
  return `,${JSON.stringify({ ...declared, body: specBody })}`
}

/** 目录索引与实际抓取共用同一份静态展开，保留重访所需的编码前原文。 */
function requestParts(
  urlPart: string,
  option: RequestOption | undefined,
  vars: Record<string, string | number>,
  trimFirstPage = false,
) {
  // 书源作者常把长 URL 写成多行排版（如 `/s.php?\naction=search&...`），仅剥模板字面自身换行；
  // 多值拼接结果的换行仍由 `url.ts` 的 `absUrl` 拒绝（不把两条路径粘成假 URL）。
  const cleanUrlPart = urlPart.replace(/[\r\n]+/g, '')
  const effective =
    trimFirstPage && vars.page === 1 && cleanUrlPart.endsWith('/{{page}}')
      ? cleanUrlPart.slice(0, -'/{{page}}'.length)
      : cleanUrlPart
  const interpolated = interpolateUrl(effective, vars)
  // 页码角列表 `<a,b,c>`：在 key/js 求值之后、选项切分之前替换，只对 URL 段生效（矩阵行 `b-page-angle-list`）。
  const withPageList = expandPageAngleList(interpolated, typeof vars.page === 'number' ? vars.page : null)
  const verb = option?.method?.toUpperCase()
  const method: RequestPlan['method'] = verb === 'POST' || verb === 'HEAD' ? verb : 'GET'
  // 声明 charset 的 GET：query 段按该 charset 重编码（杰奇等 GBK 站，矩阵行 `b-opt-charset`）。
  // 先于绝对化：absUrl 的 new URL 会把中文百分号编码回 UTF-8，晚一步就覆盖掉目标字节。
  const urlRulePart =
    option?.charset !== undefined && method === 'GET' ? encodeQueryCharset(withPageList, option.charset) : withPageList
  // 插值前可能含占位符，不能靠 JSON.parse 判断。插值和默认 Content-Type 共用同一判据。
  const jsonBody = option?.body !== undefined && isJsonBodyText(option, option.headers ?? {})
  const body =
    option?.body === undefined || method === 'HEAD'
      ? undefined
      : interpolateUrl(option.body, vars, jsonBody ? escapeJsonString : undefined)
  const encodedBody =
    body === undefined || jsonBody || option?.charset === undefined ? body : encodeFormCharset(body, option.charset)
  return { method, withPageList, urlRulePart, jsonBody, body, encodedBody }
}

/** 相对 URL 按 baseUrl 解析，null 保留原形式。Native 首页可裁掉末尾的 /{{page}}。 */
export function assembleRequest(
  template: string,
  vars: Record<string, string | number>,
  baseUrl: string | null,
  opts?: { trimFirstPage?: boolean },
): RequestPlan {
  const { urlPart, option } = parseUrlOption(template)
  const { method, withPageList, urlRulePart, jsonBody, body, encodedBody } = requestParts(
    urlPart,
    option,
    vars,
    opts?.trimFirstPage,
  )
  const url = baseUrl === null ? urlRulePart : (absUrl(urlRulePart, baseUrl) ?? urlRulePart)
  const plan: RequestPlan = {
    url,
    ruleUrl: urlRulePart,
    method,
    headers: { ...(option?.headers ?? {}) },
    webView: option?.webView === true,
    ...(option?.webJs === undefined ? {} : { webJs: option.webJs }),
    ...(option?.js === undefined ? {} : { js: option.js }),
  }
  if (encodedBody !== undefined) plan.body = encodedBody
  if (option !== undefined) {
    // 保存已插值、尚未按 charset 重编码的声明。重访时仍由本函数编码一次，不固化动态头或脚本改写后的地址。
    const original = urlRulePart === withPageList || baseUrl === null ? url : (absUrl(withPageList, baseUrl) ?? url)
    plan.urlWithOptions = original + revisitSuffix(template.slice(urlPart.length), option, body, vars)
  }
  if (option?.charset !== undefined) plan.charset = option.charset
  const retry = typeof option?.retry === 'number' ? option.retry : Number(option?.retry ?? 0)
  if (Number.isFinite(retry) && retry > 0) plan.retry = Math.floor(retry)
  // POST 体默认 Content-Type：JSON 体（对象或字符串形态）补 application/json，字符串表单体补 urlencoded。
  if (plan.body !== undefined && !Object.keys(plan.headers).some((k) => k.toLowerCase() === 'content-type')) {
    plan.headers['Content-Type'] = jsonBody ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded'
  }
  return plan
}

/**
 * fetch init 姿态的单点（search-face / reading / bridge 都走这一份）：GET **不带 method 键**；POST 带 method 与插值后的 body；
 * HEAD 带 method 且**不带 body**。baseHeaders 打底，计划 headers 覆盖同名。
 */
export function fetchInitOf(
  plan: RequestPlan,
  baseHeaders?: Record<string, string>,
): {
  headers: Record<string, string>
  method?: string
  body?: string
  retry?: number
  webView?: boolean
  webJs?: string
  declaredCharset?: string
} {
  const init: {
    headers: Record<string, string>
    method?: string
    body?: string
    retry?: number
    webView?: boolean
    webJs?: string
    declaredCharset?: string
  } = {
    headers: overlayHeaders(baseHeaders ?? {}, plan.headers),
  }
  if (plan.retry !== undefined) init.retry = plan.retry
  // loginCheckJs 读原页时用同一份声明 charset（否则 GBK 源在 URL 选项里声明、响应头没 charset 时脚本看到乱码）。
  if (plan.charset !== undefined) init.declaredCharset = plan.charset
  if (plan.webView) init.webView = true
  if (plan.webJs !== undefined) init.webJs = plan.webJs
  if (plan.method === 'HEAD') init.method = 'HEAD'
  if (plan.method === 'POST') {
    init.method = 'POST'
    if (plan.body !== undefined) init.body = plan.body
  }
  return init
}

/** URL 绝对化与选项后缀那一族的 re-export：实现住 url.ts（url.ts 用来拆 request ↔ bridge 的环）；既有 import 路径保持可用。 */
export { absUrlKeepOption, splitUrlOption, stripUrlOption } from './url.js'

/** 只比较地址（如重定向前后），不含请求选项。 */
export function canonUrl(u: string, base?: string): string {
  return normalizeAddress(splitUrlOption(u).url, base)
}

const TEMPORARY_PARAM =
  /^(?:token|access_token|sign|sig|signature|expires|timestamp|x-amz-(?:signature|date|expires))(?:=|$)/i

function normalizeAddress(url: string, base?: string, cache = false): string {
  try {
    const address = new URL(url, base)
    if (cache && address.search !== '') {
      // 删除签名时保留其余参数的原始转义。searchParams 重编码会把不同的 GBK 章节键都变成替换字符。
      address.search = address.search
        .slice(1)
        .split('&')
        .filter((part) => !TEMPORARY_PARAM.test(part))
        .join('&')
    }
    return address.href
  } catch {
    return url
  }
}

/** 目录边界与发现去重按资源判等。同址 POST 靠请求体区分，WebView、重试和请求头只影响取法。
 *  在整份目录上建索引时不执行钩子，也不为未访问的条目重复报告选项错误。 */
export function requestKey(raw: string, purpose: 'resource' | 'cache' = 'resource'): string {
  const { url: bare, suffix } = splitUrlOption(raw)
  if (suffix === null && !bare.includes('{{')) return normalizeAddress(bare, undefined, purpose === 'cache')
  const obj = suffix === null ? undefined : parseObjectJson(suffix.slice(suffix.indexOf('{')))
  const { method, urlRulePart, encodedBody } = requestParts(bare, obj === undefined ? undefined : optionOf(obj), {})
  const url = normalizeAddress(urlRulePart, undefined, purpose === 'cache')
  return method === 'GET' ? url : JSON.stringify([method, url, encodedBody ?? ''])
}

export { assembleRequest as buildSearchRequest }
