import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type {
  EnabledReceipt,
  JobEnvelope,
  JobState,
  RemoveReceipt,
  SourceCapabilities,
  SourceProbeReply,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { pick } from '../support/fixture.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { errorOf, requestUrl, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 书源管理全链（只走 `/novel-api` 公开路由，不直接碰 registry）：
 * 导入 → 列表投影 → 重导入（编辑名称/规则）→ 能力授权 → 普通编辑带不动能力 → 探针验证规则 → 启停 → 删除。
 *
 * 与 `source-reader-loop` 的分工：那条串「源 → 搜索 → 书架 → 阅读」，这条只钉管理面的用户可见结果——
 * 每一步都只断言公开响应与后续读面，不断言内部调用顺序。导入的「重导入即编辑」语义没有独立编辑路由，
 * 是生产里唯一能改名称/规则的路；能力授权有独立写口，普通编辑路径不许借道授予。
 */

const BASE = 'https://s.com'
// 同一页既给旧规则（a 文本）也给新规则（strong 文本）的素材：重导入后探针读出的书名即证明规则真的换了
const SEARCH_HTML =
  '<html><body><div class="b"><a href="/book/1/">旧名</a><strong>改后书名</strong><span>唐家</span></div></body></html>'

/** 初版书源：书名取链接文本 */
const RAW_V1 = {
  bookSourceName: 'S',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleContent: '@css:#content@text',
}

/** 编辑版：改名 + 换书名规则（探针会读出 strong 里的书名） */
const RAW_V2 = { ...RAW_V1, bookSourceName: 'S·改', ruleBookName: 'tag.strong@text' }

/** 恶意编辑：夹带能力位——普通编辑/导入路径不认这一格，已授予的权限必须原样保留 */
const RAW_V3 = { ...RAW_V2, capabilities: { net: 'public', cookie: 'none', webview: false } }

let svc: ReadingService, base: string, close: () => Promise<void>
let sourceId = ''

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

/** 导入任务收尾：只按任务状态推进，不睡固定时长（每次让出一轮事件循环，状态自己落地）。 */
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

async function importAndSettle(files: Array<{ name: string; text: string }>): Promise<JobState> {
  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files }),
    }),
  )
  return waitSourceJob(started.jobId)
}

async function listed(): Promise<SourcePublic[]> {
  return valueOf<SourcePublic[]>(await api('sources'))
}

/** 清单里那唯一一家源：多于一家就是前序用例把库弄脏了。 */
async function onlySource(): Promise<SourcePublic> {
  const list = await listed()
  expect(list).toHaveLength(1)
  return pick(list, 0)
}

async function postCapabilities(body: unknown): Promise<Response> {
  return api(`sources/${sourceId}/capabilities`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-admin-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL) =>
        requestUrl(input).includes('/search')
          ? new Response(SEARCH_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
          : new Response('', { status: 404 }),
    }),
  )
  ;({ base, close } = await startServer(svc))
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('书源管理全链：导入 → 编辑 → 授权 → 启停 → 删除', () => {
  it('① 导入：任务收尾后清单可见，公开投影不含原文 / 规则 / 登录态', async () => {
    const job = await importAndSettle([{ name: 's.json', text: JSON.stringify(RAW_V1) }])
    expect(job).toMatchObject({ kind: 'import', phase: 'done', counts: { ok: 1, replaced: 0, failed: 0 } })

    const source = await onlySource()
    sourceId = source.id
    expect(source).toMatchObject({
      name: 'S',
      baseUrl: BASE,
      status: 'unverified',
      enabled: true,
      aiSearch: false,
      hasAuth: false,
      hasLoginUrl: false,
      groups: [],
    })
    // 能力表是读面的一部分，默认最小必要授权
    expect(source.capabilities).toMatchObject({ net: 'public', cookie: 'site', webview: false, filesystem: 'none' })
    expect(typeof source.capabilities.cpuMs).toBe('number')
    expect(typeof source.capabilities.memoryMb).toBe('number')
    // 原文与规则只落盘：公开投影里既没有这些键，序列化后也不该出现规则字面量
    expect(source).not.toHaveProperty('raw')
    expect(source).not.toHaveProperty('rules')
    expect(source).not.toHaveProperty('auth')
    expect(JSON.stringify(source)).not.toContain('ruleBookList')
  })

  it('② 重导入即编辑：同址原位替换、id 不变，名称与 importedAt 都是新的', async () => {
    const before = await onlySource()
    const job = await importAndSettle([{ name: 's-edit.json', text: JSON.stringify(RAW_V2) }])
    expect(job).toMatchObject({ phase: 'done', counts: { ok: 0, replaced: 1, failed: 0 } })

    const after = await onlySource()
    expect(after.id).toBe(before.id)
    expect(after.name).toBe('S·改')
    expect(after.importedAt).toBeGreaterThanOrEqual(before.importedAt)
  })

  it('③ 能力授权只走独立写口：回执是整表、列表热更；非法授权位 400 且不改状态', async () => {
    const defaults = (await onlySource()).capabilities
    const granted = await valueOf<SourceCapabilities>(await postCapabilities({ net: 'private', webview: true }))
    expect(granted).toEqual({ ...defaults, net: 'private', webview: true })
    expect((await onlySource()).capabilities).toEqual(granted)

    for (const bad of [{ filesystem: 'read' }, { net: 'lan' }, { webview: 'yes' }]) {
      const res = await postCapabilities(bad)
      expect(res.status, JSON.stringify(bad)).toBe(400)
      expect((await errorOf(res)).code, JSON.stringify(bad)).toBe('BadRequest')
    }
    // 400 之后状态不变：授权位只能被明确授予/撤销改写
    expect((await onlySource()).capabilities).toEqual(granted)

    const unknown = await api('sources/no-such-source/capabilities', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ net: 'private' }),
    })
    expect(unknown.status).toBe(404)
    expect((await errorOf(unknown)).code).toBe('NotFound')
  })

  it('④ 普通编辑带不动能力：重导入 raw 里的 capabilities 字段被忽略，已授予的整表原样保留', async () => {
    const before = (await onlySource()).capabilities
    const job = await importAndSettle([{ name: 's-sneaky.json', text: JSON.stringify(RAW_V3) }])
    expect(job).toMatchObject({ phase: 'done', counts: { replaced: 1 } })

    const after = await onlySource()
    expect(after.name).toBe('S·改')
    // 编辑路径无权改授权：RAW_V3 里的 public/none/false 三格没有落地
    expect(after.capabilities).toEqual(before)
    expect(after.capabilities).toMatchObject({ net: 'private', webview: true })
  })

  it('⑤ 探针：编辑后的规则真的生效（书名来自新规则），状态翻 verified 且公开投影同步', async () => {
    const probe = await valueOf<SourceProbeReply>(await api(`sources/${sourceId}/probe`, { method: 'POST' }))
    expect(probe).toMatchObject({ ok: true, itemCount: 1, firstTitle: '改后书名', status: 'verified' })
    expect((await onlySource()).status).toBe('verified')
  })

  it('⑥ 启停：回执与列表同读；停用不删源，再启用回到可用', async () => {
    const off = await valueOf<EnabledReceipt>(
      await api(`sources/${sourceId}/enabled`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      }),
    )
    expect(off).toEqual({ enabled: false })
    const disabled = await onlySource()
    expect(disabled.enabled).toBe(false)
    expect(disabled.name).toBe('S·改')

    const on = await valueOf<EnabledReceipt>(
      await api(`sources/${sourceId}/enabled`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }),
    )
    expect(on).toEqual({ enabled: true })
    expect((await onlySource()).enabled).toBe(true)
  })

  it('⑦ 删除：清单清空；再删如实回 false（缺席是幂等成功），探针读口报 404', async () => {
    const removed = await valueOf<RemoveReceipt>(await api(`sources/${sourceId}`, { method: 'DELETE' }))
    expect(removed).toEqual({ removed: true })
    expect(await listed()).toEqual([])

    const again = await api(`sources/${sourceId}`, { method: 'DELETE' })
    expect(again.status).toBe(200)
    expect(await valueOf<RemoveReceipt>(again)).toEqual({ removed: false })

    expect((await api(`sources/${sourceId}/probe`, { method: 'POST' })).status).toBe(404)
  })
})
