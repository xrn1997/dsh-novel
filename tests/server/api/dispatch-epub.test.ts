import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import path from 'node:path'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import type {
  ApiEnvelope,
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  LocalImportResponse,
  LocalImportWarning,
  ShelfEntry,
} from '@dsh-novel/shared/wire.js'
import { LOCAL_SOURCE_ID, paramOps, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import { IMAGE_SAMPLES, makeEpubFixture } from '../../fixtures/epub.js'
import { must, pick } from '../../support/fixture.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { envelopeOf, errorOf, startServer, valueOf } from './helpers.js'

/**
 * 本地 EPUB 的 HTTP 集成：真 http.Server + 真 ReadingService + 临时数据根（无假 handler）。
 * 覆盖导入回执、图文正文、线性目录与导航树、补充文档、资源流与安全头、删除与失败清理。
 * 响应的值形状钉在 wire（`LocalImportResponse` / `ChapterContent` / `BookNavigation`），
 * 这里断言的是**真实响应体与真实落盘**，不是「状态码 200 就算过」。
 */

let svc: ReadingService, base: string, close: () => Promise<void>, dataDir: string
beforeAll(async () => {
  dataDir = await makeTempDir('novel-apiep-')
  svc = trackService(
    await ReadingService.create({
      dir: dataDir,
      fetchImpl: async () => new Response('', { status: 404 }), // 本地书面不触网
    }),
  )
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

const api = (route: string): string => `${base}/novel-api/${route}`

/** fixture 的 Buffer → BodyInit：DOM 的 BodyInit 不收 Buffer（ArrayBufferLike 泛型差异），字节原样拷一份 */
const bodyOf = (fixture: string): BodyInit => new Uint8Array(makeEpubFixture(fixture))

/** 真 HTTP 导入一份 fixture；失败时把错误体带进断言消息 */
async function importBook(fixture: string, name: string): Promise<LocalImportResponse> {
  const r = await fetch(api(queries.localImport({ name })), {
    method: 'POST',
    body: bodyOf(fixture),
  })
  const text = await r.text()
  expect(r.status, text).toBe(200)
  const env = JSON.parse(text) as ApiEnvelope<LocalImportResponse>
  return must(env.value, '导入回执')
}

const localEntries = async (): Promise<string[]> => (await fs.readdir(path.join(dataDir, 'local'))).sort()
const idOf = (bookKey: string): string => bookKey.slice('local:'.length)
/** 本书的落盘物「在不在」：EPUB 是目录 + 顶层元数据两件（用例共享数据根，故按 ID 断言而不清空比对） */
const expectGone = async (bookKey: string): Promise<void> => {
  const entries = await localEntries()
  expect(entries, bookKey).not.toContain(idOf(bookKey))
  expect(entries, bookKey).not.toContain(`${idOf(bookKey)}.json`)
}
const expectPresent = async (bookKey: string): Promise<void> => {
  const entries = await localEntries()
  expect(entries, bookKey).toContain(idOf(bookKey))
  expect(entries, bookKey).toContain(`${idOf(bookKey)}.json`)
}
const chapterUrl = (bookKey: string, index: number): string =>
  api(queries.chapter({ sourceId: LOCAL_SOURCE_ID, url: bookKey, index }))

describe('EPUB 导入 → 阅读（真实 HTTP）', () => {
  it('导入回执是 LocalImportResponse：书目字段 + 章数/格式/编码/告警，并自动上架', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    expect(book).toMatchObject({
      sourceId: LOCAL_SOURCE_ID,
      title: '图文样本',
      author: '样本作者',
      totalChapters: 2,
      chapterCount: 2,
      format: 'epub',
      encoding: null,
      warnings: [],
    })
    // 封面走 wire 的资源路径构造器（本地资源口），前端拿到即可显示
    expect(book.coverUrl).toBe(`/novel-api/${queries.localResource({ id: book.bookKey, resourceId: 'r0' })}`)
    const shelf = await valueOf<ShelfEntry[]>(await fetch(api('shelf')))
    expect(shelf.map((b) => b.bookKey)).toContain(book.bookKey)
  })

  it('GET /chapter 返回图文树，文字投影与它同源', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const content = await valueOf<ChapterContent>(await fetch(chapterUrl(book.bookKey, 0)))
    expect(content.kind).toBe('rich')
    if (content.kind !== 'rich') throw new Error('期望图文正文（rich）')
    expect(content.documentId).toBe('d0')
    expect(pick(content.nodes, 0)).toMatchObject({ kind: 'element', tag: 'h1' })
    expect(await svc.reading.chapter(LOCAL_SOURCE_ID, book.bookKey, 0)).toBe(chapterContentToText(content))
    // 章号越界 → 404（本地产物不存在），不是 500
    expect((await fetch(chapterUrl(book.bookKey, 99))).status).toBe(404)
  })

  it('GET /toc 仍是线性旧响应；GET /navigation 给线性序列 + 原生目录树（同章多锚点各自成条）', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const toc = await valueOf<ChapterEntry[]>(
      await fetch(api(queries.toc({ sourceId: LOCAL_SOURCE_ID, url: book.bookKey }))),
    )
    expect(toc).toEqual([
      { name: '第一章', url: `${book.bookKey}#0` },
      { name: '第二章', url: `${book.bookKey}#1` },
    ])
    const nav = await valueOf<BookNavigation>(
      await fetch(api(queries.navigation({ sourceId: LOCAL_SOURCE_ID, url: book.bookKey }))),
    )
    expect(nav.chapters).toEqual(toc) // 线性序列与 toc 同一份（进度/导出口径）
    expect(nav.items.map((i) => i.label)).toEqual(['第一卷'])
    const root = pick(nav.items, 0)
    expect(root.children.map((i) => i.label)).toEqual(['甲', '乙', '丙'])
    expect(root.target).toBeNull() // 分组标题没有目标
    const leaves = root.children
    expect(leaves.map((i) => i.target)).toEqual([
      { kind: 'chapter', index: 0, anchorId: expect.stringMatching(/^a\d+$/) as string },
      { kind: 'chapter', index: 0, anchorId: expect.stringMatching(/^a\d+$/) as string },
      { kind: 'chapter', index: 1, anchorId: expect.stringMatching(/^a\d+$/) as string },
    ])
    expect(must(pick(leaves, 0).target, '叶目标').anchorId).not.toBe(must(pick(leaves, 1).target, '叶目标').anchorId)
  })

  it('GET local/document 读补充文档（脚注）；未知文档 ID → 404', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const notes = await valueOf<ChapterContent>(
      await fetch(api(queries.localDocument({ id: book.bookKey, documentId: 'd2' }))),
    )
    expect(notes).toMatchObject({ kind: 'rich', documentId: 'd2' })
    expect(chapterContentToText(notes)).toContain('脚注一')
    expect((await fetch(api(queries.localDocument({ id: book.bookKey, documentId: 'd99' })))).status).toBe(404)
    // 原型链成员（JSON.parse 出的普通对象会命中它们）不是文档 ID：取到 undefined 的 file 会炸成 500，
    // 只按自有键查表才落回「找不到」的既有路径
    for (const evil of ['constructor', '__proto__', 'toString']) {
      expect((await fetch(api(queries.localDocument({ id: book.bookKey, documentId: evil })))).status, evil).toBe(404)
    }
  })

  it('GET local/resource：验证过的 MIME、nosniff、同源 CORP、私有缓存，字节与落盘一致', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const r = await fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
    expect(r.headers.get('x-content-type-options')).toBe('nosniff')
    expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(r.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(r.headers.get('content-length')).toBe(String(IMAGE_SAMPLES.png.length))
    expect(Buffer.from(await r.arrayBuffer()).equals(IMAGE_SAMPLES.png)).toBe(true)
    // 只认不透明 ID：未知 ID、路径形态与原型链成员一律 404（路径从不来自请求）
    for (const bad of ['r99', '../../original.epub', 'constructor', '__proto__', 'toString']) {
      expect((await fetch(api(queries.localResource({ id: book.bookKey, resourceId: bad })))).status, bad).toBe(404)
    }
  })

  it('独立 SVG 资源额外附强 CSP（default-src none + sandbox）', async () => {
    const book = await importBook('epub3-svg-figure', '矢量.epub')
    const r = await fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/svg+xml')
    expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(await r.text()).toContain('<svg')
  })

  it('GET local/warnings 回持久化的导入说明（干净书空数组）', async () => {
    const clean = await importBook('epub3-rich', '干净.epub')
    const degraded = await importBook('epub3-inline-svg-anchor', '降级.epub')
    expect(await valueOf<LocalImportWarning[]>(await fetch(api(queries.localWarnings({ id: clean.bookKey }))))).toEqual(
      [],
    )
    const warnings = await valueOf<LocalImportWarning[]>(
      await fetch(api(queries.localWarnings({ id: degraded.bookKey }))),
    )
    expect(warnings.map((w) => w.code)).toContain('epub-degraded-anchor')
  })

  it('跨源 Origin 被既有 fence 拒（资源口也不例外）', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const r = await fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })), {
      headers: { origin: 'https://evil.example', referer: 'https://evil.example/page' },
    })
    expect(r.status).toBe(403)
  })

  it('断连的请求只销毁自己那条流：随后的资源请求照常拿全字节', async () => {
    const book = await importBook('epub3-rich', '样本.epub')
    const ctrl = new AbortController()
    const aborted = fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })), { signal: ctrl.signal })
    ctrl.abort()
    await expect(aborted).rejects.toThrow()
    const r = await fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })))
    expect(r.status).toBe(200)
    expect(Buffer.from(await r.arrayBuffer()).equals(IMAGE_SAMPLES.png)).toBe(true)
  })

  it('断开发生在「打开资源」那次 await 之内：那条流也必须被销毁（不留 fd 到 GC）', async () => {
    // 上面那条是概率性的（abort 与请求谁先到不确定）；这条把窗口变成**确定性**的：
    // 资源口的收尾监听挂在 `await getLocalResource(...)`（查表 + 打开文件/stat）**之后**，
    // 客户端若在那次 await 期间就断开，`close` 早已发过、挂监听也等不到第二次——那条流
    // 必须在这里销毁（否则 fd 挂到 GC，而 Node ≥22 把「GC 期关闭仍打开的 FileHandle」升格成未捕获错误，
    // 表现为整轮测试在收尾处红，不是某条用例失败）。这里把那次 await 拉成一个显式闸，
    // 在闸里断开，再放行——断言的是**返回的那条流被销毁了**。
    const book = await importBook('epub3-rich', '断开窗口.epub')
    let entered: () => void = () => undefined
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let openGate: () => void = () => undefined
    const held = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const stream = new Readable({ read() {} })
    const spy = vi.spyOn(svc.local, 'getResource').mockImplementation(async () => {
      entered() // 告诉用例：服务端已经进到这次 await 里了
      await held // 闸：断开就发生在这里面
      return { mediaType: 'image/png', bytes: 10, stream }
    })
    try {
      const ctrl = new AbortController()
      const aborted = fetch(api(queries.localResource({ id: book.bookKey, resourceId: 'r0' })), {
        signal: ctrl.signal,
      }).catch(() => undefined)
      await reached
      ctrl.abort()
      // 让服务端先观察到 socket 断开（close 在 abort 之后到达），再放行这次「打开」
      await new Promise((resolve) => setTimeout(resolve, 50))
      openGate()
      await aborted
      // 回归钉子：不销毁则断言在 2s 内保持 false → 红
      await vi.waitFor(() => expect(stream.destroyed, '断开后返回的流必须被就地销毁').toBe(true), { timeout: 2_000 })
    } finally {
      spy.mockRestore()
      stream.destroy()
    }
  })
})

describe('EPUB 的失败与删除（真实 HTTP）', () => {
  it('导入中断（坏 EPUB）→ 400；local/ 不留痕；既有书照读', async () => {
    const keep = await importBook('epub3-rich', '既有.epub')
    const before = await localEntries()
    const r = await fetch(api(queries.localImport({ name: '坏.epub' })), {
      method: 'POST',
      body: bodyOf('epub3-broken-cover'),
    })
    expect(r.status).toBe(400)
    const env = await envelopeOf<LocalImportResponse>(r)
    expect(must(env.error, '错误信封').code).toBe('BadRequest')
    expect(await localEntries()).toEqual(before)
    expect((await fetch(chapterUrl(keep.bookKey, 0))).status).toBe(200)
  })

  it('导入的内容不是可读 EPUB → 400 且点名（内容判定：改名字不能绕过）', async () => {
    const r = await fetch(api(queries.localImport({ name: '伪装.txt' })), {
      method: 'POST',
      body: bodyOf('epub-entity-internal'),
    })
    expect(r.status).toBe(400)
    expect((await errorOf(r)).message).toContain('实体声明')
  })

  it('ZIP 加密条目的归档 → 400：不落成 format:txt 的乱码书，也不入架', async () => {
    const before = await localEntries()
    const shelfOf = async (): Promise<string[]> =>
      (await valueOf<ShelfEntry[]>(await fetch(api('shelf')))).map((b) => b.bookKey)
    const shelfBefore = await shelfOf()
    const r = await fetch(api(queries.localImport({ name: '加密.zip' })), {
      method: 'POST',
      body: bodyOf('encrypted-entry'),
    })
    expect(r.status).toBe(400)
    const body = await envelopeOf<LocalImportResponse>(r)
    const error = must(body.error, '错误信封')
    expect(error.code).toBe('BadRequest')
    expect(error.message).toContain('加密')
    // 回执不是成功信封：没有 value（也就不可能带 format:'txt' 的乱码书）
    expect(body.value).toBeUndefined()
    expect(await localEntries()).toEqual(before)
    expect(await shelfOf()).toEqual(shelfBefore)
  })

  it('.txt 名字的合法 EPUB 走图文路径（后缀不参与判定）', async () => {
    const ok = await importBook('epub3-rich', '伪装.txt')
    expect(ok).toMatchObject({ format: 'epub', title: '图文样本', author: '样本作者' })
  })

  it('DELETE local / shelf 单删 / 批删：EPUB 整棵目录随条目走，删后新请求 404', async () => {
    const viaLocal = await importBook('epub3-rich', 'a.epub')
    expect((await fetch(api(queries.localDelete({ id: viaLocal.bookKey })), { method: 'DELETE' })).status).toBe(200)
    await expectGone(viaLocal.bookKey)
    expect((await fetch(chapterUrl(viaLocal.bookKey, 0))).status).toBe(404)
    expect((await fetch(api(queries.localResource({ id: viaLocal.bookKey, resourceId: 'r0' })))).status).toBe(404)

    const single = await importBook('epub2-basic', 'b.epub')
    const another = await importBook('epub3-rich', 'c.epub')
    await fetch(api(paramOps.shelfDelete.path(single.bookKey)), { method: 'DELETE' })
    // 只删这本的目录与元数据：另一本照旧在
    await expectGone(single.bookKey)
    await expectPresent(another.bookKey)
    const batch = await fetch(api(ROUTES.shelfBatchDelete.path), {
      method: 'POST',
      body: JSON.stringify({ keys: [another.bookKey] }),
    })
    expect((await valueOf<{ removed: number }>(batch)).removed).toBe(1)
    await expectGone(another.bookKey)
  })
})
