import { once } from 'node:events'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import iconv from 'iconv-lite'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { openEpubArchive } from '@dsh-novel/epub/archive.js'
import { DocumentWorkers } from '@dsh-novel/server/services/local/document-workers.js'
import { EpubImportError } from '@dsh-novel/epub/errors.js'
import type { EpubChapterRef, EpubDocumentRef, EpubResourceRef } from '@dsh-novel/epub/import.js'
import type { FindingEntry } from '@dsh-novel/epub/findings.js'
import {
  LocalArtifactNotFoundError,
  LocalBooks,
  LocalFileTooLargeError,
  LocalImportError,
  decodeLocalText,
  isLocalBookKey,
  splitChapters,
} from '@dsh-novel/server/services/local/localbooks.js'
import { LocalMetaFormatError, LocalMetaVersionError } from '@dsh-novel/server/services/local/local-meta.js'
import { LocalLifecycle } from '@dsh-novel/server/services/local/local-lifecycle.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { splitTextInWorker } from '@dsh-novel/server/services/local/text-import.js'
import { errorStatusOf } from '@dsh-novel/server/api/wire.js'
import { breakCrc, IMAGE_SAMPLES, makeEpubFixture } from '../../../fixtures/epub.js'
import { makeTempDir } from '../../../temp-dir.js'
import { must, pick } from '../../../support/fixture.js'

/** 文字面读：`LocalBooks` 不再单开文字出口，测试按读取面 + 唯一投影自己拼。 */
async function textOf(lb: LocalBooks, bookKey: string, index: number): Promise<string> {
  return chapterContentToText(await lb.getChapterContent(bookKey, index))
}

/** 落盘顶层元数据在测试侧的读面：形状主人是 `localbooks.ts` 的 `LocalEpubMeta`（未导出），
 *  这里只声明断言真正碰到的那几格，多一个字段都不放开。 */
interface PublishedEpubMeta {
  schemaVersion: 2
  format: 'epub'
  title: string
  author: string | null
  originalName: string
  chapters: EpubChapterRef[]
  documents: Record<string, EpubDocumentRef>
  resources: Record<string, EpubResourceRef>
  navigation: Array<{ label: string; target: unknown }>
  /** 落盘的是事实清单；`warnings` 是同一份事实的投影（新书也写，供旧版本读面降级时显示） */
  findings?: FindingEntry[]
  warnings?: Array<{ code: string }>
}

it('TXT 工作线程区分内容与存储故障，响应不回显磁盘路径', async () => {
  const dir = await makeTempDir('novel-txt-worker-')
  const file = path.join(dir, 'book.txt')
  const job = {
    file,
    title: '测试',
    originalName: 'book.txt',
    importedAt: 1,
    jsonPath: path.join(dir, 'missing', 'book.json'),
  }
  await fs.writeFile(file, '正文')
  const error: unknown = await splitTextInWorker(job).catch((e: unknown) => e)
  expect(errorStatusOf(error)).toMatchObject({ status: 500, body: { code: 'InternalError' } })
  expect(errorStatusOf(error).body.message).not.toContain(dir)
  expect(error).toMatchObject({ cause: { code: 'ENOENT' } })
  await fs.writeFile(file, '  \n ')
  const invalid: unknown = await splitTextInWorker(job).catch((e: unknown) => e)
  expect(invalid).toBeInstanceOf(LocalImportError)
  expect(errorStatusOf(invalid)).toMatchObject({ status: 400, body: { code: 'BadRequest' } })
})

describe('decodeLocalText', () => {
  it('UTF-8 无 BOM', () => {
    const r = decodeLocalText(Buffer.from('斗罗大陆正文', 'utf8'), iconv)
    expect(r).toEqual({ text: '斗罗大陆正文', encoding: 'utf-8' })
  })
  it('UTF-8 BOM：剥 BOM 并标 utf-8-bom', () => {
    const r = decodeLocalText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('正文', 'utf8')]), iconv)
    expect(r).toEqual({ text: '正文', encoding: 'utf-8-bom' })
  })
  it('UTF-16LE BOM', () => {
    const r = decodeLocalText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('正文', 'utf16le')]), iconv)
    expect(r.text).toBe('正文')
    expect(r.encoding).toBe('utf-16le')
  })
  it('GBK 回退：UTF-8 严格探测失败 → iconv gbk 解', () => {
    const gbk = iconv.encode('夜里挑灯看剑', 'gbk')
    const r = decodeLocalText(gbk, iconv)
    expect(r).toEqual({ text: '夜里挑灯看剑', encoding: 'gbk' })
  })
})

describe('splitChapters', () => {
  it('中文数字/阿拉伯数字/大写数字 + 卷回节 + 序章楔子番外', () => {
    const text = '楔子\nA\n\n第1章 初\nB\n\n第一章 终\nC\n\n卷二·试炼\nD\n\n尾声\nE\n\n番外 一\nF'
    const spans = splitChapters(text)
    expect(spans.map((s) => s.name)).toEqual(['楔子', '第1章 初', '第一章 终', '卷二·试炼', '尾声', '番外 一'])
    // 切片往返：每段内容正确
    expect(text.slice(pick(spans, 1).start, pick(spans, 1).end).trim()).toBe('B')
    expect(text.slice(pick(spans, 5).start, pick(spans, 5).end).trim()).toBe('F')
  })
  it('章前有引言 → 补「正文」首段', () => {
    const text = '这是一段引言\n\n第1章 起\n正文内容'
    const spans = splitChapters(text)
    expect(spans.map((s) => s.name)).toEqual(['正文', '第1章 起'])
    expect(text.slice(pick(spans, 0).start, pick(spans, 0).end).trim()).toBe('这是一段引言')
  })
  it('无章节标题 → 整本单章「正文」（不炸）', () => {
    const text = '只有正文\n没有标题'
    expect(splitChapters(text)).toEqual([{ name: '正文', start: 0, end: text.length }])
  })
  it('Chapter N 英文形态', () => {
    expect(splitChapters('Chapter 1 Start\nx').map((s) => s.name)).toEqual(['Chapter 1 Start'])
  })
})

describe('isLocalBookKey', () => {
  it('合法 uuid 形态 true；其余 false（防路径穿越）', () => {
    expect(isLocalBookKey('local:123e4567-e89b-12d3-a456-426614174000')).toBe(true)
    expect(isLocalBookKey('local:../../etc/passwd')).toBe(false)
    expect(isLocalBookKey('local:short')).toBe(false)
    expect(isLocalBookKey('other:123e4567-e89b-12d3-a456-426614174000')).toBe(false)
  })
})

describe('LocalBooks', () => {
  const mk = async (maxImportBytes?: number): Promise<{ lb: LocalBooks; dir: string }> => {
    const dir = await makeTempDir('novel-lb-')
    return { lb: await LocalBooks.create(dir, maxImportBytes === undefined ? {} : { maxImportBytes }), dir }
  }
  const TXT = '引言\n\n第1章 起\n内容一\n\n第2章 续\n内容二'

  it('import → 落盘两文件 + bookKey 形态 + toc/chapter 往返', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(Buffer.from(TXT, 'utf8'), '我的书.txt')
    expect(r.bookKey).toMatch(/^local:[0-9a-f-]{36}$/)
    expect(r.title).toBe('我的书') // 去扩展名
    expect(r.chapterCount).toBe(3) // 正文/第1章/第2章
    expect(r.encoding).toBe('utf-8')
    const files = await fs.readdir(path.join(dir, 'local'))
    expect(files.filter((f) => f.endsWith('.txt'))).toHaveLength(1)
    expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(1)
    const toc = await lb.getToc(r.bookKey)
    expect(toc.map((c) => c.name)).toEqual(['正文', '第1章 起', '第2章 续'])
    expect(await textOf(lb, r.bookKey, 1)).toBe('内容一')
    expect(await textOf(lb, r.bookKey, 2)).toBe('内容二')
  })

  it('文件名兜底标题剥末级扩展名（TXT 与 EPUB 同一条收口）', async () => {
    const { lb } = await mk()
    const md = await lb.import(Buffer.from('第1章 起\n正文', 'utf8'), 'note.md')
    expect(md.title).toBe('note')
    const dotted = await lb.import(Buffer.from('第1章 起\n正文', 'utf8'), '三体.第二部.txt')
    expect(dotted.title).toBe('三体.第二部')
    // EPUB 侧同一条收口：OPF 没有书名时，兜底名也只能剥掉末级扩展名
    const epub = await lb.import(makeEpubFixture('epub3-no-title'), '三体.第二部.epub')
    expect(epub.format).toBe('epub')
    expect(epub.title).toBe('三体.第二部')
  })

  it('meta 在书级缓存：章节读取不再重解析；删书后缓存失效', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(Buffer.from(TXT, 'utf8'), '缓存.txt')
    const id = r.bookKey.slice('local:'.length)
    const metaFile = path.join(dir, 'local', `${id}.json`)
    expect(await textOf(lb, r.bookKey, 1)).toBe('内容一')
    // 外部把元数据弄坏：若第二次章节读取仍解析 meta，会抛 CorruptJsonError；缓存命中则照常切片
    await fs.writeFile(metaFile, '{broken', 'utf8')
    expect(await textOf(lb, r.bookKey, 2)).toBe('内容二')
    await lb.remove(r.bookKey)
    await expect(textOf(lb, r.bookKey, 1)).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
  })

  it('超限 → LocalFileTooLargeError；空文件 → LocalImportError；都不落盘（HTTP 码归分类表，错误体不携带）', async () => {
    const { lb, dir } = await mk(10)
    await expect(lb.import(Buffer.from('一二三四五六七八九十十一', 'utf8'), 'x.txt')).rejects.toBeInstanceOf(
      LocalFileTooLargeError,
    )
    await expect(lb.import(Buffer.alloc(0), 'x.txt')).rejects.toBeInstanceOf(LocalImportError)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })

  it('亚 MiB 上限的报错用 KB，不出现「0MB」（上限可在插件页热改到 1 MiB 以下）', async () => {
    const { lb } = await mk(2 * 1024)
    const err: unknown = await lb.import(Buffer.from('x'.repeat(3 * 1024)), 'small-limit.txt').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LocalFileTooLargeError)
    expect((err as Error).message).toBe('文件超过 2KB 上限')
    expect((err as Error).message).not.toContain('0MB')
  })

  it('LRU 上限 3 本：第 4 本导入后重读第 1 本不炸（穿透读盘）', async () => {
    const { lb } = await mk()
    const keys: string[] = []
    for (let i = 0; i < 4; i++)
      keys.push((await lb.import(Buffer.from(`第1章 A${i}\nA${i}`, 'utf8'), `b${i}.txt`)).bookKey)
    expect(await textOf(lb, pick(keys, 0), 0)).toBe('A0')
  })

  it('remove 删两文件；非法 bookKey → false', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(Buffer.from(TXT, 'utf8'), 'x.txt')
    expect(await lb.remove(r.bookKey)).toBe(true)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
    expect(await lb.remove('local:../../etc')).toBe(false)
    expect(await lb.remove('local:123e4567-e89b-12d3-a456-426614174000')).toBe(false) // 不存在
  })

  it('chapter 越界/未知 bookKey → 明确报错（宁炸不猜）', async () => {
    const { lb } = await mk()
    const r = await lb.import(Buffer.from(TXT, 'utf8'), 'x.txt')
    await expect(textOf(lb, r.bookKey, 99)).rejects.toThrow()
    await expect(textOf(lb, 'local:123e4567-e89b-12d3-a456-426614174000', 0)).rejects.toThrow('不存在')
  })

  it('零内容章（两个相邻标题行）→ 文字面读返回空串，不产生负长度切片', async () => {
    const { lb } = await mk()
    const r = await lb.import(Buffer.from('第1章 一\n第2章 二\n内容', 'utf8'), 'adj.txt')
    expect(r.chapterCount).toBe(2)
    expect(await textOf(lb, r.bookKey, 0)).toBe('') // 相邻标题行 → 退化 span（start>end）→ 必须为 ''
    expect(await textOf(lb, r.bookKey, 1)).toBe('内容')
  })

  it('大 TXT 走 worker：解码、切章与元数据形态与同步路径一致', async () => {
    const { lb } = await mk(16 * 1024 * 1024)
    const body = '第一章 大\n' + '字'.repeat(5 * 1024 * 1024) + '\n第二章 尾\n结束'
    const r = await lb.import(Buffer.from(body, 'utf8'), 'big.txt')
    expect(r).toMatchObject({ format: 'txt', chapterCount: 2, encoding: 'utf-8' })
    expect(await textOf(lb, r.bookKey, 1)).toBe('结束')
  })

  it('大 TXT 走 worker：iconv 按包位置解析，不依赖宿主 cwd 的 node_modules', async () => {
    const { lb } = await mk(16 * 1024 * 1024)
    const body = '第一章 大\n' + '字'.repeat(5 * 1024 * 1024) + '\n第二章 尾\n结束'
    // cwd 换到一个没有 node_modules 的目录：worker 若按 cwd 裸 require('iconv-lite')，
    // 这里会以 Cannot find module 失败；createRequire(import.meta.url) 则按包位置解析。
    const noModules = await makeTempDir('novel-cwd-')
    const cwd = process.cwd()
    process.chdir(noModules)
    try {
      const r = await lb.import(Buffer.from(body, 'utf8'), 'big-cwd.txt')
      expect(r).toMatchObject({ format: 'txt', chapterCount: 2, encoding: 'utf-8' })
    } finally {
      process.chdir(cwd)
    }
  }, 30_000)

  it('大 TXT 走 worker：GBK 回退也按包位置解析 codec（序列化函数不引用模块别名）', async () => {
    const { lb } = await mk(16 * 1024 * 1024)
    // >4MB 触发 worker；正文故意用 GBK 才能走 iconv 分支（UTF-8 严格探测会先行成功）。
    const body = '第一章 大\n' + '夜里挑灯看剑'.repeat(400_000) + '\n第二章 尾\n结束'
    const buf = iconv.encode(body, 'gbk')
    expect(buf.length).toBeGreaterThan(4 * 1024 * 1024)
    const r = await lb.import(buf, 'big-gbk.txt')
    expect(r).toMatchObject({ format: 'txt', chapterCount: 2, encoding: 'gbk' })
    expect(await textOf(lb, r.bookKey, 1)).toBe('结束')
  }, 30_000)

  it('maxImportBytes 是活值：每次导入按当前上限判（低值拒绝、调高后放行）', async () => {
    const dir = await makeTempDir('novel-local-live-')
    let max = 1024
    const lb = await LocalBooks.create(dir, { maxImportBytes: () => max })
    await expect(lb.import(Buffer.from('x'.repeat(2048)), 'a.txt')).rejects.toBeInstanceOf(LocalFileTooLargeError)
    max = 4096
    await expect(lb.import(Buffer.from('x'.repeat(2048)), 'b.txt')).resolves.toMatchObject({ format: 'txt' })
  })
})

// ── 格式分流与 EPUB 发布/读取/删除 ────────────────────────────────────────
// 存量的 TXT 布局与元数据形态**一字不改**：`<uuid>.txt` + 无 schemaVersion 的 `<uuid>.json`
// 继续按既有形态读；EPUB 是 `<uuid>/`（documents + resources + original.epub）+ schemaVersion=2
// 的顶层元数据（提交标记）。判定按内容，后缀不参与。

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks)
}

describe('格式判定与 TXT 存量', () => {
  const TXT = '第1章 起\n内容一\n\n第2章 续\n内容二'
  const mk = async (): Promise<{ lb: LocalBooks; dir: string }> => {
    const dir = await makeTempDir('novel-lbm-')
    return { lb: await LocalBooks.create(dir), dir }
  }
  const idOf = (bookKey: string): string => bookKey.slice('local:'.length)

  it('新 TXT 元数据不带 schemaVersion / format（缺席 = 既有 TXT 形态）', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(Buffer.from(TXT, 'utf8'), '我的书.txt')
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'local', `${idOf(r.bookKey)}.json`), 'utf8')) as Record<
      string,
      unknown
    >
    expect(Object.keys(raw).sort()).toEqual(['chapters', 'encoding', 'importedAt', 'length', 'originalName', 'title'])
    expect(r).toMatchObject({
      format: 'txt',
      encoding: 'utf-8',
      chapterCount: 2,
      title: '我的书',
      warnings: [],
      book: {},
    })
  })

  it('CRLF TXT 的文字面经同一行规约（\\r 与连续空行不留在正文里）', async () => {
    const { lb } = await mk()
    const r = await lb.import(Buffer.from('第1章 起\r\n  内容一  \r\n\r\n\r\n内容二\r\n', 'utf8'), 'crlf.txt')
    expect(await textOf(lb, r.bookKey, 0)).toBe('内容一\n\n内容二')
  })

  it('存量 TXT（无 schemaVersion 的既有元数据）重启后仍可读目录/正文/导航', async () => {
    const { dir } = await mk()
    const id = '11111111-1111-4111-8111-111111111111'
    await fs.writeFile(path.join(dir, 'local', `${id}.txt`), TXT)
    await fs.writeFile(
      path.join(dir, 'local', `${id}.json`),
      JSON.stringify({
        title: '存量',
        originalName: '存量.txt',
        importedAt: 1,
        encoding: 'utf-8',
        chapters: splitChapters(TXT),
        length: TXT.length,
      }),
    )
    const again = await LocalBooks.create(dir) // 重启：新实例读同一份落盘
    expect((await again.getToc(`local:${id}`)).map((c) => c.name)).toEqual(['第1章 起', '第2章 续'])
    expect(await again.getChapterContent(`local:${id}`, 1)).toEqual({ kind: 'text', text: '内容二' })
    expect(await textOf(again, `local:${id}`, 1)).toBe('内容二')
    expect(await again.getNavigation(`local:${id}`)).toEqual({
      local: { format: 'txt', content: 'text' },
      chapters: [
        { name: '第1章 起', url: `local:${id}#0` },
        { name: '第2章 续', url: `local:${id}#1` },
      ],
      items: [
        { id: 't0', label: '第1章 起', target: { kind: 'chapter', index: 0, anchorId: null }, children: [] },
        { id: 't1', label: '第2章 续', target: { kind: 'chapter', index: 1, anchorId: null }, children: [] },
      ],
    })
    expect(await again.getImportWarnings(`local:${id}`)).toEqual([])
  })

  it('判定按内容不按后缀：.txt 名字的 EPUB 走 EPUB 路径', async () => {
    const { lb } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-rich'), '伪装.TXT')
    expect(r).toMatchObject({ format: 'epub', title: '图文样本', chapterCount: 2, encoding: null })
  })

  it('ZIP 预检后按清单分流：缺 mimetype 的 EPUB 报错，不做 TXT 兜底', async () => {
    const { lb, dir } = await mk()
    // 已按容器清单识别 EPUB，缺 mimetype 由包层点名。
    // 落回 TXT 会让一个 ZIP 被 GBK 解成一整本乱码并以 200 入架（失败冒充成功）
    const err: unknown = await lb
      .import(makeEpubFixture('epub-missing-mimetype'), '缺身份.epub')
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EpubImportError)
    expect((err as Error).message).toContain('mimetype')
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })

  it('加密条目的归档：归档层的安全拒绝照原样上抛，不落成 format:txt 的乱码书', async () => {
    const { lb, dir } = await mk()
    const keep = await lb.import(Buffer.from(TXT, 'utf8'), '既有.txt')
    // 加密位是归档层在扫中央目录时就判掉的**安全拒绝**（本插件不提供解密），不是「打不开的 ZIP」：
    // 被 catch 吞掉就会转走 TXT 链，GBK 兜底 + 无标题单章 → 一份加密 ZIP 变成 200 的乱码书
    const err: unknown = await lb.import(makeEpubFixture('encrypted-entry'), '加密.zip').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(EpubImportError)
    expect((err as Error).message).toContain('加密')
    expect((await fs.readdir(path.join(dir, 'local'))).sort()).toEqual([
      `${idOf(keep.bookKey)}.json`,
      `${idOf(keep.bookKey)}.txt`,
    ])
  })

  it('GBK 回退维持原样（不新增「二进制即拒收」启发式）', async () => {
    const { lb } = await mk()
    const r = await lb.import(iconv.encode('第1章 夜\n挑灯看剑', 'gbk'), 'gbk书.TXT')
    expect(r).toMatchObject({ format: 'txt', encoding: 'gbk', title: 'gbk书' })
    expect(await textOf(lb, r.bookKey, 0)).toBe('挑灯看剑')
  })

  it('UTF-16 文本照常按 TXT 导入（含 BOM 的非 ASCII 字节集不是 ZIP 魔数）', async () => {
    const { lb } = await mk()
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第1章 夜\n挑灯看剑', 'utf16le')])
    const r = await lb.import(buf, 'utf16书.TXT')
    expect(r).toMatchObject({ format: 'txt', encoding: 'utf-16le', title: 'utf16书' })
    expect(await textOf(lb, r.bookKey, 0)).toBe('挑灯看剑')
  })

  it('导入中断（EPUB 解析失败）：本次 UUID 的临时/已发布物与元数据全清，既有书照读', async () => {
    const { lb, dir } = await mk()
    const ok = await lb.import(Buffer.from(TXT, 'utf8'), '既有.txt')
    // broken-cover 的失败点在**文档已写盘之后**（封面验证在第二遍转换之后）：staging 里确有产物，
    // 才谈得上「清理」；坏根文件/坏图片那类失败发生在写盘之前，证不了清理
    await expect(lb.import(makeEpubFixture('epub3-broken-cover'), '坏.epub')).rejects.toThrow()
    expect((await fs.readdir(path.join(dir, 'local'))).sort()).toEqual([
      `${idOf(ok.bookKey)}.json`,
      `${idOf(ok.bookKey)}.txt`,
    ])
    expect(await textOf(lb, ok.bookKey, 1)).toBe('内容二')
  })

  it('提交标记（顶层元数据）写失败：刚发布出去的目录与原子写残留一并回收，既有书照读', async () => {
    const { lb, dir } = await mk()
    const keep = await lb.import(Buffer.from(TXT, 'utf8'), '既有.txt')
    const realRename = fs.rename
    // 只拦「EPUB 顶层元数据」那一次 rename：staging→最终目录的目标是 `<uuid>`（不带 .json 后缀），
    // 元数据是提交标记（口径②）——它没落地就不算发布完成，库里的目录只是半成品
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (/[\\/]local[\\/][0-9a-f-]{36}\.json$/.test(String(to))) throw new Error('模拟提交标记写失败')
      return realRename(from, to)
    })
    try {
      await expect(lb.import(makeEpubFixture('epub3-rich'), '样本.epub')).rejects.toThrow('模拟提交标记写失败')
    } finally {
      spy.mockRestore()
    }
    // 目录已 rename 出去、元数据的临时文件已落盘（rename 失败时它就停在那儿）：两者都归本次 UUID，
    // 必须一起消失——只剩既有那本的两件文件即证「回收是整棵的」而不是只删元数据
    expect((await fs.readdir(path.join(dir, 'local'))).sort()).toEqual([
      `${idOf(keep.bookKey)}.json`,
      `${idOf(keep.bookKey)}.txt`,
    ])
    expect(await textOf(lb, keep.bookKey, 1)).toBe('内容二')
  })

  it('删除：EPUB 是整棵目录 + 元数据（含损坏备份），TXT 是两件文件——都不留残骸', async () => {
    const { lb, dir } = await mk()
    const epub = await lb.import(makeEpubFixture('epub3-rich'), '样本.epub')
    const id = idOf(epub.bookKey)
    expect(await lb.remove(epub.bookKey)).toBe(true)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([]) // documents/resources 随目录一起走

    // 元数据损坏不影响删除（存在性只看文件在不在），且连损坏时产生的 .bak 一并清掉
    const txt = await lb.import(Buffer.from(TXT, 'utf8'), 'x.txt')
    const tid = idOf(txt.bookKey)
    await fs.writeFile(path.join(dir, 'local', `${tid}.json`), '{ 损坏的 JSON')
    await expect(lb.getToc(txt.bookKey)).rejects.toThrow()
    expect(await lb.remove(txt.bookKey)).toBe(true)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
    expect(id).not.toBe(tid)
  })
})

describe('EPUB 发布、重启读取与资源读口', () => {
  const mk = async (): Promise<{ lb: LocalBooks; dir: string }> => {
    const dir = await makeTempDir('novel-lbe-')
    return { lb: await LocalBooks.create(dir), dir }
  }

  it('发布布局：临时目录 rename 成最终目录，顶层元数据是提交标记（含阅读序列/文档/资源/导航/告警）', async () => {
    const { lb, dir } = await mk()
    const buf = makeEpubFixture('epub3-rich')
    const r = await lb.import(buf, '样本.epub')
    const id = r.bookKey.slice('local:'.length)
    expect(r).toMatchObject({ title: '图文样本', format: 'epub', encoding: null, chapterCount: 2, warnings: [] })
    expect(r.book).toEqual({
      author: '样本作者',
      coverUrl: `/novel-api/local/resource?id=${encodeURIComponent(r.bookKey)}&resourceId=r0`,
    })
    // local/ 下只有顶层元数据 + 目录：本次的临时目录已 rename 走，不留 `.importing`
    expect((await fs.readdir(path.join(dir, 'local'))).sort()).toEqual([id, `${id}.json`])
    expect((await fs.readdir(path.join(dir, 'local', id))).sort()).toEqual(['documents', 'original.epub', 'resources'])
    expect(await fs.readFile(path.join(dir, 'local', id, 'original.epub'))).toEqual(buf) // 原字节一字不差
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'local', `${id}.json`), 'utf8')) as PublishedEpubMeta
    expect(meta).toMatchObject({
      schemaVersion: 2,
      format: 'epub',
      title: '图文样本',
      author: '样本作者',
      originalName: '样本.epub',
    })
    expect(meta.chapters.map((c) => [c.index, c.label, c.documentId])).toEqual([
      [0, '第一章', 'd0'],
      [1, '第二章', 'd1'],
    ])
    expect(Object.keys(meta.documents)).toHaveLength(3)
    expect(meta.documents.d2).toMatchObject({ index: null, label: '注释', path: 'OEBPS/notes.xhtml' })
    // 资源：共享插图与封面是同一份（按书内路径去重），字节数就是落盘字节数
    expect(meta.resources).toEqual({
      r0: {
        id: 'r0',
        file: 'resources/r0.png',
        mediaType: 'image/png',
        bytes: IMAGE_SAMPLES.png.length,
        width: 2,
        height: 3,
      },
    })
    expect(meta.navigation[0]).toMatchObject({ label: '第一卷', target: null })
    expect(meta.findings).toEqual([])
    // 新书同时落一份投影给旧版本读面；读面仍以 findings 为准（同一份事实，不是第二本账）
    expect(meta.warnings).toEqual([])
  })

  it('解压预算紧张时，未引用的大文档不能挤掉主序列的正文', async () => {
    const parts = unzipSync(makeEpubFixture('zip-baseline'))
    const chapter = (text: string) =>
      strToU8(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${text}</p></body></html>`)
    parts['OEBPS/ch1.xhtml'] = chapter('山'.repeat(36_000))
    parts['OEBPS/draft.xhtml'] = chapter('林'.repeat(53_000))
    const archive = await openEpubArchive(Buffer.from(zipSync(parts, { level: 0 })), { totalBytes: 256 * 1024 })
    const local = new DocumentWorkers()
    try {
      const book = await local.importEpub(archive, await makeTempDir('novel-epub-budget-'))
      expect(book.chapters).toHaveLength(1)
    } finally {
      archive.close()
      await local.dispose()
    }
  }, 20_000)

  it('大条目 EPUB 分页留痕并保留插图与脚注，归档读取失败仍点名出错条目并回收副本', async () => {
    const { lb, dir } = await mk()
    const entries = unzipSync(makeEpubFixture('epub3-rich'))
    const first = 'OEBPS/ch1.xhtml'
    const last = 'OEBPS/ch2.xhtml'
    const paragraph = '<p>落日映在江畔，晚风吹过树梢。</p>'
    const original = Buffer.from(must(entries[first], '第一章')).toString('utf8')
    entries[first] = strToU8(original.replace('</body>', paragraph.repeat(4000) + '</body>'))
    entries[last] = strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>')
    const bytes = Buffer.from(zipSync(entries, { level: 0 }))
    const book = await lb.import(bytes, '长章.epub')
    expect(book.chapterCount).toBe(2)
    expect(book.warnings.some((w) => w.resource === last)).toBe(true)
    const again = await LocalBooks.create(dir)
    const saved = await again.getOriginal(book.bookKey)
    expect((await streamToBuffer(saved.stream)).equals(bytes)).toBe(true)
    const text = await textOf(again, book.bookKey, 0)
    expect(text.split('晚风').length).toBe(4001)
    const chapter = path.join(dir, 'local', book.bookKey.slice('local:'.length), 'documents', 'd0.json')
    // 旧读口整份解析新缓存，新读口仍读紧凑的旧缓存。尾逗号产生的空分组不能冒充有效 JSON。
    const legacy = JSON.parse(await fs.readFile(chapter, 'utf8')) as ChapterContent
    expect(chapterContentToText(legacy)).toBe(text)
    await fs.writeFile(chapter, JSON.stringify(legacy))
    expect(await textOf(again, book.bookKey, 0)).toBe(text)
    await fs.writeFile(chapter, '{"kind":"rich","documentId":"d0","nodes":[\n{"kind":"text","text":"残章"},\n\n]}')
    await expect(again.getChapterContent(book.bookKey, 0)).rejects.toBeInstanceOf(SyntaxError)
    expect(await textOf(again, book.bookKey, 1)).toBe('')
    expect(chapterContentToText(await again.getSupplement(book.bookKey, 'd2'))).toContain('脚注一')
    const image = await again.getResource(book.bookKey, 'r0')
    expect(await streamToBuffer(image.stream)).toEqual(IMAGE_SAMPLES.png)
    await again.dispose()
    await lb.remove(book.bookKey)
    await expect(lb.import(breakCrc(bytes, first), '读失败.epub')).rejects.toMatchObject({
      name: 'EpubImportError',
      message: expect.stringContaining(first) as string,
    })
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
    await lb.dispose()
  }, 20_000)

  it('降级书的元数据同时带 findings 与 warnings 投影：旧版本读面降级时仍有导入说明', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-inline-svg-anchor'), '降级.epub')
    const id = r.bookKey.slice('local:'.length)
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'local', `${id}.json`), 'utf8')) as PublishedEpubMeta
    expect(meta.findings?.map((f) => f.code)).toContain('epub-degraded-anchor')
    expect(meta.warnings?.map((w) => w.code)).toContain('epub-degraded-anchor')
  })

  it('重启读取：图文正文/导航树/补充文档/资源流都从落盘产物读出，且图文与文字共用同一内容', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-rich'), '样本.epub')
    const again = await LocalBooks.create(dir) // 重启：不依赖任何进程内状态
    const content = await again.getChapterContent(r.bookKey, 0)
    if (content.kind !== 'rich') throw new Error('第 0 章应是图文树')
    expect(content.documentId).toBe('d0')
    expect(chapterContentToText(content)).toContain('下一行')
    expect(await textOf(again, r.bookKey, 0)).toBe(chapterContentToText(content))

    const nav = await again.getNavigation(r.bookKey)
    expect(nav.local).toEqual({ format: 'epub', content: 'rich' })
    expect(nav.chapters.map((c) => c.name)).toEqual(['第一章', '第二章']) // 线性序列 = 进度/导出口径
    expect(nav.items.map((i) => i.label)).toEqual(['第一卷']) // 展示树 = 原生目录
    expect(pick(nav.items, 0).children.map((c) => c.label)).toEqual(['甲', '乙', '丙'])

    // 补充文档（脚注）可打开、不计章
    expect(chapterContentToText(await again.getSupplement(r.bookKey, 'd2'))).toContain('脚注一')
    // 资源：MIME 是验证结果，流读回的字节与落盘一致
    const res = await again.getResource(r.bookKey, 'r0')
    expect(res.mediaType).toBe('image/png')
    expect(res.bytes).toBe(IMAGE_SAMPLES.png.length)
    expect((await streamToBuffer(res.stream)).equals(IMAGE_SAMPLES.png)).toBe(true)
  })

  it('资源读口只认 ID：未知资源/未知文档/未知书/TXT 书/越界相对名 → 本地产物不存在（404 类目）', async () => {
    const { lb, dir } = await mk()
    const epub = await lb.import(makeEpubFixture('epub3-rich'), '样本.epub')
    const txt = await lb.import(Buffer.from('第1章 A\n内容', 'utf8'), 'x.txt')
    await expect(lb.getResource(epub.bookKey, 'r99')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
    await expect(lb.getSupplement(epub.bookKey, 'd99')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
    await expect(lb.getResource(epub.bookKey, '../original.epub')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
    await expect(lb.getResource(txt.bookKey, 'r0')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
    await expect(lb.getChapterContent('local:123e4567-e89b-12d3-a456-426614174000', 0)).rejects.toBeInstanceOf(
      LocalArtifactNotFoundError,
    )
    // 章号越界也是「找不到」而不是 500
    await expect(lb.getChapterContent(epub.bookKey, 99)).rejects.toBeInstanceOf(LocalArtifactNotFoundError)

    // 原型链上的名字不是 ID：表是 JSON.parse 出来的普通对象，`meta.resources['constructor']` 命中继承成员
    // 会让 `ref.file` 取到 undefined → path.resolve 抛 TypeError → 分类落 other → 500。
    // 查表只认自有键，任意构造 id 都落到「找不到」这条既有路径（404）
    for (const evil of ['constructor', '__proto__', 'toString']) {
      await expect(lb.getResource(epub.bookKey, evil), evil).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
      await expect(lb.getSupplement(epub.bookKey, evil), evil).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
    }

    // 落盘元数据被改写成越界相对名：读口也照样挡住（相对名只可能来自本仓写入，但仍夹紧在本书目录内）
    const evilId = '22222222-2222-4222-8222-222222222222'
    await fs.writeFile(
      path.join(dir, 'local', `${evilId}.json`),
      JSON.stringify({
        schemaVersion: 2,
        format: 'epub',
        title: '越界',
        author: null,
        originalName: 'e.epub',
        importedAt: 1,
        chapters: [],
        documents: {},
        navigation: [],
        warnings: [],
        resources: {
          r0: { id: 'r0', file: '../../../secret.png', mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
        },
      }),
    )
    await expect(lb.getResource(`local:${evilId}`, 'r0')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
  })

  it('资源文件被删（元数据仍在）→ 打开失败即抛，不返回半个流', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-rich'), '样本.epub')
    const id = r.bookKey.slice('local:'.length)
    await fs.rm(path.join(dir, 'local', id, 'resources', 'r0.png'))
    await expect(lb.getResource(r.bookKey, 'r0')).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
  })

  it('告警随元数据持久化：降级告警重启后仍读得到（resource 是书内逻辑名，不含主机路径）', async () => {
    const { lb, dir } = await mk()
    // 内联 SVG 里的锚点被我们自己剥掉 → 降级 + 告警（不是拒整本，口径见 import.ts 头注②）
    const r = await lb.import(makeEpubFixture('epub3-inline-svg-anchor'), '降级.epub')
    const degraded = r.warnings.filter((w) => w.code === 'epub-degraded-anchor')
    expect(degraded).toHaveLength(2)
    expect(degraded.every((w) => w.resource === 'OEBPS/ch1.xhtml')).toBe(true)
    expect(degraded.every((w) => w.message.includes('降级'))).toBe(true)
    const again = await LocalBooks.create(dir)
    expect(await again.getImportWarnings(r.bookKey)).toEqual(r.warnings)
  })

  it('旧书元数据只有投影那一版：读面照旧给痕，不静默变成「没有告警」', async () => {
    const { lb, dir } = await mk()
    const legacyId = '33333333-3333-4333-8333-333333333333'
    await fs.mkdir(path.join(dir, 'local', legacyId), { recursive: true })
    await fs.writeFile(
      path.join(dir, 'local', `${legacyId}.json`),
      JSON.stringify({
        schemaVersion: 2,
        format: 'epub',
        title: '旧书',
        author: null,
        originalName: 'old.epub',
        importedAt: 1,
        chapters: [],
        documents: {},
        resources: {},
        navigation: [],
        // 落盘形状改成事实之前的那一版：直接把拼好的句子存了下来
        warnings: [
          {
            code: 'epub-degraded-anchor',
            resource: 'OEBPS/ch1.xhtml',
            message: '导航目标锚点随被剥离的内容一起消失，已降级到该文档开头：OEBPS/ch1.xhtml#gone',
          },
        ],
      }),
    )
    const got = await lb.getImportWarnings(`local:${legacyId}`)
    expect(got).toHaveLength(1)
    expect(pick(got, 0).code).toBe('epub-degraded-anchor')
  })

  it('新书落盘的是拆开的事实清单：半径与处数在盘上，重看走同一份投影（动作句取自导入那一刻）', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-inline-svg-anchor'), '降级.epub')
    const id = r.bookKey.slice('local:'.length)
    const meta = JSON.parse(await fs.readFile(path.join(dir, 'local', `${id}.json`), 'utf8')) as PublishedEpubMeta
    const degraded = must(
      (meta.findings ?? []).find((f) => f.code === 'epub-degraded-anchor'),
      '落盘的降级事实',
    )
    expect(degraded.scope).toBe('item') // 半径在盘上，只是不外泄上 wire
    expect(degraded.severity).toBe('degraded')
    expect(degraded.count).toBeGreaterThan(0)
    const again = await LocalBooks.create(dir)
    expect(await again.getImportWarnings(r.bookKey)).toEqual(r.warnings)
  })

  it('旧 meta 缺 findings（新读面字段）+ 新代码：读时按旧 warnings 投影归一，不回写磁盘', async () => {
    const { lb, dir } = await mk()
    const r = await lb.import(makeEpubFixture('epub3-inline-svg-anchor'), '降级.epub')
    const tocBefore = await lb.getToc(r.bookKey)
    const id = r.bookKey.slice('local:'.length)
    const metaFile = path.join(dir, 'local', `${id}.json`)
    // 旧版本的落盘形状：只有拼好的句子，没有拆开的事实清单
    const stored = JSON.parse(await fs.readFile(metaFile, 'utf8')) as Record<string, unknown>
    delete stored.findings
    await fs.writeFile(metaFile, JSON.stringify(stored), 'utf8')
    const before = await fs.readFile(metaFile, 'utf8')

    // 新代码读旧书：目录照读，告警从旧投影归一出来——不是静默变成「没有痕」，也不是 undefined
    const again = await LocalBooks.create(dir)
    expect(await again.getToc(r.bookKey)).toEqual(tocBefore)
    expect(await again.getImportWarnings(r.bookKey)).toEqual(r.warnings)
    // **回填策略是读侧归一，不回写**：归一结果只进内存形状；盘上那份保持旧版本写下的形状，
    // 将来要迁移得显式做一次（回写要整份重写，而这一项只影响读面）
    expect(await fs.readFile(metaFile, 'utf8')).toBe(before)
  })

  it('文档发布后首读复用本次生成的索引，删除时同步失效', async () => {
    const { lb, dir } = await mk()
    const { bookKey, warnings } = await lb.import(Buffer.from('<h1>起</h1><p>海风</p><img alt="灯塔">'), '海.html')
    const file = path.join(dir, 'local', bookKey.slice('local:'.length) + '.json')
    const expected = warnings.slice()
    expect(expected).toHaveLength(1)
    warnings.length = 0
    await fs.writeFile(file, '{损坏的元数据')
    expect(await textOf(lb, bookKey, 0)).toContain('海风')
    expect(await lb.getImportWarnings(bookKey)).toEqual(expected)
    await lb.remove(bookKey)
    await expect(lb.getToc(bookKey)).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
  })

  it('文档索引以 UTF-8 字节为界，破坏区间、页图归属或正文时拒绝交回错误文字', async () => {
    const { dir } = await mk()
    const id = '55555555-5555-4555-8555-555555555555'
    const key = `local:${id}`
    const file = path.join(dir, 'local', id + '.json')
    const body = path.join(dir, 'local', id, 'content.utf8')
    await fs.mkdir(path.dirname(body))
    await fs.writeFile(body, '水📚火')
    const first = { name: '甲', start: 0, end: 3, page: { width: 2, height: 3 } }
    const next = { name: '乙', start: 3, end: 10, page: { width: 3, height: 2 } }
    const doc = {
      schemaVersion: 3,
      format: 'pdf',
      title: '书',
      author: null,
      originalName: '书.pdf',
      importedAt: 1,
      encoding: 'utf-8',
      chapters: [first, next],
      warnings: [],
    }
    for (const bad of [
      { ...doc, chapters: [] },
      { ...doc, chapters: [{ ...first, start: 1 }, next] },
      { ...doc, chapters: [first, { ...next, start: 4 }] },
      { ...doc, chapters: [first, { ...next, start: 2 }] },
      { ...doc, chapters: [first, { ...next, end: 1 }] },
      { ...doc, chapters: [first, { ...next, end: Number.MAX_SAFE_INTEGER }] },
      { ...doc, format: 'markdown' },
      { ...doc, chapters: [{ ...first, page: undefined }] },
      { ...doc, format: 'pdf', chapters: [{ ...first, page: { width: 1, height: 0 } }] },
    ]) {
      await fs.writeFile(file, JSON.stringify(bad))
      const books = await LocalBooks.create(dir)
      await expect(books.getToc(key)).rejects.toBeInstanceOf(LocalMetaFormatError)
    }
    await fs.writeFile(file, JSON.stringify(doc))
    const books = await LocalBooks.create(dir)
    expect(await textOf(books, key, 0)).toBe('水')
    expect(await textOf(books, key, 1)).toBe('📚火')
    expect((await books.getNavigation(key)).local).toEqual({ format: 'pdf', content: 'pages', textLayer: 'all' })
    await fs.truncate(body, 6)
    await expect(textOf(books, key, 1)).rejects.toThrow(/截断/)
    expect(await textOf(books, key, 0)).toBe('水')
  })

  it('图文索引必须绑定相应文档，局部正文截断或损坏不能伪装为纯文本', async () => {
    const { lb, dir } = await mk()
    const { bookKey } = await lb.import(Buffer.from('# 水\n\n江水\n\n# 火\n\n📚火'), '书.md')
    const id = bookKey.slice('local:'.length)
    const file = path.join(dir, 'local', id + '.json')
    const body = path.join(dir, 'local', id, 'content.jsonl')
    const meta = JSON.parse(await fs.readFile(file, 'utf8')) as {
      chapters: { documentId: string; start: number; end: number }[]
    }
    const first = pick(meta.chapters, 0)
    const second = pick(meta.chapters, 1)
    const fresh = await LocalBooks.create(dir)
    expect(await textOf(fresh, bookKey, 1)).toBe('📚火')
    for (const changes of [
      { chapters: [first, { ...second, start: second.start + 1 }] },
      { chapters: [first, { ...second, end: second.start }] },
      { chapters: [first, { ...second, documentId: first.documentId }] },
      { chapters: [first, { ...second, documentId: undefined }] },
      { resources: { r0: { mediaType: 'image/png', file: '../original.md' } } },
      { supplements: { [second.documentId]: second } },
    ]) {
      await fs.writeFile(file, JSON.stringify({ ...meta, ...changes }))
      const reload = await LocalBooks.create(dir)
      await expect(reload.getToc(bookKey)).rejects.toBeInstanceOf(LocalMetaFormatError)
    }
    await fs.writeFile(file, JSON.stringify(meta))
    const original = await fs.readFile(body, 'utf8')
    await fs.writeFile(body, original.replace(second.documentId, first.documentId))
    await expect(fresh.getChapterContent(bookKey, 1)).rejects.toThrow(/损坏|错位/)
    await fs.writeFile(body, original.replaceAll('"tag":"p"', '"tag":"a"'))
    await expect(fresh.getChapterContent(bookKey, 1)).rejects.toThrow(/损坏|错位/)
    await fs.writeFile(body, original)
    await fs.truncate(body, second.start + 1)
    await expect(fresh.getChapterContent(bookKey, 1)).rejects.toThrow(/截断/)
    expect(await textOf(fresh, bookKey, 0)).toBe('江水')
    await fs.unlink(body)
    await expect(fresh.getChapterContent(bookKey, 0)).rejects.toMatchObject({ cause: { code: 'ENOENT' } })
  })

  it('不认识的 schemaVersion / format：具名拒绝，不静默落进 TXT 分支', async () => {
    const { lb, dir } = await mk()
    const writeMeta = async (id: string, meta: unknown): Promise<void> => {
      await fs.mkdir(path.join(dir, 'local', id), { recursive: true })
      await fs.writeFile(path.join(dir, 'local', `${id}.json`), JSON.stringify(meta), 'utf8')
    }
    const base = {
      format: 'epub',
      title: '未来书',
      author: null,
      originalName: 'future.epub',
      importedAt: 1,
      chapters: [],
      documents: {},
      resources: {},
      navigation: [],
    }
    // 未来版本：磁盘上有、本版本不认识——静默当 TXT 会拿偏移表读文档索引（存量书全部打不开）
    const future = '44444444-4444-4444-8444-444444444444'
    await writeMeta(future, { ...base, schemaVersion: 999 })
    const futureErr: unknown = await lb.getToc(`local:${future}`).catch((e: unknown) => e)
    expect(futureErr).toBeInstanceOf(LocalMetaVersionError)
    expect((futureErr as Error).message).toMatch(/版本不认识.*999/s)

    // 版本认识、format 不认识：同一类拒绝（不猜它是哪种格式）
    const wrongFormat = '55555555-5555-4555-8555-555555555555'
    await writeMeta(wrongFormat, { ...base, schemaVersion: 2, format: 'mobi' })
    await expect(lb.getToc(`local:${wrongFormat}`)).rejects.toBeInstanceOf(LocalMetaVersionError)

    // 有 format 却缺版本号：可能是丢了版本号的新形状，同样不许按 TXT 读
    const noVersion = '66666666-6666-4666-8666-666666666666'
    await writeMeta(noVersion, base)
    await expect(lb.getToc(`local:${noVersion}`)).rejects.toBeInstanceOf(LocalMetaFormatError)
  })
})

describe('删除本地书的重试与收尾', () => {
  const mk = async (): Promise<{ lb: LocalBooks; dir: string }> => {
    const dir = await makeTempDir('novel-lbd-')
    return { lb: await LocalBooks.create(dir), dir }
  }

  function lockRemoval(target: string) {
    const rm = fs.rm
    return vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === target) throw Object.assign(new Error('文件被占用'), { code: 'EBUSY' })
      return rm(file, options)
    })
  }

  it('副本目录被占用时保留索引和架位，重开仍可读，释放后可重试', async () => {
    const { lb, dir } = await mk()
    const shelf = await Shelf.load(dir)
    const life = new LocalLifecycle({ copies: lb, shelf })
    const { bookKey } = await life.importBook(Buffer.from('# 随笔\n\n沿江行。'), '随笔.md')
    const target = path.join(dir, 'local', bookKey.slice('local:'.length))
    const lock = lockRemoval(target)
    try {
      await expect(life.removeBook(bookKey)).rejects.toMatchObject({ cause: { code: 'EBUSY' } })
      expect(shelf.get(bookKey)).toBeDefined()
    } finally {
      lock.mockRestore()
      await life.dispose()
      await shelf.dispose()
    }

    const reopened = await LocalBooks.create(dir)
    const books = await Shelf.load(dir)
    const retry = new LocalLifecycle({ copies: reopened, shelf: books })
    try {
      expect(books.get(bookKey)).toBeDefined()
      expect(await textOf(reopened, bookKey, 0)).toContain('沿江行。')
      expect(await retry.removeBook(bookKey)).toEqual({ removed: true })
      expect(books.get(bookKey)).toBeUndefined()
      expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
    } finally {
      await retry.dispose()
      await books.dispose()
    }
  })

  it('正文已清掉但索引被占用，原实例和重开实例都提示残缺，重试能收尾', async () => {
    const { lb, dir } = await mk()
    const { bookKey } = await lb.import(Buffer.from('听雨'), '随笔.txt')
    expect(await textOf(lb, bookKey, 0)).toBe('听雨')
    const index = path.join(dir, 'local', bookKey.slice('local:'.length) + '.json')
    const lock = lockRemoval(index)
    try {
      await expect(lb.remove(bookKey)).rejects.toMatchObject({ cause: { code: 'EBUSY' } })
    } finally {
      lock.mockRestore()
    }
    const reopened = await LocalBooks.create(dir)
    for (const books of [lb, reopened]) {
      await expect(books.getChapterContent(bookKey, 0)).rejects.toThrow(/副本不完整.*重试删除/)
    }
    expect(await reopened.remove(bookKey)).toBe(true)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })

  it('批量删除第二本失败，第一本同步移架，第二本和未处理的第三本重开仍可读', async () => {
    const { lb, dir } = await mk()
    const shelf = await Shelf.load(dir)
    const life = new LocalLifecycle({ copies: lb, shelf })
    const add = async (title: string) => (await life.importBook(Buffer.from(title), title + '.txt')).bookKey
    const first = await add('甲')
    const second = await add('乙')
    const last = await add('丙')
    const target = path.join(dir, 'local', second.slice('local:'.length) + '.txt')
    const lock = lockRemoval(target)
    try {
      await expect(life.removeBooks([first, second, last])).rejects.toMatchObject({ cause: { code: 'EBUSY' } })
      expect(shelf.list().map((book) => book.bookKey)).toEqual([second, last])
    } finally {
      lock.mockRestore()
      await life.dispose()
      await shelf.dispose()
    }
    const reopened = await LocalBooks.create(dir)
    const books = await Shelf.load(dir)
    const retry = new LocalLifecycle({ copies: reopened, shelf: books })
    try {
      expect(books.list().map((book) => book.bookKey)).toEqual([second, last])
      await expect(reopened.getToc(first)).rejects.toBeInstanceOf(LocalArtifactNotFoundError)
      expect(await textOf(reopened, second, 0)).toBe('乙')
      expect(await textOf(reopened, last, 0)).toBe('丙')
      expect(await retry.removeBooks([first, second, last])).toEqual({ removed: 2 })
      expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
    } finally {
      await retry.dispose()
      await books.dispose()
    }
  })

  it('流式读取期间删除，释放句柄后可彻底清理', async () => {
    const { lb, dir } = await mk()
    const { bookKey } = await lb.import(makeEpubFixture('epub3-rich'), '样本.epub')
    const res = await lb.getResource(bookKey, 'r0')
    let removed = false
    try {
      removed = await lb.remove(bookKey)
    } catch {
      // 有的平台不允许删除正在被读取的文件，失败时必须还能凭索引重试。
      const meta = path.join(dir, 'local', bookKey.slice('local:'.length) + '.json')
      expect((await fs.stat(meta)).isFile()).toBe(true)
    } finally {
      if (!res.stream.closed) {
        const closed = once(res.stream, 'close')
        res.stream.destroy()
        await closed
      }
    }
    expect(await lb.remove(bookKey)).toBe(!removed)
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })
})

describe('本地文件的终点判据：坏字节不许冒充可读文本', () => {
  const mk = async (): Promise<LocalBooks> => {
    const dir = await makeTempDir('novel-lb-gate-')
    return LocalBooks.create(dir)
  }

  it('文件头被清零的坏归档：解码里有空字符即拒，点名原因，不再报「1 章导入成功」', async () => {
    const lb = await mk()
    // 名字刻意不声明 .epub：声明名规则在解码之前就先答「内容不是 ZIP」，这条钉的是解码终点的断言
    const buf = Buffer.concat([Buffer.alloc(32), Buffer.from([0x14, 0x22, 0x45, 0x66]), Buffer.alloc(2048)])
    const err = await lb.import(buf, 'spider-8.bin').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(LocalImportError)
    expect((err as Error).message).toMatch(/空字符/)
    expect((err as Error).message).not.toMatch(/成功/)
  })

  it('文件头被清零的 EPUB（64 个 0x00 + 正常 ZIP 字节）：按声明名拒收，不落成 1 章乱码', async () => {
    const lb = await mk()
    // 形状取自真实样本：前 64 字节全零，后面仍是正常归档；名字声明 .epub。
    // 入口的「声明是 EPUB 而内容没有 ZIP 本地头」先答，不能让它落进 TXT 链。
    const buf = Buffer.concat([Buffer.alloc(64), makeEpubFixture('epub2-basic')])
    await expect(lb.import(buf, 'spider-8.epub')).rejects.toThrow(/声明是 EPUB/)
  })

  it('整本只剩空白的 TXT 拒绝入架，不留半截原文', async () => {
    const dir = await makeTempDir('novel-lb-gate-')
    const lb = await LocalBooks.create(dir)
    await expect(lb.import(Buffer.from('   \n\t  \n\u3000  ', 'utf8'), 'blank.txt')).rejects.toThrow(
      /没有可读的内容|空白/,
    )
    expect(await fs.readdir(path.join(dir, 'local'))).toEqual([])
  })

  it('GBK 短篇带 ESC/BEL 之类控制字符但没有 NUL：照旧导入成功', async () => {
    // ADR-0014 的防回归钉：被否的是「对一切非 UTF-8 字节判拒」的全量启发式，
    // 现网真有这种导出 TXT——拒掉它比偶尔一本乱码书更坏
    const lb = await mk()
    const gbk = Buffer.concat([iconv.encode('第1章 起\n内容一\x1b\x07内容二', 'gbk')])
    const r = await lb.import(gbk, 'legacy.txt')
    expect(r.format).toBe('txt')
    expect(r.chapterCount).toBe(1)
    expect(r.encoding).toBe('gbk')
  })

  it('损坏的 PDF 与不支持的 BOOKMOBI 具名拒收，不回退文本', async () => {
    const lb = await mk()
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('%\xe2\xe3\xcf\xd3\n'), Buffer.alloc(512)])
    await expect(lb.import(pdf, 'scan.pdf')).rejects.toThrow(/PDF/)
    // 具名魔数在声明名之前判：同一份 PDF 声明成 .epub，报的仍是 PDF 而不是「声明是 EPUB」
    await expect(lb.import(pdf, 'scan.epub')).rejects.toThrow(/PDF/)
    // 内容赢：名字写成 .txt 也不许把纯文本型 PDF 当 TXT 吞掉
    await expect(lb.import(pdf, 'scan.txt')).rejects.toThrow(/PDF/)
    const pdb = Buffer.alloc(168)
    pdb.write('BOOKMOBI', 60, 'ascii')
    pdb.write('Some Title\u0000\u0000'.slice(0, 32), 0, 'latin1')
    await expect(lb.import(pdb, 'mobi-book.mobi')).rejects.toThrow(/MOBI/)
  })

  it('UMD 容器头：明确拒收并点名 UMD（不再落成一本乱码书）', async () => {
    const lb = await mk()
    const umd = Buffer.concat([Buffer.from([0x89, 0x9b, 0x9a, 0xde]), Buffer.from('UMD 样本正文')])
    await expect(lb.import(umd, 'book.umd')).rejects.toThrow(/UMD/)
  })

  it('声明是 EPUB 而内容不是 ZIP：拒收并指路改回 .txt；内容与声明不符不得静默入架', async () => {
    const lb = await mk()
    const html = Buffer.from('<html><body><p>登录已过期</p></body></html>', 'utf8')
    await expect(lb.import(html, 'x.epub')).rejects.toThrow(/声明是 EPUB/)
    await expect(lb.import(html, 'x.EPUB')).rejects.toThrow(/改回 \.txt/)
  })
})
