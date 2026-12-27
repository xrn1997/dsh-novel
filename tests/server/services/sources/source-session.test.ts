import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFileSourceSession } from '@dsh-novel/server/services/sources/source-session.js'
import { backupPathOf, CorruptJsonError, isAtomicTemp } from '@dsh-novel/server/services/cache/storage.js'

describe('FileSourceSession', () => {
  it('persists vars/string/cache/cookies across instances', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const a = createFileSourceSession(dir)
    a.sourceVars('src').set('k', 'v')
    a.setSourceString('src', 'single')
    a.cacheStore('src').set('c', '1')
    a.cookieJar('src').set('ck', '1')
    a.flush()

    const b = createFileSourceSession(dir)
    expect(b.sourceVars('src').get('k')).toBe('v')
    expect(b.sourceString('src')).toBe('single')
    expect(b.cacheStore('src').get('c')).toBe('1')
    expect(b.cookieJar('src').get('ck')).toBe('1')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('同一批写只在 flush 时落一次盘，不在每次 set 同步写整份状态', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const file = path.join(dir, 'source-state.json')
    const a = createFileSourceSession(dir)
    a.sourceVars('src').set('k1', 'v1')
    a.sourceVars('src').set('k2', 'v2')
    await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    a.flush()
    const b = createFileSourceSession(dir)
    expect(b.sourceVars('src').get('k1')).toBe('v1')
    expect(b.sourceVars('src').get('k2')).toBe('v2')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('keeps "never set" distinguishable for peekSourceVars', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const a = createFileSourceSession(dir)
    expect(a.peekSourceVars('never')).toBeUndefined()
    a.sourceVars('seen').set('k', 'v')
    expect(a.peekSourceVars('seen')?.get('k')).toBe('v')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('同步落盘的 source-state.json 是 0600（含 cookie 垫片）', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const a = createFileSourceSession(dir)
    a.cookieJar('src').set('ck', '1')
    a.flush()
    const mode = (await fs.stat(path.join(dir, 'source-state.json'))).mode & 0o777
    expect(mode).toBe(0o600)
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('落盘失败清掉孤儿临时件，不把 cookie 垫片留在半截文件里', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const file = path.join(dir, 'source-state.json')
    const a = createFileSourceSession(dir)
    a.cookieJar('src').set('ck', '1')
    // rename 目标换成目录：rename 一律 EISDIR（root 下同样成立），persist 必失败
    await fs.mkdir(file)
    a.flush()
    const leftovers = (await fs.readdir(dir)).filter((entry) => isAtomicTemp(file, entry))
    expect(leftovers).toEqual([])
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('forget clears every bucket of a source and persists the removal', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const a = createFileSourceSession(dir)
    a.sourceVars('gone').set('k', 'v')
    a.setSourceString('gone', 's')
    a.cacheStore('gone').set('c', '1')
    a.cookieJar('gone').set('ck', '1')
    a.sourceVars('kept').set('k', 'v')
    a.forget('gone')
    expect(a.sourceVars('gone').size).toBe(0)
    expect(a.sourceString('gone')).toBe('')
    expect(a.cacheStore('gone').size).toBe(0)
    expect(a.cookieJar('gone').size).toBe(0)
    expect(a.sourceVars('kept').get('k')).toBe('v')
    const b = createFileSourceSession(dir)
    expect(b.sourceVars('gone').size).toBe(0)
    expect(b.cacheStore('gone').size).toBe(0)
    expect(b.cookieJar('gone').size).toBe(0)
    expect(b.sourceString('gone')).toBe('')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('corrupt state backs up and throws instead of silently starting empty', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const file = path.join(dir, 'source-state.json')
    await fs.writeFile(file, '{"vars":', 'utf8')
    expect(() => createFileSourceSession(dir)).toThrow(CorruptJsonError)
    await expect(fs.stat(backupPathOf(file))).resolves.toBeTruthy()
    if (process.platform !== 'win32') {
      // 备份里有 cookie 垫片：与主文件同口径 0600，别留一份可读的副本。
      expect((await fs.stat(backupPathOf(file))).mode & 0o777).toBe(0o600)
    }
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('备份失败仍保留损坏位置，错误里不摘录 Cookie', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    const file = path.join(dir, 'source-state.json')
    // V8 的 SyntaxError 会摘录出错点附近的原文（`SUPER-SECR` 片段）。
    await fs.writeFile(file, '{"cookies": SUPER-SECRET-VALUE}', 'utf8')
    await fs.mkdir(backupPathOf(file))
    let message = ''
    try {
      createFileSourceSession(dir)
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toContain('source-state.json')
    expect(message).toContain('备份失败')
    expect(message).not.toContain('SUPER-SECR')
    await fs.rm(dir, { recursive: true, force: true })
  })

  it('wrong-typed bucket is corruption, not an empty table', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'novel-session-'))
    await fs.writeFile(path.join(dir, 'source-state.json'), '{"vars":null}', 'utf8')
    expect(() => createFileSourceSession(dir)).toThrow(CorruptJsonError)
    await fs.rm(dir, { recursive: true, force: true })
  })
})
