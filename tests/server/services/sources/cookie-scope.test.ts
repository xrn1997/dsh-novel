import { describe, expect, it } from 'vitest'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { engineContextOf } from '@dsh-novel/server/services/sources/source-eval.js'
import { createSourceRequest } from '@dsh-novel/server/services/sources/source-request.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import type { WebViewPage } from '@dsh-novel/server/services/http/webview.js'
import { must } from '../../../support/fixture.js'

/**
 * 脚本 Cookie 面的作用域与 HttpOnly 分口：传输面（HTTP 自动回带、浏览器桥）看得见 HttpOnly 与本表，
 * 脚本面只看得见「同站且非 HttpOnly」。三处（`httpCookies` 垫片 / 包面 CookieManager / 浏览器桥）
 * 必须读同一份判据，否则关掉一个口子只是把侧门留着。
 */

function src(baseUrl: string): NovelSource {
  const n = normalizeSource({
    bookSourceName: 'S',
    bookSourceUrl: baseUrl,
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#c@text',
  })
  return { ...must(n.source, '归一化后的 source'), id: 's', status: 'unverified', importedAt: 0 }
}

describe('脚本 Cookie 面：同站 + 非 HttpOnly', () => {
  it('脚本读不到 HttpOnly，但传输头带着它', () => {
    const jar = new CookieJar()
    const s = src('https://s.com')
    jar.absorb('https://s.com/', ['sid=server; Path=/; HttpOnly', 'lang=zh; Path=/'])
    const ctx = engineContextOf(createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }), s, { baseUrl: s.baseUrl })
    expect(ctx.httpCookies.headerFor('https://s.com/')).toBe('lang=zh')
    expect(jar.headerFor('https://s.com/')).toBe('sid=server; lang=zh')
  })

  it('脚本读跨站 URL 得空串（不是把整张 jar 给出去）', () => {
    const jar = new CookieJar()
    const s = src('https://s.com')
    jar.absorb('https://victim.com/', ['token=victim; Path=/'])
    const ctx = engineContextOf(createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }), s, { baseUrl: s.baseUrl })
    expect(ctx.httpCookies.headerFor('https://victim.com/')).toBe('')
    // 同站子域仍可读（域 cookie）
    jar.absorb('https://s.com/', ['sid=1; Path=/; Domain=s.com'])
    expect(ctx.httpCookies.headerFor('https://m.s.com/')).toBe('sid=1')
  })

  it('脚本 setCookie：作用域外抛、HttpOnly 不许覆写、普通键照写', () => {
    const jar = new CookieJar()
    const s = src('https://s.com')
    jar.absorb('https://s.com/', ['sid=server; Path=/; HttpOnly'])
    const ctx = engineContextOf(createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }), s, { baseUrl: s.baseUrl })
    expect(() => ctx.httpCookies.setCookie('https://victim.com/', 'x=1')).toThrow(/作用域/)
    expect(() => ctx.httpCookies.setCookie('https://s.com/', 'sid=hack')).toThrow(/HttpOnly/)
    ctx.httpCookies.setCookie('https://s.com/', 'theme=dark; Path=/')
    expect(jar.headerFor('https://s.com/')).toBe('sid=server; theme=dark')
  })

  it('删会话 cookie 只清本源作用域（别的站会话留着）', () => {
    const jar = new CookieJar()
    const s = src('https://s.com')
    jar.absorb('https://s.com/', ['a=1'])
    jar.absorb('https://victim.com/', ['b=2'])
    const ctx = engineContextOf(createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }), s, { baseUrl: s.baseUrl })
    ctx.httpCookies.removeSessionCookies()
    expect(jar.headerFor('https://s.com/')).toBe('')
    expect(jar.headerFor('https://victim.com/')).toBe('b=2')
  })

  it('非 URL 作用域（朗读引擎 id）：读空、写 no-op、清 no-op，不抛', () => {
    const jar = new CookieJar()
    // 朗读引擎的求值源：baseUrl 是引擎 id（非 URL），不是书源站点
    const tts = { ...src('https://s.com'), baseUrl: 'tts:builtin:x' }
    jar.absorb('https://s.com/', ['a=1'])
    const ctx = engineContextOf(createFetcher({ egress: TRUSTED_EGRESS, cookieJar: jar }), tts, {
      baseUrl: 'tts:builtin:x',
    })
    expect(ctx.httpCookies.headerFor('https://s.com/')).toBe('')
    expect(() => ctx.httpCookies.setCookie('https://s.com/', 'x=1')).not.toThrow()
    expect(() => ctx.httpCookies.removeSessionCookies()).not.toThrow()
    expect(jar.headerFor('https://s.com/')).toBe('a=1')
  })
})

describe('浏览器 cookie 桥：只回写本源作用域，HttpOnly 字段双向保留', () => {
  function requestWith(jar: CookieJar, page: WebViewPage) {
    const seen: Array<Record<string, unknown>> = []
    const sr = createSourceRequest({
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('') }),
      webview: {
        fetch: async (url: string, opts?: Record<string, unknown>) => {
          seen.push({ url, ...opts })
          return page
        },
      },
      cookieJar: jar,
      jsTimeoutMs: () => 1000,
    })
    return { sr, seen }
  }

  it('JAR → 浏览器：只带同站条目，HttpOnly 位保留', async () => {
    const jar = new CookieJar()
    jar.absorb('https://s.com/', ['sid=server; Path=/; HttpOnly'])
    jar.absorb('https://s.com/', ['theme=dark; Path=/'])
    jar.absorb('https://victim.com/', ['token=v; Path=/'])
    const s = src('https://s.com')
    const { sr, seen } = requestWith(jar, {
      html: '',
      finalUrl: 'https://s.com/',
      status: 200,
      headers: {},
      cookies: [],
    })
    await sr.fetcherFor(s).webview.fetch('https://s.com/x', {})
    const cookies = must(seen[0], '浏览器调用').cookies as Array<Record<string, unknown>>
    expect(cookies.map((c) => c.name).sort()).toEqual(['sid', 'theme'])
    expect(cookies.find((c) => c.name === 'sid')?.httpOnly).toBe(true)
    expect(cookies.find((c) => c.name === 'theme')?.httpOnly).toBeUndefined()
  })

  it('端口不是 cookie 的作用域维度：非默认端口的源仍把同站 cookie 交给浏览器', async () => {
    const jar = new CookieJar()
    // 入口 URL 里不带端口（cookie 的域键不带端口），源 baseUrl 带端口——判据按 eTLD+1 比
    jar.absorb('http://127.0.0.1/', ['sid=1; Path=/'])
    const s = { ...src('http://127.0.0.1'), baseUrl: 'http://127.0.0.1:3000/' }
    const { sr, seen } = requestWith(jar, {
      html: '',
      finalUrl: 'http://127.0.0.1:3000/',
      status: 200,
      headers: {},
      cookies: [],
    })
    await sr.fetcherFor(s).webview.fetch('http://127.0.0.1:3000/x', {})
    const cookies = must(seen[0], '浏览器调用').cookies as Array<Record<string, unknown>>
    expect(cookies.map((c) => c.name)).toEqual(['sid'])
  })

  it('浏览器 → JAR：HttpOnly 条目进 jar、脚本读不到但传输读得到', async () => {
    const jar = new CookieJar()
    const s = src('https://s.com')
    const page: WebViewPage = {
      html: '',
      finalUrl: 'https://s.com/',
      status: 200,
      headers: {},
      cookies: [
        { name: 'sid', value: 'from-browser', domain: 's.com', path: '/', httpOnly: true },
        { name: 'theme', value: 'dark', domain: 's.com', path: '/' },
      ],
    }
    const { sr } = requestWith(jar, page)
    await sr.fetcherFor(s).webview.fetch('https://s.com/x', {})
    const entries = jar.entries()
    expect(entries.find((e) => e.name === 'sid')?.httpOnly).toBe(true)
    expect(jar.scriptHeaderFor('https://s.com/', s.baseUrl)).toBe('theme=dark')
    expect(jar.headerFor('https://s.com/')).toBe('sid=from-browser; theme=dark')
  })
})
