import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { JobState, SourceCapabilities, SourceProbeReply, SourcePublic } from '@dsh-novel/shared/wire.js'
import { bodies, paramOps } from '@dsh-novel/shared/wire.js'
import { DEFAULT_CAPABILITIES } from '@dsh-novel/server/services/sources/capabilities.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { startServer, valueOf } from '../../api/helpers.js'
import { must, pick } from '../../../support/fixture.js'

/**
 * `DSH_CAPABILITY_GATE=1` 的能力关门：表驱动读「未授权不可达 → 授予后可达 → 撤销后不可达」，
 * 并同批钉住持久化与「导出无能力字段」。只用本机回环，不联网、不启动浏览器（浏览器那条在
 * `DSH_WEBVIEW=1` 的 webview 门里）。
 */

let hits = 0
let site: http.Server
let siteUrl = ''
let dir = ''
let svc: ReadingService
let base = ''
let close: () => Promise<void>
let sourceId = ''

beforeAll(async () => {
  site = http.createServer((_req, res) => {
    hits += 1
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<html><body><div class="b"><a href="/book/1/">局域网书</a><span>作者</span></div></body></html>')
  })
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
  dir = await makeTempDir('novel-cap-gate-')
  svc = trackService(await ReadingService.create({ dir }))
  ;({ base, close } = await startServer(svc))
  const r = await fetch(`${base}/novel-api/sources/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      files: [
        {
          name: 'lan.json',
          text: JSON.stringify({
            bookSourceName: 'LAN',
            bookSourceUrl: siteUrl,
            searchUrl: `${siteUrl}search?q={{key}}`,
            ruleBookList: '@css:.b',
            ruleBookName: 'tag.a@text',
            ruleBookUrl: 'tag.a@href',
            ruleContent: '@css:#c@text',
          }),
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
  sourceId = pick(await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`)), 0).id
})

afterAll(async () => {
  await svc.flush()
  await close()
  await new Promise<void>((resolve) => site.close(() => resolve()))
})

async function probe(): Promise<{ reply: SourceProbeReply; before: number; after: number }> {
  const before = hits
  const reply = await valueOf<SourceProbeReply>(
    await fetch(`${base}/novel-api/${paramOps.sourceProbe.at(sourceId).path}`, { method: 'POST' }),
  )
  return { reply, before, after: hits }
}

async function grant(patch: Record<string, unknown>): Promise<SourceCapabilities> {
  return valueOf<SourceCapabilities>(
    await fetch(`${base}/novel-api/${paramOps.sourceCapabilities.at(sourceId).path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  )
}

describe.skipIf(process.env.DSH_CAPABILITY_GATE !== '1')('能力关门：默认拒绝 → 授予 → 撤销', () => {
  it('表驱动三行：同一源、同一站点，只有授权位在变', async () => {
    const rows: Array<{ name: string; patch: Record<string, unknown> | null; reached: boolean }> = [
      { name: '未授权（net:public）→ 私网不可达、0 出站', patch: null, reached: false },
      { name: '授予 net:private → 可达', patch: { net: 'private' }, reached: true },
      { name: '撤销回 net:public → 立即不可达', patch: { net: 'public' }, reached: false },
      { name: '再授予 → 再次可达（撤销不是单向销毁）', patch: { net: 'private' }, reached: true },
    ]
    for (const row of rows) {
      if (row.patch !== null) expect(await grant(row.patch)).toMatchObject({ net: row.patch.net })
      const { reply, before, after } = await probe()
      expect(reply.ok, row.name).toBe(row.reached)
      if (row.reached) expect(after, row.name).toBeGreaterThan(before)
      else expect(after, `${row.name}：拒绝必须在出站之前`).toBe(before)
    }
    // 收尾：把源留在默认态，后面的持久化用例读的是默认授权
    await grant({ net: 'public' })
  }, 60_000)

  it('导出无能力字段：raw 原样不含 capabilities，公开投影有它但不含 raw/rules/auth', async () => {
    const list = await valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
    const item = must(
      list.find((s) => s.id === sourceId),
      '列表里的源',
    )
    expect(item.capabilities).toEqual(DEFAULT_CAPABILITIES)
    expect(item).not.toHaveProperty('raw')
    expect(item).not.toHaveProperty('rules')

    await svc.flush()
    const onDisk = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8')) as Array<
      Record<string, unknown>
    >
    const stored = must(
      onDisk.find((s) => s.id === sourceId),
      '盘上的源',
    )
    expect(stored.capabilities).toEqual(DEFAULT_CAPABILITIES)
    // 「导出」在这条线里就是 raw 原样回灌：能力不能混进去，否则一次导出就把内部授权带给别人
    expect(stored.raw).not.toHaveProperty('capabilities')
  })

  it('授权跨重启保留，撤销也跨重启保留（不是只活在内存里）', async () => {
    expect(await grant({ net: 'private', webview: true })).toMatchObject({ net: 'private', webview: true })
    await svc.flush()
    const reborn = trackService(await ReadingService.create({ dir }))
    const reloaded = must(
      reborn.listPublicSources().find((s) => s.id === sourceId),
      '重载后的源',
    )
    expect(reloaded.capabilities).toMatchObject({ net: 'private', webview: true })
    // 撤销后重载：回到默认
    const r = await fetch(`${base}/novel-api/${paramOps.sourceCapabilities.at(sourceId).path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.sourceCapabilities({ net: 'public', webview: false })),
    })
    expect(r.status).toBe(200)
    await svc.flush()
    await reborn.flush()
    const again = trackService(await ReadingService.create({ dir }))
    expect(
      must(
        again.listPublicSources().find((s) => s.id === sourceId),
        '再重载后的源',
      ).capabilities,
    ).toEqual(DEFAULT_CAPABILITIES)
  })
})
