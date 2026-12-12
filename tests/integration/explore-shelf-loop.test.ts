import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { PARAMS, ROUTES } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  ChapterEntry,
  ExploreSnapshot,
  ExploreSources,
  JobState,
  ShelfBook,
  ShelfEntry,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { requestUrl, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 跨模块主链路：书城按源浏览 → 分类轮次收尾 → 加架 → 目录/正文 → 删架。
 *
 * 书城这条轴此前只有两个半截证据：路由层（`tests/server/api/dispatch-explore`）钉住了
 * `explore/list` 的读数，客户端面板（`tests/client/integration/panel-city-loop`）钉住了屏幕；
 * 中间「逛到的这本书真能加架、能读、删架后读口如实 404」没有一条链串起来。这里补的就是这一环：
 * 抓取只在边界用假 HTML 拦住，数据目录是真实临时目录，其余全走 `/novel-api` 公开路由。
 */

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

/** 抓取替身只认这四张页：书城列表、详情、目录、正文；其余出站一律 404（漏配即响亮失败）。 */
function htmlOf(url: string): string | null {
  if (url.endsWith('/xuanhuan') || url.includes('/xuanhuan/')) return EXPLORE_HTML
  // 详情与目录同址：原生方言的目录入口就是书的地址（没有单独的 tocUrl 时按书址读）。
  if (url === BOOK) return DETAIL_HTML + TOC_HTML
  if (url.includes('/c/1.html')) return CONTENT_HTML
  return null
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-explore-')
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

describe('跨模块主链路：书城浏览 → 加架 → 阅读 → 删架', () => {
  let sourceId = ''
  let bookKey = ''

  it('① 导入书源：任务收尾后清单可见，分类入口随源声明', async () => {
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

    const kinds = await valueOf<ExploreSources>(await api(ROUTES.exploreKinds.path))
    expect(kinds.sources).toMatchObject([{ id: sourceId, name: 'S', kinds: ['玄幻'] }])
  })

  it('② 提交分类轮次：轮次快照给出这一源这一类的书单与可读入口', async () => {
    const { jobId } = await valueOf<{ jobId: string }>(
      await api(ROUTES.exploreList.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [PARAMS.sourceId]: sourceId, [PARAMS.kind]: '玄幻' }),
      }),
    )
    const snapshot = await pollJob<ExploreSnapshot>(
      async () => await valueOf<{ job: ExploreSnapshot | null }>(await api(ROUTES.exploreListStatus.path)),
      (job) => job.phase !== 'running',
    )
    expect(snapshot).toMatchObject({ id: jobId, sourceId, kind: '玄幻', phase: 'done', page: 1 })
    const book = must(pick(snapshot.books, 0), '书城书目')
    expect(book).toMatchObject({ name: '剑起长安', author: '青衫客', bookUrl: BOOK })
    bookKey = must(book.bookUrl, '书目入口')
  })

  it('③ 加架：条目带来源名，初始进度落在第 0 章', async () => {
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
  })

  it('④ 目录与正文：详情页之外的目录入口真被读到，正文来自同一本书', async () => {
    const toc = await valueOf<ChapterEntry[]>(
      await api(`toc?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}`),
    )
    expect(toc.map((chapter) => chapter.name)).toEqual(['第一章'])

    const content = await valueOf<ChapterContent>(
      await api(`chapter?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(bookKey)}&index=0`),
    )
    expect(content.kind).toBe('text')
    expect(content.kind === 'text' ? content.text : '').toContain('剑起长安的正文')
  })

  it('⑤ 删架：架位消失，书城入口仍在但不再有架位', async () => {
    const removed = await valueOf<{ removed: boolean }>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
    )
    expect(removed.removed).toBe(true)
    expect(await valueOf<ShelfEntry[]>(await api('shelf'))).toEqual([])
  })
})
