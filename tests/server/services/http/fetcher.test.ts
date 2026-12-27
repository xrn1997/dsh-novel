import { beforeEach, describe, expect, it, vi } from 'vitest'
import { must } from '../../../support/fixture.js'

// undici 的 ProxyAgent 会在构造时真的建连接池：测试里换成记账桩，
// 才量得到「同 URL 复用、换 URL 关旧、dispose 关当前」这三条生命周期。
const proxyAgents = vi.hoisted(() => [] as Array<{ url: string; closed: boolean }>)
vi.mock('undici', () => ({
  Agent: class {
    closed = false
    opts: unknown
    constructor(opts: unknown) {
      this.opts = opts
    }
    close() {
      this.closed = true
      return Promise.resolve()
    }
  },
  ProxyAgent: class {
    url: string
    closed = false
    constructor(url: string) {
      this.url = url
      proxyAgents.push(this)
    }
    close() {
      this.closed = true
      return Promise.resolve()
    }
  },
}))

import {
  createFetcher as createFetcherRaw,
  decodeBody,
  effectiveUserAgent,
  headerOf,
  scopedHeaders,
} from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { FetchError, DecodeError } from '@dsh-novel/server/services/http/errors.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { requestUrlOf } from '../../../support/fetch-input.js'
import { last, pick } from '../../../support/fixture.js'

beforeEach(() => {
  proxyAgents.length = 0
})

/** 本文件量的是 fetcher 的传输语义，不是目的地判据：统一补 trusted，egress 用例另有专文件。 */
const createFetcher = (opts: Parameters<typeof createFetcherRaw>[0] = {}) =>
  createFetcherRaw({ ...opts, egress: opts.egress ?? TRUSTED_EGRESS })

function fakeFetch(
  handler: (url: string, init?: RequestInit) => { status?: number; body: BodyInit; headers?: Record<string, string> },
) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const { status = 200, body, headers = {} } = handler(requestUrlOf(input), init)
    return new Response(body, { status, headers })
  }
}

describe('retry option', () => {
  it('retries non-2xx up to the extra attempts and returns the success', async () => {
    let calls = 0
    const f = createFetcher({
      fetchImpl: fakeFetch(() => {
        calls++
        return { status: calls < 3 ? 500 : 200, body: 'ok' }
      }),
    })
    const p = await f.fetchPage('https://a.test/x', { retry: 2 })
    expect(calls).toBe(3)
    expect(p.status).toBe(200)
  })

  it('throws the last HTTP failure when retries are exhausted', async () => {
    let calls = 0
    const f = createFetcher({
      fetchImpl: fakeFetch(() => {
        calls++
        return { status: 500, body: '' }
      }),
    })
    await expect(f.fetchPage('https://a.test/x', { retry: 1 })).rejects.toMatchObject({
      name: 'FetchError',
      status: 500,
    })
    expect(calls).toBe(2)
  })

  it('does not retry connection-layer failures', async () => {
    let calls = 0
    const f = createFetcher({
      fetchImpl: async () => {
        calls++
        throw new TypeError('fetch failed')
      },
    })
    await expect(f.fetchPage('https://a.test/x', { retry: 2 })).rejects.toBeInstanceOf(FetchError)
    expect(calls).toBe(1)
  })
})

describe('失败响应体归还连接池', () => {
  /** 真 ReadableStream 的响应：`cancel` 被调用才算连接没攥在手里等 GC（不消费不 cancel 时 undici 不回收 socket）。
   *  `end` = 流会自行关闭：已关闭的流上 `cancel` 是 no-op，所以「验证不许 cancel」那侧必须让流活着到读完之后。 */
  function trackedResponse(status: number, cancelled: string[], end: boolean): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('nope'))
        if (end)
          setTimeout(() => {
            try {
              controller.close()
            } catch {
              /* 已被 cancel 关掉 */
            }
          }, 0)
      },
      cancel(reason) {
        cancelled.push(String(reason))
      },
    })
    return new Response(stream, { status })
  }

  it('重试的每一发失败体都 cancel；最终抛错那一发也 cancel', async () => {
    const cancelled: string[] = []
    let calls = 0
    const f = createFetcher({
      fetchImpl: async () => {
        calls++
        return trackedResponse(503, cancelled, false)
      },
    })
    await expect(f.fetchPage('https://a.test/x', { retry: 1 })).rejects.toMatchObject({
      name: 'FetchError',
      status: 503,
    })
    expect(calls).toBe(2)
    await new Promise((r) => setTimeout(r, 0)) // cancel 由流协议异步落地
    expect(cancelled, '两发失败体都要归还：批量验源会瞬时攥住一串连接').toHaveLength(2)
  })

  it('allowError 的失败页照旧交给调用方读：不许 cancel（cancel 会把内容吞掉）', async () => {
    const cancelled: string[] = []
    const f = createFetcher({ fetchImpl: async () => trackedResponse(503, cancelled, true) })
    const page = await f.fetchPage('https://a.test/x', { allowError: true })
    expect(page.status).toBe(503)
    expect(page.raw.toString()).toBe('nope')
    expect(cancelled, '调用方还要读这具尸体').toHaveLength(0)
  })
})

describe('cookie jar', () => {
  it('absorbs Set-Cookie and sends it on the next request', async () => {
    const seen: Array<Record<string, string> | undefined> = []
    const jar = new CookieJar()
    const f = createFetcher({
      cookieJar: jar,
      fetchImpl: fakeFetch((_url, init) => {
        seen.push(init?.headers as Record<string, string> | undefined)
        return { body: 'ok', headers: { 'set-cookie': 'sid=1; Path=/' } }
      }),
    })
    await f.fetchPage('https://a.test/x')
    await f.fetchPage('https://a.test/y')
    expect(pick(seen, 1).Cookie).toBe('sid=1')
  })

  it('explicit Cookie header wins over the jar', async () => {
    let seen: Record<string, string> | undefined
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['sid=1; Path=/'])
    const f = createFetcher({
      cookieJar: jar,
      fetchImpl: fakeFetch((_url, init) => {
        seen = init?.headers as Record<string, string> | undefined
        return { body: 'ok' }
      }),
    })
    await f.fetchPage('https://a.test/x', { headers: { Cookie: 'manual=1' } })
    expect(seen?.Cookie).toBe('manual=1')
  })
})

describe('fetchPage', () => {
  it.each(['charset=utf-8', 'Charset = "UTF-8"'])('2xx 返回 raw/finalUrl/contentType（%s）', async (charset) => {
    const f = createFetcher({
      fetchImpl: fakeFetch(() => ({ body: '你好', headers: { 'content-type': 'text/html; ' + charset } })),
    })
    const p = await f.fetchPage('https://a.com/x')
    expect(p.raw.toString('utf8')).toBe('你好')
    expect(p.charset).toBe('utf-8')
    expect(p.finalUrl).toBe('https://a.com/x')
  })
  it('非 2xx → FetchError 带 status', async () => {
    const f = createFetcher({ fetchImpl: fakeFetch(() => ({ status: 404, body: '' })) })
    await expect(f.fetchPage('https://a.com/404')).rejects.toMatchObject({
      name: 'FetchError',
      status: 404,
      url: 'https://a.com/404',
    })
  })
  it('manual 姿态：带 redirect:manual 出站、非 2xx 不抛、响应头表可读（`java.head` 的探测面）', async () => {
    let seen: RequestInit | undefined
    const f = createFetcher({
      fetchImpl: fakeFetch((_url, init) => {
        seen = init
        return {
          status: 302,
          body: '',
          headers: { location: 'https://i.pximg.net/a.png', 'x-origin-url': 'https://alt/a.png' },
        }
      }),
    })
    const p = await f.fetchPage('https://a.com/img', { method: 'HEAD', manual: true })
    expect(seen?.redirect).toBe('manual')
    expect(p.status).toBe(302)
    expect(p.headers).toMatchObject({ location: 'https://i.pximg.net/a.png', 'x-origin-url': 'https://alt/a.png' })
    // 缺省姿态照旧炸：例外只在那一个调用点开（`ADR-0015` 的 manual 例外）
    await expect(f.fetchPage('https://a.com/img', { method: 'HEAD' })).rejects.toMatchObject({
      name: 'FetchError',
      status: 302,
    })
    // 这条桩**证不了** undici 真把 3xx 的状态与头透出来（那是运行时侧行为，超出本桩的边界）。
    // 这里钉的是本仓自己的两件事：请求确实带 manual 出站、非 2xx 在 manual 下不折叠成错误。
  })
  it('noFollow 姿态：带 redirect:manual 出站、3xx 返回、>=400 仍抛（java.get 走这一姿态）', async () => {
    let seen: RequestInit | undefined
    const f = createFetcher({
      fetchImpl: fakeFetch((_url, init) => {
        seen = init
        return { status: 302, body: '', headers: { location: '/next' } }
      }),
    })
    const p = await f.fetchPage('https://a.com/x', { noFollow: true })
    expect(seen?.redirect).toBe('manual')
    expect(p.status).toBe(302)
    const bad = createFetcher({ fetchImpl: fakeFetch(() => ({ status: 404, body: '' })) })
    await expect(bad.fetchPage('https://a.com/x', { noFollow: true })).rejects.toMatchObject({
      name: 'FetchError',
      status: 404,
    })
  })
  it('网络层异常 → FetchError', async () => {
    const f = createFetcher({
      fetchImpl: async () => {
        throw new TypeError('fetch failed')
      },
    })
    await expect(f.fetchPage('https://a.com')).rejects.toBeInstanceOf(FetchError)
  })
  it('超时 → FetchError（永不 resolve 的假 fetch）', async () => {
    const f = createFetcher({ fetchImpl: () => new Promise(() => {}), timeoutMs: 20 })
    await expect(f.fetchPage('https://slow.com')).rejects.toBeInstanceOf(FetchError)
  })
  it('trusted 的响应体读取同样受本次超时约束（慢速体不挂死）', async () => {
    const body = new ReadableStream({ start() {} }) // 头已到、体永不结束
    const f = createFetcher({ fetchImpl: async () => new Response(body), timeoutMs: 20 })
    await expect(f.fetchPage('https://slow.test/body')).rejects.toThrow(/请求超时 20ms/)
  })
  // Node 的 fetch（undici）不读系统代理：有代理才通的站点直连会被 302/重置
  it('proxyUrl → 出站带 undici dispatcher', async () => {
    let seen: Record<string, unknown> | undefined
    const f = createFetcher({
      proxyUrl: 'http://127.0.0.1:7897',
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init as unknown as Record<string, unknown>
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/x')
    expect(seen?.dispatcher).toBeDefined()
  })
  it('无 proxyUrl → 不带 dispatcher（直连）', async () => {
    let seen: Record<string, unknown> | undefined
    const f = createFetcher({
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init as unknown as Record<string, unknown>
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/x')
    // 先钉「fetch 真被调到」：直接对可选链取字段时，没调 fetch 也会是 undefined 造成假绿。
    expect(must(seen, 'fetch 收到的 init').dispatcher).toBeUndefined()
  })
  it('proxyUrl getter：换 URL 建新 dispatcher 并关旧；dispose 关当前（同 URL 复用、dispose 后可重建）', async () => {
    let proxy: string | null = 'http://a:1'
    const f = createFetcher({
      proxyUrl: () => proxy,
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    await f.fetchPage('https://a.com/1')
    expect(last(proxyAgents).url).toBe('http://a:1')
    // 同 URL 不重建：proxyAgents 仍只有一份
    await f.fetchPage('https://a.com/1b')
    expect(proxyAgents).toHaveLength(1)
    proxy = 'http://b:2'
    await f.fetchPage('https://a.com/2')
    expect(last(proxyAgents).url).toBe('http://b:2')
    expect(pick(proxyAgents, 0).closed).toBe(true)
    f.dispose?.()
    expect(last(proxyAgents).closed).toBe(true)
    // dispose 之后调用方还在抓取：按当前 URL 重建，而不是复用已关闭的实例
    await f.fetchPage('https://a.com/3')
    expect(last(proxyAgents).url).toBe('http://b:2')
    expect(last(proxyAgents).closed).toBe(false)
  })
  it("proxyUrl 改为 'DIRECT' / 空串 → 直连并关旧 dispatcher", async () => {
    let proxy: string | null = 'http://a:1'
    const seen: Array<Record<string, unknown>> = []
    const f = createFetcher({
      proxyUrl: () => proxy,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init as unknown as Record<string, unknown>)
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/1')
    proxy = 'DIRECT'
    await f.fetchPage('https://a.com/2')
    expect(last(seen).dispatcher).toBeUndefined()
    expect(pick(proxyAgents, 0).closed).toBe(true)
    proxy = ''
    await f.fetchPage('https://a.com/3')
    expect(last(seen).dispatcher).toBeUndefined()
  })
  it('proxyUrl 坏地址 → FetchError（不是裸 TypeError）', async () => {
    const f = createFetcher({
      proxyUrl: 'ftp://127.0.0.1:21',
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    await expect(f.fetchPage('https://a.com')).rejects.toMatchObject({ name: 'FetchError' })
  })
  it('坏地址每次都炸：失败不记账，第二次请求不许静默走直连', async () => {
    const f = createFetcher({
      proxyUrl: 'ftp://127.0.0.1:21',
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    await expect(f.fetchPage('https://a.com/1')).rejects.toMatchObject({ name: 'FetchError' })
    await expect(f.fetchPage('https://a.com/2')).rejects.toMatchObject({ name: 'FetchError' })
  })
  it('proxyUrl 坏地址带 userinfo → 报错不含密码（脱敏）', async () => {
    const f = createFetcher({
      proxyUrl: 'http://user:s3cret@bad host',
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    const err = await f.fetchPage('https://a.com').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FetchError)
    expect((err as Error).message).not.toContain('s3cret')
    expect((err as Error).message).toContain('***@')
    expect((err as FetchError).url).not.toContain('s3cret')
  })
  it('proxyUrl 坏地址带斜杠密码（schema 可达）→ 报错文案与 url 字段都不含密码', async () => {
    // 配置页 schema 放行 `http://user:pa/ss@host`；这条只走到「坏地址」分支，
    // 两个回声面（message、FetchError.url）都必须只剩脱敏后的地址。
    const f = createFetcher({
      proxyUrl: 'http://user:pa/ss@host',
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    const err = await f.fetchPage('https://a.com').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(FetchError)
    expect((err as Error).message).not.toContain('pa/ss')
    expect((err as Error).message).not.toContain('user:pa')
    expect((err as FetchError).url).not.toContain('pa/ss')
    expect((err as FetchError).url).not.toContain('user:pa')
  })
  it('裸 host:port 的 getter → 建 dispatcher 前补 http://（ProxyAgent 只认带 scheme 的 URL）', async () => {
    const f = createFetcher({
      proxyUrl: () => '127.0.0.1:7897',
      fetchImpl: fakeFetch(() => ({ body: 'ok' })),
    })
    await f.fetchPage('https://a.com')
    expect(last(proxyAgents).url).toBe('http://127.0.0.1:7897')
  })
  it("proxyUrl 为 ' direct '（带空白）→ 直连并关旧 dispatcher", async () => {
    let proxy: string | null = 'http://a:1'
    const seen: Array<Record<string, unknown>> = []
    const f = createFetcher({
      proxyUrl: () => proxy,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init as unknown as Record<string, unknown>)
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/1')
    expect(last(proxyAgents).url).toBe('http://a:1')
    proxy = ' direct '
    await f.fetchPage('https://a.com/2')
    expect(last(seen).dispatcher).toBeUndefined()
    expect(pick(proxyAgents, 0).closed).toBe(true)
  })
  it('A 活着 → B 坏 → 换回 A：坏地址不污染缓存，仍按 A 重建 dispatcher 而不是静默直连', async () => {
    let proxy = 'http://a:1'
    const seen: Array<Record<string, unknown>> = []
    const f = createFetcher({
      proxyUrl: () => proxy,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init as unknown as Record<string, unknown>)
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/1')
    proxy = 'ftp://127.0.0.1:21'
    await expect(f.fetchPage('https://a.com/2')).rejects.toMatchObject({ name: 'FetchError' })
    proxy = 'http://a:1'
    await f.fetchPage('https://a.com/3')
    expect(last(seen).dispatcher).toBeDefined()
    expect(last(proxyAgents).url).toBe('http://a:1')
    expect(last(proxyAgents).closed).toBe(false)
  })
  // Node fetch 默认不带 User-Agent——按 UA 过滤的站点会直接 403，所以缺省带浏览器那套头
  it('缺省带浏览器 UA/Accept 头；调用方声明的同名头优先', async () => {
    let seen: Record<string, unknown> | undefined
    const f = createFetcher({
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init as unknown as Record<string, unknown>
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/x')
    const headers = seen?.headers as Record<string, string>
    expect(headers['User-Agent']).toContain('Mozilla/5.0')
    await f.fetchPage('https://a.com/x', { headers: { 'User-Agent': 'MyBot/1.0' } })
    const headers2 = (seen as { headers: Record<string, string> }).headers
    expect(headers2['User-Agent']).toBe('MyBot/1.0')
  })

  it('源声明**小写** user-agent 同样覆盖缺省 UA（头名不敏感；两键并存会合成畸形头）', async () => {
    // 裸 {...DEFAULT_HEADERS, ...init} 会让 User-Agent 与 user-agent 并存，undici 把它们并成一条
    // `"默认, 源"`——源声明的 UA 就此失效，比覆盖更坏。
    let seen: Record<string, unknown> | undefined
    const f = createFetcher({
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init as unknown as Record<string, unknown>
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/x', { headers: { 'user-agent': 'SrcBot/1.0' } })
    const headers = (seen as { headers: Record<string, string> }).headers
    expect(headers['user-agent']).toBe('SrcBot/1.0')
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === 'user-agent')).toHaveLength(1)
  })

  it('书源写死的 Content-Length 在出站前剥离（undici 按实测 body 重算；长度不符直接 fetch failed）', async () => {
    let seen: Record<string, unknown> | undefined
    const f = createFetcher({
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init as unknown as Record<string, unknown>
        return new Response('ok', { status: 200 })
      },
    })
    await f.fetchPage('https://a.com/x', {
      method: 'POST',
      body: '{"keywords":"书"}',
      headers: { 'Content-Length': '33', 'content-length': '33', 'X-A': '1' },
    })
    const headers = (seen as { headers: Record<string, string> }).headers
    // 大小写不敏感：两种拼写都不许活到出站（undici 只看 Content-Length 的大小写归一值）
    expect(Object.keys(headers).filter((k) => k.toLowerCase() === 'content-length')).toHaveLength(0)
    expect(headers['X-A']).toBe('1')
  })

  it('effectiveUserAgent 认小写声明（它的承诺是「我们真发出去的那条」）', () => {
    const src = (header: Record<string, string>) => ({ rules: { header }, auth: undefined }) as unknown as NovelSource
    expect(effectiveUserAgent(src({ 'user-agent': 'SrcBot/1.0' }))).toBe('SrcBot/1.0')
    expect(effectiveUserAgent(src({}))).toContain('Mozilla/5.0')
  })
})

describe('decodeBody 解码链', () => {
  const page = (buf: Buffer, contentType?: string) => ({
    raw: buf,
    finalUrl: 'https://a.com',
    contentType,
    charset: contentType?.match(/charset=([^;\s]+)/i)?.[1]?.toLowerCase(),
    status: 200,
    setCookie: [],
  })
  const gbkHello = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]) // iconv gbk「你好」

  it('① Content-Type charset=gbk 生效', () => {
    expect(decodeBody(page(gbkHello, 'text/html; charset=GBK'))).toBe('你好')
  })
  it('② meta charset 嗅探生效（无 Content-Type）', () => {
    const html = Buffer.concat([
      Buffer.from('<html><head><meta charset="gbk"></head><body>'),
      gbkHello,
      Buffer.from('</body></html>'),
    ])
    expect(decodeBody(page(html))).toContain('你好')
  })
  it('③ 兜底 UTF-8', () => {
    expect(decodeBody(page(Buffer.from('普通文本'), undefined))).toBe('普通文本')
  })
  it('声明不存在的 charset → DecodeError，不拿乱码冒充', () => {
    expect(() => decodeBody(page(Buffer.from('x'), 'text/html; charset=not-a-charset'))).toThrow(DecodeError)
  })
  it('④ 声明 charset 覆盖（searchUrl 选项 charset 优先于 Content-Type/嗅探）', () => {
    expect(decodeBody(page(gbkHello, undefined), 'gbk')).toBe('你好')
    expect(decodeBody(page(gbkHello, 'text/html; charset=utf-8'), 'gbk')).toBe('你好') // 覆盖错误的头
  })
  it('replaced 页忽略调用方声明的 charset（loginCheckJs 的替换正文是 UTF-8）', () => {
    const replaced = { ...page(Buffer.from('替换正文', 'utf8')), charset: 'utf-8', replaced: true }
    expect(decodeBody(replaced, 'gbk')).toBe('替换正文')
  })
  it('空串 charset 声明按缺位处理（`charset=` 空值这一形态）', () => {
    // 声明缺位 → 嗅探链接管：meta charset=gbk 的页面照常解码
    const html = Buffer.concat([
      Buffer.from('<html><head><meta charset="gbk"></head><body>'),
      gbkHello,
      Buffer.from('</body></html>'),
    ])
    expect(decodeBody(page(html, undefined), '')).toContain('你好')
    expect(() => decodeBody(page(gbkHello, undefined), '')).not.toThrow()
  })
})

describe('headerOf', () => {
  const src = (over: Partial<NovelSource>): NovelSource => ({
    id: 'i',
    name: 'n',
    baseUrl: 'https://a.com',
    enabled: true,
    groups: [],
    type: 'text',
    raw: {},
    rules: {
      searchUrl: null,
      exploreUrl: null,
      probeKeyword: null,
      bookUrlPattern: null,
      ruleBookList: null,
      ruleBookName: null,
      ruleAuthor: null,
      ruleBookUrl: null,
      ruleCoverUrl: null,
      ruleIntro: null,
      ruleLastChapter: null,
      ruleKind: null,
      ruleWordCount: null,
      ruleTocUrl: null,
      ruleChapterList: null,
      ruleChapterName: null,
      ruleChapterUrl: null,
      ruleDetailName: null,
      ruleDetailAuthor: null,
      ruleDetailCoverUrl: null,
      ruleDetailIntro: null,
      ruleDetailLastChapter: null,
      ruleDetailKind: null,
      ruleDetailWordCount: null,
      ruleDetailInit: null,
      ruleExploreUrl: null,
      ruleExploreKinds: [],
      ruleExploreList: null,
      ruleExploreName: null,
      ruleExploreAuthor: null,
      ruleExploreBookUrl: null,
      ruleExploreCoverUrl: null,
      ruleExploreIntro: null,
      ruleExploreKind: null,
      ruleExploreLastChapter: null,
      ruleExploreWordCount: null,
      ruleContent: 'x',
      nextTocUrl: null,
      nextPageUrl: null,
      header: null,
      loginUrl: null,
      jsLib: null,
      headerRule: null,
    },
    status: 'unverified',
    importedAt: 0,
    ...over,
  })
  it('auth.cookies 拼成 Cookie 头', () => {
    const h = headerOf(src({ auth: { cookies: { a: '1', b: '2' } } }))
    expect(h.Cookie).toBe('a=1; b=2')
  })
  it('静态 header 的 Cookie 与 auth 并存，auth 在后占优', () => {
    const s = src({
      rules: { ...src({}).rules, header: { Cookie: 'a=0; c=9', Referer: 'https://r' } },
      auth: { cookies: { a: '1' } },
    })
    const h = headerOf(s)
    expect(h.Cookie).toBe('c=9; a=1')
    expect(h.Referer).toBe('https://r')
  })
})

describe('调用方取消（FetchInit.signal）', () => {
  it('已取消的调用一个请求都不发', async () => {
    let calls = 0
    const f = createFetcher({
      fetchImpl: fakeFetch(() => {
        calls++
        return { body: 'x' }
      }),
    })
    const ctrl = new AbortController()
    ctrl.abort(new Error('不要了'))
    await expect(f.fetchPage('https://a.test/x', { signal: ctrl.signal })).rejects.toThrow('不要了')
    expect(calls, '取消后仍发了请求').toBe(0)
  })

  it('在途中止：抛 signal.reason，不伪装成超时', async () => {
    const ctrl = new AbortController()
    const f = createFetcher({
      fetchImpl: (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        }),
    })
    const pending = f.fetchPage('https://a.test/slow', { signal: ctrl.signal })
    ctrl.abort(new Error('用户取消'))
    await expect(pending).rejects.toThrow('用户取消')
  })
})

describe('maxBytes option', () => {
  it('声明长度超限：取消流并抛 FetchError（不把超大响应读进内存）', async () => {
    const f = createFetcher({
      fetchImpl: fakeFetch(() => ({ body: 'x'.repeat(100), headers: { 'content-length': '100' } })),
    })
    await expect(f.fetchPage('https://a.test/x', { maxBytes: 10 })).rejects.toThrow(/大小上限/)
  })

  it('未声明长度：边读边计，越限即取消并抛 FetchError', async () => {
    const f = createFetcher({
      fetchImpl: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(60))
              controller.enqueue(new Uint8Array(60))
              controller.close()
            },
          }),
          { status: 200 },
        ),
    })
    await expect(f.fetchPage('https://a.test/x', { maxBytes: 100 })).rejects.toThrow(/大小上限/)
  })

  it('上限内正常返回全部字节；不传上限仍走原路径', async () => {
    const f = createFetcher({ fetchImpl: fakeFetch(() => ({ body: 'x'.repeat(10) })) })
    expect((await f.fetchPage('https://a.test/x', { maxBytes: 10 })).raw).toHaveLength(10)
    expect((await f.fetchPage('https://a.test/x')).raw).toHaveLength(10)
  })

  it('超大小上限是本地判据：不带 status，重试判据不会把同一份超大响应重打一遍', async () => {
    // 声明 content-length 的分支
    let declaredCalls = 0
    const declared = createFetcher({
      fetchImpl: fakeFetch(() => {
        declaredCalls++
        return { body: 'x'.repeat(100), headers: { 'content-length': '100' } }
      }),
    })
    const declaredErr = await declared.fetchPage('https://a.test/x', { maxBytes: 10, retry: 2 }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(declaredErr, '超限必须抛错').toBeInstanceOf(FetchError)
    // 拿到的是 200 响应：带上 status 会落进「拿到响应但状态码不成功」那条重试判据
    expect((declaredErr as FetchError).status, '本地判据不带 HTTP status').toBeUndefined()
    expect(declaredCalls, '不是 HTTP 非 2xx，不该重试').toBe(1)

    // 未声明长度、边读边计的分支：同一个错误形状（同一处判据，两行都不带 status）
    let streamedCalls = 0
    const streamed = createFetcher({
      fetchImpl: async () => {
        streamedCalls++
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(60))
              controller.enqueue(new Uint8Array(60))
              controller.close()
            },
          }),
          { status: 200 },
        )
      },
    })
    const streamedErr = await streamed.fetchPage('https://a.test/x', { maxBytes: 100, retry: 2 }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(streamedErr).toBeInstanceOf(FetchError)
    expect((streamedErr as FetchError).status).toBeUndefined()
    expect(streamedCalls).toBe(1)
  })
})

describe('source egress：重定向、跨站剥头与 retry 边界', () => {
  const source = (resolve: (host: string) => Promise<string[]> = async () => ['8.8.8.8']) => ({
    mode: 'source' as const,
    resolve,
  })

  it('302 到 127.0.0.1：第二跳在发出前被拒，计数只到首跳', async () => {
    const calls: string[] = []
    const f = createFetcher({
      egress: source(),
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        calls.push(url)
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1/' } })
      },
    })
    await expect(f.fetchPage('https://evil.example/start')).rejects.toBeInstanceOf(FetchError)
    expect(calls).toEqual(['https://evil.example/start'])
  })

  it('跨站 302 剥掉鉴权头与自定义头，保留 UA', async () => {
    const seen: Array<Record<string, string>> = []
    const f = createFetcher({
      egress: source(),
      fetchImpl: async (input, init) => {
        const url = requestUrlOf(input)
        seen.push((init?.headers ?? {}) as Record<string, string>)
        if (url === 'https://a.example/start') {
          return new Response(null, { status: 302, headers: { location: 'https://other.example/next' } })
        }
        return new Response('ok')
      },
    })
    await f.fetchPage('https://a.example/start', {
      headers: { Authorization: 'Bearer x', 'X-Custom': '1' },
    })
    const second = seen[1]
    expect(second).toBeDefined()
    expect(second?.Authorization).toBeUndefined()
    expect(second?.['X-Custom']).toBeUndefined()
    expect(second?.['User-Agent']).toContain('Mozilla')
  })

  it('同站 http→https 保留鉴权头（不误杀 WAF 跳转）', async () => {
    const seen: Array<Record<string, string>> = []
    const f = createFetcher({
      egress: source(),
      fetchImpl: async (input, init) => {
        const url = requestUrlOf(input)
        seen.push((init?.headers ?? {}) as Record<string, string>)
        if (url === 'http://a.example/start') {
          return new Response(null, { status: 302, headers: { location: 'https://a.example/next' } })
        }
        return new Response('ok')
      },
    })
    await f.fetchPage('http://a.example/start', { headers: { Authorization: 'Bearer x' } })
    expect(seen[1]?.Authorization).toBe('Bearer x')
  })

  it('301 POST→GET：丢 body 与长度/类型头', async () => {
    const seen: Array<{ method: string | undefined; body: string | undefined; headers: Record<string, string> }> = []
    const f = createFetcher({
      egress: source(),
      fetchImpl: async (input, init) => {
        const url = requestUrlOf(input)
        seen.push({
          method: init?.method,
          body: typeof init?.body === 'string' ? init.body : undefined,
          headers: (init?.headers ?? {}) as Record<string, string>,
        })
        if (url === 'https://a.example/start') {
          return new Response(null, { status: 301, headers: { location: 'https://a.example/next' } })
        }
        return new Response('ok')
      },
    })
    await f.fetchPage('https://a.example/start', {
      method: 'POST',
      body: 'a=1',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    })
    expect(seen[1]?.method).toBe('GET')
    expect(seen[1]?.body).toBeUndefined()
    expect(seen[1]?.headers['Content-Type']).toBeUndefined()
    expect(seen[1]?.headers['content-length']).toBeUndefined()
  })

  it('重定向超过 5 跳即失败', async () => {
    let calls = 0
    const f = createFetcher({
      egress: source(),
      fetchImpl: async () => {
        calls += 1
        return new Response(null, { status: 302, headers: { location: `https://a.example/${calls}` } })
      },
    })
    await expect(f.fetchPage('https://a.example/0')).rejects.toThrow(/重定向超过 5 跳/)
    expect(calls).toBe(6)
  })

  it('降级后的 GET 不重放原始 POST', async () => {
    const methods: Array<string | undefined> = []
    const f = createFetcher({
      egress: source(),
      fetchImpl: async (input, init) => {
        methods.push(init?.method)
        const url = requestUrlOf(input)
        if (url === 'https://a.example/start') {
          return new Response(null, { status: 302, headers: { location: 'https://a.example/next' } })
        }
        return new Response('busy', { status: 503 })
      },
    })
    await expect(
      f.fetchPage('https://a.example/start', { method: 'POST', body: 'a=1', retry: 1 }),
    ).rejects.toBeInstanceOf(FetchError)
    expect(methods).toEqual(['POST', 'GET', 'GET'])
  })

  it('fetchPage 缺 egress 策略即拒绝（不静默 trusted）', async () => {
    const f = createFetcherRaw({ fetchImpl: async () => new Response('ok') })
    await expect(f.fetchPage('https://a.example/')).rejects.toThrow(/缺少 egress 策略/)
  })
})

describe('headersFor：头作用域按 eTLD+1 + 降级收窄', () => {
  /** 生产侧已把「静态头 + 作用域」拆成 `headerOf` / `scopedHeaders` 两步，测试按同一口径组合。 */
  const headersFor = (
    source: Parameters<typeof headerOf>[0] & { baseUrl: string; extraSites?: ReadonlySet<string> },
    url: string,
  ): Record<string, string> => scopedHeaders(headerOf(source), source, url)
  const src = {
    baseUrl: 'https://qidian.com',
    extraSites: new Set(['cdn.example']),
    rules: { header: { Authorization: 'Bearer x', 'User-Agent': 'UA-x' } },
  }
  it('同站（含子域）保留全量头', () => {
    expect(headersFor(src, 'https://m.qidian.com/x').Authorization).toBe('Bearer x')
  })
  it('跨站只留安全缺省，保留 UA', () => {
    const h = headersFor(src, 'https://evil.example/x')
    expect(h.Authorization).toBeUndefined()
    expect(h['User-Agent']).toBe('UA-x')
  })
  it('声明过的额外站点保留全量头', () => {
    expect(headersFor(src, 'https://cdn.example/x').Authorization).toBe('Bearer x')
  })
  it('https→http 只剥敏感头', () => {
    const h = headersFor(src, 'http://qidian.com/x')
    expect(h.Authorization).toBeUndefined()
    expect(h['User-Agent']).toBe('UA-x')
  })
})
