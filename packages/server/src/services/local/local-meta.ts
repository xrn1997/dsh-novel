import { z } from 'zod'
import type { LocalImportWarning, NavigationItem } from '@dsh-novel/shared/wire.js'
import type { FindingEntry } from '@dsh-novel/epub/findings.js'
import { warningListOf } from '@dsh-novel/epub/findings.js'
import type { EpubChapterRef, EpubDocumentRef, EpubResourceRef } from '@dsh-novel/epub/import.js'

/**
 * 本地书元数据（`local/<uuid>.json`）的存储格式与读取规则。插件升级后仍需打开旧书，因此集中处理不同格式的元数据。
 *
 * ① `schemaVersion` 标识本地书元数据的存储格式。TXT 省略该字段，EPUB 写入 2，PDF、Markdown、HTML 和 DOCX 写入 3。
 *   顶层元数据是副本发布完成的标记。无法识别 `schemaVersion` 或 `format` 时，报错并指出具体字段。
 * ② 读取旧书时只在内存中补齐字段，不回写磁盘。新增字段时为旧书提供默认值并补测试。
 *   EPUB 章序列、文档表和资源表的元素类型来自 `epub/import.ts`。
 */

/** EPUB 副本的元数据版本。变更前须确保读取逻辑仍能处理旧副本，或提供迁移。 */
export const LOCAL_META_SCHEMA_VERSION = 2

/** PDF、Markdown、HTML 和 DOCX 的本地书元数据版本。正文索引按 UTF-8 字节记录左闭右开区间。 */
export const DOCUMENT_META_VERSION = 3
export const MAX_DOCUMENT_CHAPTERS = 30_000
export const MAX_DOCUMENT_BYTES = 128 * 1024 * 1024
export const MAX_RICH_CHAPTER_BYTES = 2 * 1024 * 1024
const richFormat = z.enum(['markdown', 'html', 'docx'])
const span = z.object({
  start: z.int().nonnegative(),
  end: z.int().nonnegative().max(MAX_DOCUMENT_BYTES),
})
const base = z.object({
  schemaVersion: z.literal(DOCUMENT_META_VERSION),
  title: z.string().min(1),
  author: z.string().nullable(),
  originalName: z.string(),
  importedAt: z.number(),
  encoding: z.string().nullable(),
  warnings: z.array(z.object({ code: z.string(), message: z.string(), resource: z.string().nullable() })),
})
const pdfSpan = span.extend({
  name: z.string().min(1),
  page: z.object({ width: z.int().positive(), height: z.int().positive() }),
})
const richSpan = span.extend({ documentId: z.string().regex(/^d\d+$/) })
const richChapter = richSpan.extend({
  name: z.string().min(1).max(512),
  generatedName: z.literal(true).optional(),
  titleInBody: z.literal(true).optional(),
  // 只存章内标题。目录树根就是线性章表，不在磁盘和 worker 消息里重复整份章名。
  headings: z
    .array(
      z.object({ id: z.string().regex(/^[na]\d+$/), label: z.string().min(1).max(512), level: z.int().min(1).max(9) }),
    )
    .optional(),
})
const richMeta = base.extend({
  format: richFormat,
  chapters: z.array(richChapter).min(1).max(MAX_DOCUMENT_CHAPTERS),
  supplements: z.record(z.string().regex(/^d\d+$/), richSpan),
  resources: z.record(
    z.string().regex(/^r\d+$/),
    z.object({
      file: z.string().regex(/^r\d+\.(jpg|png|gif|webp)$/),
      mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
    }),
  ),
})
const pdfMeta = base.extend({
  format: z.literal('pdf'),
  chapters: z.array(pdfSpan).min(1).max(MAX_DOCUMENT_CHAPTERS),
})
export type PdfSpan = z.infer<typeof pdfSpan>
export type RichSpan = z.infer<typeof richSpan>
export type RichChapter = z.infer<typeof richChapter>
export type RichMeta = z.infer<typeof richMeta>
export type PdfMeta = z.infer<typeof pdfMeta>
export type StoredDocumentMeta = RichMeta | PdfMeta
export type DocumentFormat = StoredDocumentMeta['format']

function validIndex(meta: StoredDocumentMeta): boolean {
  let end = 0
  if (meta.format === 'pdf') {
    for (const page of meta.chapters) {
      if (page.start !== end || page.end < end) return false
      end = page.end
    }
    return true
  }
  // 主章依序写出，补充文档紧跟在后，二者互不重叠、不能冒用彼此的 ID。
  const ids = new Set<string>()
  const check = (item: RichSpan): boolean => {
    if (ids.has(item.documentId) || item.start !== end || item.end <= end || item.end - end > MAX_RICH_CHAPTER_BYTES)
      return false
    ids.add(item.documentId)
    end = item.end
    return true
  }
  return (
    meta.chapters.every(check) &&
    Object.entries(meta.supplements).every(([id, doc]) => id === doc.documentId && check(doc)) &&
    Object.entries(meta.resources).every(
      ([id, ref]) => ref.file === id + '.' + (ref.mediaType === 'image/jpeg' ? 'jpg' : ref.mediaType.slice(6)),
    )
  )
}

/** 章节偏移表项：字符偏移区间 [start, end)，name 为标题行原文（或兜底「正文」）。 */
export interface ChapterSpan {
  name: string
  start: number
  end: number
}

/** TXT 的存储形状：**没有版本号**。顶层元数据缺席 schemaVersion 就是它（口径①），旧书一字不改照读。 */
export interface StoredTextMeta {
  title: string
  originalName: string
  importedAt: number
  encoding: string
  chapters: ChapterSpan[]
  length: number
}

/**
 * EPUB 的存储形状（`schemaVersion: 2`）。`findings` / `warnings` 两格是历史上不同的落盘方式（新书写事实清单并附旧读面投影，
 * 旧书只有投影），读时归一成一列。
 */
export interface StoredEpubMetaV2 {
  schemaVersion: typeof LOCAL_META_SCHEMA_VERSION
  format: 'epub'
  title: string
  author: string | null
  originalName: string
  importedAt: number
  /** 阅读序列（index 即章号）；章数只认它 */
  chapters: EpubChapterRef[]
  documents: Record<string, EpubDocumentRef>
  resources: Record<string, EpubResourceRef>
  /** 展示用目录树（原生 nav/NCX；wire 形状） */
  navigation: NavigationItem[]
  /**
   * 导入过程的事实清单（半径、动作句、处数与例子）：**拆开落盘**——合并、处数前缀与例子列表由读面按当下的 `warningListOf` 现算。
   */
  findings?: FindingEntry[]
  /** 旧版本读面的降级投影：同一份事实拼成中文句子后的那一版；读面以 `findings` 为准（同一份事实的投影）。 */
  warnings?: LocalImportWarning[]
}

/** 当前内存形状：TXT 读时补齐 format 与告警列；落盘形状仍是不带这两格的 `StoredTextMeta`。 */
export interface LocalTextMeta extends StoredTextMeta {
  format: 'txt'
  warnings: LocalImportWarning[]
}

/** 当前内存形状：EPUB。告警只有一列——两种落盘形状在解码时归一到这里，读面不再各判一次。 */
export interface LocalEpubMeta {
  format: 'epub'
  title: string
  author: string | null
  originalName: string
  importedAt: number
  chapters: EpubChapterRef[]
  documents: Record<string, EpubDocumentRef>
  resources: Record<string, EpubResourceRef>
  navigation: NavigationItem[]
  /** 导入说明（读面唯一一列）：落盘有事实清单就按当下口径重排，旧书只有投影时原样保留。 */
  warnings: LocalImportWarning[]
}

export type LocalMeta = LocalTextMeta | LocalEpubMeta | StoredDocumentMeta

/** 未知版本：版本号或 format 不认识。与「书不存在」分列——这不是 404，是读到了不认识的存储形状。 */
export class LocalMetaVersionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/** 已知版本的形状坏了（缺必填格 / 顶层不是对象）：同样按存储自损上报，不折成「没有这本书」。 */
export class LocalMetaFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

/**
 * 磁盘元数据 → 当前内存形状（唯一读口）。版本分流只看原始形状、**先于**格式分流：认不出的版本必须当场具名拒绝，静默当 TXT 就
 * 等于拿偏移表去读一份文档索引（存量书全部打不开，且报错离原因很远）。
 */
export function decodeLocalMeta(raw: unknown, bookKey: string): LocalMeta {
  const stored = recordOf(raw)
  if (stored === null) {
    throw new LocalMetaFormatError(`本地书元数据结构不可识别（顶层不是对象）: ${bookKey}`)
  }
  const version = stored.schemaVersion
  if (version === undefined) return textMetaOf(stored, bookKey)
  if (version === DOCUMENT_META_VERSION) {
    if (stored.format !== 'pdf' && !richFormat.safeParse(stored.format).success) {
      throw new LocalMetaVersionError(
        `本地书 ${bookKey} 的元数据格式无法识别（schemaVersion=${version}，format=${describe(stored.format)}）`,
      )
    }
    const doc = (stored.format === 'pdf' ? pdfMeta : richMeta).safeParse(stored)
    if (!doc.success || !validIndex(doc.data)) throw new LocalMetaFormatError(`本地书文档索引损坏: ${bookKey}`)
    return doc.data
  }
  if (version !== LOCAL_META_SCHEMA_VERSION) {
    throw new LocalMetaVersionError(
      `当前插件版本不认识本地书 ${bookKey} 的元数据格式（schemaVersion=${describe(version)}）。TXT 省略该字段，EPUB 使用 ${LOCAL_META_SCHEMA_VERSION}，PDF、Markdown、HTML 和 DOCX 使用 ${DOCUMENT_META_VERSION}。`,
    )
  }
  if (stored.format !== 'epub') {
    throw new LocalMetaVersionError(
      `本地书 ${bookKey} 的元数据格式无法识别（schemaVersion=${version}，format=${describe(stored.format)}）`,
    )
  }
  return epubMetaOf(stored, bookKey)
}

/**
 * 旧 TXT 形状即当前内存形状：逐格验形只为把「读不了」提前到解码处说清，别让它变成后面某次 `.map` 上的 TypeError。
 * 有 `format` 却无版本号的形态不认识：它可能是丢了版本号的新形状，不能按偏移表读。
 */
const textChapters = z.array(z.object({ name: z.string(), start: z.int().nonnegative(), end: z.int().nonnegative() }))
const epubChapters = z.array(
  z.object({ index: z.int().nonnegative(), documentId: z.string().min(1), label: z.string() }),
)

function textMetaOf(stored: Record<string, unknown>, bookKey: string): LocalTextMeta {
  const chapters = textChapters.safeParse(stored.chapters)
  const length = stored.length
  if (stored.format !== undefined) {
    throw new LocalMetaFormatError(
      `本地书元数据声明了 format=${describe(stored.format)} 但缺 schemaVersion，不能按 TXT 读: ${bookKey}`,
    )
  }
  if (
    typeof stored.title !== 'string' ||
    typeof stored.originalName !== 'string' ||
    typeof stored.importedAt !== 'number' ||
    !Number.isFinite(stored.importedAt) ||
    typeof stored.encoding !== 'string' ||
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !chapters.success ||
    chapters.data.some(
      (span, i, all) => span.start > span.end + 1 || span.end > length || span.start < (all[i - 1]?.end ?? 0),
    )
  ) {
    throw new LocalMetaFormatError(`本地书 TXT 元数据缺必填格: ${bookKey}`)
  }
  return {
    format: 'txt',
    title: stored.title,
    originalName: stored.originalName,
    importedAt: stored.importedAt,
    encoding: stored.encoding,
    // 旧版相邻标题会写出 start = end + 1，按原读法还原为空章。
    chapters: chapters.data.map((span) => (span.start > span.end ? { ...span, start: span.end } : span)),
    length,
    warnings: [],
  }
}

/**
 * 读取 EPUB 副本的元数据。有导入记录时按当前规则生成告警，否则保留旧副本中已有的告警。结果不回写磁盘。
 * 文档索引、阅读序列与导航的结构由导入层校验，这里只检查容器是否存在。
 */
function epubMetaOf(stored: Record<string, unknown>, bookKey: string): LocalEpubMeta {
  const chapters = epubChapters.safeParse(stored.chapters)
  const author = stored.author
  if (
    typeof stored.title !== 'string' ||
    typeof stored.originalName !== 'string' ||
    typeof stored.importedAt !== 'number' ||
    !Number.isFinite(stored.importedAt) ||
    (author !== null && typeof author !== 'string') ||
    !chapters.success ||
    chapters.data.some((c, i) => c.index !== i) ||
    recordOf(stored.documents) === null ||
    recordOf(stored.resources) === null ||
    !isUnknownArray(stored.navigation)
  ) {
    throw new LocalMetaFormatError(`本地书 EPUB 元数据缺必填格: ${bookKey}`)
  }
  if (stored.findings !== undefined && !isUnknownArray(stored.findings)) {
    throw new LocalMetaFormatError(`本地书 EPUB 元数据的 findings 不是数组: ${bookKey}`)
  }
  if (stored.warnings !== undefined && !isUnknownArray(stored.warnings)) {
    throw new LocalMetaFormatError(`本地书 EPUB 元数据的 warnings 不是数组: ${bookKey}`)
  }
  const findings = stored.findings as FindingEntry[] | undefined
  const legacy = stored.warnings as LocalImportWarning[] | undefined
  return {
    format: 'epub',
    title: stored.title,
    author,
    originalName: stored.originalName,
    importedAt: stored.importedAt,
    chapters: chapters.data,
    documents: recordOf(stored.documents) as Record<string, EpubDocumentRef>,
    resources: recordOf(stored.resources) as Record<string, EpubResourceRef>,
    navigation: stored.navigation as NavigationItem[],
    // 事实清单赢过投影：投影是同一份事实的旧读面写法；两者都缺 = 干净书（不是损坏）
    warnings: findings === undefined ? (legacy ?? []) : warningListOf(findings),
  }
}

/** JSON.parse 的产物按对象读：`typeof === 'object'` 不够，数组与 null 也要排除。 */
function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** `Array.isArray` 在 lib 里只收窄成 `any[]`；换成 `unknown[]` 的类型谓词，边界判形只做一次。 */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

/** 错误信息里的版本读数：字符串加引号、其余原样（`undefined` 与数字要一眼分开）。 */
function describe(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}
