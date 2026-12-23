import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Browser } from 'playwright-core'
import { browserRequestAllowed, WebViewRuntime, proxyConfig } from '@dsh-novel/server/services/http/webview.js'
import { sameSiteForHeaders } from '@dsh-novel/server/services/http/url.js'
import { createSourceRequest } from '@dsh-novel/server/services/sources/source-request.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { WebViewNotGrantedError } from '@dsh-novel/server/services/http/errors.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { assembleRequest } from '@dsh-novel/server/services/http/request.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must } from '../../../support/fixture.js'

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

describe('授予态浏览器的逐跳出站判据（纯函数，不启动浏览器）', () => {
  it('字面量私网：source 拒、显式授予私网放行、trusted 不看目的地', async () => {
    expect(await browserRequestAllowed('http://127.0.0.1:1/', { mode: 'source' })).toBe(false)
    expect(await browserRequestAllowed('http://192.168.1.2/', { mode: 'source' })).toBe(false)
    expect(await browserRequestAllowed('http://127.0.0.1:1/', { mode: 'source', allowPrivate: true })).toBe(true)
    expect(await browserRequestAllowed('http://127.0.0.1:1/', TRUSTED_EGRESS)).toBe(true)
  })

  it('ws:// / wss:// 映射成 http(s) 后走同一条判据（WS 不是侧门）', async () => {
    expect(await browserRequestAllowed('ws://127.0.0.1:1/chat', { mode: 'source' })).toBe(false)
    expect(await browserRequestAllowed('wss://10.0.0.5/chat', { mode: 'source' })).toBe(false)
    expect(await browserRequestAllowed('ws://127.0.0.1:1/chat', TRUSTED_EGRESS)).toBe(true)
  })

  it('域名解析到私网也拒（DNS 闸不是只看字面量）', async () => {
    const resolve = async (): Promise<readonly string[]> => ['127.0.0.1']
    expect(await browserRequestAllowed('https://lan.example/', { mode: 'source', resolve })).toBe(false)
    // 解析失败 fail-closed：不因为「解析不出来」就放行
    expect(
      await browserRequestAllowed('https://nx.example/', {
        mode: 'source',
        resolve: async () => {
          throw new Error('ENOTFOUND')
        },
      }),
    ).toBe(false)
    expect(
      await browserRequestAllowed('https://pub.example/', { mode: 'source', resolve: async () => ['93.184.216.34'] }),
    ).toBe(true)
  })

  it('代理模式只判字面量：本地 DNS 失败不误杀 proxy-only 站点（与 HTTP fetcher 同口径）', async () => {
    const resolve = async (): Promise<readonly string[]> => {
      throw new Error('ENOTFOUND')
    }
    expect(
      await browserRequestAllowed('https://only-via-proxy.example/', { mode: 'source', resolve }, { proxied: true }),
    ).toBe(true)
    expect(await browserRequestAllowed('http://127.0.0.1:8080/', { mode: 'source', resolve }, { proxied: true })).toBe(
      false,
    )
  })

  it('页内协议放行；file 等非网络协议拒（不靠入口那次 scheme 闸）', async () => {
    expect(await browserRequestAllowed('data:text/html,<b>x</b>', { mode: 'source' })).toBe(true)
    expect(await browserRequestAllowed('blob:https://s.com/abc', { mode: 'source' })).toBe(true)
    expect(await browserRequestAllowed('file:///etc/passwd', { mode: 'source' })).toBe(false)
    expect(await browserRequestAllowed('not a url', { mode: 'source' })).toBe(false)
  })
})

describe('WebView 缺依赖的失败路径（不启动真浏览器）', () => {
  it('playwright-core 动态加载失败：指名缺包与装法，不静默退回普通 HTTP', async () => {
    const wv = new WebViewRuntime({
      loadPlaywright: async () => {
        throw new Error('Cannot find module playwright-core')
      },
    })
    // 若静默退回 HTTP，这个地址会正常返回页面而不是 reject——reject 本身就是「没有退路」的证据
    await expect(wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS })).rejects.toThrow(/未安装 playwright-core/)
    await expect(wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS })).rejects.toThrow(/Cannot find module playwright-core/)
    await expect(wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS })).rejects.toThrow(/单独安装 playwright-core/)
  })
})

describe('WebViewRuntime 启动途中释放（不启动真浏览器）', () => {
  it('共享同一发启动的并发等待方都收到已释放，且刚启动的浏览器被关闭', async () => {
    const close = vi.fn(async () => {})
    const browser = { close } as unknown as Browser
    let release!: (value: Browser) => void
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const wv = new WebViewRuntime({
      loadPlaywright: async () => {
        const chromium = {
          launch: () => {
            markStarted()
            return new Promise<Browser>((resolve) => {
              release = resolve
            })
          },
        } as unknown as typeof import('playwright-core').chromium
        return { chromium }
      },
    })
    const first = wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS })
    const second = wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS })
    await started
    const disposing = wv.dispose()
    release(browser)
    await expect(first).rejects.toThrow('WebViewRuntime 已释放')
    await expect(second).rejects.toThrow('WebViewRuntime 已释放')
    await disposing
    expect(close).toHaveBeenCalledTimes(1)
  })
})

describe.skipIf(process.env.DSH_WEBVIEW !== '1')('WebViewRuntime（真浏览器）', () => {
  it('renders a page and runs webJs in the page context', async () => {
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(`${base}/`, {
        egress: TRUSTED_EGRESS,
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
      await expect(
        wv.fetch(`${base}/`, { egress: TRUSTED_EGRESS, webJs: 'while(true){}', timeoutMs: 500 }),
      ).rejects.toThrow(/webJs 执行超时/)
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
        egress: TRUSTED_EGRESS,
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

  it('source-request 默认拒绝：webView 不启动浏览器，本地计数为 0', async () => {
    let hits = 0
    const srv = http.createServer((_req, res) => {
      hits += 1
      res.end('should-not-be-reached')
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`
    const wv = new WebViewRuntime()
    const jar = new CookieJar()
    try {
      const sr = createSourceRequest({
        fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('') }),
        webview: wv,
        cookieJar: jar,
        jsTimeoutMs: () => 1000,
      })
      const normalized = normalizeSource({
        bookSourceName: '拒绝源',
        bookSourceUrl: url,
        ruleBookList: '@css:.b',
        ruleBookName: 'tag.a@text',
        ruleBookUrl: 'tag.a@href',
        ruleContent: '@css:#c@text',
      })
      const source: NovelSource = {
        ...must(normalized.source, 'normalized 归一化后的 source'),
        id: 'denied',
        status: 'unverified',
        importedAt: 0,
      }
      const plan = { ...assembleRequest(url, {}, source.baseUrl), webView: true }
      await expect(sr.fetchText(source, plan)).rejects.toBeInstanceOf(WebViewNotGrantedError)
      expect(hits, '默认拒绝必须在出站之前').toBe(0)
    } finally {
      await wv.dispose()
      await new Promise((resolve) => srv.close(resolve))
    }
  })

  it('source-request cookie 桥：JAR→浏览器→JAR 双向生效（授予态测试缝）', async () => {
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
      // 测试缝：source-request 的 webview 包装默认写 source；这里在外层显式改 trusted，
      // 只用于证明 cookie 双向桥仍然工作（真实书源路径在 PR-1a 被默认拒绝）。
      const trustedWebview = {
        fetch: (target: string, opts?: Parameters<WebViewRuntime['fetch']>[1]) =>
          wv.fetch(target, { ...opts, egress: TRUSTED_EGRESS }),
      }
      const sr = createSourceRequest({
        fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('') }),
        webview: trustedWebview,
        cookieJar: jar,
        jsTimeoutMs: () => 1000,
      })
      const normalized = normalizeSource({
        bookSourceName: '桥源',
        bookSourceUrl: url,
        ruleBookList: '@css:.b',
        ruleBookName: 'tag.a@text',
        ruleBookUrl: 'tag.a@href',
        ruleContent: '@css:#c@text',
      })
      const source: NovelSource = {
        ...must(normalized.source, 'normalized 归一化后的 source'),
        id: 'bridge',
        status: 'unverified',
        importedAt: 0,
      }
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
        egress: TRUSTED_EGRESS,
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
        egress: TRUSTED_EGRESS,
        html: '<html><body><span id="v">inline-ok</span></body></html>',
        webJs: 'return document.getElementById("v").textContent',
      })
      expect(page.html).toBe('inline-ok')
    } finally {
      await wv.dispose()
    }
  }, 60_000)
})

describe.skipIf(process.env.DSH_WEBVIEW !== '1')('WebView 授予模式的出站闸（真浏览器）', () => {
  /** 私网目标：计数服务。命中数就是「有没有真的出站」的读数。 */
  async function counter(): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
    let n = 0
    const srv = http.createServer((_req, res) => {
      n += 1
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<html><body><div id="x">lan</div></body></html>')
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    return {
      url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`,
      hits: () => n,
      close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
    }
  }

  it('授予 webview 但未授予私网：导航到 127.0.0.1 被闸拦下，0 出站，错误带目标地址', async () => {
    const lan = await counter()
    const wv = new WebViewRuntime()
    try {
      await expect(wv.fetch(lan.url, { egress: { mode: 'source' }, granted: true })).rejects.toThrow(/不在允许范围/)
      expect(lan.hits(), '拒绝必须发生在出站之前').toBe(0)
    } finally {
      await wv.dispose()
      await lan.close()
    }
  }, 60_000)

  it('同一次授予加上私网位：同一地址可达（两格各判各的，不是一刀切）', async () => {
    const lan = await counter()
    const wv = new WebViewRuntime()
    try {
      const page = await wv.fetch(lan.url, { egress: { mode: 'source', allowPrivate: true }, granted: true })
      expect(page.status).toBe(200)
      expect(page.html).toContain('lan')
      expect(lan.hits()).toBeGreaterThan(0)
    } finally {
      await wv.dispose()
      await lan.close()
    }
  }, 60_000)

  it('子资源到私网同样被拦（CDP 请求阶段覆盖非首跳请求）', async () => {
    const lan = await counter()
    const wv = new WebViewRuntime()
    try {
      // 内联页不导航，只发一条子资源请求：闸必须对它生效，而不是只拦主文档
      await wv.fetch('', {
        html: `<html><body><img src="${lan.url}pixel.png"></body></html>`,
        egress: { mode: 'source' },
        granted: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(lan.hits(), '子资源也必须 0 出站').toBe(0)
    } finally {
      await wv.dispose()
      await lan.close()
    }
  }, 60_000)

  it('WS 到私网被拦：服务端 0 次 upgrade；授予私网后连通（routeWebSocket 不是侧门）', async () => {
    let upgrades = 0
    const wsSrv = http.createServer((_req, res) => {
      res.end('ws-http')
    })
    wsSrv.on('upgrade', (_req, socket) => {
      upgrades += 1
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      setTimeout(() => socket.destroy(), 100)
    })
    await new Promise<void>((resolve) => wsSrv.listen(0, '127.0.0.1', resolve))
    const wsUrl = `ws://127.0.0.1:${(wsSrv.address() as AddressInfo).port}/chat`
    const html = `<html><body><script>new WebSocket(${JSON.stringify(wsUrl)})</script></body></html>`
    const wv = new WebViewRuntime()
    try {
      await wv.fetch('', { html, egress: { mode: 'source' }, granted: true })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(upgrades, '被拒的 WS 一个字节都不该到服务端').toBe(0)

      await wv.fetch('', { html, egress: { mode: 'source', allowPrivate: true }, granted: true })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(upgrades).toBeGreaterThan(0)
    } finally {
      await wv.dispose()
      await new Promise<void>((resolve) => wsSrv.close(() => resolve()))
    }
  }, 60_000)
})
