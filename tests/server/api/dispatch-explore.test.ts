import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { bodies, PARAMS, ROUTES } from '@dsh-novel/shared/wire.js'
import type { ExploreSnapshot, ExploreSources } from '@dsh-novel/shared/wire.js'
import { must } from '../../support/fixture.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { envelopeOf, errorOf, startServer, valueOf } from './helpers.js'

const NATIVE = {
  name: 'S',
  url: 'https://s.com',
  searchUrl: '/so/{{keyword}}/{{page}}',
  ruleSearch: { list: '.item', name: 'h3 a', author: 'p a', bookUrl: 'h3 a@href' },
  ruleBookInfo: { name: '.booktxt h1' },
  ruleToc: { list: '#list li', name: 'a', url: 'a@href' },
  ruleContent: { content: '.con' },
  ruleFind: { url: '/{{kind}}/{{page}}', kinds: [{ title: '玄幻', url: 'xuanhuan' }] },
}
const LIST_HTML =
  '<html><body><div class="item"><h3><a href="/book/1">剑起长安</a></h3>' +
  '<p><a href="/zuozhe/a">青衫客</a></p></div></body></html>'

let svc: ReadingService, base: string, close: () => Promise<void>, sourceId: string
beforeAll(async () => {
  const dir = await makeTempDir('novel-api-explore-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async () => new Response(LIST_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    }),
  )
  await svc.importOne(NATIVE)
  const imported = svc.listPublicSources()[0]
  // importOne 之后清单必有一条：取不到即夹具本身失效——响亮失败，不拿 ?. 蒙过去
  if (imported === undefined) throw new Error('importOne 之后书源清单为空')
  sourceId = imported.id
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

/** 提交一轮（body 一次带齐两个点名：哪个源、哪一类）——浏览轴是「先选源、逛它自己的分类」 */
function submit(): Promise<Response> {
  return postList({ [PARAMS.sourceId]: sourceId, [PARAMS.kind]: '玄幻' })
}
/** 提交一轮的 body 构造口：缺字段那两条要少带一个名，故与 submit 分开 */
function postList(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/novel-api/${ROUTES.exploreList.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}
/** 少点一个名：400 必须说出缺的是哪一个字段，只回「参数不对」等于让调用方猜 */
async function expectBadRequestOn(r: Response, field: string): Promise<void> {
  expect(r.status).toBe(400)
  const err = await errorOf(r)
  expect(err.code).toBe('BadRequest')
  expect(err.message).toContain(field)
}

describe('书城发现面', () => {
  it('POST explore/list/job-cancel：缺 jobId / batch → 400；没有可停的轮次 → cancelled=false', async () => {
    const url = `${base}/novel-api/${ROUTES.exploreListCancel.path}`
    expect((await fetch(url, { method: 'POST' })).status).toBe(400)
    const noBatch = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.jobCancel('no-such-round')),
    })
    expect(noBatch.status).toBe(400)
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.exploreCancel('no-such-round', 1)),
    })
    expect(r.status).toBe(200)
    expect(await valueOf<{ cancelled: boolean }>(r)).toEqual({ cancelled: false })
  })

  /** **不提交任何轮次**（只问「还有没有更多」）：为下面的入场态用例保住「还没有任何一轮」这个前提 */
  it('POST explore/list/more 没有可续的轮次 → 409（如实说没有更多，不假装又开了一轮）', async () => {
    const r = await fetch(`${base}/novel-api/${ROUTES.exploreListMore.path}`, { method: 'POST' })
    expect(r.status).toBe(409)
    const body = await envelopeOf<unknown>(r)
    expect(body.ok).toBe(false)
    expect(must(body.error, '错误信封').code).toBe('Conflict')
  })

  /** 排在提交类用例之前：入场态（从未提交过 → 首帧是空档、流继续等）只在「还没有任何一轮」时成立，
   *  而 svc 在本块内共用、终态快照还会保留一段。 */
  it('SSE 流：未提交时首帧是空档且流继续等，提交后终帧给出整轮并关流', async () => {
    const res = await fetch(`${base}/novel-api/${ROUTES.exploreListStream.path}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no') // 经代理不许攒帧，否则「即时」变「整批迟到」
    const sse = openStream(res)
    try {
      expect(await sse.next()).toEqual({ job: null }) // 还没提交过：正常入场态，不是错误
      const pending = sse.next() // 挂一次读：服务端若在这里关流，它会立刻以读完收尾
      const state = { settled: false }
      void pending.then(() => {
        state.settled = true
      })
      for (let i = 0; i < 20 && !state.settled; i++) await new Promise((r) => setTimeout(r, 5))
      expect(state.settled).toBe(false) // 流在等：不关、也不拿空帧刷屏

      const submitted = await submit()
      const { jobId } = await valueOf<{ jobId: string }>(submitted)
      expect(typeof jobId).toBe('string')
      let terminal = await pending
      for (let i = 0; i < 50 && terminal !== null && terminal.job !== null && terminal.job.phase === 'running'; i++)
        terminal = await sse.next()
      expect(terminal).not.toBeNull() // 有终帧；提前关流会在这一条上露出来
      const job = must(must(terminal, '终帧').job, '终帧任务')
      expect(job.id).toBe(jobId) // 帧归属本轮：不夹带上一次提交
      expect(job.phase).toBe('done')
      expect(job.sourceId).toBe(sourceId) // 单源一轮：帧里带着点名的那个源
      expect(job.books.map((b) => b.name)).toContain('剑起长安')
      // 「关流」要有上界：真没收尾时给一句明确断言，而不是把整个用例拖成超时（超时还会连带挂住 afterAll）
      const closed = await Promise.race([sse.next(), new Promise((r) => setTimeout(() => r('还在等'), 2000))])
      expect(closed).toBeNull()
    } finally {
      await sse.cancel()
    }
  })

  it('GET explore/kinds → 按源分组的分类清单，且只给标题不给入口地址', async () => {
    const r = await fetch(`${base}/novel-api/${ROUTES.exploreKinds.path}`)
    expect(r.status).toBe(200)
    const value = await valueOf<ExploreSources>(r)
    expect(value).toMatchObject({ sources: [{ id: sourceId, name: 'S', kinds: ['玄幻'] }] })
    expect(JSON.stringify(value)).not.toContain('xuanhuan') // 入口地址（原生档是 slug）不外泄到跨半契约
  })

  it('POST explore/list 缺 body.sourceId → 400 且点名缺的是哪一个字段', async () => {
    await expectBadRequestOn(await postList({ [PARAMS.kind]: '玄幻' }), PARAMS.sourceId)
  })

  it('POST explore/list 缺 body.kind → 400（形状判据仍归路由，源点名不接管它）', async () => {
    await expectBadRequestOn(await postList({ [PARAMS.sourceId]: sourceId }), PARAMS.kind)
  })

  // 点不到入口（源不存在 / 没声明这一类 / 不进城）是**值域**判据，主人在门面；路由不复制它，
  // 只把抛出的错误经同一份映射落成状态码。
  it('POST explore/list 点名点不到的源 → 400（门面的抛错经同一份映射落成状态码）', async () => {
    const r = await postList({ [PARAMS.sourceId]: 'nope', [PARAMS.kind]: '玄幻' })
    expect(r.status).toBe(400)
    const err = await errorOf(r)
    expect(err.code).toBe('BadRequest')
    expect(err.message).toContain('nope') // 消息带上点名的源，报错即可定位
  })

  it('POST explore/list → jobId；job-status 给出这一源这一类的书单', async () => {
    const r = await submit()
    const { jobId } = await valueOf<{ jobId: string }>(r)
    expect(typeof jobId).toBe('string')
    let job: ExploreSnapshot | null = null
    for (let i = 0; i < 100 && job?.phase === undefined; i++) {
      await new Promise((res) => setTimeout(res, 5))
      const s = await fetch(`${base}/novel-api/${ROUTES.exploreListStatus.path}`)
      job = (await valueOf<{ job: ExploreSnapshot | null }>(s)).job
      if (job?.phase !== 'running') break
    }
    const snapshot = must(job, '分类轮次快照')
    expect(snapshot.phase).toBe('done')
    expect(snapshot.sourceId).toBe(sourceId)
    expect(snapshot.kind).toBe('玄幻')
    expect(snapshot.books.map((b) => b.name)).toEqual(['剑起长安'])
  })

  it('POST explore/list/more：同一轮续第 2 页（jobId 不变）；源到底后再点 → 409', async () => {
    const r = await submit()
    const { jobId } = await valueOf<{ jobId: string }>(r)
    const first = await settle()
    expect(first.id).toBe(jobId)
    expect(first.page).toBe(1)
    expect(first.hasMore).toBe(true) // 第 1 页带回新书：按钮该在

    const more = await fetch(`${base}/novel-api/${ROUTES.exploreListMore.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.exploreMore(jobId)),
    })
    expect(more.status).toBe(200)
    expect((await valueOf<{ jobId: string }>(more)).jobId).toBe(jobId) // **同一轮**：不换 id（客户端整帧替换照旧）

    const second = await settle()
    expect(second.page).toBe(2)
    expect(second.hasMore).toBe(false) // 这一页回来的还是那本书 → 零新增 ⇒ 到底
    expect(second.books.map((b) => b.name)).toEqual(['剑起长安']) // 去重：同一批书没被重复摊出

    const again = await fetch(`${base}/novel-api/${ROUTES.exploreListMore.path}`, { method: 'POST' })
    expect(again.status).toBe(409)
    expect((await errorOf(again)).code).toBe('Conflict')
  })
})

/** 「在途」是竞态，靠运气碰不到——这条自带一道拦在取数前的闸，把「第 2 页那一批在途」的窗口钉死。
 *  读数正是 hasMore 的两侧：在途时它是 false，于是「再点一次」回 409（而不是走进续页的在途守卫抛错
 *  变 500）；闸开、本轮收尾后按钮按真实「到底了没有」恢复。 */
describe('书城续页：一批在途时再点 → 409（不是 500）', () => {
  it('第 2 页在途时 POST more 回 409 Conflict；放行收尾后照旧按到底判据给读数', async () => {
    let gate: Promise<void> | null = null
    let open: () => void = () => {}
    const dir = await makeTempDir('novel-api-explore-inflight-')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () => {
          if (gate !== null) await gate // 闸住：制造「第 2 页还在途」的窗口
          return new Response(LIST_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
      }),
    )
    await s.importOne(NATIVE)
    const imported = s.listPublicSources()[0]
    if (imported === undefined) throw new Error('importOne 之后书源清单为空')
    const id = imported.id
    const { base: b, close: c } = await startServer(s)
    try {
      await fetch(`${b}/novel-api/${ROUTES.exploreList.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [PARAMS.sourceId]: id, [PARAMS.kind]: '玄幻' }),
      })
      expect((await settleAt(b)).hasMore).toBe(true) // 第 1 页带回新书：还能再点

      gate = new Promise<void>((res) => {
        open = res
      }) // 此后的取数一律停在闸前
      const more = await fetch(`${b}/novel-api/${ROUTES.exploreListMore.path}`, { method: 'POST' })
      expect(more.status).toBe(200) // 第 2 页那一批已起跑、却在途

      const again = await fetch(`${b}/novel-api/${ROUTES.exploreListMore.path}`, { method: 'POST' })
      expect(again.status).toBe(409) // 「在途」不是说「你点了错的东西」：只说现在没得可加载
      expect((await errorOf(again)).code).toBe('Conflict')

      open()
      gate = null
      expect((await settleAt(b)).hasMore).toBe(false) // 这一页还是那本书 ⇒ 零新增 ⇒ 到底
    } finally {
      await c()
    }
  })
})

describe('书城停止：按批次受理，旧批次号的停止不落到重试上', () => {
  it('第 2 页在途：旧批次号 cancel=false，当前批次号 cancel=true；重试后旧停止被忽略', async () => {
    let gate: Promise<void> | null = null
    let open: () => void = () => {}
    const dir = await makeTempDir('novel-api-explore-cancel-batch-')
    const s = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async () => {
          if (gate !== null) await gate
          return new Response(LIST_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        },
      }),
    )
    await s.importOne(NATIVE)
    const imported = s.listPublicSources()[0]
    if (imported === undefined) throw new Error('importOne 之后书源清单为空')
    const id = imported.id
    const { base: b, close: c } = await startServer(s)
    const post = (path: string, body?: unknown): Promise<Response> =>
      fetch(`${b}/novel-api/${path}`, {
        method: 'POST',
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
    const status = async (): Promise<ExploreSnapshot | null> =>
      (await valueOf<{ job: ExploreSnapshot | null }>(await fetch(`${b}/novel-api/${ROUTES.exploreListStatus.path}`)))
        .job
    try {
      const { jobId } = await valueOf<{ jobId: string }>(
        await post(ROUTES.exploreList.path, { [PARAMS.sourceId]: id, [PARAMS.kind]: '玄幻' }),
      )
      expect((await settleAt(b)).hasMore).toBe(true) // 第 1 页带回新书：还能再点

      gate = new Promise<void>((res) => {
        open = res
      })
      expect((await post(ROUTES.exploreListMore.path, bodies.exploreMore(jobId))).status).toBe(200)
      const running = await (async () => {
        for (let i = 0; i < 100; i++) {
          const snap = await status()
          if (snap?.phase === 'running') return snap
          await new Promise((r) => setTimeout(r, 5))
        }
        throw new Error('第 2 页未进入在途')
      })()
      expect(running.id).toBe(jobId)
      const firstBatch = running.batch - 1 // 第 1 页的那一批（终态收一代后就是 2）

      // 旧批次号（第 1 页那批）送来的停止：对不上当前在跑批 → 不受理
      expect(
        await valueOf<{ cancelled: boolean }>(
          await post(ROUTES.exploreListCancel.path, bodies.exploreCancel(jobId, firstBatch)),
        ),
      ).toEqual({ cancelled: false })
      // 当前批次号：受理，立即落终态；在途那一页不撤回
      expect(
        await valueOf<{ cancelled: boolean }>(
          await post(ROUTES.exploreListCancel.path, bodies.exploreCancel(jobId, running.batch)),
        ),
      ).toEqual({ cancelled: true })
      expect(await status()).toMatchObject({ id: jobId, phase: 'failed', cancelled: true })

      open()
      gate = null
      // 被收回的在途批返回：代际对不上，不改写取消终态
      await new Promise((r) => setTimeout(r, 20))
      expect(await status()).toMatchObject({ id: jobId, phase: 'failed', cancelled: true, page: 1 })

      // 重试第 2 页：同轮新批（批次号前进）；上一批的迟到停止对不上，不误伤重试
      const retried = await post(ROUTES.exploreListMore.path, bodies.exploreMore(jobId))
      expect(retried.status).toBe(200)
      const after = await settleAt(b)
      expect(after).toMatchObject({ id: jobId, page: 2, phase: 'done', cancelled: false })
    } finally {
      open()
      await c()
    }
  })
})

/** 轮询到**当前**这轮收手（`running` 之外即终态）：续页会把同一轮重新点亮，故不带 id 断言，
 *  只等「不再是 running」——与 `tests/explore-settle.ts` 的 `settleExploreRound` 同一条策略
 *  （那边等手上的服务对象，这边只能等 HTTP 回包）。 */
async function settle(): Promise<ExploreSnapshot> {
  return settleAt(base)
}

/** 同上，但 base 由调用方给：本文件除公共 svc 外还有一条自带闸门的服务。 */
async function settleAt(baseUrl: string): Promise<ExploreSnapshot> {
  for (let i = 0; i < 200; i++) {
    const s = await fetch(`${baseUrl}/novel-api/${ROUTES.exploreListStatus.path}`)
    const { job } = await valueOf<{ job: ExploreSnapshot | null }>(s)
    if (job !== null && job.phase !== 'running') return job
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('分类轮次未在限时内收尾')
}

/** SSE 的帧形状：`{ job }`，job 为 null = 入场态空档。 */
interface ExploreFrame {
  job: ExploreSnapshot | null
}

/** 逐帧读 SSE（`\n\n` 分隔）：`next()` 在服务端关流后给 null——「读到读完」本身就是「服务端已关流」的读数。
 *  `tests/api/dispatch-reading.test.ts` 那份是一次读到底；这里要分开看入场态，故按帧给。 */
function openStream(res: Response): { next: () => Promise<ExploreFrame | null>; cancel: () => Promise<void> } {
  const reader = must(res.body, 'SSE 响应体').getReader()
  const dec = new TextDecoder()
  let buf = ''
  return {
    async next(): Promise<ExploreFrame | null> {
      for (;;) {
        const at = buf.indexOf('\n\n')
        if (at >= 0) {
          const line = buf
            .slice(0, at)
            .split('\n')
            .find((l) => l.startsWith('data: '))
          buf = buf.slice(at + 2)
          if (line === undefined) continue
          return JSON.parse(line.slice(6)) as ExploreFrame
        }
        const { value, done } = await reader.read()
        if (done) return null
        buf += dec.decode(value, { stream: true })
      }
    },
    cancel: () => reader.cancel(),
  }
}
