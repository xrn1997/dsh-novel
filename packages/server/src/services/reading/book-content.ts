import { chapterContentToText, normalizeChapterText } from '@dsh-novel/shared/chapter-text.js'
import { LOCAL_SOURCE_ID, planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import { ChapterNotFoundError, LocalNotMountedError } from '../http/errors.js'

/**
 * 书内容读面：目录、导航与正文的**唯一**业务入口。本地书与在线书是两个适配器，
 * 三个读动词（以及上层的内容读取）不再各自判 `__local__`；来源**展示**判据
 * （如门面的 `sourceNameOf`、书目筛选）仍按本地源常量判来源身份，不属于内容读取分流。
 *
 * 为什么在门面与两个来源之间再放一层：三个读动词都需要同一条本地/在线分流，
 * 且正文文字规约必须对两条路一致——只在线路做规约会让本地 TXT 把 CRLF、连续空行
 * 留在导出与 AI 读到的正文里。
 * 文字规约是本读面的**契约**：两个适配器的 `chapterContent` 出口都过
 * `normalizeChapterText`（幂等），rich 树原样保留。
 *
 * 刻意**不**把本地书塞进 `OnlineReading`（`ADR-0047`）：在线那条只认识 HTTP 与文件缓存，
 * 本地适配器不认识它们；本模块只拥有「按来源分流 + 文字规约」，不拥有两边各自的取数语义。
 */
export interface BookContentLocal {
  getToc(bookKey: string): Promise<ChapterEntry[]>
  getNavigation(bookKey: string): Promise<BookNavigation>
  getChapterContent(bookKey: string, index: number): Promise<ChapterContent>
}

/** 章号只在这份目录内有意义。单章读和范围导出都从同一份目录取标题、地址和翻页边界。 */
export interface TextSnapshot {
  readonly chapters: readonly ChapterEntry[]
  read(index: number, signal?: AbortSignal, heading?: string): Promise<string>
}

export interface ChapterReadOptions {
  refresh?: boolean
  signal?: AbortSignal
}

export interface BookContentOnline {
  textSnapshot(sourceId: string, bookKey: string, signal?: AbortSignal): Promise<TextSnapshot>
  toc(sourceId: string, bookUrl: string, opts?: ChapterReadOptions): Promise<ChapterEntry[]>
  chapterText(sourceId: string, bookKey: string, index: number, opts?: ChapterReadOptions): Promise<string>
}

export interface BookContentParts {
  /** 本地书未挂载（无 LocalBooks 部件）时给 null；此时读本地书抛 LocalNotMountedError */
  local: BookContentLocal | null
  online: BookContentOnline
}

export class BookContent {
  private readonly parts: BookContentParts

  constructor(parts: BookContentParts) {
    this.parts = parts
  }

  /** 目录：本地适配器读持久化目录；在线适配器走缓存/在途去重/翻页那条管线。
   *  三个读动词一律 `async`：分流与「本地书未挂载」的抛错收成 rejection，HTTP 面与工具面
   *  都按 promise 消费，不要求调用方自己 try/catch 同步段。 */
  async toc(sourceId: string, bookUrl: string, opts?: ChapterReadOptions): Promise<ChapterEntry[]> {
    opts?.signal?.throwIfAborted()
    if (this.isLocal(sourceId)) return this.requireLocal().getToc(bookUrl)
    return this.parts.online.toc(sourceId, bookUrl, opts)
  }

  /** 本地导航由副本索引提供，在线书按线性目录派生平面树。 */
  async navigation(sourceId: string, bookUrl: string, signal?: AbortSignal): Promise<BookNavigation> {
    signal?.throwIfAborted()
    if (this.isLocal(sourceId)) return this.requireLocal().getNavigation(bookUrl)
    const chapters = await this.toc(sourceId, bookUrl, signal === undefined ? undefined : { signal })
    return { chapters, items: planarNavigation(chapters) }
  }

  /** 章节正文（图文面）：EPUB 和可重排文档返回 rich，TXT、PDF 和在线书返回 text。
   *  text 一律在这里过行规约——这是两个适配器共同的出口契约，调用方不必知道来源。 */
  async chapterContent(
    sourceId: string,
    bookKey: string,
    index: number,
    opts?: ChapterReadOptions,
  ): Promise<ChapterContent> {
    opts?.signal?.throwIfAborted()
    if (this.isLocal(sourceId)) {
      return normalizeText(await this.requireLocal().getChapterContent(bookKey, index))
    }
    const text = await this.parts.online.chapterText(sourceId, bookKey, index, opts)
    return normalizeText({ kind: 'text', text })
  }

  async textSnapshot(sourceId: string, bookKey: string, signal?: AbortSignal): Promise<TextSnapshot> {
    signal?.throwIfAborted()
    if (this.isLocal(sourceId)) {
      // 同一本地副本的章序固定。rich 仍从统一文字投影导出。
      const local = this.requireLocal()
      return {
        chapters: await local.getToc(bookKey),
        read: async (index, signal, heading) => {
          signal?.throwIfAborted()
          const content = normalizeText(await local.getChapterContent(bookKey, index))
          const text = chapterContentToText(content)
          // 只有导出已为这章写出同名章头时才去重。助手和听书仍看完整投影，长标题也不被截断。
          if (heading && content.kind === 'rich' && content.titleInBody) {
            if (text === heading) return ''
            if (text.startsWith(heading + '\n')) return text.slice(heading.length + 1)
          }
          return text
        },
      }
    }
    const online = await this.parts.online.textSnapshot(sourceId, bookKey, signal)
    return {
      chapters: online.chapters,
      read: async (index, signal) =>
        chapterContentToText(normalizeText({ kind: 'text', text: await online.read(index, signal) })),
    }
  }

  /** 一章的**文字面读**（章名与正文一起要的调用面的唯一入口，如 `dshnovel_read`）：
   *  目录一次 + 章名 + 正文文字面。分两次问本读面会让上层先取目录、再让正文重读一遍目录，
   *  章名与正文有可能出自两份目录——编排住这里，上层只拿成对的值。
   *
   *  **正文先取、章名后解引用**：越界时交回适配器各自的既有错误语义（在线 `ChapterNotFoundError`、
   *  本地 EPUB `LocalArtifactNotFoundError`、本地 TXT 的适配器错误），本层不新立界判。
   *  反过来先解引用章名，越界会变成未捕获的 TypeError——把一条已分类的 404 换成 500。
   *
   *  文字面经**唯一投影** `chapterContentToText`：text 与 rich 两个分支都在它手里，不写第二份。 */
  async readChapter(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    signal?: AbortSignal,
  ): Promise<{ name: string; text: string }> {
    const book = await this.textSnapshot(sourceId, bookKey, signal)
    const text = await book.read(chapterIndex, signal)
    signal?.throwIfAborted()
    const chapter = book.chapters[chapterIndex]
    // 正文取到即章号在同一份目录的界内（越界先前已由适配器抛分类错误，见上）；这里只让编译器跟上
    // 这条证明，取不到仍归 404 那一类，不造默认章名。
    if (chapter === undefined) throw new ChapterNotFoundError(chapterIndex, book.chapters.length)
    return { name: chapter.name, text }
  }

  private isLocal(sourceId: string): boolean {
    return sourceId === LOCAL_SOURCE_ID
  }

  private requireLocal(): BookContentLocal {
    if (this.parts.local === null) throw new LocalNotMountedError()
    return this.parts.local
  }
}

/** text 过行规约；rich 原样（结构映射由 shared/chapter-text 的投影负责）。幂等，重复过手无害。 */
function normalizeText(content: ChapterContent): ChapterContent {
  return content.kind === 'text' ? { ...content, text: normalizeChapterText(content.text) } : content
}
