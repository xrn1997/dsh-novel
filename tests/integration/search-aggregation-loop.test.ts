import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { mergeBooks } from '@dsh-novel/shared/merge-by-book.js'
import { summarizeRound } from '@dsh-novel/shared/round-summary.js'
import { bodies, ROUTES } from '@dsh-novel/shared/wire.js'
import type { JobEnvelope, SearchGroup, SearchJobSnapshot, SearchPlan, SourcePublic } from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { deferred } from '../support/async.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { requestUrl, startServer, valueOf, waitImport } from '../server/api/helpers.js'

/**
 * 聚合搜索主链路（只走 `/novel-api`）：多源导入 → 参与计划 → 后台任务 → 增量快照。
 * 覆盖四件用户可见事实：
 * - 一个源失败只写它自己那一组，整轮照常收尾（失败半径 = 该源）；
 * - 相关性分档（exact / contains / suspect）与按书归并吃同一份快照；
 * - `since` 游标只回增量（重复读不重复交付）；
 * - 点名单源会真的收窄参与集（不在参与集里就零请求）。
 *
 * 三家站的搜索响应全部由注入 fetch 按主机名分派（零真网络）；数据目录是真实临时目录。
 */

const A = 'https://a.example'
const B = 'https://b.example'
const FAIL = 'https://fail.example'

const SEARCH_A = [
  '<html><body>',
  '<div class="b"><a href="/book/a1/">斗罗</a><span>唐家</span></div>',
  '<div class="b"><a href="/book/a2/">斗罗大陆</a><span>唐家</span></div>',
  '</body></html>',
].join('')
const SEARCH_B = [
  '<html><body>',
  '<div class="b"><a href="/book/b1/">斗罗</a><span>唐家</span></div>',
  '<div class="b"><a href="/book/b2/">无关书</a><span>别人</span></div>',
  '</body></html>',
].join('')

function sourceOf(name: string, base: string): Record<string, unknown> {
  return {
    bookSourceName: name,
    bookSourceUrl: base,
    searchUrl: `${base}/search?q={{key}}`,
    ruleBookList: '@css:.b',
    ruleBookName: 'tag.a@text',
    ruleAuthor: 'tag.span@text',
    ruleBookUrl: 'tag.a@href',
    ruleContent: '@css:#content@text',
  }
}

let svc: ReadingService
let base = ''
let close: () => Promise<void>
const sourceIds: Record<string, string> = {}
/** 每站被真正发出的搜索请求数：用来证明「拒绝 / 收窄」发生在出站之前。 */
const searchesByHost = new Map<string, number>()
let holdB: Promise<void> | undefined

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

function noteSearch(url: string): void {
  const host = new URL(url).host
  searchesByHost.set(host, (searchesByHost.get(host) ?? 0) + 1)
}

/** 提交一轮后台搜索并等到终态；返回终态快照（`since=0` 的整轮读面）。 */
async function runSearch(keyword: string, ids?: string[]): Promise<SearchJobSnapshot> {
  const { jobId } = await valueOf<{ jobId: string }>(
    await api('search/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.searchJob(keyword, ids)),
    }),
  )
  for (let i = 0; i < 500; i += 1) {
    const { job } = await valueOf<JobEnvelope<SearchJobSnapshot>>(await api('search/job-status?since=0'))
    if (job !== null && job.id === jobId && job.phase !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('搜索任务未在限时内收尾')
}

function groupOf(snapshot: SearchJobSnapshot, host: string): SearchGroup {
  return must(
    snapshot.added.find((group) => group.sourceName === host),
    `${host} 的搜索分组`,
  )
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-search-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL) => {
        const url = new URL(requestUrl(input))
        noteSearch(url.toString())
        if (url.host === 'a.example') {
          return new Response(SEARCH_A, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.host === 'b.example') {
          if (holdB !== undefined) await holdB
          return new Response(SEARCH_B, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.host === 'fail.example') {
          return new Response('site down', { status: 500, headers: { 'content-type': 'text/plain' } })
        }
        return new Response('', { status: 404 })
      },
    }),
  )
  ;({ base, close } = await startServer(svc))

  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bodies.import([
          { name: 'a.json', text: JSON.stringify(sourceOf('A站', A)) },
          { name: 'b.json', text: JSON.stringify(sourceOf('B站', B)) },
          { name: 'fail.json', text: JSON.stringify(sourceOf('故障站', FAIL)) },
        ]),
      ),
    }),
  )
  expect(await waitImport(api, started.jobId)).toMatchObject({
    kind: 'import',
    phase: 'done',
    counts: { ok: 3, failed: 0 },
  })
  for (const source of await valueOf<SourcePublic[]>(await api('sources'))) {
    sourceIds[source.name] = source.id
  }
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('聚合搜索主链路：多源后台任务 → 相关性分档 → 按书归并 → 游标读快照', () => {
  it('① 导入三家后参与计划与源清单同源：三家都在参与集', async () => {
    const plan = await valueOf<SearchPlan>(await api(ROUTES.searchPlan.path))
    expect(new Set(plan.sourceIds)).toEqual(new Set([sourceIds['A站'], sourceIds['B站'], sourceIds['故障站']]))
  })

  it('② 后台任务终态：三组都到齐，失败源只写自己那一组', async () => {
    const snapshot = await runSearch('斗罗')
    expect(snapshot).toMatchObject({
      keyword: '斗罗',
      phase: 'done',
      cancelled: false,
      total: 3,
      done: 3,
      next: 3,
    })
    expect(snapshot.added).toHaveLength(3)

    const failed = groupOf(snapshot, '故障站')
    expect(failed.status).toBe('unverified')
    expect(failed.hits).toEqual([])
    expect(failed.error?.code).toBe('FetchError')
    expect(failed.error?.message).toContain('请求失败 500')

    // 失败源不影响另两家：命中条数与书名照旧
    expect(groupOf(snapshot, 'A站').hits.map((hit) => hit.title)).toEqual(['斗罗', '斗罗大陆'])
    expect(groupOf(snapshot, 'B站').hits.map((hit) => hit.title)).toEqual(['斗罗', '无关书'])
    expect(groupOf(snapshot, 'A站').error).toBeUndefined()
    expect(groupOf(snapshot, 'B站').error).toBeUndefined()
  })

  it('③ 相关性分档与按书归并吃同一份快照：失败组不进视图，同书跨源合成一本', async () => {
    const snapshot = await runSearch('斗罗')
    const summary = summarizeRound('斗罗', snapshot.added)
    expect(summary.counts).toEqual({
      searched: 3,
      answered: 2,
      failed: 1,
      hits: 4,
      kept: 3, // 斗罗(exact×2) + 斗罗大陆(contains)；「无关书」落 suspect
      suspect: 1,
    })

    const merged = mergeBooks('斗罗', snapshot.added)
    expect(merged.total).toBe(2)
    const first = pick(merged.books, 0)
    expect(first).toMatchObject({ title: '斗罗', author: '唐家', relevance: 'exact', sourceCount: 2 })
    expect(new Set(first.sources.map((source) => source.sourceName))).toEqual(new Set(['A站', 'B站']))
    const second = pick(merged.books, 1)
    expect(second).toMatchObject({ title: '斗罗大陆', relevance: 'contains', sourceCount: 1 })
    // suspect 不进归并视图（只换位置不删：它在 counts.suspect 里还留着）
    expect(merged.books.some((book) => book.title === '无关书')).toBe(false)
  })

  it('④ 游标：`since=next` 只回增量，超前游标给空增量而不报错', async () => {
    const snapshot = await runSearch('斗罗')
    expect(snapshot.next).toBe(3)

    const tail = await valueOf<JobEnvelope<SearchJobSnapshot>>(await api(`search/job-status?since=${snapshot.next}`))
    expect(must(tail.job, '增量快照')).toMatchObject({ id: snapshot.id, phase: 'done', done: 3, next: 3 })
    expect(must(tail.job, '增量快照').added).toEqual([])

    const beyond = await valueOf<JobEnvelope<SearchJobSnapshot>>(await api('search/job-status?since=99'))
    expect(must(beyond.job, '超前游标快照')).toMatchObject({ phase: 'done', next: 3 })
    expect(must(beyond.job, '超前游标快照').added).toEqual([])
  })

  it('界面显式空数组不限制参与集，整轮计数与缺省一致', async () => {
    const snapshot = await runSearch('斗罗', [])
    expect(snapshot).toMatchObject({ total: 3, done: 3, phase: 'done' })
    expect(snapshot.added.map((g) => g.sourceName).sort()).toEqual(['A站', 'B站', '故障站'])
  })

  it('⑤ 点名收窄：重复 id 只请求一次，未知 id 跳过，未被点名的站一个请求都不发', async () => {
    const beforeA = searchesByHost.get('a.example') ?? 0
    const beforeB = searchesByHost.get('b.example') ?? 0
    const beforeFail = searchesByHost.get('fail.example') ?? 0

    const a = must(sourceIds['A站'], 'A 站 id')
    const snapshot = await runSearch('斗罗', [a, 'missing', a])
    expect(snapshot).toMatchObject({ total: 1, done: 1, phase: 'done' })
    expect(groupOf(snapshot, 'A站').hits).toHaveLength(2)
    expect(searchesByHost.get('a.example')).toBe(beforeA + 1)
    expect(searchesByHost.get('b.example')).toBe(beforeB)
    expect(searchesByHost.get('fail.example')).toBe(beforeFail)
  })

  it('搜索切轮时，已连接的 SSE 直接收到新轮和它的首组，不因旧轮收尾而断开', async () => {
    const gate = deferred<undefined>()
    holdB = gate.promise
    try {
      const { jobId } = await valueOf<{ jobId: string }>(
        await api(ROUTES.searchJob.path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodies.searchJob('甲')),
        }),
      )
      await vi.waitFor(() => expect(svc.searchJobSnapshot()).toMatchObject({ id: jobId, done: 2, phase: 'running' }))
      const stream = await api(ROUTES.searchJobStream.path, { signal: AbortSignal.timeout(5000) })
      const next = await runSearch('斗罗', [must(sourceIds['A站'], 'A站')])
      const frames = (await stream.text())
        .trim()
        .split('\n\n')
        .map((line) => (JSON.parse(line.slice('data: '.length)) as JobEnvelope<SearchJobSnapshot>).job)
      expect(frames[0]).toMatchObject({ id: jobId, phase: 'running', next: 2 })
      expect(frames[1]).toMatchObject({ id: next.id, phase: 'running', next: 0 })
      expect(frames.flatMap((job) => (job?.id === next.id ? job.added : []))).toEqual(next.added)
      expect(frames.at(-1)).toMatchObject({ id: next.id, phase: 'done' })
    } finally {
      holdB = undefined
      gate.resolve(undefined)
    }
  })

  it('同一关键词的新轮仍在运行，错误或过期的停止请求不生效，同轮停止保留已返回的组', async () => {
    const old = await runSearch('斗罗')
    const gate = deferred<undefined>()
    holdB = gate.promise
    try {
      const post = (path: string, body: unknown) =>
        api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const stop = (id: string) => post(ROUTES.searchJobCancel.path, bodies.jobCancel(id))
      const status = async () =>
        must((await valueOf<JobEnvelope<SearchJobSnapshot>>(await api(ROUTES.searchJobStatus.path))).job, '搜索快照')
      const { jobId } = await valueOf<{ jobId: string }>(await post(ROUTES.searchJob.path, bodies.searchJob('斗罗')))
      await vi.waitFor(async () => expect(await status()).toMatchObject({ id: jobId, done: 2, phase: 'running' }))
      expect((await post(ROUTES.searchJobCancel.path, {})).status).toBe(400)
      expect(await valueOf(await stop(old.id))).toEqual({ cancelled: false })
      const before = await status()
      expect(before).toMatchObject({ id: jobId, phase: 'running', cancelled: false })
      expect(await valueOf(await stop(jobId))).toEqual({ cancelled: true })
      expect(await status()).toMatchObject({ id: jobId, done: 2, cancelled: true, added: before.added })
    } finally {
      holdB = undefined
      gate.resolve(undefined)
    }
  })

  it('⑥ 点名的源全不在参与集：total=0 且零请求，不落回「空即全部」', async () => {
    const before = [...searchesByHost.values()].reduce((sum, n) => sum + n, 0)
    const snapshot = await runSearch('斗罗', ['not-a-participant'])
    expect(snapshot).toMatchObject({ total: 0, done: 0, phase: 'done', added: [] })
    expect([...searchesByHost.values()].reduce((sum, n) => sum + n, 0)).toBe(before)
  })
})
