import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import { LOCAL_SOURCE_ID } from '@dsh-novel/shared/wire.js'
import type { BookDetail, BookNavigation, ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { detailReadOf } from '../bridge.js'
import { SourceNotFoundError } from '../http/errors.js'
import { assembleRequest } from '../http/request.js'
import type { SourceRequest } from '../sources/source-request.js'
import type { SourceRegistry } from '../sources/sources.js'
import type { Shelf } from '../local/shelf.js'
import type { NovelSource } from '../types.js'
import { BookContent, type ChapterReadOptions } from './book-content.js'
import { planExportRange, type ExportOutcome } from './export.js'

export interface ReadingDomainParts {
  content: BookContent
  registry: SourceRegistry
  shelf: Shelf
  sourceRequest: SourceRequest
}

/**
 * 阅读域深模块：目录 / 导航 / 正文（本地与在线分流归 `BookContent`）、
 * 详情与范围导出收在同一句柄后。HTTP 与工具面按需只取所用动词。
 */
export class ReadingDomain {
  private readonly deps: ReadingDomainParts

  constructor(deps: ReadingDomainParts) {
    this.deps = deps
  }

  /** 详情：七字段与 tocUrl 共用一次 init 求值（`detailReadOf` 是整次读取的单点）。 */
  async detail(sourceId: string, url: string): Promise<BookDetail> {
    const s = this.requireSource(sourceId)
    // `book` 变量：详情面规则常见 `book.bookUrl`/`book.origin` 引用，且跨规则可见——给这次 detail
    // 一张共享 vars 表，init 的 `@put` 写进去，随后的字段规则与 tocUrl 模板才读得到（不跨门面共享）。
    return withSourceRuntime(async () => {
      const shelfBook = this.deps.shelf.get(url)
      const subEval = this.deps.sourceRequest.evalFor(s).subEval({
        vars: {},
        book: { bookUrl: url, origin: s.baseUrl, ...(shelfBook === undefined ? {} : { shelfBook }) },
      })
      const page = await this.deps.sourceRequest.fetchPage(s, assembleRequest(url, {}, s.baseUrl))
      const read = await detailReadOf(s, subEval, page.body, url, page.url)
      return { ...read.fields, tocUrl: read.tocUrl }
    })
  }

  toc(sourceId: string, bookUrl: string, opts?: ChapterReadOptions): Promise<ChapterEntry[]> {
    return withSourceRuntime(() => this.deps.content.toc(sourceId, bookUrl, opts))
  }

  navigation(sourceId: string, bookUrl: string, opts?: ChapterReadOptions): Promise<BookNavigation> {
    return withSourceRuntime(() => this.deps.content.navigation(sourceId, bookUrl, opts))
  }

  /** 章节正文（**文字面**）：经**唯一**投影 `chapterContentToText`。 */
  async chapter(sourceId: string, bookKey: string, chIndex: number, opts?: ChapterReadOptions): Promise<string> {
    return chapterContentToText(await this.chapterContent(sourceId, bookKey, chIndex, opts))
  }

  chapterContent(
    sourceId: string,
    bookKey: string,
    chIndex: number,
    opts?: ChapterReadOptions,
  ): Promise<ChapterContent> {
    return withSourceRuntime(() => this.deps.content.chapterContent(sourceId, bookKey, chIndex, opts))
  }

  /** 一章的文字面读（目录一次，章名与正文成对）；编排归 `BookContent.readChapter`（`ADR-0047`）。 */
  readChapter(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    signal?: AbortSignal,
  ): Promise<{ name: string; text: string }> {
    return withSourceRuntime(() => this.deps.content.readChapter(sourceId, bookKey, chapterIndex, signal))
  }

  async exportRange(
    sourceId: string,
    bookUrl: string,
    from: number | null,
    to: number | null,
    opts: { title: string; delayMs: number; signal: AbortSignal },
  ): Promise<ExportOutcome> {
    const book = await this.deps.content.textSnapshot(sourceId, bookUrl, opts.signal)
    opts.signal.throwIfAborted()
    // 流在本次调用返回后才消费，每章单独持有求值环境；章间节流时不占用 worker。
    return planExportRange(
      {
        chapters: book.chapters,
        read: (index, signal, heading) => withSourceRuntime(() => book.read(index, signal, heading)),
      },
      from,
      to,
      // 本地仅读副本，无需套用网络书源的抓取间隔。
      sourceId === LOCAL_SOURCE_ID ? { ...opts, delayMs: 0 } : opts,
    )
  }

  private requireSource(id: string): NovelSource {
    const s = this.deps.registry.get(id)
    if (s === undefined) throw new SourceNotFoundError(id)
    return s
  }
}
