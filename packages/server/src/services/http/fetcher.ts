import iconv from 'iconv-lite'
import { Agent, ProxyAgent } from 'undici'
import { encodingKnown } from '@dsh-novel/shared/encoding.js'
import { DecodeError, FetchError } from './errors.js'
import { normalizeProxyUrl, parseProxyUrl, redactProxyUrl } from './proxy.js'
import { assertEgressUrl, createGuardedLookup } from './egress.js'
import type { EgressPolicy } from './egress.js'
import { isSchemeDowngrade, sameSiteForHeaders, siteOf } from './url.js'
import type { NormalizedRules, SourceAuth } from '../types.js'
import { readValue, type ValueSource } from '../sources/value-source.js'
import type { CookieJar } from './cookies.js'
import type { SourceSession } from '@dsh-novel/engine/index.js'

export interface FetchedPage {
  raw: Buffer
  finalUrl: string
  /** 逐跳跟随后实际发出的方法。即使落地地址相同，302 和 307 的 POST 重访语义也不同。 */
  redirectedMethod?: string
  /** Content-Type 头原文（无则 undefined） */
  contentType: string | undefined
  /** 从 Content-Type 提取的 charset（无则 undefined） */
  charset: string | undefined
  /** HTTP 状态码。缺省对非 2xx 抛 FetchError，所以成功页里恒 2xx/3xx；`manual: true`（java.head 探测）例外——那时这一项就是要读的状态。 */
  status: number
  /** 响应 `Set-Cookie` 原文数组（无则空）——`java.post(...).cookies()` 的数据源；配置了 jar 时 fetchPage 已自动落库（矩阵 `b-cookie-jar`）。 */
  setCookie: string[]
  /** 响应头表（小写键名）——`java.head` 的 `.headers()` 数据源；手工构造的测试页可缺省。 */
  headers?: Record<string, string>
  /** loginCheckJs 替换过正文：raw 是本仓按 UTF-8 重编码的，原始 charset 不再适用（decodeBody 据此忽略声明的 charset）。 */
  replaced?: boolean
}

export interface FetcherOptions {
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  /** 本 fetcher 的缺省出站策略；`fetchPage` 的 `init.egress` 优先。两者都缺席时拒绝发请求。 */
  egress?: EgressPolicy
  /** 出站代理（Node 的 fetch 不读系统代理）；null/''/direct = 直连。可以是活 getter——每次请求前读当前值，配置页改了不必重建。 */
  proxyUrl?: ValueSource<string | null>
  /** 域/路径感知的 cookie jar（一张表跨源共享）：请求缺省带同 host/path 的 cookie，响应 Set-Cookie 自动落库。显式 Cookie 头优先；
   *  jar 在构造时给，门面只读不再写回（见 reading.from）。 */
  cookieJar?: CookieJar
  /** 宿主设备 ID（androidId 的稳定替代）；由构造方给，门面不再写回 */
  deviceId?: string
  /** 源级状态会话；由构造方给，门面不再写回 */
  sourceSession?: SourceSession
}

/** 一次抓取的 init 形状：接口与实现共用这一份，新增字段不再需要两处同步。 */
export interface FetchInit {
  headers?: Record<string, string>
  method?: string
  body?: string
  /** 本次请求的出站策略（source/trusted）；缺省读 `FetcherOptions.egress`，两者都缺席即拒绝发请求。 */
  egress?: EgressPolicy
  /** 本次调用的超时覆盖（缺省 = createFetcher 的 timeoutMs）；超时 abort + FetchError */
  timeoutMs?: number
  /** HEAD 探测姿态：redirect:'manual' 且非 2xx 不抛——要的就是 3xx 的状态与头（`java.head`） */
  manual?: boolean
  /** 不跟重定向但 >=400 仍抛（`java.get` 走这一姿态；钉子见 `tests/server/services/http/fetcher.test.ts`） */
  noFollow?: boolean
  /** 规则 URL 选项声明的 charset（`fetchInitOf` 带入；loginCheckJs 读原页时按它解码） */
  declaredCharset?: string
  /** 非 2xx 的额外重试次数（只重拿到响应的 HTTP 错；连接/超时不重） */
  retry?: number
  /** 真浏览器抓取（由源级 fetcher 外观消费；基础 fetcher 忽略） */
  webView?: boolean
  webJs?: string
  /** 非 2xx 也返回页面（源请求缝给 loginCheck 看 403/503 正文，或 JS bookList 自行处理 404 正文；未替换/无结果时由调用方补抛） */
  allowError?: boolean
  /** 本次请求的规则 URL（插值并按请求 charset 编码后、绝对化前；GET query 可能已重编码。供 loginCheckJs 读取 `java.ruleUrl`）。 */
  ruleUrl?: string
  /** 本次检索/浏览链路共享的变量表（透传给 loginCheckJs 写 `java.put`）。 */
  vars?: Record<string, string>
  /** 调用方的取消信号。中止时**不**当超时归类：抛出 signal.reason，让上层把「用户取消」与「站点慢」分开（宿主工具面据此判 ABORTED）。 */
  signal?: AbortSignal
  /** 响应体上限（字节）：超过即取消流并抛 FetchError。缺省不设限；订阅/清单这类「应当很小」的读口显式给上限。 */
  maxBytes?: number
}

export interface Fetcher {
  /** 真浏览器能力（源级外观/组合根可挂；引擎 `@webjs:` / `java.webView` 从它取） */
  webview?: {
    fetch(
      url: string,
      opts?: { webJs?: string; html?: string; method?: 'GET' | 'POST'; body?: string },
    ): Promise<{ html: string }>
  }
  /** 宿主设备 ID（androidId 的稳定替代；数据根 device-id 生成一次） */
  deviceId?: string
  /** 源级状态会话（可落盘；引擎脚本从 EvalContext.session 取） */
  sourceSession?: SourceSession
  /** 域/路径感知的 HTTP cookie jar（引擎脚本经 Packages CookieManager/CookieStore 读写同一张表） */
  cookieJar?: CookieJar
  fetchPage(url: string, init?: FetchInit): Promise<FetchedPage>
  /** 关掉当前出站 dispatcher（代理连接池）。卸载时调用；之后再抓取会按当前 proxyUrl 重建。 */
  dispose?(): void
}

/** fetch 的 init 加上 undici 扩展位（dispatcher）——标准 lib.dom 类型里没有这个键 */
type FetchImplInit = RequestInit & { dispatcher?: unknown }
type FetchLike = (url: string, init?: FetchImplInit) => Promise<Response>

/** 出站默认耐心。**本常量是缺省值的唯一主人**：`src/config.ts` 的 schema `.default()` 与 `reading.from()` 的回退都引它——多请求目录脚本一轮连打数个请求，窄超时必炸。 */
export const DEFAULT_TIMEOUT_MS = 15_000
/** 生产抓取与录制共用响应头解析，兼容带引号的 charset 参数。 */
export function declaredCharsetOf(contentType: string | undefined): string | undefined {
  return contentType?.match(/(?:^|;)\s*charset\s*=\s*["']?([^;\s"']+)/i)?.[1]
}
/** 嗅探用：`<meta charset=…>`（HTML5）与 `<meta http-equiv content="…charset=…">`（遗留形态） */
const META_CHARSET_RE = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i
const META_CONTENT_CHARSET_RE = /<meta[^>]+content\s*=\s*["'][^"']*charset=([\w-]+)/i

/** 缺省请求头：Node fetch 默认不带 User-Agent——站点 WAF 按 UA 过滤直接 403；调用方显式声明的同名头永远优先。 */
const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

/** User-Agent 归 context.userAgent：塞进 extraHTTPHeaders 会被浏览器默认 UA 覆盖/并存。请求头拆分归这一处——源请求缝与 WebView 读同一份判据。 */
export function splitUserAgent(headers: Record<string, string>): {
  headers: Record<string, string>
  userAgent?: string
} {
  const out: Record<string, string> = {}
  let userAgent: string | undefined
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'user-agent') userAgent = v
    else out[k] = v
  }
  return userAgent === undefined ? { headers: out } : { headers: out, userAgent }
}

/** 出站头合并的输入面：只看「规则头 / 凭据头 / 凭据 cookie」这三样。书源之外（朗读引擎）也走同一条合并口径——它给不出整个
 *  NovelSource，但给得出这三格；参数收窄在这里，合并实现仍只有 headerOf 一份。 */
export interface HeaderSource {
  rules: Pick<NormalizedRules, 'header'>
  auth?: SourceAuth
}

/**
 * 本源**实际发出去**的 User-Agent：源静态头 / auth 头覆盖 → 缺省 UA 打底。**大小写不敏感**（`user-agent` 与 `User-Agent`
 * 是同一条头），只按原样查键会让声明小写形态的源被误报成缺省 UA。唯一消费者是 `java.getWebViewUA()` 的 ctx 接线
 * （矩阵 `h-java-webview-ua`）。同步取值，不含 `@js:` 动态头——脚本要的是「给我一个能用的 UA」。
 */
export function effectiveUserAgent(source: HeaderSource): string {
  const { userAgent } = splitUserAgent(headerOf(source))
  return userAgent ?? DEFAULT_HEADERS['User-Agent'] ?? ''
}

/**
 * 同名头按**大小写不敏感**的同一性覆盖：`over` 的每个键落位前先摘掉 `base` 里的同义键。裸 `{...base, ...over}` 会让
 * `user-agent` 与缺省 `User-Agent` 并存，undici 合成一条 `"默认, 源"` 的畸形头。本函数是这条判据的唯一实现
 * （缺省头合并与朗读引擎「静态头打底、计划头覆盖」两处共用）。
 */
export function overlayHeaders(base: Record<string, string>, over: Record<string, string>): Record<string, string> {
  // 逐条重排而不是删键：同义键（大小写不同）连键名一起摘掉，后者的拼写随后落位
  let entries: Array<[string, string]> = Object.entries(base)
  for (const [k, v] of Object.entries(over)) {
    const same = k.toLowerCase()
    entries = [...entries.filter(([key]) => key.toLowerCase() !== same), [k, v]]
  }
  return Object.fromEntries(entries)
}

/** 缺省头打底 + 调用方同名头覆盖（覆盖判据住 overlayHeaders 一份）；钉子：fetcher.test.ts 的「两键并存会合成畸形头」那组。 */
function mergeHeaders(init?: Record<string, string>): Record<string, string> {
  return overlayHeaders(DEFAULT_HEADERS, init ?? {})
}

/** 重定向链上限（source 模式；trusted 仍交给 undici 的默认上限）。 */
const MAX_REDIRECTS = 5

/** 跨站/降级时要摘掉的鉴权头（大小写不敏感）；自定义鉴权头在跨站时整表退回 DEFAULT_HEADERS，不靠这张表兜底。 */
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key', 'x-auth-token'])

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !SENSITIVE_HEADERS.has(k.toLowerCase())))
}

function withoutBodyHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([k]) => {
      const name = k.toLowerCase()
      return name !== 'content-length' && name !== 'content-type'
    }),
  )
}

/**
 * 出站头卫生：书源把 Content-Length 写死在 header 里（纵横中文形态），而 undici 会按实测 body 重算长度，
 * 两者不符直接抛 RequestContentLengthMismatchError（Android OkHttp 则会重算）。长度是传输层事实、不是规则
 * 可声明的东西，一律剥离；`Reflect.deleteProperty` 是因为类型感知 lint 的 no-dynamic-delete 只看 `delete obj[k]`。
 */
function stripContentLength(headers: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-length') Reflect.deleteProperty(headers, key)
  }
  return headers
}

/** 守门口径的唯一实现：缺省非 2xx；`manual`（HEAD 探测看 3xx）放行任意状态；`noFollow` 只放行 3xx。 */
function isFailedResponse(res: Response, init: FetchInit | undefined): boolean {
  return init?.manual === true ? false : init?.noFollow === true ? res.status >= 400 : !res.ok
}

/**
 * 把一张已合并的头表按目标 URL 收窄：
 * - 同站且未降级：原样保留（http→https、m.→www 不误杀 WAF 源）；
 * - 同站但 `https→http`：只摘敏感头；
 * - 跨站：只留安全缺省（UA/Accept/Accept-Language），除非目标站点在 `extraSites` 里显式声明过。
 *
 * 这是「防误发」的卫生措施，不是恶意源边界：源脚本本来就能显式把登录材料塞进 `java.ajax` 的头参数。
 */
export function scopedHeaders(
  headers: Record<string, string>,
  source: { readonly baseUrl: string; readonly extraSites?: ReadonlySet<string> },
  requestUrl: string,
): Record<string, string> {
  const same = sameSiteForHeaders(source.baseUrl, requestUrl)
  const downgrade = isSchemeDowngrade(source.baseUrl, requestUrl)
  if (same && !downgrade) return headers
  if (same && downgrade) return stripSensitiveHeaders(headers)
  try {
    if (source.extraSites?.has(siteOf(new URL(requestUrl).hostname)) === true) return headers
  } catch {
    // 非法 URL 由抓取层的 assertEgressLiteral 点名；这里不猜
  }
  const ua = Object.entries(headers).find(([k]) => k.toLowerCase() === 'user-agent')
  return ua === undefined ? { ...DEFAULT_HEADERS } : { ...DEFAULT_HEADERS, 'User-Agent': ua[1] }
}

/**
 * 守门抓取器：唯一出站口。超时/网络层失败/HTTP 非 2xx 分别类型化为 FetchError，绝不把未分类异常漏给上层。
 * `allowError` 是源请求缝给 loginCheckJs 看错误页的窄例外（manual 的 HEAD 探测另有放行语义）。
 */
export function createFetcher(opts?: FetcherOptions): Fetcher {
  const fetchImpl = (opts?.fetchImpl ?? globalThis.fetch) as FetchLike
  const defaultTimeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  // 代理走 undici 的 ProxyAgent（dispatcher）：Node 的 fetch 不认系统代理，有代理才通的站点直连会被 302/重置。
  // 配置页可运行中改 proxyUrl，所以每请求重读、**按 URL 复用**（同 URL 重建等于每次抓取丢掉连接池；换 URL 必须关旧）。
  let lastProxy: string | null | undefined
  let dispatcher: ProxyAgent | undefined
  // 直连 source 模式的 Agent：lookup 钩子在做 TCP 解析的瞬间校验并钉住 IP（抗 DNS rebinding）。
  // 只按 allowPrivate 缓存两只；测试注入 fetchImpl 时不建（否则假 fetch 也会被真实 DNS 解析拦住）。
  let directPublicAgent: Agent | undefined
  let directPrivateAgent: Agent | undefined
  const currentDispatcher = (): ProxyAgent | undefined => {
    const next = normalizeProxyUrl(readValue(opts?.proxyUrl ?? null))
    if (next === lastProxy) return dispatcher
    const previous = dispatcher
    dispatcher = undefined
    // 旧实例一关，缓存键必须同时作废：否则「A 通 → B 坏 → 换回 A」时 A 会被当成「未变化的当前值」，请求拿 undefined 的 dispatcher 静默走直连。
    lastProxy = undefined
    if (previous !== undefined) void previous.close().catch(() => undefined)
    if (next === null) {
      lastProxy = null
      return undefined
    }
    try {
      dispatcher = new ProxyAgent(parseProxyUrl(next))
    } catch (e) {
      // 坏地址成 FetchError 而不是裸 TypeError；回显整体先脱敏——userinfo 里的密码不许进日志（错误对象常被整个交给 logger）。
      const shown = redactProxyUrl(next)
      const detail = e instanceof Error ? e.message : String(e)
      throw new FetchError(`代理地址非法: ${shown}（${redactProxyUrl(detail)}）`, { url: shown })
    }
    // 缓存键只在构建成功后落地：失败不记账，坏地址才会每次都炸，而不是被当成「当前值」静默直连。
    lastProxy = next
    return dispatcher
  }

  const dispatcherFor = (
    policy: EgressPolicy | undefined,
  ): { dispatcher: ProxyAgent | Agent | undefined; proxied: boolean } => {
    const proxy = currentDispatcher()
    if (proxy !== undefined) return { dispatcher: proxy, proxied: true }
    if (policy?.mode === 'source' && opts?.fetchImpl === undefined) {
      if (policy.allowPrivate === true) {
        directPrivateAgent ??= new Agent({ connect: { lookup: createGuardedLookup(policy) } })
        return { dispatcher: directPrivateAgent, proxied: false }
      }
      directPublicAgent ??= new Agent({ connect: { lookup: createGuardedLookup(policy) } })
      return { dispatcher: directPublicAgent, proxied: false }
    }
    return { dispatcher: undefined, proxied: false }
  }

  /** 两条抓取路径共用的响应收尾：元数据投影、Set-Cookie 落 jar、按上限读体（读法由调用方给，
   *  source 路径还要把读体塞进整链 deadline）。 */
  const finishPage = async (
    res: Response,
    finalUrl: string,
    setCookie: string[],
    redirectedMethod: string | undefined,
    read: () => Promise<Buffer>,
  ): Promise<FetchedPage> => {
    const contentType = res.headers.get('content-type') ?? undefined
    const charset = declaredCharsetOf(contentType)?.toLowerCase()
    api.cookieJar?.absorb(finalUrl, setCookie)
    return {
      raw: await read(),
      finalUrl,
      ...(redirectedMethod === undefined ? {} : { redirectedMethod }),
      contentType,
      charset,
      status: res.status,
      setCookie,
      headers: Object.fromEntries(res.headers.entries()),
    }
  }

  // jar / deviceId / sourceSession 走**对象字段**而不是建厂闭包：脚本面与请求面必须读到同一实例（jar 还要求构造方与门面给同一张）。
  const api: Fetcher = {
    ...(opts?.cookieJar === undefined ? {} : { cookieJar: opts.cookieJar }),
    ...(opts?.deviceId === undefined ? {} : { deviceId: opts.deviceId }),
    ...(opts?.sourceSession === undefined ? {} : { sourceSession: opts.sourceSession }),
    async fetchPage(url: string, init?: FetchInit): Promise<FetchedPage> {
      const policy = init?.egress ?? opts?.egress
      if (policy === undefined) {
        // 不静默落 trusted：漏传策略的后果是「书源出站失去全部目的地判据」，必须当场炸。
        throw new Error('缺少 egress 策略：fetchPage 必须显式给出 source/trusted（或 createFetcher 构造期给缺省）')
      }
      return fetchPageWithPolicy(url, init, policy)
    },
    dispose() {
      const previous = dispatcher
      dispatcher = undefined
      // 作废缓存键：dispose 之后调用方若还在抓取，要按当前值重建而不是复用已关闭的实例。
      lastProxy = undefined
      const pubAgent = directPublicAgent
      const privAgent = directPrivateAgent
      directPublicAgent = undefined
      directPrivateAgent = undefined
      // close 的拒绝在拆除路径上不可处理（连接池已不归任何人），吞掉只为不让它变成 unhandled rejection。
      if (previous !== undefined) void previous.close().catch(() => undefined)
      if (pubAgent !== undefined) void pubAgent.close().catch(() => undefined)
      if (privAgent !== undefined) void privAgent.close().catch(() => undefined)
    },
  }

  /** trusted：保持 undici 的默认重定向/剥头语义，只补上 egress 必填与统一超时。 */
  /** 两条抓取路径的唯一实现：trusted 分支只保留 trusted 的重定向/超时语义，其余共用同一套重试、取体与错误映射。 */
  async function fetchPageWithPolicy(
    url: string,
    init: FetchInit | undefined,
    policy: EgressPolicy,
  ): Promise<FetchedPage> {
    const trusted = policy.mode === 'trusted'
    const timeoutMs = init?.timeoutMs ?? defaultTimeoutMs
    const attempts = Math.max(0, Math.floor(init?.retry ?? 0))
    const external = init?.signal
    external?.throwIfAborted()
    const explicitCookie = Object.keys(init?.headers ?? {}).some((k) => k.toLowerCase() === 'cookie')
    let currentUrl = url
    let method = (init?.method ?? 'GET').toUpperCase()
    let body: string | undefined = init?.body
    let outHeaders = stripContentLength(mergeHeaders(init?.headers))
    let retryLeft = attempts
    let hop = 0
    let ctrl = new AbortController()
    const abortByCaller = (): void => {
      ctrl.abort()
    }
    external?.addEventListener('abort', abortByCaller, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    const startAttempt = (): Promise<never> => {
      if (timer !== undefined) clearTimeout(timer)
      ctrl = new AbortController()
      return new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ctrl.abort()
          reject(new FetchError(`请求超时 ${timeoutMs}ms: ${url}`, { url }))
        }, timeoutMs)
        // 测试与短进程不被超时定时器吊住；trusted 的每 attempt 定时器同样不应吊住。
        timer.unref()
      })
    }
    let deadline = startAttempt()
    try {
      for (;;) {
        external?.throwIfAborted()
        const { dispatcher: activeDispatcher, proxied } = dispatcherFor(policy)
        if (!trusted) {
          // 测试注入 fetchImpl 时没有真实 socket 可钉：没有显式 resolve 就跳过 DNS 闸（字面量闸仍生效）。
          const skipDns = proxied || (opts?.fetchImpl !== undefined && policy.resolve === undefined)
          await assertEgressUrl(currentUrl, policy, { proxied: skipDns })
        } else {
          let parsed: URL
          try {
            parsed = new URL(currentUrl)
          } catch {
            throw new FetchError(`无效的请求地址：${currentUrl}`, { url: currentUrl })
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new FetchError(`禁止的协议 ${parsed.protocol}：${currentUrl}`, { url: currentUrl })
          }
        }
        if (trusted) {
          if (api.cookieJar !== undefined && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'cookie')) {
            const cookie = api.cookieJar.headerFor(currentUrl)
            if (cookie !== '') outHeaders.Cookie = cookie
          }
        } else if (!explicitCookie && api.cookieJar !== undefined) {
          for (const key of Object.keys(outHeaders)) {
            if (key.toLowerCase() === 'cookie') Reflect.deleteProperty(outHeaders, key)
          }
          const cookie = api.cookieJar.headerFor(currentUrl)
          if (cookie !== '') outHeaders.Cookie = cookie
        }
        const redirect = trusted
          ? init?.manual === true || init?.noFollow === true
            ? ('manual' as const)
            : undefined
          : ('manual' as const)
        const res = await Promise.race([
          fetchImpl(currentUrl, {
            headers: outHeaders,
            ...(trusted ? (init?.method === undefined ? {} : { method: init.method }) : { method }),
            ...(body === undefined ? {} : { body }),
            ...(redirect === undefined ? {} : { redirect }),
            signal: ctrl.signal,
            ...(activeDispatcher === undefined ? {} : { dispatcher: activeDispatcher }),
          }),
          deadline,
        ])
        const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
        const landed = res.url || currentUrl
        const location = res.headers.get('location')
        const isRedirect = res.status >= 300 && res.status < 400 && location !== null
        if (!trusted && isRedirect && init?.manual !== true && init?.noFollow !== true) {
          // 中间跳的 Set-Cookie 要进 jar（下一跳要带）；成功 / allowError 终态由 finishPage 统一 absorb 一次，失败终态在抛出前 absorb。
          api.cookieJar?.absorb(landed, setCookie)
          await res.body?.cancel().catch(() => undefined)
          if (hop >= MAX_REDIRECTS) throw new FetchError(`重定向超过 ${MAX_REDIRECTS} 跳：${url}`, { url })
          let nextUrl: string
          try {
            nextUrl = new URL(location, currentUrl).toString()
          } catch {
            throw new FetchError(`重定向 Location 不是合法地址：${location}`, { url: currentUrl })
          }
          const same = sameSiteForHeaders(currentUrl, nextUrl)
          const downgrade = isSchemeDowngrade(currentUrl, nextUrl)
          if (!same) outHeaders = { ...DEFAULT_HEADERS }
          else if (downgrade) outHeaders = stripSensitiveHeaders(outHeaders)
          if (
            (res.status === 301 || res.status === 302 || res.status === 303) &&
            method !== 'GET' &&
            method !== 'HEAD'
          ) {
            method = 'GET'
            body = undefined
            outHeaders = withoutBodyHeaders(outHeaders)
          }
          currentUrl = nextUrl
          hop += 1
          continue
        }
        if (isFailedResponse(res, init)) {
          const retryable = trusted || method === 'GET' || method === 'HEAD'
          if (retryLeft > 0 && retryable) {
            retryLeft -= 1
            if (!trusted) api.cookieJar?.absorb(landed, setCookie)
            await res.body?.cancel().catch(() => undefined)
            if (trusted) deadline = startAttempt()
            continue
          }
          if (init?.allowError !== true) {
            // 失败终态不经过 finishPage：错误响应上种的会话 cookie 同样要进 jar（与重定向 / 重试同口径）。
            if (!trusted) api.cookieJar?.absorb(landed, setCookie)
            await res.body?.cancel().catch(() => undefined)
            throw new FetchError(`请求失败 ${res.status}: ${currentUrl}`, { url: currentUrl, status: res.status })
          }
        }
        return await finishPage(res, landed, setCookie, hop > 0 ? method : undefined, () =>
          Promise.race([readBodyLimited(res, landed, init?.maxBytes, ctrl.signal), deadline]),
        )
      }
    } catch (e) {
      if (external?.aborted === true) throw external.reason ?? new Error('请求已取消')
      if (e instanceof FetchError) throw e
      if (e instanceof Error && e.name === 'AbortError') {
        throw new FetchError(trusted ? `请求超时 ${timeoutMs}ms: ${url}` : `请求已取消: ${url}`, { url })
      }
      throw new FetchError(`网络错误: ${url}（${String(e)}）`, { url })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      external?.removeEventListener('abort', abortByCaller)
    }
  }
  return api
}

/** 有上限地读响应体：声明了 content-length 且超限就先取消流；否则边读边计。超限是**本地判据**、不是上游回答的失败：
 *  错误不带 status——带上就会落进「拿到响应但状态码不成功」那条重试判据，同一份超大响应被重打一遍。 */
export async function readBodyLimited(
  res: Response,
  url: string,
  maxBytes: number | undefined,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted === true) {
    const err = new Error('请求已中止')
    err.name = 'AbortError'
    throw err
  }
  if (maxBytes === undefined) return Buffer.from(await res.arrayBuffer())
  const declared = res.headers.get('content-length')
  if (declared !== null && Number(declared) > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    throw new FetchError(`响应超过大小上限 ${maxBytes} 字节: ${url}`, { url })
  }
  if (res.body === null) return Buffer.alloc(0)
  const reader = res.body.getReader()
  // 整链 deadline 到点时必须把流也取消：只 abort 连接、留着 reader 不读，慢速 body 仍能拖住这一趟。
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new FetchError(`响应超过大小上限 ${maxBytes} 字节: ${url}`, { url })
      }
      // 共享流块的底层内存（不复制）；流实现保证已交出的 chunk 不会被复用。
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
  return Buffer.concat(chunks, total)
}

/**
 * Buffer 层显式解码链（禁默认 UTF-8 硬解）：⓪ 声明覆盖（searchUrl 选项 charset）→ ① Content-Type charset → ② 缺位且内容去
 * BOM/前导空白后是 HTML/XML 开头 → 前 1024 字节 latin1 嗅探 meta → ③ 兜底 UTF-8。声明解不出 → DecodeError。
 */
export function decodeBody(page: FetchedPage, declaredCharset?: string): string {
  // 空串声明视为缺位，走后续嗅探链。被 loginCheck 替换过的正文按 UTF-8 重编码，声明的 charset 对它不成立——
  // 此时按 page.charset（替换时置 utf-8）走，否则会把替换正文解成乱码。
  const declared = page.replaced === true ? undefined : declaredCharset
  const cs = nonEmpty(declared) ?? nonEmpty(page.charset) ?? sniffCharset(page.raw)
  if (!encodingKnown(cs)) {
    throw new DecodeError(`无法解码 charset=${cs}: ${page.finalUrl}`, { url: page.finalUrl, charset: cs })
  }
  return iconv.decode(page.raw, cs)
}

/**
 * 抓取 + 解码 + 落地地址的单点。超时只由 fetcher 自身收口；不要在这里再竞速一个**不 abort** 的定时器，否则两套超时并存。
 */
export async function fetchTextPage(
  fetcher: Fetcher,
  url: string,
  init: FetchInit,
  declaredCharset?: string,
): Promise<{ text: string; landedUrl: string; status?: number; redirectedMethod?: string }> {
  const page = await fetcher.fetchPage(url, init)
  return {
    text: decodeBody(page, declaredCharset),
    landedUrl: page.finalUrl,
    ...(page.redirectedMethod === undefined ? {} : { redirectedMethod: page.redirectedMethod }),
    ...(init.allowError === true ? { status: page.status } : {}),
  }
}

function nonEmpty(s: string | undefined): string | undefined {
  return s === undefined || s.trim() === '' ? undefined : s.trim()
}

export function sniffCharset(raw: Buffer): string {
  // 只嗅前 1024 字节：整份 multi-MB 响应先转 latin1 会白白复制一遍全文。
  const probe = stripBom(raw.subarray(0, 1024)).toString('latin1')
  const head = probe.trimStart().toLowerCase()
  if (
    head.startsWith('<!doctype') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<?xml')
  ) {
    const hit = probe.match(META_CHARSET_RE)?.[1] ?? probe.match(META_CONTENT_CHARSET_RE)?.[1]
    if (hit !== undefined) return hit.toLowerCase()
  }
  return 'utf-8'
}

function stripBom(buf: Buffer): Buffer {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3)
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return buf.subarray(2)
  }
  return buf
}

/**
 * 出站请求头合并：源静态 rules.header 打底 → 非 expired 的 auth.headers 覆盖同名 → Cookie 段合并（静态 Cookie 按段收集去重，auth.cookies 名占优先）。
 */
export function headerOf(source: HeaderSource): Record<string, string> {
  const auth = source.auth !== undefined && !source.auth.expired ? source.auth : undefined
  const out = overlayHeaders(source.rules.header ?? {}, auth?.headers ?? {})

  const authCookies = auth?.cookies ?? {}
  const segs: string[] = []
  const seen = new Set<string>()
  const staticCookies: string[] = []
  for (const key of Object.keys(out)) {
    if (key.toLowerCase() !== 'cookie') continue
    const val = out[key]
    if (val !== undefined) staticCookies.push(val)
    Reflect.deleteProperty(out, key)
  }
  for (const rawCookie of staticCookies) {
    for (const seg of rawCookie.split(';')) {
      const trimmed = seg.trim()
      if (trimmed === '') continue
      const eq = trimmed.indexOf('=')
      const name = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim()
      if (name in authCookies || seen.has(name)) continue // auth 名占优；静态同名段丢弃
      seen.add(name)
      segs.push(trimmed)
    }
  }
  for (const [k, v] of Object.entries(authCookies)) segs.push(`${k}=${v}`)
  if (segs.length > 0) out.Cookie = segs.join('; ')
  return out
}
