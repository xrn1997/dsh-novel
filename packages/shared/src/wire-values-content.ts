/** 本地图文面：书身份、内容树、目录与导入回执。 */
import type { ChapterEntry } from './wire-values-search.js'
import type { ShelfBook } from './wire-values-shelf.js'

/** 跨源书身份：规范化书名 + 作者。弱身份（占位作者/空书名）`key = null`，退回条目身份、不跨源合并。 */
export interface BookIdentity {
  key: string | null
  title: string
  author: string
  schemaVersion: number
}

// ── 本地图文面（身份锚在保留源 id LOCAL_SOURCE_ID）──────────────────────
// 图文正文、目录导航与导入回执的唯一跨半形状：Node 半导入/读取与浏览器半阅读器/书架消费同一份。

/** 图文树元素白名单（唯一字面量来源）：原书 b/i 与结构容器在导入期已规范为 strong/em/div；认不出的标签在导入期拒或降级，这里不兜底。 */
export type ContentTag =
  | 'p'
  | 'div'
  | 'span'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'strong'
  | 'em'
  | 'ul'
  | 'ol'
  | 'li'
  | 'blockquote'
  | 'details'
  | 'summary'
  | 'pre'
  | 'code'
  | 'sup'
  | 'sub'
  | 'table'
  | 'caption'
  | 'thead'
  | 'tbody'
  | 'tfoot'
  | 'tr'
  | 'th'
  | 'td'

/** 阅读目标：主序列章（章号 + 可空锚点）或补充文档（文档 ID + 可空锚点）。分两支而非「章号文档 ID 都可空」——
 *  补充文档不在阅读流、不计章数，合成一支会让「书里第几章」到处可空。锚点 null = 整个目标。 */
export type ReadingTarget =
  | { kind: 'chapter'; index: number; anchorId: string | null }
  | { kind: 'supplement'; documentId: string; anchorId: string | null }

/** 补充文档目标（supplement 分支）：注释面板与阅读场景共用；主序列目标在类型上进不来。 */
export type SupplementTarget = Extract<ReadingTarget, { kind: 'supplement' }>

/** 图文节点：六类，带稳定节点 ID 的是白名单元素、图片、链接、换行与分隔线。不携带任意属性字典——只按种类保留
 *  明确字段（start 只对 ol、value 只对 li、rowSpan/colSpan 只对单元格，其余 null）。不设通用 attributes 袋是安全
 *  边界：原书未净化属性上 wire 就有被展开进 DOM 的机会。`id` 是导入期生成的 opaque 稳定串，不是原书 ID。
 */
/** 内部链接角色（normal / noteref / backlink）。刻意具名而不埋字面量：铸造方按 `epub:type` 判、消费方阅读会话与
 *  视图都要引；两处各抄一份，加角色就只改到一边。 */
export type LinkRole = 'normal' | 'noteref' | 'backlink'

export type ContentNode =
  | { kind: 'text'; text: string }
  | {
      kind: 'element'
      id: string
      tag: ContentTag
      /** 仅保留 details 的初始展开标志，交互状态由阅读器管理。 */
      open?: true
      children: ContentNode[]
      rowSpan: number | null
      colSpan: number | null
      start: number | null
      value: number | null
    }
  | { kind: 'image'; id: string; resourceId: string; alt: string; width: number; height: number }
  | {
      kind: 'link'
      id: string
      target: ReadingTarget
      role: LinkRole
      children: ContentNode[]
    }
  | { kind: 'break'; id: string }
  | { kind: 'rule'; id: string }

/** PDF 一页对应一章。阅读时只暴露页图的资源标识和占位尺寸。 */
export interface PdfPage {
  resourceId: string
  width: number
  height: number
}

/** 章节正文：文字面可带 PDF 原页，空文字层仍可读原版。图文面是导入期规范化后的树。
 *  rich 不另存文字——第二份文本会与树分叉（导出/AI/阅读器读到不同正文）。 */
export type ChapterContent =
  | { kind: 'text'; text: string; pdfPage?: PdfPage }
  | { kind: 'rich'; documentId: string; nodes: ContentNode[]; titleInBody?: true }

/** 目录条目：`target` 为 null 只用于有子节点的分组标题（如只有卷名）。叶条目指向「阅读单元 + 文档内锚点」；
 *  同一 XHTML 的多个锚点是各自跳转的条目，不复制成多章。 */
export interface NavigationItem {
  id: string
  label: string
  target: ReadingTarget | null
  children: NavigationItem[]
}

/** 本地副本能提供的正文。PDF 文字覆盖从页索引统计，单页能否朗读仍以实际正文为准。 */
export type LocalReading =
  | { format: 'txt'; content: 'text' }
  | { format: Exclude<LocalBookFormat, 'txt' | 'pdf'>; content: 'rich' }
  | { format: 'pdf'; content: 'pages'; textLayer: 'all' | 'some' | 'none' }

/** 目录读面两列表：`chapters` 是线性阅读序列（进度/逐章 API/导出范围按它），`items` 是展示树；两者不一一对应——
 *  界面与导入说明都不得宣称叶条数 = 章数。 */
export interface BookNavigation {
  chapters: ChapterEntry[]
  items: NavigationItem[]
  /** 在线源和旧响应没有这一格，沿用小说阅读偏好。 */
  local?: LocalReading
}

/** 线性目录 → 平面导航树（唯一实现）：无原生目录的书（本地 TXT、在线源）逐章一叶、无分组；`id` 是稳定 opaque 串
 *  （`t<章号>`），客户端只当列表 key。EPUB 不走这里（树在导入期建好并持久化）。 */
export function planarNavigation(chapters: ChapterEntry[]): NavigationItem[] {
  return chapters.map((c, i) => ({
    id: `t${i}`,
    label: c.name,
    target: { kind: 'chapter', index: i, anchorId: null },
    children: [],
  }))
}

/** 导入告警：`resource` 是书内逻辑名（离书即无意义），不含主机绝对路径与磁盘布局 */
export interface LocalImportWarning {
  code: string
  message: string
  resource: string | null
}

/** 文件选择器与服务端的文本扩展名提示共用这份表。容器仍以实际文件内容为准。 */
export const LOCAL_BOOK_EXTENSIONS = {
  txt: ['.txt'],
  epub: ['.epub'],
  pdf: ['.pdf'],
  markdown: ['.md', '.markdown'],
  html: ['.html', '.htm', '.xhtml'],
  docx: ['.docx'],
} as const
export type LocalBookFormat = keyof typeof LOCAL_BOOK_EXTENSIONS

/** 同一份 PDF 页索引驱动目录、下载面板与流式 TXT 的首包前校验。区间为 1 基含端。 */
export function pdfTextLayer(
  chapters: readonly ChapterEntry[],
  from = 1,
  to = chapters.length,
): 'all' | 'some' | 'none' {
  let text = false
  let scan = false
  for (let i = from - 1; i < to; i++) {
    if (chapters[i]?.pdfHasText === false) scan = true
    else text = true
    if (scan && text) return 'some'
  }
  return text ? 'all' : 'none'
}

/** 本地导入回执：`ShelfBook` + 章数/格式/编码/告警。没有整本字符编码的格式返回 null。 */
export type LocalImportResponse = ShelfBook & {
  chapterCount: number
  format: LocalBookFormat
  encoding: string | null
  warnings: LocalImportWarning[]
}
