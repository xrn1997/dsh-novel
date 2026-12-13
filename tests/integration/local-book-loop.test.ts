import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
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
import { makeTempDir, trackService } from '../temp-dir.js'
import { errorOf, startServer, valueOf } from '../server/api/helpers.js'

/**
 * 本地书全链（只走 `/novel-api` 公开路由）：真实临时目录写 TXT → 上传导入 → 自动入架 → 目录 → 正文
 * → 存进度 → 导出区间 → 删除。
 *
 * 断言只碰两类事实：公开响应，以及磁盘上真实存在的副本（`local/<uuid>.txt` + 顶层元数据）——
 * 「导入」是不是真发布、删除是不是真清理，都从磁盘读，不 import `LocalBooks`。
 */

const TXT_NAME = '本地书.txt'
const TXT = ['第1章 起', '内容一', '', '第2章 承', '内容二', '', '第3章 合', '内容三'].join('\n')

/** 落盘顶层元数据在测试侧的读面：只声明断言真正碰到的那几格（形状主人是 `localbooks.ts`）。 */
interface StoredTextMeta {
  title: string
  originalName: string
  encoding: string
  length: number
  chapters: Array<{ name: string }>
}

let svc: ReadingService, base: string, close: () => Promise<void>
let dataDir = ''
let bookKey = ''
let txtPath = ''
let metaPath = ''

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

function decodeBody(buf: ArrayBuffer): string {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(buf))
}

async function shelf(): Promise<ShelfEntry[]> {
  return valueOf<ShelfEntry[]>(await api('shelf'))
}

async function readMeta(): Promise<StoredTextMeta> {
  return JSON.parse(await fs.readFile(metaPath, 'utf8')) as StoredTextMeta
}

beforeAll(async () => {
  dataDir = await makeTempDir('novel-int-local-')
  // 本地链零网络：抓取替身只在边界上把一切出站打成 404
  svc = trackService(
    await ReadingService.create({
      dir: dataDir,
      fetchImpl: async () => new Response('', { status: 404 }),
    }),
  )
  ;({ base, close } = await startServer(svc))
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('本地书全链：上传导入 → 阅读 → 进度 → 导出 → 删除', () => {
  it('① 上传 TXT：导入回执是本地书，副本两件真的落盘，且自动入架', async () => {
    // 用户手里的文件真实写进临时目录，再从磁盘读出字节上传（与浏览器上传同一条路由入口）
    const inbox = await makeTempDir('novel-int-inbox-')
    const uploadPath = path.join(inbox, TXT_NAME)
    await fs.writeFile(uploadPath, TXT, 'utf8')
    const bytes = await fs.readFile(uploadPath)

    const res = await api(`local/import?name=${encodeURIComponent(TXT_NAME)}`, {
      method: 'POST',
      body: new Uint8Array(bytes),
    })
    expect(res.status).toBe(200)
    const book = await valueOf<LocalImportResponse>(res)
    expect(book).toMatchObject({
      sourceId: '__local__',
      title: '本地书',
      chapterCount: 3,
      format: 'txt',
      encoding: 'utf-8',
    })
    bookKey = book.bookKey
    expect(bookKey).toMatch(/^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    // 磁盘事实：原文副本 + 顶层元数据；原文逐字节等于上传内容
    const id = bookKey.slice('local:'.length)
    txtPath = path.join(dataDir, 'local', `${id}.txt`)
    metaPath = path.join(dataDir, 'local', `${id}.json`)
    expect(Buffer.compare(await fs.readFile(txtPath), bytes)).toBe(0)
    const meta = await readMeta()
    expect(meta).toMatchObject({ title: '本地书', originalName: TXT_NAME, encoding: 'utf-8', length: TXT.length })
    expect(meta.chapters.map((c) => c.name)).toEqual(['第1章 起', '第2章 承', '第3章 合'])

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
  })

  it('② 目录与正文：TXT 章节切分可读，正文只有本章内容', async () => {
    const toc = await valueOf<ChapterEntry[]>(await api(`toc?sourceId=__local__&url=${encodeURIComponent(bookKey)}`))
    expect(toc.map((c) => c.name)).toEqual(['第1章 起', '第2章 承', '第3章 合'])

    const chapter = await valueOf<ChapterContent>(
      await api(`chapter?sourceId=__local__&url=${encodeURIComponent(bookKey)}&index=1`),
    )
    expect(chapter).toEqual({ kind: 'text', text: '内容二' })

    const warnings = await valueOf<LocalImportWarning[]>(await api(`local/warnings?id=${encodeURIComponent(bookKey)}`))
    expect(warnings).toEqual([])
  })

  it('③ 进度：PUT 后读回同一份，元数据不被进度写口动到', async () => {
    const saved = await valueOf<ShelfBook>(
      await api(`shelf/${encodeURIComponent(bookKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ progress: { chapterIndex: 1, offsetRatio: 0.25 } }),
      }),
    )
    expect(saved).toMatchObject({ bookKey, title: '本地书', progress: { chapterIndex: 1, offsetRatio: 0.25 } })

    const entry = must(
      (await shelf()).find((b) => b.bookKey === bookKey),
      '存过进度的架位',
    )
    expect(entry).toMatchObject({
      title: '本地书',
      totalChapters: 3,
      progress: { chapterIndex: 1, offsetRatio: 0.25 },
    })
  })

  it('④ 导出区间：from=2&to=2 只出第二章，响应头与正文都是本次范围', async () => {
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
    const text = decodeBody(raw)
    expect(text).toContain('《本地书》· 第2章 承\n\n内容二')
    expect(text).not.toContain('内容一')
    expect(text).not.toContain('内容三')
  })

  it('⑤ 删除：副本两件真被清掉、架位消失，读口如实报 404（不再假装可读）', async () => {
    const removed = await valueOf<RemoveReceipt>(
      await api(`local?id=${encodeURIComponent(bookKey)}`, { method: 'DELETE' }),
    )
    expect(removed).toEqual({ removed: true })

    expect((await shelf()).some((b) => b.bookKey === bookKey)).toBe(false)
    await expect(fs.stat(txtPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(metaPath)).rejects.toMatchObject({ code: 'ENOENT' })

    const chapter = await api(`chapter?sourceId=__local__&url=${encodeURIComponent(bookKey)}&index=0`)
    expect(chapter.status).toBe(404)
    expect((await errorOf(chapter)).code).toBe('NotFound')

    const warnings = await api(`local/warnings?id=${encodeURIComponent(bookKey)}`)
    expect(warnings.status).toBe(404)

    // 再删一次：已不存在 → removed:false（缺席在本动词是幂等成功，不是故障）
    const again = await api(`local?id=${encodeURIComponent(bookKey)}`, { method: 'DELETE' })
    expect(again.status).toBe(200)
    expect(await valueOf<RemoveReceipt>(again)).toEqual({ removed: false })
  })
})
