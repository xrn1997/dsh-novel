import type { Element } from 'domhandler'
import type { ChapterContent, ContentNode, NavigationItem, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { DEFAULT_EPUB_LIMITS, openEpubArchive, type EpubArchive, type EpubLimits } from './archive.js'
import {
  containerNode,
  convertXhtml,
  documentTitle,
  scanXhtml,
  EMPTY_SVG_ONLY_ACTION,
  WARN_EMPTY_DOC,
  type ConvertedXhtml,
  type SvgOnlyPage,
  type XhtmlScan,
} from './documents.js'
import { FindingLog, WARN_ITEM_PRUNED, type FindingEntry } from './findings.js'
import { EpubDocumentError, EpubResourceError, rejectBook } from './errors.js'
import {
  epubBaseName,
  isXhtmlMediaType,
  readEpubPackage,
  xhtmlRejectionOf,
  type EpubHref,
  type EpubNavItem,
} from './package.js'
import { soleRasterHref, SVG_MEDIA_TYPE, validateImage } from './resources.js'
import { decodeEpubXml, parseXml, xmlBudget, type XmlBudget, type XmlLimits } from './xml.js'
import { IdMinter, classifyHref, imageKey, navTargets, shortLabel, writeInto } from './import-support.js'
import type {
  EpubChapterRef,
  EpubDocumentRef,
  EpubImportData,
  EpubResourceRef,
  RegisteredResource,
  ScannedDocument,
} from './import-support.js'

export * from './import-support.js'

/**
 * 导入编排：把一份 EPUB 字节变成「只有规范化文档与已验证资源」的指定目录 + 一份索引（`EpubImportData`）。
 *
 * 本层**只写 `outputDir`**：不发布、不写元数据、不认识书架与 HTTP（发布、提交标记与清理是服务层的事）。
 * 它独占两件事：① **opaque ID 的铸造**（`d0`/`n12`/`a3`/`r7`）——原书 id、文件名、磁盘布局都不进 wire 与路径；
 * ② **两遍走**（分工理由见 `documents.ts` 头注）：第一遍顺主序列 + 导航 + 书内链接收全文档（已访问集合终止环路），
 * 建齐文档 ID、锚点映射与图片引用；第二遍逐份解析 → 转换 → 写盘 → 释放，不把整本 DOM 常驻内存。
 * 图片在两遍之间**预取并验证完**（转换是同步遍历，读盘不能藏在里面）；代价是每份文档读两遍，
 * 归档的累计解压预算按读入量计，512 MiB 对一部书仍宽裕。
 *
 * 三条口径：
 * ① **章按 spine 主序列**，补充文档（脚注/附录）可打开但不计章；只有导航或链接指到的补充文档才解析。
 * ② **后果按半径表导出**（唯一主人在 `findings.ts` 的 `FINDING_RADII`，本层只执行）：一份文档读不出→留空页，
 *   一条声明或引用读不出→剪那一条，一处元素读不出→该处不留，每格留痕。**整本拒只有一条路**：
 *   `errors.rejectBook`，只留给书级事实（`ADR-0061`）。锚点找不到不是坏书，是**那一条引用**降级
 *   （导航降级到该文档、内链降级成纯文本，各留 `epub-degraded-anchor`）；body 上的文档级锚点等价于「无片段」。
 * ③ **被剥除的活动内容只记痕**；一处可见图形读不出也只去掉那一处，整页只有内联 SVG 又落不下时该页是空的
 *   （理由见 `documents.ts` 头注③）。同一份文档在扫描/转换/资源期读不出，落法都一样：章号不动、目录照有名、痕点名原因。
 */

/** 不可跟随 scheme：这些 href 不是「外站链接」而是活动/本机资源引用，同样只留文字 */
const WARN_UNFOLLOWABLE = 'epub-link-not-followable'
const WARN_EXTERNAL_LINK = 'epub-external-link'
/** 目标锚点不可达（随被剥离的内容一起消失，或从未存在过）：导航降级到文档开头、内链降级成纯文本 */
const WARN_DEGRADED_ANCHOR = 'epub-degraded-anchor'
/** 同一份文档里同名锚点出现多处：承载者取文档序第一个，另一处照旧读得出——只留痕，不拒书 */
const WARN_DUP_ANCHOR = 'epub-duplicate-anchor'
/** 一张资源图读不出来：那一处不留（alt 文字与锚点位置照留），告警点名这张资源与精确原因 */
const WARN_IMAGE_DROPPED = 'epub-image-dropped'
/** 整页只有一棵内联 SVG 的图形页（EPUB3 推荐的封面写法）：按其内唯一一张书内图导成一图章节 */
const WARN_SVG_IMAGE_PAGE = 'epub-svg-image-page'

/**
 * 降级告警的四种动作文案：同码不同动作各成一条（导航降级与内链降级是两件不同的事）——
 * 「随被剥离的内容一起消失」指我们剥掉了承载它的内容，「在文档里不存在」指书本身指错了名字。
 */
const DEGRADED_NAV = '导航目标锚点随被剥离的内容（内联 SVG 等）一起消失，已降级到该文档开头'
const DEGRADED_LINK = '正文链接的目标锚点随被剥离的内容（内联 SVG 等）一起消失，已降级成纯文本'
const MISSING_NAV = '导航目标锚点在文档里不存在，已落到该文档开头'
const MISSING_LINK = '正文链接的目标锚点在文档里不存在，已降级成纯文本'

/** 主序列阅读单元：`index` 就是章号（补充文档不在这个表里） */
/** 读一份 EPUB、把规范化文档与资源写进 `outputDir`，返回索引。所有失败都是 `EpubImportError` 且点名书内位置。
 *  `limits` 是覆盖式的（与归档层同口径）：测试按需缩小某一项预算。 */
export async function importEpub(
  bytes: Buffer,
  outputDir: string,
  limits: Partial<EpubLimits> = {},
): Promise<EpubImportData> {
  const archive = await openEpubArchive(bytes, limits)
  try {
    return await orchestrate(archive, outputDir, limits)
  } finally {
    // 失败时归档自己已关（archive.ts 口径③），这里是两条路径共用的收尾；关闭是幂等的
    archive.close()
  }
}

async function orchestrate(
  archive: EpubArchive,
  outputDir: string,
  limits: Partial<EpubLimits>,
): Promise<EpubImportData> {
  const budget: EpubLimits = { ...DEFAULT_EPUB_LIMITS, ...limits }
  const domLimits: XmlLimits = { depth: budget.xmlDepth, nodes: budget.xmlNodes }
  const pkg = await readEpubPackage(archive, limits)
  const ids = new IdMinter()
  const warnings = new FindingLog()
  /** 低层交回的事实清单入池：处数照加、例子各留前三（本层是唯一持有可变账本的地方） */
  const merge = (list: readonly FindingEntry[]): void => {
    for (const entry of list) warnings.addEntry(entry)
  }
  // 包层交出的事实先入池（它自带半径，编排层不重述包层的码）
  merge(pkg.findings)

  /** 一份正文文档的预算：`what` 就是它的书内逻辑名，主语声明成 content —— 这一份读不出归这一页 */
  const contentBudget = (docPath: string): XmlBudget => xmlBudget(docPath, domLimits, 'content')

  /** 读一份**内容文档**：解码、静态闸门、解析与 DOM 预算全按预算声明的主语失败（`EpubDocumentError`），
   *  扫描期与转换期撞上的读不出是同一格后果；归档层连字节都取不出仍抛书级（`archive.ts` 口径）。 */
  const readXhtml = async (docPath: string, docBudget: XmlBudget): Promise<Element> =>
    parseXml(decodeEpubXml(await archive.read(docPath, budget.xmlBytes), docBudget), docBudget)

  // 路径索引与归档名册由包层一次给出：同一路径两个 id 时先声明者胜（package.ts 的 parseSpine 同一条判据）。
  const manifestByPath = pkg.manifestByPath
  const archiveNames = pkg.archiveNames

  // ── 第一遍：文档集合、锚点映射、链接与图片清点 ──────────────────────────────
  const docs = new Map<string, ScannedDocument>()
  const queue: string[] = []
  /** 收一份读不出的文档（空页）：锚点表无从建立，供绑定期区分「没这个锚点」与「这份没读出来」 */
  const enqueueBlank = (docPath: string, index: number | null): true => {
    docs.set(docPath, {
      id: ids.document(),
      path: docPath,
      index,
      label: epubBaseName(docPath),
      readable: false,
      anchors: new Map(),
      strippedAnchors: new Set(),
      documentAnchor: null,
      duplicates: [],
      links: [],
      images: [],
    })
    queue.push(docPath)
    return true
  }

  /**
   * 把一份**已确定可以收**的文档收进阅读面：读数、建锚点表、入队。这里**不判断**「引用能不能落到可读的
   * XHTML」——主序列已由 `parseSpine` 判过，导航与正文链接走 `enqueue` 各自按引用级半径处理；读不出正文的页照样进序列。
   */
  const collect = async (docPath: string, index: number | null): Promise<void> => {
    if (docs.has(docPath)) return
    // 包层声明「这一份读不出」（scripted）：痕已由包层记过，这里连解析都不做——解析会把锚点表建在树上不存在的节点上。
    if (pkg.unreadableSpineDocs.has(docPath)) {
      enqueueBlank(docPath, index)
      return
    }
    let root: Element
    let scan: XhtmlScan
    let title: string | null
    const budgetOfDoc = contentBudget(docPath)
    try {
      root = await readXhtml(docPath, budgetOfDoc)
      title = documentTitle(root, budgetOfDoc)
      scan = scanXhtml(root, budgetOfDoc, () => ids.anchor())
    } catch (e) {
      // 这一份解不开（声明与内容不符、不良构 XML、超 DOM 预算）是一页读不出的正文，不是一本书读不出：留空页并点名。
      if (!(e instanceof EpubDocumentError)) throw e
      warnings.add('blankDocument', WARN_EMPTY_DOC, docPath, e.message)
      enqueueBlank(docPath, index)
      return
    }
    docs.set(docPath, {
      id: ids.document(),
      path: docPath,
      index,
      readable: true,
      label: title ?? epubBaseName(docPath),
      anchors: scan.anchors,
      strippedAnchors: scan.strippedAnchors,
      documentAnchor: scan.documentAnchor,
      duplicates: scan.duplicates,
      links: scan.links,
      images: scan.images,
    })
    // 撞名留痕在编排层：扫描只交事实（哪些名字撞过），后果（记什么、报多重）在这里定
    for (const dupName of scan.duplicates) {
      warnings.add(
        'elementNoted',
        WARN_DUP_ANCHOR,
        docPath,
        '文档里有同名锚点，绑定取文档序第一个（另一处照样作为正文读出来）',
        dupName,
      )
    }
    queue.push(docPath)
  }

  /**
   * 能不能把这条**引用**指到的文档收进阅读面：收进来返回 `true`。指不到可读 XHTML 文档时返回 `false` 而不抛错——
   * **坏在哪一层由引用方按自己的半径负责**（导航剪那一条、正文内链取消可点击性），调用点各自留痕，这里不记 Finding。
   * 主序列不走这里：包层已判过，`collect` 直接收。
   */
  const enqueue = async (docPath: string, index: number | null): Promise<boolean> => {
    if (docs.has(docPath)) return true
    const item = manifestByPath.get(docPath)
    // 缺失与媒体类型不是 XHTML 用包层同一条判据；这是「这一条引用指不到可读文档」，由引用方剪那一条。
    if (item === undefined || xhtmlRejectionOf(item, archiveNames) !== null) return false
    await collect(docPath, index)
    return true
  }

  // 主序列（spine 的 linear 项）按顺序拿章号：文档 ID 的铸造顺序就是阅读顺序。`pkg.spine` 是**已接纳**的声明
  // （剪除与压缩已由 `parseSpine` 做完）；收不出正文的页照样占号，章号数的是阅读单元。
  let unit = 0
  for (const docPath of pkg.spine) {
    await collect(docPath, unit)
    unit += 1
  }
  // 导航指到的文档也算可达（目录要能跳到它，比如不在 spine 里的附录）；收不进来不在此留痕，绑定期剪那一条。
  for (const href of navTargets(pkg.navigation)) await enqueue(href.path, null)
  // 正文链接的传递闭包（活队列，新收文档继续顺链走），已访问集合终止环路；for…of 每步重读长度。
  for (const docPath of queue) {
    const doc = docs.get(docPath)
    // 活队列每项都先写 docs 再入队：取不到即内部账坏了，**显式选 500**（400 会把服务端 bug 说成书坏了）
    if (doc === undefined) throw new Error(`正文链接活队列里的 ${docPath} 不在文档表里（内部一致性被破坏）`)
    for (const link of doc.links) {
      const cls = classifyHref(link, doc.path)
      if (cls.kind !== 'internal') continue
      const target = manifestByPath.get(cls.href.path)
      // 与 enqueue 同一条判据（ADR-0120）：这里只为少排一次活队列，后果仍按引用级半径在绑定期给
      if (target === undefined || xhtmlRejectionOf(target, archiveNames) !== null) continue
      await enqueue(cls.href.path, null)
    }
  }

  /**
   * 登记结果：失败也把**说得出原因的那句话**交回调用方。为什么不是 `null`：正文插图失败只去掉那一处，
   * 而封面失败是整本拒，那句报错必须带真正原因，不能指向导入已失败、用户看不到的告警面。
   */
  type Registration =
    | { readonly ok: true; readonly resource: RegisteredResource }
    | { readonly ok: false; readonly reason: string }

  // ── 资源登记（按书内路径去重，含失败结果与 SVG 包装别名，防止坏图被多次重复解压计入体积）──
  const byPath = new Map<string, Registration>()
  const resources: Record<string, EpubResourceRef> = {}

  /**
   * 登记一份资源。**资源级**失败（`EpubResourceError`）在这里收口：留一条点名资源的痕，把原因交回调用方。
   * 容器级失败（字节读不出、写不出产物）仍上抛——那是整本书的事实，不是一张图的事实。
   */
  const register = async (
    srcPath: string,
    context: string,
    requireSize: boolean,
    noteFailure = true,
  ): Promise<Registration> => {
    const hit = byPath.get(srcPath)
    if (hit !== undefined) return hit
    try {
      return await registerOnce(srcPath, context, requireSize, noteFailure)
    } catch (e) {
      if (!(e instanceof EpubResourceError)) throw e
      // 封面那一路传 `false`：失败立刻变整本拒，痕不会出现在任何告警面上——原因直接进 rejectBook 的报错句。
      if (noteFailure) warnings.add('elementDropped', WARN_IMAGE_DROPPED, srcPath, e.message)
      const failed: Registration = { ok: false, reason: e.message }
      byPath.set(srcPath, failed)
      return failed
    }
  }

  const registerOnce = async (
    srcPath: string,
    context: string,
    requireSize: boolean,
    noteFailure: boolean,
  ): Promise<Registration> => {
    const hit = byPath.get(srcPath)
    if (hit !== undefined) return hit
    const item = manifestByPath.get(srcPath)
    if (item === undefined) throw new EpubResourceError(`${context}引用的资源不在 manifest 里：${srcPath}`)
    const what = `${srcPath}（${context}）`
    // manifest 有、归档无：这是「这一条引用指不到资源」，与 spine / 目录 / 正文链接的半径一致；封面会把它升成书级。
    if (!archiveNames.has(srcPath)) throw new EpubResourceError(`${what}：归档里没有这一条（这一处读不出）`)
    // 被加密的资源在读字节/验格式**之前**拒绝：按字节报错会把原因说成「图片损坏」，去换图是白费力气。
    if (pkg.encryptedPaths.has(srcPath)) {
      throw new EpubResourceError(`${what}：资源被加密（本插件不提供解密，正文里用到的它读不出）`)
    }
    // SVG 是 XML 文档（要解析成树），按 **XML 类别**的字节上限读；光栅图只做魔数与容器核对，按条目上限读。
    // 用 entryBytes 一把抓会让 SVG 默认能到 32 MiB（预算表 XML 那条是 8 MiB），解析器前的闸等于没有。
    const cap = item.mediaType === SVG_MEDIA_TYPE ? budget.xmlBytes : budget.entryBytes
    const raw = await archive.read(srcPath, cap)
    const { facts, findings: imageFindings } = validateImage(raw, {
      what,
      path: srcPath,
      declaredMediaType: item.mediaType,
      imagePixels: budget.imagePixels,
      domLimits,
    })
    // 资源层把 SVG 里剥掉的活动内容按同一张半径表交回（elementRemoved），这里只入池不重述
    merge(imageFindings)
    if (facts.kind === 'wrapper') {
      // 单图包装：要的是它包着的那张栅格（同书内引用），按那份资源登记；包装本身不落盘
      const inner = manifestByPath.get(facts.path)
      if (inner !== undefined && inner.mediaType === SVG_MEDIA_TYPE) {
        throw new EpubResourceError(`${what}：SVG 包装指向的还是 SVG（包装只允许包一张栅格图）`)
      }
      const innerReg = await register(facts.path, context, requireSize, noteFailure)
      byPath.set(srcPath, innerReg)
      return innerReg
    }
    if (requireSize && (facts.width === null || facts.height === null)) {
      throw new EpubResourceError(`${what}：SVG 缺少可用的宽高（width/height/viewBox 都没有），插图的占位尺寸无从确定`)
    }
    // 落盘的是**验证后的产物**：光栅原样、SVG 是重建后的静态文本——bytes 记落盘字节数，不是原条目大小。
    const payload = facts.kind === 'raster' ? raw : Buffer.from(facts.content, 'utf8')
    const id = ids.resource()
    const ref: EpubResourceRef = {
      id,
      file: `resources/${id}.${facts.ext}`,
      mediaType: facts.mediaType,
      bytes: payload.length,
      width: facts.width,
      height: facts.height,
    }
    await writeInto(outputDir, ref.file, payload)
    const registered: RegisteredResource = { ref, width: facts.width, height: facts.height }
    const okReg: Registration = { ok: true, resource: registered }
    byPath.set(srcPath, okReg)
    resources[id] = ref
    return okReg
  }

  // 图片绑定：键是「出处文档 + 原始 src」（`../` 的基准是文档）。值是**三态**：绑定成功 / 已读不出并留痕（'failed'）/
  // 从未清点到（内部一致性被破坏）。后两态不许折叠：把「已经丢了」读成「清点漏了」会把真缺陷报成 500，反之亦然。
  type ImageOutcome = { readonly resourceId: string; readonly width: number; readonly height: number } | 'failed'
  const imageOutcomes = new Map<string, ImageOutcome>()
  for (const doc of docs.values()) {
    for (const src of doc.images) {
      const key = imageKey(doc.path, src)
      if (imageOutcomes.has(key)) continue
      const cls = classifyHref(src, doc.path)
      if (cls.kind !== 'internal') {
        // 正文用的书外图片：这一处表达不出来（本插件只加载书内资源）——该处不留，但要点名这张图与出处
        warnings.add(
          'elementDropped',
          WARN_IMAGE_DROPPED,
          src,
          cls.kind === 'unresolvable'
            ? `${doc.path}：正文图片的引用解不开（这一处不留，文字与锚点位置照留）：${cls.reason}`
            : `${doc.path}：正文引用了书外图片（本插件只加载书内资源）`,
        )
        imageOutcomes.set(key, 'failed')
        continue
      }
      const registration = await register(cls.href.path, `引用处 ${doc.path}`, true)
      if (!registration.ok) {
        imageOutcomes.set(key, 'failed')
        continue
      }
      const registered = registration.resource
      if (registered.width === null || registered.height === null) {
        warnings.add(
          'elementDropped',
          WARN_IMAGE_DROPPED,
          cls.href.path,
          `${cls.href.path}：图片宽高未知（插图的占位尺寸无从确定）`,
        )
        imageOutcomes.set(key, 'failed')
        continue
      }
      imageOutcomes.set(key, { resourceId: registered.ref.id, width: registered.width, height: registered.height })
    }
  }

  /** 锚点查询的四种结果：命中（含「本来就没有片段」）/ 随剥离消失（降级）/ 落到该页开头（文档级锚点或文档没读出）/ 从未存在（按该条降级） */
  type AnchorLookup =
    | { readonly kind: 'anchor'; readonly anchorId: string | null }
    | { readonly kind: 'stripped' }
    | { readonly kind: 'document' }
    | { readonly kind: 'degraded' }

  /** 目标文档在不在阅读面：`null` = 这一条引用落不到可读的文档上（半径由引用方决定，不在这儿抛错） */
  const docOf = (href: EpubHref): ScannedDocument | null => docs.get(href.path) ?? null

  const targetOf = (doc: ScannedDocument, anchorId: string | null): ReadingTarget =>
    doc.index === null
      ? { kind: 'supplement', documentId: doc.id, anchorId }
      : { kind: 'chapter', index: doc.index, anchorId }

  /**
   * 查锚点：先查树上那张表，再查「被剥离的锚点」名单，再查文档级锚点（body 上的 id），最后才答「从未存在」。
   * 「从未存在」的主语是**这一条引用**，不是这本书：返回 `degraded`，由调用方降级并留痕，整本照读（见头注②）。
   * **例外是这份文档根本没读出来**：锚点表是空集，把「我们没读出来」说成「不存在」等于报一条源里没有的结论——
   * 落点回到该页开头，那一页读不出的原因另有一条痕，这里不再多记。
   */
  const lookupAnchor = (doc: ScannedDocument, fragment: string): AnchorLookup => {
    const anchorId = doc.anchors.get(fragment)
    if (anchorId !== undefined) return { kind: 'anchor', anchorId }
    if (doc.strippedAnchors.has(fragment)) return { kind: 'stripped' }
    if (doc.documentAnchor === fragment) return { kind: 'document' }
    if (!doc.readable) return { kind: 'document' }
    return { kind: 'degraded' }
  }

  /**
   * 导航目标：目标落不到阅读面 → `null`（调用方剪那一条并留痕）；锚点缺失 → 降级成「该文档 + 无片段」，
   * 导航仍可用。文档在但正文读不出时锚点无从查，同样落到该页开头、不记降级（见 `lookupAnchor`）。
   */
  const bindTarget = (href: EpubHref, context: string): ReadingTarget | null => {
    const doc = docOf(href)
    if (doc === null) return null
    if (href.fragment === null) return targetOf(doc, null)
    const lookup = lookupAnchor(doc, href.fragment)
    if (lookup.kind === 'anchor') return targetOf(doc, lookup.anchorId)
    // 文档级锚点指的就是这一页的开头：与「无片段」等价，不是降级，所以不记告警
    if (lookup.kind === 'document') return targetOf(doc, null)
    if (lookup.kind === 'degraded') {
      warnings.add(
        'itemDegraded',
        WARN_DEGRADED_ANCHOR,
        doc.path,
        MISSING_NAV,
        `${doc.path}#${href.fragment}（${context}）`,
      )
      return targetOf(doc, null)
    }
    warnings.add(
      'itemDegraded',
      WARN_DEGRADED_ANCHOR,
      doc.path,
      DEGRADED_NAV,
      `${doc.path}#${href.fragment}（${context}）`,
    )
    return targetOf(doc, null)
  }

  /**
   * 正文链接：书内且可读 → 目标；外站/活动 scheme/不可读目标 → null（保留文字并记告警）。
   * 锚点缺失也走这条降级路（返回 null ⇒ 该处只剩子内容，不再有 link 节点）。
   */
  const bindLink = (href: string, from: string): ReadingTarget | null => {
    const cls = classifyHref(href, from)
    if (cls.kind === 'unresolvable') {
      // 引用解不开（越出书根、含 NUL、反斜杠、坏百分号…）：主语是这一处，不是这本书
      warnings.add(
        'elementDropped',
        WARN_ITEM_PRUNED,
        from,
        `这一处链接的引用解不开，已取消可点击性（文字照留）：${cls.reason}`,
        shortLabel(href),
      )
      return null
    }
    if (cls.kind === 'unfollowable') {
      warnings.add('elementRemoved', WARN_UNFOLLOWABLE, from, '移除了不可跟随的链接（只保留文字）', cls.label)
      return null
    }
    if (cls.kind === 'external') {
      warnings.add(
        'elementRemoved',
        WARN_EXTERNAL_LINK,
        from,
        '取消了书外链接的可点击性（只保留文字）',
        shortLabel(href),
      )
      return null
    }
    if (!docs.has(cls.href.path)) {
      // 书内链接落不到阅读面：取消这一条的可点击性，文字一个字不丢——主语是「这一条引用」（半径表 itemPruned）
      const item = manifestByPath.get(cls.href.path)
      // 三种来路各说一句（互斥）：不在 manifest 里；在 manifest 且是可读 XHTML → 只剩「归档里没有这一条」
      // （可读 XHTML 早被 enqueue 收下）；其余 → 类型不符。类型这一问走包层的窄判据（`ADR-0120` 的
      // 唯一抄本在 `package.ts` 的 `isXhtmlMediaType`），不在这里重抄 `mediaType` 比较式。
      const why =
        item === undefined
          ? '不在 manifest 里'
          : isXhtmlMediaType(item)
            ? '在 manifest 里、归档里没有这一条'
            : `不是可读的 XHTML 文档（media-type=${item.mediaType}）`
      warnings.add(
        'itemPruned',
        WARN_ITEM_PRUNED,
        cls.href.path,
        `${from}：正文链接指向的文档${why}，这一处已取消可点击性（文字照留）`,
      )
      return null
    }
    const doc = docOf(cls.href)
    if (doc === null) return null // 上面已按 `docs.has` 分流，这里只收类型
    if (cls.href.fragment === null) return targetOf(doc, null)
    const lookup = lookupAnchor(doc, cls.href.fragment)
    if (lookup.kind === 'anchor') return targetOf(doc, lookup.anchorId)
    // 文档级锚点=这一页开头：链接照旧可点，不是降级、不记告警
    if (lookup.kind === 'document') return targetOf(doc, null)
    if (lookup.kind === 'degraded') {
      warnings.add('elementRemoved', WARN_DEGRADED_ANCHOR, from, MISSING_LINK, `${cls.href.path}#${cls.href.fragment}`)
      return null
    }
    // 告警的 resource 是**出处文档**（同其它链接类告警），message 点名目标文档与锚点
    warnings.add('elementRemoved', WARN_DEGRADED_ANCHOR, from, DEGRADED_LINK, `${cls.href.path}#${cls.href.fragment}`)
    return null
  }

  /**
   * 目录绑定：一条条目指到读不出的文档 → **剪那一条**，子条目上提（父级分组与兄弟照留）并留痕点名；
   * 整棵树都指不到东西就是空目录——那也不是坏书。
   */
  const bindNav = (list: readonly EpubNavItem[], from: string): NavigationItem[] => {
    const out: NavigationItem[] = []
    for (const item of list) {
      const children = bindNav(item.children, from) // 先绑子树：剪父级时它得能上提
      if (item.target === null) {
        // 分组标题（没有目标）照留：它是目录的层级，不是内容
        out.push({ id: ids.node(), label: item.label, target: null, children })
        continue
      }
      const target = bindTarget(item.target, `${from}（${item.label}）`)
      if (target === null) {
        warnings.add(
          'itemPruned',
          WARN_ITEM_PRUNED,
          item.target.path,
          `目录条目指向读不出的文档，这一条被剪（子条目已上提；来源 ${from}）`,
          item.label,
        )
        out.push(...children)
        continue
      }
      out.push({ id: ids.node(), label: item.label, target, children })
    }
    return out
  }
  const items = bindNav(pkg.navigation, '导航')

  // ── 第二遍：逐份转换、绑目标、落盘、释放 ──────────────────────────────────
  /**
   * 整页只有一棵内联 SVG 的图形页（EPUB3 推荐的封面写法，反例见 `documents.ts` 注③）：SVG 里恰好只剩一张
   * `<image>` 且指向**书内可加载**的资源时，按那张图导成单图章节，并留降级说明；落不下的情形各说各话，
   * 但都不再拒整本——这一页按空页留，痕点名原因。判据要问资源与归档，文档层答不了，所以裁决在这一层。
   */
  const svgImagePageNodes = async (page: SvgOnlyPage, docPath: string): Promise<ContentNode[] | null> => {
    const href = soleRasterHref(page.element)
    if (href === null) {
      // 不是「只包一张书内图」的矢量页：本插件不渲染矢量，这一页落不下任何东西
      warnings.add('blankDocument', WARN_EMPTY_DOC, docPath, EMPTY_SVG_ONLY_ACTION)
      return null
    }
    const cls = classifyHref(href, docPath)
    if (cls.kind !== 'internal') {
      // 解不开的引用与书外资源都不是「加载得到但读坏了」：各说各的原因，这一页落不下
      const why =
        cls.kind === 'unresolvable'
          ? `那张图的引用解不开：${cls.reason}`
          : cls.kind === 'unfollowable'
            ? '那张图用了不可跟随的引用（本插件只加载书内资源）'
            : `那张图指向书外：${href}`
      warnings.add('blankDocument', WARN_EMPTY_DOC, docPath, `${EMPTY_SVG_ONLY_ACTION}（${why}）`)
      return null
    }
    const registration = await register(cls.href.path, `SVG 图形页 ${docPath}`, true)
    // register 已点名那张资源；这一页除了它什么都没有，按空页落（不整本拒）。原因在这里重述而不是写「见上」：
    // 整本只剩这一页时书会被拒，用户看不到导入说明，那句指路就落空了。
    if (!registration.ok) {
      warnings.add(
        'blankDocument',
        WARN_EMPTY_DOC,
        docPath,
        `${EMPTY_SVG_ONLY_ACTION}（那张图读不出：${registration.reason}）`,
      )
      return null
    }
    const registered = registration.resource
    if (registered.width === null || registered.height === null) {
      warnings.add('blankDocument', WARN_EMPTY_DOC, docPath, `${EMPTY_SVG_ONLY_ACTION}（那张图宽高未知）`)
      return null
    }
    warnings.add(
      'documentDegraded',
      WARN_SVG_IMAGE_PAGE,
      docPath,
      '整页内联 SVG 按其内唯一的一张书内图片导入（本插件不渲染矢量图形，这一页按图读）',
      cls.href.path,
    )
    const image: ContentNode = {
      kind: 'image',
      id: ids.node(),
      resourceId: registered.ref.id,
      alt: '',
      width: registered.width,
      height: registered.height,
    }
    // 被顶替的容器各自留着锚点，必须有落点（否则绑到不存在的 ID，落位退化成章首）：由内到外逐层包 div，身份一一承接。
    return [
      [...page.carriedAnchors]
        .reverse()
        .reduce<ContentNode>((child, anchorId) => containerNode(anchorId, [child]), image),
    ]
  }

  const documents: Record<string, EpubDocumentRef> = {}
  /** 读不出正文的主序列文档：一份一份照留（章号不动、目录照有名），整本判据在循环外 */
  const blankSpine = new Set<string>()
  let spineDocs = 0
  for (const doc of docs.values()) {
    const convertOpts = {
      budget: contentBudget(doc.path),
      anchors: doc.anchors,
      resolveLink: (href: string) => bindLink(href, doc.path),
      resolveImage: (src: string, alt: string) => {
        void alt
        const hit = imageOutcomes.get(imageKey(doc.path, src.trim()))
        // 清点漏了一项是我们的账坏了，不是读者的书坏了：500（同上一处，也同 `localbooks.ts` 的 readDocument）
        if (hit === undefined) throw new Error(`${doc.path}：图片 ${src} 没有在扫描期清点到（内部一致性被破坏）`)
        // 'failed' = 这张图读不出、已经留过痕：文档层据此把**这一处**去掉（alt 文字与锚点位置另算）
        return hit === 'failed' ? null : hit
      },
      nextNodeId: () => ids.node(),
    }
    // 转换期也可能撞出文档级读不出（DOM 超预算、结构走不完）：与扫描期同格落法——留空页并点名，半径由预算主语定。
    let converted: ConvertedXhtml | null = null
    // `readable: false` 的页不再尝试转换（痕已记过），但这一页在书里的位置是真的
    if (doc.readable) {
      try {
        converted = convertXhtml(await readXhtml(doc.path, convertOpts.budget), convertOpts)
      } catch (e) {
        if (!(e instanceof EpubDocumentError)) throw e
        warnings.add('blankDocument', WARN_EMPTY_DOC, doc.path, e.message)
      }
    }
    if (converted !== null) merge(converted.findings)
    let nodes: ContentNode[] = converted === null ? [] : converted.nodes
    if (converted !== null && converted.svgOnly !== null) {
      const page = await svgImagePageNodes(converted.svgOnly, doc.path)
      // 落不下：这一页按空页留（原因已由 svgImagePageNodes 或资源层点名），不整本拒
      if (page === null) nodes = []
      else nodes = page
    }
    if (converted === null || !converted.readable || nodes.length === 0) {
      // 补充文档读不出正文也照样落盘：它不计章，只会被指到时读出空白页。空页的判定是 `converted.readable`：
      // 空白是可见性判据，不是树是否为空——扫描期铸出的锚点随结构树留下，目录与内链指过去仍有落点。
      // 「树为空」只剩「整页内联 SVG 落不下那张图」的情形：那一页交空树、路径外锚点没有落点（阅读面退到章首）。
      if (doc.index !== null) blankSpine.add(doc.path)
    }
    if (doc.index !== null) spineDocs += 1
    const content: ChapterContent = { kind: 'rich', documentId: doc.id, nodes }
    const file = `documents/${doc.id}.json`
    await writeInto(outputDir, file, Buffer.from(JSON.stringify(content), 'utf8'))
    documents[doc.id] = { id: doc.id, file, index: doc.index, label: doc.label, path: doc.path }
  }

  // 整本判据：个别文档读不出是文档级的事，**每一份**都读不出才是这本书的事（「全部回退等于整体失效」）。
  // 读数带上第一条具体原因；原因只从**被判空的那几份主序列文档**里取——补充文档读不出虽也留痕，
  // 却不是主序列没有可读页的原因。
  if (spineDocs > 0 && blankSpine.size === spineDocs) {
    // 不认具体码：空白、scripted、DOM 预算都是「这份主序列文档读不出」同一格，按半径（document + fatal）取第一条。
    const firstReason = warnings
      .entries()
      .find(
        (f) => f.scope === 'document' && f.severity === 'fatal' && f.resource !== null && blankSpine.has(f.resource),
      )
    // 扫描期那条动作句本身已带书内位置（异常消息由预算的 `what` 起头）：再前缀一遍资源名会把路径说两遍
    const detail =
      firstReason === undefined || firstReason.resource === null
        ? ''
        : firstReason.action.includes(firstReason.resource)
          ? `：${firstReason.action}`
          : `：${firstReason.resource} ${firstReason.action}`
    rejectBook(`EPUB 主序列里没有任何可读的一页（${spineDocs} 份文档全为空白或不可读）${detail}`)
  }

  // ── 封面：EPUB3 的 cover-image 优先，其次 EPUB2 的 meta name="cover"；无封面不是失败；声明了却读不出才是失败 ─────
  const coverCandidate = pkg.coverCandidates[0]
  const coverResourceId =
    coverCandidate === undefined
      ? null
      : await (async () => {
          const registration = await register(coverCandidate.path, 'EPUB 封面声明', false, false)
          // 封面是**书级**事实：声明了却读不出不能只留痕，原因必须写进这句报错（导入失败时用户看不到导入告警）。
          if (!registration.ok) rejectBook(`EPUB 声明的封面（${coverCandidate.path}）读不出：${registration.reason}`)
          return registration.resource.ref.id
        })()

  const chapters: EpubChapterRef[] = [...docs.values()]
    .filter((d): d is ScannedDocument & { index: number } => d.index !== null)
    .sort((a, b) => a.index - b.index)
    .map((d) => ({ index: d.index, documentId: d.id, label: d.label }))

  return {
    title: pkg.title,
    author: pkg.author,
    chapters,
    items,
    documents,
    resources,
    coverResourceId,
    findings: warnings.entries(),
  }
}
