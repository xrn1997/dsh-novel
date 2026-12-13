import { JsSandboxError } from './errors.js'

import { responseOf } from './host-object.js'
import type { ResponseHost } from './host-object.js'

import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'

import { textOf } from './js-utils.js'

import { method, type BridgeDeps } from './js-protocol-method.js'
/** 脚本网络方法的 header 实参：JSON 串或对象字面量两形态；认不出就点名，不静默丢意图。 */
function parseHeaderArg(d: BridgeDeps, method: string, arg: unknown): Record<string, string> | undefined {
  if (arg === null || arg === undefined) return undefined
  if (typeof arg === 'string' && arg.trim() === '') return undefined
  if (typeof arg === 'string') {
    try {
      return JSON.parse(arg) as Record<string, string>
    } catch {
      throw new JsSandboxError(`${method} 的 header 参数不是 JSON：${arg.slice(0, 60)}`, {
        ...d.loc,
        facet: d.facet,
        script: d.code,
      })
    }
  }
  if (typeof arg === 'object') return arg as Record<string, string>
  throw new JsSandboxError(`${method} 的 header 参数形状不支持：${typeof arg}`, {
    ...d.loc,
    facet: d.facet,
    script: d.code,
  })
}

const IMPORT_SCRIPT_CACHE_MAX = 32
const IMPORT_SCRIPT_MAX_CHARS = 2 * 1024 * 1024
const importScriptCache = new Map<string, string>()
export const NETWORK_PROTOCOL = [
  // ── 网络 ────────────────────────────────────────────────────────────
  method(
    'ajax',
    { obj: 'java' },
    (d) =>
      (url: unknown): Promise<string> => {
        const fetchFn = d.ctx.fetch
        if (!fetchFn) {
          throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
        }
        // 参数按 String 形参强制转换：`java.ajax(result)` 传进来的常是上一段的值——JSONPath 给单元素数组时按
        // toString 拼成 URL；直接把原值交给请求组装层会在 template.replace 处抛「is not a function」。
        // null/undefined 不猜成 "null" 去打站点，点名参数缺失。
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.ajax 参数为空（脚本传进 null/undefined）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        // 如实失败：ajax 不挂任何 rejection 防线——主线程在发起宿主调用前抛哨兵、worker 同步返回，两条路
        // 都不产生悬空 Promise；`acquireRejectionGuard` 是常驻最后防线，管的是脚本自建的异步工作。
        return fetchFn(textOf(url)).then((r) => r.body)
      },
    'async',
    {
      shim: 'body',
      mountAs: 'ajax',
      routeProbe: 'java.ajax("https://m.example.com")',
      routePattern: String.raw`\.ajax\s*\(`,
    },
  ),
  // java.connect：返回带结果对象的响应，与 ajax 只差一层壳。header JSON 经 parseHeaderArg 叠到源级头之后
  // （与 post 同口径）；不把异常塞进 body——错误文本冒充正文是最高罪（矩阵 `h-java-connect`）。
  // `url` 给落地地址（重定向后末次请求）。
  method(
    'connect',
    { obj: 'java' },
    (d) =>
      async (url: unknown, header?: unknown): Promise<{ url: string; body: string }> => {
        const fetchFn = d.ctx.fetch
        if (!fetchFn) {
          throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
        }
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.connect 参数为空（脚本传进 null/undefined）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const hdrs = parseHeaderArg(d, 'java.connect', header)
        const u = textOf(url)
        return fetchFn(u, hdrs).then((r) => ({ url: r.finalUrl ?? u, body: r.body }))
      },
    'async',
    {
      shim: 'connect',
      mountAs: 'connect',
      routeProbe: 'java.connect("https://m.example.com")',
      routePattern: String.raw`java\s*\.\s*connect\s*\(`,
    },
  ),
  // java.ajaxAll(urlList[, skipRateLimit]) → 并发抓取 URL 列表并返回 StrResponse[]（供晋江等源多请求合并）
  method(
    'ajaxAll',
    { obj: 'java' },
    (d) =>
      async (urlList: unknown): Promise<ResponseHost[]> => {
        const fetchFn = d.ctx.fetch
        if (!fetchFn) {
          throw new JsSandboxError('该源未提供网络能力（ctx.fetch 缺失）', { ...d.loc, facet: d.facet, script: d.code })
        }
        const urls = Array.isArray(urlList) ? urlList : urlList === null || urlList === undefined ? [] : [urlList]
        return Promise.all(
          urls.map(async (u) => {
            const urlStr = textOf(u)
            const r = await fetchFn(urlStr)
            return responseOf({ url: r.finalUrl ?? urlStr, statusCode: 200, headers: {}, cookies: {}, body: r.body })
          }),
        )
      },
    'async',
    {
      shim: 'responseList',
      mountAs: 'ajaxAll',
      routeProbe: 'java.ajaxAll(["https://m.example.com"])',
      routePattern: String.raw`java\s*\.\s*ajaxAll\s*\(`,
    },
  ),
  // java.getStrResponse([url/js, ...])：带 http(s) URL 时重发请求拿响应对象；缺参或 null 时若 resultHost 状态正常直接复用
  method(
    'getStrResponse',
    { obj: 'java' },
    (d) =>
      async (urlOrJs?: unknown): Promise<ResponseHost> => {
        if (typeof urlOrJs === 'string' && /^https?:\/\//i.test(urlOrJs.trim())) {
          const u = urlOrJs.trim()
          if (d.ctx.fetchGet) return responseOf({ ...(await d.ctx.fetchGet(u)) })
          if (d.ctx.fetch) {
            const r = await d.ctx.fetch(u)
            return responseOf({ url: r.finalUrl ?? u, statusCode: 200, headers: {}, cookies: {}, body: r.body })
          }
          throw new JsSandboxError('该源未提供网络能力（ctx.fetchGet/ctx.fetch 缺失）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (d.resultHost !== undefined && d.resultHost.statusCode < 400) return d.resultHost
        const fallbackUrl = d.ctx.baseUrl
        if (fallbackUrl !== undefined && /^https?:\/\//i.test(fallbackUrl)) {
          if (d.ctx.fetchGet) return responseOf({ ...(await d.ctx.fetchGet(fallbackUrl)) })
          if (d.ctx.fetch) {
            const r = await d.ctx.fetch(fallbackUrl)
            return responseOf({
              url: r.finalUrl ?? fallbackUrl,
              statusCode: 200,
              headers: {},
              cookies: {},
              body: r.body,
            })
          }
        }
        return responseOf({
          url: fallbackUrl ?? '',
          statusCode: 200,
          headers: {},
          cookies: {},
          body: d.contentBase ?? d.result,
        })
      },
    'async',
    {
      shim: 'response',
      mountAs: 'getStrResponse',
      routeProbe: 'java.getStrResponse("https://m.example.com")',
      routePattern: String.raw`java\s*\.\s*getStrResponse\s*\(`,
    },
  ),
  method('initUrl', { obj: 'java' }, (d) => (): string => d.ctx.baseUrl ?? ''),
  // java.post：脚本以 POST 发请求、拿响应对象（`res.body()` / `res.cookies()`）。宿主侧返回数据面，
  // `.body()` 那层壳在 BOOTSTRAP 里包（跨 worker 只走 JSON）。headers 叠到源级头之上（同名后者覆盖）。
  method(
    'post',
    { obj: 'java' },
    (d) =>
      async (url: unknown, body?: unknown, headersArg?: unknown): Promise<ResponseHost> => {
        const postFn = d.ctx.fetchPost
        if (!postFn) {
          throw new JsSandboxError('该源未提供 POST 网络能力（ctx.fetchPost 缺失）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.post 参数为空（脚本传进 null/undefined）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const hdrs = parseHeaderArg(d, 'java.post', headersArg)
        const r = await postFn(textOf(url), body === null || body === undefined ? '' : textOf(body), hdrs)
        return responseOf({ ...r })
      },
    'async',
    {
      shim: 'response',
      mountAs: 'post',
      routeProbe: 'java.post("https://m.example.com", "a=1")',
      routePattern: String.raw`java\s*\.\s*post\s*\(`,
    },
  ),
  // java.get 的 HTTP 重载：返回 `Connection.Response` 形状。单参变量 getter 走下面的 get 行，
  // BOOTSTRAP 按**实参个数**分派（显式 undefined 仍是双参 HTTP）。
  method(
    'getHttp',
    { obj: 'java' },
    (d) =>
      async (url: unknown, headersArg?: unknown): Promise<ResponseHost> => {
        const getFn = d.ctx.fetchGet
        if (!getFn) {
          throw new JsSandboxError('该源未提供 GET 网络能力（ctx.fetchGet 缺失）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.get 参数为空（脚本传进 null/undefined）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const hdrs = parseHeaderArg(d, 'java.get', headersArg)
        return responseOf({ ...(await getFn(textOf(url), hdrs)) })
      },
    'async',
    {
      shim: 'response',
      mountAs: null,
      routeProbe: 'java.get("https://m.example.com", {})',
      routePattern: String.raw`java\s*\.\s*get\s*\([^)]*,`,
    },
  ),
  // java.net.URL.openConnection 的宿主口：跟重定向、可 GET/POST，返回原始字节。走 ctx.fetchConn（同一
  // 守门 fetcher），不给脚本开裸 socket。
  method(
    'urlConn',
    { obj: 'java' },
    (d) =>
      async (
        req: unknown,
      ): Promise<{
        url: string
        statusCode: number
        headers: Record<string, string>
        cookies: Record<string, string>
        bytes: number[]
      }> => {
        const connFn = d.ctx.fetchConn
        if (!connFn) {
          throw new JsSandboxError('该源未提供 URL 连接能力（ctx.fetchConn 缺失）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (req === null || typeof req !== 'object') {
          throw new JsSandboxError('java.net.URL.openConnection 参数为空或非对象', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const r = await connFn(req as { url: string; method?: string; headers?: Record<string, string>; body?: string })
        return {
          url: r.url,
          statusCode: r.statusCode,
          headers: r.headers,
          cookies: r.cookies,
          bytes: Array.from(r.body),
        }
      },
    'async',
    {
      shim: 'raw',
      mountAs: null,
      routeProbe: 'new java.net.URL("https://m.example.com").openConnection()',
      routePattern: String.raw`openConnection\s*\(`,
    },
  ),
  // java.getWebViewUA：本仓的 WebView 只服务 webView 源，普通请求走 HTTP 客户端，故这里给的是我们实际
  // 发出去的那条 UA（不是浏览器内核 UA，属近似；矩阵 `h-java-webview-ua` 记差）。未接线时点名抛错。
  method('getWebViewUA', { obj: 'java' }, (d) => (): string => {
    if (!d.ctx.userAgent) {
      throw new JsSandboxError('java.getWebViewUA 取不到出站 UA（ctx.userAgent 未接线）', {
        ...d.loc,
        facet: d.facet,
        script: d.code,
      })
    }
    return d.ctx.userAgent()
  }),
  // 输入脚本有拿 `getUserAgent() === getWebViewUA()` 探测特性集差异的形态；本仓两个方法同源，
  // 返回同一个值，这类探测恒落「相等」一侧。
  method('getUserAgent', { obj: 'java' }, (d) => (): string => {
    if (!d.ctx.userAgent) {
      throw new JsSandboxError('java.getUserAgent 取不到出站 UA（ctx.userAgent 未接线）', {
        ...d.loc,
        facet: d.facet,
        script: d.code,
      })
    }
    return d.ctx.userAgent()
  }),
  // java.webView(url) / java.webView(html, url, js[, cacheFirst])：真浏览器渲染与脚本执行
  method(
    'webView',
    { obj: 'java' },
    (d) =>
      async (...args: unknown[]): Promise<string> => {
        const fn = d.ctx.webView
        if (!fn) {
          throw new JsSandboxError('java.webView 需要真浏览器 WebView（ctx.webView 未接线）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (args.length <= 1) {
          const url = args[0]
          if (url === null || url === undefined) {
            throw new JsSandboxError('java.webView 参数为空（脚本传进 null/undefined）', {
              ...d.loc,
              facet: d.facet,
              script: d.code,
            })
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
          throw new JsSandboxError('java.webView 参数为空（html 与 url 均为空）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        return fn(url, {
          ...(html === '' ? {} : { html }),
          ...(webJs === '' ? {} : { webJs }),
        })
      },
    'async',
    {
      shim: 'raw',
      mountAs: 'webView',
      routeProbe: 'java.webView("https://m.example.com")',
      // 别名 webViewGetSource 由挂载清单登记（表里没有这个脚本拼写），其写法随本行路由
      routePattern: String.raw`java\s*\.\s*(?:webView|webViewGetSource)\s*\(`,
    },
  ),
  // java.startBrowserAwait(url[, title[, refetchAfterSuccess[, html]]])：本仓是**无交互近似**——用真浏览器
  // 打开地址（或载入内联 html）后等页面自稳，返回页面正文。与桌面/安卓宿主的差别如实记在矩阵：
  // 宿主侧这一步是「打开给用户点返回」的交互闸，本仓没有交互面，故验证码/登录类用法仍会停在挑战页。
  // 返回值形状按字符串（宿主侧给的是响应对象；书源两种用法都有：直接用返回串，或忽略返回值再用
  // Java ajax 重取——后者不受影响）。
  method(
    'startBrowserAwait',
    { obj: 'java' },
    (d) =>
      async (...args: unknown[]): Promise<string> => {
        const fn = d.ctx.webView
        if (!fn) {
          throw new JsSandboxError('java.startBrowserAwait 需要真浏览器 WebView（ctx.webView 未接线）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const urlArg = args[0]
        const url = urlArg === null || urlArg === undefined ? '' : textOf(urlArg).trim()
        // 第 3 参 refetchAfterSuccess 与第 2 参 title 是宿主交互面的口径，本仓无面可对；第 4 参内联 html 收下
        const htmlArg = args[3]
        const html = htmlArg === null || htmlArg === undefined ? '' : textOf(htmlArg)
        if (url === '' && html === '') {
          throw new JsSandboxError('java.startBrowserAwait 地址为空（url 与 html 均为空）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        return fn(url, html === '' ? {} : { html })
      },
    'async',
    {
      shim: 'raw',
      mountAs: 'startBrowserAwait',
      routeProbe: 'java.startBrowserAwait("https://m.example.com", "标题")',
      routePattern: String.raw`java\s*\.\s*startBrowserAwait\s*\(`,
    },
  ),
  // java.importScript(url)：在线脚本加载（仅支持 http(s)，走 worker SAB 同步桥，32 条 LRU 缓存；拒绝本地路径）
  method(
    'importScript',
    { obj: 'java' },
    (d) =>
      async (url: unknown): Promise<string> => {
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.importScript 参数为空', { ...d.loc, facet: d.facet, script: d.code })
        }
        const u = textOf(url).trim()
        if (!/^https?:\/\//i.test(u)) {
          throw new JsSandboxError(`java.importScript 仅支持 http(s) 地址：${u}`, {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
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
      },
    'async',
    {
      shim: 'body',
      mountAs: 'importScript',
      routeProbe: 'java.importScript("https://m.example.com/lib.js")',
      routePattern: String.raw`importScript\s*\(`,
    },
  ),
  // java.head(url, headers[, timeout])：HEAD 请求、**不跟重定向**——脚本要的正是跳转目标自身的响应头，
  // 跟了就拿不到 Location。数据面 = { url, statusCode, headers }。
  method(
    'head',
    { obj: 'java' },
    (d) =>
      async (url: unknown, headersArg?: unknown): Promise<ResponseHost> => {
        const headFn = d.ctx.fetchHead
        if (!headFn) {
          throw new JsSandboxError('该源未提供 HEAD 请求能力（ctx.fetchHead 缺失）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        if (url === null || url === undefined) {
          throw new JsSandboxError('java.head 参数为空（脚本传进 null/undefined）', {
            ...d.loc,
            facet: d.facet,
            script: d.code,
          })
        }
        const hdrs = parseHeaderArg(d, 'java.head', headersArg)
        const r = await headFn(textOf(url), hdrs)
        return responseOf({
          url: r.url,
          statusCode: r.statusCode,
          headers: r.headers,
          cookies: r.cookies ?? {},
          body: '',
        })
      },
    'async',
    {
      shim: 'response',
      mountAs: 'head',
      routeProbe: 'java.head("https://m.example.com")',
      routePattern: String.raw`java\s*\.\s*head\s*\(`,
    },
  ),
] as const
