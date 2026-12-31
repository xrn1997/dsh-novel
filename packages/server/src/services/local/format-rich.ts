import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { contentTag } from '@dsh-novel/epub/documents.js'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import type {
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  ContentNode,
  ContentTag,
  NavigationItem,
} from '@dsh-novel/shared/wire.js'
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
import { DOCUMENT_META_VERSION, type RichMeta, type RichSpan } from './local-meta.js'
import type { DocumentWorkers, MarkupSource } from './document-workers.js'

const RICH = 'content.jsonl'

/** Markdown、HTML 和 DOCX：一份受限图文树，按章字节索引读取并投影为文字。 */
export class RichFormat implements LocalFormatAdapter<RichMeta> {
  readonly layout = 'directory' as const
  private readonly workers: DocumentWorkers

  constructor(workers: DocumentWorkers) {
    this.workers = workers
  }

  async publish(ctx: LocalPublishContext): Promise<LocalPublishOutcome> {
    const format = ctx.format
    if (format !== 'markdown' && format !== 'html' && format !== 'docx')
      throw new Error('图文适配器只处理 Markdown、HTML 和 DOCX')
    const file = path.join(ctx.staging, originalDocument(format))
    await fs.writeFile(file, ctx.buf)
    let source: MarkupSource
    if (format === 'docx') {
      if (ctx.archive === null) throw new Error('DOCX 导入缺少归档')
      source = { format: 'docx', archive: ctx.archive }
    } else {
      // 保留源文件的 XML 语法信息，落盘格式和文件名仍与既有 HTML 副本兼容。
      source = { format, file, xhtml: format === 'html' && ctx.name.toLowerCase().endsWith('.xhtml') }
    }
    const result = await this.workers.importMarkup(source, path.join(ctx.staging, RICH))
    const meta: RichMeta = {
      schemaVersion: DOCUMENT_META_VERSION,
      originalName: ctx.name,
      importedAt: Date.now(),
      ...result.data,
      format,
      title: result.data.title ?? ctx.title,
      encoding: result.encoding,
    }
    return {
      stored: meta,
      cached: meta,
      title: meta.title,
      chapterCount: meta.chapters.length,
      encoding: result.encoding,
      warnings: meta.warnings,
      book: meta.author === null ? {} : { author: meta.author },
    }
  }

  toc(meta: RichMeta, bookKey: string): ChapterEntry[] {
    return meta.chapters.map((c, i) => ({
      name: c.name,
      url: `${bookKey}#${i}`,
      ...(c.generatedName ? { generatedName: true } : {}),
    }))
  }

  navigation(meta: RichMeta, chapters: ChapterEntry[]): BookNavigation {
    const items = planarNavigation(chapters)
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
    return {
      chapters,
      items,
      local: { format: meta.format, content: 'rich' },
    }
  }

  async chapter(meta: RichMeta, index: number, access: LocalBookAccess): Promise<ChapterContent> {
    return this.rich(access, chapterAt(meta.chapters, index))
  }

  async supplement(meta: RichMeta, documentId: string, access: LocalBookAccess): Promise<ChapterContent> {
    const doc = Object.hasOwn(meta.supplements, documentId) ? meta.supplements[documentId] : undefined
    if (doc !== undefined) return this.rich(access, doc)
    throw new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`)
  }

  resource(meta: RichMeta, resourceId: string): LocalResourceSource | null {
    const ref = Object.hasOwn(meta.resources, resourceId) ? meta.resources[resourceId] : undefined
    if (ref === undefined) return null
    return { kind: 'file', file: ref.file, mediaType: ref.mediaType }
  }

  originalPath(meta: RichMeta, paths: LocalBookPaths): string {
    return paths.artifactPath(originalDocument(meta.format))
  }

  private async rich(access: LocalBookAccess, span: RichSpan): Promise<ChapterContent> {
    const raw: unknown = JSON.parse(await readSpan(access.artifactPath(RICH), span))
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
