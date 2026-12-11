/**
 * JavaBridge 协议表：**唯一登记点**。每行 = 方法名 · sync/async · 沙箱挂载点 · 宿主实现。类型面、BOOTSTRAP 名单、
 * 宿主分派与 worker 路由谓词全部从表派生（sync = 一行；async = 一行 + `bridge`）。本文件不进 engine barrel。
 */
import crypto from 'node:crypto'
import type { EngineValue, EvalContext, Facet, SegmentLoc } from './types.js'
import { JsSandboxError } from './errors.js'
import { defaultChineseConverter } from './chinese-convert.js'
import { SymmetricCryptoEngine } from './crypto.js'
import { responseOf } from './host-object.js'
import type { ResponseHost } from './host-object.js'
import { URL_OPTION_SPLIT } from './template.js'
import { subRuleOf } from './compiler.js'
import { lruInsert, lruTouch } from './lru.js'
import type { SubRule } from './compiler.js'
import type { EvaluateRef } from './js-sandbox.js'
import type { SourceSession } from './session.js'
import { createFileStore } from './stores.js'
import { getRuleVar, setRuleVar } from './variables.js'
import { parseCookieString } from '@dsh-novel/shared/cookies.js'
import {
  absolutizeUrl,
  base64Decode,
  base64Encode,
  base64EncodeBytes,
  digestBase64,
  digestHex,
  engineValueToString,
  engineValueToStrings,
  fmtTime,
  hMacBase64,
  hMacHex,
  hexDecodeToString,
  hexEncodeToString,
  javaDecode,
  javaEncode,
  md5Hex,
  md5Hex16,
  textOf,
  toNumChapter,
  unescapeHtml4,
  uriEncode,
} from './js-utils.js'

/** 协议实现的全部闭包依赖——每次求值构造一个 */
export interface BridgeDeps {
  ctx: EvalContext
  code: string
  loc: SegmentLoc
  facet: Facet
  /** 上一段结果序列化——getString* 的默认基内容 */
  result: string
  session: SourceSession
  /** cookie/源变量的按源隔离键（source 优先，缺则 baseUrl，再缺为空串） */
  sourceKey: string
  evaluateRef: EvaluateRef | undefined
  /** setContent 覆盖基内容（null = 未覆盖 → 用 result） */
  contentBase: string | null
  /** loginCheckJs 注入的响应对象（java.getStrResponse 无参/null 时可免二次请求直接复用） */
  resultHost?: ResponseHost
}

/** 沙箱侧挂载点 */
type Mount =
  | { readonly obj: 'java' }
  | { readonly obj: 'cookie'; readonly as: string }
  | { readonly obj: 'source'; readonly as: string }
  | { readonly obj: 'cache'; readonly as: string }

/** 表行 make 的返回签名约束（具体参数类型逐行精确声明，供 JavaBridge 推导） */
type HostFn = (...args: never[]) => unknown

/** 异步行在沙箱侧的同步桥壳形态（`asyncBridgeSource` 按它生成源码）：`body` 数据面是 body 串；`response`
 *  需 `materialize` 包成响应方法壳；`raw` 数据面即脚本要的形状；`connect` 额外包 `raw()/url()` 同值的壳。 */
export type BridgeShape = 'body' | 'response' | 'responseList' | 'raw' | 'connect'

export interface AsyncBridgeSpec {
  shim: BridgeShape
  /** 直接挂在 `g.java` 上的属性名；null = 只经别的入口到达（`java.get` 双参 / `URL.openConnection`） */
  mountAs: string | null
  /** 证明该行可达写法会被 `SYNC_WORKER_RE` 认出的脚本片段（测试逐行钉住；认不出时主线程抛哨兵，脚本自己的
   *  try/catch 会把它吞成 undefined）。 */
  routeProbe: string
  /** 本行在 `SYNC_WORKER_RE` 里的那一支（松散正则原文）：必须作为**正则**认得出本行的 routeProbe
   *  （挂空即该行写法退化成主线程撞哨兵单点兜底）。 */
  routePattern: string
}

interface JavaMethod<N extends string, F extends HostFn> {
  readonly name: N
  /** sync（缺省）：宿主同步返回；async：返回 Promise（沙箱侧由 `bridge` 生成同步桥） */
  readonly mode?: 'async'
  readonly bridge?: AsyncBridgeSpec
  readonly mount: Mount
  /** 宿主实现工厂：闭包捕获 deps；返回的函数即桥方法（内部自带 String()/Number() 防御转换） */
  readonly make: (d: BridgeDeps) => F
}

function method<N extends string, F extends HostFn>(
  name: N,
  mount: Mount,
  make: (d: BridgeDeps) => F,
  mode?: 'async',
  bridge?: AsyncBridgeSpec,
): JavaMethod<N, F> {
  return {
    name,
    ...(mode === undefined ? {} : { mode }),
    ...(bridge === undefined ? {} : { bridge }),
    mount,
    make,
  }
}

/** java.getString* 的递归求值（evaluateRef 未注入 → 宁炸不猜）。`content` 是**显式基内容**（优先于上一段
 *  结果），null/undefined 回落到 contentBase ?? result。 */
function evalRule(d: BridgeDeps, sub: SubRule, content?: unknown): EngineValue {
  if (!d.evaluateRef) {
    throw new JsSandboxError(`java 递归求值需要引擎接线（evaluateRef 未注入，规则: ${JSON.stringify(sub.rule)}）`, {
      ...d.loc,
      facet: d.facet,
      script: d.code,
    })
  }
  const base = content === undefined || content === null ? d.contentBase ?? d.result : content
  return d.evaluateRef(sub, base)
}

function evalSubRule(d: BridgeDeps, rule: unknown, content?: unknown): EngineValue {
  return evalRule(d, subRuleOf(textOf(rule), d.facet), content)
}

/** getString / getStringList 的实参分派：`(rule)` 缺省反转义、不绝对化；`(rule, unescape)` 第二参布尔是
 *  「再做一次 HTML 反转义」；`(rule, content, isUrl)` 第二参是基内容、第三参才是 isUrl。 */
function parseGetStringArgs(arg2?: unknown, arg3?: unknown): { content?: unknown; isUrl: boolean; unescape: boolean } {
  if (typeof arg2 === 'boolean') return { content: undefined, isUrl: false, unescape: arg2 }
  return { content: arg2, isUrl: arg3 === true, unescape: true }
}

/** 脚本网络方法的 header 实参：JSON 串或对象字面量两形态；认不出就点名，不静默丢意图。 */
function parseHeaderArg(d: BridgeDeps, method: string, arg: unknown): Record<string, string> | undefined {
  if (arg === null || arg === undefined) return undefined
  if (typeof arg === 'string' && arg.trim() === '') return undefined
  if (typeof arg === 'string') {
    try { return JSON.parse(arg) as Record<string, string> } catch {
      throw new JsSandboxError(`${method} 的 header 参数不是 JSON：${arg.slice(0, 60)}`, { ...d.loc, facet: d.facet, script: d.code })
    }
  }
  if (typeof arg === 'object') return arg as Record<string, string>
  throw new JsSandboxError(`${method} 的 header 参数形状不支持：${typeof arg}`, { ...d.loc, facet: d.facet, script: d.code })
}

/**
 * 脚本面 cookie 读口的 **tag 形态**（`cookie.getCookie(urlOrHost)` / `java.getCookie(tag)`）：宿主契约里
 * tag 是请求地址/域名，返回该 tag 的整串 cookie；本仓 cookie 按域存在 HTTP jar 里，读口是
 * `httpCookies.headerFor(url)`，故先把 tag 补成可解析的 URL 再读。
 *
 * 认地址的判据窄而确定：带 `://` 当 URL；不带 scheme 但形如 `host[:port][/path]`（无空白、至少一个点、
 * 不含 `=`/`;`/`,`）当域名补 https/http 两种 scheme 各试一次。都不像地址 → 回落到旧的按名读（垫片
 * 兼容口径，且这种 tag 本来就不是宿主契约里的形态）。
 * 只读不建：tag 没有 cookie 就是空串，不做任何「顺手建表」的动作。`jarTableFallback`（`java.getCookie`
 * 无 key 的旧近似：tag 不进判据）在空 tag / 认不出地址 / 地址读空三档都回落整表拼串——与 HEAD 的
 * 「无 key 取整表」同口径；cookie 垫片不回落。
 */
function cookieTextForTag(d: BridgeDeps, tag: string, jarTableFallback = false): string {
  const raw = tag.trim()
  const header = (url: string): string => {
    try { return d.ctx.httpCookies?.headerFor(url) ?? '' } catch { return '' }
  }
  const joinJar = (): string => {
    const parts: string[] = []
    for (const [k, v] of jar(d)) parts.push(`${k}=${v}`)
    return parts.join('; ')
  }
  if (raw === '') return jarTableFallback ? joinJar() : ''
  // 三档是互斥出口：URL 形态 / 域名形态 / 其余（按名读）。声明式给值，不留「先赋空再覆盖」的死赋值。
  const fromTag = /^https?:\/\//i.test(raw)
    ? header(raw)
    : /^[a-z0-9._-]+(?::\d+)?(?:\/.*)?$/i.test(raw) && raw.includes('.') && !/[=;,]/.test(raw)
      ? header(`https://${raw.replace(/^\/+/, '')}`) || header(`http://${raw.replace(/^\/+/, '')}`)
      : undefined
  if (fromTag === undefined) {
    const byName = jar(d).get(raw) ?? ''
    return byName === '' && jarTableFallback ? joinJar() : byName
  }
  // java.getCookie 的 tag 读口带着旧近似（jar 按源、无域）——tag 没有 cookie 时回落到整表拼串；
  // cookie 垫片不回落：垫片的 tag 形态只认 HTTP jar，读不到就是读不到。
  if (fromTag === '' && jarTableFallback) return joinJar()
  return fromTag
}

/**
 * tag 上单个 cookie 值。顺序是**垫片优先、HTTP jar 兜底**（与既有口径一致，也别反转）：源脚本常用
 * `cookie.setCookie(name, value)` 先写入垫片，再用 `cookie.getKey(url, name)` 读回来——垫片是脚本自己
 * 写的，它比站点回传的 cookie 更贴近脚本意图；两处都没有就是空串（不抛、不合成）。
 */
function cookieValueForKey(d: BridgeDeps, tag: string, key: string): string {
  if (key === '') return ''
  const fromShim = jar(d).get(key)
  if (fromShim !== undefined && fromShim !== '') return fromShim
  const fromTag = parseCookieString(cookieTextForTag(d, tag))[key]
  return fromTag === undefined ? '' : fromTag
}

const jar = (d: BridgeDeps): Map<string, string> => d.session.cookieJar(d.sourceKey)
const sourceVars = (d: BridgeDeps): Map<string, string> => d.session.sourceVars(d.sourceKey)
const sourceCache = (d: BridgeDeps): Map<string, string> => d.session.cacheStore(d.sourceKey)

/**
 * JavaBridge 协议表：行序即文档序（网络 / 变量 / 递归求值 / 工具 / 垫片分组）。过线实参的字符串化：
 * 协议行的形参类型是**脚本契约的窄镜像**，运行时拿到的是引导层 JSON.parse 的原值——脚本常把上一段的值
 * （JSONPath 单元素数组、数字）直接递进来，故每一步 String() 都是运行时防线；写法收口到 `textOf`。
 */
export const JAVA_PROTOCOL = [
  // ── 网络 ────────────────────────────────────────────────────────────
  method('ajax', { obj: 'java' }, (d) => (url: unknown): Promise<string> => {
    const fetchFn = d.ctx.fetch
    if (!fetchFn) {
      throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    // 参数按 String 形参强制转换：`java.ajax(result)` 传进来的常是上一段的值——JSONPath 给单元素数组时按
    // toString 拼成 URL；直接把原值交给请求组装层会在 template.replace 处抛「is not a function」。
    // null/undefined 不猜成 "null" 去打站点，点名参数缺失。
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.ajax 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
    }
    // 如实失败：ajax 不挂任何 rejection 防线——主线程在发起宿主调用前抛哨兵、worker 同步返回，两条路
    // 都不产生悬空 Promise；`acquireRejectionGuard` 是常驻最后防线，管的是脚本自建的异步工作。
    return fetchFn(textOf(url)).then((r) => r.body)
  }, 'async', {
    shim: 'body',
    mountAs: 'ajax',
    routeProbe: 'java.ajax("https://m.example.com")',
    routePattern: String.raw`\.ajax\s*\(`,
  }),
  // java.connect：返回带结果对象的响应，与 ajax 只差一层壳。header JSON 经 parseHeaderArg 叠到源级头之后
  // （与 post 同口径）；不把异常塞进 body——错误文本冒充正文是最高罪（矩阵 `h-java-connect`）。
  // `url` 给落地地址（重定向后末次请求）。
  method('connect', { obj: 'java' }, (d) => async (url: unknown, header?: unknown): Promise<{ url: string; body: string }> => {
    const fetchFn = d.ctx.fetch
    if (!fetchFn) {
      throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.connect 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const hdrs = parseHeaderArg(d, 'java.connect', header)
    const u = textOf(url)
    return fetchFn(u, hdrs).then((r) => ({ url: r.finalUrl ?? u, body: r.body }))
  }, 'async', {
    shim: 'connect',
    mountAs: 'connect',
    routeProbe: 'java.connect("https://m.example.com")',
    routePattern: String.raw`java\s*\.\s*connect\s*\(`,
  }),
  // java.ajaxAll(urlList[, skipRateLimit]) → 并发抓取 URL 列表并返回 StrResponse[]（供晋江等源多请求合并）
  method('ajaxAll', { obj: 'java' }, (d) => async (urlList: unknown): Promise<ResponseHost[]> => {
    const fetchFn = d.ctx.fetch
    if (!fetchFn) {
      throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const urls = Array.isArray(urlList) ? urlList : urlList === null || urlList === undefined ? [] : [urlList]
    return Promise.all(urls.map(async (u) => {
      const urlStr = textOf(u)
      const r = await fetchFn(urlStr)
      return responseOf({ url: r.finalUrl ?? urlStr, statusCode: 200, headers: {}, cookies: {}, body: r.body })
    }))
  }, 'async', {
    shim: 'responseList',
    mountAs: 'ajaxAll',
    routeProbe: 'java.ajaxAll(["https://m.example.com"])',
    routePattern: String.raw`java\s*\.\s*ajaxAll\s*\(`,
  }),
  // java.getStrResponse([url/js, ...])：带 http(s) URL 时重发请求拿响应对象；缺参或 null 时若 resultHost 状态正常直接复用
  method('getStrResponse', { obj: 'java' }, (d) => async (urlOrJs?: unknown): Promise<ResponseHost> => {
    if (typeof urlOrJs === 'string' && /^https?:\/\//i.test(urlOrJs.trim())) {
      const u = urlOrJs.trim()
      if (d.ctx.fetchGet) return responseOf({ ...(await d.ctx.fetchGet(u)) })
      if (d.ctx.fetch) {
        const r = await d.ctx.fetch(u)
        return responseOf({ url: r.finalUrl ?? u, statusCode: 200, headers: {}, cookies: {}, body: r.body })
      }
      throw new JsSandboxError('该源未提供网络能力（ctx.fetchGet/ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (d.resultHost !== undefined && d.resultHost.statusCode < 400) return d.resultHost
    const fallbackUrl = d.ctx.baseUrl
    if (fallbackUrl !== undefined && /^https?:\/\//i.test(fallbackUrl)) {
      if (d.ctx.fetchGet) return responseOf({ ...(await d.ctx.fetchGet(fallbackUrl)) })
      if (d.ctx.fetch) {
        const r = await d.ctx.fetch(fallbackUrl)
        return responseOf({ url: r.finalUrl ?? fallbackUrl, statusCode: 200, headers: {}, cookies: {}, body: r.body })
      }
    }
    return responseOf({
      url: fallbackUrl ?? '',
      statusCode: 200,
      headers: {},
      cookies: {},
      body: d.contentBase ?? d.result,
    })
  }, 'async', {
    shim: 'response',
    mountAs: 'getStrResponse',
    routeProbe: 'java.getStrResponse("https://m.example.com")',
    routePattern: String.raw`java\s*\.\s*getStrResponse\s*\(`,
  }),
  method('initUrl', { obj: 'java' }, (d) => (): string => d.ctx.baseUrl ?? ''),
  // java.post：脚本以 POST 发请求、拿响应对象（`res.body()` / `res.cookies()`）。宿主侧返回数据面，
  // `.body()` 那层壳在 BOOTSTRAP 里包（跨 worker 只走 JSON）。headers 叠到源级头之上（同名后者覆盖）。
  method('post', { obj: 'java' }, (d) => async (
    url: unknown, body?: unknown, headersArg?: unknown,
  ): Promise<ResponseHost> => {
    const postFn = d.ctx.fetchPost
    if (!postFn) {
      throw new JsSandboxError('该源未提供 POST 网络能力（ctx.fetchPost 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.post 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const hdrs = parseHeaderArg(d, 'java.post', headersArg)
    const r = await postFn(textOf(url), body === null || body === undefined ? '' : textOf(body), hdrs)
    return responseOf({ ...r })
  }, 'async', {
    shim: 'response',
    mountAs: 'post',
    routeProbe: 'java.post("https://m.example.com", "a=1")',
    routePattern: String.raw`java\s*\.\s*post\s*\(`,
  }),
  // java.get 的 HTTP 重载：返回 `Connection.Response` 形状。单参变量 getter 走下面的 get 行，
  // BOOTSTRAP 按**实参个数**分派（显式 undefined 仍是双参 HTTP）。
  method('getHttp', { obj: 'java' }, (d) => async (
    url: unknown, headersArg?: unknown,
  ): Promise<ResponseHost> => {
    const getFn = d.ctx.fetchGet
    if (!getFn) {
      throw new JsSandboxError('该源未提供 GET 网络能力（ctx.fetchGet 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.get 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const hdrs = parseHeaderArg(d, 'java.get', headersArg)
    return responseOf({ ...(await getFn(textOf(url), hdrs)) })
  }, 'async', {
    shim: 'response',
    mountAs: null,
    routeProbe: 'java.get("https://m.example.com", {})',
    routePattern: String.raw`java\s*\.\s*get\s*\([^)]*,`,
  }),
  // java.net.URL.openConnection 的宿主口：跟重定向、可 GET/POST，返回原始字节。走 ctx.fetchConn（同一
  // 守门 fetcher），不给脚本开裸 socket。
  method('urlConn', { obj: 'java' }, (d) => async (
    req: unknown,
  ): Promise<{ url: string; statusCode: number; headers: Record<string, string>; cookies: Record<string, string>; bytes: number[] }> => {
    const connFn = d.ctx.fetchConn
    if (!connFn) {
      throw new JsSandboxError('该源未提供 URL 连接能力（ctx.fetchConn 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (req === null || typeof req !== 'object') {
      throw new JsSandboxError('java.net.URL.openConnection 参数为空或非对象', { ...d.loc, facet: d.facet, script: d.code })
    }
    const r = await connFn(req as { url: string; method?: string; headers?: Record<string, string>; body?: string })
    return { url: r.url, statusCode: r.statusCode, headers: r.headers, cookies: r.cookies, bytes: Array.from(r.body) }
  }, 'async', {
    shim: 'raw',
    mountAs: null,
    routeProbe: 'new java.net.URL("https://m.example.com").openConnection()',
    routePattern: String.raw`openConnection\s*\(`,
  }),
  // java.getWebViewUA：本仓的 WebView 只服务 webView 源，普通请求走 HTTP 客户端，故这里给的是我们实际
  // 发出去的那条 UA（不是浏览器内核 UA，属近似；矩阵 `h-java-webview-ua` 记差）。未接线时点名抛错。
  method('getWebViewUA', { obj: 'java' }, (d) => (): string => {
    if (!d.ctx.userAgent) {
      throw new JsSandboxError('java.getWebViewUA 取不到出站 UA（ctx.userAgent 未接线）', { ...d.loc, facet: d.facet, script: d.code })
    }
    return d.ctx.userAgent()
  }),
  // 输入脚本有拿 `getUserAgent() === getWebViewUA()` 探测特性集差异的形态；本仓两个方法同源，
  // 返回同一个值，这类探测恒落「相等」一侧。
  method('getUserAgent', { obj: 'java' }, (d) => (): string => {
    if (!d.ctx.userAgent) {
      throw new JsSandboxError('java.getUserAgent 取不到出站 UA（ctx.userAgent 未接线）', { ...d.loc, facet: d.facet, script: d.code })
    }
    return d.ctx.userAgent()
  }),
  // java.webView(url) / java.webView(html, url, js[, cacheFirst])：真浏览器渲染与脚本执行
  method('webView', { obj: 'java' }, (d) => async (...args: unknown[]): Promise<string> => {
    const fn = d.ctx.webView
    if (!fn) {
      throw new JsSandboxError('java.webView 需要真浏览器 WebView（ctx.webView 未接线）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (args.length <= 1) {
      const url = args[0]
      if (url === null || url === undefined) {
        throw new JsSandboxError('java.webView 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
      }
      return fn(textOf(url))
    }
    const htmlArg = args[0]
    const urlArg = args[1]
    const jsArg = args[2]
    const html = htmlArg === null || htmlArg === undefined ? '' : textOf(htmlArg)
    const url = urlArg === null || urlArg === undefined ? '' : textOf(urlArg)
    const webJs = jsArg === null || jsArg === undefined ? '' : textOf(jsArg)
    if (html === '' && url === '') {
      throw new JsSandboxError('java.webView 参数为空（html 与 url 均为空）', { ...d.loc, facet: d.facet, script: d.code })
    }
    return fn(url, {
      ...(html === '' ? {} : { html }),
      ...(webJs === '' ? {} : { webJs }),
    })
  }, 'async', {
    shim: 'raw',
    mountAs: 'webView',
    routeProbe: 'java.webView("https://m.example.com")',
    // 别名 webViewGetSource 由挂载清单登记（表里没有这个脚本拼写），其写法随本行路由
    routePattern: String.raw`java\s*\.\s*(?:webView|webViewGetSource)\s*\(`,
  }),
  // java.startBrowserAwait(url[, title[, refetchAfterSuccess[, html]]])：本仓是**无交互近似**——用真浏览器
  // 打开地址（或载入内联 html）后等页面自稳，返回页面正文。与桌面/安卓宿主的差别如实记在矩阵：
  // 宿主侧这一步是「打开给用户点返回」的交互闸，本仓没有交互面，故验证码/登录类用法仍会停在挑战页。
  // 返回值形状按字符串（宿主侧给的是响应对象；书源两种用法都有：直接用返回串，或忽略返回值再用
  // Java ajax 重取——后者不受影响）。
  method('startBrowserAwait', { obj: 'java' }, (d) => async (...args: unknown[]): Promise<string> => {
    const fn = d.ctx.webView
    if (!fn) {
      throw new JsSandboxError('java.startBrowserAwait 需要真浏览器 WebView（ctx.webView 未接线）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const urlArg = args[0]
    const url = urlArg === null || urlArg === undefined ? '' : textOf(urlArg).trim()
    // 第 3 参 refetchAfterSuccess 与第 2 参 title 是宿主交互面的口径，本仓无面可对；第 4 参内联 html 收下
    const htmlArg = args[3]
    const html = htmlArg === null || htmlArg === undefined ? '' : textOf(htmlArg)
    if (url === '' && html === '') {
      throw new JsSandboxError('java.startBrowserAwait 地址为空（url 与 html 均为空）', { ...d.loc, facet: d.facet, script: d.code })
    }
    return fn(url, html === '' ? {} : { html })
  }, 'async', {
    shim: 'raw',
    mountAs: 'startBrowserAwait',
    routeProbe: 'java.startBrowserAwait("https://m.example.com", "标题")',
    routePattern: String.raw`java\s*\.\s*startBrowserAwait\s*\(`,
  }),
  // java.importScript(url)：在线脚本加载（仅支持 http(s)，走 worker SAB 同步桥，32 条 LRU 缓存；拒绝本地路径）
  method('importScript', { obj: 'java' }, (d) => async (url: unknown): Promise<string> => {
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.importScript 参数为空', { ...d.loc, facet: d.facet, script: d.code })
    }
    const u = textOf(url).trim()
    if (!/^https?:\/\//i.test(u)) {
      throw new JsSandboxError(`java.importScript 仅支持 http(s) 地址：${u}`, { ...d.loc, facet: d.facet, script: d.code })
    }
    const cacheKey = `${d.ctx.source ?? d.ctx.baseUrl ?? ''}\0${u}`
    const hit = lruTouch(importScriptCache, cacheKey)
    if (hit !== undefined) return hit
    const fetchFn = d.ctx.fetch
    if (!fetchFn) {
      throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const { body } = await fetchFn(u)
    if (body.length <= IMPORT_SCRIPT_MAX_CHARS) {
      lruInsert(importScriptCache, cacheKey, body, IMPORT_SCRIPT_CACHE_MAX)
    }
    return body
  }, 'async', {
    shim: 'body',
    mountAs: 'importScript',
    routeProbe: 'java.importScript("https://m.example.com/lib.js")',
    routePattern: String.raw`importScript\s*\(`,
  }),
  // java.head(url, headers[, timeout])：HEAD 请求、**不跟重定向**——脚本要的正是跳转目标自身的响应头，
  // 跟了就拿不到 Location。数据面 = { url, statusCode, headers }。
  method('head', { obj: 'java' }, (d) => async (
    url: unknown, headersArg?: unknown,
  ): Promise<ResponseHost> => {
    const headFn = d.ctx.fetchHead
    if (!headFn) {
      throw new JsSandboxError('该源未提供 HEAD 请求能力（ctx.fetchHead 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    if (url === null || url === undefined) {
      throw new JsSandboxError('java.head 参数为空（脚本传进 null/undefined）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const hdrs = parseHeaderArg(d, 'java.head', headersArg)
    const r = await headFn(textOf(url), hdrs)
    return responseOf({ url: r.url, statusCode: r.statusCode, headers: r.headers, cookies: r.cookies ?? {}, body: '' })
  }, 'async', {
    shim: 'response',
    mountAs: 'head',
    routeProbe: 'java.head("https://m.example.com")',
    routePattern: String.raw`java\s*\.\s*head\s*\(`,
  }),
  // ── 沙箱变量（java.get/put）─────────────────────────────────────────
  // 未设 → **空串**（变量读的收口是「本表 → 大变量表 → 空串」三级回落）。不要返回 undefined：
  // 过 JSON 桥会变成 null，`String(java.get('x'))` 得到字面量 "null" 拼进密钥/URL，静默错值。
  method('get', { obj: 'java' }, (d) => (key: string): string =>
    getRuleVar(d.ctx, textOf(key)) ?? ''),
  method('put', { obj: 'java' }, (d) => (key: string, value: unknown): string =>
    setRuleVar(d.ctx, textOf(key), textOf(value))),
  // ── 递归求值（实参类型分派，见 parseGetStringArgs：二参布尔 = unescape 开关，三参布尔 = isUrl 绝对化）──────────
  method('getString', { obj: 'java' }, (d) => (rule: unknown, arg2?: unknown, isUrlArg?: unknown): string => {
    const { content, isUrl, unescape } = parseGetStringArgs(arg2, isUrlArg)
    let s = engineValueToString(evalSubRule(d, rule, content))
    // 次序：先 unescapeHtml4（缺省 true、只在含 '&' 时做），再按 isUrl 决定返回形态
    if (unescape) s = unescapeHtml4(s)
    if (isUrl) {
      // isUrl **不发请求**：空白回退 baseUrl，否则按 base 绝对化（差异记在矩阵 h-abs-urls）
      return s.trim() === '' ? d.ctx.baseUrl ?? '' : absolutizeUrl(d.ctx.baseUrl, s)
    }
    return s
  }),
  method('getStringList', { obj: 'java' }, (d) => (rule: unknown, content?: unknown, isUrlArg?: unknown): string[] => {
    const list = engineValueToStrings(evalSubRule(d, rule, content))
    if (isUrlArg !== true) return list
    // isUrl 分支：逐项绝对化，非空且未见过才收（去重按产出序）
    const out: string[] = []
    for (const item of list) {
      const abs = absolutizeUrl(d.ctx.baseUrl, item)
      if (abs !== '' && !out.includes(abs)) out.push(abs)
    }
    return out
  }),
  method('getElements', { obj: 'java' }, (d) => (rule: string): Array<{ html: string; text: string }> => {
    const v = evalRule(d, subRuleOf(textOf(rule), d.facet, 'list'))
    if (v.kind === 'nodes') {
      return v.nodes.toArray().map((_, i) => ({ html: v.nodes.eq(i).toString(), text: v.nodes.eq(i).text() }))
    }
    // 非节点集产物（jsonpath/js 的 value/list）按条目如实映射——JSON 数据求值时
    // （`java.getElements('$.data[*]')`）条目文本即 html 上下文
    if (v.kind === 'list') return v.items.map((it) => ({ html: it, text: it }))
    if (v.kind === 'value') return [{ html: v.text, text: v.text }]
    return []
  }),
  // java.getElement：**节点面**（CSS/XPath，宿主走 getElements 分支）给完整 **Elements 集合**——脚本会
  // `list[0]`、`.size()`、`.get(i)` 或直接当列表返回（哔哩轻小说 bookList、爱丽丝书屋 `list[0].match`）；
  // 零命中给空集合（不是 null）。JSON/取值面维持单元素包装（宿主 `getObject` 是单值；现库无这类
  // 调用点，非节点产物按条目映射为单元素）。null 留给上游 Miss；matches（正则行）没有元素形态 → null。
  method('getElement', { obj: 'java' }, (d) =>
    (rule: string): Array<{ html: string; text: string }> | { html: string; text: string } | null => {
      const v = evalRule(d, subRuleOf(textOf(rule), d.facet, 'list'))
      if (v.kind === 'miss') return null
      if (v.kind === 'nodes') {
        return v.nodes.toArray().map((_, i) => ({ html: v.nodes.eq(i).toString(), text: v.nodes.eq(i).text() }))
      }
      const text = v.kind === 'list' ? v.items.at(0) : v.kind === 'value' ? v.text : undefined
      return text === undefined ? null : { html: text, text }
    }),
  method('setContent', { obj: 'java' }, (d) => (content: unknown): void => {
    // 后续 getString* 以设定内容为基，而非上一段 result
    d.contentBase = content === null || content === undefined ? null : textOf(content)
  }),
  // ── 纯工具（实现走 js-utils，可直测）────────────────────────────────
  method('timeFormat', { obj: 'java' }, () => (ts: number | string): string => fmtTime(ts, false)),
  method('timeFormatUTC', { obj: 'java' }, () => (ts: number | string): string => fmtTime(ts, true)),
  method('base64Encode', { obj: 'java' }, () => (s: string): string => base64Encode(textOf(s))),
  method('base64EncodeBytes', { obj: 'java' }, () => (bytes: number[]): string => base64EncodeBytes(bytes)),
  method('base64Decode', { obj: 'java' }, () => (s: string): string => base64Decode(textOf(s))),
  method('base64Decoder', { obj: 'java' }, () => (s: string): string => base64Decode(textOf(s))),
  method('md5Encode', { obj: 'java' }, () => (s: string): string => md5Hex(textOf(s))),
  method('md5Encode16', { obj: 'java' }, () => (s: string): string => md5Hex16(textOf(s))),
  method('md5Bytes', { obj: 'java' }, () => (s: unknown): number[] => {
    const input = Array.isArray(s)
      ? Uint8Array.from(s.map((n) => (Number(n) || 0) & 0xff))
      : Buffer.from(textOf(s), 'utf8')
    return Array.from(crypto.createHash('md5').update(input).digest())
  }),
  // ── 摘要 / HMAC 族（实参都是 data 在前）────────────────────────────────
  method('digestHex', { obj: 'java' }, () => (data: string, algorithm: string): string =>
    digestHex(textOf(data), textOf(algorithm))),
  method('digestBase64Str', { obj: 'java' }, () => (data: string, algorithm: string): string =>
    digestBase64(textOf(data), textOf(algorithm))),
  // 名字大写 H 是**原样保留的畸形名**（`HMacHex` / `HMacBase64`）——脚本里怎么写就得怎么 callable
  method('HMacHex', { obj: 'java' }, () => (data: string, algorithm: string, key: string): string =>
    hMacHex(textOf(data), textOf(algorithm), textOf(key))),
  method('HMacBase64', { obj: 'java' }, () => (data: string, algorithm: string, key: string): string =>
    hMacBase64(textOf(data), textOf(algorithm), textOf(key))),
  // 章节标题中文数字规整（输入脚本有用它把「第五百章」写成「第500章」的形态）
  method('toNumChapter', { obj: 'java' }, () => (s: string): string => toNumChapter(textOf(s))),
  // 繁简转换（opencc-js t↔cn，按需惰性初始化词典）
  method('t2s', { obj: 'java' }, () => (s: unknown): string =>
    s === null || s === undefined ? '' : defaultChineseConverter.t2s(textOf(s))),
  method('s2t', { obj: 'java' }, () => (s: unknown): string =>
    s === null || s === undefined ? '' : defaultChineseConverter.s2t(textOf(s))),
  // `java.encodeURI` 走 URLEncoder 表单口径（空格→`+`、保留集 `A-Za-z0-9-_.*`），第二参只决定字节编码；
  // 与请求层的 `encodeFormCharset` 是两条语义。非串/空串按缺省 UTF-8，认不出的编码名点名抛。
  method('encodeURI', { obj: 'java' }, () => (s: string, charset?: unknown): string =>
    uriEncode(textOf(s), charset === undefined || charset === null ? undefined : textOf(charset))),
  method('hexDecodeToString', { obj: 'java' }, () => (hex: string): string => hexDecodeToString(textOf(hex))),
  method('hexEncodeToString', { obj: 'java' }, () => (utf8: string): string => hexEncodeToString(textOf(utf8))),
  // ── 对称加解密桥（AES/DES/DESede，支持 string 与 byte[] 密钥/IV）──────
  method('aesBase64DecodeToString', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): string =>
      runCrypto(d, transformation, key, iv, (eng) => eng.decryptStr(data))),
  method('aesDecryptToBytes', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): number[] =>
      runCrypto(d, transformation, key, iv, (eng) => Array.from(eng.decrypt(data)))),
  method('aesDecryptBase64ToBytes', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): number[] =>
      runCrypto(d, transformation, key, iv, (eng) => Array.from(eng.decryptBase64(textOf(data))))),
  method('aesDecryptHexToBytes', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): number[] =>
      runCrypto(d, transformation, key, iv, (eng) => Array.from(eng.decryptHex(textOf(data))))),
  method('aesEncryptToBytes', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown, charset?: unknown): number[] =>
      runCrypto(d, transformation, key, iv, (eng) => Array.from(eng.encrypt(
        data,
        charset === undefined || charset === null ? undefined : textOf(charset),
      )))),
  method('aesEncryptBase64', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown, charset?: unknown): string =>
      runCrypto(d, transformation, key, iv, (eng) => eng.encryptBase64(
        data,
        charset === undefined || charset === null ? undefined : textOf(charset),
      ))),
  method('aesEncryptHex', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): string =>
      runCrypto(d, transformation, key, iv, (eng) => eng.encryptHex(data))),
  method('aesEncryptStr', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, transformation?: unknown, iv?: unknown): string =>
      runCrypto(d, transformation, key, iv, (eng) => eng.encryptStr(data))),
  method('tripleDESEncodeBase64Str', { obj: 'java' }, (d) =>
    (data: unknown, key: unknown, mode?: unknown, padding?: unknown, iv?: unknown): string => {
      const m = mode === undefined || mode === null || textOf(mode) === '' ? 'CBC' : textOf(mode)
      const p = padding === undefined || padding === null || textOf(padding) === '' ? 'PKCS5Padding' : textOf(padding)
      return runCrypto(d, `DESede/${m}/${p}`, key, iv, (eng) => eng.encryptBase64(data))
    }),
  // ── cookie 垫片（挂 cookie.getCookie/setCookie/removeCookie/replaceCookie/getKey）─────────
  // 单参读口是**tag 形态**（宿主语义：tag 是请求地址/域名，返回该 tag 的整串 cookie；本仓由
  // `httpCookies.headerFor(url)` 兑现）。`cookie.getCookie(name)` 那种「按名读」不是宿主契约，
  // 只在 tag 认不出是地址时才回落——认成地址就不会再落到按名分支。
  method('cookieGet', { obj: 'cookie', as: 'getCookie' }, (d) => (tag: string): string | null => {
    const text = cookieTextForTag(d, textOf(tag))
    return text === '' ? null : text
  }),
  method('cookieSet', { obj: 'cookie', as: 'setCookie' }, (d) => (name: string, value: string): void => {
    jar(d).set(textOf(name), textOf(value))
  }),
  method('cookieRemove', { obj: 'cookie', as: 'removeCookie' }, (d) => (name: string): void => {
    jar(d).delete(textOf(name))
  }),
  method('cookieReplace', { obj: 'cookie', as: 'replaceCookie' }, (d) => (url: string, raw: string): void => {
    const target = textOf(url).trim()
    const rawText = textOf(raw)
    const j = jar(d)
    for (const [k, v] of Object.entries(parseCookieString(rawText))) j.set(k, v)
    if (d.ctx.httpCookies !== undefined && target !== '') {
      const httpUrl = /^https?:\/\//i.test(target)
        ? target
        : /^[a-z0-9._-]+(?::\d+)?(?:\/.*)?$/i.test(target) && target.includes('.') && !/[=;,]/.test(target)
          ? `https://${target.replace(/^\/+/, '')}`
          : ''
      if (httpUrl !== '') {
        try { d.ctx.httpCookies.setCookie(httpUrl, rawText) } catch { /* 单测未接 jar 时忽略 */ }
      }
    }
  }),
  method('cookieKey', { obj: 'cookie', as: 'getKey' }, (d) => (tag: string, key: string): string =>
    cookieValueForKey(d, textOf(tag), textOf(key))),
  // java.getCookie(tag[, key])：与 cookie.getCookie 同一 tag 口径（唯一实现是 cookieTextForTag /
  // cookieValueForKey）；无 key 时给 tag 的整串 cookie，有 key 时给该 tag 上的单个值。
  method('getCookie', { obj: 'java' }, (d) => (tag: string, key?: unknown): string => {
    const text = key === undefined || key === null || textOf(key) === ''
      ? cookieTextForTag(d, textOf(tag), true)
      : cookieValueForKey(d, textOf(tag), textOf(key))
    return text
  }),
  // ── 源级状态（挂 source.getVariable/setVariable/get/put 与 cache.*）─────
  // 口径是**三处独立存储**：单串槽 / 键值表 / 缓存表，按源建档、互不串味。不要合并成一张 Map，
  // 否则 setVariable 会清掉键值表或缓存（见 SourceSession 注释）。
  method('sourceGetVariable', { obj: 'source', as: 'getVariable' }, (d) => (): string =>
    d.session.sourceString(d.sourceKey)),
  method('sourceSetVariable', { obj: 'source', as: 'setVariable' }, (d) => (value: string | null | undefined): void => {
    d.session.setSourceString(d.sourceKey, value === null || value === undefined ? null : textOf(value))
  }),
  method('sourceVarGet', { obj: 'source', as: 'get' }, (d) => (key: string): string =>
    sourceVars(d).get(textOf(key)) ?? ''),
  method('sourceVarPut', { obj: 'source', as: 'put' }, (d) => (key: string, value: string): string => {
    const v = textOf(value)
    sourceVars(d).set(textOf(key), v)
    return v          // put 返回写入的值（脚本有 `var x = source.put(k,v)` 的连写形态）
  }),
  // ── cache 垫片（最小仿真：按源隔离的进程内键值表；搜索面写、目录面读的跨面形态要求它跨面存活）──
  method('cacheGet', { obj: 'cache', as: 'get' }, (d) => (key: string): string | null =>
    sourceCache(d).get(textOf(key)) ?? null),
  method('cachePut', { obj: 'cache', as: 'put' }, (d) => (key: string, value: unknown): void => {
    sourceCache(d).set(textOf(key), value === null || value === undefined ? '' : textOf(value))
  }),
  method('cacheDelete', { obj: 'cache', as: 'delete' }, (d) => (key: string): void => {
    sourceCache(d).delete(textOf(key))
  }),
  // ── cache 内存三别名（putMemory/getFromMemory/deleteMemory）──
  // 内存/磁盘分层在本仓不存在：三个别名与 get/put/delete 同存储，只为输入脚本的调用名而存在。
  method('cachePutMemory', { obj: 'cache', as: 'putMemory' }, (d) => (key: string, value: unknown): void => {
    sourceCache(d).set(textOf(key), value === null || value === undefined ? '' : textOf(value))
  }),
  method('cacheGetFromMemory', { obj: 'cache', as: 'getFromMemory' }, (d) => (key: string): string | null =>
    sourceCache(d).get(textOf(key)) ?? null),
  method('cacheDeleteMemory', { obj: 'cache', as: 'deleteMemory' }, (d) => (key: string): void => {
    sourceCache(d).delete(textOf(key))
  }),
  // ── 纯工具（续）────────────────────────────────────────────────────
  // randomUUID：小写带连字符（crypto.randomUUID），输入脚本用它生成 device id
  method('randomUUID', { obj: 'java' }, () => (): string => crypto.randomUUID()),
  // ── 字节组（strToBytes / hex·base64 ToByteArray）─────────────────────
  // 脚本侧字节统一用 number[]（0-255）：JSON 可序列化（跨 SAB RPC 安全）、`& 0xff` 语义不变。
  method('strToBytes', { obj: 'java' }, () => (s: string, charset?: string): number[] =>
    Array.from(javaEncode(textOf(s), charset ?? 'UTF-8'))),
  method('hexDecodeToByteArray', { obj: 'java' }, () => (hex: string): number[] => {
    const clean = textOf(hex).trim()
    if (clean === '' ) return []
    if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
      throw new JsSandboxError(`hexDecodeToByteArray：非法 hex 串（长度 ${clean.length}）`, { facet: 'rule', segmentIndex: -1, segmentRaw: clean.slice(0, 64), script: '' })
    }
    return Array.from(Buffer.from(clean, 'hex'))
  }),
  method('base64DecodeToByteArray', { obj: 'java' }, () => (b64: string): number[] =>
    Array.from(Buffer.from(textOf(b64), 'base64'))),
  // bytesToStr：与 strToBytes 互逆（输入脚本有 AES 解密链 `java.bytesToStr(crypto.decrypt(x))`），默认 UTF-8。
  method('bytesToStr', { obj: 'java' }, () => (bytes: unknown, charset?: unknown): string => {
    if (!Array.isArray(bytes) && !(bytes instanceof Uint8Array)) {
      throw new JsSandboxError(`bytesToStr 参数不是字节数组（${typeof bytes}）`, { facet: 'rule', segmentIndex: -1, segmentRaw: textOf(bytes).slice(0, 64), script: '' })
    }
    const buf = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes as number[])
    const cs = charset === undefined || charset === null || textOf(charset) === '' ? 'UTF-8' : textOf(charset)
    return javaDecode(buf, cs)
  }),
  // ── 文件下载（downloadFile / readTxtFile）───────────────────────────
  // **进程内暂存**（非真实磁盘）：刻意**不暴露真实文件系统**（书源脚本可读任意本地路径 = 数据外泄面）。
  // 路径 `/dsh-cache/<md5>.<ext>` 对脚本是不透明令牌（只被传回 readTxtFile）。downloadFile 需要网络 →
  // async 行：主线程抛哨兵换 worker 同步桥（与 java.ajax 同款）。
  method('downloadFile', { obj: 'java' }, (d) => async (url: string): Promise<string> => {
    const raw = d.ctx.fetchRaw
    if (!raw) {
      throw new JsSandboxError('该源未提供二进制抓取能力（ctx.fetchRaw 缺失）', { ...d.loc, facet: d.facet, script: d.code })
    }
    const u = textOf(url)
    // 选项后缀 `,{…}` 不参与文件名推断——分界式与 services/http/request.ts 同源（此处只剥不解释）
    const cut = URL_OPTION_SPLIT.exec(u)
    const clean = (cut === null ? u : u.slice(0, cut.index)).trimEnd()
    // 路径段（split 恒有首段）里推扩展名；取不到段或没有扩展名都落到既有的 `.bin` 缺省
    const head = clean.split(/[?#]/).at(0)
    const ext = (head === undefined ? null : /\.[A-Za-z0-9]{1,6}$/.exec(head))?.[0] ?? '.bin'
    const bytes = await raw(u)
    const path = `/dsh-cache/${md5Hex(u)}${ext}`
    storeFile(path, bytes)
    return path
  }, 'async', {
    shim: 'body',
    mountAs: 'downloadFile',
    routeProbe: 'java.downloadFile("https://m.example.com/a.png")',
    routePattern: String.raw`downloadFile\s*\(`,
  }),
  method('readTxtFile', { obj: 'java' }, () => (path: string, charset?: string): string => {
    const bytes = fileStore.get(textOf(path))
    if (bytes === undefined) {
      throw new JsSandboxError(`readTxtFile：文件不存在（只支持本进程 downloadFile 的产物，未暴露真实文件系统）：${textOf(path)}`, { facet: 'rule', segmentIndex: -1, segmentRaw: textOf(path).slice(0, 200), script: '' })
    }
    return javaDecode(bytes, charset ?? 'UTF-8')
  }),
] as const

const IMPORT_SCRIPT_CACHE_MAX = 32
const IMPORT_SCRIPT_MAX_CHARS = 2 * 1024 * 1024
const importScriptCache = new Map<string, string>()

/** 临时文件暂存表的条数与单文件上限算式住 `stores.ts` 的 `createFileStore`。 */
const fileStore = createFileStore({ entries: 64, bytes: 64 * 1024 * 1024 })

function storeFile(path: string, bytes: Uint8Array): void {
  try {
    fileStore.put(path, bytes)
  } catch (e) {
    // 错误形状保持原样：JsSandboxError 带段级定位，文案以 downloadFile 前缀起头
    throw new JsSandboxError(`downloadFile：${(e as Error).message}`, {
      facet: 'rule', segmentIndex: -1, segmentRaw: path, script: '',
    })
  }
}

function runCrypto<T>(
  d: BridgeDeps,
  transformation: unknown,
  key: unknown,
  iv: unknown,
  fn: (engine: SymmetricCryptoEngine) => T,
): T {
  try {
    const engine = new SymmetricCryptoEngine(
      textOf(transformation ?? 'AES/CBC/PKCS5Padding'),
      key,
      iv,
    )
    return fn(engine)
  } catch (e) {
    throw new JsSandboxError(e instanceof Error ? e.message : textOf(e), {
      ...d.loc,
      facet: d.facet,
      script: d.code,
    })
  }
}

type AnyJavaMethod = (typeof JAVA_PROTOCOL)[number]

export type JavaBridge = { [E in AnyJavaMethod as E['name']]: ReturnType<E['make']> }

const PROTOCOL_INDEX = new Map<string, AnyJavaMethod>()
for (const row of JAVA_PROTOCOL) PROTOCOL_INDEX.set(row.name, row)

/** 沙箱引导用挂载清单（从表派生） */
export const SANDBOX_MOUNTS = {
  javaSync: JAVA_PROTOCOL.flatMap((r) => (r.mount.obj === 'java' && r.mode !== 'async' ? [r.name] : [])),
  /** java 对象上的异步方法：{ name: 宿主调用名, target: 脚本属性名 }（由 `asyncMountSource` 生成挂载行）。
   *  别名（webViewGetSource）只能在此登记——表里只有宿主方法名，没有这个脚本拼写。 */
  javaAsyncMounts: [
    ...JAVA_PROTOCOL.flatMap((r) =>
      r.mode === 'async' && r.bridge?.mountAs != null ? [{ name: r.name, target: r.bridge.mountAs }] : []),
    { name: 'webView', target: 'webViewGetSource' },
  ],
  /** cookie 对象：{ name: 宿主调用名, key: 脚本属性名 } */
  cookie: JAVA_PROTOCOL.flatMap((r) => (r.mount.obj === 'cookie' ? [{ name: r.name, key: r.mount.as }] : [])),
  /** source 对象（__src__） */
  source: JAVA_PROTOCOL.flatMap((r) => (r.mount.obj === 'source' ? [{ name: r.name, key: r.mount.as }] : [])),
  /** cache 对象 */
  cache: JAVA_PROTOCOL.flatMap((r) => (r.mount.obj === 'cache' ? [{ name: r.name, key: r.mount.as }] : [])),
}

/**
 * 宿主分派（表查，无逐案 switch）：返回 JSON 可序列化的值；async 行返回 Promise。参数为引导层 JSON.parse
 * 出的原始数组——实现内部自行防御转换。
 */
export function invokeJavaMethod(d: BridgeDeps, name: string, rawArgs: readonly unknown[]): unknown {
  const row = PROTOCOL_INDEX.get(name)
  if (row === undefined) {
    throw new JsSandboxError(`未知 java 方法: ${name}`, { facet: 'rule', segmentIndex: -1, segmentRaw: name, script: name })
  }
  const fn = row.make(d) as (...args: unknown[]) => unknown
  return fn(...rawArgs)
}

/** 主线程那一臂抛的哨兵：`asyncBridgeSource` 把它写进每个 async 桥，路由侧（`needsSyncBridge`）按同一个值
 *  换 worker 重跑。**抛与认只许一个主人**——值抄成第二份时认不出哨兵（口径见 `ADR-0005`）。 */
export const SYNC_AJAX_SENTINEL = '__dsh_sync_ajax_required__'

/** 异步行的沙箱侧同步桥源码——插进 `js-sandbox.ts` 的 `BOOTSTRAP` 模板串，js-sandbox 不得手抄桥段。
 *  输出被当**文本**插值进模板串，故不得含反引号或 `${`。生成文本的自由标识符**只许**四个、且全由 BOOTSTRAP
 *  作用域供出：`d.syncAjax`、`invoke`、`msg`、`materialize`；多引一个是脚本运行期 ReferenceError。 */
export function asyncBridgeSource(): string {
  const THROW = `throw new Error(${JSON.stringify(SYNC_AJAX_SENTINEL)})`
  return JAVA_PROTOCOL.flatMap((r) => {
    if (r.mode !== 'async' || r.bridge === undefined) return []
    const call = `invoke(${JSON.stringify(r.name)}, [].slice.call(arguments))`
    // 主线程分支一律在**发起宿主调用之前**抛哨兵：evalJs 捕获后换 worker 重跑，请求没发出去、不多打站点。
    // 不要在这里返回 Promise——ajax 的同步语义会静默变成异步。
    const head = `  const ${r.name} = d.syncAjax ? function () {`
    const tail = `  } : function () { ${THROW} }`
    switch (r.bridge.shim) {
      // ajax / downloadFile：worker 直出数据面（响应 body 串 / 暂存路径串）。
      case 'body':
        return [`${head}\n    const r = ${call}\n    try { return JSON.parse(r) } catch (e) { throw new Error(msg(e)) }\n${tail}`]
      // post / head / getStrResponse：宿主给 `__host:'response'` 描述符，materialize 统一包成方法壳。
      case 'response':
        return [`${head}\n    let r\n    try { r = JSON.parse(${call}) } catch (e) { throw new Error(msg(e)) }\n    return materialize(r)\n${tail}`]
      // ajaxAll：宿主给 `__host:'response'` 描述符数组，逐项 materialize 成响应对象数组。
      case 'responseList':
        return [`${head}\n    let r\n    try { r = JSON.parse(${call}) } catch (e) { throw new Error(msg(e)) }\n    return Array.isArray(r) ? r.map(materialize) : []\n${tail}`]
      // webView / urlConn：数据面本身就是脚本要的形状，不包壳。
      case 'raw':
        return [`${head}\n    let r\n    try { r = JSON.parse(${call}) } catch (e) { throw new Error(msg(e)) }\n    return r\n${tail}`]
      // connect：`raw()` 与 `url()` 是**同一值**（重定向后的末次请求地址）——raw 壳直接复用数据面的 url。
      // 同时附带 `__host:'response'` 与 `__data`：loginCheckJs 返回 `java.connect(...)` 时，
      // `applyLoginCheck` 可直接按响应替换识别（否则 `{url, body}` 会被误判成带 HTML 请求体的重试描述符）。
      case 'connect':
        return [`${head}\n    const raw = ${call}\n    let r\n    try { r = JSON.parse(raw) } catch (e) { throw new Error(msg(e)) }\n    return {\n      __host: 'response',\n      __data: {\n        url: r.url, statusCode: 200, headers: {}, cookies: {}, body: r.body, contentType: '', charset: '',\n      },\n      url: r.url,\n      body: r.body,\n      raw: function () {\n        return { request: function () { return { url: function () { return r.url } } } }\n      },\n    }\n${tail}`]
      default: {
        // 表里新增 `BridgeShape` 成员而生成器没跟上时，编译期就红；运行时再兜一次，免得漏产一行桥壳。
        const _never: never = r.bridge.shim
        throw new Error(`未处理的 async 桥形态：${String(_never)}`)
      }
    }
  }).join('\n')
}

/** `g.java = { … }` 里的异步挂载行（源码文本，BOOTSTRAP 内插值）：那些 `const <name>` 在引导闭包里，
 *  不是 `g` 的属性，故必须是源码而非运行时循环。 */
export function asyncMountSource(): string {
  return SANDBOX_MOUNTS.javaAsyncMounts.map((m) => `    ${m.target}: ${m.name},`).join('\n')
}

export function asyncRouteProbes(): { name: string; probe: string }[] {
  return JAVA_PROTOCOL.flatMap((r) =>
    r.mode === 'async' && r.bridge !== undefined ? [{ name: r.name, probe: r.bridge.routeProbe }] : [])
}

/** 路由谓词的全局松散支：认「对 java 的任意下标访问」。动态键写法（`java["ajax"]` 这类）不在任何
 *  表行的可达写法里，只能宽认；它是无主启发，故留在表外。 */
const GLOBAL_LOOSE = String.raw`java\s*\[`

/** worker 路由谓词（evalJs 的 `useWorker` 判据）：全局松散支 + 表内 async 行的 routePattern 拼出，
 *  **没有第二份手写正则**（另存一份就是路由与表行静默分叉的口）。**只影响性能与稳健性，不影响语义**：
 *  认不出的等价写法先白跑主线程、撞哨兵后换 worker 重跑。宽拼写随各自的表行登记——那是那一行的可达
 *  写法家族，不是无主启发；仍漏的只有真正间接形态（解构、with，以及首个实参里带右括号的双参 get）。
 *  逐行可达写法由 routeProbe 钉、逐行分支由 routePattern 钉（tests/engine/js-protocol.test.ts）。 */
export const SYNC_WORKER_RE = new RegExp(
  [GLOBAL_LOOSE, ...JAVA_PROTOCOL.flatMap((r) =>
    (r.mode === 'async' && r.bridge !== undefined ? [r.bridge.routePattern] : []))]
    // 每支自成一组：routePattern 日后带顶层 `|` 也只在自家支内择一，不会与相邻支拼成新的选择树。
    .map((branch) => `(?:${branch})`)
    .join('|'),
)
