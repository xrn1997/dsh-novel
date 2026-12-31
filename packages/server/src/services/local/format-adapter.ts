import { promises as fs } from 'node:fs'
import type { EpubArchive } from '@dsh-novel/epub/archive.js'
import { LOCAL_BOOK_EXTENSIONS } from '@dsh-novel/shared/wire.js'
import type {
  BookNavigation,
  ChapterContent,
  ChapterEntry,
  LocalBookFormat,
  LocalImportWarning,
  ShelfBook,
} from '@dsh-novel/shared/wire.js'
import { LocalArtifactNotFoundError } from './local-errors.js'
import type {
  LocalEpubMeta,
  LocalMeta,
  LocalTextMeta,
  PdfMeta,
  RichMeta,
  StoredDocumentMeta,
  StoredEpubMetaV2,
} from './local-meta.js'

/** 导入结果里可进书架的书目字段（字段名与 wire 的 ShelfBook 同源，不另立字段表）。
 *  EPUB 有作者/封面，其他格式至多作者。 */
export type LocalBookMeta = Pick<ShelfBook, 'author' | 'coverUrl'>

export type StoredDirectoryMeta = StoredEpubMetaV2 | StoredDocumentMeta

export interface LocalBookPaths {
  readonly id: string
  readonly localDir: string
  /** 本书目录内的相对名 → 夹紧后的绝对路径（越界抛 LocalArtifactNotFoundError） */
  artifactPath(relFile: string): string
}

export interface LocalBookAccess extends LocalBookPaths {
  /** TXT 解码全文（LRU + 在途合并 + 删书代际，归 LocalBooks 持有） */
  text(meta: LocalTextMeta): Promise<string>
}

export interface LocalPublishContext {
  readonly id: string
  readonly bookKey: string
  readonly format: LocalBookFormat
  readonly buf: Buffer
  readonly name: string
  readonly title: string
  readonly staging: string
  readonly txtFile: string
  readonly metaFile: string
  readonly archive: EpubArchive | null
}

export interface LocalPublishOutcome {
  /** 目录型格式的存储形状：LocalBooks 在 staging 改名后原子写为提交标记；TXT 自写两文件故为 null */
  readonly stored: StoredDirectoryMeta | null
  /** 发布后可直接进入内存 LRU 的归一形状（仅文档格式；TXT / EPUB 留待首次读） */
  readonly cached: LocalMeta | null
  readonly title: string
  readonly chapterCount: number
  readonly encoding: string | null
  readonly warnings: readonly LocalImportWarning[]
  readonly book: LocalBookMeta
}

export type LocalResourceSource =
  | { kind: 'file'; file: string; mediaType: string }
  | { kind: 'bytes'; mediaType: string; bytes: Buffer }

export interface LocalFormatAdapter<M extends LocalMeta> {
  readonly layout: 'flat' | 'directory'
  publish(ctx: LocalPublishContext): Promise<LocalPublishOutcome>
  toc(meta: M, bookKey: string): ChapterEntry[]
  navigation(meta: M, chapters: ChapterEntry[]): BookNavigation
  chapter(meta: M, index: number, access: LocalBookAccess): Promise<ChapterContent>
  supplement(meta: M, documentId: string, access: LocalBookAccess): Promise<ChapterContent>
  resource?(
    meta: M,
    resourceId: string,
    access: LocalBookAccess,
    signal?: AbortSignal,
  ): LocalResourceSource | null | Promise<LocalResourceSource | null>
  originalPath(meta: M, paths: LocalBookPaths): string
}

export type MetaFor<F extends LocalBookFormat> = F extends 'txt'
  ? LocalTextMeta
  : F extends 'epub'
    ? LocalEpubMeta
    : F extends 'pdf'
      ? PdfMeta
      : RichMeta

export type LocalFormatTable = { [F in LocalBookFormat]: LocalFormatAdapter<MetaFor<F>> }

export function adapterOf<F extends LocalBookFormat>(
  formats: LocalFormatTable,
  format: F,
): LocalFormatAdapter<MetaFor<F>> {
  return formats[format]
}

export function chapterAt<T>(chapters: readonly T[], index: number): T {
  const chapter = chapters[index]
  if (chapter === undefined)
    throw new LocalArtifactNotFoundError(`本地书没有第 ${index} 章（共 ${chapters.length} 章）`)
  return chapter
}

export async function readSpan(pathname: string, span: { start: number; end: number }): Promise<string> {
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

export function originalDocument(format: LocalBookFormat): string {
  return `original${LOCAL_BOOK_EXTENSIONS[format][0]}`
}
