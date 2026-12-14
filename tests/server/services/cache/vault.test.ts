import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '@dsh-novel/server/services/cache/storage.js'
import { CredentialStoreReadOnlyError, parseAuth, SecretVault } from '@dsh-novel/server/services/cache/vault.js'
import type { SecretWriter } from '@dsh-novel/server/services/cache/vault.js'
import type { SourceAuth } from '@dsh-novel/server/services/types.js'
import { makeTempDir } from '../../../temp-dir.js'

async function tmp(): Promise<string> {
  return makeTempDir('novel-vault-')
}

function fileOf(dir: string): string {
  return path.join(dir, 'secrets.json')
}

async function readRaw(dir: string): Promise<{ version: number; entries: Record<string, unknown> }> {
  return JSON.parse(await fs.readFile(fileOf(dir), 'utf8')) as { version: number; entries: Record<string, unknown> }
}

/** 计数的真实写：用来证明「无变化不写第二遍」。 */
function counting(): { writer: SecretWriter; calls: () => number } {
  let n = 0
  return {
    writer: async (file, data, opts) => {
      n += 1
      await writeJsonAtomic(file, data, opts)
    },
    calls: () => n,
  }
}

describe('SecretVault（投影存储）', () => {
  it('文件缺席 = 空表；sync 落盘后新实例读回同值', async () => {
    const dir = await tmp()
    const vault = await SecretVault.load(dir)
    expect(vault.get('source', 'nope')).toBeUndefined()

    await vault.sync(
      'source',
      new Map([
        ['a', { cookies: { sid: 'S' } }],
        ['b', { cookies: { t: 'T' }, expired: true }],
      ]),
    )
    const raw = await readRaw(dir)
    expect(raw.version).toBe(1)
    expect(raw.entries['source/a']).toEqual({ cookies: { sid: 'S' } })

    const again = await SecretVault.load(dir)
    expect(again.get('source', 'a')).toEqual({ cookies: { sid: 'S' } })
    expect(again.get('source', 'b')).toEqual({ cookies: { t: 'T' }, expired: true })
  })

  it('无变化不写第二遍；undefined = 登出；缺席 = 属主已删', async () => {
    const dir = await tmp()
    const { writer, calls } = counting()
    const vault = await SecretVault.load(dir, { writer })
    const map = new Map<string, SourceAuth | undefined>([
      ['a', { cookies: { sid: 'S' } }],
      ['b', { cookies: { sid: 'B' } }],
    ])
    await vault.sync('source', map)
    expect(calls()).toBe(1)
    await vault.sync('source', map)
    expect(calls()).toBe(1)

    // b 登出（活属主 + undefined），a 保留；c 从未有。
    await vault.sync(
      'source',
      new Map([
        ['a', { cookies: { sid: 'S' } }],
        ['b', undefined],
      ]),
    )
    expect(await readRaw(dir)).toEqual({ version: 1, entries: { 'source/a': { cookies: { sid: 'S' } } } })

    // a 从投影里消失 = 属主已删。
    await vault.sync('source', new Map())
    expect((await readRaw(dir)).entries).toEqual({})
  })

  it('损坏 → 降级为空表 + .bak + 可写；下一次 sync 重建文件', async () => {
    const dir = await tmp()
    const corrupt = '{"version":1,"entries":'
    await fs.writeFile(fileOf(dir), corrupt, 'utf8')
    const vault = await SecretVault.load(dir)
    expect(vault.degradedReason).toBeTruthy()
    expect(vault.readOnly).toBe(false)
    expect(await fs.readFile(`${fileOf(dir)}.bak`, 'utf8')).toBe(corrupt)

    await vault.sync('source', new Map([['a', { cookies: { sid: 'S' } }]]))
    expect((await readRaw(dir)).entries['source/a']).toEqual({ cookies: { sid: 'S' } })
  })

  it('版本不符 → 只读降级：不改文件，有写才抛，无变化仍 resolve', async () => {
    const dir = await tmp()
    const original = JSON.stringify({ version: 2, entries: { 'source/a': { cookies: { sid: 'S' } } } })
    await fs.writeFile(fileOf(dir), original, 'utf8')
    const vault = await SecretVault.load(dir)
    expect(vault.readOnly).toBe(true)
    expect(vault.degradedReason).toContain('版本')

    await expect(vault.sync('source', new Map([['a', { cookies: { sid: 'S2' } }]]))).rejects.toBeInstanceOf(
      CredentialStoreReadOnlyError,
    )
    await expect(vault.sync('source', new Map())).resolves.toBeUndefined()
    expect(await fs.readFile(fileOf(dir), 'utf8')).toBe(original)
  })

  it('认不出的 kind 原样保留，下一次重写不抹掉', async () => {
    const dir = await tmp()
    await fs.writeFile(
      fileOf(dir),
      JSON.stringify({ version: 1, entries: { 'source/a': { cookies: { s: '1' } }, 'future/x': { any: 1 } } }),
      'utf8',
    )
    const vault = await SecretVault.load(dir)
    await vault.sync('source', new Map([['a', { cookies: { s: '2' } }]]))
    expect((await readRaw(dir)).entries['future/x']).toEqual({ any: 1 })
  })

  it('损坏条目：活属主 + undefined 保留原文；活属主 + 新值替换；属主缺席删除', async () => {
    const dir = await tmp()
    await fs.writeFile(
      fileOf(dir),
      JSON.stringify({
        version: 1,
        entries: {
          'source/a': { cookies: 5 },
          'source/b': { cookies: { sid: 'B' } },
          'source/gone': { cookies: { sid: 'G' } },
        },
      }),
      'utf8',
    )
    const vault = await SecretVault.load(dir)
    expect(vault.get('source', 'a')).toBeUndefined()

    await vault.sync(
      'source',
      new Map([
        ['a', undefined],
        ['b', undefined],
      ]),
    )
    const raw = await readRaw(dir)
    expect(raw.entries['source/a']).toEqual({ cookies: 5 })
    expect(raw.entries['source/b']).toBeUndefined()
    expect(raw.entries['source/gone']).toBeUndefined()

    await vault.sync('source', new Map([['a', { cookies: { sid: 'A' } }]]))
    expect((await readRaw(dir)).entries['source/a']).toEqual({ cookies: { sid: 'A' } })
  })

  it('部分损坏（auth 仍可用）登出即删；完全损坏才保留原文', async () => {
    const dir = await tmp()
    await fs.writeFile(
      fileOf(dir),
      JSON.stringify({
        version: 1,
        entries: {
          'source/a': { cookies: { sid: 'A' }, headers: { h: 1 } },
          'source/b': { cookies: 5 },
        },
      }),
      'utf8',
    )
    const vault = await SecretVault.load(dir)
    expect(vault.get('source', 'a')).toEqual({ cookies: { sid: 'A' } })
    expect(vault.get('source', 'b')).toBeUndefined()

    await vault.sync(
      'source',
      new Map([
        ['a', undefined],
        ['b', undefined],
      ]),
    )
    const raw = await readRaw(dir)
    expect(raw.entries['source/a']).toBeUndefined()
    expect(raw.entries['source/b']).toEqual({ cookies: 5 })
  })

  it('写失败：reject、内存与盘都不变；下一笔恢复后照常提交', async () => {
    const dir = await tmp()
    let fail = true
    const writer: SecretWriter = async (file, data, opts) => {
      if (fail) throw new Error('EACCES: 写不进')
      await writeJsonAtomic(file, data, opts)
    }
    const vault = await SecretVault.load(dir, { writer })
    await expect(vault.sync('source', new Map([['a', { cookies: { sid: 'S' } }]]))).rejects.toThrow('EACCES')
    expect(vault.get('source', 'a')).toBeUndefined()
    await expect(fs.stat(fileOf(dir))).rejects.toBeTruthy()

    fail = false
    await vault.sync('source', new Map([['a', { cookies: { sid: 'S' } }]]))
    expect(vault.get('source', 'a')).toEqual({ cookies: { sid: 'S' } })
  })

  it('两个 kind 并发 sync：队列串行，后写包含前写，无丢更新', async () => {
    const dir = await tmp()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const writer: SecretWriter = async (file, data, opts) => {
      await gate
      await writeJsonAtomic(file, data, opts)
    }
    const vault = await SecretVault.load(dir, { writer })
    const p1 = vault.sync('source', new Map([['a', { cookies: { sid: 'S' } }]]))
    const p2 = vault.sync('tts-engine', new Map([['http:e', { cookies: { sid: 'T' } }]]))
    release()
    await Promise.all([p1, p2])
    const raw = await readRaw(dir)
    expect(raw.entries['source/a']).toEqual({ cookies: { sid: 'S' } })
    expect(raw.entries['tts-engine/http:e']).toEqual({ cookies: { sid: 'T' } })
  })

  it('解析：保留 expired / acquiredAt，坏格只剪该格，空凭据 = 无', () => {
    expect(parseAuth({ cookies: { a: '1' }, headers: { h: 'v' }, acquiredAt: 12, expired: true })).toEqual({
      auth: { cookies: { a: '1' }, headers: { h: 'v' }, acquiredAt: 12, expired: true },
      issues: [],
    })
    expect(parseAuth({ cookies: { a: '1' }, headers: { h: 2 } })).toEqual({
      auth: { cookies: { a: '1' } },
      issues: ['headers 必须是字符串值记录'],
    })
    expect(parseAuth({ cookies: {} }).auth).toBeUndefined()
    expect(parseAuth({ cookies: { a: '1' }, expired: 'yes' }).issues).toContain('expired 必须是布尔值')
  })

  it.skipIf(process.platform === 'win32')('落盘文件权限为 0600', async () => {
    const dir = await tmp()
    const vault = await SecretVault.load(dir)
    await vault.sync('source', new Map([['a', { cookies: { sid: 'S' } }]]))
    expect((await fs.stat(fileOf(dir))).mode & 0o777).toBe(0o600)
  })
})
