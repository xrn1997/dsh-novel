import { describe, expect, it, vi } from 'vitest'

/**
 * zip 底层 error 与在途 openReadStream 的竞态：库在打开条目期间报错时，挂起的那次 read
 * 必须收到拒绝并关闭归档，不能永久悬挂。真 ZIP 很难稳定制造这个时序，这里注入一个假 ZipFile
 * （只替换 `yauzl.fromBuffer`，归档层本身照常走真实实现）。
 */

const holder = vi.hoisted(() => ({ zip: null as FakeZip | null }))

vi.mock('yauzl', () => ({
  fromBuffer: (_bytes: Buffer, _opts: unknown, cb: (err: Error | null, zip: unknown) => void): void => {
    cb(null, holder.zip)
  },
}))

import { openEpubArchive } from '@dsh-novel/epub/archive.js'
import { expectEpubError } from './epub-fakes.js'

class FakeZip {
  closed = false
  private emitted = false
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  private readonly entry = {
    fileName: 'mimetype',
    uncompressedSize: 20,
    compressionMethod: 0,
    generalPurposeBitFlag: 0,
    externalFileAttributes: 0,
    versionMadeBy: 0,
    crc32: 0,
    isEncrypted: () => false,
  }

  on(event: string, cb: (...args: unknown[]) => void): this {
    const set = this.listeners.get(event) ?? new Set()
    set.add(cb)
    this.listeners.set(event, set)
    return this
  }

  off(event: string, cb: (...args: unknown[]) => void): this {
    this.listeners.get(event)?.delete(cb)
    return this
  }

  emit(event: string, ...args: unknown[]): void {
    for (const cb of this.listeners.get(event) ?? []) cb(...args)
  }

  readEntry(): void {
    queueMicrotask(() => {
      if (!this.emitted) {
        this.emitted = true
        this.emit('entry', this.entry)
      } else {
        this.emit('end')
      }
    })
  }

  /** 打开流保持挂起：这正是「pending open 等 zip error」的现场 */
  openReadStream(): void {}

  close(): void {
    this.closed = true
  }
}

describe('EPUB 归档底层 error', () => {
  it('openReadStream 在途时 zip 报错：该次 read 拒绝并关闭归档', async () => {
    const zip = new FakeZip()
    holder.zip = zip
    const archive = await openEpubArchive(Buffer.alloc(0))
    const pending = archive.read('mimetype')
    zip.emit('error', new Error('EIO 模拟底层读取失败'))
    const err = await pending.then(
      () => {
        throw new Error('预期 read 拒绝，实际成功')
      },
      (e: unknown) => e,
    )
    if (!(err instanceof Error)) throw new Error('预期 Error 拒绝值')
    expectEpubError(err, /EPUB 归档底层读取失败/)
    expect(zip.closed, '失败路径关归档').toBe(true)
    await expect(archive.read('mimetype')).rejects.toThrow(/已关闭/)
  })
})
