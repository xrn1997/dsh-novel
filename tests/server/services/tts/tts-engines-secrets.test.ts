import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '@dsh-novel/server/services/cache/storage.js'
import { CredentialStoreReadOnlyError, SecretVault } from '@dsh-novel/server/services/cache/vault.js'
import type { SecretWriter } from '@dsh-novel/server/services/cache/vault.js'
import { TtsEngineRegistry } from '@dsh-novel/server/services/tts/tts-engines.js'
import { makeTempDir } from '../../../temp-dir.js'

const S1 = { cookies: { sid: 'S' } }

function tmp(): Promise<string> {
  return makeTempDir('novel-tts-secret-')
}

function fileOf(dir: string, name: string): string {
  return path.join(dir, name)
}

function rowsOf(dir: string): Promise<Array<Record<string, unknown>>> {
  return fs
    .readFile(fileOf(dir, 'tts-engines.json'), 'utf8')
    .then((t) => JSON.parse(t) as Array<Record<string, unknown>>)
}

function secretsOf(dir: string): Promise<{ entries: Record<string, unknown> }> {
  return fs
    .readFile(fileOf(dir, 'secrets.json'), 'utf8')
    .then((t) => JSON.parse(t) as { entries: Record<string, unknown> })
}

/** 造旧口径：auth 内嵌在 tts-engines.json 里（不传 vault 加载）。 */
async function seedLegacy(): Promise<{ dir: string; id: string }> {
  const dir = await tmp()
  const legacy = await TtsEngineRegistry.load(dir)
  await legacy.put('e1', { name: '甲', url: 'http://a.example', auth: S1 })
  await legacy.flush()
  return { dir, id: 'e1' }
}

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

describe('朗读引擎凭据拆层（secrets.json）', () => {
  it('put 带 auth：业务 JSON 不落 auth，凭据文件接管；非 auth 更新不再写回', async () => {
    const dir = await tmp()
    const vault = await SecretVault.load(dir)
    const reg = await TtsEngineRegistry.load(dir, vault)

    await reg.put('e1', { name: '甲', url: 'http://a.example', auth: S1 })
    await reg.flush()

    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries['tts-engine/e1']).toEqual(S1)

    await reg.put('e1', { name: '甲（改名）', url: 'http://a.example' })
    await reg.flush()
    expect(reg.get('e1')?.auth?.cookies).toEqual({ sid: 'S' })
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
  })

  it('重载后从凭据文件水合，hasAuth 与合成链拿到的 cookies 都在', async () => {
    const { dir, id } = await seedLegacy()
    await TtsEngineRegistry.load(dir, await SecretVault.load(dir))

    const again = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
    expect(again.list()[0]).toMatchObject({ id, hasAuth: true })
  })

  it('同轮新增后删除按提交顺序清订阅和凭据，重复删除保持幂等', async () => {
    const dir = await tmp()
    const reg = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    const [, first, second] = await Promise.all([
      reg.put('e1', { name: '甲', url: 'https://a.example', auth: S1 }),
      reg.remove('e1'),
      reg.remove('e1'),
    ])
    await reg.flush()
    expect([first, second]).toEqual([true, false])
    const vault = await SecretVault.load(dir)
    expect(vault.has('tts-engine', 'e1')).toBe(false)
    expect((await TtsEngineRegistry.load(dir, vault)).list()).toEqual([])
  })

  it('删引擎同步清凭据', async () => {
    const { dir, id } = await seedLegacy()
    const vault = await SecretVault.load(dir)
    const reg = await TtsEngineRegistry.load(dir, vault)

    expect(await reg.remove(id)).toBe(true)
    await reg.flush()

    expect(await rowsOf(dir)).toEqual([])
    expect(vault.get('tts-engine', id)).toBeUndefined()
    expect((await secretsOf(dir)).entries[`tts-engine/${id}`]).toBeUndefined()
  })

  it('显式清空凭据（空表）同时删掉凭据文件里的条目', async () => {
    const dir = await tmp()
    const vault = await SecretVault.load(dir)
    const reg = await TtsEngineRegistry.load(dir, vault)
    await reg.put('e1', { name: '甲', url: 'http://a.example', auth: S1 })
    await reg.flush()

    await reg.put('e1', { name: '甲', url: 'http://a.example', auth: { cookies: {} } })
    await reg.flush()

    expect(reg.get('e1')?.auth).toBeUndefined()
    expect(vault.get('tts-engine', 'e1')).toBeUndefined()
  })

  it('迁移：旧数据根内嵌 → 凭据文件；业务 JSON 剥掉', async () => {
    const { dir, id } = await seedLegacy()
    expect((await rowsOf(dir))[0]?.auth).toBeTruthy()
    const reg = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries[`tts-engine/${id}`]).toEqual(S1)
  })

  it('迁移写失败：内嵌保留、服务可用；下一次 edit 重试并收敛', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(0)
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
    expect((await rowsOf(dir))[0]?.auth).toBeTruthy()

    await reg.put(id, { name: '甲2', url: 'http://a.example' })
    await reg.flush()
    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect((await secretsOf(dir)).entries[`tts-engine/${id}`]).toEqual(S1)
  })

  it('改凭据写失败：编辑失败、内存与盘回滚，重启仍是旧值', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1)
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)

    await expect(
      reg.put(id, { name: '甲', url: 'http://a.example', auth: { cookies: { sid: 'NEW' } } }),
    ).rejects.toThrow('EACCES')
    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
    await reg.flush()

    const again = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
  })

  it('legacy 登出：先确认业务写，再删 store；重启不复活', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(0) // 迁移失败 → 仍在 legacy 窗口
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)
    expect(reg.get(id)?.auth).toBeTruthy()

    await reg.put(id, { name: '甲', url: 'http://a.example', auth: { cookies: {} } })
    await reg.flush()

    expect((await rowsOf(dir))[0]?.auth).toBeUndefined()
    expect(vault.get('tts-engine', id)).toBeUndefined()
    const again = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(again.get(id)?.auth).toBeUndefined()
  })

  it('实体删除：store 清孤儿失败只留孤儿，重启自然清掉', async () => {
    const { dir } = await seedLegacy()
    const { writer } = writerFailingAt(1) // 0 = 迁移成功，1 = 删除凭据失败
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)

    expect(await reg.remove('e1')).toBe(true)
    expect(await rowsOf(dir)).toEqual([])
    expect((await secretsOf(dir)).entries['tts-engine/e1']).toBeTruthy()
    await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect((await secretsOf(dir)).entries['tts-engine/e1']).toBeUndefined()
  })

  it('只读会话：非凭据编辑照常；凭据编辑在任何业务写之前失败', async () => {
    const { dir, id } = await seedLegacy()
    await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    await fs.writeFile(
      fileOf(dir, 'secrets.json'),
      JSON.stringify({ version: 2, entries: { [`tts-engine/${id}`]: S1 } }),
      'utf8',
    )
    const vault = await SecretVault.load(dir)
    expect(vault.readOnly).toBe(true)
    const reg = await TtsEngineRegistry.load(dir, vault)
    const before = await fs.readFile(fileOf(dir, 'tts-engines.json'), 'utf8')

    await reg.put(id, { name: '甲2', url: 'http://a.example' })
    await reg.flush()
    expect((await rowsOf(dir))[0]?.name).toBe('甲2')

    const beforeAuth = await fs.readFile(fileOf(dir, 'tts-engines.json'), 'utf8')
    await expect(
      reg.put(id, { name: '甲2', url: 'http://a.example', auth: { cookies: { sid: 'NEW' } } }),
    ).rejects.toBeInstanceOf(CredentialStoreReadOnlyError)
    await reg.flush()
    expect(await fs.readFile(fileOf(dir, 'tts-engines.json'), 'utf8')).toBe(beforeAuth)
    expect(before).not.toBe(beforeAuth)
  })

  it('内嵌坏 auth：行照加载，原文保留在盘上，内存不启用', async () => {
    const { dir, id } = await seedLegacy()
    const rows = await rowsOf(dir)
    rows[0] = { ...rows[0], auth: { cookies: 5 } }
    await fs.writeFile(fileOf(dir, 'tts-engines.json'), JSON.stringify(rows), 'utf8')

    const reg = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth).toBeUndefined()

    await reg.put(id, { name: '甲2', url: 'http://a.example' })
    await reg.flush()
    expect((await rowsOf(dir))[0]?.auth).toEqual({ cookies: 5 })
  })

  it('no-op 登出不销毁坏内嵌原文（与 sources / vault 同口径）', async () => {
    const { dir, id } = await seedLegacy()
    const rows = await rowsOf(dir)
    rows[0] = { ...rows[0], auth: { cookies: 5 } }
    await fs.writeFile(fileOf(dir, 'tts-engines.json'), JSON.stringify(rows), 'utf8')

    const reg = await TtsEngineRegistry.load(dir, await SecretVault.load(dir))
    expect(reg.get(id)?.auth).toBeUndefined()

    await reg.put(id, { name: '甲', url: 'http://a.example', auth: { cookies: {} } })
    await reg.flush()
    expect((await rowsOf(dir))[0]?.auth).toEqual({ cookies: 5 })
  })

  it('两个编辑并发：失败的那个回滚，不覆盖后一个（编辑锁串行）', async () => {
    const { dir, id } = await seedLegacy()
    const { writer } = writerFailingAt(1) // 0 = 迁移成功，1 = 第一个 put 的凭据写失败
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)

    const failed = reg.put(id, { name: '甲', url: 'http://a.example', auth: { cookies: { sid: 'NEW' } } })
    const ok = reg.put(id, { name: '甲2', url: 'http://a.example' })
    await expect(failed).rejects.toThrow('EACCES')
    await expect(ok).resolves.toMatchObject({ id, name: '甲2' })
    await reg.flush()

    expect(reg.get(id)?.auth?.cookies).toEqual({ sid: 'S' })
    expect(reg.get(id)?.name).toBe('甲2')
  })

  it('防抖窗内发起凭据写且 sync 失败：前一次惰性防抖不得把未提交明文 auth 落盘', async () => {
    const dir = await tmp()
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
    const reg = await TtsEngineRegistry.load(dir, vault)
    await reg.put('e1', { name: '甲', url: 'http://a.example' })
    await reg.flush()

    // 1) 普通元数据 put 挂起防抖写（100ms 窗口内不立刻写盘）
    await reg.put('e1', { name: '甲2', url: 'http://a.example' })
    // 2) 紧接着写凭据：vault.sync 挂起超过防抖窗，期间定时器必须被暂停
    const authPut = reg.put('e1', { name: '甲2', url: 'http://a.example', auth: S1 })
    await syncStarted
    await new Promise((r) => setTimeout(r, 150))
    const during = await rowsOf(dir)
    expect(during[0]?.auth).toBeUndefined()
    // 3) sync 失败回滚内存，先前已提交的改名仍须正常落盘且不含 auth
    failSync()
    await expect(authPut).rejects.toThrow('vault EACCES')
    await reg.flush()
    expect(reg.get('e1')?.auth).toBeUndefined()
    expect(reg.get('e1')?.name).toBe('甲2')
    const after = await rowsOf(dir)
    expect(after[0]?.name).toBe('甲2')
    expect(after[0]?.auth).toBeUndefined()
  })

  it('importJson 批量：回执计数与逐条失败不变，不碰凭据文件', async () => {
    const dir = await tmp()
    let writes = 0
    const writer: SecretWriter = async (file, data, opts) => {
      writes += 1
      await writeJsonAtomic(file, data, opts)
    }
    const vault = await SecretVault.load(dir, { writer })
    const reg = await TtsEngineRegistry.load(dir, vault)

    const receipt = await reg.importJson(
      JSON.stringify([
        { id: 'a', name: '甲', url: 'http://a.example' },
        { id: 'b', name: '乙', url: 'http://b.example' },
        { id: 'builtin:x', name: '坏', url: 'http://c.example' },
      ]),
    )
    await reg.flush()

    expect(receipt.added).toBe(2)
    expect(receipt.updated).toBe(0)
    expect(receipt.failed).toHaveLength(1)
    expect(receipt.failed[0]?.index).toBe(2)
    expect(receipt.failed[0]?.message).toContain('保留命名空间')
    expect(writes).toBe(0) // 导入不带凭据，不碰 secrets.json
    expect(await rowsOf(dir)).toHaveLength(2)
  })
})
