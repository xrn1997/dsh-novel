import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pdfTextLayer, planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import {
  chapterAt,
  originalDocument,
  readSpan,
  type LocalBookAccess,
  type LocalBookPaths,
  type LocalFormatAdapter,
  type LocalPublishContext,
  type LocalPublishOutcome,
  type LocalResourceSource,
} from './format-adapter.js'
import { LocalArtifactNotFoundError } from './local-errors.js'
import { DOCUMENT_META_VERSION, type PdfMeta } from './local-meta.js'
import { PdfPages } from './pdf.js'

const TEXT = 'content.utf8'

/** PDF：每页一章，正文取文字层字节区间，资源读口按页号渲染原版页图。 */
export class PdfFormat implements LocalFormatAdapter<PdfMeta> {
  readonly layout = 'directory' as const
  private readonly pdf = new PdfPages()

  async publish(ctx: LocalPublishContext): Promise<LocalPublishOutcome> {
    const file = path.join(ctx.staging, originalDocument('pdf'))
    await fs.writeFile(file, ctx.buf)
    const data = await this.pdf.index(file, path.join(ctx.staging, TEXT))
    const meta: PdfMeta = {
      schemaVersion: DOCUMENT_META_VERSION,
      originalName: ctx.name,
      importedAt: Date.now(),
      ...data,
      format: 'pdf',
      title: data.title ?? ctx.title,
      encoding: null,
    }
    return {
      stored: meta,
      cached: meta,
      title: meta.title,
      chapterCount: meta.chapters.length,
      encoding: null,
      warnings: meta.warnings,
      book: meta.author === null ? {} : { author: meta.author },
    }
  }

  toc(meta: PdfMeta, bookKey: string): ChapterEntry[] {
    return meta.chapters.map((page, i) => ({
      name: page.name,
      url: `${bookKey}#${i}`,
      pdfHasText: page.end > page.start,
    }))
  }

  navigation(_meta: PdfMeta, chapters: ChapterEntry[]): BookNavigation {
    return {
      chapters,
      items: planarNavigation(chapters),
      local: { format: 'pdf', content: 'pages', textLayer: pdfTextLayer(chapters) },
    }
  }

  async chapter(meta: PdfMeta, index: number, access: LocalBookAccess): Promise<ChapterContent> {
    const span = chapterAt(meta.chapters, index)
    const text = await readSpan(access.artifactPath(TEXT), span)
    return { kind: 'text', text, pdfPage: { ...span.page, resourceId: `page-${index}` } }
  }

  supplement(_meta: PdfMeta, documentId: string): Promise<ChapterContent> {
    return Promise.reject(new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`))
  }

  /** 资源标识只用于索引已登记的页，绝不拼作文件路径。 */
  async resource(
    meta: PdfMeta,
    resourceId: string,
    access: LocalBookAccess,
    signal?: AbortSignal,
  ): Promise<LocalResourceSource | null> {
    const id = /^page-(0|[1-9]\d*)$/.exec(resourceId)
    if (!id) return null
    const index = Number(id[1])
    if (!meta.chapters[index]?.page) return null
    const file = access.artifactPath(originalDocument('pdf'))
    try {
      await fs.access(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw e
    }
    const image = await this.pdf.render(file, index, signal)
    return { kind: 'bytes', mediaType: 'image/png', bytes: image }
  }

  originalPath(_meta: PdfMeta, paths: LocalBookPaths): string {
    return paths.artifactPath(originalDocument('pdf'))
  }

  dispose(): Promise<void> {
    return this.pdf.dispose()
  }
}
