import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { TtsEngineRegistry } from '@dsh-novel/server/services/tts/tts-engines.js'
import {
  paramOps,
  ROUTES,
  type EnabledReceipt,
  type SourcePublic,
  type TtsEnginePublic,
} from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { startServer, valueOf } from '../server/api/helpers.js'

/**
 * 凭据拆层的装配全链：旧数据根（登录态内嵌 `sources.json` / `tts-engines.json`）→ 启动 → 迁移到 `secrets.json`
 * → 走 `/novel-api` 改一个非登录态字段 → 业务清单仍然不含 auth。
 *
 * 与 `sources-secrets`（注册表单测）的分工：那条钉注册表自己的迁移与回滚；这条钉装配处真的把
 * 同一个凭据层递给了两个注册表（两边都断言），且用户可见面（`hasAuth`）与真实落盘文件一致。
 */

const RAW = {
  bookSourceName: 'S',
  bookSourceUrl: 'https://s.example',
  ruleContent: '@css:#c@text',
}

let dir = ''
let svc: ReadingService
let base = ''
let close = (): Promise<void> => Promise.resolve()
let sourceId = ''
const ENGINE_ID = 'http:e2e'

async function sourcesJson(): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8')) as Array<Record<string, unknown>>
}

async function secretsJson(): Promise<{ entries: Record<string, unknown> }> {
  return JSON.parse(await fs.readFile(path.join(dir, 'secrets.json'), 'utf8')) as { entries: Record<string, unknown> }
}

async function ttsEnginesJson(): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(await fs.readFile(path.join(dir, 'tts-engines.json'), 'utf8')) as Array<Record<string, unknown>>
}

async function list(): Promise<SourcePublic[]> {
  return valueOf<SourcePublic[]>(await fetch(`${base}/novel-api/sources`))
}

async function engines(): Promise<TtsEnginePublic[]> {
  return valueOf<TtsEnginePublic[]>(await fetch(`${base}/novel-api/${ROUTES.ttsEngines.path}`))
}

beforeAll(async () => {
  dir = await makeTempDir('novel-int-cred-')
  // 造旧口径：两个注册表都不传凭据层加载，写入登录态，落回内嵌形态
  const legacy = await SourceRegistry.load(dir)
  const row = await legacy.edit((tx) => {
    const source = tx.add(normalizeSource(RAW))
    tx.setAuth(source.id, { cookies: { sid: 'S1' }, headers: { 'X-Token': 't' } })
    return source
  })
  sourceId = row.id
  await legacy.flush()
  expect((await sourcesJson())[0]?.auth).toBeTruthy()

  const legacyTts = await TtsEngineRegistry.load(dir)
  await legacyTts.put(ENGINE_ID, { name: '朗读', url: 'https://tts.example/say', auth: { cookies: { sid: 'T1' } } })
  await legacyTts.flush()
  expect((await ttsEnginesJson())[0]?.auth).toBeTruthy()

  svc = trackService(await ReadingService.create({ dir, fetchImpl: async () => new Response('', { status: 404 }) }))
  ;({ base, close } = await startServer(svc))
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('凭据迁移全链：旧数据根 → 装配 → 公开面', () => {
  it('启动即迁移：两份业务清单都剥掉 auth，同一个凭据层接管两边的登录态', async () => {
    const rows = await sourcesJson()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.auth).toBeUndefined()
    const engineRows = await ttsEnginesJson()
    expect(engineRows).toHaveLength(1)
    expect(engineRows[0]?.auth).toBeUndefined()

    const secrets = await secretsJson()
    expect(secrets.entries[`source/${sourceId}`]).toEqual({ cookies: { sid: 'S1' }, headers: { 'X-Token': 't' } })
    expect(secrets.entries[`tts-engine/${ENGINE_ID}`]).toEqual({ cookies: { sid: 'T1' } })

    const view = await list()
    expect(view.find((s) => s.id === sourceId)).toMatchObject({ hasAuth: true })
    const engineView = await engines()
    expect(engineView.find((e) => e.id === ENGINE_ID)).toMatchObject({ hasAuth: true })
  })

  it('改非登录态字段后落盘仍不含 auth（快照显式剥除）', async () => {
    // 路径取共享契约的构造器：字符串手写在路由改名时不会红，会静默 404。
    const res = await fetch(`${base}/novel-api/${paramOps.sourceEnabled.path(sourceId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    const reply = await valueOf<EnabledReceipt>(res)
    expect(reply.enabled).toBe(false)

    await svc.flush()
    const rows = await sourcesJson()
    expect(rows[0]?.auth).toBeUndefined()
    expect(rows[0]?.enabled).toBe(false)
    // 登录态没连带丢：仍在凭据文件里，公开面照样报 hasAuth
    expect((await secretsJson()).entries[`source/${sourceId}`]).toBeTruthy()
    expect((await list()).find((s) => s.id === sourceId)).toMatchObject({ hasAuth: true })
  })
})
