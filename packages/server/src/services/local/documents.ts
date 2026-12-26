import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { DEFAULT_EPUB_LIMITS, type EpubArchive } from '@dsh-novel/epub/archive.js'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import {
  DOCUMENT_META_VERSION,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_CHAPTERS,
  type DocumentFormat,
  type DocumentSpan,
  type StoredDocumentMeta,
} from './local-meta.js'
import { JobRunningError } from '../jobs/job-holder.js'
import { PdfPages } from './pdf.js'

const TEXT = 'content.utf8'
const PDF = 'original.pdf'
const DOCX_MAIN = 'word/document.xml'
const DOCX_TYPES = '[Content_Types].xml'
const DOCX_CORE = 'docProps/core.xml'
const DOCX_STYLES = 'word/styles.xml'

/** EPUB 和 DOCX 都使用 ZIP。只有包标识参与分流，不从正文试错，混合容器保留原有 EPUB 判据。 */
export function isDocxArchive(archive: EpubArchive): boolean {
  return !archive.has('META-INF/container.xml') && (archive.has(DOCX_MAIN) || archive.has(DOCX_TYPES))
}

type MarkupInput =
  | { format: 'html' | 'markdown'; file: string }
  | { format: 'docx'; types: Uint8Array; document: Uint8Array; core: Uint8Array | null; styles: Uint8Array | null }
export type MarkupJob = MarkupInput & {
  output: string
  maxChapters: number
  maxBytes: number
  depth: number
  nodes: number
}
type DocumentIndex = Pick<StoredDocumentMeta, 'author' | 'chapters' | 'warnings'> & { title: string | null }
export type MarkupReply = { data: DocumentIndex; encoding: string | null } | { error: string }

async function readDocx(archive: EpubArchive): Promise<MarkupInput> {
  if (!archive.has(DOCX_MAIN) || !archive.has(DOCX_TYPES)) rejectBook('DOCX 缺少正文或内容类型声明')
  // 只取正文、样式和书目，不解压媒体、不解析外部关系。逐次读取，解压预算与 CRC 由同一个归档持有。
  const read = (key: string) => archive.read(key, DEFAULT_EPUB_LIMITS.xmlBytes)
  return {
    format: 'docx',
    types: await read(DOCX_TYPES),
    document: await read(DOCX_MAIN),
    core: archive.has(DOCX_CORE) ? await read(DOCX_CORE) : null,
    styles: archive.has(DOCX_STYLES) ? await read(DOCX_STYLES) : null,
  }
}

/** 生成物按章索引。正文不经消息通道回传，也不参与旧 TXT 的整书解码缓存。 */
export class LocalDocuments {
  private readonly pdf = new PdfPages()
  private readonly parsing = new Set<Worker>()
  private closed = false

  async publish(
    source: Exclude<DocumentFormat, 'docx'> | EpubArchive,
    bytes: Buffer,
    dir: string,
    name: string,
    fallback: string,
  ): Promise<StoredDocumentMeta> {
    const format = typeof source === 'string' ? source : 'docx'
    const file = path.join(dir, format === 'pdf' ? PDF : `original.${format === 'markdown' ? 'md' : format}`)
    const output = path.join(dir, TEXT)
    await fs.writeFile(file, bytes)
    let encoding: string | null = null
    let data: DocumentIndex
    if (source === 'pdf') {
      data = await this.pdf.index(file, output)
    } else {
      const input = typeof source === 'string' ? { format: source, file } : await readDocx(source)
      const result = await this.parse({
        ...input,
        output,
        maxBytes: MAX_DOCUMENT_BYTES,
        maxChapters: MAX_DOCUMENT_CHAPTERS,
        depth: DEFAULT_EPUB_LIMITS.xmlDepth,
        nodes: DEFAULT_EPUB_LIMITS.xmlNodes,
      })
      if ('error' in result) rejectBook(result.error)
      data = result.data
      encoding = result.encoding
    }
    return {
      schemaVersion: DOCUMENT_META_VERSION,
      format,
      originalName: name,
      importedAt: Date.now(),
      title: data.title ?? fallback,
      author: data.author,
      encoding,
      chapters: data.chapters,
      warnings: data.warnings,
    }
  }

  async chapter(dir: string, span: DocumentSpan, index: number): Promise<ChapterContent> {
    const file = await fs.open(path.join(dir, TEXT), 'r')
    try {
      const bytes = Buffer.allocUnsafe(span.end - span.start)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, span.start + offset)
        if (bytesRead === 0) throw new Error('本地文档正文已截断')
        offset += bytesRead
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (!span.page) return { kind: 'text', text }
      return { kind: 'text', text, pdfPage: { ...span.page, resourceId: `page-${index}` } }
    } finally {
      await file.close()
    }
  }

  /** 资源标识只用于索引已登记的页，绝不拼作文件路径。 */
  async image(dir: string, meta: StoredDocumentMeta, resourceId: string, signal?: AbortSignal): Promise<Buffer | null> {
    const id = /^page-(0|[1-9]\d*)$/.exec(resourceId)
    if (!id || meta.format !== 'pdf') return null
    const index = Number(id[1])
    if (!meta.chapters[index]?.page) return null
    const file = path.join(dir, PDF)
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

  private parse(job: MarkupJob): Promise<MarkupReply> {
    if (this.closed) throw new Error('本地书库已关闭')
    if (this.parsing.size >= 2) throw new JobRunningError('已有文档在解析，请稍后重试')
    const entry = new URL(
      import.meta.url.endsWith('.ts') ? './markup-worker.ts' : './markup-worker.js',
      import.meta.url,
    )
    const worker = new Worker(entry, { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 384 } })
    this.parsing.add(worker)
    return new Promise<MarkupReply>((resolve, reject) => {
      let reply: MarkupReply | undefined
      const timeout = setTimeout(() => {
        reply = { error: '文档处理超时，请检查内容是否过于复杂' }
        void worker.terminate()
      }, 30_000)
      worker.once('message', (message: MarkupReply) => {
        reply = message
      })
      worker.once('error', (error: Error) => {
        if ('code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY') reply = { error: '文档超过解析内存上限' }
        else reject(error)
      })
      worker.once('exit', () => {
        clearTimeout(timeout)
        this.parsing.delete(worker)
        if (reply) resolve(reply)
        else reject(new Error('文档解析工作线程提前退出'))
      })
    })
  }
}
