import { promises as fs } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import type {
  ChapterContent,
  ChapterEntry,
  LocalImportResponse,
  LocalImportWarning,
  RemoveReceipt,
  ShelfBook,
  ShelfEntry,
} from '@dsh-novel/shared/wire.js'
import { must } from '../support/fixture.js'
import { readingApi, errorOf, valueOf } from '../server/api/helpers.js'

const TXT_NAME = '本地书.txt'
const TXT = ['第1章 起', '内容一', '', '第2章 承', '内容二', '', '第3章 合', '内容三'].join('\n')

it('上传导入 → 阅读 → 进度 → 导出 → 删除', async () => {
  const { api, dir } = await readingApi()
  const shelf = async () => valueOf<ShelfEntry[]>(await api('shelf'))

  const bytes = Buffer.from(TXT)
  const upload = await api(`local/import?name=${encodeURIComponent(TXT_NAME)}`, {
    method: 'POST',
    body: new Uint8Array(bytes),
  })
  expect(upload.status).toBe(200)
  const book = await valueOf<LocalImportResponse>(upload)
  expect(book).toMatchObject({
    sourceId: '__local__',
    title: '本地书',
    chapterCount: 3,
    format: 'txt',
    encoding: 'utf-8',
  })
  const bookKey = book.bookKey

  const localDir = path.join(dir, 'local')
  const files = await fs.readdir(localDir)
  const original = must(
    files.find((name) => name.endsWith('.txt')),
    '原文副本',
  )
  expect(await fs.readFile(path.join(localDir, original))).toEqual(bytes)

  // 自动入架：导入即落架，章数由导入结果统一投影
  const entry = must(
    (await shelf()).find((b) => b.bookKey === bookKey),
    '本地书架位',
  )
  expect(entry).toMatchObject({
    sourceId: '__local__',
    title: '本地书',
    totalChapters: 3,
    progress: { chapterIndex: 0, offsetRatio: 0 },
  })

  const toc = await valueOf<ChapterEntry[]>(await api(`toc?sourceId=__local__&url=${encodeURIComponent(bookKey)}`))
  expect(toc.map((c) => c.name)).toEqual(['第1章 起', '第2章 承', '第3章 合'])

  const chapter = await valueOf<ChapterContent>(
    await api(`chapter?sourceId=__local__&url=${encodeURIComponent(bookKey)}&index=1`),
  )
  expect(chapter).toEqual({ kind: 'text', text: '内容二' })

  const warnings = await valueOf<LocalImportWarning[]>(await api(`local/warnings?id=${encodeURIComponent(bookKey)}`))
  expect(warnings).toEqual([])

  const saved = await valueOf<ShelfBook>(
    await api(`shelf/${encodeURIComponent(bookKey)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ progress: { chapterIndex: 1, offsetRatio: 0.25 } }),
    }),
  )
  expect(saved).toMatchObject({ bookKey, title: '本地书', progress: { chapterIndex: 1, offsetRatio: 0.25 } })

  const updated = must(
    (await shelf()).find((b) => b.bookKey === bookKey),
    '存过进度的架位',
  )
  expect(updated).toMatchObject({
    title: '本地书',
    totalChapters: 3,
    progress: { chapterIndex: 1, offsetRatio: 0.25 },
  })

  const res = await api(
    `export?sourceId=__local__&url=${encodeURIComponent(bookKey)}&title=${encodeURIComponent('本地书')}&from=2&to=2`,
  )
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/plain')
  expect(res.headers.get('x-novel-range')).toBe('2-2')
  expect(res.headers.get('x-novel-total-chapters')).toBe('1')
  expect(res.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent('本地书')}.txt`)

  const raw = await res.arrayBuffer()
  const buf = new Uint8Array(raw)
  expect([buf[0], buf[1], buf[2]]).toEqual([0xef, 0xbb, 0xbf]) // BOM 只能查字节
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw)
  expect(text).toContain('《本地书》· 第2章 承\n\n内容二')
  expect(text).not.toContain('内容一')
  expect(text).not.toContain('内容三')

  const removed = await valueOf<RemoveReceipt>(
    await api(`local?id=${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
  )
  expect(removed).toEqual({ removed: true })

  expect((await shelf()).some((b) => b.bookKey === bookKey)).toBe(false)
  expect(await fs.readdir(localDir)).toEqual([])

  const missing = await api(`chapter?sourceId=__local__&url=${encodeURIComponent(bookKey)}&index=0`)
  expect(missing.status).toBe(404)
  expect((await errorOf(missing)).code).toBe('NotFound')

  const missingWarnings = await api(`local/warnings?id=${encodeURIComponent(bookKey)}`)
  expect(missingWarnings.status).toBe(404)

  // 再删一次：已不存在 → removed:false（缺席在本动词是幂等成功，不是故障）
  const again = await api(`local?id=${encodeURIComponent(bookKey)}`, { method: 'DELETE' })
  expect(again.status).toBe(200)
  expect(await valueOf<RemoveReceipt>(again)).toEqual({ removed: false })
})
