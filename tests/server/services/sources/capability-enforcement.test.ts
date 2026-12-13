import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createSourceRequest } from '@dsh-novel/server/services/sources/source-request.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { engineContextOf } from '@dsh-novel/server/services/sources/source-eval.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { applyCapabilityPatch, DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { WebViewNotGrantedError } from '@dsh-novel/server/services/http/errors.js'
import { assembleRequest } from '@dsh-novel/server/services/http/request.js'
import type { SourceCapabilities } from '@dsh-novel/shared/wire.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must } from '../../../support/fixture.js'

/**
 * 能力表的**执行面**：授权位不是 UI 摆设，出站、浏览器、脚本 Cookie 三处都得读它。
 * 每个用例都以「默认拒绝 → 授予 → 撤销」三步读同一读数，避免只证明「授予后能用」。
 */

let server: http.Server
let base = ''
let hits = 0

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<html><body>ok</body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function src(capabilities: SourceCapabilities = DEFAULT_CAPABILITIES): NovelSource {
  const normalized = normalizeSource({
    bookSourceName: 'LAN',
    bookSourceUrl: base,
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#c@text',
  })
  return {
    ...must(normalized.source, 'normalized 归一化后的 source'),
    id: 'lan',
    status: 'unverified',
    importedAt: 0,
    capabilities,
  }
}

function request(capabilities: SourceCapabilities) {
  const jar = new CookieJar()
  const webviewCalls: Array<Record<string, unknown>> = []
  const sr = createSourceRequest({
    // 真出站（loopback 起真服务）：授予态要证明「真的连上了」，替身 fetch 会把「一个请求都没发」也读成成功
    fetcher: createFetcher({ egress: TRUSTED_EGRESS }),
    webview: {
      fetch: async (url: string, opts?: Record<string, unknown>) => {
        webviewCalls.push({ url, ...opts })
        return { html: '', finalUrl: url, status: 200, headers: {}, cookies: [] }
      },
    },
    cookieJar: jar,
    jsTimeoutMs: () => 1000,
  })
  return { sr, jar, webviewCalls, source: src(capabilities) }
}

describe('net 能力：出站目的地判据读能力表', () => {
  it('默认（public）拒私网且一个请求都不发；授予后可达；撤销后立即不可达', async () => {
    hits = 0
    const { sr, source } = request(DEFAULT_CAPABILITIES)
    const plan = assembleRequest(base, {}, source.baseUrl)
    await expect(sr.fetchText(source, plan)).rejects.toThrow(/默认不可访问/)
    expect(hits, '拒绝必须发生在出站之前').toBe(0)

    const granted = {
      ...source,
      capabilities: applyCapabilityPatch(source.capabilities ?? DEFAULT_CAPABILITIES, { net: 'private' }),
    }
    const { text } = await sr.fetchText(granted, assembleRequest(base, {}, granted.baseUrl))
    expect(text).toContain('ok')
    expect(hits).toBe(1)

    const revoked = { ...granted, capabilities: applyCapabilityPatch(granted.capabilities, { net: 'public' }) }
    await expect(sr.fetchText(revoked, assembleRequest(base, {}, revoked.baseUrl))).rejects.toThrow(/默认不可访问/)
    expect(hits, '撤销后不再出站').toBe(1)
  })

  it('脚本出站（fetcherFor）与读面同一判据：不是「只有 fetchText 拦」', async () => {
    const { sr, source } = request(DEFAULT_CAPABILITIES)
    await expect(sr.fetcherFor(source).fetchPage(base)).rejects.toThrow(/默认不可访问/)
  })
})

describe('webview 能力：浏览器授权位随源传递（默认拒绝）', () => {
  it('默认 false：交给运行期的 granted 是 false，目的地策略仍是 source/public', async () => {
    const { sr, webviewCalls, source } = request(DEFAULT_CAPABILITIES)
    await sr.fetcherFor(source).webview.fetch('https://s.com/', {})
    const call = must(webviewCalls[0], '第一次浏览器调用')
    expect(call.granted).toBe(false)
    expect(call.egress).toEqual({ mode: 'source' })
  })

  it('授予 webview + 私网：granted 为 true 且 allowPrivate 同时到位（两格各判各的）', async () => {
    const caps = applyCapabilityPatch(DEFAULT_CAPABILITIES, { webview: true, net: 'private' })
    const { sr, webviewCalls, source } = request(caps)
    await sr.fetcherFor(source).webview.fetch('https://s.com/', {})
    const call = must(webviewCalls[0], '第一次浏览器调用')
    expect(call.granted).toBe(true)
    expect(call.egress).toEqual({ mode: 'source', allowPrivate: true })
  })

  it('读面 WebView 跨站导航：静态鉴权头按目标收窄（与 HTTP 同一判据）', async () => {
    const { sr, webviewCalls, source } = request(DEFAULT_CAPABILITIES)
    const withHeader = {
      ...source,
      baseUrl: 'https://base.example/',
      rules: { ...source.rules, header: { Authorization: 'Bearer x' } },
    }
    // 走读面（webView 计划）：initFor 已按目标收窄头，包装层不能把源静态鉴权头重新叠回去。
    const plan = { ...assembleRequest(base, {}, withHeader.baseUrl), webView: true }
    await sr.fetchPage(withHeader, plan)
    const headers = must(webviewCalls[0], '第一次浏览器调用').headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
  })

  it('真运行期仍默认拒绝：granted 缺席时抛 WebViewNotGrantedError', async () => {
    // 这是运行期的最后一道闸：包装层漏传 granted 也只会更严，不会更松
    const { WebViewRuntime } = await import('@dsh-novel/server/services/http/webview.js')
    const wv = new WebViewRuntime({
      loadPlaywright: async () => {
        throw new Error('不该走到加载 playwright')
      },
    })
    await expect(wv.fetch(base, { egress: { mode: 'source' } })).rejects.toBeInstanceOf(WebViewNotGrantedError)
    await expect(wv.fetch(base, { egress: { mode: 'source' }, granted: false })).rejects.toBeInstanceOf(
      WebViewNotGrantedError,
    )
  })
})

describe('cookie 能力：脚本面读授权位（传输面不动）', () => {
  it('默认 site：脚本能读同站 cookie', () => {
    const { sr, jar, source } = request(DEFAULT_CAPABILITIES)
    // 同站判据以源 baseUrl 为作用域：cookie 必须种在源的站点上（种到别的域名读不到是设计）
    jar.absorb(source.baseUrl, ['sid=abc; Path=/'])
    const ctx = engineContextOf(sr.fetcherFor(source), source, { baseUrl: source.baseUrl })
    expect(ctx.httpCookies.headerFor(source.baseUrl)).toBe('sid=abc')
  })

  it('none：脚本读 cookie 被点名拒绝（不是静默空串）', () => {
    const caps = applyCapabilityPatch(DEFAULT_CAPABILITIES, { cookie: 'none' })
    const { sr, jar, source } = request(caps)
    jar.absorb(source.baseUrl, ['sid=abc; Path=/'])
    const ctx = engineContextOf(sr.fetcherFor(source), source, { baseUrl: source.baseUrl })
    expect(() => ctx.httpCookies.headerFor(source.baseUrl)).toThrow(/Cookie 能力/)
    expect(() => ctx.httpCookies.setCookie('https://s.com/', 'a=1')).toThrow(/Cookie 能力/)
    expect(() => ctx.httpCookies.removeSessionCookies()).toThrow(/Cookie 能力/)
  })

  it('loginCheckJs 走同一张能力表：cookie none 时不把传输 jar 交给它', async () => {
    // 私网位单独授予，让请求先到达 loginCheck；脚本用 URL tag 读请求层 jar，命中能力位判据。
    const runLoginCheck = async (caps: SourceCapabilities): Promise<string> => {
      const { sr, jar, source } = request(caps)
      const checked = {
        ...source,
        raw: {
          ...(source.raw as Record<string, unknown>),
          loginCheckJs:
            'return new Packages.io.legado.app.help.http.StrResponse(result.url(), cookie.getCookie(baseUrl) ?? "none")',
        },
      }
      jar.absorb(checked.baseUrl, ['sid=abc; Path=/'])
      return (await sr.fetchText(checked, assembleRequest(base, {}, checked.baseUrl))).text
    }
    const none = applyCapabilityPatch(DEFAULT_CAPABILITIES, { cookie: 'none', net: 'private' })
    // 脚本 cookie 面读不到 → 替换正文是兜底串；若 raw fetcher 仍挂着 jar，这里会读到 sid=abc。
    expect(await runLoginCheck(none)).toBe('none')
    const site = applyCapabilityPatch(DEFAULT_CAPABILITIES, { net: 'private' })
    expect(await runLoginCheck(site)).toBe('sid=abc')
  })

  it('撤销后仍可用：site↔none 是同一张表的读写，不是一次性开关', () => {
    const caps = applyCapabilityPatch(DEFAULT_CAPABILITIES, { cookie: 'none' })
    const { sr, source } = request(caps)
    const revoked = { ...source, capabilities: applyCapabilityPatch(caps, { cookie: 'site' }) }
    const ctx = engineContextOf(sr.fetcherFor(revoked), revoked, { baseUrl: revoked.baseUrl })
    expect(ctx.httpCookies.headerFor(revoked.baseUrl)).toBe('')
  })
})
