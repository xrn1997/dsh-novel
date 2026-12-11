import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { bodies, paramOps, queries } from '@dsh-novel/shared/wire.js'
import type {
  JobState,
  SourceCapabilities,
  SourceCapabilityPatch,
  SourceProbeReply,
  SourcePublic,
} from '@dsh-novel/shared/wire.js'
import { must } from '../support/fixture.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { errorOf, requestUrl, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 能力授权主链路（只走 `/novel-api`）：
 * 默认最小授权 → 私网探针在出站之前被拒 → 授予后可达 → 撤销后立即再拒；
 * 未授予 WebView 的章节抓取被 502 拒绝且不启动浏览器 / 不出站；
 * 授权写口对越界位报 400 且不改状态；授权跨重启保留；
 * 公开投影与盘上 raw 各守边界（能力表可读，raw/rules/auth 不外泄、capabilities 不混进 raw）。
 *
 * 私网源指向字面量 loopback 地址：注入的假 fetch 只是兜底，真正的第一道闸是 egress 判定，
 * 未授权时连抓取边界都不会被碰到。数据目录是真实临时目录。
 */

const LAN = 'http://127.0.0.1:18471/'
const WEB = 'https://web.example/'
const WEB_BOOK = `${WEB}book/1/`

const SEARCH_LAN = '<html><body><div class="b"><a href="/book/1/">书</a><span>作者</span></div></body></html>'
const TOC_WEB = '<html><body><div class="ch"><a href=\'/c/1.html,{"webView":true}\'>第一章</a></div></body></html>'

const rawLan = {
  bookSourceName: 'LAN',
  bookSourceUrl: LAN,
  searchUrl: `${LAN}search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const rawWeb = {
  bookSourceName: 'WEB',
  bookSourceUrl: WEB,
  ruleTocUrl: WEB_BOOK,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

let svc: ReadingService
let dir = ''
let base = ''
let close: () => Promise<void>
let lanId = ''
let webId = ''

/** 假 fetch 记录：未授权的调用必须一条都不出现。 */
const calls: string[] = []

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

function fakeFetch(): typeof globalThis.fetch {
  return async (input: RequestInfo | URL) => {
    const url = requestUrl(input)
    calls.push(url)
    if (url.startsWith(LAN) && url.includes('/search')) {
      return new Response(SEARCH_LAN, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    if (url.startsWith(WEB_BOOK)) {
      return new Response(TOC_WEB, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    }
    return new Response('', { status: 404 })
  }
}

async function waitImport(jobId: string): Promise<JobState> {
  for (let i = 0; i < 500; i += 1) {
    const { job } = await valueOf<{ job: JobState | null }>(await api('sources/job-status'))
    if (job !== null && job.id === jobId && job.phase !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('导入任务未在限时内收尾')
}

async function listed(serverBase = base): Promise<SourcePublic[]> {
  return valueOf<SourcePublic[]>(await fetch(`${serverBase}/novel-api/sources`))
}

async function capabilitiesOfSource(id: string, serverBase = base): Promise<SourceCapabilities> {
  return must(
    (await listed(serverBase)).find((source) => source.id === id),
    '源清单里的源',
  ).capabilities
}

async function grant(id: string, patch: SourceCapabilityPatch): Promise<SourceCapabilities> {
  return valueOf<SourceCapabilities>(
    await api(paramOps.sourceCapabilities.at(id).path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.sourceCapabilities(patch)),
    }),
  )
}

async function probe(id: string): Promise<SourceProbeReply> {
  return valueOf<SourceProbeReply>(await api(paramOps.sourceProbe.at(id).path, { method: 'POST' }))
}

beforeAll(async () => {
  dir = await makeTempDir('novel-int-caps-')
  svc = trackService(await ReadingService.create({ dir, fetchImpl: fakeFetch() }))
  ;({ base, close } = await startServer(svc))

  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bodies.import([
          { name: 'lan.json', text: JSON.stringify(rawLan) },
          { name: 'web.json', text: JSON.stringify(rawWeb) },
        ]),
      ),
    }),
  )
  expect(await waitImport(started.jobId)).toMatchObject({ phase: 'done', counts: { ok: 2, failed: 0 } })
  for (const source of await listed()) {
    if (source.name === 'LAN') lanId = source.id
    if (source.name === 'WEB') webId = source.id
  }
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('能力授权主链路：默认拒 → 授权 → 撤销；未授权 WebView 仍拒', () => {
  it('① 默认最小授权：私网探针被拒，且抓取边界一条出站都没发', async () => {
    expect(await capabilitiesOfSource(lanId)).toEqual(DEFAULT_CAPABILITIES)
    expect(await capabilitiesOfSource(webId)).toEqual(DEFAULT_CAPABILITIES)

    const before = calls.length
    const reply = await probe(lanId)
    expect(reply.ok).toBe(false)
    expect(reply.error?.code).toBe('FetchError')
    expect(reply.error?.message).toContain('默认不可访问')
    expect(calls.length, '拒绝必须发生在出站之前').toBe(before)
  })

  it('② 授予 net:private → 同一探针可达且状态转 verified；撤销 → 立即再次被拒', async () => {
    const granted = await grant(lanId, { net: 'private' })
    expect(granted).toEqual({ ...DEFAULT_CAPABILITIES, net: 'private' })

    const before = calls.length
    const reachable = await probe(lanId)
    expect(reachable).toMatchObject({ ok: true, itemCount: 1, firstTitle: '书', status: 'verified' })
    expect(calls.length).toBe(before + 1)

    const revoked = await grant(lanId, { net: 'public' })
    expect(revoked).toEqual(DEFAULT_CAPABILITIES)
    const beforeAgain = calls.length
    const denied = await probe(lanId)
    expect(denied.ok).toBe(false)
    expect(denied.error?.message).toContain('默认不可访问')
    expect(calls.length, '撤销后不再出站').toBe(beforeAgain)
  })

  it('③ 未授权 WebView：章节要求真浏览器时 502 拒绝，不启动浏览器也不出站', async () => {
    const res = await api(queries.chapter({ sourceId: webId, url: WEB_BOOK, index: 0 }))
    expect(res.status).toBe(502)
    const error = await errorOf(res)
    expect(error.code).toBe('WebViewNotGrantedError')
    expect(error.message).toContain('未获授权')
    expect(calls.some((url) => url.includes('/c/1.html'))).toBe(false)
  })

  it('④ 授权写口边界：非法位 400 且状态不变；空 body 是幂等读', async () => {
    const badNet = await api(paramOps.sourceCapabilities.at(lanId).path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ net: 'lan' }),
    })
    expect(badNet.status).toBe(400)
    expect((await errorOf(badNet)).message).toContain('net')

    const badKey = await api(paramOps.sourceCapabilities.at(lanId).path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filesystem: 'read' }),
    })
    expect(badKey.status).toBe(400)
    expect((await errorOf(badKey)).message).toContain('filesystem')
    // 400 之后状态不变：授权位只能被明确授予 / 撤销改写
    expect(await capabilitiesOfSource(lanId)).toEqual(DEFAULT_CAPABILITIES)

    const idempotent = await api(paramOps.sourceCapabilities.at(lanId).path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(await valueOf<SourceCapabilities>(idempotent)).toEqual(DEFAULT_CAPABILITIES)
  })

  it('⑤ 授权跨重启保留，撤销也跨重启保留（不是只活在内存里）', async () => {
    expect(await grant(lanId, { net: 'private', webview: true })).toMatchObject({ net: 'private', webview: true })
    await svc.flush()

    const reborn = trackService(await ReadingService.create({ dir, fetchImpl: fakeFetch() }))
    const rebornServer = await startServer(reborn)
    try {
      expect(await capabilitiesOfSource(lanId, rebornServer.base)).toMatchObject({ net: 'private', webview: true })
      const revoked = await valueOf<SourceCapabilities>(
        await fetch(`${rebornServer.base}/novel-api/${paramOps.sourceCapabilities.at(lanId).path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(bodies.sourceCapabilities({ net: 'public', webview: false })),
        }),
      )
      expect(revoked).toEqual(DEFAULT_CAPABILITIES)
      await reborn.flush()
    } finally {
      await rebornServer.close()
    }

    const again = trackService(await ReadingService.create({ dir, fetchImpl: fakeFetch() }))
    const againServer = await startServer(again)
    try {
      expect(await capabilitiesOfSource(lanId, againServer.base)).toEqual(DEFAULT_CAPABILITIES)
    } finally {
      await again.flush()
      await againServer.close()
    }
  })

  it('⑥ 导出不泄露能力字段：公开投影只带能力表，盘上 raw 不含 capabilities', async () => {
    const granted = await grant(lanId, { net: 'private', webview: true })
    expect(granted).toMatchObject({ net: 'private', webview: true })

    const item = must(
      (await listed()).find((source) => source.id === lanId),
      '列表里的 LAN 源',
    )
    expect(item.capabilities).toEqual(granted)
    expect(item).not.toHaveProperty('raw')
    expect(item).not.toHaveProperty('rules')
    expect(item).not.toHaveProperty('auth')

    await svc.flush()
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8')) as Array<
      Record<string, unknown>
    >
    const stored = must(
      onDisk.find((source) => source.id === lanId),
      '盘上的 LAN 源',
    )
    expect(stored.capabilities).toEqual(granted)
    // raw 是「导出原样回灌」的载体：能力是内部授权，不许跟着一次导出带给别人
    expect(stored.raw).not.toHaveProperty('capabilities')
  })
})
