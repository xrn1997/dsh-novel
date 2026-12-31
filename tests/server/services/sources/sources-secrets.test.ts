import { describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { CorruptJsonError, quarantinePathOf, writeJsonAtomic } from '@dsh-novel/server/services/cache/storage.js'
import { CredentialStoreReadOnlyError, SecretVault } from '@dsh-novel/server/services/cache/vault.js'
import type { SecretWriter } from '@dsh-novel/server/services/cache/vault.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { SourcesDomain } from '@dsh-novel/server/services/reading/sources-domain.js'
import { SourceNotFoundError } from '@dsh-novel/server/services/http/errors.js'
import type { SourceAuth } from '@dsh-novel/server/services/types.js'
import { makeTempDir } from '../../../temp-dir.js'
import { deferred } from '../../../support/async.js'
import { must } from '../../../support/fixture.js'

const raw = {
  bookSourceName: 'A',
  bookSourceUrl: 'https://a.example',
  ruleContent: '@css:#c@text',
}

const raw2 = {
  bookSourceName: 'A2',
  bookSourceUrl: 'https://a2.example',
  ruleContent: '@css:#c@text',
}

const S1: SourceAuth = { cookies: { sid: 'S1' }, headers: { 'X-A': 'b' } }

function fileOf(dir: string, name: string): string {
  return path.join(dir, name)
}

async function rowsOf(dir: string): Promise<Array<Record<string, unknown>>> {
  return JSON.parse(await fs.readFile(fileOf(dir, 'sources.json'), 'utf8')) as Array<Record<string, unknown>>
}

async function secretsOf(dir: string): Promise<{ entries: Record<string, unknown> }> {
  return JSON.parse(await fs.readFile(fileOf(dir, 'secrets.json'), 'utf8')) as { entries: Record<string, unknown> }
}

/** 造旧口径：凭据内嵌在 sources.json 里（不传 vault 加载即旧口径）。 */
async function seedLegacy(): Promise<{ dir: string; id: string }> {
  const dir = await makeTempDir('novel-secret-')
  const legacy = await SourceRegistry.load(dir)
  const row = await legacy.edit((tx) => {
    const source = tx.add(normalizeSource(raw))
    tx.setAuth(source.id, S1)
    return source
  })
  await legacy.flush()
  return { dir, id: row.id }
}

/** 第 n 笔（0 基）写失败的 writer；后续成功。 */
function writerFailingAt(n: number): { writer: SecretWriter; calls: () => number } {
  let calls = 0
  return {
    writer: async (file, data, opts) => {
      if (calls++ === n) throw new Error('EACCES: 写不进')
      await writeJsonAtomic(file, data, opts)
    },
    calls: () => calls,
  }
}

/** 手改坏给定 id 的行（缺 rules）写回；其余行不动。 */
async function quarantineRow(dir: string, id: string): Promise<void> {
  const rows = await rowsOf(dir)
  const broken = rows.map((row) =>
    row.id === id
      ? { id: row.id, name: row.name, baseUrl: row.baseUrl, importedAt: row.importedAt, status: row.status }
      : row,
  )
  await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(broken), 'utf8')
}

/** 用原 id + 无凭据定义写回一条可读的书源行（模拟用户/修复流程重导）。 */
async function repairRow(dir: string, id: string): Promise<void> {
  const rows = await rowsOf(dir)
  rows.push({
    id,
    name: 'A',
    baseUrl: 'https://a.example',
    importedAt: 1,
    status: 'unverified',
    rules: { ruleContent: '@css:#c@text' },
  })
  await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(rows), 'utf8')
}

function quarantineFileOf(dir: string): string {
  return quarantinePathOf(fileOf(dir, 'sources.json'))
}

function adminFor(registry: SourceRegistry, forgotten: string[] = []): SourcesDomain {
  return new SourcesDomain({
    registry,
    sourceRequest: {} as never,
    live: { searchTimeoutMs: 1, jsTimeoutMs: 1 },
    signal: new AbortController().signal,
    forgetSourceSession: (key) => {
      forgotten.push(key)
    },
  })
}

describe('书源凭据拆层（secrets.json）', () => {
  it('同轮删源先提交：随后录入 Cookie 和登录表单都报告缺席，重载后无残留凭据', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const admin = adminFor(reg)
    await Promise.all([
      expect(admin.removeSource(id)).resolves.toBe(true),
      expect(admin.saveAuth(id, { sid: 'NEW' })).rejects.toBeInstanceOf(SourceNotFoundError),
      expect(admin.saveLoginInfo(id, { user: 'new' })).rejects.toBeInstanceOf(SourceNotFoundError),
    ])
    await reg.flush()
    const vault = await SecretVault.load(dir)
    expect(vault.has('source', id)).toBe(false)
    expect((await SourceRegistry.load(dir, vault)).get(id)).toBeUndefined()
  })

  it('删除落盘失败：回滚前排队的两次保存命中恢复的书源，保留脚本会话', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const forgotten: string[] = []
    const admin = adminFor(reg, forgotten)
    const writing = deferred<undefined>()
    const release = deferred<undefined>()
    const rename = fs.rename
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === fileOf(dir, 'sources.json')) {
        writing.resolve(undefined)
        await release.promise
        throw new Error('清单写失败')
      }
      await rename(from, to)
    })
    try {
      const deletion = expect(admin.removeSource(id)).rejects.toThrow('清单写失败')
      await writing.promise
      const saved = Promise.all([admin.saveAuth(id, { sid: 'NEW' }), admin.saveLoginInfo(id, { user: 'new' })])
      release.resolve(undefined)
      await Promise.all([deletion, saved])
    } finally {
      release.resolve(undefined)
      failure.mockRestore()
    }
    await reg.flush()
    expect(forgotten).toEqual([])
    const reloaded = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reloaded.get(id)?.auth).toMatchObject({ cookies: { sid: 'NEW' }, loginInfo: { user: 'new' } })
  })

  it('排队替换地址后连续删除：只清实际删掉的会话一次', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const forgotten: string[] = []
    const admin = adminFor(reg, forgotten)
    const [, removed, count] = await Promise.all([
      reg.edit((tx) => tx.replace(id, normalizeSource(raw2))),
      admin.removeSource(id),
      admin.removeSources([id, id, 'missing']),
    ])
    expect([removed, count]).toEqual([true, 0])
    expect(forgotten).toEqual([raw2.bookSourceUrl])
  })

  it('卸载等已受理的编辑提交完，凭据写在途时也不能漏写同笔元数据', async () => {
    const dir = await makeTempDir('novel-edit-dispose-')
    const writing = deferred<undefined>()
    const release = deferred<undefined>()
    const vault = await SecretVault.load(dir, {
      writer: async (file, data, opts) => {
        writing.resolve(undefined)
        await release.promise
        await writeJsonAtomic(file, data, opts)
      },
    })
    const reg = await SourceRegistry.load(dir, vault)
    const { id } = await reg.edit((tx) => tx.add(normalizeSource(raw)))
    await reg.flush()
    const edit = reg.edit((tx) => {
      tx.setAuth(id, S1)
      return tx.setEnabled(id, false)
    })
    await writing.promise
    const closing = reg.dispose()
    release.resolve(undefined)
    await closing
    expect(await edit).toBe(true)
    const reloaded = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reloaded.get(id)).toMatchObject({ auth: S1, enabled: false })
  })

  it('加载旧数据根时一次性迁移：内存仍有 auth、业务 JSON 剥掉、凭据文件接管', async () => {
    const { dir, id } = await seedLegacy()
    expect((await rowsOf(dir))[0]?.auth).toBeTruthy()

    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))

    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect(reg.toPublic(must(reg.get(id), '按 id 取回书源'))).toMatchObject({ hasAuth: true })
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toEqual({ cookies: { sid: 'S1' }, headers: { 'X-A': 'b' } })
  })

  it('迁移后下次启动从凭据文件水合，登录态不掉', async () => {
    const { dir, id } = await seedLegacy()
    await SourceRegistry.load(dir, await SecretVault.load(dir))

    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('改非 auth 字段落盘不会把 auth 写回 sources.json', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))

    await reg.edit((tx) => tx.setEnabled(id, false))
    await reg.flush()

    const row = (await rowsOf(dir))[0]
    expect(row?.auth).toBeUndefined()
    expect(row?.enabled).toBe(false)
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()
  })

  it('删源同步清凭据，不留孤儿', async () => {
    const { dir, id } = await seedLegacy()
    const vault = await SecretVault.load(dir)
    const reg = await SourceRegistry.load(dir, vault)

    await reg.edit((tx) => tx.remove(id))
    await reg.flush()

    expect(await rowsOf(dir)).toEqual([])
    expect(vault.get('source', id)).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()
  })

  it('edit 抛错回滚时凭据层不动（配方在提交前失败）', async () => {
    const { dir, id } = await seedLegacy()
    const vault = await SecretVault.load(dir)
    const reg = await SourceRegistry.load(dir, vault)

    await expect(
      reg.edit((tx) => {
        tx.setAuth(id, { cookies: { sid: 'NEW' } })
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    await reg.flush()

    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect(vault.get('source', id)).toMatchObject({ cookies: { sid: 'S1' } })
  })

  it('迁移写失败：内嵌保留、服务可用；下一次 edit 重试并收敛', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(0)
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect((await rowsOf(dir))[0]?.auth).toBeTruthy()

    await reg.edit((tx) => tx.setEnabled(id, false))
    await reg.flush()

    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toMatchObject({ cookies: { sid: 'S1' } })
  })

  it('改登录态写失败：编辑失败、内存与盘都回滚，重启仍是旧值', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1) // 0 = 迁移成功，1 = 本次 setAuth 失败
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)

    await expect(reg.edit((tx) => tx.setAuth(id, { cookies: { sid: 'NEW' } }))).rejects.toThrow('EACCES')
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    await reg.flush()

    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('登出写失败：编辑失败、重启仍是旧登录态（不出现 store 空、内嵌在）', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1)
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)

    await expect(reg.edit((tx) => tx.setAuth(id, undefined))).rejects.toThrow('EACCES')
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })

    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('legacy 登出：先确认业务写，再删 store；重启不复活', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(0) // 迁移失败 → 该行仍在 legacy 窗口
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)
    expect(reg.get(id)?.auth).toBeTruthy()

    await reg.edit((tx) => tx.setAuth(id, undefined))
    await reg.flush()

    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect(vault.get('source', id)).toBeUndefined()
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth).toBeUndefined()
  })

  it('实体删除：业务写是提交点；store 清孤儿失败只留孤儿，重启自然清掉', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1) // 0 = 迁移成功，1 = 删除凭据失败
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)

    await reg.edit((tx) => tx.remove(id))
    expect(reg.get(id)).toBeUndefined()
    expect(await rowsOf(dir)).toEqual([])
    // 删除已提交，孤儿留在 store 里；重启后投影为空，sync 清掉。
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()
  })

  it('只读会话：元数据编辑照常；凭据编辑在任何业务写之前失败', async () => {
    const { dir, id } = await seedLegacy()
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    // 版本 2 = 只读会话；业务清单已是无 auth 的稳态。
    await fs.writeFile(
      fileOf(dir, 'secrets.json'),
      JSON.stringify({ version: 2, entries: { [`source/${id}`]: S1 } }),
      'utf8',
    )
    const vault = await SecretVault.load(dir)
    expect(vault.readOnly).toBe(true)
    const reg = await SourceRegistry.load(dir, vault)

    await reg.edit((tx) => tx.setEnabled(id, false))
    await reg.flush()
    expect((await rowsOf(dir))[0]?.enabled).toBe(false)

    const before = await fs.readFile(fileOf(dir, 'sources.json'), 'utf8')
    await expect(reg.edit((tx) => tx.setAuth(id, { cookies: { sid: 'NEW' } }))).rejects.toBeInstanceOf(
      CredentialStoreReadOnlyError,
    )
    await reg.flush()
    const after = await fs.readFile(fileOf(dir, 'sources.json'), 'utf8')
    expect(after).toBe(before)
    expect(reg.get(id)?.auth).toBeUndefined() // 只读会话没水合出凭据
  })

  it('内嵌坏 auth：行照加载，原文保留在盘上，内存不启用', async () => {
    const { dir, id } = await seedLegacy()
    const rows = await rowsOf(dir)
    rows[0] = { ...rows[0], auth: { cookies: 5 } }
    await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(rows), 'utf8')

    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth).toBeUndefined()

    await reg.edit((tx) => tx.setEnabled(id, false))
    await reg.flush()
    expect((await rowsOf(dir))[0]?.auth).toEqual({ cookies: 5 })
  })

  it('no-op 登出不销毁坏内嵌原文（与 vault 保留损坏条目同口径）', async () => {
    const { dir, id } = await seedLegacy()
    const rows = await rowsOf(dir)
    rows[0] = { ...rows[0], auth: { cookies: 5 } }
    await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(rows), 'utf8')

    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth).toBeUndefined()

    await reg.edit((tx) => tx.setAuth(id, undefined))
    await reg.flush()
    expect((await rowsOf(dir))[0]?.auth).toEqual({ cookies: 5 })
  })

  it('隔离行的凭据不被清：修复重导后登录态还在', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const other = await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)).toBeUndefined()
    expect(reg.get(other.id)).toBeTruthy()
    // 凭据不随隔离行被当孤儿清掉
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()

    // 修复该行重启：登录态从凭据文件水合回来
    const repaired = [
      ...(await rowsOf(dir)),
      {
        id,
        name: 'A',
        baseUrl: 'https://a.example',
        importedAt: 1,
        status: 'unverified',
        rules: { ruleContent: '@css:#c@text' },
      },
    ]
    await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(repaired), 'utf8')
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('隔离行跨后续编辑仍保留属主：停用另一源后修复重导，登录态还在', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const other = await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()

    await reg.edit((tx) => tx.setEnabled(other.id, false))
    await reg.flush()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()

    await repairRow(dir, id)
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('隔离行多一次重启仍保留属主：修复重导后登录态还在', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()

    await repairRow(dir, id)
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('明确删除隔离行：凭据清理且重启不复活', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)).toBeUndefined()

    await expect(reg.edit((tx) => tx.remove(id))).resolves.toBe(true)
    await reg.flush()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()

    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()
  })

  it('同一 id 同时有正常行和隔离行时，批量删除只计一个书源', async () => {
    const { dir, id } = await seedLegacy()
    const rows = await rowsOf(dir)
    await writeJsonAtomic(fileOf(dir, 'sources.json'), [...rows, ...rows])
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(await reg.edit((tx) => tx.removeAll([id, id, 'missing']))).toBe(1)
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.baseUrlOf(id)).toBeUndefined()
    expect((await SecretVault.load(dir)).has('source', id)).toBe(false)
  })

  it.each(['sources.json.invalid.json', 'sources.json'])('%s 写失败时拒绝删除，保留凭据和属主供重试', async (file) => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const other = await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()
    await quarantineRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const rename = fs.rename
    const failure = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === fileOf(dir, file)) throw new Error('清单写失败')
      await rename(from, to)
    })
    try {
      await expect(reg.edit((tx) => tx.removeAll([id, other.id]))).rejects.toThrow('清单写失败')
    } finally {
      failure.mockRestore()
    }
    expect(reg.baseUrlOf(id)).toBe(raw.bookSourceUrl)
    expect(reg.get(other.id)).toBeDefined()
    const reloaded = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reloaded.baseUrlOf(id)).toBe(raw.bookSourceUrl)
    expect(reloaded.get(other.id)).toBeDefined()
    expect((await SecretVault.load(dir)).has('source', id)).toBe(true)

    expect(await reg.edit((tx) => tx.remove(id))).toBe(true)
    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.baseUrlOf(id)).toBeUndefined()
    expect((await SecretVault.load(dir)).has('source', id)).toBe(false)
  })

  it('删隔离行：脚本会话仍按它的 baseUrl 清理', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const forgotten: string[] = []
    const admin = adminFor(reg, forgotten)
    expect(await admin.removeSource(id)).toBe(true)
    expect(forgotten).toEqual(['https://a.example'])
  })

  it('从隔离清单移走条目：重启后按明确删除清理凭据', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()

    await fs.writeFile(quarantineFileOf(dir), '[]', 'utf8')
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()
  })

  it('修复重导后删除：隔离旧条目不让凭据复活', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    await repairRow(dir, id)
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })

    await reg.edit((tx) => tx.remove(id))
    await reg.flush()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()

    const again = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeUndefined()
  })

  it('隔离清单损坏：拒绝加载，不把隔离属主的凭据当孤儿清掉', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    await quarantineRow(dir, id)
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    await fs.writeFile(quarantineFileOf(dir), '{not json', 'utf8')

    await expect(SourceRegistry.load(dir, await SecretVault.load(dir))).rejects.toBeInstanceOf(CorruptJsonError)
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()
  })

  it('隔离行的损坏凭据条目保留原文（不被当孤儿清）', async () => {
    const { dir, id } = await seedLegacy()
    const migrated = await SourceRegistry.load(dir, await SecretVault.load(dir))
    await migrated.edit((tx) => tx.add(normalizeSource(raw2)))
    await migrated.flush()

    const secrets = await secretsOf(dir)
    secrets.entries[`source/${id}`] = { cookies: 5 }
    await fs.writeFile(fileOf(dir, 'secrets.json'), JSON.stringify({ version: 1, entries: secrets.entries }), 'utf8')
    await quarantineRow(dir, id)

    await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries[`source/${id}`]).toEqual({ cookies: 5 })
  })

  it('等值 setAuth 不算凭据变更：可与实体删除同批（只有一个提交点）', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const other = await reg.edit((tx) => tx.add(normalizeSource(raw2)))

    await reg.edit((tx) => {
      tx.setAuth(id, { cookies: { sid: 'S1' }, headers: { 'X-A': 'b' } })
      tx.remove(other.id)
    })
    await reg.flush()

    expect(reg.get(other.id)).toBeUndefined()
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect((await secretsOf(dir)).entries[`source/${id}`]).toBeTruthy()
  })

  it('重导入 replace 保留登录态', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))

    await reg.edit((tx) => tx.replace(id, normalizeSource(raw2)))
    await reg.flush()

    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries[`source/${id}`]).toMatchObject({ cookies: { sid: 'S1' } })
  })

  it('同批实体删除 + 凭据变更被拒绝，内存与盘都不变', async () => {
    const { dir, id } = await seedLegacy()
    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    const other = await reg.edit((tx) => tx.add(normalizeSource(raw2)))

    await expect(
      reg.edit((tx) => {
        tx.setAuth(id, { cookies: { sid: 'NEW' } })
        tx.remove(other.id)
      }),
    ).rejects.toThrow('提交点不同')
    await reg.flush()

    expect(reg.get(other.id)).toBeTruthy()
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
  })

  it('两个编辑并发：失败的那个回滚，不覆盖后一个', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1)
    const vault = await SecretVault.load(dir, { writer })
    const reg = await SourceRegistry.load(dir, vault)

    const failed = reg.edit((tx) => tx.setAuth(id, { cookies: { sid: 'NEW' } }))
    const ok = reg.edit((tx) => tx.setEnabled(id, false))
    await expect(failed).rejects.toThrow('EACCES')
    await expect(ok).resolves.toBe(true)
    await reg.flush()

    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect(reg.get(id)?.enabled).toBe(false)
  })

  it('两份并存：凭据文件胜，业务清单重写成不含 auth', async () => {
    const { dir, id } = await seedLegacy()
    await SourceRegistry.load(dir, await SecretVault.load(dir))
    const rows = await rowsOf(dir)
    rows[0] = { ...rows[0], auth: { cookies: { sid: 'S2' } } }
    await fs.writeFile(fileOf(dir, 'sources.json'), JSON.stringify(rows), 'utf8')

    const reg = await SourceRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S1' })
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
  })

  it('防抖窗内发起凭据写且 vault.sync 失败：前一次惰性防抖不得把未提交明文 auth 落盘', async () => {
    const dir = await makeTempDir('novel-hold-auth-')
    let releaseSync: (() => void) | undefined
    const syncStarted = new Promise<void>((resolve) => {
      releaseSync = resolve
    })
    let failSync!: () => void
    const vault = await SecretVault.load(dir, {
      writer: async () => {
        releaseSync?.()
        await new Promise<void>((_res, rej) => {
          failSync = () => rej(new Error('vault EACCES'))
        })
      },
    })
    const reg = await SourceRegistry.load(dir, vault)
    const added = await reg.edit((tx) => tx.add(normalizeSource(raw2)))
    await reg.flush()

    // 1) 普通元数据 edit 挂起防抖写（100ms 窗口内不立刻写盘）
    await reg.edit((tx) => tx.setEnabled(added.id, false))
    // 2) 紧接着写凭据：vault.sync 挂起超过防抖窗，期间定时器必须被暂停
    const authEdit = reg.edit((tx) => tx.setAuth(added.id, { cookies: { secret: 'TOP_SECRET' } }))
    await syncStarted
    await new Promise((r) => setTimeout(r, 150))
    // 事务中途绝不落明文 auth
    const during = await rowsOf(dir)
    expect(during[0]?.auth).toBeUndefined()
    // 3) vault.sync 失败回滚内存，先前已提交的 setEnabled(false) 仍须正常落盘且不含 auth
    failSync()
    await expect(authEdit).rejects.toThrow('vault EACCES')
    await reg.flush()
    expect(reg.get(added.id)?.auth).toBeUndefined()
    expect(reg.get(added.id)?.enabled).toBe(false)
    const after = await rowsOf(dir)
    expect(after[0]?.enabled).toBe(false)
    expect(after[0]?.auth).toBeUndefined()
  })
})
