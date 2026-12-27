import type { EpubArchiveReader } from './archive.js'
import type { Element } from 'domhandler'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import { FindingLog, WARN_ITEM_PRUNED } from '@dsh-novel/epub/findings.js'
import {
  attrOf,
  childElements,
  firstChild,
  firstDescendant,
  descendants,
  isElement,
  localName,
  parseXml,
  textOf,
  xmlBudget,
  type XmlBudget,
  type XmlLimits,
} from '@dsh-novel/epub/xml.js'
import { packageHref } from '@dsh-novel/epub/package-href.js'
import {
  NCX_MEDIA_TYPE,
  WARN_NAV_DEGRADED,
  WARN_NAV_SYNTHESIZED,
  WARN_NAV_UNORDERED,
  epubBaseName,
  readXmlText,
  type EpubNavItem,
  type EpubNavigationSource,
} from '@dsh-novel/epub/package-shared.js'
import type { OpfData } from './package-opf.js'

// ── 目录（nav / NCX / 合成）────────────────────────────────────────────────────

/** 目录派生的顺序：EPUB3 的 toc nav → spine 的 toc 指向的 NCX → 按 spine 合成（附告警） */
export async function readNavigation(
  archive: EpubArchiveReader,
  names: ReadonlySet<string>,
  opf: OpfData,
  xmlBytes: number,
  domLimits: XmlLimits,
  findings: FindingLog,
): Promise<{ items: EpubNavItem[]; source: EpubNavigationSource }> {
  const navItem = [...opf.manifest.values()].find((item) => item.properties.includes('nav'))
  if (navItem !== undefined) {
    // 声明了导航文档：读不出 toc 就是坏目录，不能改走 NCX/spine 把问题掩盖过去
    const navBudget = xmlBudget(`EPUB3 导航文档 ${navItem.path}`, domLimits, 'package')
    const items = parseNavDocument(
      await readXmlText(archive, navItem.path, xmlBytes, navBudget),
      navItem.path,
      names,
      navBudget,
      findings,
    )
    return { items, source: 'nav' }
  }
  if (opf.tocIdref !== null) {
    const ncx = opf.manifest.get(opf.tocIdref)
    if (ncx === undefined) rejectBook(`OPF spine 的 toc 指向的 idref 不在 manifest 里：${opf.tocIdref}`)
    if (ncx.mediaType !== NCX_MEDIA_TYPE)
      rejectBook(`OPF spine 的 toc 指向的不是 NCX（media-type=${ncx.mediaType}）：${ncx.path}`)
    const ncxBudget = xmlBudget(`EPUB2 NCX ${ncx.path}`, domLimits, 'package')
    const items = parseNcx(
      await readXmlText(archive, ncx.path, xmlBytes, ncxBudget),
      ncx.path,
      names,
      ncxBudget,
      findings,
    )
    if (opf.version.startsWith('3')) {
      findings.add(
        'bookVariant',
        WARN_NAV_DEGRADED,
        ncx.path,
        'EPUB3 包没有可用的 nav 文档，退用 spine 指向的 NCX 目录',
        ncx.path,
      )
    }
    return { items, source: 'ncx' }
  }
  findings.add(
    'bookVariant',
    WARN_NAV_SYNTHESIZED,
    null,
    'EPUB 既没有 nav 文档也没有 NCX 目录，已按 spine 顺序生成平面目录（条目名取文档名）',
  )
  return {
    items: opf.spine.map((path) => ({ label: epubBaseName(path), target: { path, fragment: null }, children: [] })),
    source: 'spine',
  }
}

/** EPUB3 的 nav 文档：只取 toc 那一棵（landmarks / page-list 不是正文目录） */
function parseNavDocument(
  text: string,
  navPath: string,
  names: ReadonlySet<string>,
  budget: XmlBudget,
  findings: FindingLog,
): EpubNavItem[] {
  const root = parseXml(text, budget)
  if (localName(root.name) !== 'html')
    rejectBook(`manifest 标为 nav 的文档不是 XHTML（根元素是 ${root.name}）：${navPath}`)
  const toc = descendants(root, 'nav', budget).find(isTocNav)
  if (toc === undefined) rejectBook(`导航文档里没有 toc 导航（landmarks / page-list 不算正文目录）：${navPath}`)
  const list = navListsOf(toc)[0]
  if (list === undefined) rejectBook(`toc 导航里没有 ol/ul 列表：${navPath}`)
  const variant = { unordered: false }
  const items = parseNavList(list, navPath, budget, variant)
  if (items.length === 0) rejectBook(`toc 导航里没有条目：${navPath}`)
  if (variant.unordered) {
    // ul 仍有确定的层级和文档顺序。保留原目录并告警，便于追查格式差异。
    // 改按 spine 合成目录会用文件名盖掉真实章名。这里仅放宽标签，仍要求有列表和条目。
    findings.add('itemNoted', WARN_NAV_UNORDERED, navPath, 'toc 导航使用 ul（规范要求 ol），已按列表读取', navPath)
  }
  return pruneDeadTargets(items, names, navPath, findings)
}

/** toc 的列表：规范是 ol，部分书用 ul；两者按同一语义读，顺序以 DOM 为准 */
function navListsOf(parent: Element): Element[] {
  return parent.children.filter(
    (child): child is Element => isElement(child) && (localName(child.name) === 'ol' || localName(child.name) === 'ul'),
  )
}

/** toc nav 的两种写法：`epub:type="toc"`（前缀任意）或 `role="doc-toc"` */
function isTocNav(el: Element): boolean {
  const type = attrOf(el, 'type')
  if (type !== null && type.split(/\s+/).includes('toc')) return true
  const role = attrOf(el, 'role')
  return role !== null && role.split(/\s+/).includes('doc-toc')
}

function parseNavList(
  list: Element,
  navPath: string,
  budget: XmlBudget,
  variant: { unordered: boolean },
): EpubNavItem[] {
  if (localName(list.name) === 'ul') variant.unordered = true
  const items: EpubNavItem[] = []
  for (const li of childElements(list, 'li')) {
    const anchor = firstChild(li, 'a')
    const labelEl = anchor ?? firstChild(li, 'span')
    if (labelEl === null) rejectBook(`导航条目缺 a/span 标题：${navPath}`)
    // 无 href 的条目（含只有标题的 span）是分组标题：target 为 null，子条目照读
    const href = anchor === null ? null : attrOf(anchor, 'href')
    const target = href === null || href.trim() === '' ? null : packageHref(navPath, href)
    const children: EpubNavItem[] = []
    for (const nested of navListsOf(li)) children.push(...parseNavList(nested, navPath, budget, variant))
    items.push({ label: textOf(labelEl, budget).trim(), target, children })
  }
  return items
}

/** EPUB2 的 NCX：navPoint 可以既带 content 又有子 navPoint（父节点自己也是可跳转的目标） */
function parseNcx(
  text: string,
  ncxPath: string,
  names: ReadonlySet<string>,
  budget: XmlBudget,
  findings: FindingLog,
): EpubNavItem[] {
  const root = parseXml(text, budget)
  if (localName(root.name) !== 'ncx')
    rejectBook(`spine 的 toc 指向的不是 NCX 文档（根元素是 ${root.name}）：${ncxPath}`)
  const navMap = firstDescendant(root, 'navMap', budget)
  if (navMap === null) rejectBook(`NCX 里没有 navMap：${ncxPath}`)
  const items = childElements(navMap, 'navPoint').map((point) => parseNavPoint(point, ncxPath, budget))
  if (items.length === 0) rejectBook(`NCX 的 navMap 里没有 navPoint：${ncxPath}`)
  return pruneDeadTargets(items, names, ncxPath, findings)
}

function parseNavPoint(point: Element, ncxPath: string, budget: XmlBudget): EpubNavItem {
  const navLabel = firstChild(point, 'navLabel')
  if (navLabel === null) rejectBook(`NCX navPoint 缺 navLabel：${ncxPath}`)
  const textEl = firstChild(navLabel, 'text')
  const content = firstChild(point, 'content')
  const src = content === null ? null : attrOf(content, 'src')
  if (src === null || src.trim() === '') rejectBook(`NCX navPoint 缺 content/src：${ncxPath}`)
  return {
    label: textOf(textEl ?? navLabel, budget).trim(),
    target: packageHref(ncxPath, src),
    children: childElements(point, 'navPoint').map((child) => parseNavPoint(child, ncxPath, budget)),
  }
}

/**
 * 目录只剪掉目标文件缺席的条目，子条目上提，保留父级和兄弟。即使全部悬空也只得到空目录。
 * 这里不用 xhtmlRejectionOf，否则会因媒体类型不符而误剪仍有目标的条目。正文可读性另判（ADR-0061）。
 * 导航文档本身没有条目属于结构错误，由 parseNavDocument / parseNcx 判定。
 */
function pruneDeadTargets(
  items: readonly EpubNavItem[],
  names: ReadonlySet<string>,
  navPath: string,
  findings: FindingLog,
): EpubNavItem[] {
  const out: EpubNavItem[] = []
  for (const item of items) {
    const children = pruneDeadTargets(item.children, names, navPath, findings)
    if (item.target !== null && !names.has(item.target.path)) {
      findings.add(
        'itemPruned',
        WARN_ITEM_PRUNED,
        item.target.path,
        `目录条目指向归档里不存在的文档，这一条被剪（来源 ${navPath}）`,
        item.label,
      )
      out.push(...children)
      continue
    }
    out.push({ ...item, children })
  }
  return out
}
