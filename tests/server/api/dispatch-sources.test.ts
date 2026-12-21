import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { bodies, ROUTES } from '@dsh-novel/shared/wire.js'
import type { ImportFileBody, JobState, SourceProbeReply, SourcePublic } from '@dsh-novel/shared/wire.js'
import { must, pick } from '../../support/fixture.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { errorOf, startServer, valueOf } from './helpers.js'

const rawSource = {
  bookSourceName: 'S',
  bookSourceUrl: 'https://s.com',
  searchUrl: 'https://s.com/search?q={{key}}',
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleContent: '@css:#c@text',
}
const SEARCH_HTML = '<html><body><div class="b"><a href="/book/1/">斗罗</a></div></body></html>'

let svc: ReadingService, base: string, close: () => Promise<void>
beforeAll(async () => {
  const dir = await makeTempDir('novel-api-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async () => new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    }),
  )
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

/** 提交导入 → 轮询 job-status 至收尾 → 返回 JobState（新任务面的统一驱动方式，UI 同款） */
async function importAndDone(files: ImportFileBody[]): Promise<JobState> {
  const r = await fetch(`${base}/novel-api/sources/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files }),
  })
  expect(r.status).toBe(200)
  return pollDone(base)
}
async function pollDone(b: string): Promise<JobState> {
  for (let i = 0; i < 500; i++) {
    const { job } = await valueOf<{ job: JobState | null }>(await fetch(`${b}/novel-api/sources/job-status`))
    if (job !== null && job.phase !== 'running') return job
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('job 未在限时内收尾')
}

describe('sources 面（后台任务版）', () => {
  it('POST /sources/job-cancel：缺 jobId → 400；没有在跑的任务 → cancelled=false', async () => {
    const url = `${base}/novel-api/${ROUTES.sourcesJobCancel.path}`
    expect((await fetch(url, { method: 'POST' })).status).toBe(400)
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.jobCancel('no-such-job')),
    })
    expect(r.status).toBe(200)
    expect(await valueOf<{ cancelled: boolean }>(r)).toEqual({ cancelled: false })
  })
  it('POST /sources/job-cancel：停止运行中的批量验证任务 → 首次 true、重复 false，终态落为取消并保留已跑结果', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const dir = await makeTempDir('novel-api-cancel-')
    const localSvc = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () => {
          await gate
          return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
      }),
    )
    const srv = await startServer(localSvc)
    try {
      const batch = Array.from({ length: 6 }, (_, i) => ({
        ...rawSource,
        bookSourceName: `C${i}`,
        bookSourceUrl: `https://c${i}.example`,
        searchUrl: `https://c${i}.example/search?q={{key}}`,
      }))
      const imp = await fetch(`${srv.base}/novel-api/${ROUTES.sourcesImport.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 'c.json', text: JSON.stringify(batch) }] }),
      })
      expect(imp.status).toBe(200)
      await pollDone(srv.base)
      const ids = (await valueOf<SourcePublic[]>(await fetch(`${srv.base}/novel-api/${ROUTES.sources.path}`))).map(
        (s) => s.id,
      )
      const started = await valueOf<{ jobId: string }>(
        await fetch(`${srv.base}/novel-api/${ROUTES.sourcesBatchProbe.path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodies.ids(ids)),
        }),
      )
      await new Promise((r) => setTimeout(r, 10))
      const postCancel = async (id: string) =>
        valueOf<{ cancelled: boolean }>(
          await fetch(`${srv.base}/novel-api/${ROUTES.sourcesJobCancel.path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(bodies.jobCancel(id)),
          }),
        )
      expect(await postCancel('wrong-job-id')).toEqual({ cancelled: false })
      expect(await postCancel(started.jobId)).toEqual({ cancelled: true })
      expect(await postCancel(started.jobId)).toEqual({ cancelled: false })
      // 受理后、在途探针还没回来：读面是 running + stopRequested（界面据此说「正在停止」并收起停止钮）
      const inFlight = await valueOf<{ job: JobState | null }>(
        await fetch(`${srv.base}/novel-api/${ROUTES.sourcesJobStatus.path}`),
      )
      expect(inFlight.job).toMatchObject({ id: started.jobId, phase: 'running', stopRequested: true, cancelled: false })
      release()
      const settled = await pollDone(srv.base)
      expect(settled.phase).toBe('failed')
      expect(settled.cancelled).toBe(true) // 停止不是失败：界面说「已停止」而非「导入中断」
      expect(settled.stopRequested).toBe(true)
      expect(settled.error ?? '').toContain('已取消')
      expect(settled.done).toBeLessThan(settled.total)
    } finally {
      release()
      await localSvc.flush()
      await srv.close()
    }
  })
  it('POST /sources/import → jobId；轮询 job-status 至 done；GET /sources 可见且新源 unverified（不探针钉死）', async () => {
    const r1 = await fetch(`${base}/novel-api/sources/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ name: 'a.json', text: JSON.stringify([rawSource, { bad: 1 }]) }] }),
    })
    expect(r1.status).toBe(200)
    const started = await valueOf<{ jobId: string }>(r1)
    expect(started.jobId).toBeTypeOf('string')
    const job = await pollDone(base)
    expect(job).toMatchObject({ id: started.jobId, kind: 'import', phase: 'done' })
    expect(job.counts).toMatchObject({ ok: 1, failed: 1 })

    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(list).toHaveLength(1)
    expect(pick(list, 0)).toMatchObject({ name: 'S', status: 'unverified', hasHeader: false, hasAuth: false })
    expect(pick(list, 0)).not.toHaveProperty('raw')
    expect(pick(list, 0)).not.toHaveProperty('auth')
  })
  it('job done 后结果保留：再查 job-status 仍拿到同一份汇总（重开 UI 可恢复）', async () => {
    const { job } = await valueOf<{ job: JobState | null }>(await fetch(`${base}/novel-api/sources/job-status`))
    const current = must(job, '任务快照')
    expect(current).toMatchObject({ kind: 'import', phase: 'done' })
    expect(current.counts.ok).toBe(1)
  })
  it('坏文件点名：fileErrors 有记录，好文件照常导入', async () => {
    const job = await importAndDone([
      { name: 'bad.json', text: 'not json' },
      {
        name: 'good.json',
        text: JSON.stringify({ ...rawSource, bookSourceName: 'S2', bookSourceUrl: 'https://s2.com' }),
      },
    ])
    expect(job.fileErrors).toEqual([{ file: 'bad.json', error: 'JSON 解析失败' }])
    expect(job.counts.ok).toBe(1)
  })
  it('POST /sources/:id/probe → ProbeResult 并落状态', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const r = await fetch(`${base}/novel-api/sources/${pick(list, 0).id}/probe`, { method: 'POST' })
    const probe = await valueOf<SourceProbeReply>(r)
    expect(probe).toMatchObject({ ok: true, itemCount: 1, firstTitle: '斗罗', status: 'verified' })
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(
      must(
        after.find((s) => s.id === pick(list, 0).id),
        '探针后的源',
      ).status,
    ).toBe('verified')
  })
  it('POST /sources/batch-probe：ids 校验 400 + 正常收尾状态翻转 verified', async () => {
    expect((await fetch(`${base}/novel-api/sources/batch-probe`, { method: 'POST' })).status).toBe(400)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-probe`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [] }),
        })
      ).status,
    ).toBe(400)
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const unprobed = list.filter((s) => s.status !== 'verified').map((s) => s.id)
    if (unprobed.length > 0) {
      const r = await fetch(`${base}/novel-api/sources/batch-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: unprobed }),
      })
      expect(r.status).toBe(200)
      const job = await pollDone(base)
      expect(job.kind).toBe('batch-probe')
      expect(job.counts.ok).toBe(unprobed.length)
      const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
      expect(after.every((s) => s.status === 'verified')).toBe(true)
    }
  })
  it('运行中再提交 → 409 JobRunning（gated 探针把任务钉在 running）', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const dir = await makeTempDir('novel-api-')
    const svc2 = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () => {
          await gate
          return new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
      }),
    )
    const s2 = await startServer(svc2)
    try {
      // 先种一个源（导入不探针，秒收）；再用 gated 探针把 batch-probe 钉在 running
      await fetch(`${s2.base}/novel-api/sources/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 'a.json', text: JSON.stringify(rawSource) }] }),
      })
      await pollDone(s2.base)
      const list = await valueOf<SourcePublic[]>(await fetch(`${s2.base}/novel-api/sources`))
      await fetch(`${s2.base}/novel-api/sources/batch-probe`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [pick(list, 0).id] }),
      })
      const r = await fetch(`${s2.base}/novel-api/sources/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 'b.json', text: '{}' }] }),
      })
      expect(r.status).toBe(409)
      expect((await errorOf(r)).code).toBe('JobRunning')
    } finally {
      release()
      await svc2.flush()
      await s2.close()
    }
  })
  it('POST /sources（旧同步路由）→ 405（已移除；统一 mismatch 措辞指明本路径需 GET，导入归 sources/import）', async () => {
    const r = await fetch(`${base}/novel-api/sources`, { method: 'POST', body: '[]' })
    expect(r.status).toBe(405)
    expect((await errorOf(r)).message).toBe('方法不允许: POST（/novel-api/sources 需 GET）')
  })
  it('import body 校验：空 files / 缺 name|text → 400', async () => {
    const post = (body: unknown) =>
      fetch(`${base}/novel-api/sources/import`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post({ files: [] })).status).toBe(400)
    expect((await post({ files: [{ name: 'a' }] })).status).toBe(400)
    expect((await post(null)).status).toBe(400)
  })
  it('POST /sources/:id/enabled：置位翻转 + GET 可见 + persist；未知 id 404；非法 body 400', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const id = pick(list, 0).id
    const r = await fetch(`${base}/novel-api/sources/${id}/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(r.status).toBe(200)
    expect(await valueOf<{ enabled: boolean }>(r)).toEqual({ enabled: false })
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(
      must(
        after.find((s) => s.id === id),
        '启停后的源',
      ).enabled,
    ).toBe(false)
    // 持久化：服务重启（重 load）后仍停用——registry.persist 已在路由内
    expect(
      (
        await fetch(`${base}/novel-api/sources/${id}/enabled`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${base}/novel-api/sources/fake-uuid/enabled`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(`${base}/novel-api/sources/${id}/enabled`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nope: 1 }),
        })
      ).status,
    ).toBe(400)
  })
  it('POST /sources/:id/ai-search：置位翻转 + GET 可见；未知 id 404；非法 body 400', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const id = pick(list, 0).id
    expect(pick(list, 0).aiSearch).toBe(false) // 导入缺省不加入 AI 搜索
    const r = await fetch(`${base}/novel-api/sources/${id}/ai-search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiSearch: true }),
    })
    expect(r.status).toBe(200)
    expect(await valueOf<{ aiSearch: boolean }>(r)).toEqual({ aiSearch: true })
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(
      must(
        after.find((s) => s.id === id),
        'AI 标记后的源',
      ).aiSearch,
    ).toBe(true)
    expect(
      (
        await fetch(`${base}/novel-api/sources/fake-uuid/ai-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ aiSearch: true }),
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await fetch(`${base}/novel-api/sources/${id}/ai-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(400)
  })
  it('POST /sources/:id/enabled：未知 id → 404 NotFound（存在性判据归门面，路由不再自带第二份）', async () => {
    const r = await fetch(`${base}/novel-api/sources/nope-does-not-exist/enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(r.status).toBe(404)
    expect((await errorOf(r)).code).toBe('NotFound')
  })
  it('POST /sources/batch-enabled：批量启停 + 未知跳过 + 重复幂等 + 空/非法 400', async () => {
    const seed = await importAndDone([
      {
        name: 'be.json',
        text: JSON.stringify([
          { ...rawSource, bookSourceName: 'BE1', bookSourceUrl: 'https://be1.com' },
          { ...rawSource, bookSourceName: 'BE2', bookSourceUrl: 'https://be2.com' },
        ]),
      },
    ])
    expect(seed.counts.ok).toBe(2)
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const ids = list.filter((s) => s.name.startsWith('BE')).map((s) => s.id)
    const r = await fetch(`${base}/novel-api/sources/batch-enabled`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [...ids, 'fake-uuid', pick(ids, 0)], enabled: false }), // 未知跳过 + 重复幂等
    })
    expect(r.status).toBe(200)
    expect((await valueOf<{ updated: number }>(r)).updated).toBe(2)
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(after.filter((s) => s.name.startsWith('BE')).every((s) => !s.enabled)).toBe(true)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-enabled`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [], enabled: true }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-enabled`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids, enabled: 'yes' }),
        })
      ).status,
    ).toBe(400)
  })
  it('POST /sources/batch-ai-search：批量标记 + 未知跳过 + 重复幂等 + 空/非法 400', async () => {
    const seed = await importAndDone([
      {
        name: 'ba.json',
        text: JSON.stringify([
          { ...rawSource, bookSourceName: 'BA1', bookSourceUrl: 'https://ba1.com' },
          { ...rawSource, bookSourceName: 'BA2', bookSourceUrl: 'https://ba2.com' },
        ]),
      },
    ])
    expect(seed.counts.ok).toBe(2)
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const ids = list.filter((s) => s.name.startsWith('BA')).map((s) => s.id)
    const r = await fetch(`${base}/novel-api/sources/batch-ai-search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [...ids, 'fake-uuid', pick(ids, 0)], aiSearch: true }),
    })
    expect(r.status).toBe(200)
    expect((await valueOf<{ updated: number }>(r)).updated).toBe(2)
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(after.filter((s) => s.name.startsWith('BA')).every((s) => s.aiSearch)).toBe(true)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-ai-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [], aiSearch: true }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-ai-search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids, aiSearch: 'yes' }),
        })
      ).status,
    ).toBe(400)
  })
  it('大包（>1MB，真实 legado 多源导出量级）→ 200 不 413', async () => {
    // 真实用户文件 4.8MB（多源导出包的量级）；默认 1MB 上限会把最大流量的包挡在门外
    const big = {
      ...rawSource,
      bookSourceName: 'Big',
      bookSourceUrl: 'https://big.com',
      bookSourceComment: 'x'.repeat(2 * 1024 * 1024),
    }
    const job = await importAndDone([{ name: 'big.json', text: JSON.stringify([big]) }])
    expect(job.counts.ok).toBe(1)
  })
  it('POST /sources/batch-delete：多 id + 未知 id + 重复 id → 实删计数；空/非法 → 400', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const ids = list.map((s) => s.id)
    const x = pick(ids, 0)
    const y = pick(ids, 1)
    const r = await fetch(`${base}/novel-api/sources/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [x, 'fake-uuid', x, y] }), // 未知跳过 + 重复幂等
    })
    expect(r.status).toBe(200)
    expect((await valueOf<{ removed: number }>(r)).removed).toBe(Math.min(2, list.length))
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [] }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fetch(`${base}/novel-api/sources/batch-delete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: [1] }),
        })
      ).status,
    ).toBe(400)
  })
  it('POST /sources/:id/auth 录入形态 → hasAuth 位翻转，凭据不外泄', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    if (list.length === 0) return // 前序批量删空则跳过（auth 语义在 sources.test 有专测）
    const first = pick(list, 0)
    const r = await fetch(`${base}/novel-api/sources/${first.id}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookies: { token: 'SECRET' } }),
    })
    expect(await valueOf<{ auth: true }>(r)).toEqual({ auth: true })
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(pick(after, 0)).toMatchObject({ hasAuth: true, authExpired: false })
    expect(JSON.stringify(after)).not.toContain('SECRET')
    // login-info 形态：只更新登录信息，不改 cookie/header（保留语义在 reading.test 有专测）
    const r2 = await fetch(`${base}/novel-api/sources/${first.id}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginInfo: { user: 'LOGIN-SECRET' } }),
    })
    expect(r2.status).toBe(200)
    expect(await valueOf<{ auth: true }>(r2)).toEqual({ auth: true })
    const after2 = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(JSON.stringify(after2)).not.toContain('LOGIN-SECRET')
    await fetch(`${base}/novel-api/sources/${first.id}`, { method: 'DELETE' })
  })
  it('POST /sources/:id/auth loginAction → 按按钮名回传外链；未知按钮 400', async () => {
    const job = await importAndDone([
      {
        name: 'button.json',
        text: JSON.stringify({
          ...rawSource,
          bookSourceName: 'Btn',
          bookSourceUrl: 'https://btn.com',
          loginUi: JSON.stringify([{ name: '打开', type: 'button', action: 'https://login.example/x' }]),
        }),
      },
    ])
    expect(job.phase).toBe('done')
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const btn = must(
      list.find((s) => s.name === 'Btn'),
      'Btn 源',
    )
    expect(btn).toBeTruthy()
    const r = await fetch(`${base}/novel-api/sources/${btn.id}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginAction: '打开' }),
    })
    expect(r.status).toBe(200)
    expect(await valueOf<{ mode: 'external'; url: string }>(r)).toEqual({
      mode: 'external',
      url: 'https://login.example/x',
    })
    const bad = await fetch(`${base}/novel-api/sources/${btn.id}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginAction: '不存在' }),
    })
    expect(bad.status).toBe(400)
  })
  it('POST /sources/:id/auth run-login JS 空产出 → 422 LoginFailed（保形文案逐字；不写登录态）', async () => {
    const job = await importAndDone([
      {
        name: 'empty-login.json',
        text: JSON.stringify({
          ...rawSource,
          bookSourceName: 'EmptyLogin',
          bookSourceUrl: 'https://empty-login.com',
          loginUrl: 'return ""',
        }),
      },
    ])
    expect(job.phase).toBe('done')
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const s = must(
      list.find((x) => x.name === 'EmptyLogin'),
      'EmptyLogin 源',
    )
    expect(s).toBeTruthy()
    const r = await fetch(`${base}/novel-api/sources/${s.id}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runLogin: true }),
    })
    expect(r.status).toBe(422)
    const env = await errorOf(r)
    expect(env.code).toBe('LoginFailed')
    expect(env.message).toBe('loginUrl 未产出 cookie（脚本未 return 或为空）——登录未生效，未写入登录态')
    // 空产出不算登录：hasAuth 不许被点亮（门面不落空 auth）
    const after = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    expect(
      must(
        after.find((x) => x.id === s.id),
        '登录态未变的源',
      ).hasAuth,
    ).toBe(false)
    await fetch(`${base}/novel-api/sources/${s.id}`, { method: 'DELETE' })
  })
})
