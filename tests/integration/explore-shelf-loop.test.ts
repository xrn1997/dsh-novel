import { expect, it } from 'vitest'
import { PARAMS, ROUTES } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  ChapterEntry,
  ExploreSnapshot,
  ExploreSources,
  ShelfBook,
  ShelfEntry,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { readingApi, completedJob, valueOf } from '../server/api/helpers.js'

const BASE = 'https://s.com'
const BOOK = `${BASE}/book/1/`

const EXPLORE_HTML =
  '<html><body><div class="item"><h3><a href="/book/1/">剑起长安</a></h3>' +
  '<p><a href="/zuozhe/a">青衫客</a></p></div></body></html>'
const DETAIL_HTML = '<html><body><div class="booktxt"><h1>剑起长安</h1></div></body></html>'
const TOC_HTML = '<html><body><div id="list"><div class="ch"><a href="/c/1.html">第一章</a></div></div></body></html>'
const CONTENT_HTML = '<html><body><div class="con">剑起长安的正文。</div></body></html>'

/** 原生方言（`name` / `url` 而不是 legado 的 `bookSourceName` / `bookSourceUrl`）：书城轴只走原生。 */
const rawSource = {
  name: 'S',
  url: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleSearch: { list: '.item', name: 'h3 a', author: 'p a', bookUrl: 'h3 a@href' },
  ruleBookInfo: { name: '.booktxt h1' },
  ruleToc: { list: '.ch', name: 'tag.a@text', url: 'tag.a@href' },
  ruleContent: { content: '.con' },
  ruleFind: { url: '/{{kind}}/{{page}}', kinds: [{ title: '玄幻', url: 'xuanhuan' }] },
}

function htmlOf(url: string): string | null {
  if (url.endsWith('/xuanhuan') || url.includes('/xuanhuan/')) return EXPLORE_HTML
  if (url === BOOK) return DETAIL_HTML + TOC_HTML
  if (url.includes('/c/1.html')) return CONTENT_HTML
  return null
}

it('书城浏览 → 加架 → 阅读 → 删架', async () => {
  const { api, importSource } = await readingApi(htmlOf)

  const job = await importSource(rawSource)
  expect(job).toMatchObject({ kind: 'import', phase: 'done', counts: { ok: 1, failed: 0 } })

  const sources = await valueOf<SourcePublic[]>(await api('sources'))
  const source = must(pick(sources, 0), '导入后的书源')
  expect(source).toMatchObject({ name: 'S', status: 'unverified' })
  const sourceId = source.id

  const kinds = await valueOf<ExploreSources>(await api(ROUTES.exploreKinds.path))
  expect(kinds.sources).toMatchObject([{ id: sourceId, name: 'S', kinds: ['玄幻'] }])

  const { jobId } = await valueOf<{ jobId: string }>(
    await api(ROUTES.exploreList.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ [PARAMS.sourceId]: sourceId, [PARAMS.kind]: '玄幻' }),
    }),
  )
  const snapshot = await completedJob<ExploreSnapshot>(
    jobId,
    async () => await valueOf<{ job: ExploreSnapshot | null }>(await api(ROUTES.exploreListStatus.path)),
  )
  expect(snapshot).toMatchObject({ id: jobId, sourceId, kind: '玄幻', phase: 'done', page: 1 })
  const hit = must(pick(snapshot.books, 0), '书城书目')
  expect(hit).toMatchObject({ name: '剑起长安', author: '青衫客', bookUrl: BOOK })
  const bookKey = must(hit.bookUrl, '书目入口')

  const book = await valueOf<ShelfBook>(
    await api(`shelf/${encodeURIComponent(bookKey)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId, title: '剑起长安', author: '青衫客' }),
    }),
  )
  expect(book).toMatchObject({ bookKey, title: '剑起长安', sourceId })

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
  expect(toc.map((chapter) => chapter.name)).toEqual(['第一章'])

  const content = await valueOf<ChapterContent>(
    await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}&index=0`),
  )
  expect(content.kind).toBe('text')
  expect(content.kind === 'text' ? content.text : '').toContain('剑起长安的正文')

  const removed = await valueOf<{ removed: boolean }>(
    await api(`shelf/${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
  )
  expect(removed.removed).toBe(true)
  expect(await valueOf<ShelfEntry[]>(await api('shelf'))).toEqual([])
})
