import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { bodies, ROUTES, SEARCH_JOB_RETENTION_MS } from '@dsh-novel/shared/wire.js'
import type {
  ApiEnvelope,
  CancelReceipt,
  HealthReport,
  JobEnvelope,
  SearchJobSnapshot,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { deferred } from '../support/async.js'
import { readingApi, readSearchFrames, envelopeOf, errorOf, valueOf } from '../server/api/helpers.js'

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

async function searchApi(beforeResponse?: () => Promise<void>) {
  const { api, importSource } = await readingApi(async (url) => {
    await beforeResponse?.()
    return url.includes('/search') ? SEARCH_HTML : null
  })
  expect(await importSource(rawSource)).toMatchObject({ phase: 'done', counts: { ok: 1 } })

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
  return { api, submitSearch, snapshots }
}

describe('搜索任务的状态和期限', () => {
  it('首次提交前没有任务，SSE 结束后能读回整轮，保留期结束后回到空状态', async () => {
    const { api, submitSearch, snapshots } = await searchApi()
    const res = await api('search/job-status')
    expect(res.status).toBe(200)
    const envelope = await envelopeOf<JobEnvelope<SearchJobSnapshot>>(res)
    expect(envelope.ok).toBe(true)
    expect(must(envelope.value, '状态信封').job).toBeNull()
    const jobId = await submitSearch('斗罗')

    const stream = await api('search/job-stream?since=0')
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const frames = await readSearchFrames(stream)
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
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.now() + SEARCH_JOB_RETENTION_MS + 1_000)
      expect(await snapshots()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('取消在途轮次立即进入终态，迟到的响应不能复活任务', async () => {
    const started = deferred<undefined>()
    const gate = deferred<undefined>()
    const { api, submitSearch, snapshots } = await searchApi(() => {
      started.resolve(undefined)
      return gate.promise
    })
    try {
      const jobId = await submitSearch('取消中的搜索')
      await started.promise
      const running = must(await snapshots(), '在途快照')
      expect(running).toMatchObject({ id: jobId, phase: 'running', cancelled: false })

      const cancel = async () =>
        valueOf<CancelReceipt>(
          await api(ROUTES.searchJobCancel.path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bodies.jobCancel(jobId)),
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
      gate.resolve(undefined)
      await setImmediate()
    }
    expect(must(await snapshots(), '放行后的快照')).toMatchObject({ phase: 'failed', cancelled: true })
  })
})

describe('错误契约：信封形状、404/405、同源 fence', () => {
  it('未知路由 404、方法不符 405、坏 body 400 时返回错误信封', async () => {
    const { api } = await readingApi()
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
    const healthEnvelope: ApiEnvelope<HealthReport> = await envelopeOf<HealthReport>(await api(''))
    expect(healthEnvelope).toMatchObject({ ok: true, value: { name: 'dsh-novel', apiVersion: 1 } })
    expect(healthEnvelope.error).toBeUndefined()
  })

  it('跨源 POST 拒绝且未启动导入，同源请求照常进入路由', async () => {
    const { api } = await readingApi()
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
    expect(await valueOf<JobEnvelope<unknown>>(await api('sources/job-status'))).toEqual({ job: null })

    // 对照组：同源 Origin 放行，坏 body 由路由层报 400（不是 403）——fence 只拦跨源
    const sameOrigin = await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(crossOrigin.url).origin },
      body: '{}',
    })
    expect(sameOrigin.status).toBe(400)
    expect((await errorOf(sameOrigin)).code).toBe('BadRequest')
  })
})
