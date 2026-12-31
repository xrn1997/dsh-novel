import { promises as fs } from 'node:fs'
import path from 'node:path'
import { decodeEpubDocument, type EpubImportData } from '@dsh-novel/epub/import.js'
import { warningListOf } from '@dsh-novel/epub/findings.js'
import { resourceUrl } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import {
  chapterAt,
  originalDocument,
  type LocalBookAccess,
  type LocalBookMeta,
  type LocalBookPaths,
  type LocalFormatAdapter,
  type LocalPublishContext,
  type LocalPublishOutcome,
  type LocalResourceSource,
} from './format-adapter.js'
import { LocalArtifactNotFoundError } from './local-errors.js'
import { LOCAL_META_SCHEMA_VERSION } from './local-meta.js'
import type { LocalEpubMeta, StoredEpubMetaV2 } from './local-meta.js'
import type { DocumentWorkers } from './document-workers.js'

const ORIGINAL_EPUB = originalDocument('epub')

/** EPUB：归档导入生成按章文档树与资源表，失败半径由导入层的 findings 留痕。 */
export class EpubFormat implements LocalFormatAdapter<LocalEpubMeta> {
  readonly layout = 'directory' as const
  private readonly workers: DocumentWorkers

  constructor(workers: DocumentWorkers) {
    this.workers = workers
  }

  async publish(ctx: LocalPublishContext): Promise<LocalPublishOutcome> {
    if (ctx.archive === null) throw new Error('EPUB 导入缺少归档')
    const data = await this.workers.importEpub(ctx.archive, ctx.staging)
    await fs.writeFile(path.join(ctx.staging, ORIGINAL_EPUB), ctx.buf)
    const meta = metaOfImport(data, ctx.name, ctx.title)
    return {
      stored: meta,
      cached: null,
      title: meta.title,
      chapterCount: meta.chapters.length,
      encoding: null,
      warnings: meta.warnings ?? [],
      book: bookMetaOf(data, ctx.bookKey),
    }
  }

  toc(meta: LocalEpubMeta, bookKey: string): ChapterEntry[] {
    return meta.chapters.map((c, i) => ({ name: c.label, url: `${bookKey}#${i}` }))
  }

  navigation(meta: LocalEpubMeta, chapters: ChapterEntry[]): BookNavigation {
    return {
      chapters,
      items: meta.navigation,
      local: { format: 'epub', content: 'rich' },
    }
  }

  async chapter(meta: LocalEpubMeta, index: number, access: LocalBookAccess): Promise<ChapterContent> {
    return this.readDocument(meta, chapterAt(meta.chapters, index).documentId, access)
  }

  async supplement(meta: LocalEpubMeta, documentId: string, access: LocalBookAccess): Promise<ChapterContent> {
    return this.readDocument(meta, documentId, access)
  }

  resource(meta: LocalEpubMeta, resourceId: string): LocalResourceSource | null {
    const ref = Object.hasOwn(meta.resources, resourceId) ? meta.resources[resourceId] : undefined
    if (ref === undefined) return null
    return { kind: 'file', file: ref.file, mediaType: ref.mediaType }
  }

  originalPath(_meta: LocalEpubMeta, paths: LocalBookPaths): string {
    return paths.artifactPath(ORIGINAL_EPUB)
  }

  /** 派生产物读取：坏形状（不是图文树 / documentId 与文档表对不上）即报错，不拿错内容冒充成功 */
  private async readDocument(
    meta: LocalEpubMeta,
    documentId: string,
    access: LocalBookAccess,
  ): Promise<ChapterContent> {
    // 同 getResource：只认自有键，构造出的 id（constructor/__proto__/toString）落 404 而不是 500
    const doc = Object.hasOwn(meta.documents, documentId) ? meta.documents[documentId] : undefined
    if (doc === undefined) throw new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`)
    const content = await decodeEpubDocument(await fs.readFile(access.artifactPath(doc.file), 'utf8'), doc.id)
    if (content.kind !== 'rich' || content.documentId !== doc.id) {
      // **显式选 500**：查不到文档是 404，而「元数据说产物在、内容却对不上号」是服务端存储坏了——报 404 会把自损伪装成「没这份文档」
      throw new Error(`本地书产物损坏或错位: ${doc.file}`)
    }
    return content
  }
}

/** 导入索引 → 持久化元数据：只补书身份与时间戳，元素形状原样落盘（形状主人是导入层）；返回类型即**存储形状**的声明点。 */
function metaOfImport(data: EpubImportData, name: string, fallback: string): StoredEpubMetaV2 {
  return {
    schemaVersion: LOCAL_META_SCHEMA_VERSION,
    format: 'epub',
    title: data.title ?? fallback,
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
