/**
 * EPUB 包层：把已过安全门的归档读成一份**可判定的书结构**——身份（mimetype）、OPF、manifest、阅读顺序
 * （spine）、目录目标（nav / NCX），外加「哪些读不出」这份事实：包级声明（整本固定版式、正文加密）是书级
 * 拒绝，逐文档声明（这一份排不动 / 要靠脚本）只交回痕与路径。单份文档的解析与带预算的 DOM 归 `xml.ts`。
 *
 * ① **连续阅读顺序 ≠ 目录导航**：阅读单元只按 spine 的 `linear` 主序列排，ZIP 条目顺序、文件名、目录叶条数
 *   都不参与；目录是另一棵树（一个叶条目点「文档 + 锚点」，不复制成多章）。两者都不做一一对应假设。
 * ② **缺目录可以降级，坏目录必须报错**：nav → spine 的 toc 指向的 NCX → 按 spine 造平面导航（留持久告警）；
 *   但「声明了导航文档却读不出 toc」是坏目录——报错，不静默改走别的路。toc 的列表写成 ul 按列表读并留变体
 *   告警（结构没有歧义）；连列表都没有才报错。
 * ③ **本层不产出跨半形状**：导航目标是原始路径 + 片段，opaque 的 documentId / 锚点绑定归正文层；本层不读正文、
 *   不认识书架与 HTTP。
 */

import { DEFAULT_EPUB_LIMITS, type EpubArchiveReader, type EpubLimits } from '@dsh-novel/epub/archive.js'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import { FindingLog } from '@dsh-novel/epub/findings.js'
import {
  attrOf,
  descendants,
  localName,
  parseXml,
  xmlBudget,
  type XmlBudget,
  type XmlLimits,
} from '@dsh-novel/epub/xml.js'
import { rootRelativeHref } from '@dsh-novel/epub/package-href.js'
import { coverCandidates, parseOpf } from '@dsh-novel/epub/package-opf.js'
import { readNavigation } from '@dsh-novel/epub/package-nav.js'
import {
  CONTAINER_PATH,
  ENCRYPTION_PATH,
  EPUB_MIMETYPE_VALUE,
  MIMETYPE_ENTRY,
  OPF_MEDIA_TYPE,
  WARN_ENCRYPTED,
  mediaTypeOf,
  readXmlText,
  type EpubManifestItem,
  type EpubPackage,
} from '@dsh-novel/epub/package-shared.js'

export async function readEpubPackage(
  archive: EpubArchiveReader,
  limits: Partial<EpubLimits> = {},
): Promise<EpubPackage> {
  // 本层用得上 XML 单文档的三项预算（归档四项归 openEpubArchive，图片像素归正文层）
  const xmlBytes = limits.xmlBytes ?? DEFAULT_EPUB_LIMITS.xmlBytes
  const domLimits: XmlLimits = {
    depth: limits.xmlDepth ?? DEFAULT_EPUB_LIMITS.xmlDepth,
    nodes: limits.xmlNodes ?? DEFAULT_EPUB_LIMITS.xmlNodes,
  }
  const names = new Set(archive.entries.map((e) => e.name))
  const findings = new FindingLog()

  // ① 身份与容器：mimetype 立身份，container.xml 定位 OPF。缺任一项后面都读不动，先在这里点名
  if (!names.has(MIMETYPE_ENTRY)) {
    rejectBook(`EPUB 归档缺 ${MIMETYPE_ENTRY} 条目（取值应是 ${EPUB_MIMETYPE_VALUE}）：不是可读的 EPUB`)
  }
  const mimetype = (await archive.read(MIMETYPE_ENTRY)).toString('utf8').trim()
  if (mimetype !== EPUB_MIMETYPE_VALUE) {
    rejectBook(`EPUB 的 ${MIMETYPE_ENTRY} 取值不是 ${EPUB_MIMETYPE_VALUE}：${JSON.stringify(mimetype)}`)
  }
  if (!names.has(CONTAINER_PATH)) rejectBook(`EPUB 归档缺 ${CONTAINER_PATH}（OCF 容器的唯一入口）`)
  const containerBudget = xmlBudget(`OCF 容器 ${CONTAINER_PATH}`, domLimits, 'package')
  const opfPath = pickRootfile(
    await readXmlText(archive, CONTAINER_PATH, xmlBytes, containerBudget),
    CONTAINER_PATH,
    containerBudget,
    names,
  )

  // ② OPF：结构、拒绝项与元数据（都在 parseOpf 里判完，外面拿到的是干净数据）
  const opfBudget = xmlBudget(`OPF 包文档 ${opfPath}`, domLimits, 'package')
  const opf = parseOpf(await readXmlText(archive, opfPath, xmlBytes, opfBudget), opfPath, names, opfBudget, findings)

  // ③ 内容加密：命中 spine 里任一文档即拒；其余只留告警但目标集合要带出去（报错原因必须是「被加密」而不是「字节坏了」）
  const encryptedPaths = new Set<string>()
  if (names.has(ENCRYPTION_PATH)) {
    const spinePaths = new Set(opf.spineItems.map((s) => s.path))
    const encryptionBudget = xmlBudget(`OCF 加密清单 ${ENCRYPTION_PATH}`, domLimits, 'package')
    const encrypted = parseEncryptionTargets(
      await readXmlText(archive, ENCRYPTION_PATH, xmlBytes, encryptionBudget),
      ENCRYPTION_PATH,
      encryptionBudget,
    )
    for (const path of encrypted) {
      encryptedPaths.add(path)
      if (spinePaths.has(path)) rejectBook(`EPUB 正文文档被加密（本插件不提供解密）：${path}`)
      findings.add('itemNoted', WARN_ENCRYPTED, path, '资源被加密（本插件不解密，正文里真用到时无法显示）', path)
    }
  }

  const { items: navigation, source: navigationSource } = await readNavigation(
    archive,
    names,
    opf,
    xmlBytes,
    domLimits,
    findings,
  )
  // spine 按 idref 找声明，链接和资源按路径找第一条声明。混用两种键会干扰重复 id 检查。
  // 路径索引只在这里建。若导入层另建一份并让后声明者覆盖，同一文件可能被当成两种媒体类型。
  const manifestByPath = new Map<string, EpubManifestItem>()
  for (const item of opf.manifest.values()) if (!manifestByPath.has(item.path)) manifestByPath.set(item.path, item)

  return {
    title: opf.title,
    author: opf.author,
    manifest: opf.manifest,
    manifestByPath,
    archiveNames: names,
    spine: opf.spine,
    spineItems: opf.spineItems,
    unreadableSpineDocs: opf.unreadableSpineDocs,
    navigation,
    navigationSource,
    coverCandidates: coverCandidates(opf.manifest, opf.metadata),
    encryptedPaths,
    findings: findings.entries(),
  }
}
// ── 加密清单 ───────────────────────────────────────────────────────────────────

/** encryption.xml 的加密目标（按容器根解析）：正文层据此判「用到的图片被加密」 */
function parseEncryptionTargets(text: string, path: string, budget: XmlBudget): string[] {
  const root = parseXml(text, budget)
  if (localName(root.name) !== 'encryption') rejectBook(`加密清单的根元素不是 encryption（是 ${root.name}）：${path}`)
  const out: string[] = []
  for (const data of descendants(root, 'EncryptedData', budget)) {
    for (const ref of descendants(data, 'CipherReference', budget)) {
      const uri = attrOf(ref, 'URI') ?? attrOf(ref, 'uri')
      if (uri === null || uri.trim() === '') rejectBook(`加密清单的 CipherReference 缺 URI：${path}`)
      out.push(rootRelativeHref(path, uri))
    }
  }
  return out
}

// ── OCF 容器 ───────────────────────────────────────────────────────────────────

/** 容器 → OPF 路径。多个 rootfile **不拼书**：按声明顺序取第一个 media-type 受支持的那个；第一个受支持的指向不存在文件也是失败（不跳下一份——那是「猜用户想要哪一本」）。 */
function pickRootfile(text: string, containerPath: string, budget: XmlBudget, names: ReadonlySet<string>): string {
  const root = parseXml(text, budget)
  if (localName(root.name) !== 'container')
    rejectBook(`OCF 容器的根元素不是 container（是 ${root.name}）：${containerPath}`)
  const rootfiles = descendants(root, 'rootfile', budget)
  if (rootfiles.length === 0) rejectBook(`OCF 容器里没有 rootfile：${containerPath}`)
  const supported = rootfiles.filter((el) => mediaTypeOf(el) === OPF_MEDIA_TYPE)
  const first = supported[0]
  if (first === undefined) {
    const seen = [...new Set(rootfiles.map((el) => mediaTypeOf(el) ?? '(缺 media-type)'))].join('、')
    rejectBook(
      `OCF 容器里没有受支持的 rootfile（要求 media-type=${OPF_MEDIA_TYPE}，实际有：${seen}）：${containerPath}`,
    )
  }
  const fullPath = attrOf(first, 'full-path')
  if (fullPath === null || fullPath.trim() === '') rejectBook(`OCF rootfile 缺 full-path：${containerPath}`)
  const opfPath = rootRelativeHref(containerPath, fullPath)
  if (!names.has(opfPath)) rejectBook(`OCF rootfile 指向归档里不存在的文件：${opfPath}（${containerPath}）`)
  return opfPath
}

export * from '@dsh-novel/epub/package-shared.js'
export * from '@dsh-novel/epub/package-href.js'
export * from '@dsh-novel/epub/package-opf.js'
export * from '@dsh-novel/epub/package-nav.js'
