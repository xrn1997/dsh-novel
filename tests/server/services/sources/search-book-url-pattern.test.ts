import { describe, expect, it } from 'vitest'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { FetchError } from '@dsh-novel/server/services/http/errors.js'
import { assembleRequest } from '@dsh-novel/server/services/http/request.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { fetchSearchPage } from '@dsh-novel/server/services/sources/search-face.js'
import { fetchSourceText } from '@dsh-novel/server/services/sources/source-request.js'
import { probeSource } from '@dsh-novel/server/services/sources/probe.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { PageCache } from '@dsh-novel/server/services/cache/cache.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { fakeSourceRequest } from './fake-source-request.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must, pick } from '../../../support/fixture.js'
import { requestBodyOf, requestUrlOf } from '../../../support/fetch-input.js'

/**
 * bookUrlPattern 嗅探（命中 pattern 即按详情页
 * 解析并 return、列表为空且**未声明 pattern** 时回落详情、info 形态取字段与定
 * URL）。pattern 判定是**整串**匹配——JS 侧必须锚定，不能裸 `RegExp.test`。
 */

const BASE = 'https://s.com'
const LIST_BODY =
  '<html><body><div class="b"><a href="/book/1/">斗罗</a></div>' +
  '<div class="b"><a href="/book/2/">凡人</a></div></body></html>'
const DETAIL_BODY =
  '<html><body><h1 id="bt">剑来</h1><div id="au">烽火戏诸侯</div>' +
  '<div id="intro">简介</div><a id="cv" href="/img/jl.jpg">封面</a><a id="cc" href="/c/9.html">第9章 山前</a></body></html>'

function src(over: Record<string, unknown> = {}): NovelSource {
  const raw = {
    bookSourceName: 'S',
    bookSourceUrl: BASE,
    searchUrl: `${BASE}/search?q={{key}}`,
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleDetailName: '@css:#bt@text',
    ruleDetailAuthor: '@css:#au@text',
    ruleDetailCoverUrl: '@css:#cv@href',
    ruleDetailIntro: '@css:#intro@text',
    ruleDetailLastChapter: '@css:#cc@text',
    ruleContent: '@css:#content@textNodes',
    ...over,
  }
  const n = normalizeSource(raw)
  return { id: 'i', status: 'unverified', importedAt: 0, ...must(n.source, 'n 归一化后的 source') }
}

const htmlPage = (text: string, finalUrl?: string): Response =>
  finalUrl === undefined
    ? new Response(text, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    : ({
        ok: true,
        status: 200,
        url: finalUrl,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        arrayBuffer: async () => new TextEncoder().encode(text).buffer,
      } as unknown as Response)

async function captureWarn(run: () => Promise<void>): Promise<string[]> {
  const warns: string[] = []
  const orig = console.warn
  console.warn = (...a: unknown[]): void => {
    warns.push(a.join(' '))
  }
  try {
    await run()
  } finally {
    console.warn = orig
  }
  return warns
}

describe('fetchSearchPage 的 bookUrlPattern 判定', () => {
  it('落地地址整串命中 pattern → info 形态（via pattern），列表规则不参与（命中即 return）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        bookUrlPattern: 'https://s\\.com/book/\\d+/',
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.via).toBe('pattern')
    expect(r.body).toBe(DETAIL_BODY)
  })
  it('bookUrlPattern 的版首 Java 行内标志经唯一构造口归一化（(?i) 放宽大小写、仍按整串匹配）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        bookUrlPattern: '(?i)HTTPS://S\\.COM/BOOK/\\d+/',
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.via).toBe('pattern')
  })
  it('「列表规则不参与」含错误路径：列表规则会炸也不许挡详情嗅探（嗅探判抢在列表求值之前）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        bookUrlPattern: 'https://s\\.com/book/\\d+/',
        ruleBookList: 'a||b&&c', // 混用算符：解析期抛 UnsupportedRuleError——求值即炸
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.via).toBe('pattern')
  })
  it('部分命中不算命中（pattern 是整串匹配；缺尾锚不许当成详情页）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(LIST_BODY) })
    const r = await fetchSearchPage(src({ bookUrlPattern: 'https://s\\.com/search' }), '书', fakeSourceRequest(f))
    expect(r.ok && r.shape).toBe('list')
    if (!r.ok || r.shape !== 'list') return
    expect(r.contexts).toHaveLength(2)
  })
  it('命中判定用**落地地址**（重定向后的 res.url）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => htmlPage(DETAIL_BODY, `${BASE}/book/123/`),
    })
    const r = await fetchSearchPage(src({ bookUrlPattern: 'https://s\\.com/book/\\d+/' }), '书', fakeSourceRequest(f))
    expect(r.ok && r.shape).toBe('info')
  })
  it('列表 0 条 + 无 pattern → info 回落（via empty-list，空列表才回落）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => htmlPage('<html><body>无结果</body></html>'),
    })
    const r = await fetchSearchPage(src(), '书', fakeSourceRequest(f))
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.via).toBe('empty-list')
  })
  it('列表 0 条 + pattern 未命中 → 仍 0 条，不再回落详情页（回落只守在「未声明 pattern」那一侧）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => htmlPage('<html><body>无结果</body></html>'),
    })
    const r = await fetchSearchPage(src({ bookUrlPattern: 'https://s\\.com/x/\\d+' }), '书', fakeSourceRequest(f))
    expect(r.ok && r.shape).toBe('list')
    if (!r.ok || r.shape !== 'list') return
    expect(r.contexts).toEqual([])
  })
  it('缺 ruleBookList 不再是 RuleMissing（空规则得空列表 → 详情回落）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        ruleBookList: undefined,
        bookUrlPattern: undefined,
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('info')
  })
  it('缺 ruleBookList 且 pattern 未命中 → 也不是 RuleMissing：list 形态 0 条', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        ruleBookList: undefined,
        bookUrlPattern: 'https://x\\.y/z',
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('list')
    if (!r.ok || r.shape !== 'list') return
    expect(r.contexts).toEqual([])
  })
  it('未声明 ruleBookInfo.name（平铺方言）→ 不开详情形态：嗅探命中也只 0 条，不拿搜索规则造假书目', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/book/123/`,
        bookUrlPattern: 'https://s\\.com/book/\\d+/',
        ruleDetailName: undefined,
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('list')
    if (!r.ok || r.shape !== 'list') return
    expect(r.contexts).toEqual([])
  })
  it('pattern 不是合法正则 → warn 点名 + 按未声明处理（列表照旧，不静默也不炸搜索）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(LIST_BODY) })
    const warns = await captureWarn(async () => {
      const r = await fetchSearchPage(src({ bookUrlPattern: '([unclosed' }), '书', fakeSourceRequest(f))
      expect(r.ok && r.shape).toBe('list')
    })
    expect(warns.join('\n')).toMatch(/bookUrlPattern/)
  })
  it('info 的 bookUrl：未重定向 = 代入后的模板**含 `,{option}`**（ruleUrl 照样拼进去）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await fetchSearchPage(
      src({
        searchUrl: `${BASE}/search?q={{key}},{"method":"POST","body":"s=1"}`,
        bookUrlPattern: 'https://s\\.com/search\\?q=.+',
      }),
      '书',
      fakeSourceRequest(f),
    )
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.bookUrl).toBe(`${BASE}/search?q=%E4%B9%A6,{"method":"POST","body":"s=1"}`)
  })
  it.each([
    { options: '{"body":"q={{key}}","method":"POST"}', body: 'q=book' },
    { options: "{ 'body': 'q={{key}}', 'method': 'POST' }", body: 'q=book' },
    { options: '{"body":{"q":"{{key}}"}, "method":"POST"}', body: '{"q":"book"}' },
  ])('重访的请求内容等价时保留原书地址的键序、空白和引号（$options）', async ({ options, body }) => {
    const source = src({ searchUrl: `/search,${options}` })
    const bodies: string[] = []
    const request = fakeSourceRequest(
      createFetcher({
        egress: TRUSTED_EGRESS,
        fetchImpl: async (_input, init) => {
          bodies.push(requestBodyOf(init))
          return htmlPage(DETAIL_BODY)
        },
      }),
    )
    const result = await fetchSearchPage(source, 'book', request)
    if (!result.ok || result.shape !== 'info') throw new Error('搜索应直接返回详情')
    expect(result.bookUrl).toBe(`${BASE}/search,${options.replace('{{key}}', 'book')}`)
    await fetchSourceText(request, source, result.bookUrl)
    expect(bodies).toEqual([body, body])
  })

  it.each([
    { label: '直接响应', hook: false, redirect: false },
    { label: '钩子改址后原地响应', hook: true, redirect: false },
    { label: '钩子改址后再 302', hook: true, redirect: true },
  ])('搜索即详情 · $label，重访保留请求语义且每次出站只运行一次钩子', async ({ hook, redirect }) => {
    const js = 'var t = java.ajax("https://s.com/ticket"); java.headerMap.put("X-Ticket", t); java.url + "?t=" + t'
    const option = { method: 'POST', body: 'q={{key}}', ...(hook ? { js } : {}) }
    const source = src({ searchUrl: `/search,${JSON.stringify(option)}` })
    const visits: Array<{ url: string; method: string; body: string; ticket: string | null }> = []
    let issued = 0
    const request = fakeSourceRequest(
      createFetcher({
        egress: TRUSTED_EGRESS,
        fetchImpl: async (input, init) => {
          const url = requestUrlOf(input)
          if (url === `${BASE}/ticket`) return htmlPage(`private-${++issued}`)
          visits.push({
            url,
            method: init?.method ?? 'GET',
            body: requestBodyOf(init),
            ticket: new Headers(init?.headers).get('X-Ticket'),
          })
          if (redirect && url.startsWith(`${BASE}/search`)) {
            return new Response(null, { status: 302, headers: { Location: '/book/123/' } })
          }
          return htmlPage(DETAIL_BODY)
        },
      }),
    )
    const result = await fetchSearchPage(source, 'book', request)
    if (!result.ok || result.shape !== 'info') throw new Error('搜索应直接返回详情')
    expect(await fetchSourceText(request, source, result.bookUrl)).toBe(DETAIL_BODY)
    const post = (n: number) => ({
      url: hook ? `${BASE}/search?t=private-${n}` : `${BASE}/search`,
      method: 'POST',
      body: 'q=book',
      ticket: hook ? `private-${n}` : null,
    })
    const get = { url: `${BASE}/book/123/`, method: 'GET', body: '', ticket: null }
    expect(visits).toEqual(redirect ? [post(1), { ...get, ticket: 'private-1' }, get] : [post(1), post(2)])
    expect(issued).toBe(hook ? (redirect ? 1 : 2) : 0)
    expect(result.bookUrl).not.toContain('private-')
  })

  it.each([
    { label: '原响应', loginCheckJs: '', expected: DETAIL_BODY },
    {
      label: 'loginCheckJs 替换响应',
      loginCheckJs: 'return { __host: "response", __data: { body: "checked" } }',
      expected: 'checked',
    },
  ])('POST 的 302 跳回同一地址（$label）仍以 GET 重访，不重复提交正文', async ({ loginCheckJs, expected }) => {
    const methods: string[] = []
    const request = fakeSourceRequest(
      createFetcher({
        egress: TRUSTED_EGRESS,
        fetchImpl: async (_input, init) => {
          const method = init?.method ?? 'GET'
          methods.push(method)
          return method === 'POST'
            ? new Response(null, { status: 302, headers: { Location: '/search' } })
            : htmlPage(DETAIL_BODY)
        },
      }),
    )
    const source = src({ searchUrl: '/search,{"method":"POST","body":"q={{key}}"}', loginCheckJs })
    const result = await fetchSearchPage(source, 'book', request)
    if (!result.ok || result.shape !== 'info') throw new Error('搜索应直接返回详情')
    expect(result.body).toBe(expected)
    expect(await fetchSourceText(request, source, result.bookUrl)).toBe(expected)
    expect(methods).toEqual(['POST', 'GET', 'GET'])
  })

  it('info 的 bookUrl：重定向 = 落地地址（重定向后不回头拼模板）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => htmlPage(DETAIL_BODY, `${BASE}/book/123/`),
    })
    const r = await fetchSearchPage(src({ bookUrlPattern: 'https://s\\.com/book/\\d+/' }), '书', fakeSourceRequest(f))
    expect(r.ok && r.shape).toBe('info')
    if (!r.ok || r.shape !== 'info') return
    expect(r.bookUrl).toBe(`${BASE}/book/123/`)
  })

  it.each([307, 308])('POST 经 %i 跳回原址，重访仍携带书号', async (status) => {
    const visits: Array<[string, string]> = []
    const request = fakeSourceRequest(
      createFetcher({
        egress: TRUSTED_EGRESS,
        fetchImpl: async (_input, init) => {
          visits.push([init?.method ?? 'GET', requestBodyOf(init)])
          return visits.length === 1
            ? new Response(null, { status, headers: { Location: '/search' } })
            : htmlPage(DETAIL_BODY)
        },
      }),
    )
    const source = src({ searchUrl: '/search,{"method":"POST","body":"id={{key}}"}' })
    const result = await fetchSearchPage(source, '42', request)
    if (!result.ok || result.shape !== 'info') throw new Error('搜索应直接返回详情')
    await fetchSourceText(request, source, result.bookUrl)
    expect(visits).toEqual([
      ['POST', 'id=42'],
      ['POST', 'id=42'],
      ['POST', 'id=42'],
    ])
  })
})

describe('探针的 info 形态（与聚合搜索同一详情实现）', () => {
  it.each(['@js:[]', '@css:.b'])(
    '钩子改址后收到 503，%s 的抓取错误和探针回执都不泄露临时票据',
    async (ruleBookList) => {
      const js = 'java.url + "?t=" + java.ajax("https://s.com/ticket")'
      const source = src({ searchUrl: `/search,${JSON.stringify({ js })}`, ruleBookList })
      const request = fakeSourceRequest(
        createFetcher({
          egress: TRUSTED_EGRESS,
          fetchImpl: async (input) => {
            const url = requestUrlOf(input)
            if (url === `${BASE}/ticket`) return htmlPage('private-ticket')
            if (url !== `${BASE}/search?t=private-ticket`) throw new Error('钩子没有改址')
            return new Response('unavailable', { status: 503 })
          },
        }),
      )
      const error = await fetchSearchPage(source, '书', request).catch((e: unknown) => e)
      if (!(error instanceof FetchError)) throw new Error('应返回抓取错误')
      expect(error.status).toBe(503)
      expect(error.message).not.toContain('private-ticket')
      expect(error.url).not.toContain('private-ticket')
      const plan = assembleRequest(`/search,${JSON.stringify({ js })}`, {}, BASE)
      const readError = await request.fetchPage(source, plan).catch((e: unknown) => e)
      if (!(readError instanceof FetchError)) throw new Error('读面应返回抓取错误')
      expect(readError.status).toBe(503)
      expect(readError.message).not.toContain('private-ticket')
      expect(readError.url).not.toContain('private-ticket')
      const probe = await probeSource(source, request)
      expect(probe.error?.code).toBe('FetchError')
      expect(probe.error?.message).toContain('503')
      expect(probe.error?.message).not.toContain('private-ticket')
    },
  )

  it('嗅探命中 → 书名按 ruleDetailName 判，源 verified', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await probeSource(
      src({
        searchUrl: `${BASE}/book/123/`,
        bookUrlPattern: 'https://s\\.com/book/\\d+/',
      }),
      fakeSourceRequest(f),
    )
    expect(r).toMatchObject({ ok: true, itemCount: 1, firstTitle: '剑来' })
  })
  it('空列表回落出的 info **不算 verified**：那是「这个词零命中」，照旧换词重试到判坏', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => htmlPage(DETAIL_BODY) })
    const r = await probeSource(
      src({
        searchUrl: `${BASE}/book/123/`,
        ruleBookList: undefined,
      }),
      fakeSourceRequest(f),
    )
    expect(r.ok).toBe(false)
    expect(r.error?.message).toMatch(/0 命中/)
  })
  it('JS ruleBookList + HTTP 503 且落地 URL 命中 bookUrlPattern → 仍抛 FetchError（不误走详情抽取报 RuleEvalError）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () =>
        ({
          ok: false,
          status: 503,
          url: `${BASE}/book/123/`,
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          arrayBuffer: async () => new TextEncoder().encode('<html><body>503</body></html>').buffer,
        }) as unknown as Response,
    })
    await expect(
      fetchSearchPage(
        src({
          searchUrl: `${BASE}/book/123/`,
          bookUrlPattern: 'https://s\\.com/book/\\d+/',
          ruleBookList: '@js:[]',
        }),
        '书',
        fakeSourceRequest(f),
      ),
    ).rejects.toMatchObject({ name: 'FetchError', status: 503 })
  })
})

// ── 门面级：info 形态怎么变成一条书目 ────────────────────────────────

async function makeSvc(
  raw: Record<string, unknown>,
  respond: (url: string) => Response | null = () => null,
): Promise<{ svc: ReadingService; id: string }> {
  const dir = await makeTempDir('novel-rd-')
  const registry = trackService(await SourceRegistry.load(dir))
  const shelf = trackService(await Shelf.load(dir))
  const impl = async (input: RequestInfo | URL): Promise<Response> => {
    const url = requestUrlOf(input)
    const body = /\/search|\/book\/123/.test(url) ? DETAIL_BODY : LIST_BODY
    return respond(url) ?? htmlPage(body)
  }
  const jar = new CookieJar()
  const svc = trackService(
    await ReadingService.from({
      registry,
      shelf,
      cache: new PageCache(dir),
      fetcher: createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: impl, cookieJar: jar }),
      cookieJar: jar,
    }),
  )
  await svc.sources.importOne(raw)
  return { svc, id: pick(registry.list(), 0).id }
}

const PATTERN_SRC = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/book/123/`,
  bookUrlPattern: 'https://s\\.com/book/\\d+/',
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleBookUrl: 'tag.a@href',
  ruleDetailName: '@css:#bt@text',
  ruleDetailAuthor: '@css:#au@text',
  ruleDetailCoverUrl: '@css:#cv@href',
  ruleDetailIntro: '@css:#intro@text',
  ruleDetailLastChapter: '@css:#cc@text',
  ruleContent: '@css:#content@textNodes',
}

describe('searchOne 的 info 形态命中（嗅探命中后按详情面组装一条书目）', () => {
  it('钩子改址后重访详情和目录，封面与目录相对链接均按实际落点解析', async () => {
    const detail = DETAIL_BODY.replace('/img/jl.jpg', 'cover.jpg').replace('/c/9.html', 'toc.html')
    const { svc, id } = await makeSvc(
      {
        ...PATTERN_SRC,
        searchUrl: '/search,' + JSON.stringify({ js: 'java.url.replace("/search", "/book/123/")' }),
        ruleTocUrl: '@css:#cc@href',
        ruleChapterList: '@css:.b',
        ruleChapterName: 'tag.a@text',
        ruleChapterUrl: 'tag.a@href',
      },
      (url) => {
        if (url === `${BASE}/book/123/`) return htmlPage(detail)
        if (url === `${BASE}/book/123/toc.html`) return htmlPage(LIST_BODY)
        throw new Error(`意外请求 ${url}`)
      },
    )
    const hit = pick(pick(await svc.search.search('书', { sourceIds: [id] }), 0).hits, 0)
    const bookUrl = must(hit.url, '书地址')
    expect(hit.coverUrl).toBe(`${BASE}/book/123/cover.jpg`)
    expect(await svc.reading.detail(id, bookUrl)).toMatchObject({
      coverUrl: hit.coverUrl,
      tocUrl: `${BASE}/book/123/toc.html`,
    })
    expect(await svc.reading.toc(id, bookUrl)).toHaveLength(2)
  })

  it('一条命中：字段走 ruleDetail*（不是搜索条目规则），封面按落地地址绝对化', async () => {
    const { svc, id } = await makeSvc(PATTERN_SRC)
    const groups = await svc.search.search('书', { sourceIds: [id] })
    const group = pick(groups, 0)
    expect(group.error).toBeUndefined()
    expect(group.hits).toHaveLength(1)
    const hit = pick(group.hits, 0)
    expect(hit.title).toBe('剑来')
    expect(hit.author).toBe('烽火戏诸侯')
    expect(hit.intro).toContain('简介')
    expect(hit.lastChapterName).toBe('第9章 山前')
    expect(hit.coverUrl).toBe(`${BASE}/img/jl.jpg`)
    expect(hit.url).toBe(`${BASE}/book/123/`)
  })
  it('未重定向 → 书地址带 `,{option}`（绝对化时保留选项段：POST 源的选项即身份）', async () => {
    const { svc, id } = await makeSvc({
      ...PATTERN_SRC,
      searchUrl: `${BASE}/book/123/?q={{key}},{"method":"POST","body":"s=1"}`,
      bookUrlPattern: 'https://s\\.com/book/\\d+/\\?q=.+',
    })
    const groups = await svc.search.search('书', { sourceIds: [id] })
    expect(pick(pick(groups, 0).hits, 0).url).toBe(`${BASE}/book/123/?q=%E4%B9%A6,{"method":"POST","body":"s=1"}`)
  })
  it('详情书名为空 → 0 命中（书名非空才收），不报错', async () => {
    const { svc, id } = await makeSvc({ ...PATTERN_SRC, ruleDetailName: '@css:#nosuch@text' })
    const groups = await svc.search.search('书', { sourceIds: [id] })
    expect(pick(groups, 0).error).toBeUndefined()
    expect(pick(groups, 0).hits).toEqual([])
  })
  it('重定向命中 → URL 用落地地址（搜索地址本身不是可重访的详情页）', async () => {
    const { svc, id } = await makeSvc({ ...PATTERN_SRC, searchUrl: `${BASE}/search?q={{key}}` }, (u) =>
      /\/search/.test(u) ? htmlPage(DETAIL_BODY, `${BASE}/book/123/`) : null,
    )
    const groups = await svc.search.search('书', { sourceIds: [id] })
    const group = pick(groups, 0)
    expect(group.hits).toHaveLength(1)
    expect(pick(group.hits, 0).title).toBe('剑来')
    expect(pick(group.hits, 0).url).toBe(`${BASE}/book/123/`)
  })
  it('回落遇上 init 零命中 → 0 命中而不是搜索错误（详情面取空就没有书目；把空结果升级成整源失败是回退）', async () => {
    const { svc, id } = await makeSvc({
      ...PATTERN_SRC,
      searchUrl: `${BASE}/search?q={{key}}`,
      bookUrlPattern: undefined,
      ruleBookList: '@css:.nosuch',
      ruleDetailInit: '@css:#no-such-node@html',
    })
    const groups = await svc.search.search('书', { sourceIds: [id] })
    expect(pick(groups, 0).error).toBeUndefined()
    expect(pick(groups, 0).hits).toEqual([])
  })
})
