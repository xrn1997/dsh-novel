import { expect, it } from 'vitest'
import type {
  ChapterContent,
  ChapterEntry,
  SearchJobSnapshot,
  ShelfBook,
  ShelfEntry,
  SourceProbeReply,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { readingApi, completedJob, valueOf } from '../server/api/helpers.js'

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

const htmlOf = (url: string): string | null => {
  if (url.includes('/search')) return SEARCH_HTML
  if (url.includes('/book/1/')) return TOC_HTML
  if (url.includes('/toc2.html')) return TOC2_HTML
  if (url.includes('/c/')) return CONTENT_HTML
  return null
}

it('书源 → 搜索 → 书架 → 阅读 → 删架', async () => {
  const { api, importSource } = await readingApi(htmlOf)

  const job = await importSource(rawSource)
  expect(job).toMatchObject({ kind: 'import', phase: 'done', counts: { ok: 1, failed: 0 } })

  const sources = await valueOf<SourcePublic[]>(await api('sources'))
  const source = must(pick(sources, 0), '导入后的书源')
  expect(source).toMatchObject({ name: 'S', status: 'unverified' })
  const sourceId = source.id

  const probe = await valueOf<SourceProbeReply>(await api(`sources/${sourceId}/probe`, { method: 'POST' }))
  expect(probe).toMatchObject({ ok: true, status: 'verified' })
  const verified = await valueOf<SourcePublic[]>(await api('sources'))
  expect(must(pick(verified, 0), '探针后的书源').status).toBe('verified')

  const { jobId } = await valueOf<{ jobId: string }>(
    await api('search/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyword: '斗罗', sourceIds: [sourceId] }),
    }),
  )
  expect(jobId).toBeTypeOf('string')
  const snap = await completedJob<SearchJobSnapshot>(
    jobId,
    async () => await valueOf<{ job: SearchJobSnapshot | null }>(await api('search/job-status?since=0')),
  )
  expect(snap).toMatchObject({ id: jobId, keyword: '斗罗', total: 1, done: 1, next: 1 })
  const hit = must(pick(must(pick(snap.added, 0), '本轮分组').hits, 0), '搜索命中')
  expect(hit).toMatchObject({ title: '斗罗', author: '唐家' })
  const bookKey = must(hit.url, '命中 url')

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

  const toc = await valueOf<ChapterEntry[]>(
    await api(`toc?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}`),
  )
  expect(toc.map((c) => c.name)).toEqual(['第一章', '第二章', '第三章'])
  const content = await valueOf<ChapterContent>(
    await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}&index=1`),
  )
  expect(content.kind).toBe('text')
  expect(content.kind === 'text' ? content.text : '').toContain('正文一')

  const updated = await valueOf<ShelfBook>(
    await api(`shelf/${encodeURIComponent(bookKey)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ progress: { chapterIndex: 1, offsetRatio: 0.5 } }),
    }),
  )
  expect(updated).toMatchObject({ title: '斗罗', author: '唐家', progress: { chapterIndex: 1, offsetRatio: 0.5 } })
  const updatedShelf = await valueOf<ShelfEntry[]>(await api('shelf'))
  expect(must(pick(updatedShelf, 0), '存过进度的条目').progress).toMatchObject({ chapterIndex: 1, offsetRatio: 0.5 })

  const removed = await valueOf<{ removed: boolean }>(
    await api(`shelf/${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
  )
  expect(removed.removed).toBe(true)
  expect(await valueOf<ShelfEntry[]>(await api('shelf'))).toHaveLength(0)

  // 删架只删架，不删书源与在线阅读能力。
  const still = await valueOf<ChapterContent>(
    await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}&index=0`),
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
