import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import type { Page } from '../bridge.js'
import type { CookieJar } from '../http/cookies.js'
import { DecodeError, FetchError, redactOutboundError } from '../http/errors.js'
import { fetchTextPage, headerOf, overlayHeaders, scopedHeaders, splitUserAgent } from '../http/fetcher.js'
import type { FetchedPage, Fetcher, FetchInit } from '../http/fetcher.js'
import type { EgressPolicy } from '../http/egress.js'
import { extraAllowedSitesOf } from '../http/url.js'
import { sameSiteForCookies, urlOfEntry } from '../http/cookies.js'
import { applyLoginCheck, loginCheckOf } from './login-check.js'
import { capabilitiesOf } from './capabilities.js'
import { parseConcurrentRate, RateLimiter } from '../http/rate-limit.js'
import { assembleRequest, canonUrl, fetchInitOf } from '../http/request.js'
import type { RequestPlan } from '../http/request.js'
import { createSourceEval } from './source-eval.js'
import type { SourceEval } from './source-eval.js'
import type { NovelSource } from '../types.js'
import type { WebViewCookie, WebViewOptions, WebViewPage, WebViewRuntime } from '../http/webview.js'

/** 源请求执行缝的依赖。`webview` 只要 `fetch`；`jsTimeoutMs` 是活配置读口——沙箱预算随配置页热改，装配期抄快照会让改动等到重启。 */
export interface SourceRequestDeps {
  fetcher: Fetcher
  webview: Pick<WebViewRuntime, 'fetch'>
  cookieJar: CookieJar
  jsTimeoutMs: () => number
  /** 测试注入假时钟；缺省按 source.raw.concurrentRate 建 */
  rateLimiterFor?: (source: NovelSource) => RateLimiter
}

/** 引擎脚本出站面：只给 source-eval 的能力装配消费。两条不变量在这里从注释变成结构：浏览器只有 `webview` 一个入口（不带
 *  loginCheck），HTTP 只有 `fetchPage`（浏览器两键在类型上不可表达，运行时闯入即点名拒收）。 */
export interface ScriptEvalSurface {
  /** HTTP 出站（loginCheck 后置处理在内）；浏览器两键在类型上不可表达，运行时闯入即点名拒收 */
  fetchPage(url: string, init?: Omit<FetchInit, 'webView' | 'webJs'>): Promise<FetchedPage>
  /** 真浏览器出站：限速 + cookie 桥已接，**没有** loginCheck（该判据只属 HTTP） */
  webview: NonNullable<Fetcher['webview']>
  /** 脚本面的 cookie 表：源未授予 `cookie: site` 时**整格缺席**（脚本读 cookie 点名拒绝，不静默空串） */
  cookieJar?: CookieJar
  /** 与 `Fetcher` 同名能力位，但只在有值时建键（`NonNullable`）：显式 `undefined` 不是本面的形状——它是交给引擎脚本的上下文，缺席就是「这台没有这一位」。 */
  deviceId?: NonNullable<Fetcher['deviceId']>
  sourceSession?: NonNullable<Fetcher['sourceSession']>
  dispose?(): void
}

/** 一次出站抓取的两个消费面：脚本求值面（`fetcherFor`）与读面（`fetchText` / `fetchPage`）。读面自带 `webView`/`webJs`
 *  计划与 loginCheck；`signal` 只走读面——脚本出站由沙箱预算收口，调用方的取消不该从半路掐断一次求值。 */
export interface ReadFetchOptions {
  timeoutMs?: number
  /** 调用方取消：透传到 HTTP 出站。webView 支线**没有**取消面（浏览器导航不吃 AbortSignal）：那边的取消只在发起之前生效，
   *  不会掐断在途导航。 */
  signal?: AbortSignal
  /** 允许 4xx/5xx 响应正文流向列表规则（仅当 `ruleBookList` 为 JS 形态且后续零命中时由搜索面补抛）。 */
  allowError?: boolean
  /** 本次链路共享的变量表（供 `loginCheckJs` 的 `java.put` 与 `bookList` 共享）。 */
  vars?: Record<string, string>
}
export interface SourceText {
  text: string
  /** 钩子执行后实际发出的地址，可能带运行时票据，不可直接写入回执。 */
  requestedUrl: string
  /** 响应落地地址，供相对链接与规则求值使用。 */
  landedUrl: string
  /** 原地响应和仍需 POST 的跳转重用钩子执行前的请求规格，跳转到 GET 才使用落地地址。 */
  revisitUrl: string
  status?: number
}

export interface SourceRequest {
  fetcherFor(source: NovelSource): ScriptEvalSurface
  /** 书源求值面：源级 fetcher 与活预算的**唯一配对**。调用方只交源；`jsTimeoutMs` 仅按次覆盖，
   *  缺席即读当前配置。新面不该自己拼 `createSourceEval(request.fetcherFor(source), …)`。 */
  evalFor(source: NovelSource, opts?: { jsTimeoutMs?: number }): SourceEval
  fetchText(source: NovelSource, plan: RequestPlan, opts?: ReadFetchOptions): Promise<SourceText>
  fetchPage(source: NovelSource, plan: RequestPlan, opts?: ReadFetchOptions): Promise<Page>
}

/**
 * 源请求执行缝：一次出站抓取「动态头 → 限速 → webview/HTTP → loginCheck」顺序的**唯一**装配点。
 *
 * 为什么要有这一层：这套顺序必须只有一个装配点。若散在各面（搜索/发现/目录/正文各调 `resolveHeaders`，只有阅读门面的
 * 源级外观带限速与 loginCheck），真浏览器抓取会绕开限速、头部由每个调用方自己求值，头规则脚本里的一次网络调用还可能
 * 回头再求值头规则。要发请求的调用方只交 (source, plan)，不自己拼这份顺序。两个消费面按用途分开：`fetcherFor` 交出
 * **脚本求值面**（HTTP 已过 loginCheck、浏览器只经 `webview`），`fetchText` / `fetchPage` 是**读面**（保留 `webView` / `webJs`）。
 *
 * 三条不变量（本 module 的存在理由）：
 * - **真浏览器也过限速**：限速与动态头是共同前置，不挂在 HTTP 那一支上；引擎面（`@webjs:` / `java.webView`）与读面共用
 *   同一只按源令牌桶；浏览器与 HTTP jar 的双向桥也归这一层。引擎裸 `webView` 没有 RequestPlan，带源静态头与 UA 打底。
 * - **loginCheck 只作用于 HTTP**：它是 HTTP 响应的后置处理；替真浏览器页面重试/替换会把浏览器拿到的正文换成 HTTP 的。
 *   loginCheck 的替页与重试都走内部 raw 执行，所以重试仍受限速与动态头约束，但不会再次触发 loginCheck。
 * - **错误页也要过 loginCheck**：源声明 loginCheckJs 时 4xx/5xx 先以 allowError 返回给脚本看正文（Cloudflare 403/503 正是需求方）；
 *   脚本不替换时由本缝补抛 FetchError。`manual` 的 HEAD 探测仍按原语义放行任意状态码。
 * - **头规则只求值一次**：`initFor` 经 `fetcherFor` 求值一次后经 init 带入请求——头规则脚本自己的出站也受限速与 loginCheck；
 *   脚本里 `java.ajax` 打的是**静态头**，不回头再求值。外观再解析等于每个脚本请求叠加一次求值。
 *
 * **解码不归本缝**：它只按计划选 charset（`charsetOf`），解码归 `fetcher.decodeBody`。顺序里「动态头」排在「限速」前是实序。
 */
export function createSourceRequest(deps: SourceRequestDeps): SourceRequest {
  /** 书源出站的唯一策略：默认私网全拒；`net: private` 是能力表里的显式授予位（局域网源 / NAS）。 */
  const egressFor = (source: NovelSource): EgressPolicy => {
    const { net } = capabilitiesOf(source)
    return net === 'private' ? { mode: 'source', allowPrivate: true } : { mode: 'source' }
  }
  // 桶按「源 id + 当前 concurrentRate」认：改源规则会换掉源对象，只按 id 缓存会让新速率等到重启
  const limiters = new Map<string, { rateKey: string; limiter: RateLimiter }>()
  const LIMITER_CACHE_MAX = 1024
  const limiterFor = (source: NovelSource): RateLimiter => {
    if (deps.rateLimiterFor !== undefined) return deps.rateLimiterFor(source)
    const raw = source.raw
    const rate = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).concurrentRate : undefined
    // 速率键只做「同一份配置」的判等：字符串去空白、数字/布尔按字面，其余落空键（parseConcurrentRate 也认不出，退化不影响限速）。
    const rateKey =
      typeof rate === 'string' ? rate.trim() : typeof rate === 'number' || typeof rate === 'boolean' ? String(rate) : ''
    const cached = lruTouch(limiters, source.id)
    if (cached !== undefined && cached.rateKey === rateKey) return cached.limiter
    const limiter = new RateLimiter(parseConcurrentRate(rate))
    lruInsert(limiters, source.id, { rateKey, limiter }, LIMITER_CACHE_MAX)
    return limiter
  }

  /** 一次浏览器抓取：限速 + cookie 双向桥。读面与引擎面共用；不要从基础 fetcher 直接取浏览器——那会绕限速。 */
  const webviewFor = (
    source: NovelSource,
    signal?: AbortSignal,
    headersAuthoritative = false,
  ): Pick<WebViewRuntime, 'fetch'> => ({
    fetch: async (url: string, opts?: WebViewOptions): Promise<WebViewPage> => {
      opts ??= {} // 缺省在体内补：签名上这一格本来就是可选的
      signal?.throwIfAborted()
      await limiterFor(source).acquire(signal)
      // 导航本身不能中止，限速排队期间取消的读者不能再启动浏览器。
      signal?.throwIfAborted()
      // 引擎面裸调 webView 时也得带源静态头与 UA；读面已在 opts 里带齐（动态头 + UA），同名后者优先。
      // 读面再按目标 URL 收窄一次：HTTP 路径在 `initFor` 已剥过跨站鉴权头，这里把静态头/凭据头
      // 重新叠回去会把那次收窄抵消掉（`ADR-0170` 决定 6 的「防误发」）。
      const base = splitUserAgent(headerOf(source))
      // 读面交来的 headers 已是最终头（静态 + 动态 − url 选项脚本显式删掉的头），不能再叠回静态头基底；
      // 引擎裸调（给不全最终头）仍以源静态头打底，同名大小写不敏感覆盖。
      const rawHeaders =
        opts.headers === undefined
          ? base.headers
          : headersAuthoritative
            ? overlayHeaders({}, opts.headers)
            : overlayHeaders(base.headers, opts.headers)
      const headers =
        url.trim() === ''
          ? {}
          : scopedHeaders(rawHeaders, { baseUrl: source.baseUrl, extraSites: extraAllowedSitesOf(source.rules) }, url)
      const userAgent = opts.userAgent ?? base.userAgent
      const page = await deps.webview.fetch(url, {
        ...opts,
        headers,
        cookies: opts.cookies ?? browserCookiesOf(deps.cookieJar, source.baseUrl),
        egress: egressFor(source),
        // 浏览器授权位随源走：运行期拿不到这一格就默认拒绝（不启动、不出站）
        granted: capabilitiesOf(source).webview,
        ...(userAgent === undefined ? {} : { userAgent }),
        // 并发闸排队期间随本次抓取取消退队，不再等前面的浏览器抓取让槽。
        ...(signal === undefined ? {} : { signal }),
      })
      absorbWebviewCookies(deps.cookieJar, page)
      return page
    },
  })

  /** 内部 raw 执行：限速 + webview/HTTP；不跑 loginCheck（避免自递归），也不解析动态头（`initFor` 求值后带入）。 */
  const rawFetcherFor = (source: NovelSource): Fetcher => {
    return {
      fetchPage: async (url, init) => {
        const merged = { ...init, headers: { ...(init?.headers ?? {}) } }
        if (merged.webView === true || merged.webJs !== undefined) {
          // 浏览器抓取支持 GET 与 POST；拒绝 HEAD（只看响应头无页面可渲染）
          const webviewMethod = merged.method?.toUpperCase()
          if (webviewMethod !== undefined && webviewMethod !== 'GET' && webviewMethod !== 'POST') {
            throw new Error(`webView 只支持 GET/POST，收到 ${merged.method}：${url}`)
          }
          const { headers, userAgent } = splitUserAgent(merged.headers)
          const page = await webviewFor(source, merged.signal, true).fetch(url, {
            headers,
            cookies: browserCookiesOf(deps.cookieJar, source.baseUrl),
            ...(webviewMethod === 'POST' ? { method: 'POST' as const } : {}),
            ...(webviewMethod === 'POST' && merged.body !== undefined ? { body: merged.body } : {}),
            ...(userAgent === undefined ? {} : { userAgent }),
            ...(merged.timeoutMs === undefined ? {} : { timeoutMs: merged.timeoutMs }),
            ...(merged.webJs === undefined ? {} : { webJs: merged.webJs }),
          })
          return {
            raw: Buffer.from(page.html, 'utf8'),
            finalUrl: page.finalUrl,
            contentType: 'text/html',
            charset: 'utf-8',
            status: page.status,
            setCookie: [],
            headers: page.headers,
          }
        }
        merged.signal?.throwIfAborted()
        await limiterFor(source).acquire(merged.signal)
        merged.signal?.throwIfAborted()
        return deps.fetcher.fetchPage(url, { ...merged, egress: egressFor(source) })
      },
      // 引擎脚本（@webjs:/java.webView）也从这层取浏览器：同一令牌桶、同一 cookie 桥
      webview: webviewFor(source),
      ...(deps.fetcher.deviceId === undefined ? {} : { deviceId: deps.fetcher.deviceId }),
      ...(deps.fetcher.sourceSession === undefined ? {} : { sourceSession: deps.fetcher.sourceSession }),
      // 交给脚本的 adapter 也保留关出站 dispatcher 的能力位
      dispose: () => deps.fetcher.dispose?.(),
      // 脚本面能力位在这一层就收窄：loginCheckJs 也用这只 raw fetcher 建求值面，
      // 若在这里无条件挂 jar，`cookie: none` 会被 loginCheck 绕过。传输层仍走构造方给的 jar。
      ...(capabilitiesOf(source).cookie === 'site' ? { cookieJar: deps.cookieJar } : {}),
    }
  }

  /** HTTP 出站：限速 + loginCheck（读面与脚本面的 HTTP 共用；真浏览器形态不经此处）。 */
  const httpCheckedFor = (source: NovelSource): Fetcher => {
    const raw = rawFetcherFor(source)
    return {
      ...raw,
      fetchPage: async (url, init) => {
        // 没有 loginCheck 的源保持守门错误：不把 4xx 正文读进内存再抛
        if (loginCheckOf(source) === '') return raw.fetchPage(url, init)
        // loginCheck 的需求方正是 Cloudflare 403/503 拦截页：先放行最终错误页给它看正文；脚本没替换且未放行 allowError 时补回守门错误。
        const page = await raw.fetchPage(url, { ...init, allowError: true })
        const checked = await applyLoginCheck(raw, source, page, init, deps.jsTimeoutMs())
        if (checked === page && page.status >= 400 && init?.manual !== true && init?.allowError !== true) {
          throw new FetchError(`请求失败 ${page.status}: ${url}`, { url, status: page.status })
        }
        return checked
      },
    }
  }

  /** 读面 fetcher：自带 `webView`/`webJs` 计划；其余 HTTP 出站走 loginCheck 版。 */
  const readFetcherFor = (source: NovelSource): Fetcher => {
    const raw = rawFetcherFor(source)
    const checked = httpCheckedFor(source)
    return {
      ...raw,
      fetchPage: async (url, init) => {
        // 真浏览器页面原样返回（loginCheck 只作用于 HTTP 分支）
        if (init?.webView === true || init?.webJs !== undefined) return raw.fetchPage(url, init)
        return checked.fetchPage(url, init)
      },
    }
  }

  /** 脚本求值面：只给 source-eval 的能力装配消费。动态头不经本面求值——脚本侧的头由 `engineContextOf` 的惰性 provider 提供、
   *  由读面/init 带入；本面多求值一次就会让每个脚本请求叠加一次头规则求值。 */
  const fetcherFor = (source: NovelSource): ScriptEvalSurface => {
    const http = httpCheckedFor(source)
    return {
      fetchPage: async (url, init) => {
        // 类型上浏览器两键已不可表达；运行时闯入（js 调用方 / 断言绕过）点名拒收，不悄悄降级成 HTTP
        const raw = init as FetchInit | undefined
        if (raw?.webView === true || raw?.webJs !== undefined) {
          throw new Error(`脚本求值面的 fetchPage 只走 HTTP：真浏览器出站请走 webview（${url}）`)
        }
        return http.fetchPage(url, init)
      },
      webview: webviewFor(source),
      // 脚本 Cookie 面读能力表：`cookie: none` 时整格缺席（source-eval 的三个脚本口各自点名拒绝）
      ...(capabilitiesOf(source).cookie === 'site' ? { cookieJar: deps.cookieJar } : {}),
      ...(deps.fetcher.deviceId === undefined ? {} : { deviceId: deps.fetcher.deviceId }),
      ...(deps.fetcher.sourceSession === undefined ? {} : { sourceSession: deps.fetcher.sourceSession }),
      // 交给脚本的 adapter 也保留关出站 dispatcher 的能力位
      dispose: () => deps.fetcher.dispose?.(),
    }
  }

  /** 一次源求值的配对：脚本面 fetcher + 当前 js 预算。调用方不可以自己选 fetcher 或漏交预算。 */
  const evalFor = (source: NovelSource, opts?: { jsTimeoutMs?: number }): SourceEval =>
    createSourceEval(fetcherFor(source), source, {
      jsTimeoutMs: opts?.jsTimeoutMs ?? deps.jsTimeoutMs(),
    })

  /**
   * URL 选项 `js` 请求前钩子（Legado `UrlOption.js`）：在动态头与选项头都就位之后、真正发出之前跑脚本。
   * 脚本侧两个宿主绑定：`java.url`（当前地址）、`java.headerMap`（可变请求头表，put/remove 经沙箱
   * `__hmap.*` 落回本函数手里的 live 表）。完成值非空串 → 替换请求地址；头表就是最终头（删除也生效，
   * 故不能再拿动态头当基底二次叠加）。
   *
   * 失败不吞：脚本抛错照原样上抛（那是源规则错，不是网络错）。钩子只作用于**书源请求缝**；
   * 脚本自己 `java.ajax` 拼出来的带 js 选项 URL 不走这里（引擎桥没有源级求值缝可回）。
   */
  const applyUrlOptionJs = async (
    source: NovelSource,
    plan: RequestPlan,
    dynamic: Record<string, string>,
  ): Promise<{ plan: RequestPlan; baseHeaders: Record<string, string> }> => {
    if (plan.js === undefined) return { plan, baseHeaders: dynamic }
    const code = plan.js
    const live: Record<string, string> = { ...overlayHeaders(dynamic, plan.headers) }
    const outcome = await evalFor(source).runScript(code, {
      baseUrl: plan.url,
      // 宿主 evalJS(jsStr, url) 把当前地址当 result 传给脚本；保住这一格。
      result: plan.url,
      ...(plan.ruleUrl === undefined ? {} : { ruleUrl: plan.ruleUrl }),
      facet: 'rule',
      loc: { segmentIndex: -1, segmentRaw: code.slice(0, 200) },
      requestUrl: plan.url,
      requestHeaders: live,
    })
    // 完成值只认**字符串标量**（本仓 `value` 态）：列表/节点/正则行不是「给了新 URL」，按未给处理。
    // 不用 `firstValue`——它是给普通取值面的投影，会把 list join 成换行串（URL 位口径是 `firstUrlValue`，本处更窄：
    // 只收串）。Miss 与空串同样保留原地址：`?.toString()?.let` 的宿主口径只认「给了非空新串」。
    const nextUrl = outcome.value.kind === 'value' ? outcome.value.text : null
    const url = nextUrl === null || nextUrl === '' ? plan.url : nextUrl
    return { plan: { ...plan, url, headers: {} }, baseHeaders: live }
  }

  /** 一次出站的前置：动态头求值 + URL 选项 js 钩子 + 计划 → (可能改过的计划, init)。头规则脚本自己的出站也走本缝（限速/loginCheck）。 */
  const initFor = async (source: NovelSource, plan: RequestPlan, opts?: ReadFetchOptions) => {
    // 动态头每请求求值一次；头规则脚本里的 java.ajax 同样过本缝的限速与 loginCheck。不递归：resolveHeaders 给它打的是静态头。
    const dynamic = await evalFor(source).headers()
    const applied = await applyUrlOptionJs(source, plan, dynamic)
    // 头作用域在 URL 选项钩子之后收窄：钩子可能改地址，按生效后的 URL 判同站才有意义。
    const scoped = scopedHeaders(
      applied.baseHeaders,
      {
        baseUrl: source.baseUrl,
        extraSites: extraAllowedSitesOf(source.rules),
      },
      applied.plan.url,
    )
    return {
      plan: applied.plan,
      init: {
        ...fetchInitOf(applied.plan, scoped),
        ...(applied.plan.ruleUrl === undefined ? {} : { ruleUrl: applied.plan.ruleUrl }),
        ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
        ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
        ...(opts?.allowError === undefined ? {} : { allowError: opts.allowError }),
        ...(opts?.vars === undefined ? {} : { vars: opts.vars }),
      },
    }
  }

  /** webview 的 html 已是 UTF-8 JS 字符串：不按 URL 选项的 charset 二次解码 */
  const charsetOf = (plan: RequestPlan): string | undefined =>
    plan.webView || plan.webJs !== undefined ? 'utf-8' : plan.charset

  const fetchText: SourceRequest['fetchText'] = async (source, plan, opts) => {
    const prepared = await initFor(source, plan, opts)
    const requestedUrl = prepared.plan.url
    const { redirectedMethod, ...page } = await fetchTextPage(
      readFetcherFor(source),
      requestedUrl,
      prepared.init,
      charsetOf(prepared.plan),
    ).catch((e: unknown) => {
      // 改址后的请求可能携带临时凭据。抓取与解码错误分别带本跳和最终地址，以错误自己的地址脱敏。
      if (requestedUrl !== plan.url && (e instanceof FetchError || e instanceof DecodeError)) {
        throw redactOutboundError(e, e.url)
      }
      throw e
    })
    // 307/308 保留 POST，书号可能只在请求体里。重放原规格，由抓取层逐跳处理地址与头的作用域。
    const moved = requestedUrl !== page.landedUrl && canonUrl(requestedUrl) !== canonUrl(page.landedUrl)
    const useLanding = redirectedMethod !== 'POST' && (moved || (redirectedMethod === 'GET' && plan.method === 'POST'))
    const revisitUrl = useLanding ? page.landedUrl : (plan.urlWithOptions ?? plan.url)
    return { ...page, requestedUrl, revisitUrl }
  }

  return {
    fetcherFor,
    evalFor,
    fetchText,
    async fetchPage(source, plan, opts) {
      const { text, landedUrl, requestedUrl } = await fetchText(source, plan, opts)
      // 规则按落地地址解析；出错时只允许展示钩子执行前的地址。
      return {
        url: landedUrl,
        body: text,
        ...(requestedUrl === plan.url ? { requestedUrl } : { diagnosticUrl: plan.url }),
      }
    },
  }
}

/** 只消费正文时的文本抓取；需要解相对链接的读面用 fetchPage 保留落地地址。 */
export async function fetchSourceText(
  request: SourceRequest,
  source: NovelSource,
  url: string,
  opts?: ReadFetchOptions,
): Promise<string> {
  const plan = assembleRequest(url, {}, source.baseUrl)
  const { text } = await request.fetchText(source, plan, opts)
  return text
}

/** 浏览器 → JAR 的单点：**按 cookie 自己的域落**——浏览器 context 里可能同时有重定向前后几个域的 cookie，拿最终 URL 的
 *  host 当缺省域会把别的域的 host-only cookie 种到最终站点上。HttpOnly 位随条目走（传输可见、脚本不可读）。 */
function absorbWebviewCookies(jar: CookieJar, page: WebViewPage): void {
  for (const c of page.cookies) {
    // 浏览器回来的域可能带前导点；作用域 URL 的构造归 `urlOfEntry`，与 JAR → 浏览器同一条规则。
    // 非 `/` 开头的畸形 path 仍归一到根（旧口径），别让一次去重把作用域悄悄收窄。
    const path = c.path.startsWith('/') ? c.path : '/'
    jar.absorb(urlOfEntry({ ...c, domain: c.domain.replace(/^\./, ''), path }), [setCookieOfWebviewCookie(c)])
  }
}

/** JAR → 浏览器：**只给本源作用域内的条目**（浏览器是源可控的运行面，跨站 cookie 不该被它看见），
 *  保留 secure/expires/httpOnly（只带 name/value/domain/path 会把安全持久 cookie 降级成非安全会话 cookie）。 */
function browserCookiesOf(jar: CookieJar, scope: string): WebViewCookie[] {
  const out: WebViewCookie[] = []
  for (const e of jar.entries()) {
    // 浏览器拿到的 cookie 也按 cookie 的同站判据（eTLD+1，无端口维度）收窄
    if (!sameSiteForCookies(urlOfEntry(e), scope)) continue
    out.push({
      name: e.name,
      value: e.value,
      // Playwright 用前导点区分域 cookie 与 host-only；CookieJar 把点剥了，这里要按 hostOnly 补回，否则子域收不到。
      domain: e.hostOnly ? e.domain : `.${e.domain}`,
      path: e.path,
      ...(e.expires === null ? {} : { expires: e.expires }),
      ...(e.secure ? { secure: true } : {}),
      ...(e.httpOnly ? { httpOnly: true } : {}),
    })
  }
  return out
}

/** 浏览器 → JAR：Playwright 的 domain 带前导点表示域 cookie，不带点是 host-only；据此决定是否写 Domain 属性。 */
function setCookieOfWebviewCookie(c: WebViewCookie): string {
  const parts = [`${c.name}=${c.value}`, `Path=${c.path}`]
  if (c.domain.startsWith('.')) parts.push(`Domain=${c.domain}`)
  if (c.secure === true) parts.push('Secure')
  if (c.httpOnly === true) parts.push('HttpOnly')
  if (c.expires !== undefined && c.expires > 0) parts.push(`Expires=${new Date(c.expires).toUTCString()}`)
  return parts.join('; ')
}
