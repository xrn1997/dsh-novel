import { describe, expect, it } from 'vitest'
import { createFileStore } from '@dsh-novel/engine/stores.js'

const bytes = (s: string) => new TextEncoder().encode(s)

describe('file store', () => {
  it('按插入序淘汰最旧，条数上限生效', () => {
    const s = createFileStore({ entries: 2, bytes: 1024 })
    s.put('a', bytes('1'))
    s.put('b', bytes('2'))
    s.put('c', bytes('3'))
    expect(s.get('a')).toBeUndefined()
    expect(s.get('b')).not.toBeUndefined()
    expect(s.get('c')).not.toBeUndefined()
  })
  it('单文件字节上限：超了抛错且不入表', () => {
    const s = createFileStore({ entries: 2, bytes: 4 })
    expect(() => s.put('big', bytes('12345'))).toThrow()
    expect(s.get('big')).toBeUndefined()
  })
  it('同键覆盖不挤掉另一条且刷新 LRU 顺序', () => {
    const s = createFileStore({ entries: 2, bytes: 1024 })
    s.put('a', bytes('1'))
    s.put('b', bytes('2'))
    s.put('a', bytes('3'))
    expect(s.get('b')).not.toBeUndefined()
    expect(s.get('a')).not.toBeUndefined()
    // 命中 a 后，b 变成最旧
    s.put('c', bytes('4'))
    expect(s.get('b')).toBeUndefined()
    expect(s.get('a')).not.toBeUndefined()
  })
  it('get() 刷新热度 + 总常驻字节上限淘汰最旧', () => {
    const s = createFileStore({ entries: 10, bytes: 10, totalBytes: 8 })
    s.put('a', bytes('1234'))
    s.put('b', bytes('5678'))
    expect(s.get('a')).not.toBeUndefined()
    // 写入 4 字节新项需淘汰最旧的 b（因为 a 刚被 get 刷新）
    s.put('c', bytes('9012'))
    expect(s.get('b')).toBeUndefined()
    expect(s.get('a')).not.toBeUndefined()
    expect(s.get('c')).not.toBeUndefined()
  })
})
