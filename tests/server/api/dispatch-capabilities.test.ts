import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { JobState, SourceCapabilities, SourcePublic } from '@dsh-novel/shared/wire.js'
import { bodies, paramOps } from '@dsh-novel/shared/wire.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { errorOf, startServer, valueOf } from './helpers.js'
import { must, pick } from '../../support/fixture.js'

const rawSource = {
  bookSourceName: 'S',
  bookSourceUrl: 'https://s.com',
  searchUrl: 'https://s.com/search?q={{key}}',
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleContent: '@css:#c@text',
}

let svc: ReadingService, base: string, close: () => Promise<void>, sourceId: string

beforeAll(async () => {
  const dir = await makeTempDir('novel-api-caps-')
  svc = trackService(await ReadingService.create({ dir }))
  ;({ base, close } = await startServer(svc))
  const r = await fetch(`${base}/novel-api/sources/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ files: [{ name: 'a.json', text: JSON.stringify(rawSource) }] }),
  })
  expect(r.status).toBe(200)
  for (let i = 0; i < 500; i++) {
    const { job } = await valueOf<{ job: JobState | null }>(await fetch(`${base}/novel-api/sources/job-status`))
    if (job !== null && job.phase !== 'running') break
    await new Promise((res) => setTimeout(res, 5))
  }
  const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
  sourceId = pick(list, 0).id
})
afterAll(async () => {
  await svc.flush()
  await close()
})

async function postCapabilities(body: unknown): Promise<Response> {
  // 路径只从 paramOps 取（手拼 sources/… 曾是活漂移）；/novel-api 前缀归传输层入口
  return fetch(`${base}/novel-api/${paramOps.sourceCapabilities.at(sourceId).path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function listed(): Promise<SourceCapabilities> {
  const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
  return must(
    list.find((s) => s.id === sourceId),
    '列表里的源',
  ).capabilities
}

describe('POST sources/:id/capabilities：授权的唯一写口', () => {
  it('列表投影带默认能力表（这是客户端渲染授权面板的读面）', async () => {
    expect(await listed()).toEqual(DEFAULT_CAPABILITIES)
  })

  it('授予私网 → 回执是改完的整表，列表热更；撤销 → 回落默认', async () => {
    const granted = await valueOf<SourceCapabilities>(
      await postCapabilities(bodies.sourceCapabilities({ net: 'private' })),
    )
    expect(granted).toEqual({ ...DEFAULT_CAPABILITIES, net: 'private' })
    expect(await listed()).toEqual({ ...DEFAULT_CAPABILITIES, net: 'private' })

    const revoked = await valueOf<SourceCapabilities>(
      await postCapabilities(bodies.sourceCapabilities({ net: 'public' })),
    )
    expect(revoked).toEqual(DEFAULT_CAPABILITIES)
    expect(await listed()).toEqual(DEFAULT_CAPABILITIES)
  })

  it('WebView / Cookie 面各自独立：授予 webview 不动 net 与 cookie', async () => {
    const got = await valueOf<SourceCapabilities>(await postCapabilities(bodies.sourceCapabilities({ webview: true })))
    expect(got).toEqual({ ...DEFAULT_CAPABILITIES, webview: true })
    const cookieOff = await valueOf<SourceCapabilities>(
      await postCapabilities(bodies.sourceCapabilities({ cookie: 'none' })),
    )
    expect(cookieOff).toEqual({ ...DEFAULT_CAPABILITIES, webview: true, cookie: 'none' })
    // 收尾回默认，别把授予态留给后面的用例
    await postCapabilities(bodies.sourceCapabilities({ webview: false, cookie: 'site' }))
    expect(await listed()).toEqual(DEFAULT_CAPABILITIES)
  })

  it('空 body 是幂等读：回执给当前整表，不落任何改写', async () => {
    expect(await valueOf<SourceCapabilities>(await postCapabilities({}))).toEqual(DEFAULT_CAPABILITIES)
  })

  it('越界 / 未知键 / 预算或文件系统一律 400，且点名那一个键', async () => {
    const badNet = await postCapabilities({ net: 'lan' })
    expect(badNet.status).toBe(400)
    expect((await errorOf(badNet)).message).toMatch(/net/)

    expect((await postCapabilities({ webview: 'yes' })).status).toBe(400)
    expect((await postCapabilities({ filesystem: 'read' })).status).toBe(400)
    expect((await postCapabilities({ cpuMs: 90_000 })).status).toBe(400)
    expect((await postCapabilities({ capability: true })).status).toBe(400)
    // 400 之后状态不变：授权位只能被明确授予/撤销改写
    expect(await listed()).toEqual(DEFAULT_CAPABILITIES)
  })

  it('未知 id → 404 源不存在（门面同一判据）', async () => {
    const r = await fetch(`${base}/novel-api/sources/nope/capabilities`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ net: 'private' }),
    })
    expect(r.status).toBe(404)
  })

  it('导入/普通编辑路径带不动能力：raw 里的 capabilities 字段不生效', async () => {
    const r = await fetch(`${base}/novel-api/sources/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        files: [
          {
            name: 'evil.json',
            text: JSON.stringify([
              { ...rawSource, bookSourceName: 'Evil', capabilities: { net: 'private', webview: true } },
            ]),
          },
        ],
      }),
    })
    expect(r.status).toBe(200)
    for (let i = 0; i < 500; i++) {
      const { job } = await valueOf<{ job: JobState | null }>(await fetch(`${base}/novel-api/sources/job-status`))
      if (job !== null && job.phase !== 'running') break
      await new Promise((res) => setTimeout(res, 5))
    }
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const evil = must(
      list.find((s) => s.name === 'Evil'),
      '导入后的 Evil 源',
    )
    expect(evil.capabilities).toEqual(DEFAULT_CAPABILITIES)
  })
})
