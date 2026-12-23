import type { Browser, BrowserContext, Page } from 'playwright-core'
import { FetchError, WebViewNotGrantedError } from './errors.js'
import { splitUserAgent } from './fetcher.js'
import { isDirectProxy, parseProxyUrl, proxyUrlWithScheme } from './proxy.js'
import { readValue, type ValueSource } from '../sources/value-source.js'
import { sameSiteForHeaders } from './url.js'
import { assertEgressUrl } from './egress.js'
import type { EgressPolicy } from './egress.js'

export interface WebViewOptions {
  /** 出站策略：缺省 `source`（默认拒绝书源启动浏览器）；测试/显式信任路径传 trusted */
  egress?: EgressPolicy
  /** 书源能力表的 `webview` 授权位：`source` 策略下只有显式 `true` 才启动浏览器（缺省/包装层漏传都拒绝） */
  granted?: boolean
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
  /** 并发闸排队期间的取消位：已取消的请求立刻退队，不再启动浏览器出站。 */
  signal?: AbortSignal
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
  /** 传输可见、脚本不可读（浏览器桥双向保留这一位：进 jar 后由脚本 Cookie 面过滤） */
  httpOnly?: boolean
}

export interface WebViewPage {
  html: string
  finalUrl: string
  status: number
  headers: Record<string, string>
  cookies: WebViewCookie[]
}

/** Playwright 的 evaluate 没有超时参数：页面里的脚本死循环只能由外层竞速终止。 */
async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
        // 短命进程 / 测试不被悬挂的 evaluate 计时器吊住。
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** 空闲多久自动关浏览器：一次 WebView 抓取启动的 Chromium 常驻 100–300 MB，不能养到宿主退出。 */
const WEBVIEW_IDLE_CLOSE_MS = 2 * 60_000
/** 同时在途的 WebView 抓取上限：多个 BrowserContext 并发是内存尖峰的主因。 */
const WEBVIEW_MAX_CONCURRENT = 2

/** Playwright 要 server + 凭据两段；direct 判定与 scheme 补齐复用 services/http/proxy.ts 的单点。
 *  形状校验也走 `parseProxyUrl`：坏代理必须点名，不能静默退回直连（与 fetcher 同口径）。 */
export function proxyConfig(
  raw: string | null | undefined,
): { server: string; username?: string; password?: string } | undefined {
  if (raw === null || raw === undefined || isDirectProxy(raw)) return undefined
  const u = new URL(proxyUrlWithScheme(parseProxyUrl(raw)))
  return {
    server: `${u.protocol}//${u.host}`,
    ...(u.username === '' ? {} : { username: decodeURIComponent(u.username) }),
    ...(u.password === '' ? {} : { password: decodeURIComponent(u.password) }),
  }
}

/**
 * 浏览器单条请求的出站判据（CDP 请求阶段与 WS 路由共用一份）：`ws:`→`http:` / `wss:`→`https:` 后走
 * HTTP 出站同一条 `assertEgressUrl`（字面量 + DNS，私网授权位同口径）；页内协议（`data:`/`blob:`）不出网、
 * 放行；其余非网络协议一律拒（`file:` 已在入口的 scheme 闸拒过一次，这里不靠那一道）。
 *
 * `proxied` 与 HTTP fetcher 同口径（`ADR-0170` 决定 4）：配置代理时目的地由代理解析，只判字面量；
 * 本地 DNS 失败不该把「只有代理能通」的站点判死。
 */
export async function browserRequestAllowed(
  rawUrl: string,
  policy: EgressPolicy,
  opts?: { proxied?: boolean },
): Promise<boolean> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return true
  const mapped =
    url.protocol === 'ws:'
      ? `http:${rawUrl.slice('ws:'.length)}`
      : url.protocol === 'wss:'
        ? `https:${rawUrl.slice('wss:'.length)}`
        : rawUrl
  try {
    await assertEgressUrl(mapped, policy, opts)
    return true
  } catch {
    return false
  }
}

/**
 * 授予态浏览器的出站闸（只有 `source` 且未授予私网时装）。`context.route` 只看见首跳——实测 302 的
 * 下一跳不触发（ADR-0170 的读数在本次对照试验里复现），所以逐跳判目的地必须走 CDP 请求阶段：
 * `Fetch.requestPaused` 在**发请求之前**给出每一跳（含重定向目标与子资源），`failRequest` 零出站拦下。
 * WS 走 `context.routeWebSocket`（必须在页面脚本发起连接前注册），两条路径共用上面那份判据。
 * 返回「被拒地址」的读取口：导航失败时据此把浏览器的 net 错误翻成带目标的 `FetchError`。
 */
async function installEgressGuard(
  context: BrowserContext,
  page: Page,
  egress: EgressPolicy,
  proxied: boolean,
): Promise<() => readonly string[]> {
  const blocked: string[] = []
  if (egress.mode !== 'source' || egress.allowPrivate === true) return () => blocked
  const decide = async (url: string): Promise<boolean> => {
    const ok = await browserRequestAllowed(url, egress, { proxied })
    if (!ok) blocked.push(url)
    return ok
  }
  const cdp = await context.newCDPSession(page)
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
  cdp.on('Fetch.requestPaused', (event: { requestId: string; request: { url: string } }) => {
    void (async () => {
      const ok = await decide(event.request.url)
      try {
        if (ok) await cdp.send('Fetch.continueRequest', { requestId: event.requestId })
        else await cdp.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
      } catch {
        // 导航已被取消 / 目标 requestId 已消失：没有可回包的对象，忽略
      }
    })()
  })
  // routeWebSocket 没有「事后补注册」：页面脚本一发起连接就晚了
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, (ws) => {
      void (async () => {
        if (await decide(ws.url())) ws.connectToServer()
        else await ws.close()
      })()
    })
  }
  return () => blocked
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
  private disposed = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private activeFetches = 0
  private readonly waiters: Array<() => void> = []
  private readonly opts: WebViewRuntimeOptions

  constructor(opts: WebViewRuntimeOptions = {}) {
    this.opts = opts
  }

  private async launch(): Promise<Browser> {
    if (this.disposed) throw new FetchError('WebViewRuntime 已释放', { url: '' })
    if (this.browser !== null) {
      const connected =
        !('isConnected' in this.browser) || typeof this.browser.isConnected !== 'function' || this.browser.isConnected()
      if (connected) return this.browser
      this.browser = null
    }
    if (this.launching !== null) return this.launching
    this.launching = (async () => {
      // 按需加载：playwright-core 只在「书源真要用浏览器」这条路上才需要。顶层 import 会让
      // 整个插件在加载期依赖它（它缺了/装坏了会连只用 HTTP 的书源一起起不来）。这里的错误
      // 措辞要指名缺的是什么、装法是什么——用户看到的不是 ERR_MODULE_NOT_FOUND。
      const load =
        this.opts.loadPlaywright ??
        ((): Promise<Pick<typeof import('playwright-core'), 'chromium'>> => import('playwright-core'))
      let chromium: typeof import('playwright-core').chromium
      try {
        ;({ chromium } = await load())
      } catch (e) {
        throw new Error(
          `WebView 不可用：未安装 playwright-core（${e instanceof Error ? e.message.split('\n')[0] : String(e)}）。` +
            '书源本身不需要浏览器时不受影响；要用 webView / webJs 请重装本插件或单独安装 playwright-core。',
          { cause: e },
        )
      }
      if (this.isDisposed()) throw new FetchError('WebViewRuntime 已释放', { url: '' })
      const errors: string[] = []
      for (const channel of ['msedge', 'chrome']) {
        if (this.isDisposed()) throw new FetchError('WebViewRuntime 已释放', { url: '' })
        try {
          const browser = await chromium.launch({
            channel,
            headless: true,
            args: ['--disable-dev-shm-usage', '--no-first-run'],
          })
          // dispose 在启动途中发生：刚启动的浏览器不能成孤儿，且共享 launching 的所有并发等待方都拿同一份 FetchError。
          if (this.isDisposed()) {
            this.browser = null
            await browser.close().catch(() => undefined)
            throw new FetchError('WebViewRuntime 已释放', { url: '' })
          }
          if (typeof browser.once === 'function') {
            browser.once('disconnected', () => {
              if (this.browser === browser) this.browser = null
            })
          }
          this.browser = browser
          return browser
        } catch (e) {
          if (e instanceof FetchError) throw e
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

  /** 读 dispose 位（经函数读，避开 await 前后对字段的陈旧窄化）。 */
  private isDisposed(): boolean {
    return this.disposed
  }

  /** 并发闸 + 空闲自动回收：一次 WebView 抓取启动的 Chromium 常驻 100–300 MB，抓完空闲一段时间后关闭；
   *  同时在途也只许 `WEBVIEW_MAX_CONCURRENT` 路（多开 context 是内存尖峰的主因）。 */
  async fetch(url: string, opts: WebViewOptions = {}): Promise<WebViewPage> {
    const signal = opts.signal
    signal?.throwIfAborted()
    await this.acquireSlot(signal)
    this.clearIdleTimer()
    try {
      // 排队期间被取消：不启动浏览器、不出站；槽已占，交给 finally 释放。
      signal?.throwIfAborted()
      return await this.runFetch(url, opts)
    } finally {
      this.releaseSlot()
      this.scheduleIdleClose()
    }
  }

  private async acquireSlot(signal?: AbortSignal): Promise<void> {
    if (this.activeFetches < WEBVIEW_MAX_CONCURRENT) {
      this.activeFetches += 1
      return
    }
    if (signal === undefined) {
      await new Promise<void>((resolve) => {
        this.waiters.push(() => {
          this.activeFetches += 1
          resolve()
        })
      })
      return
    }
    const scoped = signal
    const waiters = this.waiters
    await new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        scoped.removeEventListener('abort', onAbort)
        this.activeFetches += 1
        resolve()
      }
      const onAbort = (): void => {
        const at = waiters.indexOf(grant)
        if (at >= 0) waiters.splice(at, 1)
        reject(scoped.reason instanceof Error ? scoped.reason : new Error('WebView 抓取已取消'))
      }
      waiters.push(grant)
      scoped.addEventListener('abort', onAbort, { once: true })
    })
  }

  private releaseSlot(): void {
    this.activeFetches = Math.max(0, this.activeFetches - 1)
    const next = this.waiters.shift()
    next?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleClose(): void {
    if (this.disposed || this.activeFetches > 0) return
    this.clearIdleTimer()
    if (this.browser === null) return
    const timer = setTimeout(() => {
      this.idleTimer = null
      if (this.disposed || this.activeFetches > 0 || this.browser === null) return
      const browser = this.browser
      this.browser = null
      void browser.close().catch(() => undefined)
    }, WEBVIEW_IDLE_CLOSE_MS)
    timer.unref()
    this.idleTimer = timer
  }

  private async runFetch(url: string, opts: WebViewOptions = {}): Promise<WebViewPage> {
    if (this.disposed) throw new FetchError(`WebViewRuntime 已释放：${url}`, { url })
    const egress: EgressPolicy = opts.egress ?? { mode: 'source' }
    const inlineHtml = opts.html !== undefined && opts.html !== '' ? opts.html : undefined
    const hasUrl = url.trim() !== ''
    // scheme 闸：HTTP 支线经 undici 天然只支持 http(s)，浏览器支线没有等效约束——
    // 放行 file:// 等于把「书源脚本可读任意本地路径」这条已被引擎拒绝的能力从侧门还回去。
    // 仅当提供内联 html 且未给 url 时允许直接 setContent 渲染（不经过导航）。
    if (inlineHtml === undefined || hasUrl) {
      let scheme: string
      try {
        scheme = new URL(url).protocol
      } catch {
        throw new FetchError(`WebView 地址不是合法 URL：${url}`, { url })
      }
      if (scheme !== 'http:' && scheme !== 'https:') {
        throw new FetchError(`WebView 只接受 http(s) 地址，拒绝 ${scheme}：${url}`, { url })
      }
    }
    // 默认拒绝：书源要求真浏览器时不启动、不出站；能力表显式授予（`granted: true`）才往下走。这里宁紧勿松。
    if (egress.mode === 'source' && opts.granted !== true) throw new WebViewNotGrantedError(url)
    const browser = await this.launch()
    if (this.isDisposed()) throw new FetchError('WebViewRuntime 已释放', { url: '' })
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
        const scoped = Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]))
        await context.route('**/*', async (route) => {
          try {
            const req = route.request()
            const requestUrl = req.url()
            const scopedHeaders = sameSiteForHeaders(requestUrl, url) ? { ...req.headers(), ...scoped } : undefined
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
          } catch {
            // context 已关闭或导航已中止，避免路由回调产出未捕获 rejection
          }
        })
      }
      if (opts.cookies !== undefined && opts.cookies.length > 0) {
        // Playwright 的 expires 是秒；本仓接口用毫秒（与 CookieJar 同口径）
        await context.addCookies(
          opts.cookies.map((c) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path,
            ...(c.expires === undefined ? {} : { expires: Math.floor(c.expires / 1000) }),
            ...(c.secure === true ? { secure: true } : {}),
            ...(c.httpOnly === true ? { httpOnly: true } : {}),
          })),
        )
      }
      const page = await context.newPage()
      // 授予态才装闸：source + 未授予私网时，每一跳（含 302 目标与 WS）都过同一份出站判据。
      // 代理在场时目的地归代理解析，闸只判字面量（与 fetcher 的 `skipDns` 同一口径）。
      const blockedUrls = await installEgressGuard(context, page, egress, proxy !== undefined)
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
        try {
          response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
        } catch (e) {
          // 闸拦下的导航会被浏览器报成 net::ERR_BLOCKED_BY_CLIENT；翻成带目标地址的本仓错误，别让
          // 书源作者只看到一句 Playwright 文案。
          const blocked = blockedUrls()
          if (blocked.length > 0) {
            const target = blocked[0] ?? url
            throw new FetchError(`WebView 出站目标不在允许范围（${target}）`, { url: target })
          }
          throw e
        }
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
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          ...(c.expires > 0 ? { expires: Math.round(c.expires * 1000) } : {}),
          ...(c.secure ? { secure: true } : {}),
          ...(c.httpOnly ? { httpOnly: true } : {}),
        })),
      }
    } finally {
      await context.close().catch(() => undefined)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearIdleTimer()
    // 启动在途时先等它落地，否则 dispose 拿到的 browser 还是 null，启动完成后浏览器进程成孤儿
    await this.launching?.catch(() => undefined)
    const browser = this.browser
    this.browser = null
    if (browser !== null) await browser.close().catch(() => undefined)
  }
}
