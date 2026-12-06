import type { Browser, BrowserContext } from 'playwright-core'
import { FetchError } from './errors.js'
import { splitUserAgent } from './fetcher.js'
import { isDirectProxy, parseProxyUrl, proxyUrlWithScheme } from './proxy.js'
import { readValue, type ValueSource } from '../sources/value-source.js'

export interface WebViewOptions {
  /** 出站代理（与 fetcher 同一值源；空/direct = 直连） */
  proxyUrl?: ValueSource<string | null>
  timeoutMs?: number
  headers?: Record<string, string>
  userAgent?: string
  /** HTTP 请求方法（默认 GET；支持 POST 表单/API 导航） */
  method?: 'GET' | 'POST'
  /** POST 请求体 */
  body?: string
  /** 直接载入的 HTML 正文（三参 `java.webView(html, url, js)` 用；非空时优先载入而非网络抓 url） */
  html?: string
  /** 在页面里执行的 JS；返回值作为页面正文（webJs 选项） */
  webJs?: string
  /** 进浏览器前注入的 HTTP jar cookies（浏览器 cookie 桥） */
  cookies?: WebViewCookie[]
}

/** 运行期选项：比单次抓取多一条「怎么载入 playwright」的测试缝。缺省是动态 import；
 *  只有真要用浏览器时才调用，测试因此能在不启动真浏览器的情况下钉住缺包路径。 */
export interface WebViewRuntimeOptions extends WebViewOptions {
  loadPlaywright?: () => Promise<Pick<typeof import('playwright-core'), 'chromium'>>
}

export interface WebViewCookie {
  name: string
  value: string
  domain: string
  path: string
  /** 毫秒时间戳；缺省 = 会话 cookie（与 CookieJar 同口径） */
  expires?: number
  secure?: boolean
}

export interface WebViewPage {
  html: string
  finalUrl: string
  status: number
  headers: Record<string, string>
  cookies: WebViewCookie[]
}

/** 源级头的作用域：同 host 或父子域，且端口不变（http→https 与 m.→www 重定向仍带）。
 *  公共后缀表未接，与 CookieJar 同口径；第三方子资源（不同站点/端口）不带头。 */
export function sameSiteForHeaders(aUrl: string, bUrl: string): boolean {
  let a: URL
  let b: URL
  try { a = new URL(aUrl); b = new URL(bUrl) } catch { return false }
  if (a.port !== b.port) return false
  const ha = a.hostname.toLowerCase()
  const hb = b.hostname.toLowerCase()
  return ha === hb || ha.endsWith(`.${hb}`) || hb.endsWith(`.${ha}`)
}

/** Playwright 的 evaluate 没有超时参数：页面里的脚本死循环只能由外层竞速终止。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Playwright 要 server + 凭据两段；direct 判定与 scheme 补齐复用 services/http/proxy.ts 的单点。
 *  形状校验也走 `parseProxyUrl`：坏代理必须点名，不能静默退回直连（与 fetcher 同口径）。 */
export function proxyConfig(raw: string | null | undefined): { server: string; username?: string; password?: string } | undefined {
  if (raw === null || raw === undefined || isDirectProxy(raw)) return undefined
  const u = new URL(proxyUrlWithScheme(parseProxyUrl(raw)))
  return {
    server: `${u.protocol}//${u.host}`,
    ...(u.username === '' ? {} : { username: decodeURIComponent(u.username) }),
    ...(u.password === '' ? {} : { password: decodeURIComponent(u.password) }),
  }
}

/** 页面上下文里跑书源的 webJs：书源交来的就是**脚本体**（常见 `return` 一句），页面里没有
 *  第二种能接受脚本体、还能把返回值带出来的通道——动态执行在这里是需求本身，不是图省事。 */
const runWebJs = (code: string): unknown => {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- webJs 是书源自带的脚本体，本仓要的就是执行它；这是唯一出口
  const fn = new Function(code) as () => unknown
  return fn()
}

/** JSON.stringify 的 lib 声明说它必回字符串；运行时空值输入（undefined / 函数）交回的是 undefined。
 *  按真实形状收窄，调用点的判空才是真判空而不是死代码。 */
const jsonTextOf = (v: unknown): string | undefined => JSON.stringify(v)

/**
 * 真浏览器 WebView：用本机已装的 Edge/Chrome（playwright-core，不下载浏览器）。
 * `webView:true` 页面抓取与 `webJs` 页面内执行都走这里；浏览器 cookie 由 context 自管，
 * 返回给调用方以便与 HTTP jar 合并。无浏览器时如实抛错，不静默退回普通请求。
 */
export class WebViewRuntime {
  private browser: Browser | null = null
  private launching: Promise<Browser> | null = null
  private readonly opts: WebViewRuntimeOptions

  constructor(opts: WebViewRuntimeOptions = {}) {
    this.opts = opts
  }

  private async launch(): Promise<Browser> {
    if (this.browser !== null) return this.browser
    if (this.launching !== null) return this.launching
    this.launching = (async () => {
      // 按需加载：playwright-core 只在「书源真要用浏览器」这条路上才需要。顶层 import 会让
      // 整个插件在加载期依赖它（它缺了/装坏了会连只用 HTTP 的书源一起起不来）。这里的错误
      // 措辞要指名缺的是什么、装法是什么——用户看到的不是 ERR_MODULE_NOT_FOUND。
      const load = this.opts.loadPlaywright ?? ((): Promise<Pick<typeof import('playwright-core'), 'chromium'>> =>
        import('playwright-core'))
      let chromium: typeof import('playwright-core').chromium
      try {
        ({ chromium } = await load())
      } catch (e) {
        throw new Error(
          `WebView 不可用：未安装 playwright-core（${e instanceof Error ? e.message.split('\n')[0] : String(e)}）。`
          + '书源本身不需要浏览器时不受影响；要用 webView / webJs 请重装本插件或单独安装 playwright-core。',
          { cause: e },
        )
      }
      const errors: string[] = []
      for (const channel of ['msedge', 'chrome']) {
        try {
          this.browser = await chromium.launch({ channel, headless: true, args: ['--disable-dev-shm-usage', '--no-first-run'] })
          return this.browser
        } catch (e) {
          errors.push(`${channel}: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
        }
      }
      throw new Error(`WebView 不可用：未找到可启动的 Edge/Chrome（${errors.join('；')}）`)
    })()
    try {
      return await this.launching
    } finally {
      this.launching = null
    }
  }

  async fetch(url: string, opts: WebViewOptions = {}): Promise<WebViewPage> {
    const inlineHtml = opts.html !== undefined && opts.html !== '' ? opts.html : undefined
    const hasUrl = url.trim() !== ''
    // scheme 闸：HTTP 支线经 undici 天然只支持 http(s)，浏览器支线没有等效约束——
    // 放行 file:// 等于把「书源脚本可读任意本地路径」这条已被引擎拒绝的能力从侧门还回去。
    // 仅当提供内联 html 且未给 url 时允许直接 setContent 渲染（不经过导航）。
    if (inlineHtml === undefined || hasUrl) {
      let scheme: string
      try { scheme = new URL(url).protocol } catch {
        throw new FetchError(`WebView 地址不是合法 URL：${url}`, { url })
      }
      if (scheme !== 'http:' && scheme !== 'https:') {
        throw new FetchError(`WebView 只接受 http(s) 地址，拒绝 ${scheme}：${url}`, { url })
      }
    }
    const browser = await this.launch()
    const proxy = proxyConfig(readValue(this.opts.proxyUrl ?? null))
    // UA 归 context.userAgent：塞进 extraHTTPHeaders 会被浏览器默认 UA 覆盖/并存
    const { headers: extraHeaders, userAgent: headerUserAgent } = splitUserAgent(opts.headers ?? {})
    const userAgent = opts.userAgent ?? headerUserAgent
    const context: BrowserContext = await browser.newContext({
      ...(userAgent === undefined ? {} : { userAgent }),
      ...(proxy === undefined ? {} : { proxy }),
    })
    const timeoutMs = opts.timeoutMs ?? this.opts.timeoutMs ?? 30_000
    try {
      // 源级头只随**目标站点**出站；POST 仅作用于首跳主框架导航（后续重定向与子资源保持默认 GET）
      const isPost = opts.method === 'POST'
      let sentPost = false
      if (Object.keys(extraHeaders).length > 0 || isPost) {
        const scoped = Object.fromEntries(
          Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]),
        )
        await context.route('**/*', async (route) => {
          const req = route.request()
          const requestUrl = req.url()
          const scopedHeaders = sameSiteForHeaders(requestUrl, url)
            ? { ...req.headers(), ...scoped }
            : undefined
          if (isPost && !sentPost && req.isNavigationRequest()) {
            sentPost = true
            await route.continue({
              method: 'POST',
              postData: opts.body ?? '',
              ...(scopedHeaders === undefined ? {} : { headers: scopedHeaders }),
            })
            return
          }
          if (scopedHeaders !== undefined) {
            await route.continue({ headers: scopedHeaders })
          } else {
            await route.continue()
          }
        })
      }
      if (opts.cookies !== undefined && opts.cookies.length > 0) {
        // Playwright 的 expires 是秒；本仓接口用毫秒（与 CookieJar 同口径）
        await context.addCookies(opts.cookies.map((c) => ({
          name: c.name, value: c.value, domain: c.domain, path: c.path,
          ...(c.expires === undefined ? {} : { expires: Math.floor(c.expires / 1000) }),
          ...(c.secure === true ? { secure: true } : {}),
        })))
      }
      const page = await context.newPage()
      let response = null
      if (inlineHtml !== undefined && !hasUrl) {
        await page.setContent(inlineHtml, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
      } else {
        if (inlineHtml !== undefined) {
          let servedInline = false
          await page.route('**/*', async (route) => {
            if (!servedInline && route.request().isNavigationRequest()) {
              servedInline = true
              await route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: inlineHtml,
              })
              return
            }
            await route.fallback()
          })
        }
        response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
      }
      let html = await page.content()
      if (opts.webJs !== undefined && opts.webJs.trim() !== '') {
        // webJs 是脚本体（常见 `return`）；用页面上下文的 Function 执行，返回值即正文。
        // evaluate 自身没有超时（页面里的死循环会一直挂住），与导航共用同一个预算。
        const value: unknown = await withTimeout(
          page.evaluate(runWebJs, opts.webJs),
          timeoutMs,
          `webJs 执行超时 ${timeoutMs}ms：${url}`,
        )
        html = typeof value === 'string' ? value : (jsonTextOf(value) ?? '')
      }
      // 取 context 的全部 cookie（不是只看当前 URL）：重定向/脚本为其他路径设置的 cookie 也要回灌
      const cookies = await context.cookies()
      return {
        html,
        finalUrl: page.url(),
        status: response?.status() ?? (inlineHtml !== undefined ? 200 : 0),
        headers: response?.headers() ?? {},
        cookies: cookies.map((c) => ({
          name: c.name, value: c.value, domain: c.domain, path: c.path,
          ...(c.expires > 0 ? { expires: Math.round(c.expires * 1000) } : {}),
          ...(c.secure ? { secure: true } : {}),
        })),
      }
    } finally {
      await context.close().catch(() => undefined)
    }
  }

  async dispose(): Promise<void> {
    // 启动在途时先等它落地，否则 dispose 拿到的 browser 还是 null，启动完成后浏览器进程成孤儿
    await this.launching?.catch(() => undefined)
    const browser = this.browser
    this.browser = null
    if (browser !== null) await browser.close().catch(() => undefined)
  }
}
