import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import iconv from 'iconv-lite'
import { LOCAL_BOOK_EXTENSIONS, LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import type {
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  LocalBookFormat,
  LocalImportWarning,
} from '@dsh-novel/shared/wire.js'
import { openEpubArchive, type EpubArchive } from '@dsh-novel/epub/archive.js'
import { decodeLocalText, LocalImportError } from './text-import.js'
export { LocalImportError, decodeLocalText, splitChapters } from './text-import.js'
import { decodeLocalMeta } from './local-meta.js'
import type { LocalMeta, LocalTextMeta } from './local-meta.js'
import { LocalArtifactNotFoundError, LocalFileTooLargeError } from './local-errors.js'
export { LocalArtifactNotFoundError, LocalFileTooLargeError } from './local-errors.js'
import {
  adapterOf,
  type LocalBookAccess,
  type LocalBookMeta,
  type LocalFormatAdapter,
  type LocalFormatTable,
  type LocalPublishContext,
} from './format-adapter.js'
export type { LocalBookMeta } from './format-adapter.js'
import { DocumentWorkers } from './document-workers.js'
import { EpubFormat } from './format-epub.js'
import { PdfFormat } from './format-pdf.js'
import { RichFormat } from './format-rich.js'
import { TxtFormat } from './format-txt.js'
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

/** 本地导入上限（缺省 50MB）。**这个数是唯一主人**：传输层、门面回退与 `src/config.ts` 的 schema `.default()` 全走它——
 *  流读时按它计数，解析层再判一次，两边不一致会出现「读进来了却拒不解析」的错觉。 */
export const DEFAULT_MAX_IMPORT_BYTES = 50 * 1024 * 1024

/** 同时顾及几本本地书：正文全文与元数据两张表各按这个数收（读一本时另一本留着不至于重解）。 */
const MAX_CACHED_BOOKS = 3
/** 构建期目录后缀：`local/<uuid>.importing/` 建成后一次 rename 成 `local/<uuid>/` */
const STAGING_SUFFIX = '.importing'

/**
 * 本地书库是唯一测试面/深模块：只管容器嗅探、读时元数据归一、原子发布与回滚、LRU 缓存、
 * 安全 fd 资源读口与单一格式分发表；各格式的索引与读取语义住各自适配器。
 * 容器优先于扩展名，容器解析失败不能当 TXT 入架。TXT 沿用无版本的偏移表，其他格式先在 UUID
 * 临时目录生成产物，再改名并原子写顶层元数据。顶层元数据是发布完成标记，入架由 LocalLifecycle 处理。
 * 任一步失败只清理本次 UUID。
 */
export class LocalBooks {
  private readonly localDir: string
  /** 导入上限（活值）：每次 import 读一次快照——大小判定与报错文案必须是同一个值。 */
  private readonly maxImportBytes: ValueSource<number>
  private readonly workers: DocumentWorkers
  private readonly pdf: PdfFormat
  private readonly formats: LocalFormatTable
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
    this.workers = new DocumentWorkers()
    this.pdf = new PdfFormat()
    const rich = new RichFormat(this.workers)
    this.formats = {
      txt: new TxtFormat(),
      epub: new EpubFormat(this.workers),
      pdf: this.pdf,
      markdown: rich,
      html: rich,
      docx: rich,
    }
  }

  static async create(dir: string, opts?: { maxImportBytes?: ValueSource<number> }): Promise<LocalBooks> {
    const lb = new LocalBooks(dir, opts?.maxImportBytes ?? DEFAULT_MAX_IMPORT_BYTES)
    await fs.mkdir(lb.localDir, { recursive: true })
    return lb
  }

  /** 导入上限与容器分流是所有格式共用的入口。 */
  async import(buf: Buffer, name: string): Promise<LocalImportResult> {
    const maxImportBytes = readValue(this.maxImportBytes)
    if (buf.length === 0) throw new LocalImportError('文件为空')
    if (buf.length > maxImportBytes) {
      throw new LocalFileTooLargeError(`文件超过 ${formatByteLimit(maxImportBytes)} 上限`)
    }
    const { format, archive } = await detectFormat(buf, name)
    const id = randomUUID()
    const ctx: LocalPublishContext = {
      id,
      bookKey: `local:${id}`,
      format,
      buf,
      name,
      title: titleFromName(name),
      staging: this.stagingDirOf(id),
      txtFile: this.fileOf(id, 'txt'),
      metaFile: this.fileOf(id, 'json'),
      archive,
    }
    try {
      return await this.publish(ctx, adapterOf(this.formats, format))
    } catch (e) {
      await this.discard(id)
      throw e
    } finally {
      archive?.close()
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([this.workers.dispose(), this.pdf.dispose()])
  }

  /** 目录型格式先写入 staging，成功后改名并原子写顶层元数据；TXT 自写两件落盘文件。 */
  private async publish<M extends LocalMeta>(
    ctx: LocalPublishContext,
    adapter: LocalFormatAdapter<M>,
  ): Promise<LocalImportResult> {
    if (adapter.layout === 'directory') await fs.mkdir(ctx.staging, { recursive: true })
    const outcome = await adapter.publish(ctx)
    if (adapter.layout === 'directory') {
      if (outcome.stored === null) throw new Error('目录型格式未返回元数据')
      await fs.rename(ctx.staging, this.bookDirOf(ctx.id))
      await writeJsonAtomic(ctx.metaFile, outcome.stored)
    }
    if (outcome.cached !== null) lruInsert(this.metaCache, ctx.bookKey, outcome.cached, MAX_CACHED_BOOKS)
    return {
      bookKey: ctx.bookKey,
      title: outcome.title,
      chapterCount: outcome.chapterCount,
      format: ctx.format,
      encoding: outcome.encoding,
      warnings: outcome.warnings.map((w) => ({ ...w })),
      book: outcome.book,
    }
  }

  /** 线性阅读序列。EPUB 按 spine 的章序列、名字取文档标题。 */
  async getToc(bookKey: string): Promise<ChapterEntry[]> {
    const meta = await this.metaOf(bookKey)
    return adapterOf(this.formats, meta.format).toc(meta, bookKey)
  }

  /** 各格式都以 meta.chapters 记阅读序列。只取长度时无需构建整套目录条目。 */
  async chapterCount(bookKey: string): Promise<number> {
    return (await this.metaOf(bookKey)).chapters.length
  }

  /** 仅从已解码的副本索引派生阅读能力。PDF 零长度区间仍占物理页，不为了统计覆盖率打开原件。 */
  async getNavigation(bookKey: string): Promise<BookNavigation> {
    const meta = await this.metaOf(bookKey)
    const adapter = adapterOf(this.formats, meta.format)
    return adapter.navigation(meta, adapter.toc(meta, bookKey))
  }

  /** TXT 从解码缓存切片，EPUB 按章读文档树，PDF、Markdown、HTML 和 DOCX 按索引读取正文的字节区间。 */
  async getChapterContent(bookKey: string, index: number): Promise<ChapterContent> {
    const meta = await this.metaOf(bookKey)
    try {
      return await adapterOf(this.formats, meta.format).chapter(meta, index, this.accessOf(bookKey))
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
    return adapterOf(this.formats, meta.format).supplement(meta, documentId, this.accessOf(bookKey))
  }

  /** 导入告警（导入说明可重看）：旧 TXT 没有告警 */
  async getImportWarnings(bookKey: string): Promise<LocalImportWarning[]> {
    const meta = await this.metaOf(bookKey)
    return meta.warnings.map((w) => ({ ...w }))
  }

  /** 原件只能从已发布的副本读，路径只由 UUID 和导入时识别的格式确定。 */
  async getOriginal(bookKey: string): Promise<LocalOriginal> {
    const meta = await this.metaOf(bookKey)
    const file = adapterOf(this.formats, meta.format).originalPath(meta, this.accessOf(bookKey))
    const fileName = originalName(meta.originalName, meta.format)
    const resource = await this.openResource(file, 'application/octet-stream', '原文件')
    return { ...resource, fileName }
  }

  /** 资源读口：**只认不透明 ID**——先在持久化资源表里查（查不到 404），再按表里的相对名打开文件；路径从不来自请求。
   *  打开成功后才返回流（响应头不会先发），字节数取**打开后 stat 的真实 size**（截断时元数据那份不是真相）。 */
  async getResource(bookKey: string, resourceId: string, signal?: AbortSignal): Promise<LocalResource> {
    signal?.throwIfAborted()
    const meta = await this.metaOf(bookKey)
    const adapter = adapterOf(this.formats, meta.format)
    const source =
      adapter.resource === undefined ? null : await adapter.resource(meta, resourceId, this.accessOf(bookKey), signal)
    if (source === null) throw new LocalArtifactNotFoundError(`本地书没有这份资源: ${resourceId}`)
    if (source.kind === 'file') {
      return this.openResource(this.artifactPath(bookKey, source.file), source.mediaType, resourceId)
    }
    return { mediaType: source.mediaType, bytes: source.bytes.length, stream: Readable.from([source.bytes]) }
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

  private accessOf(bookKey: string): LocalBookAccess {
    return {
      id: this.idOf(bookKey),
      localDir: this.localDir,
      artifactPath: (relFile) => this.artifactPath(bookKey, relFile),
      text: (meta) => this.decodedTextOf(bookKey, meta),
    }
  }

  /** TXT 解码全文 LRU（3 本）+ 并发合并 + 删书代际守卫。 */
  private async decodedTextOf(bookKey: string, meta: LocalTextMeta): Promise<string> {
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
    return text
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

interface DetectedFormat {
  format: LocalBookFormat
  archive: EpubArchive | null
}

/** EPUB 和 DOCX 都使用 ZIP。只有包标识参与分流，不从正文试错，混合容器保留原有 EPUB 判据。 */
function isDocxArchive(archive: EpubArchive): boolean {
  return (
    !archive.has('META-INF/container.xml') && (archive.has('word/document.xml') || archive.has('[Content_Types].xml'))
  )
}

/** ZIP 共用一轮归档安全检查。先认容器再看文件名，损坏的二进制书不可走宽松的 GBK 兜底。
 * 文本之间没有可靠魔数，只在用户选择的扩展名下解释 Markdown 和 HTML，保留 TXT 字面内容。 */
async function detectFormat(buf: Buffer, name: string): Promise<DetectedFormat> {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return { format: 'pdf', archive: null }
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x504b0304) {
    const archive = await openEpubArchive(buf)
    return { format: isDocxArchive(archive) ? 'docx' : 'epub', archive }
  }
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
    if (format === 'html' || format === 'markdown') return { format, archive: null }
    const expected = format === 'pdf' ? 'PDF' : 'ZIP'
    throw new LocalImportError(
      `文件名声明是 ${format.toUpperCase()}（.${format}），但内容不是 ${expected} 容器，请检查文件是否损坏。若本是纯文本，请改回 .txt`,
    )
  }
  return { format: 'txt', archive: null }
}
