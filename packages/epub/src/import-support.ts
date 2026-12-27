import { promises as fs } from 'node:fs'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'
import type { ChapterContent, ContentNode, NavigationItem } from '@dsh-novel/shared/wire.js'
import { EpubHrefError, rejectBook } from '@dsh-novel/epub/errors.js'
import type { FindingEntry } from './findings.js'
import { resolveEpubHref, type EpubHref, type EpubNavItem } from '@dsh-novel/epub/package.js'

/** 大章仅在顶层数组的组间加 JSON 空白，旧版仍可整份解析。字符串里的换行由 JSON.stringify 转义。
 *  约八千段的图文章直接 JSON.parse 会阻塞主线程，分组后每次只解几百个顶层节点。 */
const GROUP_SIZE = 512
const documentStart = (id: string) => `{"kind":"rich","documentId":${JSON.stringify(id)},"nodes":[\n`

export function encodeEpubDocument(content: Extract<ChapterContent, { kind: 'rich' }>): string {
  const { documentId, nodes } = content
  if (nodes.length < 4 * GROUP_SIZE || content.titleInBody !== undefined) return JSON.stringify(content)
  const groups: string[] = []
  for (let i = 0; i < nodes.length; i += GROUP_SIZE) {
    groups.push(JSON.stringify(nodes.slice(i, i + GROUP_SIZE)).slice(1, -1))
  }
  return documentStart(documentId) + groups.join(',\n') + '\n]}'
}

export async function decodeEpubDocument(raw: string, documentId: string): Promise<ChapterContent> {
  const start = documentStart(documentId)
  if (raw.startsWith(start) && raw.endsWith('\n]}')) {
    const nodes: ContentNode[] = []
    try {
      for (const group of raw.slice(start.length, -3).split(',\n')) {
        const batch = JSON.parse('[' + group + ']') as ContentNode[]
        if (!batch.length) throw new SyntaxError('空分组')
        for (const node of batch) nodes.push(node)
        await setImmediate()
      }
      return { kind: 'rich', documentId, nodes }
    } catch (error) {
      // 外部重新排版的合法 JSON 可能恰好也有换行，回到完整解析保留原有读法和损坏错误。
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  return JSON.parse(raw) as ChapterContent
}

const UNFOLLOWABLE_SCHEMES: ReadonlySet<string> = new Set([
  'javascript',
  'vbscript',
  'data',
  'file',
  'about',
  'chrome',
  'blob',
])

export interface EpubChapterRef {
  readonly index: number
  readonly documentId: string
  /** 章名（文档 title；缺则取文档基础名）——目录不覆盖时的章名来源 */
  readonly label: string
}

export interface EpubDocumentRef {
  readonly id: string
  readonly file: string
  /** 在阅读序列里的章号（被剪的条目不占号，读不出正文的页照旧占号）；补充文档为 null */
  readonly index: number | null
  readonly label: string
  /** 文档在原书里的逻辑名（书内位置，离书即无意义）：排障与告警点名用，不是磁盘路径 */
  readonly path: string
}

/** 一份落盘资源：类型/尺寸是**验证结果**（不是 manifest 声明），扩展名只从这里取 */
export interface EpubResourceRef {
  readonly id: string
  readonly file: string
  readonly mediaType: string
  readonly bytes: number
  /** 光栅图的**显示**宽高（EXIF 旋转已折算）；SVG 缺少固有尺寸时为 null */
  readonly width: number | null
  readonly height: number | null
}

/** 导入结果（服务层据此发布目录、写元数据、入架） */
export interface EpubImportData {
  readonly title: string | null
  readonly author: string | null
  /** 阅读序列（按 spine 主序列；`index` 即章号）：章数只认它 */
  readonly chapters: readonly EpubChapterRef[]
  readonly items: readonly NavigationItem[]
  readonly documents: Readonly<Record<string, EpubDocumentRef>>
  readonly resources: Readonly<Record<string, EpubResourceRef>>
  /** 封面资源 ID；无封面是 null（无封面不是失败） */
  readonly coverResourceId: string | null
  /** 导入过程记下的**事实**清单（半径、处数与例子都在里面）：语言与呈现归读面投影（`findings.warningListOf`），
   *  落盘的是事实，投影随时可重做。 */
  readonly findings: readonly FindingEntry[]
}

/** 导入期唯一 ID 铸造器：四个命名空间各一条序列（`d`文档 / `n`节点 / `a`锚点 / `r`资源） */
export class IdMinter {
  // 计数器名字带 `n` 前缀：类字段会遮蔽同名原型方法，叫 `doc` 会把方法顶掉
  private nDoc = 0
  private nNode = 0
  private nAnchor = 0
  private nRes = 0

  document(): string {
    return `d${this.nDoc++}`
  }
  node(): string {
    return `n${this.nNode++}`
  }
  anchor(): string {
    return `a${this.nAnchor++}`
  }
  resource(): string {
    return `r${this.nRes++}`
  }
}

/** 第一遍的每份文档：身份、锚点映射，以及转换期要用的图片绑定 */
export interface ScannedDocument {
  readonly id: string
  readonly path: string
  readonly index: number | null
  readonly label: string
  readonly anchors: ReadonlyMap<string, string>
  /** 随被剥离的子树（内联 SVG、活动内容）一起消失的锚点名：目标绑定期据此降级（口径见头注②） */
  readonly strippedAnchors: ReadonlySet<string>
  /** 挂在 body 上的 id：等价于「该文档 + 无片段」，绑定期不降级也不告警（见 `XhtmlScan`） */
  readonly documentAnchor: string | null
  /** 同名锚点撞在多处的那些名字：只用来留痕（承载者是文档序第一个） */
  readonly duplicates: readonly string[]
  /** 这一份文档的正文读不读得出（解码 / 结构 / DOM 预算，或包层声明它排不动）。`false` 时锚点表无从建立：
   *  绑定期不许把「我们没读出来」当成「这个名字不存在」（见 `lookupAnchor`）。 */
  readonly readable: boolean
  readonly links: readonly string[]
  readonly images: readonly string[]
}

// ── 走文档树的小工具（标题与正文各读一次文档，DOM 用完即弃）───────────────────────

/** 图片绑定的键：同一个 src 在不同文档里解释结果不同（`../` 的基准是文档目录），所以按文档分键 */
export function imageKey(docPath: string, src: string): string {
  return `${docPath}\u0000${src}`
}

/**
 * 原始 href 的四分类——**不可跟随**（活动/本机 scheme、空 href）与**书外**（外站）不是一回事，告警文案要分开说。
 * 书内相对引用交给 `resolveEpubHref`；它解不开（越出书根、NUL、反斜杠、坏百分号）时抛 `EpubHrefError`——
 * 一条引用解不开说的是**这一处**，交回 `unresolvable` 由引用方按半径落，原因原样带出去。
 */
export type HrefClass =
  | { readonly kind: 'internal'; readonly href: EpubHref }
  | { readonly kind: 'external' }
  | { readonly kind: 'unfollowable'; readonly label: string }
  | { readonly kind: 'unresolvable'; readonly reason: string }

export function classifyHref(href: string, from: string): HrefClass {
  const trimmed = href.trim()
  if (trimmed === '') return { kind: 'unfollowable', label: '空 href' }
  if (trimmed.startsWith('//')) return { kind: 'external' }
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(trimmed)
  if (scheme !== null) {
    const name = scheme[1]
    if (name === undefined) return { kind: 'unresolvable', reason: `认不出链接的 scheme（段 ${shortLabel(trimmed)}）` }
    const lowered = name.toLowerCase()
    return UNFOLLOWABLE_SCHEMES.has(lowered) ? { kind: 'unfollowable', label: `${lowered}:` } : { kind: 'external' }
  }
  try {
    return { kind: 'internal', href: resolveEpubHref(from, trimmed) }
  } catch (e) {
    if (e instanceof EpubHrefError) return { kind: 'unresolvable', reason: e.message }
    throw e
  }
}

/** 告警细节里的短标签：整条 href 可能很长，截断（细节只是给人看的例子） */
export function shortLabel(href: string): string {
  const trimmed = href.trim()
  return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed
}

/** 导航树的全部叶子/父级目标（含只有分组标题的 null 不参与） */
export function navTargets(items: readonly EpubNavItem[]): EpubHref[] {
  const out: EpubHref[] = []
  for (const item of items) {
    if (item.target !== null) out.push(item.target)
    out.push(...navTargets(item.children))
  }
  return out
}

/**
 * 写进 outputDir（相对路径只由 opaque ID 拼出来）：父目录按需建，调用方决定发布与清理。
 * 裸 fs 错误必须在这里换成 `EpubImportError`：它的 message 带**主机绝对路径**，既是异常类逃逸（会被漏成 500），
 * 也泄露主机目录布局。报错只给书内逻辑名与系统错误码。
 */
export async function writeInto(outputDir: string, relPath: string, data: Buffer): Promise<void> {
  const target = path.join(outputDir, relPath)
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, data)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    rejectBook(`写不出导入产物 ${relPath}（${code ?? '写盘失败'}）：请检查输出目录是否可写`)
  }
}
