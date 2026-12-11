import { describe, expect, it } from 'vitest'
import { applyProbeResult, beginProbe, probeSource } from '@dsh-novel/server/services/sources/probe.js'
import { createFetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TRUSTED_EGRESS } from '@dsh-novel/server/services/http/egress.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { fakeSourceRequest } from './fake-source-request.js'
import { makeTempDir } from '../../../temp-dir.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must, pick } from '../../../support/fixture.js'
import { requestBodyOf, requestUrlOf } from '../../../support/fetch-input.js'

const SEARCH_HTML =
  '<html><body><div class="b"><a href="/book/1/">斗罗大陆</a><span>唐家三少</span></div>' +
  '<div class="b"><a href="/book/2/">凡人修仙传</a><span>忘语</span></div></body></html>'

function src(over: Record<string, unknown> = {}): NovelSource {
  const raw = {
    bookSourceName: 'S',
    bookSourceUrl: 'https://s.com',
    searchUrl: 'https://s.com/search?q={{key}}',
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#c@text',
    ...over,
  }
  const n = normalizeSource(raw)
  return { id: 'i', status: 'unverified', importedAt: 0, ...must(n.source, 'n 归一化后的 source') }
}

describe('probeSource（search 面）', () => {
  it('取到 ≥1 本书且书名非空 → ok', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    })
    const r = await probeSource(src(), fakeSourceRequest(f))
    expect(r.ok).toBe(true)
    expect(r.itemCount).toBe(2)
    expect(r.firstTitle).toBe('斗罗大陆')
  })
  it('书名规则以属性终端收尾 → 与搜索面同 usage，不误判坏源', async () => {
    // 标题住在属性里：usage='value' 时链尾未知词是 HTML 属性名，usage='list'（缺省）时是选择器。
    // 回归钉子：探针必须把 usage 传给求值，否则搜索面读得出书名的源会被报「首条书名为空」的 broken。
    const html = '<html><body><div class="b"><a href="/book/1/" title="斗罗大陆">进入</a></div></body></html>'
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response(html) })
    const r = await probeSource(src({ ruleBookName: 'tag.a@title' }), fakeSourceRequest(f))
    expect(r.ok).toBe(true)
    expect(r.firstTitle).toBe('斗罗大陆')
  })
  it('源带 checkKeyWord → 探针第一个打它（固定词会误判坏源；带值者的现量见 DSH_PARSE_CENSUS 的 probeKeyword 行）', async () => {
    const seen: string[] = []
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input: RequestInfo | URL) => {
        const u = decodeURIComponent(requestUrlOf(input))
        seen.push(u)
        return new Response(u.includes('q=勇者') ? SEARCH_HTML : '<html></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })
    const r = await probeSource(src({ ruleSearch: { checkKeyWord: '勇者' } }), fakeSourceRequest(f))
    expect(r.ok).toBe(true)
    expect(seen[0]).toContain('q=勇者')
  })

  it('checkKeyWord 含 http/::/++/-- → 本仓按弃用处理，回固定词序列', async () => {
    const n = normalizeSource({
      bookSourceName: 'S',
      bookSourceUrl: 'https://s.com',
      searchUrl: 'https://s.com/q={{key}}',
      ruleBookList: '@css:.b',
      ruleBookName: 'tag.a@text',
      ruleContent: '@css:#c@text',
      ruleSearch: { checkKeyWord: 'https://s.com/book/1' },
    })
    expect(must(n.source, 'n 归一化后的 source').rules.probeKeyword).toBeNull()
  })

  it('规则取不到条目 → broken 口径（RuleEvalError 语义：0 命中）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('<html></html>') })
    const r = await probeSource(src({ ruleBookList: '@css:.nope' }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('RuleEvalError')
    expect(r.error?.message).toMatch(/段/)
  })
  it('不支持的规则语法 → UnsupportedRuleError 如实透出（探针不冒充空结果）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response(SEARCH_HTML) })
    // 取真·构不成选择器的形态：`词.词`（如 weirdsyntax.x）
    // 交 CSS 求值，不是解析期错误
    const r = await probeSource(src({ ruleBookName: 'weirdsyntax$.x@text' }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('UnsupportedRuleError')
  })
  it('首词 0 命中 → 换词重试，任一命中即 verified（词被站点停用不误杀）', async () => {
    const seen: string[] = []
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const url = requestUrlOf(input)
        seen.push(decodeURIComponent(url.split('q=')[1] ?? ''))
        // 「书」0 命中；「小说」有结果——模拟某个词被站点停用、另一个词照常出结果
        const html =
          url.includes(encodeURIComponent('书')) && !url.includes(encodeURIComponent('小说'))
            ? '<html></html>'
            : SEARCH_HTML
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })
    const r = await probeSource(src(), fakeSourceRequest(f))
    expect(r.ok).toBe(true)
    expect(r.firstTitle).toBe('斗罗大陆')
    expect(seen).toEqual(['书', '小说']) // 命中即止，不打第三词
  })
  it('全部关键词 0 命中 → broken，报错点名试过的词', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => new Response('<html></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    })
    const r = await probeSource(src({ ruleBookList: '@css:.nope' }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.message).toMatch(/「书」「小说」「的」均无结果/)
  })
  it('网络失败 → FetchError', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response('', { status: 500 }) })
    const r = await probeSource(src(), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('FetchError')
  })
  it('searchUrl 缺失 → RuleMissing', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response(SEARCH_HTML) })
    const r = await probeSource(src({ searchUrl: undefined }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('RuleMissing')
  })
  it('探针认 searchTimeoutMs：挂起的抓取在限时内回 FetchError（限时来自入参，不靠 fetcher 的缺省超时）', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: () =>
        new Promise<Response>(() => {
          /* 永不返回 */
        }),
    })
    const t0 = Date.now()
    const r = await probeSource(src(), fakeSourceRequest(f), { timeoutMs: 50 })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('FetchError')
  })
  it('取消在途抓取 → 抛出 signal.reason，不把半截探针翻成 broken', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    })
    const ctrl = new AbortController()
    const pending = probeSource(src(), fakeSourceRequest(f), { signal: ctrl.signal })
    ctrl.abort(new Error('用户取消'))
    await expect(pending).rejects.toThrow('用户取消')
  })
  it('已取消的调用一个请求都不发', async () => {
    let calls = 0
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => {
        calls += 1
        return new Response(SEARCH_HTML)
      },
    })
    const ctrl = new AbortController()
    ctrl.abort(new Error('已取消'))
    await expect(probeSource(src(), fakeSourceRequest(f), { signal: ctrl.signal })).rejects.toThrow('已取消')
    expect(calls).toBe(0)
  })

  // 以下为钉死口径的补测
  it('ruleBookName 缺失 → RuleMissing（不进条目求值）', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response(SEARCH_HTML) })
    const r = await probeSource(src({ ruleBookName: undefined }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('RuleMissing')
  })
  it('首条书名为空 → 不算一条命中，换词重试；全部词都没有书目才 broken，且报错点名装配段', async () => {
    const f = createFetcher({ egress: TRUSTED_EGRESS, fetchImpl: async () => new Response(SEARCH_HTML) })
    const r = await probeSource(src({ ruleBookName: '@css:.nope@text' }), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('RuleEvalError')
    // 诊断主语：行在而装配全被拒点名 ruleBookName 一族，不许把锅甩给 ruleBookList
    expect(r.error?.message).toMatch(/有条目行但一行都装配不成书/)
    expect(r.error?.message).toContain('ruleBookName')
    expect(r.error?.message).not.toContain('ruleBookList')
    expect(r.itemCount).toBe(0)
  })
  it('首条书名读不出、第二条能装配 → 与搜索面同口径：按第二条判 verified', async () => {
    const html =
      '<html><body><div class="b"><a href="/book/0/"></a></div>' +
      '<div class="b"><a href="/book/1/">凡人修仙传</a><span>忘语</span></div></body></html>'
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    })
    const r = await probeSource(src(), fakeSourceRequest(f))
    expect(r.ok).toBe(true)
    expect(r.firstTitle).toBe('凡人修仙传')
    expect(r.itemCount).toBe(1)
  })
  it('声明的 charset 解不出 → DecodeError', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async () => new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=x-nope' } }),
    })
    const r = await probeSource(src(), fakeSourceRequest(f))
    expect(r.ok).toBe(false)
    expect(r.error?.code).toBe('DecodeError')
  })

  // ── 请求形态（相对串与选项串最容易发错）──────────
  it('相对 searchUrl 按 bookSourceUrl 解析成绝对 URL（相对串直接喂 fetch 会失败）', async () => {
    let seen = ''
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        seen = requestUrlOf(input)
        return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })
    const r = await probeSource(src({ searchUrl: '/search?q={{key}}' }), fakeSourceRequest(f))
    expect(seen).toBe('https://s.com/search?q=%E4%B9%A6')
    expect(r.ok).toBe(true)
  })
  it('POST 选项形态：真发 POST + body 插值 + 声明 charset 解码', async () => {
    let method = ''
    let body = ''
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (_input, init) => {
        method = init?.method ?? 'GET'
        body = requestBodyOf(init)
        return new Response(SEARCH_HTML) // 无 content-type——charset 声明覆盖解码
      },
    })
    const r = await probeSource(
      src({
        searchUrl: '/s.php,{"method":"POST","body":"s={{key}}&t=1","charset":"utf-8"}',
      }),
      fakeSourceRequest(f),
    )
    expect(method).toBe('POST')
    expect(body).toBe('s=%E4%B9%A6&t=1')
    expect(r.ok).toBe(true)
  })
  it('选项 headers 并入请求（含源静态 header 合并语义在 fetcher 层——此处验证透传）', async () => {
    let headers: Record<string, string> | undefined
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (_input, init) => {
        headers = init?.headers as Record<string, string>
        return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })
    await probeSource(src({ searchUrl: '/x,{"headers":{"Referer":"https://ref.com"}}' }), fakeSourceRequest(f))
    expect(headers?.Referer).toBe('https://ref.com')
  })

  it('searchUrl java.put 写入 key/page 与 loginCheckJs java.put 变量透传到 bookList，并发搜索不串味', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const u = requestUrlOf(input)
        if (u.includes('/ajax?')) {
          const parsed = new URL(u)
          return new Response(
            JSON.stringify({ list: [{ n: parsed.searchParams.get('k'), u: parsed.searchParams.get('u') }] }),
          )
        }
        return new Response('<html><body>ok</body></html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })
    const sr = fakeSourceRequest(f)
    const source = src({
      searchUrl: 'https://s.com/entry?k={{java.put("kw", key)}}&p={{java.put("pg", page)}}',
      loginCheckJs: 'java.put("util", "U"); result',
      ruleBookList:
        '<js>JSON.parse(java.ajax("https://s.com/ajax?k=" + java.get("kw") + "&u=" + java.get("util"))).list</js>',
      ruleBookName: '$.n',
      ruleBookUrl: '$.n',
    })
    const [r1, r2] = await Promise.all([
      probeSource({ ...source, rules: { ...source.rules, probeKeyword: '甲书' } }, sr),
      probeSource({ ...source, rules: { ...source.rules, probeKeyword: '乙书' } }, sr),
    ])
    expect(r1.ok).toBe(true)
    expect(r1.firstTitle).toBe('甲书')
    expect(r2.ok).toBe(true)
    expect(r2.firstTitle).toBe('乙书')
  })

  it('JS 形态 bookList 允许 404 正文流向脚本自取数；若仍 0 条则补抛 FetchError', async () => {
    const f = createFetcher({
      egress: TRUSTED_EGRESS,
      fetchImpl: async (input) => {
        const u = requestUrlOf(input)
        if (u.includes('/api/books')) return new Response(JSON.stringify([{ title: '鲁迅书信集', url: '/b/1' }]))
        return new Response('404 No message', { status: 404 })
      },
    })
    const okSrc = src({
      searchUrl: '@js:java.put("k", key); "https://s.com/missing"',
      ruleBookList:
        '<js>if (/No message|404/.test(src)) java.ajax("https://s.com/api/books?k=" + java.get("k")); else src</js>\n$.*',
      ruleBookName: '$.title',
      ruleBookUrl: '$.url',
    })
    const rOk = await probeSource(okSrc, fakeSourceRequest(f))
    expect(rOk.ok).toBe(true)
    expect(rOk.firstTitle).toBe('鲁迅书信集')

    const emptyJsSrc = src({
      searchUrl: 'https://s.com/missing',
      ruleBookList: '<js>return []</js>',
    })
    const rFail = await probeSource(emptyJsSrc, fakeSourceRequest(f))
    expect(rFail.ok).toBe(false)
    expect(rFail.error?.code).toBe('FetchError')
    expect(rFail.error?.message).toContain('404')
  })
})

describe('applyProbeResult（verdict → status 单点）', () => {
  it('applyProbeResult 是 verdict → status 的唯一写口，并交回 outcome', async () => {
    const dir = await makeTempDir('novel-probe-status-')
    const registry = await SourceRegistry.load(dir)
    await registry.edit((tx) =>
      tx.add(
        normalizeSource({
          bookSourceName: 'S',
          bookSourceUrl: 'https://s.com',
          ruleContent: '@css:#c@text',
        }),
      ),
    )
    const s = pick(registry.list(), 0)
    // 真实链同序：beginProbe 拿启动快照 → applyProbeResult 带快照写回（`prev` 必填，不再有直接调用口）。
    const prevBroken = await beginProbe(registry, s.id)
    const broken = await applyProbeResult(
      registry,
      s.id,
      {
        ok: false,
        itemCount: 0,
        firstTitle: null,
        probedAt: 7,
        error: { code: 'RuleEvalError', message: 'bad' },
      },
      prevBroken,
    )
    expect(registry.get(s.id)).toMatchObject({ status: 'broken', statusDetail: 'bad', lastProbedAt: 7 })
    // outcome 里的 status 就是写回源的那一个判定：调用方读它即可，不必再自己算 r.ok ? …
    expect(broken.status).toBe('broken')
    expect(broken.result.ok).toBe(false)
    const prevVerified = await beginProbe(registry, s.id)
    const verified = await applyProbeResult(
      registry,
      s.id,
      { ok: true, itemCount: 1, firstTitle: 'x', probedAt: 8 },
      prevVerified,
    )
    expect(registry.get(s.id)).toMatchObject({ status: 'verified', lastProbedAt: 8 })
    expect(verified).toEqual({ status: 'verified', result: { ok: true, itemCount: 1, firstTitle: 'x', probedAt: 8 } })
  })
})
