import { describe, expect, it, vi } from 'vitest'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { engineContextOf } from '@dsh-novel/server/services/sources/source-eval.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { RateLimiter } from '@dsh-novel/server/services/http/rate-limit.js'
import { assembleRequest } from '@dsh-novel/server/services/http/request.js'
import { createSourceRequest, fetchSourceText } from '@dsh-novel/server/services/sources/source-request.js'
import { html, must } from '../../../support/fixture.js'
import { sourceFixture } from '../../../support/source-fixture.js'
import { requestBodyOf, requestUrlOf } from '../../../support/fetch-input.js'

const webview = {
  fetch: vi.fn(async () => ({
    html: '',
    finalUrl: 'https://s.com/',
    status: 200,
    headers: {},
    cookies: [],
  })),
}

describe('SourceRequest', () => {
  it('fetchText / fetchPage 走基础 fetcher，返回落点与正文', async () => {
    const seen: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        seen.push(requestUrlOf(input))
        return html('ok')
      },
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await expect(sr.fetchText(s, plan)).resolves.toEqual({
      text: 'ok',
      requestedUrl: 'https://s.com/x',
      landedUrl: 'https://s.com/x',
      revisitUrl: 'https://s.com/x',
    })
    await expect(sr.fetchPage(s, plan)).resolves.toMatchObject({
      url: 'https://s.com/x',
      requestedUrl: 'https://s.com/x',
      body: 'ok',
    })
    expect(seen).toEqual(['https://s.com/x', 'https://s.com/x'])
  })

  it.each([
    { label: 'GBK 表单', body: 'q={{key}}', expected: 'q=%CA%E9%22', type: 'application/x-www-form-urlencoded' },
    { label: 'JSON 对象', body: { q: '{{key}}' }, expected: '{"q":"书\\""}', type: 'application/json; charset=utf-8' },
  ])('$label 的重访沿用插值与编码，动态头每次求值、不会写入书地址', async ({ body, expected, type }) => {
    let issued = 0
    const seen: Array<{ body: string; type: string | null; token: string | null }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        if (requestUrlOf(input).endsWith('/auth')) return html(JSON.stringify({ 'X-Auth': `token-${++issued}` }))
        const headers = new Headers(init?.headers)
        seen.push({ body: requestBodyOf(init), type: headers.get('Content-Type'), token: headers.get('X-Auth') })
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const source = sourceFixture({ header: `@js:java.ajax('https://s.com/auth')` })
    const spec = '/search,' + JSON.stringify({ method: 'POST', body, charset: 'gbk' })
    const result = await sr.fetchText(source, assembleRequest(spec, { key: '书"' }, source.baseUrl))
    expect(result.revisitUrl).not.toContain('token-')
    await fetchSourceText(sr, source, result.revisitUrl)
    expect(seen).toEqual([
      { body: expected, type, token: 'token-1' },
      { body: expected, type, token: 'token-2' },
    ])
  })

  it('等待源级限速时取消，不再发起新的 WebView 导航', async () => {
    let now = 0
    const ctrl = new AbortController()
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          ctrl.abort()
          now += ms
        },
      },
    )
    await limiter.acquire()
    const fetch = vi.fn(async () => ({
      html: '迟到',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [],
    }))
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const source = sourceFixture()
    const plan = { ...assembleRequest('https://s.com/w', {}, source.baseUrl), webView: true }
    await expect(sr.fetchPage(source, plan, { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('webview 分支也过限速', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    const webviewFetch = vi.fn(async () => ({
      html: 'w',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [],
    }))
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch: webviewFetch },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const s = sourceFixture()
    const plan = { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true }
    await sr.fetchText(s, plan)
    await sr.fetchText(s, plan)
    expect(webviewFetch).toHaveBeenCalledTimes(2)
    expect(sleeps).toEqual([50])
  })

  it('loginCheckJs 吃 live jsTimeoutMs（脚本死循环按预算熔断）', async () => {
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('first') }),
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 120,
    })
    const s = sourceFixture({ loginCheckJs: 'while(true){}' })
    await expect(sr.fetchText(s, assembleRequest('https://s.com/x', {}, s.baseUrl))).rejects.toThrow(/脚本超时/)
  }, 10_000)

  it('loginCheck 重试仍过限速 adapter，且不再递归 loginCheck', async () => {
    const urls: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        urls.push(requestUrlOf(input))
        return html(requestUrlOf(input).endsWith('/next') ? 'next' : 'first')
      },
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ loginCheckJs: "return 'https://s.com/next'" })
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await expect(sr.fetchText(s, plan)).resolves.toMatchObject({ text: 'next' })
    expect(urls).toEqual(['https://s.com/x', 'https://s.com/next'])
  })

  it('静态头与计划头合并后进入请求', async () => {
    let headers: Record<string, string> | undefined
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (_input, init) => {
        headers = init?.headers as Record<string, string>
        return html('ok')
      },
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ header: '{"X-Source":"1"}' })
    const plan = { ...assembleRequest('https://s.com/x', {}, s.baseUrl), headers: { 'X-Plan': '2' } }
    await sr.fetchText(s, plan)
    expect(headers).toMatchObject({ 'X-Source': '1', 'X-Plan': '2' })
  })

  it('webview 分支不跑 loginCheck', async () => {
    const webviewFetch = vi.fn(async () => ({
      html: 'w',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [],
    }))
    const fetchImpl = vi.fn(async () => html('http'))
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl }),
      webview: { fetch: webviewFetch },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ loginCheckJs: "return 'https://s.com/next'" })
    const plan = { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true }
    await sr.fetchText(s, plan)
    expect(webviewFetch).toHaveBeenCalledTimes(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('webview 的源级 User-Agent 走 userAgent 选项，不塞 extraHTTPHeaders', async () => {
    let seen: { userAgent?: string; headers?: Record<string, string> } | undefined
    const webviewFetch = vi.fn(
      async (_url: string, opts: { userAgent?: string; headers?: Record<string, string> } = {}) => {
        seen = opts
        return { html: 'w', finalUrl: 'https://s.com/w', status: 200, headers: {}, cookies: [] }
      },
    )
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch: webviewFetch },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ header: '{"User-Agent":"UA-SRC","X-A":"1"}' })
    const plan = { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true }
    await sr.fetchText(s, plan)
    expect(seen?.userAgent).toBe('UA-SRC')
    expect(seen?.headers?.['X-A']).toBe('1')
    expect(Object.keys(seen?.headers ?? {}).some((k) => k.toLowerCase() === 'user-agent')).toBe(false)
  })

  it('webview cookie 桥保留 secure/expires，并回灌 HTTP jar', async () => {
    const expires = Date.now() + 60_000
    const webviewFetch = vi.fn(async () => ({
      html: 'w',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [{ name: 'sid', value: '1', domain: 's.com', path: '/', expires, secure: true }],
    }))
    const jar = new CookieJar()
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch: webviewFetch },
      cookieJar: jar,
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    await sr.fetchText(s, { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true })
    expect(jar.headerFor('https://s.com/x')).toContain('sid=1')
    expect(jar.headerFor('http://s.com/x')).toBe('') // Secure 不能经 http 发出
    const entry = must(
      jar.entries().find((e) => e.name === 'sid'),
      'jar.entries() 里 find 命中的那一项',
    )
    expect(entry.secure).toBe(true)
    expect(entry.expires).toBeGreaterThan(Date.now())
  })

  it('webview 回灌按 cookie 自己的域落，不拿最终 URL 的 host 冒充', async () => {
    const webviewFetch = vi.fn(async () => ({
      html: 'w',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [{ name: 'sid', value: '1', domain: 'other.test', path: '/' }],
    }))
    const jar = new CookieJar()
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch: webviewFetch },
      cookieJar: jar,
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    await sr.fetchText(s, { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true })
    expect(jar.headerFor('https://other.test/x')).toContain('sid=1')
    expect(jar.headerFor('https://s.com/x')).toBe('')
  })

  it('webview 支持 POST 透传与仅允许 GET/POST（HEAD 点名抛错）', async () => {
    let seenOpts: { method?: string; body?: string } | undefined
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: {
        fetch: async (_url, opts) => {
          seenOpts = {
            ...(opts?.method === undefined ? {} : { method: opts.method }),
            ...(opts?.body === undefined ? {} : { body: opts.body }),
          }
          return { html: 'post-ok', finalUrl: 'https://s.com/w', status: 200, headers: {}, cookies: [] }
        },
      },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    const postPlan = {
      ...assembleRequest('https://s.com/w,{"method":"POST","body":"q=1"}', {}, s.baseUrl),
      webView: true,
    }
    await expect(sr.fetchText(s, postPlan)).resolves.toMatchObject({ text: 'post-ok' })
    expect(seenOpts).toEqual({ method: 'POST', body: 'q=1' })

    const headPlan = {
      ...assembleRequest('https://s.com/w,{"method":"HEAD"}', {}, s.baseUrl),
      webView: true,
    }
    await expect(sr.fetchText(s, headPlan)).rejects.toThrow(/webView 只支持 GET\/POST/)
  })

  it('引擎面 @webjs / java.webView 也过同一条源级限速', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    let seenCookies: Array<{ name: string; value: string; domain?: string }> | undefined
    const webviewFetch = vi.fn(
      async (_url: string, opts: { cookies?: Array<{ name: string; value: string; domain?: string }> } = {}) => {
        seenCookies = opts.cookies
        return { html: 'w', finalUrl: 'https://s.com/', status: 200, headers: {}, cookies: [] }
      },
    )
    const jar = new CookieJar()
    jar.absorb('https://s.com', ['sid=1'])
    jar.absorb('https://s.com', ['dom=1; Domain=.s.com; Path=/'])
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('h') }),
      webview: { fetch: webviewFetch },
      cookieJar: jar,
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const s = sourceFixture()
    const ctx = engineContextOf(sr.fetcherFor(s), s, { baseUrl: s.baseUrl })
    await ctx.evalWebJs('return 1', 'https://s.com/')
    await ctx.webView('https://s.com/')
    expect(webviewFetch).toHaveBeenCalledTimes(2)
    expect(seenCookies).toContainEqual(expect.objectContaining({ name: 'sid', value: '1', domain: 's.com' }))
    expect(seenCookies).toContainEqual(expect.objectContaining({ name: 'dom', value: '1', domain: '.s.com' }))
    expect(sleeps).toEqual([50])
  })

  it('HTTP 分支也过限速', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('ok') }),
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const s = sourceFixture()
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await sr.fetchText(s, plan)
    await sr.fetchText(s, plan)
    expect(sleeps).toEqual([50])
  })

  it('源规则改了 concurrentRate 就换新桶，不沿用旧速率', async () => {
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('ok') }),
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s1 = sourceFixture({ concurrentRate: '1/2000' })
    await sr.fetchText(s1, assembleRequest('https://s.com/x', {}, s1.baseUrl))
    // 同一 id 的新源对象（SourceRegistry.replace 的形状）：旧桶若只按 id 命中，这里会等 2s
    const s2 = { ...s1, raw: { ...(s1.raw as Record<string, unknown>), concurrentRate: '' } }
    const started = Date.now()
    await sr.fetchText(s2, assembleRequest('https://s.com/x', {}, s2.baseUrl))
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('loginCheckJs 能看到 403 正文：脚本替换后按成功返回', async () => {
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () =>
        new Response('<html>challenge</html>', {
          status: 403,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({
      loginCheckJs: 'return new Packages.io.legado.app.help.http.StrResponse("https://s.com/x", "ok")',
    })
    await expect(sr.fetchText(s, assembleRequest('https://s.com/x', {}, s.baseUrl))).resolves.toMatchObject({
      text: 'ok',
    })
  })

  it('没有 loginCheck 的 403 仍按守门错误抛', async () => {
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => new Response('no', { status: 403 }),
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    await expect(sr.fetchText(s, assembleRequest('https://s.com/x', {}, s.baseUrl))).rejects.toThrow(/请求失败 403/)
  })

  it('loginCheck 返回 URL：403 页先被看到，重试 200 成功', async () => {
    let n = 0
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => {
        n += 1
        return n === 1 ? new Response('challenge', { status: 403 }) : html('next')
      },
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ loginCheckJs: "return 'https://s.com/next'" })
    await expect(sr.fetchText(s, assembleRequest('https://s.com/x', {}, s.baseUrl))).resolves.toMatchObject({
      text: 'next',
    })
  })

  it('loginCheck + manual HEAD：4xx 不补抛（HEAD 探测语义不变）', async () => {
    const fetcher = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('', { status: 404 }) })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture({ loginCheckJs: 'return result' })
    const page = await sr.fetcherFor(s).fetchPage('https://s.com/x', { manual: true })
    expect(page.status).toBe(404)
  })

  it('headerRule 内的 java.ajax 不递归求值头规则', async () => {
    const seen: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        seen.push(url)
        if (url.endsWith('/h')) {
          return new Response('{"X-Dyn":"1"}', { headers: { 'content-type': 'application/json' } })
        }
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture({ header: `@js:java.ajax('https://s.com/h')` })
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await sr.fetchText(s, plan)
    expect(seen.filter((u) => u.endsWith('/h'))).toHaveLength(1)
    expect(seen).toContain('https://s.com/x')
  })

  it('headerRule 脚本出站回到本缝：过限速且头规则只求值一次', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    const seen: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        seen.push(url)
        if (url.endsWith('/h')) {
          return new Response('{"X-Dyn":"1"}', { headers: { 'content-type': 'application/json' } })
        }
        return html('ok')
      },
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const s = sourceFixture({ header: `@js:java.ajax('https://s.com/h')` })
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await sr.fetchText(s, plan)
    // 头规则出站与主请求各占一次配额：头规则若绕过本缝，这个数会掉成 0
    expect(sleeps).toEqual([50])
    // 头规则只求值一次：它自己的 java.ajax 不许回头再触发头规则
    expect(seen.filter((u) => u.endsWith('/h'))).toHaveLength(1)
    expect(seen).toContain('https://s.com/x')
  })

  it('fetcherFor 作脚本出站口：头规则只求值一次（引擎惰性 provider + 本缝）', async () => {
    const seen: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        seen.push(url)
        if (url.endsWith('/h')) {
          return new Response('{"X-Dyn":"1"}', { headers: { 'content-type': 'application/json' } })
        }
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture({ header: `@js:java.ajax('https://s.com/h')` })
    // Task 2 的接线同形：脚本侧经 engineContextOf 的惰性 provider 求头，出站走本缝
    const ctx = engineContextOf(sr.fetcherFor(s), s, { baseUrl: s.baseUrl })
    await expect(ctx.fetch('https://s.com/x')).resolves.toMatchObject({ body: 'ok' })
    expect(seen.filter((u) => u.endsWith('/h'))).toHaveLength(1)
    expect(seen).toContain('https://s.com/x')
  })

  it('脚本求值面只有 HTTP：浏览器形态在类型上不可表达，运行时闯入点名拒收', async () => {
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('ok') }),
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    // @ts-expect-error 浏览器形态只经 webview（loginCheck 只作用 HTTP）
    await expect(sr.fetcherFor(s).fetchPage('https://s.com/w', { webView: true })).rejects.toThrow(/只走 HTTP/)
  })

  it('脚本求值面不解析动态头：头只经 init 带入', async () => {
    const seen: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        seen.push(url)
        if (url.endsWith('/h')) {
          return new Response('{"X-Dyn":"1"}', { headers: { 'content-type': 'application/json' } })
        }
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture({ header: `@js:java.ajax('https://s.com/h')` })
    // 若本面偷偷跑 initFor / resolveHeaders，头规则里的 /h 就会出现
    await sr.fetcherFor(s).fetchPage('https://s.com/x', { headers: { 'X-A': '1' } })
    expect(seen).toEqual(['https://s.com/x'])
  })

  it('loginCheck 重试也过限速', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 50 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => html(requestUrlOf(input).endsWith('/next') ? 'next' : 'first'),
    })
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
      rateLimiterFor: () => limiter,
    })
    const s = sourceFixture({ loginCheckJs: "return 'https://s.com/next'" })
    const plan = assembleRequest('https://s.com/x', {}, s.baseUrl)
    await sr.fetchText(s, plan)
    expect(sleeps).toEqual([50])
  })

  it('webview 不按声明 charset 二次解码', async () => {
    const webviewFetch = vi.fn(async () => ({
      html: '中文',
      finalUrl: 'https://s.com/w',
      status: 200,
      headers: {},
      cookies: [],
    }))
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('http') }),
      webview: { fetch: webviewFetch },
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    const plan = { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true, charset: 'gbk' }
    await expect(sr.fetchText(s, plan)).resolves.toMatchObject({ text: '中文' })
  })

  it('webview cookie 与 jar 双向桥接', async () => {
    const jar = new CookieJar()
    jar.absorb('https://s.com/', ['a=1; Path=/'])
    const webviewFetch = vi.fn(async (_url: string, opts?: { cookies?: unknown }) => {
      expect(opts?.cookies).toEqual([{ name: 'a', value: '1', domain: 's.com', path: '/' }])
      return {
        html: 'w',
        finalUrl: 'https://s.com/w',
        status: 200,
        headers: {},
        cookies: [{ name: 'b', value: '2', domain: 's.com', path: '/' }],
      }
    })
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('http') }),
      webview: { fetch: webviewFetch },
      cookieJar: jar,
      jsTimeoutMs: () => 1000,
    })
    const s = sourceFixture()
    const plan = { ...assembleRequest('https://s.com/w', {}, s.baseUrl), webView: true }
    await sr.fetchText(s, plan)
    expect(jar.headerFor('https://s.com/')).toContain('b=2')
  })

  // ── URL 选项 js 请求前钩子（Legado UrlOption.js；刚够小说网形态）───────────────
  it('选项 js：java.url 是当前地址，headerMap 改动进入真正发出的请求，完成值改写 URL', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        seen.push({ url: requestUrlOf(input), headers: (init?.headers ?? {}) as Record<string, string> })
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture({ header: '{"Referer":"https://s.com/","X-Static":"1"}' })
    const base = assembleRequest('https://s.com/modules/search?searchkey=x', {}, s.baseUrl)
    const plan = {
      ...base,
      js:
        'java.headerMap.put("Cookie", "is_human=" + java.url.length);' +
        ' java.headerMap.remove("Referer");' +
        ' java.headerMap.get("X-Static");' +
        ' java.url + "&hooked=1"',
    }
    const out = await sr.fetchText(s, plan)
    expect(out.text).toBe('ok')
    // 完成值 = 当前地址 + 追加段 → 用完成值替换地址；`X-Static` 的读取由下面的头断言证明
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe('https://s.com/modules/search?searchkey=x&hooked=1')
    // put 生新头、remove 摘掉源静态头；动态头/计划头的其余条目仍在
    expect(seen[0]?.headers['Cookie']).toBe('is_human=40')
    expect(Object.keys(seen[0]?.headers ?? {}).filter((k) => k.toLowerCase() === 'referer')).toHaveLength(0)
    expect(seen[0]?.headers['X-Static']).toBe('1')
  })

  it('选项 js：只改头不改地址时 URL 原样；脚本抛错照原样上抛（不吞成一次无鉴权请求）', async () => {
    const urls: string[] = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        urls.push(requestUrlOf(input))
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture()
    const plan = { ...assembleRequest('https://s.com/x', {}, s.baseUrl), js: 'java.headerMap.put("Cookie", "c=1"); ""' }
    await sr.fetchText(s, plan)
    expect(urls).toEqual(['https://s.com/x'])
    const boom = { ...assembleRequest('https://s.com/x', {}, s.baseUrl), js: 'null.x' }
    await expect(sr.fetchText(s, boom)).rejects.toThrow(/null|Cannot read/)
    expect(urls).toEqual(['https://s.com/x']) // 脚本炸在发出之前：站点一个字节都没收到
  })

  it('选项 js：完成值只认字符串标量——列表不当 URL、末尾 put 的返回值也不冒充', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        seen.push({ url: requestUrlOf(input), headers: (init?.headers ?? {}) as Record<string, string> })
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture()
    const planOf = (js: string) => ({ ...assembleRequest('https://s.com/x', {}, s.baseUrl), js })
    // list 完成值按「未给新 URL」处理：不用取值面的 join 投影
    await sr.fetchText(s, planOf('["https://s.com/a","https://s.com/b"]'))
    // 末尾副作用调用：Java Map.put 返回旧值（新键为 null），不返回新值
    await sr.fetchText(s, planOf('java.headerMap.put("X-New","1")'))
    expect(seen.map((r) => r.url)).toEqual(['https://s.com/x', 'https://s.com/x'])
    expect(seen[1]?.headers['X-New']).toBe('1')
  })

  it.each(['inline', 'worker'])('选项 js（%s）：覆盖已有请求头、非字符串完成值都保留原地址', async (mode) => {
    const seen: Array<{ url: string; referer: string | null }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        seen.push({ url: requestUrlOf(input), referer: new Headers(init?.headers).get('Referer') })
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture({ header: '{"Referer":"https://s.com/home"}' })
    const plan = assembleRequest('https://s.com/query', {}, s.baseUrl)
    const put = 'java.headerMap.put("referer", "https://s.com/new")'
    const check = async () => {
      for (const js of [
        put,
        'java.headerMap.size()',
        'java.headerMap.containsKey("Referer")',
        '({a:1})',
        'new String(java.url + "/wrong")',
      ]) {
        await sr.fetchText(s, { ...plan, js })
        expect(seen.at(-1)?.url).toBe(plan.url)
      }
      expect(seen[0]?.referer).toBe('https://s.com/new')
      await sr.fetchText(s, { ...plan, js: 'const old = ' + put + '; return String(old)' })
      expect(seen.at(-1)).toEqual({ url: 'https://s.com/home', referer: 'https://s.com/new' })
      await sr.fetchText(s, { ...plan, js: put + '; java.url + "?ok"' })
      expect(seen.at(-1)?.url).toBe('https://s.com/query?ok')
    }
    await (mode === 'worker' ? withSourceRuntime(check) : check())
  })

  it('选项 js：含 java.ajax 的钩子走 worker 同步桥，头表回写与完成值改 URL 都不打折', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        seen.push({ url: requestUrlOf(input), headers: (init?.headers ?? {}) as Record<string, string> })
        return html('ping')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 2000 })
    const s = sourceFixture()
    const plan = {
      ...assembleRequest('https://s.com/x', {}, s.baseUrl),
      js: 'java.ajax("https://s.com/ping"); java.headerMap.put("X-Worker","1"); java.url + "?hooked=1"',
    }
    await sr.fetchText(s, plan)
    // 第一发是钩子里的 java.ajax（worker 路 SAB 同步桥），第二发才是真正请求
    expect(seen.map((r) => r.url)).toEqual(['https://s.com/ping', 'https://s.com/x?hooked=1'])
    expect(seen[1]?.headers['X-Worker']).toBe('1')
  })

  it('选项 js：POST / HEAD 计划同样先跑钩子（方法姿态与 body 由计划决定）', async () => {
    const seen: Array<{ url: string; method?: string; body?: string; headers: Record<string, string> }> = []
    const fetcher = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input, init) => {
        seen.push({
          url: requestUrlOf(input),
          ...(init?.method === undefined ? {} : { method: init.method }),
          ...(init?.body === undefined ? {} : { body: init.body as string }),
          headers: (init?.headers ?? {}) as Record<string, string>,
        })
        return html('ok')
      },
    })
    const sr = createSourceRequest({ fetcher, webview, cookieJar: new CookieJar(), jsTimeoutMs: () => 1000 })
    const s = sourceFixture()
    const postBase = assembleRequest('https://s.com/p', { key: 'k' }, s.baseUrl)
    await sr.fetchText(s, {
      ...postBase,
      method: 'POST',
      body: 's=k',
      js: 'java.headerMap.put("X-Post","1"); java.url + "?js=1"',
    })
    expect(seen[0]).toMatchObject({
      url: 'https://s.com/p?js=1',
      method: 'POST',
      body: 's=k',
      headers: { 'X-Post': '1' },
    })
    const headBase = assembleRequest('https://s.com/h', {}, s.baseUrl)
    await sr.fetchText(s, {
      ...headBase,
      method: 'HEAD',
      js: 'java.headerMap.put("X-Head","1"); java.url',
    })
    expect(seen[1]).toMatchObject({ url: 'https://s.com/h', method: 'HEAD', headers: { 'X-Head': '1' } })
    expect('body' in must(seen[1], 'HEAD 那发')).toBe(false)
  })

  it('fetcherFor 保留基础 fetcher 的 dispose 能力位（与旧源级外观同面）', () => {
    const dispose = vi.fn()
    const fetcher = { ...createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => html('ok') }), dispose }
    const sr = createSourceRequest({
      fetcher,
      webview,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 1000,
    })
    sr.fetcherFor(sourceFixture()).dispose?.()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
