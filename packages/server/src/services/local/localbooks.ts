import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import iconv from 'iconv-lite'
import {
  LocalImportError,
  TEXT_IMPORT_WORKER_MIN_BYTES,
  assertReadableDecodedText,
  decodeLocalText,
  splitChapters,
  splitTextInWorker,
} from './text-import.js'
export { LocalImportError, decodeLocalText, splitChapters } from './text-import.js'
import { Readable } from 'node:stream'
import {
  LOCAL_BOOK_EXTENSIONS,
  LOCAL_SOURCE_ID,
  pdfTextLayer,
  planarNavigation,
  resourceUrl,
} from '@dsh-novel/shared/wire.js'
import type {
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  LocalImportWarning,
  LocalBookFormat,
  NavigationItem,
  ShelfBook,
} from '@dsh-novel/shared/wire.js'
import { openEpubArchive } from '@dsh-novel/epub/archive.js'
import { decodeEpubDocument, type EpubImportData } from '@dsh-novel/epub/import.js'
import { warningListOf } from '@dsh-novel/epub/findings.js'
import { LocalDocuments, isDocxArchive, originalDocument } from './documents.js'
import { decodeLocalMeta, isEpubMeta, LOCAL_META_SCHEMA_VERSION } from './local-meta.js'
import type {
  LocalEpubMeta,
  LocalMeta,
  LocalTextMeta,
  StoredDocumentMeta,
  StoredEpubMetaV2,
  StoredTextMeta,
} from './local-meta.js'
import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import { formatByteLimit } from '../cache/size.js'
import { readJson, writeJsonAtomic, isAtomicTemp, backupPathOf } from '../cache/storage.js'
import { readValue, type ValueSource } from '../sources/value-source.js'

/** 本地书的保留源 id：**单主人是 shared/wire.ts**；此处 re-export 保留既有 import 路径。 */
export { LOCAL_SOURCE_ID }

/** 章节偏移表项（形状住在 `local-meta.ts` 的存储/读 codec）：re-export 保留既有 import 路径。 */
export type { ChapterSpan } from './local-meta.js'

/** bookKey 形态 `local:<uuid>`；严格 uuid 校验兼防路径穿越 */
export const BOOK_KEY_RE = /^local:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
export function isLocalBookKey(bookKey: string): boolean {
  return BOOK_KEY_RE.test(bookKey)
}

/** 本地书文件超限——类目 local-too-large（413 PayloadTooLarge 由分类表投影，与空文件的 400 分列） */
export class LocalFileTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/** 本地产物不存在（元数据 / 章号 / 文档 / 资源查不到）——类目 not-found（404）。与导入失败分列：
 *  读一个不存在的东西不是「这次的输入不成立」。 */
export class LocalArtifactNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/** 导入结果里可进书架的书目字段（字段名与 wire 的 ShelfBook 同源，不另立字段表）。
 *  EPUB 有作者/封面，TXT 全缺席；总章数不进这里——它由门面从 `chapterCount` 统一投影。 */
export type LocalBookMeta = Pick<ShelfBook, 'author' | 'coverUrl'>

/** 本地导入结果（服务层据此入架并投影成 wire 的 LocalImportResponse） */
export interface LocalImportResult {
  bookKey: string
  title: string
  chapterCount: number
  format: LocalBookFormat
  /** 整本编码；EPUB 恒 null（各文档可能各自编码，不伪称整本 UTF-8） */
  encoding: string | null
  warnings: LocalImportWarning[]
  book: LocalBookMeta
}

/** 本地资源读口（**仅 Node 内部**：流与 MIME 不上 wire，磁盘路径不出现在返回形状里） */
export interface LocalResource {
  /** 导入期**验证结果**的 MIME（不是 manifest 声明） */
  readonly mediaType: string
  /** **打开时 stat 出的真实字节数**（响应头用）：导入期记的落盘值只在元数据里，文件被截断时按它发 content-length 会让客户端等一条永远不来的尾巴 */
  readonly bytes: number
  /** 已成功打开的落盘资源流：打开失败即抛，响应头不会先发。调用方负责在断连/出错时销毁 */
  readonly stream: Readable
}

export type LocalOriginal = LocalResource & { fileName: string }

/** 上传名只供下载时显示。保留匹配的扩展名（如 .htm），伪装过的容器按实际格式改正。 */
function originalName(name: string, format: LocalBookFormat): string {
  const { name: stem, ext } = path.win32.parse(name)
  const extensions = LOCAL_BOOK_EXTENSIONS[format]
  const suffix = extensions.some((e) => e === ext.toLowerCase()) ? ext : extensions[0]
  const base = stem
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_')
    .trim()
    .slice(0, 180)
    .toWellFormed()
  return (base || 'book') + suffix
}

/** 本地导入上限（缺省 50MB）。**这个数是唯一主人**：传输层、门面回退与 `src/config.ts` 的 schema `.default()` 全走它——
 *  流读时按它计数，解析层再判一次，两边不一致会出现「读进来了却拒不解析」的错觉。 */
export const DEFAULT_MAX_IMPORT_BYTES = 50 * 1024 * 1024

/** 同时顾及几本本地书：正文全文与元数据两张表各按这个数收（读一本时另一本留着不至于重解）。 */
const MAX_CACHED_BOOKS = 3
/** EPUB 原文在书目录里的名字（重解析路径保留上传字节） */
const ORIGINAL_EPUB = 'original.epub'
/** 构建期目录后缀：`local/<uuid>.importing/` 建成后一次 rename 成 `local/<uuid>/` */
const STAGING_SUFFIX = '.importing'

/**
 * 本地书库负责格式分流、发布、读取与清理。容器优先于扩展名，容器解析失败不能当 TXT 入架。
 * TXT 沿用无版本的偏移表，其他格式先在 UUID 临时目录生成产物，再改名并原子写顶层元数据。
 * 顶层元数据是发布完成标记，入架由 LocalLifecycle 处理。任一步失败只清理本次 UUID。
 */
export class LocalBooks {
  private readonly localDir: string
  private readonly documents = new LocalDocuments()
  /** 导入上限（活值）：每次 import 读一次快照——大小判定与报错文案必须是同一个值。 */
  private readonly maxImportBytes: ValueSource<number>
  /** bookKey → 解码全文；Map 迭代序 = LRU 序（get 时 delete+set 提升）。**只装 TXT**：
   *  EPUB 正文按文档按需读 JSON，不把整本塞进这个 LRU（那是两份缓存与两套失效口径）。 */
  private readonly textCache = new Map<string, string>()
  /** 解码全文的并发合并：同书多章冷读只解码一次。 */
  private readonly textInflight = new Map<string, Promise<string>>()
  /** bookKey → 元数据；章节/资源读取共用。TXT 的章节偏移表与 EPUB 的文档/资源表都在这里，不缓存就得每章/每图重读重解析。 */
  private readonly metaCache = new Map<string, LocalMeta>()
  private readonly metaInflight = new Map<string, Promise<LocalMeta>>()
  /** 删书代际：在途 meta 读取不得把已删书的旧表重新塞回缓存。全局递增——一本书被删就让所有
   *  在途读取放弃写回（只是少一次缓存，不会串书），避免按书键累积的回收账。 */
  private metaEpoch = 0

  private constructor(dir: string, maxImportBytes: ValueSource<number>) {
    this.localDir = path.join(dir, 'local')
    this.maxImportBytes = maxImportBytes
  }

  static async create(dir: string, opts?: { maxImportBytes?: ValueSource<number> }): Promise<LocalBooks> {
    const lb = new LocalBooks(dir, opts?.maxImportBytes ?? DEFAULT_MAX_IMPORT_BYTES)
    await fs.mkdir(lb.localDir, { recursive: true })
    return lb
  }

  /** 导入上限与分流是所有格式共用的入口。 */
  async import(buf: Buffer, name: string): Promise<LocalImportResult> {
    const maxImportBytes = readValue(this.maxImportBytes)
    if (buf.length === 0) throw new LocalImportError('文件为空')
    if (buf.length > maxImportBytes) {
      throw new LocalFileTooLargeError(`文件超过 ${formatByteLimit(maxImportBytes)} 上限`)
    }
    const format = detectFormat(buf, name)
    return format === 'txt' ? this.publishText(buf, name) : this.publishDirectory(buf, name, format)
  }

  async dispose(): Promise<void> {
    await this.documents.dispose()
  }

  /** TXT：布局与元数据形态与既有**完全一致**（`<uuid>.txt` + 无 schemaVersion 的 `<uuid>.json`）——旧偏移表、旧进度、旧读取路径一字不改。 */
  private async publishText(buf: Buffer, name: string): Promise<LocalImportResult> {
    const id = randomUUID()
    const title = titleFromName(name)
    try {
      await fs.writeFile(this.fileOf(id, 'txt'), buf) // 原文落盘（重解码路径保留）
      // 大文件把解码/校验/切章放进 worker：主线程只付一次写原文与 worker 启动，100MB 级导入不产生 >50ms 长任务。
      const { encoding, chapterCount } =
        buf.length >= TEXT_IMPORT_WORKER_MIN_BYTES
          ? await splitTextInWorker({
              file: this.fileOf(id, 'txt'),
              jsonPath: this.fileOf(id, 'json'),
              title,
              originalName: name,
              importedAt: Date.now(),
            })
          : await this.writeSmallTextMeta(id, buf, name, title)
      return {
        bookKey: `local:${id}`,
        title,
        chapterCount,
        format: 'txt',
        encoding,
        warnings: [],
        book: {},
      }
    } catch (e) {
      await this.discard(id)
      throw e
    }
  }

  /** 小 TXT 的同步解码与元数据落盘：返回的两格与 worker 路径同形，结果与清理只住 `publishText`。 */
  private async writeSmallTextMeta(
    id: string,
    buf: Buffer,
    name: string,
    title: string,
  ): Promise<{ encoding: string; chapterCount: number }> {
    const { text, encoding } = decodeLocalText(buf, iconv)
    // 判据放在切章之前：切不开也要先把「这不是文本」说出口，别让整本二进制白切一遍再入架
    assertReadableDecodedText(text)
    const chapters = splitChapters(text)
    const meta: StoredTextMeta = {
      title,
      originalName: name,
      importedAt: Date.now(),
      encoding,
      chapters,
      length: text.length,
    }
    await writeJsonAtomic(this.fileOf(id, 'json'), meta)
    return { encoding, chapterCount: chapters.length }
  }

  /** 各解析器只写 staging。整本原文和派生索引全部就绪后才发布，失败由同一出口回收。 */
  private async publishDirectory(buf: Buffer, name: string, format: DirectoryInput): Promise<LocalImportResult> {
    const id = randomUUID()
    const bookKey = `local:${id}`
    const staging = this.stagingDirOf(id)
    try {
      await fs.mkdir(staging, { recursive: true })
      const { meta, book } = await this.prepareDirectory(buf, name, format, staging, bookKey)
      await fs.rename(staging, this.bookDirOf(id))
      await writeJsonAtomic(this.fileOf(id, 'json'), meta)
      // PDF、Markdown、HTML 和 DOCX 的索引可直接用于阅读。发布成功后缓存，首次开书时省去重读目录。
      if (meta.format !== 'epub') lruInsert(this.metaCache, bookKey, meta, MAX_CACHED_BOOKS)
      return {
        bookKey,
        title: meta.title,
        chapterCount: meta.chapters.length,
        format: meta.format,
        encoding: meta.format === 'epub' ? null : meta.encoding,
        warnings: meta.warnings?.map((w) => ({ ...w })) ?? [],
        book,
      }
    } catch (e) {
      await this.discard(id)
      throw e
    }
  }

  private async prepareDirectory(
    buf: Buffer,
    name: string,
    format: DirectoryInput,
    staging: string,
    bookKey: string,
  ): Promise<{ meta: StoredEpubMetaV2 | StoredDocumentMeta; book: LocalBookMeta }> {
    const source = format === 'zip' ? await openEpubArchive(buf) : format
    try {
      if (typeof source !== 'string' && !isDocxArchive(source)) {
        const data = await this.documents.epub(source, staging)
        await fs.writeFile(path.join(staging, ORIGINAL_EPUB), buf)
        return { meta: metaOfImport(data, name), book: bookMetaOf(data, bookKey) }
      }
      const meta = await this.documents.publish(source, buf, staging, name, titleFromName(name))
      return { meta, book: meta.author === null ? {} : { author: meta.author } }
    } finally {
      if (typeof source !== 'string') source.close()
    }
  }

  /** 线性阅读序列。EPUB 按 spine 的章序列、名字取文档标题。 */
  async getToc(bookKey: string): Promise<ChapterEntry[]> {
    return this.tocOf(await this.metaOf(bookKey), bookKey)
  }

  /** 各格式都以 meta.chapters 记阅读序列。只取长度时无需构建整套目录条目。 */
  async chapterCount(bookKey: string): Promise<number> {
    return (await this.metaOf(bookKey)).chapters.length
  }

  /** 仅从已解码的副本索引派生阅读能力。PDF 零长度区间仍占物理页，不为了统计覆盖率打开原件。 */
  async getNavigation(bookKey: string): Promise<BookNavigation> {
    const meta = await this.metaOf(bookKey)
    const chapters = this.tocOf(meta, bookKey)
    if (isEpubMeta(meta)) return { chapters, items: meta.navigation, local: { format: 'epub', content: 'rich' } }
    const items = planarNavigation(chapters)
    if (!('format' in meta)) return { chapters, items, local: { format: 'txt', content: 'text' } }
    if (meta.format === 'pdf') {
      return { chapters, items, local: { format: 'pdf', content: 'pages', textLayer: pdfTextLayer(chapters) } }
    }
    for (const [index, chapter] of meta.chapters.entries()) {
      const root = items[index]
      if (!root || !chapter.headings) continue
      const stack: { level: number; item: NavigationItem }[] = []
      for (const heading of chapter.headings) {
        while (stack.length && (stack.at(-1)?.level ?? 0) >= heading.level) stack.pop()
        const item: NavigationItem = {
          id: heading.id,
          label: heading.label,
          target: { kind: 'chapter', index, anchorId: heading.id },
          children: [],
        }
        const parent = stack.at(-1)?.item ?? root
        parent.children.push(item)
        stack.push({ level: heading.level, item })
      }
    }
    return { chapters, items, local: { format: meta.format, content: 'rich' } }
  }

  /** TXT 从解码缓存切片，EPUB 按章读文档树，PDF、Markdown、HTML 和 DOCX 按索引读取正文的字节区间。 */
  async getChapterContent(bookKey: string, index: number): Promise<ChapterContent> {
    const meta = await this.metaOf(bookKey)
    try {
      if (!('format' in meta)) return { kind: 'text', text: await this.textChapter(bookKey, index, meta) }
      if (isEpubMeta(meta)) return await this.readDocument(bookKey, meta, chapterAt(meta.chapters, index).documentId)
      return await this.documents.chapter(
        this.bookDirOf(this.idOf(bookKey)),
        chapterAt<StoredDocumentMeta['chapters'][number]>(meta.chapters, index),
        index,
      )
    } catch (cause) {
      // 索引已经读到，正文却不在。保留底层原因，避免在界面上直接暴露存储路径。
      if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT') {
        throw new Error('本地书副本不完整，请重试删除该副本，或用原文件重新导入', { cause })
      }
      throw cause
    }
  }

  /** 补充文档（脚注/附录）：按文档 ID 读规范化 JSON——正文流之外的东西不计章号 */
  async getSupplement(bookKey: string, documentId: string): Promise<ChapterContent> {
    const meta = await this.metaOf(bookKey)
    if (isEpubMeta(meta)) return this.readDocument(bookKey, meta, documentId)
    if ('supplements' in meta && Object.hasOwn(meta.supplements, documentId)) {
      const doc = meta.supplements[documentId]
      if (doc) return this.documents.rich(this.bookDirOf(this.idOf(bookKey)), doc)
    }
    throw new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`)
  }

  /** 导入告警（导入说明可重看）：旧 TXT 没有告警 */
  async getImportWarnings(bookKey: string): Promise<LocalImportWarning[]> {
    const meta = await this.metaOf(bookKey)
    return 'warnings' in meta ? meta.warnings.map((w) => ({ ...w })) : []
  }

  /** 原件只能从已发布的副本读，路径只由 UUID 和导入时识别的格式确定。 */
  async getOriginal(bookKey: string): Promise<LocalOriginal> {
    const meta = await this.metaOf(bookKey)
    const id = this.idOf(bookKey)
    const format = 'format' in meta ? meta.format : 'txt'
    const file =
      format === 'txt'
        ? this.fileOf(id, 'txt')
        : path.join(this.bookDirOf(id), format === 'epub' ? ORIGINAL_EPUB : originalDocument(format))
    const fileName = originalName(meta.originalName, format)
    const resource = await this.openResource(file, 'application/octet-stream', '原文件')
    return { ...resource, fileName }
  }

  /** 资源读口：**只认不透明 ID**——先在持久化资源表里查（查不到 404），再按表里的相对名打开文件；路径从不来自请求。
   *  打开成功后才返回流（响应头不会先发），字节数取**打开后 stat 的真实 size**（截断时元数据那份不是真相）。 */
  async getResource(bookKey: string, resourceId: string, signal?: AbortSignal): Promise<LocalResource> {
    signal?.throwIfAborted()
    const meta = await this.metaOf(bookKey)
    if (!('resources' in meta)) {
      if ('format' in meta) {
        const image = await this.documents.image(this.bookDirOf(this.idOf(bookKey)), meta, resourceId, signal)
        if (image) return { mediaType: 'image/png', bytes: image.length, stream: Readable.from([image]) }
      }
      throw new LocalArtifactNotFoundError(`本地书没有这份资源: ${resourceId}`)
    }
    // 表是 JSON.parse 的普通对象：必须只认**自有键**——继承成员会让 `ref.file` 取到 undefined，`path.resolve` 抛 TypeError（500）而不是 404
    const ref = Object.hasOwn(meta.resources, resourceId) ? meta.resources[resourceId] : undefined
    if (ref === undefined) throw new LocalArtifactNotFoundError(`本地书没有这份资源: ${resourceId}`)
    return this.openResource(this.artifactPath(bookKey, ref.file), ref.mediaType, resourceId)
  }

  private async openResource(file: string, mediaType: string, resourceId: string): Promise<LocalResource> {
    // open 与 stat 必须收在**同一个 try**：分开写时 stat 抛错既不关 fd，又绕过 ENOENT→404 落到 classify 的 other
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null
    try {
      handle = await fs.open(file, 'r')
      const { size } = await handle.stat()
      // 成功路径不关句柄：流的所有权随返回值交给调用方（断连/出错由它销毁）
      return { mediaType, bytes: size, stream: handle.createReadStream() }
    } catch (e) {
      await handle?.close().catch(() => undefined)
      // 文件不在（被清掉/损坏）：与「资源 ID 查不到」同一种读数——404，而不是把 500 丢给用户
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new LocalArtifactNotFoundError(`本地资源文件缺失: ${resourceId}`)
      }
      // 其余失败（打开成功后的 stat 失败即 I/O/产物损坏）原样上抛：文件是在的，404 会说谎「没有这份资源」。
      throw e
    }
  }

  /** 只检查元数据文件是否在场，不要求能解析。删除中断时保留索引供重试。
   *  递归删除可能已经移除部分文件，失败路径同样丢弃旧缓存和在途读。 */
  async remove(bookKey: string): Promise<boolean> {
    if (!isLocalBookKey(bookKey)) return false
    const id = this.idOf(bookKey)
    try {
      const existed = await fs.stat(this.fileOf(id, 'json')).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
          throw error
        },
      )
      await this.discard(id)
      return existed
    } catch (cause) {
      throw new Error('本地书副本未能完全清理，请解除文件占用或检查目录权限后重试删除', { cause })
    } finally {
      this.textCache.delete(bookKey)
      this.textInflight.delete(bookKey)
      this.metaCache.delete(bookKey)
      this.metaInflight.delete(bookKey)
      this.metaEpoch += 1
    }
  }

  // ── 内部：读取 ────────────────────────────────────────────────────────

  private tocOf(meta: LocalMeta, bookKey: string): ChapterEntry[] {
    if ('format' in meta && meta.format === 'pdf') {
      return meta.chapters.map((page, i) => ({
        name: page.name,
        url: `${bookKey}#${i}`,
        pdfHasText: page.end > page.start,
      }))
    }
    if (isEpubMeta(meta)) return meta.chapters.map((c, i) => ({ name: c.label, url: `${bookKey}#${i}` }))
    // TXT 的真实章名占据首行，只有无标题文本或第一章前的引言从偏移 0 开始。
    return meta.chapters.map((c, i): ChapterEntry => {
      const generated = 'documentId' in c ? c.generatedName : c.start === 0
      return { name: c.name, url: `${bookKey}#${i}`, ...(generated ? { generatedName: true } : {}) }
    })
  }

  /** 派生产物读取：坏形状（不是图文树 / documentId 与文档表对不上）即报错，不拿错内容冒充成功 */
  private async readDocument(bookKey: string, meta: LocalEpubMeta, documentId: string): Promise<ChapterContent> {
    // 同 getResource：只认自有键，构造出的 id（constructor/__proto__/toString）落 404 而不是 500
    const doc = Object.hasOwn(meta.documents, documentId) ? meta.documents[documentId] : undefined
    if (doc === undefined) throw new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`)
    const content = await decodeEpubDocument(await fs.readFile(this.artifactPath(bookKey, doc.file), 'utf8'), doc.id)
    if (content.kind !== 'rich' || content.documentId !== doc.id) {
      // **显式选 500**：查不到文档是 404，而「元数据说产物在、内容却对不上号」是服务端存储坏了——报 404 会把自损伪装成「没这份文档」
      throw new Error(`本地书产物损坏或错位: ${doc.file}`)
    }
    return content
  }

  /** TXT 章切片（既有实现原样搬进来）：解码全文 LRU（3 本）+ 字符偏移夹紧 */
  private async textChapter(bookKey: string, index: number, meta: LocalTextMeta): Promise<string> {
    const span = chapterAt(meta.chapters, index)
    let text = lruTouch(this.textCache, bookKey)
    if (text === undefined) {
      const inflight = this.textInflight.get(bookKey)
      if (inflight !== undefined) {
        text = await inflight
      } else {
        const epoch = this.metaEpoch
        const p = (async (): Promise<string> => {
          const decoded = decodeLocalText(
            await fs.readFile(this.fileOf(this.idOf(bookKey), 'txt')),
            iconv,
            meta.encoding,
          )
          // 删书代际守卫：读盘期间书被删了就不再把它塞回缓存。
          if (this.metaEpoch === epoch) lruInsert(this.textCache, bookKey, decoded.text, MAX_CACHED_BOOKS)
          return decoded.text
        })()
        this.textInflight.set(bookKey, p)
        const clear = (): void => {
          if (this.textInflight.get(bookKey) === p) this.textInflight.delete(bookKey)
        }
        p.then(clear, clear)
        text = await p
      }
    }
    // 退化 span（相邻标题行 / 文末孤标题）可能 start > end——夹紧边界，保证只切出 '' 而非负长度
    const start = Math.max(0, Math.min(span.start, text.length))
    const end = Math.max(start, Math.min(span.end, text.length))
    return text.slice(start, end).trim()
  }

  // ── 内部：路径与清理 ───────────────────────────────────────────────────

  private idOf(bookKey: string): string {
    const m = BOOK_KEY_RE.exec(bookKey)
    const id = m === null ? undefined : m[1]
    // 切不出 id 与「整体不匹配」同路：都按非法本地书 key 拒收（本函数已有的错误通道）
    if (id === undefined) throw new LocalArtifactNotFoundError(`非法本地书 key: ${bookKey}`)
    return id
  }

  private async metaOf(bookKey: string): Promise<LocalMeta> {
    if (!isLocalBookKey(bookKey)) throw new LocalArtifactNotFoundError(`非法本地书 key: ${bookKey}`)
    const hit = lruTouch(this.metaCache, bookKey)
    if (hit !== undefined) return hit
    const inflight = this.metaInflight.get(bookKey)
    if (inflight !== undefined) return inflight
    const epoch = this.metaEpoch
    const p = (async (): Promise<LocalMeta> => {
      const raw = await readJson<unknown>(this.fileOf(this.idOf(bookKey), 'json'), null)
      if (raw === null) throw new LocalArtifactNotFoundError(`本地书不存在: ${bookKey}`)
      // 唯一的 meta 读口：磁盘形状 → 当前内存形状（版本判别与旧形状归一都在 codec 里）
      const meta = decodeLocalMeta(raw, bookKey)
      if (this.metaEpoch === epoch) lruInsert(this.metaCache, bookKey, meta, MAX_CACHED_BOOKS)
      return meta
    })()
    this.metaInflight.set(bookKey, p)
    const clear = (): void => {
      if (this.metaInflight.get(bookKey) === p) this.metaInflight.delete(bookKey)
    }
    p.then(clear, clear)
    return p
  }

  /** 落盘产物的绝对路径：相对名只可能来自本仓写入的元数据，仍然夹紧在本书目录内——元数据即使被改写也走不出 `local/<uuid>/`。 */
  private artifactPath(bookKey: string, relFile: string): string {
    const root = this.bookDirOf(this.idOf(bookKey))
    const abs = path.resolve(root, relFile)
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      throw new LocalArtifactNotFoundError(`本地书产物路径越界: ${relFile}`)
    }
    return abs
  }

  /** 清掉本次 UUID 的**全部**落盘物：已发布目录、构建期目录、元数据与损坏备份、同名 TXT 两件、原子写残留。
   *  路径全由 `local/` + uuid 拼出，绝不触碰别的书。 */
  private async discard(id: string): Promise<void> {
    const entries = await fs.readdir(this.localDir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    const json = this.fileOf(id, 'json')
    const txt = this.fileOf(id, 'txt')
    // 残留与备份的**命名判据归 storage**（isAtomicTemp / backupPathOf）：在这里写死 `.tmp`/`.bak` 去猜，低层一改命名就会悄悄漏清
    const temps = entries.filter((f) => isAtomicTemp(json, f) || isAtomicTemp(txt, f))
    // 先清残留再碰正文，最后才撤掉发布标志。任一失败直接停下，返回后没有仍在删文件的任务。
    for (const temp of temps) await fs.rm(path.join(this.localDir, temp), { force: true })
    await fs.rm(backupPathOf(json), { force: true })
    await fs.rm(this.stagingDirOf(id), { recursive: true, force: true })
    await fs.rm(this.bookDirOf(id), { recursive: true, force: true })
    await fs.rm(txt, { force: true })
    await fs.rm(json, { force: true })
  }

  private fileOf(id: string, ext: 'txt' | 'json'): string {
    return path.join(this.localDir, `${id}.${ext}`)
  }

  private bookDirOf(id: string): string {
    return path.join(this.localDir, id)
  }

  private stagingDirOf(id: string): string {
    return path.join(this.localDir, `${id}${STAGING_SUFFIX}`)
  }
}

// ── 模块级助手 ─────────────────────────────────────────────────────────

/** 去掉兜底书名中的路径分隔符与非法字符。 */
function titleOf(base: string): string {
  return base.replace(/[\\/:*?"<>|\r\n]/g, '_').trim() || '未命名'
}

/** 各格式共用的兜底书名，去掉末级扩展名后规整字符。 */
function titleFromName(name: string): string {
  return titleOf(name.replace(/\.[^./\\]+$/, ''))
}

/** 导入索引 → 持久化元数据：只补书身份与时间戳，元素形状原样落盘（形状主人是导入层）；返回类型即**存储形状**的声明点。 */
function metaOfImport(data: EpubImportData, name: string): StoredEpubMetaV2 {
  return {
    schemaVersion: LOCAL_META_SCHEMA_VERSION,
    format: 'epub',
    title: data.title ?? titleFromName(name),
    author: data.author,
    originalName: name,
    importedAt: Date.now(),
    chapters: [...data.chapters],
    documents: { ...data.documents },
    resources: { ...data.resources },
    navigation: [...data.items],
    findings: [...data.findings],
    // 旧版本读面只认这一项：降级运行时仍能显示导入说明；读面优先 findings，不会两本账各说一套
    warnings: warningListOf(data.findings),
  }
}

/** 导入索引 → 书架书目字段：**复用既有 SHELF_META 字段**（作者/封面），不新增本地格式字段；总章数由门面从 `chapterCount` 投影。
 *  封面 URL 走 `wire.resourceUrl`（唯一构造器，与客户端插图的 src 同一份）——各拼一次会在改动时分叉。 */
function bookMetaOf(data: EpubImportData, bookKey: string): LocalBookMeta {
  return {
    ...(data.author === null ? {} : { author: data.author }),
    ...(data.coverResourceId === null ? {} : { coverUrl: resourceUrl(bookKey, data.coverResourceId) }),
  }
}

type DirectoryInput = 'zip' | 'pdf' | 'html' | 'markdown'

function chapterAt<T>(chapters: readonly T[], index: number): T {
  const chapter = chapters[index]
  if (chapter === undefined)
    throw new LocalArtifactNotFoundError(`本地书没有第 ${index} 章（共 ${chapters.length} 章）`)
  return chapter
}

/** ZIP 共用一轮归档安全检查。先认容器再看文件名，损坏的二进制书不可走宽松的 GBK 兜底。
 * 文本之间没有可靠魔数，只在用户选择的扩展名下解释 Markdown 和 HTML，保留 TXT 字面内容。 */
function detectFormat(buf: Buffer, name: string): DirectoryInput | 'txt' {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf'
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x504b0304) return 'zip'
  const unsupported =
    buf.subarray(60, 68).toString('latin1') === 'BOOKMOBI'
      ? 'MOBI / PDB'
      : buf.length >= 4 && buf.readUInt32BE(0) === 0x899b9ade
        ? 'UMD'
        : null
  if (unsupported) throw new LocalImportError(`文件是 ${unsupported} 容器，目前不支持导入`)
  const lower = name.toLowerCase()
  for (const format of ['epub', 'docx', 'pdf', 'markdown', 'html'] as const) {
    if (!LOCAL_BOOK_EXTENSIONS[format].some((ext) => lower.endsWith(ext))) continue
    if (format === 'html' || format === 'markdown') return format
    const expected = format === 'pdf' ? 'PDF' : 'ZIP'
    throw new LocalImportError(
      `文件名声明是 ${format.toUpperCase()}（.${format}），但内容不是 ${expected} 容器，请检查文件是否损坏。若本是纯文本，请改回 .txt`,
    )
  }
  return 'txt'
}
