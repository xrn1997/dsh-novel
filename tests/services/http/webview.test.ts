import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebViewRuntime, proxyConfig, sameSiteForHeaders } from '../../../src/services/http/webview.js'
import { createSourceRequest } from '../../../src/services/sources/source-request.js'
import { createFetcher } from '../../../src/services/http/fetcher.js'
import { CookieJar } from '../../../src/services/http/cookies.js'
import { assembleRequest } from '../../../src/services/http/request.js'
import { normalizeSource } from '../../../src/services/sources/normalize.js'
import type { NovelSource } from '../../../src/services/types.js'
import { must } from '../../support/fixture.js'

let server: http.Server
let base = ''

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<html><body><div id="x">hello</div></body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('WebView 代理解析（纯函数，不要真浏览器）', () => {
  it('坏代理点名（脱敏），不静默退回直连', () => {
    expect(() => proxyConfig('http://user:pa/ss@host')).toThrow(/代理地址非法/)
  })
  it('裸 host:port 补 scheme', () => {
    expect(proxyConfig('127.0.0.1:7897')).toEqual({ server: 'http://127.0.0.1:7897' })
  })
  it('源级头作用域：同站重定向仍带，第三方子资源不带头', () => {
    expect(sameSiteForHeaders('https://example.com/x', 'http://example.com/y')).toBe(true)
    expect(sameSiteForHeaders('https://m.example.com/x', 'https://example.com/')).toBe(true)
    expect(sameSiteForHeaders('http://127.0.0.1:1/x', 'http://127.0.0.1:2/')).toBe(false)
    expect(sameSiteForHeaders('https://evil.com/x', 'https://example.com/')).toBe(false)
  })
})

describe('WebView 出口的 scheme 闸（拒绝发生在启动浏览器之前）', () => {
  it('file://、javascript: 与坏 URL 一律拒：浏览器支线不许读本地文件', async () => {
    const wv = new WebViewRuntime()
    await expect(wv.fetch('file:///etc/passwd')).rejects.toThrow(/只接受 http\(s\) 地址/)
    await expect(wv.fetch('javascript:alert(1)')).rejects.toThrow(/只接受 http\(s\) 地址/)
    await expect(wv.fetch('not a url')).rejects.toThrow(/不是合法 URL/)
  })
})

describe('WebView 缺依赖的失败路径（不启动真浏览器）', () => {
  it('playwright-core 动态加载失败：指名缺包与装法，不静默退回普通 HTTP', async () => {
    const wv = new WebViewRuntime({
      loadPlaywright: async () => { throw new Error('Cannot find module playwright-core') },
    })
    // 若静默退回 HTTP，这个地址会正常返回页面而不是 reject——reject 本身就是「没有退路」的证据
    await expect(wv.fetch(`${base}/`)).rejects.toThrow(/未安装 playwright-core/)
    await expect(wv.fetch(`${base}/`)).rejects.toThrow(/Cannot find module playwright-core/)
    await expect(wv.fetch(`${base}/`)).rejects.toThrow(/单独安装 playwright-core/)
  })
})

describe.skipIf(process.env.DSH_WEBVIEW !== '1')('WebViewRuntime（真浏览器）', () => {
  it('renders a page and runs webJs in the page context', async () => {
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(`${base}/`, {
        webJs: 'return document.getElementById("x").textContent',
      })
      expect(page.status).toBe(200)
      expect(page.html).toBe('hello')
    } finally {
      await wv.dispose()
    }
  }, 60_000)

  it('webJs 死循环按预算熔断（evaluate 自身没有超时参数）', async () => {
    const wv = new WebViewRuntime()
    try {
      await expect(wv.fetch(`${base}/`, { webJs: 'while(true){}', timeoutMs: 500 }))
        .rejects.toThrow(/webJs 执行超时/)
    } finally {
      await wv.dispose()
    }
  }, 30_000)

  it('源级头只随目标站点出站（不发给第三方子资源）', async () => {
    const sameSeen: string[] = []
    const otherSeen: string[] = []
    const same = http.createServer((req, res) => {
      if (req.url === '/hdr') {
        sameSeen.push(String(req.headers['x-secret'] ?? ''))
        res.end('ok')
        return
      }
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<html><body>page</body></html>')
    })
    const other = http.createServer((req, res) => {
      otherSeen.push(String(req.headers['x-secret'] ?? ''))
      res.end('')
    })
    await new Promise<void>((resolve) => same.listen(0, '127.0.0.1', resolve))
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
    const sameUrl = `http://127.0.0.1:${(same.address() as AddressInfo).port}/`
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/leak`
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(sameUrl, {
        headers: { 'X-Secret': '1' },
        webJs: `return (async function () {
          await fetch('/hdr');
          await new Promise(function (resolve) {
            var i = new Image(); i.onload = i.onerror = resolve; i.src = ${JSON.stringify(otherUrl)};
          });
          return 'ok';
        })()`,
      })
      expect(page.html).toBe('ok')
      expect(sameSeen).toEqual(['1'])
      expect(otherSeen).toEqual([''])
    } finally {
      await wv.dispose()
      await new Promise((resolve) => same.close(resolve))
      await new Promise((resolve) => other.close(resolve))
    }
  }, 60_000)

  it('source-request cookie 桥：JAR→浏览器→JAR 双向生效', async () => {
    const echo = http.createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('set-cookie', 'sid=abc; Path=/; Max-Age=3600')
      res.end(`<html><body><pre id="h">${req.headers.cookie ?? ''}</pre></body></html>`)
    })
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(echo.address() as AddressInfo).port}/`
    const wv = new WebViewRuntime()
    const jar = new CookieJar()
    try {
      jar.absorb(url, ['pre=1; Path=/'])
      const sr = createSourceRequest({
        fetcher: createFetcher({ fetchImpl: async () => new Response('') }),
        webview: wv,
        cookieJar: jar,
        jsTimeoutMs: () => 1000,
      })
      const normalized = normalizeSource({
        bookSourceName: '桥源', bookSourceUrl: url,
        ruleBookList: '@css:.b', ruleBookName: 'tag.a@text', ruleBookUrl: 'tag.a@href',
        ruleContent: '@css:#c@text',
      })
      const source: NovelSource = { ...must(normalized.source, 'normalized 归一化后的 source'), id: 'bridge', status: 'unverified', importedAt: 0 }
      const plan = { ...assembleRequest(url, {}, source.baseUrl), webView: true }
      const out = await sr.fetchText(source, plan)
      // JAR 里的 pre=1 进了浏览器；浏览器响应里的 sid=abc 又回了 jar
      expect(out.text).toContain('pre=1')
      expect(jar.headerFor(url)).toContain('sid=abc')
    } finally {
      await wv.dispose()
      await new Promise((resolve) => echo.close(resolve))
    }
  }, 60_000)

  it('支持 POST 导航并提交表单 body', async () => {
    let seenMethod = ''
    let seenBody = ''
    const postSrv = http.createServer((req, res) => {
      seenMethod = req.method ?? ''
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8')
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end(`<html><body><div id="m">${seenMethod}:${seenBody}</div></body></html>`)
      })
    })
    await new Promise<void>((resolve) => postSrv.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(postSrv.address() as AddressInfo).port}/search`
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(url, {
        method: 'POST',
        body: 'searchkey=test',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
      expect(seenMethod).toBe('POST')
      expect(seenBody).toBe('searchkey=test')
      expect(page.html).toContain('POST:searchkey=test')
    } finally {
      await wv.dispose()
      await new Promise((resolve) => postSrv.close(resolve))
    }
  }, 60_000)

  it('支持内联 html 预载入（setContent）并执行 webJs', async () => {
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(`${base}/virtual`, {
        html: '<html><body><span id="v">inline-ok</span></body></html>',
        webJs: 'return document.getElementById("v").textContent',
      })
      expect(page.html).toBe('inline-ok')
    } finally {
      await wv.dispose()
    }
  }, 60_000)
})
