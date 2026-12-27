import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { DEFAULT_EPUB_LIMITS, type EpubArchive, type EpubArchiveReader } from '@dsh-novel/epub/archive.js'
import { importEpubArchive, type EpubImportData } from '@dsh-novel/epub/import.js'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import { z } from 'zod'
import { contentTag } from '@dsh-novel/epub/documents.js'
import {
  LOCAL_BOOK_EXTENSIONS,
  type ChapterContent,
  type ContentNode,
  type ContentTag,
} from '@dsh-novel/shared/wire.js'
import {
  DOCUMENT_META_VERSION,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_CHAPTERS,
  type DocumentFormat,
  MAX_RICH_CHAPTER_BYTES,
  type RichSpan,
  type RichMeta,
  type PdfSpan,
  type StoredDocumentMeta,
} from './local-meta.js'
import { JobRunningError } from '../jobs/job-holder.js'
import { PdfPages } from './pdf.js'

const TEXT = 'content.utf8'
const RICH = 'content.jsonl'
const DOCX_MAIN = 'word/document.xml'
const DOCX_TYPES = '[Content_Types].xml'

export function originalDocument(format: DocumentFormat): string {
  return `original${LOCAL_BOOK_EXTENSIONS[format][0]}`
}

/** EPUB 和 DOCX 都使用 ZIP。只有包标识参与分流，不从正文试错，混合容器保留原有 EPUB 判据。 */
export function isDocxArchive(archive: EpubArchive): boolean {
  return !archive.has('META-INF/container.xml') && (archive.has(DOCX_MAIN) || archive.has(DOCX_TYPES))
}

type MarkupInput =
  | { format: 'html' | 'markdown'; file: string; xhtml: boolean }
  | { format: 'docx'; types: Uint8Array; document: Uint8Array }
export interface DocxPartRequest {
  part: string
  media: boolean
}
export type MarkupJob = MarkupInput & {
  output: string
  maxChapters: number
  maxBytes: number
  maxChapterBytes: number
  depth: number
  nodes: number
}
type DocumentIndex = Pick<RichMeta, 'author' | 'chapters' | 'warnings' | 'resources' | 'supplements'> & {
  title: string | null
}
export type MarkupReply = { data: DocumentIndex; encoding: string | null } | { error: string }
export type EpubJob = { format: 'epub'; entries: EpubArchive['entries']; output: string }
export type EpubPartRequest = { part: string; cap: number | undefined }
type ParseReply = MarkupReply | { epub: EpubImportData }

async function readDocx(archive: EpubArchive): Promise<MarkupInput> {
  if (!archive.has(DOCX_MAIN) || !archive.has(DOCX_TYPES)) rejectBook('DOCX 缺少正文或内容类型声明')
  // 必需部件先读。待 worker 解析出关系和使用点后，按需从同一归档串行取可选部件。
  const read = (key: string) => archive.read(key, DEFAULT_EPUB_LIMITS.xmlBytes)
  return {
    format: 'docx',
    types: await read(DOCX_TYPES),
    document: await read(DOCX_MAIN),
  }
}

/** 只预读一份中等大小的标记文档。标签和实体数比文字长度更能反映解析成本。
 *  预读仍过同一归档的字节和 CRC 检查。首轮复用已验证字节，后续读取照常计量。
 *  未引用条目或预读失败不能改变导入判定，必读时由原先的读取路径报告错误。 */
async function epubInput(archive: EpubArchive): Promise<{ reader: EpubArchiveReader; worker: boolean }> {
  const large = archive.entries.filter((entry) => entry.size >= 128 * 1024)
  const entry = large[0]
  if (!entry) return { reader: archive, worker: false }
  const offload = { reader: archive, worker: true }
  const maxPreview = 1536 * 1024
  if (large.length > 1 || entry.size > maxPreview || !/\.x?html?$/i.test(entry.name)) return offload
  // 只在整包声明量不及剩余额度的 1/8 时预读，给多遍解析和未引用条目留余量。
  // 这是调度条件，每次解压仍由归档按实际字节扣费。
  const declared = archive.entries.reduce((sum, item) => sum + item.size, 0)
  if (declared * 8 >= archive.remainingBytes) return offload
  let preview = await archive.read(entry.name, maxPreview, 'optional')
  if (!preview) return offload
  const maxMarks = 512
  let marks = 0
  for (let i = 0; i < preview.length && marks <= maxMarks; i++) {
    // XML 的 < 和 &。这里只估算成本，编码和标记是否合法仍由解析器决定。
    if (preview[i] === 0x3c || preview[i] === 0x26) marks++
  }
  const reader: EpubArchiveReader = {
    entries: archive.entries,
    read(name, cap) {
      if (preview && name === entry.name && (cap === undefined || cap >= preview.length)) {
        const bytes = preview
        preview = null
        return Promise.resolve(bytes)
      }
      return archive.read(name, cap)
    },
  }
  return { reader, worker: marks > maxMarks }
}

/** 生成物按章索引。正文不经消息通道回传，也不参与旧 TXT 的整书解码缓存。 */
export class LocalDocuments {
  private readonly pdf = new PdfPages()
  private readonly parsing = new Set<Worker>()
  private closed = false

  /** 调度只选执行位置。两边共用同一套 EPUB 导入规则。 */
  async epub(archive: EpubArchive, output: string): Promise<EpubImportData> {
    const { reader, worker } = await epubInput(archive)
    if (!worker) return importEpubArchive(reader, output)
    const result = await this.parse({ format: 'epub', entries: archive.entries, output }, reader)
    if (!('epub' in result)) throw new Error('EPUB 导入线程未返回文档索引')
    return result.epub
  }

  async publish(
    source: Exclude<DocumentFormat, 'docx'> | EpubArchive,
    bytes: Buffer,
    dir: string,
    name: string,
    fallback: string,
  ): Promise<StoredDocumentMeta> {
    const format = typeof source === 'string' ? source : 'docx'
    const file = path.join(dir, originalDocument(format))
    await fs.writeFile(file, bytes)
    const base = {
      schemaVersion: DOCUMENT_META_VERSION,
      originalName: name,
      importedAt: Date.now(),
    } as const
    if (source === 'pdf') {
      const data = await this.pdf.index(file, path.join(dir, TEXT))
      return { ...base, ...data, format: 'pdf', title: data.title ?? fallback, encoding: null }
    }
    // 保留源文件的 XML 语法信息，落盘格式和文件名仍与既有 HTML 副本兼容。
    const input =
      typeof source === 'string'
        ? { format: source, file, xhtml: source === 'html' && name.toLowerCase().endsWith('.xhtml') }
        : await readDocx(source)
    const result = await this.parse(
      {
        ...input,
        output: path.join(dir, RICH),
        maxBytes: MAX_DOCUMENT_BYTES,
        maxChapterBytes: MAX_RICH_CHAPTER_BYTES,
        maxChapters: MAX_DOCUMENT_CHAPTERS,
        depth: DEFAULT_EPUB_LIMITS.xmlDepth,
        nodes: DEFAULT_EPUB_LIMITS.xmlNodes,
      },
      typeof source === 'string' ? null : source,
    )
    if (!('data' in result)) throw new Error('图文导入线程未返回文档索引')
    return {
      ...base,
      ...result.data,
      format: input.format,
      title: result.data.title ?? fallback,
      encoding: result.encoding,
    }
  }

  async chapter(dir: string, span: PdfSpan | RichSpan, index: number): Promise<ChapterContent> {
    if ('page' in span) {
      const text = await readSpan(path.join(dir, TEXT), span)
      return { kind: 'text', text, pdfPage: { ...span.page, resourceId: `page-${index}` } }
    }
    return this.rich(dir, span)
  }

  async rich(dir: string, span: RichSpan): Promise<ChapterContent> {
    const raw: unknown = JSON.parse(await readSpan(path.join(dir, RICH), span))
    const data = richContent.safeParse(raw)
    if (
      !data.success ||
      data.data.documentId !== span.documentId ||
      data.data.titleInBody !== ('titleInBody' in span ? span.titleInBody : undefined)
    ) {
      throw new Error('本地书图文正文损坏或错位')
    }
    const { documentId, nodes, titleInBody } = data.data
    return { kind: 'rich', documentId, nodes, ...(titleInBody ? { titleInBody } : {}) }
  }

  /** 资源标识只用于索引已登记的页，绝不拼作文件路径。 */
  async image(dir: string, meta: StoredDocumentMeta, resourceId: string, signal?: AbortSignal): Promise<Buffer | null> {
    const id = /^page-(0|[1-9]\d*)$/.exec(resourceId)
    if (!id || meta.format !== 'pdf') return null
    const index = Number(id[1])
    if (!meta.chapters[index]?.page) return null
    const file = path.join(dir, originalDocument('pdf'))
    try {
      await fs.access(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    return this.pdf.render(file, index, signal)
  }

  async dispose(): Promise<void> {
    this.closed = true
    await Promise.all([this.pdf.dispose(), ...Array.from(this.parsing, (worker) => worker.terminate())])
  }

  private async parse(
    job: MarkupJob | EpubJob,
    archive: EpubArchive | EpubArchiveReader | null,
  ): Promise<Exclude<ParseReply, { error: string }>> {
    if (this.closed) throw new Error('本地书库已关闭')
    if (this.parsing.size >= 2) throw new JobRunningError('已有文档在解析，请稍后重试')
    const entry = new URL(
      import.meta.url.endsWith('.ts') ? './markup-worker.ts' : './markup-worker.js',
      import.meta.url,
    )
    const worker = new Worker(entry, { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 384 } })
    this.parsing.add(worker)
    const result = await new Promise<ParseReply>((resolve, reject) => {
      let reply: ParseReply | undefined
      let failure: Error | undefined
      const timeout = setTimeout(
        () => {
          if (job.format === 'epub') failure = new Error('EPUB 处理超时，请稍后重试')
          else reply = { error: '文档处理超时，请检查内容是否过于复杂' }
          void worker.terminate()
        },
        job.format === 'epub' ? 120_000 : 30_000,
      )
      worker.on('message', (message: ParseReply | DocxPartRequest | EpubPartRequest) => {
        if (!('part' in message)) {
          reply = message
          return
        }
        // EPUB 的必读条目失败应原样上抛，不能套用 DOCX 可选部件的单项降级。
        let read: Promise<Buffer | null>
        if (archive && 'cap' in message) read = archive.read(message.part, message.cap)
        else if (archive && 'has' in archive && 'media' in message && archive.has(message.part)) {
          read = archive.read(
            message.part,
            message.media ? DEFAULT_EPUB_LIMITS.entryBytes : DEFAULT_EPUB_LIMITS.xmlBytes,
            'optional',
          )
        } else {
          worker.postMessage(null)
          return
        }
        void read
          .then((bytes) => {
            // null 表示缺席。已声明但无法读取的部件交空数组，让对应的 XML 或图片判据在原处留痕。
            if (!bytes) {
              worker.postMessage(new Uint8Array())
              return
            }
            // Buffer 池不能转移给工作线程，避免把本次请求之外的字节也交出去。
            if (bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === bytes.length)
              worker.postMessage(bytes, [bytes.buffer])
            else worker.postMessage(Uint8Array.from(bytes))
          })
          .catch((error: unknown) => {
            failure = error instanceof Error ? error : new Error('读取归档部件失败')
            void worker.terminate()
          })
      })
      worker.once('error', (error: Error) => {
        if (job.format !== 'epub' && 'code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY')
          reply = { error: '文档超过解析内存上限' }
        else failure = error
      })
      worker.once('exit', () => {
        clearTimeout(timeout)
        this.parsing.delete(worker)
        if (failure) reject(failure)
        else if (reply) resolve(reply)
        else reject(new Error('文档解析工作线程提前退出'))
      })
    })
    if ('error' in result) rejectBook(result.error)
    return result
  }
}

async function readSpan(pathname: string, span: { start: number; end: number }): Promise<string> {
  const file = await fs.open(pathname, 'r')
  try {
    const bytes = Buffer.allocUnsafe(span.end - span.start)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, span.start + offset)
      if (!bytesRead) throw new Error('本地文档正文已截断')
      offset += bytesRead
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally {
    await file.close()
  }
}

// 读出时也守住标签、属性和目标形状。磁盘损坏不能把任意标签和原始地址交给浏览器。
const id = z.string().regex(/^[na]\d+$/)
const target = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chapter'), index: z.int().nonnegative(), anchorId: id.nullable() }),
  z.object({ kind: z.literal('supplement'), documentId: z.string().regex(/^d\d+$/), anchorId: id.nullable() }),
])
const node: z.ZodType<ContentNode> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), text: z.string() }),
    z.object({
      kind: z.literal('element'),
      id,
      children: z.array(node),
      tag: z.custom<ContentTag>((tag) => typeof tag === 'string' && contentTag(tag) === tag),
      open: z.literal(true).exactOptional(),
      rowSpan: z.int().positive().nullable(),
      colSpan: z.int().positive().nullable(),
      start: z.int().nullable(),
      value: z.int().nullable(),
    }),
    z.object({
      kind: z.literal('image'),
      id,
      resourceId: z.string().regex(/^r\d+$/),
      alt: z.string(),
      width: z.int().positive(),
      height: z.int().positive(),
    }),
    z.object({
      kind: z.literal('link'),
      id,
      role: z.enum(['normal', 'noteref', 'backlink']),
      target,
      children: z.array(node),
    }),
    z.object({ kind: z.literal('break'), id }),
    z.object({ kind: z.literal('rule'), id }),
  ]),
)
const richContent = z.object({
  kind: z.literal('rich'),
  documentId: z.string(),
  nodes: z.array(node),
  titleInBody: z.literal(true).optional(),
})
