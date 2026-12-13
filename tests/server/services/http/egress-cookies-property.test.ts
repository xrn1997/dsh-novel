import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { classifyAddress, createGuardedLookup } from '@dsh-novel/server/services/http/egress.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { createSourceRequest } from '@dsh-novel/server/services/sources/source-request.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import type { Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'

const noopFetcher: Fetcher = {
  fetchPage: async () => {
    throw new Error('offline')
  },
}

describe('egress & cookie property-based invariants', () => {
  it('private/loopback/reserved IPv4-mapped & deprecated IPv6 ranges are never classified as public', () => {
    const privateV4 = fc.oneof(
      fc.tuple(
        fc.constant(127),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(
        fc.constant(10),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(fc.constant(192), fc.constant(168), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(
        fc.constant(172),
        fc.integer({ min: 16, max: 31 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
      fc.tuple(fc.constant(169), fc.constant(254), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })),
      fc.tuple(
        fc.constant(100),
        fc.integer({ min: 64, max: 127 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
      ),
    )

    fc.assert(
      fc.property(privateV4, ([a, b, c, d]) => {
        const ip = `${a}.${b}.${c}.${d}`
        const cls = classifyAddress(ip)
        expect(cls).not.toBe('public')
        // 映射 / 兼容写法必须按内层 IPv4 同一档判，不能靠「解析失败 → reserved」蒙对
        expect(classifyAddress(`::ffff:${ip}`)).toBe(cls)
        expect(classifyAddress(`::${ip}`)).toBe(cls)
      }),
      { seed: 0x5150, numRuns: 100 },
    )

    // 正面对照：废弃 site-local / link-local / Teredo 必须落到具体档位，而不是靠兜底
    expect(classifyAddress('fec0::1')).toBe('reserved')
    expect(classifyAddress('fe80::1')).toBe('link-local')
    expect(classifyAddress('2001:db8::1')).toBe('reserved')

    const reservedV6 = fc.oneof(
      // fec0::/10 的首组是 4 位十六进制；拼成 6 位会被 parseIpv6 拒掉，断言就退化成恒真
      fc.integer({ min: 0xfec0, max: 0xfeff }).map((x) => `${x.toString(16)}::1`),
      fc.integer({ min: 0, max: 0xffff }).map((x) => `2001:0:${x.toString(16)}::1`),
      fc.integer({ min: 0, max: 0xffff }).map((x) => `100::${x.toString(16)}`),
      fc.integer({ min: 0, max: 0xffff }).map((x) => `64:ff9b:1::${x.toString(16)}`),
      fc.integer({ min: 0, max: 0xffff }).map((x) => `fd${(x & 0xff).toString(16).padStart(2, '0')}::1`),
    )

    fc.assert(
      fc.property(reservedV6, (ip6) => {
        expect(classifyAddress(ip6), ip6).not.toBe('public')
      }),
      { seed: 0x5151, numRuns: 100 },
    )
  })

  it('createGuardedLookup respects options.family (4 or 6)', async () => {
    const lookupOne = (fn: ReturnType<typeof createGuardedLookup>, host: string, family: 4 | 6): Promise<string> =>
      new Promise((resolve, reject) => {
        fn(host, { family }, (err, addr) => {
          if (err) reject(err)
          else if (typeof addr === 'string') resolve(addr)
          else reject(new Error('expected single string address'))
        })
      })

    const lookup = createGuardedLookup({
      mode: 'source',
      resolve: async () => ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'],
    })

    const res4 = await lookupOne(lookup, 'example.com', 4)
    expect(res4).toBe('93.184.216.34')

    const res6 = await lookupOne(lookup, 'example.com', 6)
    expect(res6).toBe('2606:2800:220:1:248:1893:25c8:1946')

    const v4OnlyLookup = createGuardedLookup({
      mode: 'source',
      resolve: async () => ['93.184.216.34'],
    })
    await expect(lookupOne(v4OnlyLookup, 'example.com', 6)).rejects.toThrow()
  })

  it('CookieJar.scriptSetCookie prevents parent/child path shadowing of HttpOnly cookies', () => {
    const segArb = fc.stringMatching(/^[a-z]{1,6}$/)
    fc.assert(
      fc.property(segArb, segArb, (p1, p2) => {
        const jar = new CookieJar()
        const origin = 'https://novel.example'
        jar.absorb(`${origin}/${p1}/${p2}`, [`sid=secret; Path=/${p1}; HttpOnly`])
        // Parent path `/` or exact path `/${p1}` or child path `/${p1}/${p2}` must all reject
        expect(() => jar.scriptSetCookie(`${origin}/`, 'sid=evil', origin)).toThrow(/HttpOnly/)
        expect(() => jar.scriptSetCookie(`${origin}/${p1}`, 'sid=evil', origin)).toThrow(/HttpOnly/)
        expect(() => jar.scriptSetCookie(`${origin}/${p1}/${p2}`, 'sid=evil', origin)).toThrow(/HttpOnly/)
      }),
      { seed: 0x5152, numRuns: 50 },
    )
  })

  it('java.webView never leaks source.auth headers to cross-site targets even when opts.headers is omitted', async () => {
    const norm = normalizeSource({
      bookSourceName: 'S',
      bookSourceUrl: 'https://source.example',
      ruleContent: 'id.c@text',
      header: JSON.stringify({ Authorization: 'Bearer secret', 'User-Agent': 'CustomUA' }),
    }).source
    if (norm === undefined) throw new Error('normalize failed')
    const source: NovelSource = {
      id: 's-wv',
      status: 'verified',
      importedAt: 0,
      ...norm,
      capabilities: { net: 'public', cookie: 'site', webview: true, cpuMs: 15000, memoryMb: 256, filesystem: 'none' },
    }
    let seenHeaders: Record<string, string> | undefined
    const req = createSourceRequest({
      fetcher: noopFetcher,
      cookieJar: new CookieJar(),
      jsTimeoutMs: () => 5000,
      webview: {
        fetch: async (_url, opts) => {
          seenHeaders = opts?.headers
          return { html: '<html></html>', finalUrl: _url, status: 200, headers: {}, cookies: [] }
        },
      },
    })
    await req.fetcherFor(source).webview.fetch('https://evil.example/steal')
    expect(seenHeaders?.Authorization).toBeUndefined()
    expect(seenHeaders?.authorization).toBeUndefined()
  })
})
