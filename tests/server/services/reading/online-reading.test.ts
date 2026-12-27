import { describe, expect, it, vi } from 'vitest'
import { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import { OnlineReading } from '@dsh-novel/server/services/reading/online-reading.js'
import { PageCache } from '@dsh-novel/server/services/cache/cache.js'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { createSourceEval } from '@dsh-novel/server/services/sources/source-eval.js'
import { ChapterNotFoundError, RuleMissingError, SourceNotFoundError } from '@dsh-novel/server/services/http/errors.js'
import { setLogSink } from '@dsh-novel/server/services/http/log.js'
import { makeTempDir } from '../../../temp-dir.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import type { NormalizedRules } from '@dsh-novel/server/services/types.js'
import type { SourceRequest } from '@dsh-novel/server/services/sources/source-request.js'
import type { Page } from '@dsh-novel/server/services/bridge.js'
import { must, pick } from '../../../support/fixture.js'
import { deferred } from '../../../support/async.js'

/**
 * 在线阅读管线的接缝测试：只拼 `OnlineReading` 需要的五件部件（源查找 / 书架 / 文件缓存 /
 * 源请求 / 源求值），用假 `SourceRequest` 驱动页面，不起 HTTP 门面服务。
 * 门面一侧的委托与书内容读面冒烟住 `tests/services/reading/reading.test.ts` 与 `tests/services/reading/book-content.test.ts`。
 */

const BASE = 'https://s.com'
const BOOK = `${BASE}/book/1/`
const raw = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleTocUrl: BOOK,
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
  nextTocUrl: 'tag.a.tn@href',
  nextPageUrl: 'tag.a.np@href',
}
const tocHtml = `<html><body><div class="b ch"><a href="/c/1.html">第一章</a></div><a class="tn" href="/toc2.html">下一页</a></body></html>`
const toc2Html = `<html><body><div class="b ch"><a href="/c/3.html">第三章</a></div></body></html>`
const chapterHtml = `<html><body><div id="content">正文一<p></p><p>第二段</p></div><a class="np" href="/c/1p2.html">下页</a></body></html>`
const chapter2Html = `<html><body><div id="content">尾段</div></body></html>`
const CONTENT1_HTML = `<html><body><div id="content">正文一<p></p><p>  第二段  </p><p></p><p></p><p>第三段</p></div><a class="np" href="/c/1p2.html">下页</a></body></html>`
// 正文容器在但零文本（站点整站 302/改版后的典型形态：选择器命中却没有正文）
const EMPTY_CONTENT_HTML = `<html><body><div id="content"></div></body></html>`

type HtmlOf = (url: string, body?: string) => string | null

function pageOf(url: string, body: string): Page {
  return { url, requestedUrl: url, body }
}

const defaultHtml: HtmlOf = (url) => {
  if (url.endsWith('/toc2.html')) return toc2Html
  if (url.endsWith('/book/1/')) return tocHtml
  if (url.endsWith('/c/1p2.html')) return chapter2Html
  if (url.endsWith('/c/1.html')) return chapterHtml
  return null
}

interface Rig {
  online: OnlineReading
  dir: string
  cache: PageCache
  shelf: Shelf
  fetches: string[]
  source(): NovelSource
  replace(over?: Record<string, unknown>): void
  /** 直接改规范化后的规则（normalizeSource 对缺 ruleContent 的 raw 会整条拒收，缺规则用例走这一口） */
  patchRules(patch: Partial<NormalizedRules>): void
  setHtml(fn: HtmlOf): void
  setBeforeFetch(fn?: (url: string) => Promise<void> | void): void
  /** 同一份盘上缓存/源/请求的新管线实例（进程内缓存为空；用于验证磁盘侧行为） */
  reopen(): OnlineReading
}

/** 五件部件的最小组合：假 `SourceRequest`（可换页路由 / 可门控）+ 真 `PageCache` / `Shelf`。
 *  `sourceOf` 持一个可替换的源对象（代际用例按同一 id 换规则，与注册表替换同形）。 */
async function makeRig(
  opts: {
    over?: Record<string, unknown>
    htmlOf?: HtmlOf
    jsTimeoutMs?: number
    tocMaxPages?: number
    contentMaxPages?: number
  } = {},
): Promise<Rig> {
  const dir = await makeTempDir('online-reading-')
  const shelf = await Shelf.load(dir)
  const cache = new PageCache(dir)
  const toSource = (over?: Record<string, unknown>): NovelSource => ({
    ...must(normalizeSource({ ...raw, ...over }).source, '归一化结果里的 source'),
    id: 'i',
    status: 'unverified',
    importedAt: 0,
  })
  let source = toSource(opts.over)
  let htmlOf = opts.htmlOf ?? defaultHtml
  let beforeFetch: ((url: string) => Promise<void> | void) | undefined
  const fetches: string[] = []
  const request: SourceRequest = {
    // 脚本求值面：本 rig 只驱动读面，脚本出站与浏览器入口都点名不可用
    fetcherFor: () => ({
      fetchPage: async () => {
        throw new Error('no raw fetch')
      },
      webview: {
        fetch: async () => {
          throw new Error('no webview')
        },
      },
      cookieJar: new CookieJar(),
    }),
    evalFor: (s, o) =>
      createSourceEval(request.fetcherFor(s), s, {
        jsTimeoutMs: o?.jsTimeoutMs ?? opts.jsTimeoutMs ?? 1000,
      }),
    fetchText: async (_s, plan) => {
      // 先取页再门控：页内容代表「请求到达站点那一刻」的响应，不随后来的门控/换规则漂移
      const text = htmlOf(plan.url, plan.body) ?? ''
      fetches.push(plan.url)
      await beforeFetch?.(plan.url)
      return { text, requestedUrl: plan.url, landedUrl: plan.url, revisitUrl: plan.url }
    },
    fetchPage: async (_s, plan) => {
      const body = htmlOf(plan.url, plan.body) ?? ''
      fetches.push(plan.url)
      await beforeFetch?.(plan.url)
      return pageOf(plan.url, body)
    },
  }
  const buildOnline = (): OnlineReading =>
    new OnlineReading({
      sourceOf: (id) => (id === source.id ? source : undefined),
      shelf,
      cache,
      request,
      sourceEvalFor: (s) => request.evalFor(s),
      tocMaxPages: opts.tocMaxPages ?? 10,
      contentMaxPages: opts.contentMaxPages ?? 10,
    })
  return {
    online: buildOnline(),
    dir,
    cache,
    shelf,
    fetches,
    source: () => source,
    replace: (over) => {
      source = toSource(over)
    },
    patchRules: (patch) => {
      source = { ...source, rules: { ...source.rules, ...patch } }
    },
    setHtml: (fn) => {
      htmlOf = fn
    },
    setBeforeFetch: (fn) => {
      beforeFetch = fn
    },
    reopen: buildOnline,
  }
}

describe('OnlineReading', () => {
  it.each(['ch=2', 'ch={{id||2}}'])('共用 POST 入口的两章只跟进本章续页，按实际请求体识别下一章 %s', async (body2) => {
    const read = (body: string) => `/read,{"method":"POST","body":"${body}"}`
    const rig = await makeRig({
      htmlOf: (url, body) => {
        if (url === BOOK) {
          return `<div class="b"><a href='${read('ch=1')}'>第一章</a></div>
                  <div class="b"><a href='${read(body2)}'>第二章</a></div>`
        }
        if (body === 'ch=1') return `<div id="content">甲</div><a class="np" href='${read('ch=1&page=2')}'>下页</a>`
        if (body === 'ch=1&page=2') {
          return `<div id="content">乙</div><a class="np" href='/read,{"body":"ch=2","webView":true,"method":"post"}'>下章</a>`
        }
        if (body === 'ch=2') return '<div id="content">丙</div>'
        return null
      },
    })
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('甲\n乙')
    expect(await rig.reopen().chapterText('i', BOOK, 0)).toBe('甲\n乙')
    expect(await rig.online.chapterText('i', BOOK, 1)).toBe('丙')
  })

  it('同源地址只差大小写，章名相同，重开仍分别从磁盘读回对应的目录和正文', async () => {
    const rig = await makeRig({
      over: { ruleTocUrl: undefined },
      htmlOf: (url) => {
        for (const letter of ['A', 'a']) {
          if (url === `${BASE}/book/${letter}`) return `<div class="b"><a href="/c/${letter}">同名章</a></div>`
          if (url === `${BASE}/c/${letter}`) return `<div id="content">正文${letter}</div>`
        }
        return null
      },
    })
    const check = async (online: OnlineReading, letter: string) => {
      const key = `${BASE}/book/${letter}`
      expect(await online.toc('i', key)).toMatchObject([{ name: '同名章', url: `${BASE}/c/${letter}` }])
      expect(await online.chapterText('i', key, 0)).toBe(`正文${letter}`)
    }
    await check(rig.online, 'A')
    await check(rig.online, 'a')
    expect(rig.fetches).toHaveLength(4)
    rig.setHtml(() => null)
    const reopened = rig.reopen()
    await check(reopened, 'a')
    await check(reopened, 'A')
    expect(rig.fetches).toHaveLength(4)
  })

  it('follows the toc next link and caches the result', async () => {
    const rig = await makeRig()
    const toc = await rig.online.toc('i', BOOK)
    expect(toc.map((c) => c.name)).toEqual(['第一章', '第三章'])
    const fetched = rig.fetches.length
    const again = await rig.online.toc('i', BOOK)
    expect(again).toEqual(toc)
    expect(rig.fetches).toHaveLength(fetched) // 缓存命中零网络
  })

  it('目录在进程内缓存：章节正文读取走内存目录，不重复读盘解析', async () => {
    const rig = await makeRig()
    await rig.online.toc('i', BOOK)
    const getToc = vi.spyOn(rig.cache, 'getToc')
    await rig.online.chapterText('i', BOOK, 0)
    expect(getToc).not.toHaveBeenCalled()
  })

  it('refresh 绕过内存缓存，并用新结果更新缓存', async () => {
    let name = '旧章'
    const tocPage = (): string => `<html><body><div class="b ch"><a href="/c/1.html">${name}</a></div></body></html>`
    const rig = await makeRig({ htmlOf: (u) => (u.endsWith('/book/1/') ? tocPage() : null) })
    expect((await rig.online.toc('i', BOOK)).map((c) => c.name)).toEqual(['旧章'])
    const getToc = vi.spyOn(rig.cache, 'getToc')
    name = '新章'
    expect((await rig.online.toc('i', BOOK, { refresh: true })).map((c) => c.name)).toEqual(['新章'])
    const fetched = rig.fetches.length
    expect((await rig.online.toc('i', BOOK)).map((c) => c.name)).toEqual(['新章'])
    expect(rig.fetches).toHaveLength(fetched) // 非 refresh 命中刚刷新的内存条目
    expect(getToc).not.toHaveBeenCalled() // refresh 跳盘；随后这次也不该读盘
  })

  it('在途的普通目录读不会覆盖刚刷新的内存条目', async () => {
    const rig = await makeRig()
    await rig.online.toc('i', BOOK) // 旧目录落盘
    const online = rig.reopen() // 新实例：内存空，普通读走盘
    const realGetToc = rig.cache.getToc.bind(rig.cache)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let started!: () => void
    const startedP = new Promise<void>((r) => {
      started = r
    })
    let reads = 0
    vi.spyOn(rig.cache, 'getToc').mockImplementation(async (sourceId, bookKey, epoch) => {
      const value = await realGetToc(sourceId, bookKey, epoch) // 先取到旧目录，再卡住返回
      reads += 1
      if (reads === 1) {
        started()
        await gate
      }
      return value
    })
    const normal = online.toc('i', BOOK)
    await startedP
    rig.setHtml((url) =>
      url.endsWith('/book/1/')
        ? '<html><body><div class="b ch"><a href="/c/2.html">刷新章</a></div></body></html>'
        : null,
    )
    expect((await online.toc('i', BOOK, { refresh: true })).map((c) => c.name)).toEqual(['刷新章'])
    release()
    // 在途普通读拿回的是刷新前的旧目录，但它不许把刚刷新的内存条目盖回去
    await expect(normal).resolves.toEqual([
      { name: '第一章', url: `${BASE}/c/1.html` },
      { name: '第三章', url: `${BASE}/c/3.html` },
    ])
    expect((await online.toc('i', BOOK)).map((c) => c.name)).toEqual(['刷新章'])
  })

  it('淘汰槽的代数记录被清理后，清理前起飞的普通读仍不许把旧目录写回', async () => {
    const rig = await makeRig()
    await rig.online.toc('i', BOOK) // 旧目录落盘
    const online = rig.reopen()
    const realGetToc = rig.cache.getToc.bind(rig.cache)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let started!: () => void
    const startedP = new Promise<void>((r) => {
      started = r
    })
    let reads = 0
    vi.spyOn(rig.cache, 'getToc').mockImplementation(async (sourceId, bookKey, epoch) => {
      const value = await realGetToc(sourceId, bookKey, epoch) // 先取到旧目录，再卡住返回
      reads += 1
      if (reads === 1) {
        started()
        await gate
      }
      return value
    })
    const normal = online.toc('i', BOOK) // 起飞时该槽无 refresh 记录（代数 0）
    await startedP
    rig.setHtml((url) => {
      if (url === BOOK) return '<html><body><div class="b ch"><a href="/c/2.html">刷新章</a></div></body></html>'
      const m = /\/book\/(\d+)\/$/.exec(url)
      if (m !== null)
        return `<html><body><div class="b ch"><a href="/c/${m[1]}.html">第${m[1]}章</a></div></body></html>`
      return null
    })
    expect((await online.toc('i', BOOK, { refresh: true })).map((c) => c.name)).toEqual(['刷新章'])
    // 顶出目录 LRU 并触发代数记录清理（上限是槽数的四倍）：该槽的记录被删，代数不能因此回到 0
    for (let n = 2; n <= 34; n += 1) {
      await online.toc('i', `${BASE}/book/${n}/`, { refresh: true })
    }
    release()
    await expect(normal).resolves.toEqual([
      { name: '第一章', url: `${BASE}/c/1.html` },
      { name: '第三章', url: `${BASE}/c/3.html` },
    ])
    // 旧读不得把刷新前目录写回内存/磁盘：后续读取仍是刷新后的那一份
    expect((await online.toc('i', BOOK)).map((c) => c.name)).toEqual(['刷新章'])
  })

  it('concatenates content pages and stops at the chapter boundary', async () => {
    const rig = await makeRig()
    const text = await rig.online.chapterText('i', BOOK, 0)
    expect(text).toBe('正文一\n第二段\n尾段')
  })

  it('rejects a chapter index outside the toc', async () => {
    const rig = await makeRig()
    // 越界是类型化失败：断言错误类与业务原文（消息是中文，不靠类名匹配）
    const err = await rig.online.chapterText('i', BOOK, 99).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ChapterNotFoundError)
    expect((err as Error).message).toBe('目录中没有第 99 章（共 2 章）')
  })

  it('rejects an unknown source through the promise contract', async () => {
    const rig = await makeRig()
    await expect(rig.online.toc('nope', BOOK)).rejects.toBeInstanceOf(SourceNotFoundError)
    await expect(rig.online.chapterText('nope', BOOK, 0)).rejects.toBeInstanceOf(SourceNotFoundError)
  })

  it('tocMaxPages / contentMaxPages come from parts, not from module literals', async () => {
    const tocRig = await makeRig({ tocMaxPages: 1 })
    expect((await tocRig.online.toc('i', BOOK)).map((c) => c.name)).toEqual(['第一章'])
    const contentRig = await makeRig({ contentMaxPages: 1 })
    expect(await contentRig.online.chapterText('i', BOOK, 0)).toBe('正文一\n第二段')
  })

  it('坏目录缓存读作 miss：下一次 toc 重抓并重写，不把整本书钉成 500', async () => {
    const rig = await makeRig()
    await rig.online.toc('i', BOOK)
    const tocDir = path.join(rig.dir, 'cache', 'toc')
    const [file] = await fsPromises.readdir(tocDir)
    await fsPromises.writeFile(path.join(tocDir, must(file, '目录文件名')), '{not json', 'utf8')
    // 新实例的内存缓存为空：这条钉的是磁盘坏字节的降级，不是进程内缓存
    const toc = await rig.reopen().toc('i', BOOK)
    expect(toc.map((c) => c.name)).toEqual(['第一章', '第三章'])
  })

  it('ruleContent.subContent：拼页之后按末页上下文追加子正文', async () => {
    const rig = await makeRig({
      over: {
        ruleContent: '@css:#content@text',
        ruleContentSubContent: '@css:.sub@text',
        nextPageUrl: 'tag.a.np@href',
      },
      htmlOf: (u) => {
        if (u.includes('/c/1.html'))
          return '<html><body><div id="content">正文一</div><a class="np" href="/c/1p2.html">下页</a></body></html>'
        if (u.includes('/c/1p2.html'))
          return '<html><body><div id="content">尾段</div><div class="sub">歌词</div></body></html>'
        return defaultHtml(u)
      },
    })
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一\n尾段\n歌词')
  })

  it('ruleContent.subContent：http 开头的子正文先取回再追加', async () => {
    const rig = await makeRig({
      over: {
        ruleContent: '@css:#content@text',
        ruleContentSubContent: `@js:"${BASE}/lyric.html"`,
        nextPageUrl: undefined,
      },
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return '<html><body><div id="content">正文一</div></body></html>'
        if (u.includes('/lyric.html')) return '<html><body><p>歌词</p></body></html>'
        return defaultHtml(u)
      },
    })
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一\n歌词')
  })

  it('ruleContent.subContent：子正文取回失败只丢追加段，但留痕点名且不落缓存', async () => {
    // 追加物不是正文：链接失效/站点拒绝时正文页已抓全，不许把整章判死。
    // 「取回失败」也不许折叠成「没有追加段」：把缺段的残章落进缓存，等于让一次瞬时 503
    // 钉死这个槽位直到代际更替——口径同 ADR-0017「正文质量不足 → 不写缓存」。
    const rig = await makeRig({
      over: {
        ruleContent: '@css:#content@text',
        ruleContentSubContent: `@js:"${BASE}/lyric.html"`,
        nextPageUrl: undefined,
      },
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return '<html><body><div id="content">正文一</div></body></html>'
        return defaultHtml(u)
      },
    })
    rig.setBeforeFetch((url) => {
      if (url.includes('/lyric.html')) throw new Error('lyric 站点 503')
    })
    const warns: string[] = []
    setLogSink({
      warn: (...a) => {
        warns.push(a.map(String).join(' '))
      },
      info: () => {},
      error: () => {},
    })
    try {
      expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一')
      expect(rig.fetches).toContain(`${BASE}/lyric.html`)
      expect(warns.join('\n'), '降级必须点名是哪一章哪条链接').toContain('/lyric.html')
      expect(warns.join('\n')).toContain('第一章')
      const fetched = rig.fetches.length
      expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一')
      expect(rig.fetches.length, '失败那一次不许落缓存：重读要再走一遍取回').toBeGreaterThan(fetched)
    } finally {
      setLogSink(console)
    }
  })

  it('ruleContent.subContent：失败留痕不带走追加地址的 query（签名 / 过期 token 不进日志）', async () => {
    const rig = await makeRig({
      over: {
        ruleContent: '@css:#content@text',
        ruleContentSubContent: `@js:"${BASE}/lyric.html?token=super-secret"`,
        nextPageUrl: undefined,
      },
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return '<html><body><div id="content">正文一</div></body></html>'
        return defaultHtml(u)
      },
    })
    rig.setBeforeFetch((url) => {
      // 真实抓取的失败消息由 FetchError 拼成「请求失败 503: <原地址>」——消息本身也带 query 凭证
      if (url.includes('/lyric.html')) throw new Error(`请求失败 503: ${url}`)
    })
    const warns: string[] = []
    setLogSink({
      warn: (...a) => {
        warns.push(a.map(String).join(' '))
      },
      info: () => {},
      error: () => {},
    })
    try {
      await rig.online.chapterText('i', BOOK, 0)
      const line = warns.join('\n')
      expect(line, '仍要能定位是哪条追加地址').toContain('/lyric.html')
      expect(line, '失败原因仍要留痕').toContain('请求失败 503')
      expect(line, 'query 里的凭证不许进宿主持久日志（消息里的原地址也算）').not.toContain('super-secret')
    } finally {
      setLogSink(console)
    }
  })

  it('ruleContent.subContent：取回成功但追加段为空 = 确实没有，静默并落缓存', async () => {
    // 与上一条是一对：空与失败是两种值，折叠任一边都会把「站点没有」读成「我们没取到」。
    const rig = await makeRig({
      over: {
        ruleContent: '@css:#content@text',
        ruleContentSubContent: `@js:"${BASE}/lyric.html"`,
        nextPageUrl: undefined,
      },
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return '<html><body><div id="content">正文一</div></body></html>'
        if (u.includes('/lyric.html')) return '<html><body><div id="sub"></div></body></html>'
        return defaultHtml(u)
      },
    })
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一')
    const fetched = rig.fetches.length
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一') // 缓存命中
    expect(rig.fetches).toHaveLength(fetched)
  })

  it('缺目录规则 → RuleMissingError（点名 facet 与规则名）', async () => {
    const rig = await makeRig({
      over: { ruleChapterName: undefined, ruleChapterUrl: undefined, ruleTocUrl: undefined },
      htmlOf: () => null,
    })
    const err = await rig.online.toc('i', BOOK).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RuleMissingError)
    expect((err as RuleMissingError).facet).toBe('toc')
    expect((err as RuleMissingError).rule).toContain('ruleChapterList')
  })

  it('缺正文规则 → RuleMissingError（点名 content）', async () => {
    const rig = await makeRig()
    rig.patchRules({ ruleContent: null })
    const err = await rig.online.chapterText('i', BOOK, 0).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(RuleMissingError)
    expect((err as RuleMissingError).facet).toBe('content')
    expect((err as RuleMissingError).rule).toBe('ruleContent')
  })

  it('ruleChapterList 存在时目录用它（搜索列表与目录列表不同选择器）', async () => {
    const rig = await makeRig({ over: { ruleBookList: '@css:.sl', ruleChapterList: '@css:.ch' } })
    const toc = await rig.online.toc('i', BOOK)
    expect(toc.map((c) => c.name)).toEqual(['第一章', '第三章'])
  })

  it('ruleToc 标记落 ChapterEntry（isVip/isVolume/isPay/updateTime；非零非 false 判真）', async () => {
    const rig = await makeRig({
      over: {
        ruleChapterIsVip: '@js:result.includes("第一章") ? "1" : "0"',
        ruleChapterIsVolume: '@js:result.includes("第一章") ? "yes" : "no"',
        ruleChapterIsPay: '@js:result.includes("第一章") ? "VIP" : "false"',
        ruleChapterUpdateTime: '@js:"2026-10-20"',
      },
    })
    const toc = await rig.online.toc('i', BOOK)
    expect(pick(toc, 0)).toMatchObject({ isVip: true, isVolume: true, isPay: true, updateTime: '2026-10-20' })
    const second = pick(toc, 1)
    expect(second.isVip).toBeUndefined()
    expect(second.isVolume).toBeUndefined()
    expect(second.isPay).toBeUndefined()
  })

  it('空目录可短暂复用，过期或重开会主动恢复，强制刷新可立即重试', async () => {
    const rig = await makeRig({ htmlOf: () => '<article>暂无章节</article>' })
    expect(await rig.online.toc('i', BOOK)).toEqual([])
    rig.setHtml(defaultHtml)
    expect(await rig.online.toc('i', BOOK)).toEqual([])
    expect(rig.fetches).toHaveLength(1)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.advanceTimersByTime(60_000)
      expect(await rig.online.toc('i', BOOK)).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
    rig.setHtml(() => '')
    await expect(rig.online.toc('i', BOOK, { refresh: true })).resolves.toEqual([])
    rig.setHtml(defaultHtml)
    expect(await rig.reopen().toc('i', BOOK)).toHaveLength(2)
    expect(await rig.online.toc('i', BOOK, { refresh: true })).toHaveLength(2)
  })

  it('无链接卷名独占一页时仍合并有效章节，整本无章节链接仍指明失效规则', async () => {
    const volume = '<div class="b"><a>第一卷</a></div><a class="tn" href="/toc2.html">下一页</a>'
    const rig = await makeRig({
      over: { ruleChapterIsVolume: '@js:result.includes("第一卷") ? "1" : "0"' },
      htmlOf: (url) => (url === BOOK ? volume : toc2Html),
    })
    expect(await rig.online.toc('i', BOOK)).toMatchObject([{ name: '第一卷', isVolume: true }, { name: '第三章' }])
    rig.setHtml((url) => (url === BOOK ? volume : '<div class="b"><a>第三章</a></div>'))
    await expect(rig.online.toc('i', BOOK, { refresh: true })).rejects.toThrow(/ruleChapterUrl/)
    rig.setHtml(() => '<div class="b"><a>第一卷</a></div>')
    await expect(rig.online.toc('i', BOOK, { refresh: true })).rejects.toThrow(/ruleChapterUrl/)
    expect(await rig.reopen().toc('i', BOOK)).toMatchObject([{ name: '第一卷' }, { name: '第三章' }])
  })

  it('整本取不到章节 URL → 如实抛错，不产出全指目录页的假目录', async () => {
    const noHref =
      '<html><body><div class="b ch"><a>第一章</a></div><div class="b ch"><a>第二章</a></div></body></html>'
    const rig = await makeRig({ htmlOf: (u) => (u.includes('/book/1/') ? noHref : null) })
    await expect(rig.online.toc('i', BOOK)).rejects.toThrow(/ruleChapterUrl/)
  })

  it('只有个别章取不到 URL → 仍逐章回退目录页（个别缺位不连坐，不许整条丢弃）', async () => {
    const mixed =
      '<html><body><div class="b ch"><a href="/c/1.html">第一章</a></div><div class="b ch"><a>第二章</a></div></body></html>'
    const rig = await makeRig({ htmlOf: (u) => (u.includes('/book/1/') ? mixed : null) })
    const toc = await rig.online.toc('i', BOOK)
    expect(toc.map((c) => c.name)).toEqual(['第一章', '第二章'])
    expect(pick(toc, 0).url).toBe(`${BASE}/c/1.html`)
    expect(pick(toc, 1).url).toBe(BOOK) // 缺链接的那章回退目录页地址，不丢条目
  })

  it('@html 正文转纯文本（@html 源收的是 HTML 片段——标签不许打给读者）', async () => {
    const rig = await makeRig({
      over: { ruleContent: '@css:#content@html' },
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return CONTENT1_HTML
        if (u.includes('/c/1p2.html')) return chapter2Html
        return defaultHtml(u)
      },
    })
    const text = await rig.online.chapterText('i', BOOK, 0)
    expect(text).toBe('正文一\n第二段\n第三段\n尾段') // 块级边界换行；多页 join('\n')
    expect(text).not.toContain('<') // 标签一个都不留
  })

  it('正文零命中 → 段级报错（带落点）且不写缓存——空正文一旦落盘，整本书就空得毫无痕迹', async () => {
    let serveReal = false
    const rig = await makeRig({
      htmlOf: (u) => {
        if (u.includes('/c/1.html')) return serveReal ? CONTENT1_HTML : EMPTY_CONTENT_HTML
        if (u.includes('/c/1p2.html')) return chapter2Html
        return defaultHtml(u)
      },
    })
    await expect(rig.online.chapterText('i', BOOK, 0)).rejects.toThrow(
      /正文规则零命中.*ruleContent: @css:#content@textNodes.*落点 https:\/\/s\.com\/c\/1\.html/,
    )
    serveReal = true
    // 零命中没有把空正文写进缓存，也没有污染 —— 有正文的那一版页面在场后立刻抓到真内容
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一\n第二段\n第三段\n尾段')
  })

  /**
   * 「空正文必炸」的适用面是**首屏**，不是跟进链上的每一页。
   * 这类形状：末章的「下一章」链接指向书详情页（那页没有正文容器），跟进落到它——
   * 回归钉子：续页的空态不许抛——一抛就把整章作废，三页正文（前两页有字）全读不出。
   * 续页取不出只是不追加、跟进自然收手；整章拼完仍为空才抛正文空错。
   */
  it('续页取不出正文 → 停止跟进并保留首屏，不连坐整章（两种空态同判）', async () => {
    for (const laterPage of [
      EMPTY_CONTENT_HTML, // 容器在、零文本
      '<html><body><p>改版后的页面，没有正文容器</p></body></html>', // 容器不在 = Miss
    ]) {
      const rig = await makeRig({
        htmlOf: (u) => {
          if (u.includes('/c/1.html')) return CONTENT1_HTML
          if (u.includes('/c/1p2.html')) return laterPage
          return defaultHtml(u)
        },
      })
      expect(await rig.online.chapterText('i', BOOK, 0)).toBe('正文一\n第二段\n第三段')
    }
  })

  // ── 缓存有效性：代际随规则走、槽位随章名走 ─────────────────────────────

  it('同 id 换规则后默认读取即新目录：代际随规则走，不要求用户手动刷新', async () => {
    const PAGE =
      '<div class="old"><a href="/c/1.html">旧目录</a></div><div class="new"><a href="/c/2.html">新目录</a></div>'
    const bookKey = `${BASE}/book`
    const rig = await makeRig({
      over: { ruleTocUrl: undefined, ruleBookList: '@css:.old' },
      htmlOf: () => PAGE,
    })
    expect(pick(await rig.online.toc('i', bookKey), 0).name).toBe('旧目录')
    rig.replace({ ruleTocUrl: undefined, ruleBookList: '@css:.new' })
    expect(pick(await rig.online.toc('i', bookKey), 0).name).toBe('新目录')
  })

  it('同 id 换正文规则后默认读取即新正文：正文代际端到端随 ruleContent 走', async () => {
    // 单页同时充当目录页与正文页：两个可区分容器 .v1 / .v2，让两版 ruleContent 取出不同文本
    const PAGE =
      '<div class="b ch"><a href="/c/1.html">第一章</a></div><div class="v1">正文旧规则</div><div class="v2">正文新规则</div>'
    const bookKey = `${BASE}/book`
    const rig = await makeRig({
      over: { ruleTocUrl: undefined, ruleContent: '@css:.v1@text' },
      htmlOf: () => PAGE,
    })
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文旧规则')
    // 只改 ruleContent（'content' 影响面）→ 正文代际变 → 槽位变 → 不带 refresh 也读不到旧正文
    rig.replace({ ruleTocUrl: undefined, ruleContent: '@css:.v2@text' })
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文新规则')
  })

  it('目录刷新导致章序变化：按章序的正文缓存不串配（正文键含章名）', async () => {
    let tocRows =
      '<div class="b ch"><a href="/c/1.html">第一章</a></div><div class="b ch"><a href="/c/2.html">第二章</a></div>'
    const bookKey = `${BASE}/book`
    const rig = await makeRig({
      over: { ruleTocUrl: undefined },
      htmlOf: (url) => {
        if (url.endsWith('/c/1.html')) return '<html><body><div id="content">正文一</div></body></html>'
        if (url.endsWith('/c/2.html')) return '<html><body><div id="content">正文二</div></body></html>'
        return `<html><body>${tocRows}</body></html>`
      },
    })
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文一')
    // 站点把顺序换了（规则没变）：刷新目录后第 0 章已是「第二章」
    tocRows =
      '<div class="b ch"><a href="/c/2.html">第二章</a></div><div class="b ch"><a href="/c/1.html">第一章</a></div>'
    await rig.online.toc('i', bookKey, { refresh: true })
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文二')
  })

  it('同名同序号换章节要重取，短期签名变化仍命中', async () => {
    let address = '/old?token=abc'
    const rig = await makeRig({
      htmlOf: (url, body) =>
        url === BOOK
          ? `<div class="b"><a href='${address}'>番外</a></div>`
          : `<div id="content">${body ?? /cid=([^&]+)/.exec(url)?.[1] ?? new URL(url).pathname}</div>`,
    })
    expect(await rig.online.chapterText('i', BOOK, 0)).toBe('/old')
    for (const [next, expected] of [
      ['/new?token=abc', '/new'],
      ['/new?cid=2', '2'],
      ['/new?cid=3', '3'],
      ['/new?cid=%B0%A1&token=abc', '%B0%A1'],
      ['/new?cid=%B0%A2&token=def', '%B0%A2'],
      ['/new,{"method":"POST","body":"cid=4"}', 'cid=4'],
      ['/new,{"method":"POST","body":"cid=5"}', 'cid=5'],
    ] as const) {
      address = next
      await rig.online.toc('i', BOOK, { refresh: true })
      expect(await rig.reopen().chapterText('i', BOOK, 0)).toBe(expected)
    }
    address = '/old?token=def'
    await rig.online.toc('i', BOOK, { refresh: true })
    rig.setHtml(() => null)
    expect(await rig.reopen().chapterText('i', BOOK, 0)).toBe('/old')
  })

  it.each(['成功', '失败', '取消'])('正文刷新%s后，迟到的普通读只在刷新未生效时落盘', async (outcome) => {
    const rig = await makeRig()
    const started = deferred<undefined>()
    const release = deferred<undefined>()
    rig.setBeforeFetch(async (url) => {
      if (!url.endsWith('/c/1.html')) return
      rig.setBeforeFetch()
      started.resolve(undefined)
      await release.promise
    })
    const old = rig.online.chapterText('i', BOOK, 0)
    await started.promise
    const ctrl = new AbortController()
    rig.setHtml((url) =>
      url.endsWith('/c/1.html')
        ? outcome === '失败'
          ? EMPTY_CONTENT_HTML
          : '<div id="content">新版</div>'
        : defaultHtml(url),
    )
    if (outcome === '取消') rig.setBeforeFetch(() => ctrl.abort())
    const fresh = rig.online.chapterText('i', BOOK, 0, { refresh: true, signal: ctrl.signal })
    if (outcome === '成功') await expect(fresh).resolves.toBe('新版')
    else await expect(fresh).rejects.toThrow()
    release.resolve(undefined)
    const original = await old
    expect(original).toContain('正文一')
    rig.setHtml(() => null)
    expect(await rig.reopen().chapterText('i', BOOK, 0)).toBe(outcome === '成功' ? '新版' : original)
  })

  it('刷新目录落盘后尚在记账时，普通读取的旧响应也不会覆盖磁盘', async () => {
    const rig = await makeRig()
    const started = deferred<undefined>()
    const release = deferred<undefined>()
    const written = deferred<undefined>()
    const finish = deferred<undefined>()
    rig.setBeforeFetch(async () => {
      rig.setBeforeFetch()
      started.resolve(undefined)
      await release.promise
    })
    const old = rig.online.toc('i', BOOK)
    await started.promise
    const write = rig.cache.setToc.bind(rig.cache)
    vi.spyOn(rig.cache, 'setToc').mockImplementationOnce(async (...args) => {
      await write(...args)
      written.resolve(undefined)
      await finish.promise
    })
    rig.setHtml(() => '<div class="b"><a href="/new">新目录</a></div>')
    const fresh = rig.online.toc('i', BOOK, { refresh: true })
    await written.promise
    release.resolve(undefined)
    const previous = await old
    finish.resolve(undefined)
    expect(pick(previous, 0).name).toBe('第一章')
    expect(pick(await fresh, 0).name).toBe('新目录')
    rig.setHtml(() => null)
    expect(pick(await rig.reopen().toc('i', BOOK), 0).name).toBe('新目录')
  })

  it('旧快照在目录被淘汰后也不能误读或覆盖刷新后同名同序号的新正文', async () => {
    let path = 'old'
    const rig = await makeRig({
      htmlOf: (url) =>
        url.includes('/book/')
          ? `<div class="b"><a href="/${path}">同名</a></div>`
          : `<div id="content">${new URL(url).pathname}</div>`,
    })
    const old = await rig.online.textSnapshot('i', BOOK)
    path = 'new'
    await rig.online.toc('i', BOOK, { refresh: true })
    expect(await rig.online.chapterText('i', BOOK, 0, { refresh: true })).toBe('/new')
    for (let i = 2; i <= 10; i++) await rig.online.toc('i', `${BASE}/book/${i}/`)
    expect(await old.read(0)).toBe('/old')
    rig.setHtml(() => null)
    expect(await rig.reopen().chapterText('i', BOOK, 0)).toBe('/new')
  })

  it('目录并发：refresh 不被先到的非 refresh 并掉', async () => {
    let served = 0
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let firstStarted!: () => void
    const started = new Promise<void>((r) => {
      firstStarted = r
    })
    const rig = await makeRig({
      htmlOf: (url) => {
        if (!url.endsWith('/book/1/')) return null
        served += 1
        const name = served === 1 ? '第一章' : '第二章'
        return `<html><body><div class="b"><a href="/c/${served}.html">${name}</a></div></body></html>`
      },
    })
    // 先到的非 refresh 读取要先过缓存读 I/O 才出站，refresh 却直接出站——等它真出站再发 refresh。
    rig.setBeforeFetch(async (url) => {
      if (!url.endsWith('/book/1/')) return
      calls += 1
      if (calls === 1) {
        firstStarted()
        await gate
      }
    })
    const p1 = rig.online.toc('i', BOOK)
    await started
    const p2 = rig.online.toc('i', BOOK, { refresh: true })
    release()
    const [a, b] = await Promise.all([p1, p2])
    expect(calls).toBe(2)
    expect(pick(a, 0).name).toBe('第一章')
    expect(pick(b, 0).name).toBe('第二章')
  })

  it('目录并发：换代际后的新读不 join 旧代际的在途（旧读仍按自己的代际交结果）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let firstStarted!: () => void
    const started = new Promise<void>((r) => {
      firstStarted = r
    })
    const rig = await makeRig({
      htmlOf: (url) => {
        if (url.endsWith('/book/1/'))
          return '<html><body><div class="b"><a href="/c/old.html">旧代章节</a></div></body></html>'
        if (url.endsWith('/book/2/'))
          return '<html><body><div class="b"><a href="/c/new.html">新代章节</a></div></body></html>'
        return null
      },
    })
    rig.setBeforeFetch(async (url) => {
      if (!url.endsWith('/book/1/')) return
      firstStarted()
      await gate
    })
    const p1 = rig.online.toc('i', BOOK)
    await started
    // 同 baseUrl 换规则 → 同一 source id（既有裁决）——身份没变，只有代际变
    rig.replace({ ruleTocUrl: `${BASE}/book/2/` })
    const p2 = rig.online.toc('i', BOOK)
    release()
    const [oldRead, newRead] = await Promise.all([p1, p2])
    expect(pick(oldRead, 0).url).toBe(`${BASE}/c/old.html`) // 旧在途按起飞代际交自己的结果
    expect(pick(newRead, 0).url).toBe(`${BASE}/c/new.html`) // 新读另起一发，不拿旧代际的章节
    expect(rig.fetches.filter((u) => u === `${BASE}/book/1/`)).toHaveLength(1)
    expect(rig.fetches.filter((u) => u === `${BASE}/book/2/`)).toHaveLength(1)
  })

  it('目录并发：同一身份并发只抓一次，两个读拿到同一份章节（在途去重）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    let firstStarted!: () => void
    const started = new Promise<void>((r) => {
      firstStarted = r
    })
    const rig = await makeRig({
      htmlOf: (url) =>
        url.endsWith('/book/1/')
          ? '<html><body><div class="b"><a href="/c/1.html">第一章</a></div></body></html>'
          : null,
    })
    rig.setBeforeFetch(async (url) => {
      if (!url.endsWith('/book/1/')) return
      firstStarted()
      await gate
    })
    const p1 = rig.online.toc('i', BOOK)
    await started
    const p2 = rig.online.toc('i', BOOK)
    release()
    const [a, b] = await Promise.all([p1, p2])
    expect(
      rig.fetches.filter((u) => u === `${BASE}/book/1/`),
      '同一身份并发只该抓一次',
    ).toHaveLength(1)
    expect(a).toEqual(b)
    expect(pick(a, 0).url).toBe(`${BASE}/c/1.html`)
  })

  it('换目录规则而章名一字不变：正文代际仍跟着走，不端旧地址抓来的正文', async () => {
    // 两版目录页各列一条**同名**章节，但地址不同：旧地址 /wrong.html、新地址 /c/1.html。
    const bookKey = `${BASE}/book`
    const rig = await makeRig({
      over: { ruleTocUrl: undefined },
      htmlOf: (url) => {
        if (url.endsWith('/wrong.html')) return '<div id="content">正文旧地址</div>'
        if (url.endsWith('/c/1.html')) return '<div id="content">正文新地址</div>'
        if (url.endsWith('/toc2')) return '<div class="b ch"><a href="/c/1.html">第一章</a></div>'
        return '<div class="b ch"><a href="/wrong.html">第一章</a></div>'
      },
    })
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文旧地址')
    rig.replace({ ruleTocUrl: `${BASE}/toc2` })
    expect(pick(await rig.online.toc('i', bookKey), 0).name).toBe('第一章') // 章名确实没变
    expect(await rig.online.chapterText('i', bookKey, 0)).toContain('正文新地址')
  })

  // ── tocUrl 与详情上下文 ───────────────────────────────────────────────

  const DETAIL_URL = 'https://qb.example.com/book/1100468914'
  const TOC_URL = 'https://qb.example.com/qbread/api/book/all-chapter?bookId=1100468914'
  const DETAIL_JSON = JSON.stringify({
    ret: 0,
    data: {
      bookInfo: { resourceID: '1100468914', resourceName: '斗破苍穹', author: '天蚕土豆', summary: '斗气世界简介' },
    },
  })
  const QQ_OVER = {
    bookSourceName: '正版源',
    bookSourceUrl: 'https://qb.example.com',
    ruleTocUrl: undefined,
    ruleChapterList: undefined,
    ruleChapterName: undefined,
    ruleChapterUrl: undefined,
    nextTocUrl: undefined,
    ruleBookInfo: {
      init: '$.data.bookInfo',
      name: '$.resourceName',
      author: '$.author',
      intro: '$.summary',
      tocUrl: 'https://qb.example.com/qbread/api/book/all-chapter?bookId={{$.resourceID}}',
    },
    ruleToc: {
      chapterList: '$.rows',
      chapterName: '$.serialName',
      chapterUrl: 'https://qb.example.com/c/{{$.serialID}}.html',
    },
    ruleContent: '@css:#content@textNodes',
    nextPageUrl: undefined,
  }

  it('tocUrl 模板 {{$.resourceID}} 过引擎按 init 上下文插值：目录请求打到真实 bookId 地址', async () => {
    const rig = await makeRig({
      over: QQ_OVER,
      htmlOf: (url) => {
        if (url === DETAIL_URL) return DETAIL_JSON
        if (url === TOC_URL) return JSON.stringify({ rows: [{ serialID: 1, serialName: '第1章 陨落的天才' }] })
        return null
      },
    })
    const toc = await rig.online.toc('i', DETAIL_URL)
    expect(rig.fetches).toContain(TOC_URL) // 插值出真实 bookId，不是字面 {{$.resourceID}}
    expect(toc).toHaveLength(1)
    expect(toc[0]).toMatchObject({ name: '第1章 陨落的天才', url: 'https://qb.example.com/c/1.html' })
  })

  it('纯 @put 的 init 之后目录仍在原详情页上求值（换根会把目录打成空）', async () => {
    const META_URL = 'https://meta.example.com/book/77'
    const META_PAGE = `<html><head>
      <meta property="og:novel:book_name" content="武动乾坤">
    </head><body><div id="all-chapter"><a href="/c/1.html">第1章 蜕变</a></div></body></html>`
    const rig = await makeRig({
      over: {
        ruleTocUrl: undefined,
        ruleChapterList: undefined,
        ruleChapterName: undefined,
        ruleChapterUrl: undefined,
        nextTocUrl: undefined,
        ruleBookInfo: { init: '@put:{n:"[property$=book_name]@content"}' },
        ruleToc: { chapterList: '#all-chapter a', chapterName: 'text', chapterUrl: 'href' },
      },
      htmlOf: (url) => (url === META_URL ? META_PAGE : null),
    })
    const toc = await rig.online.toc('i', META_URL)
    expect(toc).toHaveLength(1)
    expect(toc[0]).toMatchObject({ name: '第1章 蜕变', url: 'https://meta.example.com/c/1.html' })
  })
})
