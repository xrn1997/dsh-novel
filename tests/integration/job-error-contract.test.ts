import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { bodies, ROUTES, SEARCH_JOB_RETENTION_MS } from '@dsh-novel/shared/wire.js'
import type {
  ApiEnvelope,
  CancelReceipt,
  HealthReport,
  JobEnvelope,
  JobState,
  SearchJobSnapshot,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { deferred } from '../support/async.js'
import type { Deferred } from '../support/async.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { envelopeOf, errorOf, requestUrl, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 任务与错误契约（只走 `/novel-api` 公开路由）：
 * 后台搜索任务提交 → 终态快照可读；取消后读口如实报终态；保留期过后读口如实报「没有这一轮」；
 * 未知路由 404 / 方法不符 405 / 跨界 POST 被同源 fence 403；错误信封形状与 wire 一致。
 *
 * 等待一律由任务状态推进：搜索用 SSE 的终帧（服务端到终态就关流），导入用 `sources/job-status`
 * 直到 phase 不再是 running；不睡固定时长。时间边界只在保留期用例里用只假 `Date` 的替身。
 */

const BASE = 'https://s.com'
const SEARCH_HTML = '<html><body><div class="b"><a href="/book/1/">斗罗</a><span>唐家</span></div></body></html>'

const rawSource = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleContent: '@css:#content@text',
}

let svc: ReadingService, base: string, close: () => Promise<void>
/** 非 null 时下一次抓取被这个手动落定的 promise 挡住：用来把搜索轮次钉在 running（取消用例） */
let gate: Deferred<void> | null = null

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

async function waitSourceJob(jobId: string): Promise<JobState> {
  for (let i = 0; i < 2000; i += 1) {
    const { job } = await valueOf<JobEnvelope<JobState>>(await api('sources/job-status'))
    if (job !== null && job.id === jobId && job.phase !== 'running') return job
    await new Promise<void>((resolve) => {
      setImmediate(resolve)
    })
  }
  throw new Error('导入任务未在限时内收尾')
}

async function submitSearch(keyword: string): Promise<string> {
  const { jobId } = await valueOf<{ jobId: string }>(
    await api('search/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keyword }),
    }),
  )
  return jobId
}

async function snapshots(since = 0): Promise<SearchJobSnapshot | null> {
  const { job } = await valueOf<JobEnvelope<SearchJobSnapshot>>(await api(`search/job-status?since=${since}`))
  return job
}

/** 读一条 SSE 到服务端关流（终态才关；不自己掐表）——帧体就是状态查询的那一份快照。 */
async function readSse(res: Response): Promise<SearchJobSnapshot[]> {
  const reader = must(res.body, 'SSE 响应体').getReader()
  const dec = new TextDecoder()
  const out: SearchJobSnapshot[] = []
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let at = buf.indexOf('\n\n')
    while (at >= 0) {
      const chunk = buf.slice(0, at)
      buf = buf.slice(at + 2)
      const line = chunk.split('\n').find((l) => l.startsWith('data: '))
      if (line !== undefined) out.push((JSON.parse(line.slice(6)) as { job: SearchJobSnapshot }).job)
      at = buf.indexOf('\n\n')
    }
  }
  return out
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-jobs-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL) => {
        // 门控只对本次搜索那一发生效：先挡在抓取边界上，取消用例才能撞见 running
        const held = gate
        if (held !== null) await held.promise
        return requestUrl(input).includes('/search')
          ? new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
          : new Response('', { status: 404 })
      },
    }),
  )
  ;({ base, close } = await startServer(svc))

  // 种一家可参搜的源：导入任务同样用状态推进到收尾
  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ name: 's.json', text: JSON.stringify(rawSource) }] }),
    }),
  )
  const job = await waitSourceJob(started.jobId)
  expect(job).toMatchObject({ phase: 'done', counts: { ok: 1 } })
  const sources = await valueOf<SourcePublic[]>(await api('sources'))
  expect(pick(sources, 0)).toMatchObject({ name: 'S', enabled: true })
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('任务契约：提交 → 终态；取消 / 过期后读口如实作答', () => {
  it('① 从未提交过搜索：状态读口如实给 job:null，不拿空结果冒充一轮', async () => {
    const res = await api('search/job-status')
    expect(res.status).toBe(200)
    const envelope = await envelopeOf<JobEnvelope<SearchJobSnapshot>>(res)
    expect(envelope.ok).toBe(true)
    expect(must(envelope.value, '状态信封').job).toBeNull()
  })

  it('② 提交 → SSE 终帧 → 状态快照可整轮读回（结果在终态后仍保留）', async () => {
    const jobId = await submitSearch('斗罗')

    const stream = await api('search/job-stream?since=0')
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const frames = await readSse(stream)
    expect(frames.length).toBeGreaterThanOrEqual(1)
    const done = pick(frames, frames.length - 1)
    expect(done).toMatchObject({
      id: jobId,
      keyword: '斗罗',
      phase: 'done',
      cancelled: false,
      total: 1,
      done: 1,
      next: 1,
    })
    expect(pick(pick(done.added, 0).hits, 0)).toMatchObject({ title: '斗罗', author: '唐家' })

    // 终态之后读口照旧可读：后台任务的结果由服务端持有，关掉界面也不丢
    const snapshot = must(await snapshots(), '终态快照')
    expect(snapshot).toMatchObject({ id: jobId, keyword: '斗罗', phase: 'done', done: 1 })
    expect(snapshot.added).toHaveLength(1)
    // 游标语义：已收到的组数之后是零增量，不是重复整轮
    const tail = must(await snapshots(1), '增量快照')
    expect(tail.added).toEqual([])
    expect(tail.next).toBe(1)
  })

  it('③ 取消在途轮次：立即进终态、回执 true；读口如实报「已取消」，不装成还在跑', async () => {
    gate = deferred()
    try {
      const jobId = await submitSearch('取消中的搜索')
      const running = must(await snapshots(), '在途快照')
      expect(running).toMatchObject({ id: jobId, phase: 'running', cancelled: false })

      const cancel = async () =>
        valueOf<CancelReceipt>(
          await api(ROUTES.searchJobCancel.path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bodies.searchJobCancel(jobId)),
          }),
        )
      expect(await cancel()).toEqual({ cancelled: true })

      const settled = must(await snapshots(), '取消后的快照')
      expect(settled).toMatchObject({ id: jobId, phase: 'failed', cancelled: true })
      expect(settled.error).toContain('用户停止了搜索')
      expect(settled.finishedAt).toBeTypeOf('number')

      // 再点一次是空操作，不是第二次结算
      expect(await cancel()).toEqual({ cancelled: false })
    } finally {
      // 放行在途抓取，取消后的终态不许被「回来的一发」复活
      const held = must(gate, '取消用例的门控')
      gate = null
      held.resolve()
      await new Promise<void>((resolve) => {
        setImmediate(resolve)
      })
    }
    expect(must(await snapshots(), '放行后的快照')).toMatchObject({ phase: 'failed', cancelled: true })
  })

  it('④ 保留期过后：读口如实报 null（「此刻没有这一轮」），不臆造空 groups', async () => {
    // 只假 Date：HTTP、fs、事件循环全走真实实现，时间边界是唯一替身
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const expiredNow = Date.now() + SEARCH_JOB_RETENTION_MS + 1_000
      vi.setSystemTime(expiredNow)
      const res = await api('search/job-status')
      expect(res.status).toBe(200)
      const envelope = await envelopeOf<JobEnvelope<SearchJobSnapshot>>(res)
      expect(envelope.ok).toBe(true)
      expect(must(envelope.value, '过期后的状态信封').job).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('错误契约：信封形状、404/405、同源 fence', () => {
  it('⑤ 未知路由 404、方法不符 405、坏 body 400：错误信封与 wire 同形', async () => {
    const unknown = await api('does/not/exist')
    expect(unknown.status).toBe(404)
    expect(unknown.headers.get('content-type')).toContain('application/json')
    const notFound = await errorOf(unknown)
    expect(notFound).toEqual({ code: 'NotFound', message: '未知路由: GET /novel-api/does/not/exist' })

    const wrongMethod = await api('search/job')
    expect(wrongMethod.status).toBe(405)
    const mismatch = await errorOf(wrongMethod)
    expect(mismatch.code).toBe('MethodNotAllowed')
    expect(mismatch.message).toContain('需 POST')

    const badBody = await api('search/job', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(badBody.status).toBe(400)
    expect(await errorOf(badBody)).toMatchObject({ code: 'BadRequest', message: '缺 body 字段 keyword' })

    // 成功信封：ok:true + value，且不带 error 键
    const health = await valueOf<HealthReport>(await api(''))
    expect(health).toEqual({ name: 'dsh-novel', apiVersion: 1 })
    const healthEnvelope: ApiEnvelope<HealthReport> = await envelopeOf<HealthReport>(await api(''))
    expect(healthEnvelope).toMatchObject({ ok: true })
    expect(healthEnvelope.value).toEqual(health)
    expect(healthEnvelope.error).toBeUndefined()
  })

  it('⑥ 跨源 POST 被同源 fence 拒绝（403 Forbidden），同源发照常进路由', async () => {
    const body = JSON.stringify({ files: [{ name: 'x.json', text: '{}' }] })
    const crossOrigin = await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body,
    })
    expect(crossOrigin.status).toBe(403)
    const denied = await errorOf(crossOrigin)
    expect(denied.code).toBe('Forbidden')
    expect(denied.message).toContain('非受信来源')
    expect(denied.message).toContain('Origin')
    // 被拒的 POST 没有落到导入臂：源清单不变
    expect(await valueOf<SourcePublic[]>(await api('sources'))).toHaveLength(1)

    // 对照组：同源 Origin 放行，坏 body 由路由层报 400（不是 403）——fence 只拦跨源
    const sameOrigin = await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(base).origin },
      body: '{}',
    })
    expect(sameOrigin.status).toBe(400)
    expect((await errorOf(sameOrigin)).code).toBe('BadRequest')
  })
})
