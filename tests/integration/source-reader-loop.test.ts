import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type {
  ChapterContent,
  ChapterEntry,
  JobState,
  SearchJobSnapshot,
  ShelfBook,
  ShelfEntry,
  SourceProbeReply,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { requestUrl, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 跨模块主链路（只走 `/novel-api` 公开路由，不直接碰 service）：
 * 导入书源 → 探针 → 后台搜索 → 加架 → 目录 → 正文 → 存进度 → 删架 → 再加架 → 批删。
 *
 * 这是阶段 2 的重构安全网：把 SourceRegistry / SearchRunner / Shelf / Reading 四个服务
 * 串成一条用户真实走过的路，任何一次目录搬迁或模块拆分只要碰断其中一环，这里先红。
 * 网络只在抓取边界用假 HTML 拦住；数据目录是真实临时目录（落盘格式同生产）。
 */

const BASE = 'https://s.com'
const SEARCH_HTML = '<html><body><div class="b"><a href="/book/1/">斗罗</a><span>唐家</span></div></body></html>'
const TOC_HTML =
  '<html><body>' +
  '<div class="b ch"><a href="/c/1.html">第一章</a></div>' +
  '<div class="b ch"><a href="/c/2.html">第二章</a></div>' +
  '<a class="tn" href="/toc2.html">下一页</a></body></html>'
const TOC2_HTML = '<html><body><div class="b ch"><a href="/c/3.html">第三章</a></div></body></html>'
const CONTENT_HTML = '<html><body><div id="content">正文一<p>第二段</p></div></body></html>'

const rawSource = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleTocUrl: `${BASE}/book/1/`,
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
  nextTocUrl: 'tag.a.tn@href',
}

let svc: ReadingService, base: string, close: () => Promise<void>

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

async function pollJob<T>(read: () => Promise<{ job: T | null }>, done: (job: T) => boolean): Promise<T> {
  for (let i = 0; i < 500; i++) {
    const { job } = await read()
    if (job !== null && done(job)) return job
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('后台任务未在限时内收尾')
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-')
  const htmlOf = (url: string): string | null => {
    if (url.includes('/search')) return SEARCH_HTML
    if (url.includes('/book/1/')) return TOC_HTML
    if (url.includes('/toc2.html')) return TOC2_HTML
    if (url.includes('/c/')) return CONTENT_HTML
    return null
  }
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL) => {
        const body = htmlOf(requestUrl(input))
        return body === null
          ? new Response('', { status: 404 })
          : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    }),
  )
  ;({ base, close } = await startServer(svc))
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('跨模块主链路：书源 → 搜索 → 书架 → 阅读 → 删架', () => {
  let sourceId = ''
  let bookUrl = ''
  let bookKey = ''

  it('① 导入书源：后台任务收尾后清单可见', async () => {
    const started = await valueOf<{ jobId: string }>(
      await api('sources/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 's.json', text: JSON.stringify(rawSource) }] }),
      }),
    )
    const job = await pollJob<JobState>(
      async () => await valueOf<{ job: JobState | null }>(await api('sources/job-status')),
      (j) => j.phase !== 'running',
    )
    expect(job).toMatchObject({ id: started.jobId, kind: 'import', phase: 'done', counts: { ok: 1, failed: 0 } })

    const sources = await valueOf<SourcePublic[]>(await api('sources'))
    const source = must(pick(sources, 0), '导入后的书源')
    expect(source).toMatchObject({ name: 'S', status: 'unverified' })
    sourceId = source.id
  })

  it('② 探针：状态翻成 verified，搜索仍可用', async () => {
    const probe = await valueOf<SourceProbeReply>(await api(`sources/${sourceId}/probe`, { method: 'POST' }))
    expect(probe).toMatchObject({ ok: true, status: 'verified' })
    const sources = await valueOf<SourcePublic[]>(await api('sources'))
    expect(must(pick(sources, 0), '探针后的书源').status).toBe('verified')
  })

  it('③ 后台搜索：终态快照给出这本与可读 url', async () => {
    const { jobId } = await valueOf<{ jobId: string }>(
      await api('search/job', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keyword: '斗罗', sourceIds: [sourceId] }),
      }),
    )
    expect(jobId).toBeTypeOf('string')
    const snap = await pollJob<SearchJobSnapshot>(
      async () => await valueOf<{ job: SearchJobSnapshot | null }>(await api('search/job-status?since=0')),
      (j) => j.phase !== 'running',
    )
    expect(snap).toMatchObject({ id: jobId, keyword: '斗罗', total: 1, done: 1, next: 1 })
    const hit = must(pick(must(pick(snap.added, 0), '本轮分组').hits, 0), '搜索命中')
    expect(hit).toMatchObject({ title: '斗罗', author: '唐家' })
    bookUrl = must(hit.url, '命中 url')
    bookKey = bookUrl
  })

  it('④ 加架：条目带来源名，初始进度落在第 0 章', async () => {
    const book = await valueOf<ShelfBook>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId, title: '斗罗', author: '唐家' }),
      }),
    )
    expect(book).toMatchObject({ bookKey, title: '斗罗', sourceId })
    const shelf = await valueOf<ShelfEntry[]>(await api('shelf'))
    expect(shelf).toHaveLength(1)
    expect(must(pick(shelf, 0), '书架条目')).toMatchObject({
      bookKey,
      sourceName: 'S',
      progress: { chapterIndex: 0, offsetRatio: 0 },
    })
  })

  it('⑤ 目录与正文：分页目录合并、正文取到', async () => {
    const toc = await valueOf<ChapterEntry[]>(
      await api(`toc?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookUrl)}`),
    )
    expect(toc.map((c) => c.name)).toEqual(['第一章', '第二章', '第三章'])
    const content = await valueOf<ChapterContent>(
      await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookUrl)}&index=1`),
    )
    expect(content.kind).toBe('text')
    expect(content.kind === 'text' ? content.text : '').toContain('正文一')
  })

  it('⑥ 进度：PUT 后读回同一份，且只动进度不动元数据', async () => {
    const updated = await valueOf<ShelfBook>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ progress: { chapterIndex: 1, offsetRatio: 0.5 } }),
      }),
    )
    expect(updated).toMatchObject({ title: '斗罗', author: '唐家', progress: { chapterIndex: 1, offsetRatio: 0.5 } })
    const shelf = await valueOf<ShelfEntry[]>(await api('shelf'))
    expect(must(pick(shelf, 0), '存过进度的条目').progress).toMatchObject({ chapterIndex: 1, offsetRatio: 0.5 })
  })

  it('⑦ 删架 → 再搜再加 → 批删：书架空，在线正文仍可读', async () => {
    const removed = await valueOf<{ removed: boolean }>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
    )
    expect(removed.removed).toBe(true)
    expect(await valueOf<ShelfEntry[]>(await api('shelf'))).toHaveLength(0)

    // 删架只删架，不删书源与在线阅读能力。
    const still = await valueOf<ChapterContent>(
      await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookUrl)}&index=0`),
    )
    expect(still.kind).toBe('text')

    // 恢复：同一 key 再加架 → 批删（生产里多选删除走这条）。
    await valueOf<ShelfBook>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId, title: '斗罗' }),
      }),
    )
    const batch = await valueOf<{ removed: number }>(
      await api('shelf/batch-delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keys: [bookKey] }),
      }),
    )
    expect(batch.removed).toBe(1)
    expect(await valueOf<ShelfEntry[]>(await api('shelf'))).toHaveLength(0)
  })
})
