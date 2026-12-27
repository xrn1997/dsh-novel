import type { Element } from 'domhandler'
import { attrOf, decodeEpubXml, type XmlBudget } from '@dsh-novel/epub/xml.js'
import type { EpubArchiveReader } from './archive.js'
import type { FindingEntry } from './findings.js'

/** OCF 的 mimetype 条目取值：本层的身份判据（不导出——归档层按 ZIP 魔数分流，不认这串）。 */
export const EPUB_MIMETYPE_VALUE = 'application/epub+zip'

export const MIMETYPE_ENTRY = 'mimetype'

export const CONTAINER_PATH = 'META-INF/container.xml'
export const ENCRYPTION_PATH = 'META-INF/encryption.xml'
export const OPF_MEDIA_TYPE = 'application/oebps-package+xml'
export const NCX_MEDIA_TYPE = 'application/x-dtbncx+xml'
/** 认得的正文媒体类型（唯一一项）：spine 或引用指到别的类型就不是可读正文（正文层共用这一份） */
export const XHTML_MEDIA_TYPE = 'application/xhtml+xml'

/** 告警码（稳定标识，导入期原样落进元数据、进书后经「导入说明」重看）：用户看到的是 message，程序按 code 分流 */
export const WARN_NAV_SYNTHESIZED = 'epub-navigation-synthesized'
/** 逐文档声明层面就能判定的两种「这一份读不出/排不动」：痕的稳定标识（编排层按它降级） */
export const WARN_FIXED_LAYOUT_DOC = 'epub-fixed-layout-document'
export const WARN_SCRIPTED_DOC = 'epub-scripted-document'
/** `linear` 写歪（规范只有 yes/no）：这一条照读，只把声明形态记一笔——它不是「被剪」 */
export const WARN_SPINE_LINEAR_VARIANT = 'epub-spine-linear-variant'
export const WARN_NAV_DEGRADED = 'epub-navigation-degraded'
export const WARN_NAV_UNORDERED = 'epub-navigation-unordered-list'
export const WARN_ENCRYPTED = 'epub-encrypted-resource'

/** manifest 里的一条：id 是包内身份，path 已相对 OPF 目录解成书内逻辑名 */
export interface EpubManifestItem {
  readonly id: string
  readonly path: string
  readonly mediaType: string
  /** manifest properties（空格分隔），例如 `nav` / `cover-image` / `scripted` */
  readonly properties: readonly string[]
}

/** spine 里的一条：`linear: false` 的是补充文档（不接进阅读流），但同属 spine 声明 */
export interface EpubSpineItem {
  readonly idref: string
  readonly path: string
  readonly linear: boolean
  /** itemref 上的 properties（空格分隔）：`rendition:layout-pre-paginated` 这类逐文档声明（同 manifest 项的那一栏） */
  readonly properties: readonly string[]
}

/** 书内目标：路径（归档根起算的逻辑名）+ 可空片段。锚点绑定之前，这就是目标的全部信息 */
export interface EpubHref {
  readonly path: string
  readonly fragment: string | null
}

/** 目录树节点：`target` 为 null 只用于分组标题（有子节点的卷/部） */
export interface EpubNavItem {
  readonly label: string
  readonly target: EpubHref | null
  readonly children: readonly EpubNavItem[]
}

/** 目录的来源：nav 文档 / NCX / 按 spine 合成（降级时另有告警说明） */
export type EpubNavigationSource = 'nav' | 'ncx' | 'spine'

/**
 * 一份读完的 EPUB 包结构。`spine` 是**主序列**（`spineItems` 里 linear 项的 path），`spineItems` 保留下来
 * 的声明（含 linear="no" 的补充文档，指不到文档或不是 XHTML 的已剪）——「派生」与「保留下来的声明」，不是两份真相。
 * `encryptedPaths` 是内容加密清单里的全部目标：spine 里的在本层直接拒整本，**其余带出去**——正文层要用到被加密的
 * 图片时，原因必须是「被加密（本插件不解密）」，而不是按混淆字节说成「图片损坏」。
 * `findings` 是本层交出的事实清单（半径与严重度已标好，后果由编排层决定）；code 取值见 `WARN_*` 常量。
 */
export interface EpubPackage {
  readonly title: string | null
  readonly author: string | null
  readonly manifest: ReadonlyMap<string, EpubManifestItem>
  /** 路径 → manifest 项（同一路径被两个 id 声明时只认**先声明**的那一条）：编排层与页级查询共用这一份。 */
  readonly manifestByPath: ReadonlyMap<string, EpubManifestItem>
  /** 归档里实际存在的条目名：manifest 写得出路径不等于归档里真有那份文件。 */
  readonly archiveNames: ReadonlySet<string>
  readonly spine: readonly string[]
  readonly spineItems: readonly EpubSpineItem[]
  /** 声明形态决定读不出的主序列文档（见 `assertSupported`）：编排层把它们落成空页 */
  readonly unreadableSpineDocs: ReadonlySet<string>
  readonly navigation: readonly EpubNavItem[]
  readonly navigationSource: EpubNavigationSource
  /** 封面候选（manifest 项，按优先级排）：EPUB3 的 `cover-image` 在前，EPUB2 的 `meta name=cover` 在后 */
  readonly coverCandidates: readonly EpubManifestItem[]
  /** 内容加密清单里的书内路径（只有 spine 之外的会走到这里：spine 的加密文档在本层就拒了） */
  readonly encryptedPaths: ReadonlySet<string>
  readonly findings: readonly FindingEntry[]
}

/**
 * media-type 归一的**唯一实现**：小写 + 去掉参数（`; charset=utf-8`）。为什么不能在比对处各写一份字面比较：
 * RFC 2046 的 media type 不区分大小写、参数不改变资源种类，声明写全的书（`Application/XHTML+XML`）按字面
 * 比对会被整本拒掉——那是把「书写者的写法」当成「书不可读」。归一发生在**读 manifest/容器的边界**，下游拿到
 * 的就是归一值，比对只需一次相等判定。代价：报错文案显示归一值，不是 OPF 原样声明（种类判定不受影响）。
 */
export function normalizeMediaType(declared: string): string {
  const semicolon = declared.indexOf(';')
  const head = semicolon < 0 ? declared : declared.slice(0, semicolon)
  return head.trim().toLowerCase()
}

/** 元素的 `media-type` 属性归一值；属性缺失按 null（报错文案要能说「缺 media-type」） */
export function mediaTypeOf(el: Element): string | null {
  const declared = attrOf(el, 'media-type')
  return declared === null ? null : normalizeMediaType(declared)
}

/** 一份 manifest 项能否作为可读 XHTML：路径缺席与媒体类型不是 XHTML 是两种拒绝理由，
 *  parseSpine（声明级剪除）与 import.enqueue（引用级剪除）共用这一条判据。 */
export type XhtmlRejection = 'missing-from-archive' | 'not-xhtml'

/** 媒体类型这一问的**窄判据**：只看类型，不看归档名册。`xhtmlRejectionOf` 是合判，两种拒绝理由按
 *  「路径缺席 → 类型不符」排先后，一次回答「收不收」；需要把两种理由**分开点名**的调用点（绑定期
 *  的引用告警要按自己的分支次序说一句）用这个窄判据——别在调用点重抄 `mediaType` 比较式。 */
export function isXhtmlMediaType(item: EpubManifestItem): boolean {
  return item.mediaType === XHTML_MEDIA_TYPE
}

export function xhtmlRejectionOf(item: EpubManifestItem, names: ReadonlySet<string>): XhtmlRejection | null {
  if (!names.has(item.path)) return 'missing-from-archive'
  if (!isXhtmlMediaType(item)) return 'not-xhtml'
  return null
}

/** 文档基础名（不含扩展名）：没有更好的真实标题时用它（合成目录条目名、无 title 文档章名）——不编造也不留空。正文层也用它兜底，故导出。 */
export function epubBaseName(path: string): string {
  const slash = path.lastIndexOf('/')
  const name = slash < 0 ? path : path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/** 读一份包文档的字节并解码：解码失败按预算的主语说话（包文档读不出＝整本拒）。 */
export async function readXmlText(
  archive: EpubArchiveReader,
  name: string,
  xmlBytes: number,
  budget: XmlBudget,
): Promise<string> {
  const bytes = await archive.read(name, xmlBytes)
  return decodeEpubXml(bytes, budget)
}
