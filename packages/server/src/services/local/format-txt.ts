import { promises as fs } from 'node:fs'
import path from 'node:path'
import iconv from 'iconv-lite'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import {
  assertReadableDecodedText,
  decodeLocalText,
  splitChapters,
  splitTextInWorker,
  TEXT_IMPORT_WORKER_MIN_BYTES,
} from './text-import.js'
import { writeJsonAtomic } from '../cache/storage.js'
import {
  chapterAt,
  type LocalBookAccess,
  type LocalBookPaths,
  type LocalFormatAdapter,
  type LocalPublishContext,
  type LocalPublishOutcome,
} from './format-adapter.js'
import { LocalArtifactNotFoundError } from './local-errors.js'
import type { LocalTextMeta, StoredTextMeta } from './local-meta.js'

/** TXT：布局与元数据形态与既有完全一致（`<uuid>.txt` + 无 schemaVersion 的 `<uuid>.json`）。 */
export class TxtFormat implements LocalFormatAdapter<LocalTextMeta> {
  readonly layout = 'flat' as const

  async publish(ctx: LocalPublishContext): Promise<LocalPublishOutcome> {
    await fs.writeFile(ctx.txtFile, ctx.buf)
    // 大文件把解码/校验/切章放进 worker：主线程只付一次写原文与 worker 启动，100MB 级导入不产生 >50ms 长任务。
    if (ctx.buf.length >= TEXT_IMPORT_WORKER_MIN_BYTES) {
      const { encoding, chapterCount } = await splitTextInWorker({
        file: ctx.txtFile,
        jsonPath: ctx.metaFile,
        title: ctx.title,
        originalName: ctx.name,
        importedAt: Date.now(),
      })
      return {
        stored: null,
        cached: null,
        title: ctx.title,
        chapterCount,
        encoding,
        warnings: [],
        book: {},
      }
    }
    const { text, encoding } = decodeLocalText(ctx.buf, iconv)
    // 判据放在切章之前：切不开也要先把「这不是文本」说出口，别让整本二进制白切一遍再入架
    assertReadableDecodedText(text)
    const chapters = splitChapters(text)
    const meta: StoredTextMeta = {
      title: ctx.title,
      originalName: ctx.name,
      importedAt: Date.now(),
      encoding,
      chapters,
      length: text.length,
    }
    await writeJsonAtomic(ctx.metaFile, meta)
    return {
      stored: null,
      cached: null,
      title: ctx.title,
      chapterCount: chapters.length,
      encoding,
      warnings: [],
      book: {},
    }
  }

  toc(meta: LocalTextMeta, bookKey: string): ChapterEntry[] {
    // TXT 的真实章名占据首行，只有无标题文本或第一章前的引言从偏移 0 开始。
    return meta.chapters.map((c, i) => ({
      name: c.name,
      url: `${bookKey}#${i}`,
      ...(c.start === 0 ? { generatedName: true } : {}),
    }))
  }

  navigation(_meta: LocalTextMeta, chapters: ChapterEntry[]): BookNavigation {
    return {
      chapters,
      items: planarNavigation(chapters),
      local: { format: 'txt', content: 'text' },
    }
  }

  async chapter(meta: LocalTextMeta, index: number, access: LocalBookAccess): Promise<ChapterContent> {
    const span = chapterAt(meta.chapters, index)
    const text = await access.text(meta)
    // 退化 span（相邻标题行 / 文末孤标题）可能 start > end——夹紧边界，保证只切出 '' 而非负长度
    const start = Math.max(0, Math.min(span.start, text.length))
    const end = Math.max(start, Math.min(span.end, text.length))
    return { kind: 'text', text: text.slice(start, end).trim() }
  }

  supplement(_meta: LocalTextMeta, documentId: string): Promise<ChapterContent> {
    return Promise.reject(new LocalArtifactNotFoundError(`本地书里没有这份文档: ${documentId}`))
  }

  originalPath(_meta: LocalTextMeta, paths: LocalBookPaths): string {
    return path.join(paths.localDir, `${paths.id}.txt`)
  }
}
