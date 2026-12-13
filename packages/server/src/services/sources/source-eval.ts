import { domHandleOf, evaluate } from '@dsh-novel/engine/index.js'
import type { DomHandle, EngineValue, Facet, LiveNode, SourceSession } from '@dsh-novel/engine/index.js'
import type { SegmentLoc } from '@dsh-novel/engine/types.js'
// runScript 深引（服务半唯一入口）：header 规则求值走沙箱完成值语义；引擎 barrel 刻意不收 runScript——服务半跑脚本一律经本文件的 SourceEval。
import { runScript } from '@dsh-novel/engine/js-sandbox.js'
import type { ResponseHost } from '@dsh-novel/engine/host-object.js'
import {
  engineFetch,
  engineFetchConn,
  engineFetchGet,
  engineFetchHead,
  engineFetchPost,
  engineFetchRaw,
} from '../engine-fetch.js'
import type { HeadersInput } from '../engine-fetch.js'
import { headerOf, effectiveUserAgent, overlayHeaders } from '../http/fetcher.js'
import type { Fetcher } from '../http/fetcher.js'
import { jsHeaderCodeOf, parseObjectJson, stringTableOf } from './normalize.js'
import { firstValue } from '../bridge.js'
import type { SubRuleEval } from '../bridge.js'
import { log } from '../http/log.js'
import type { ShelfBook } from '@dsh-novel/shared/wire.js'
import type { NormalizedRules, SourceAuth } from '../types.js'

/**
 * 源求值缝：一条书源上的**一次脚本/规则求值**只有这一处装配——能力位（fetch 族 / 浏览器 / cookie / device / 源实体字段）、
 * 动态头求值、非递归与回退、脚本可见的 `book` 镜像；调用方只交规则与本次上下文（`chapter` 也由调用方构造后透传）。同一段脚本
 * 从哪个面进来都看到同一份能力面，接入新面 = 传参数（`ADR-0042`）。面（facet）只决定错误定位，不改能力面。
 */

/** 脚本可见 `book` 的**身份部分**：按面给的书籍身份 + 调用方手里的书架那条。逐面字段集的差异刻意保留在调用方——收成全集
 *  会改变脚本可见字段，是行为变化不是重构。 */
export interface SourceEvalBookContext {
  bookUrl: string
  origin: string
  tocUrl?: string
  shelfBook?: ShelfBook
}

/** js 沙箱预算缺省（15s）：**服务侧缺省的唯一主人**——`config.ts` 的 schema `.default()`、阅读服务的 live 回退与装配缝漏传
 *  的回落都引这里。住在求值缝里：它是预算的最低消费点，反向引阅读服务会成值环（`tests/boundaries.test.ts`）。引擎直连那个同值
 *  缺省是另一个名字一个事实，同值由 `defaults.test.ts` 的对齐钉子守（引擎不许反向引这里）。 */
export const DEFAULT_JS_BUDGET_MS = 15_000

/** 脚本可见的 `book` 镜像（脚本侧 `book` 语义就是书架上那本书）。三项身份由本仓按面给，其余字段取**书架那条**（`title` 映射成
 *  `name`）；书架没有的字段不注入（读到 undefined 与「未设置」同形，不编值）。逐面实读与缺口：矩阵 `h-book-mirror-fields`。 */
export function bookMirrorOf(ctx: SourceEvalBookContext): Record<string, unknown> {
  const s = ctx.shelfBook
  return {
    bookUrl: ctx.bookUrl,
    origin: ctx.origin,
    ...(ctx.tocUrl === undefined ? {} : { tocUrl: ctx.tocUrl }),
    ...(s?.title === undefined ? {} : { name: s.title }),
    ...(s?.author === undefined ? {} : { author: s.author }),
    ...(s?.kind === undefined ? {} : { kind: s.kind }),
    ...(s?.intro === undefined ? {} : { intro: s.intro }),
    ...(s?.coverUrl === undefined ? {} : { coverUrl: s.coverUrl }),
    ...(s?.lastChapterName === undefined ? {} : { lastChapterName: s.lastChapterName }),
    ...(s?.wordCount === undefined ? {} : { wordCount: s.wordCount }),
  }
}

/** 一条源上的求值面：subEval / evaluate / runScript / headers。`createSourceEval` 的闭包持有 fetcher、源与 js 预算；预算
 *  **只由构造时给**——配置页热改对下一次构造生效，调用方不逐次带预算。 */
export interface SourceEval {
  subEval(opts?: {
    vars?: Record<string, string>
    book?: SourceEvalBookContext
    chapter?: Record<string, unknown>
  }): SubRuleEval
  evaluate(
    rule: string,
    opts: {
      baseUrl: string
      vars?: Record<string, string>
      book?: SourceEvalBookContext
      chapter?: Record<string, unknown>
    },
  ): Promise<EngineValue>
  runScript(
    code: string,
    opts: {
      baseUrl: string
      ruleUrl?: string
      facet: Facet
      vars?: Record<string, string>
      book?: SourceEvalBookContext
      chapter?: Record<string, unknown>
      key?: string
      page?: number
      header?: string
      result?: string
      /** URL 选项 js 钩子的当前请求地址（脚本侧 java.url / java.headerMap 的宿主绑定） */
      requestUrl?: string
      requestHeaders?: Record<string, string>
      /** loginCheckJs 的响应对象绑定（与 result 字符串互斥） */
      resultHost?: ResponseHost
      /** 登录按钮动作的 loginInfo Map（与 resultHost 互斥） */
      resultMap?: Record<string, string>
      loc?: SegmentLoc
      scriptForm?: boolean
    },
  ): ReturnType<typeof runScript>
  headers(): Promise<Record<string, string>>
}

/** 源 raw 里的字符串字段（缺/非串 → 空串）。源实体字段一律**按 raw 现读**、不落副本——脚本可见的 `source` 要的是导入时那份原文。 */
function rawStringField(raw: unknown, field: string): string {
  const v = raw === null || typeof raw !== 'object' ? undefined : (raw as Record<string, unknown>)[field]
  return typeof v === 'string' ? v : ''
}

/** `engineContextOf` / `resolveHeaders` 实际读取的源字段。书源之外（朗读引擎）给不出整个 `NovelSource`，但给得出这一份最小面；
 *  写成结构类型而不是伪造成 NovelSource：求值缝要什么、适配方给什么，两边由 tsc 对齐。 */
export interface EvalSource {
  baseUrl: string
  name: string
  raw: unknown
  rules: Pick<NormalizedRules, 'jsLib' | 'header' | 'headerRule'>
  auth?: SourceAuth
}

/** 源级求值上下文组装单点：「引擎上下文该有哪些字段」的唯一实现——fetch（守门 + auth 头合并）/ source / vars / jsLib 全在此拼装；
 *  面只决定 html/json/baseUrl 的取值。新面接入 = 传参数，不是再手拼一份。 */
/** 能判同站的作用域：只有 http(s) baseUrl 才有站点可言；`tts:builtin:x` 这类引擎 id 返回 null，
 *  调用方据此退化成「读空、写/清 no-op」（不是报错）。 */
function urlScopeOf(baseUrl: string): string | null {
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'http:' || url.protocol === 'https:' ? baseUrl : null
  } catch {
    return null
  }
}

export function engineContextOf(
  fetcher: Fetcher,
  source: EvalSource,
  opts: {
    baseUrl: string
    ruleUrl?: string
    html?: string
    json?: unknown
    vars?: Record<string, string>
    /** AllInOne 行的 `$n` 绑定用（只有「按整页正则列出的条目」链路带；见 engine/types.ts 的 EvalContext.regexRow） */
    regexRow?: string[]
    /** 活节点定位（条目在原文档里的位置）：条目根的子规则求值带，脚本的节点导航靠它回原文档找 */
    live?: LiveNode
    /** `book` 变量（脚本可见的书籍身份——目录/正文面常见 `book.bookUrl`） */
    book?: Record<string, unknown>
    /** `chapter` 变量（章节身份：title/index/url） */
    chapter?: Record<string, unknown>
    /** js 沙箱预算透传（EvalContext.jsTimeoutMs；缺省时引擎回退 DEFAULT_JS_TIMEOUT_MS） */
    jsTimeoutMs?: number
    /** URL 选项 js 钩子的宿主绑定（java.url / java.headerMap）；普通求值不传 */
    requestUrl?: string
    requestHeaders?: Record<string, string>
    /** 出站口的头来源：省略 = 动态头惰性 provider（默认）；给定 = 静态表（头规则脚本自身用，不递归）。六个出站口共用这一份装配。 */
    headers?: HeadersInput
    /** 登录面投影（source.getLoginInfoMap / getLoginHeader）：源 auth 或表单录入供出，缺省空。 */
    loginInfo?: Record<string, string>
    loginHeader?: string
  },
): {
  html?: string
  json?: unknown
  baseUrl: string
  ruleUrl?: string
  source: string
  live?: LiveNode
  vars?: Record<string, string>
  fetch: ReturnType<typeof engineFetch>
  fetchRaw: ReturnType<typeof engineFetchRaw>
  fetchPost: ReturnType<typeof engineFetchPost>
  fetchHead: ReturnType<typeof engineFetchHead>
  fetchGet: ReturnType<typeof engineFetchGet>
  fetchConn: ReturnType<typeof engineFetchConn>
  evalWebJs: (code: string, baseUrl?: string) => Promise<string>
  webView: (url: string, opts?: { html?: string; webJs?: string }) => Promise<string>
  deviceId?: string
  session?: SourceSession
  httpCookies: {
    headerFor(url: string): string
    setCookie(url: string, raw: string): void
    removeSessionCookies(): void
  }
  loginInfo?: Record<string, string>
  loginHeader?: string
  /** java.getWebViewUA 用（口径见 packages/engine/src/types.ts 的 EvalContext.userAgent） */
  userAgent?: () => string
  /** 脚本可见的源实体字段（见 packages/engine/src/types.ts 的 EvalContext.sourceComment / sourceName / sourceLoginUrl） */
  sourceName: string
  sourceComment: string
  sourceLoginUrl: string
  jsLib?: string
  book?: Record<string, unknown>
  chapter?: Record<string, unknown>
  jsTimeoutMs?: number
  regexRow?: string[]
} {
  const headers: HeadersInput =
    opts.headers ?? (() => resolveHeaders(fetcher, source, { jsTimeoutMs: opts.jsTimeoutMs }))
  // jar 的能力位只在这里收窄一次：三个脚本口共用同一个局部，缺席时整块本来就不建（不写 `!`）
  const cookieJar = fetcher.cookieJar
  // 脚本 Cookie 的同站作用域：源 baseUrl 是 URL 才有判据；非 URL（朗读引擎 id）走退化分支
  const cookieScope = urlScopeOf(source.baseUrl)
  return {
    ...(opts.html === undefined ? {} : { html: opts.html }),
    ...(opts.json === undefined ? {} : { json: opts.json }),
    ...(opts.regexRow === undefined ? {} : { regexRow: opts.regexRow }),
    ...(opts.live === undefined ? {} : { live: opts.live }),
    baseUrl: opts.baseUrl,
    ...(opts.ruleUrl === undefined ? {} : { ruleUrl: opts.ruleUrl }),
    ...(opts.requestUrl === undefined ? {} : { requestUrl: opts.requestUrl }),
    ...(opts.requestHeaders === undefined ? {} : { requestHeaders: opts.requestHeaders }),
    source: source.baseUrl,
    ...(opts.vars === undefined ? {} : { vars: opts.vars }),
    // 头走这里一份装配：省略 headers = 惰性 provider（动态头每请求现算）；头规则脚本自身由 resolveHeaders 传静态表进来。
    fetch: engineFetch(fetcher, headers),
    fetchRaw: engineFetchRaw(fetcher, headers),
    // java.post 的出站口：与 ajax/connect 同一个守门 fetcher（不开第二出口），差别只有 POST + 脚本头
    fetchPost: engineFetchPost(fetcher, headers),
    // java.head 的出站口：同一守门 fetcher 的 HEAD 姿态（不跟重定向，脚本读 3xx 的直链头）
    fetchHead: engineFetchHead(fetcher, headers),
    // java.get(url, headers) 的出站口：GET + 不跟重定向，返回 Response 数据面
    fetchGet: engineFetchGet(fetcher, headers),
    // java.net.URL.openConnection 的出站口：跟重定向、原始字节；同一守门 fetcher
    fetchConn: engineFetchConn(fetcher, headers),
    // java.getWebViewUA 的口径：本仓真发出去的那条 UA（同步取，与 fetch 同一套静态头解析）
    userAgent: () => effectiveUserAgent(source),
    // 脚本可见的源实体字段：**按 raw 现读**，只投影脚本真读到的（现量见矩阵行 `h-source-entity-fields`）。
    sourceName: source.name,
    sourceComment: rawStringField(source.raw, 'bookSourceComment'),
    sourceLoginUrl: rawStringField(source.raw, 'loginUrl'),
    ...(source.rules.jsLib === null ? {} : { jsLib: source.rules.jsLib }),
    ...(opts.book === undefined ? {} : { book: opts.book }),
    ...(opts.chapter === undefined ? {} : { chapter: opts.chapter }),
    ...(opts.jsTimeoutMs === undefined ? {} : { jsTimeoutMs: opts.jsTimeoutMs }),
    ...(opts.loginInfo !== undefined
      ? { loginInfo: opts.loginInfo }
      : source.auth !== undefined && !source.auth.expired && source.auth.loginInfo !== undefined
        ? { loginInfo: source.auth.loginInfo }
        : {}),
    ...(opts.loginHeader !== undefined
      ? { loginHeader: opts.loginHeader }
      : source.auth !== undefined &&
          !source.auth.expired &&
          source.auth.headers !== undefined &&
          Object.keys(source.auth.headers).length > 0
        ? { loginHeader: JSON.stringify(source.auth.headers) }
        : {}),
    // 两个浏览器能力位始终在场（缺席时调用才点名）：能力位闸要求 ctx 的每个 d.ctx.* 都供得出
    evalWebJs: (code: string, baseUrl?: string) => {
      if (fetcher.webview === undefined) throw new Error('该源未提供 WebView 能力（fetcher.webview 缺失）')
      return fetcher.webview.fetch(baseUrl ?? source.baseUrl, { webJs: code }).then((p) => p.html)
    },
    webView: (url: string, wvOpts?: { html?: string; webJs?: string }) => {
      if (fetcher.webview === undefined) throw new Error('该源未提供 WebView 能力（fetcher.webview 缺失）')
      return fetcher.webview.fetch(url, wvOpts).then((p) => p.html)
    },
    ...(fetcher.deviceId === undefined ? {} : { deviceId: fetcher.deviceId }),
    ...(fetcher.sourceSession === undefined ? {} : { session: fetcher.sourceSession }),
    // 脚本 Cookie 面：同一张传输 jar，但按源作用域收窄且过滤 HttpOnly。作用域取**源 baseUrl**
    // （不是每次调用的 url）——脚本传任意 URL 也只能看见本源同站的那部分；朗读引擎 id 这类非 URL
    // 作用域退化成只读空、写/清 no-op，不抛。
    httpCookies: (() => {
      // 三个脚本口共用同一条拒绝（能力表 cookie: none）与同一个作用域收窄；缺 jar 时每个入口都抛。
      const requireCookieJar = (): NonNullable<typeof cookieJar> => {
        if (cookieJar === undefined)
          throw new Error('Cookie 能力未授予：该源未提供 HTTP cookie jar（能力表 cookie: none）')
        return cookieJar
      }
      return {
        headerFor: (url: string) => {
          const jar = requireCookieJar()
          return cookieScope === null ? '' : jar.scriptHeaderFor(url, cookieScope)
        },
        // CookieManager/CookieStore.setCookie 收的是 **cookie 串**（`a=1; b=2`），不是 Set-Cookie 头；
        // 作用域判据与 HttpOnly 覆写拒绝都在 jar 的 scriptSetCookie 里（唯一实现）。
        setCookie: (url: string, raw: string) => {
          const jar = requireCookieJar()
          if (cookieScope === null) return
          jar.scriptSetCookie(url, raw, cookieScope)
        },
        removeSessionCookies: () => {
          const jar = requireCookieJar()
          if (cookieScope === null) return
          jar.removeSessionCookiesFor(cookieScope)
        },
      }
    })(),
  }
}

/**
 * 请求头解析（源级动态头口径）：静态 header 直答；`headerRule` 经沙箱求值得到 JSON 头表，再叠 auth/cookie（auth 在后占优）。
 * 失败语义是「warn 后回退静态头」：规则抛错、产物不是合法 JSON 对象都只降级不取消请求（动态头缺失 = 站点按无 device 鉴权处理，
 * 下游自然报错）。**不递归**：规则脚本自身的 fetch 用静态头，否则头规则里一次 java.ajax 就会重新求值头规则。
 */
export async function resolveHeaders(
  fetcher: Fetcher,
  source: EvalSource,
  opts?: { jsTimeoutMs?: number | undefined },
): Promise<Record<string, string>> {
  const rule = source.rules.headerRule
  const staticHeaders = headerOf(source)
  // 判据与剥前缀是同一把尺（`normalize.jsHeaderCodeOf`）：这一侧另写剥法，放宽判据时剥法没跟就会落成「判了规则但求值必炸」的假支持。
  const code = jsHeaderCodeOf(rule)
  if (rule === null || code === null) return staticHeaders
  try {
    const outcome = await runScript({
      code,
      ...engineContextOf(fetcher, source, {
        baseUrl: source.baseUrl,
        headers: staticHeaders,
        ...(opts?.jsTimeoutMs === undefined ? {} : { jsTimeoutMs: opts.jsTimeoutMs }),
      }),
      // 头规则脚本的六个出站口用静态头打底（不递归）；「不递归」现在是 engineContextOf 的一个入参，不要退回六个键的手抄覆盖。
      loc: { segmentIndex: 0, segmentRaw: rule },
      facet: 'rule',
      scriptForm: true,
    })
    const text = firstValue(outcome.value, 'rule')
    if (text === null || text === '') throw new Error('动态头规则产物为空')
    // 与静态头共用同一宽松度（严格 JSON → 单引号交换）与同一键值筛（stringTableOf）——「哪些头条目活着」的口径只住 normalize 一处。
    const parsed = parseObjectJson(text)
    if (parsed === undefined) throw new Error('动态头规则产物不是对象 JSON')
    return overlayHeaders(stringTableOf(parsed), staticHeaders)
  } catch (e) {
    log.warn(`动态头规则求值失败，回退静态头（${source.name}）：`, e instanceof Error ? e.message : String(e))
    return staticHeaders
  }
}

/** 源求值缝的构造器：闭包持有 fetcher / 源 / js 预算，调用方只交每次求值的上下文。预算只由构造时给——每次出站都重新构造，故读到
 *  的是当次值。`jsTimeoutMs` **必填**：装配缝漏传曾静默落回引擎缺省，现在漏交就是编译错；服务侧缺省回落的唯一主人是 `DEFAULT_JS_BUDGET_MS`。 */
export function createSourceEval(fetcher: Fetcher, source: EvalSource, opts: { jsTimeoutMs: number }): SourceEval {
  const defaultBudget = opts.jsTimeoutMs
  /** 引擎上下文单点：`book` 从调用方的 SourceEvalBookContext 塑形，其余原样透传。 */
  const ctxOf = (o: {
    baseUrl: string
    ruleUrl?: string
    html?: string
    json?: unknown
    regexRow?: string[]
    live?: LiveNode
    vars?: Record<string, string>
    book?: SourceEvalBookContext
    chapter?: Record<string, unknown>
    requestUrl?: string
    requestHeaders?: Record<string, string>
  }) =>
    engineContextOf(fetcher, source, {
      baseUrl: o.baseUrl,
      ...(o.ruleUrl === undefined ? {} : { ruleUrl: o.ruleUrl }),
      ...(o.requestUrl === undefined ? {} : { requestUrl: o.requestUrl }),
      ...(o.requestHeaders === undefined ? {} : { requestHeaders: o.requestHeaders }),
      ...(o.html === undefined ? {} : { html: o.html }),
      ...(o.json === undefined ? {} : { json: o.json }),
      ...(o.regexRow === undefined ? {} : { regexRow: o.regexRow }),
      ...(o.live === undefined ? {} : { live: o.live }),
      ...(o.vars === undefined ? {} : { vars: o.vars }),
      ...(o.book === undefined ? {} : { book: bookMirrorOf(o.book) }),
      ...(o.chapter === undefined ? {} : { chapter: o.chapter }),
      jsTimeoutMs: defaultBudget,
    })
  return {
    subEval(o) {
      // 同一片段的多条字段规则（目录 6 条 / 搜索命中 8 条）共用一棵 DOM：柄按**原文串**缓存，换片段
      // 立刻换柄；柄本身懒解析（纯 JSONPath / 纯 JS 规则一次都不解析）。缓存只活在这一个 subEval
      // 句柄上（一次目录读 / 一次搜索页），不跨请求、不进全局。
      let cachedHtml: string | undefined
      let cachedDom: DomHandle | undefined
      const domFor = (html: string | undefined): DomHandle | undefined => {
        if (html === undefined) return undefined
        if (cachedDom === undefined || html !== cachedHtml) {
          cachedHtml = html
          cachedDom = domHandleOf(html)
        }
        return cachedDom
      }
      const sub: SubRuleEval = (rule, ctx, facet, usage) => {
        const base = ctxOf({
          baseUrl: ctx.baseUrl,
          ...(ctx.html === undefined ? {} : { html: ctx.html }),
          ...(ctx.json === undefined ? {} : { json: ctx.json }),
          ...(ctx.regexRow === undefined ? {} : { regexRow: ctx.regexRow }),
          ...(ctx.live === undefined ? {} : { live: ctx.live }),
          ...(o?.vars === undefined ? {} : { vars: o.vars }),
          ...(o?.book === undefined ? {} : { book: o.book }),
          ...(o?.chapter === undefined ? {} : { chapter: o.chapter }),
        })
        const dom = domFor(ctx.html)
        return evaluate(rule, dom === undefined ? base : { ...base, dom }, facet, usage ?? 'list')
      }
      return sub
    },
    evaluate(rule, o) {
      return evaluate(
        rule,
        ctxOf({
          baseUrl: o.baseUrl,
          ...(o.vars === undefined ? {} : { vars: o.vars }),
          ...(o.book === undefined ? {} : { book: o.book }),
          ...(o.chapter === undefined ? {} : { chapter: o.chapter }),
        }),
        'rule',
      )
    },
    runScript(code, o) {
      return runScript({
        ...ctxOf({
          baseUrl: o.baseUrl,
          ...(o.ruleUrl === undefined ? {} : { ruleUrl: o.ruleUrl }),
          ...(o.requestUrl === undefined ? {} : { requestUrl: o.requestUrl }),
          ...(o.requestHeaders === undefined ? {} : { requestHeaders: o.requestHeaders }),
          ...(o.vars === undefined ? {} : { vars: o.vars }),
          ...(o.book === undefined ? {} : { book: o.book }),
          ...(o.chapter === undefined ? {} : { chapter: o.chapter }),
        }),
        code,
        ...(o.key === undefined ? {} : { key: o.key }),
        ...(o.page === undefined ? {} : { page: o.page }),
        ...(o.header === undefined ? {} : { header: o.header }),
        ...(o.result === undefined ? {} : { result: o.result }),
        ...(o.resultHost === undefined ? {} : { resultHost: o.resultHost }),
        ...(o.resultMap === undefined ? {} : { resultMap: o.resultMap }),
        loc: o.loc ?? { segmentIndex: 0, segmentRaw: code },
        facet: o.facet,
        ...(o.scriptForm === undefined ? {} : { scriptForm: o.scriptForm }),
      })
    },
    headers() {
      return resolveHeaders(fetcher, source, { jsTimeoutMs: defaultBudget })
    },
  }
}
