import type { Element } from 'domhandler'
import { rejectBook } from '@dsh-novel/epub/errors.js'
import { FindingLog, WARN_ITEM_PRUNED } from '@dsh-novel/epub/findings.js'
import { attrOf, childElements, firstChild, localName, parseXml, textOf, type XmlBudget } from '@dsh-novel/epub/xml.js'
import { packageHref } from '@dsh-novel/epub/package-href.js'
import {
  WARN_FIXED_LAYOUT_DOC,
  WARN_SCRIPTED_DOC,
  WARN_SPINE_LINEAR_VARIANT,
  normalizeMediaType,
  xhtmlRejectionOf,
  type EpubManifestItem,
  type EpubSpineItem,
} from '@dsh-novel/epub/package-shared.js'

// ── OPF ────────────────────────────────────────────────────────────────────────

export interface OpfData {
  readonly title: string | null
  readonly author: string | null
  readonly metadata: Element | null
  readonly manifest: ReadonlyMap<string, EpubManifestItem>
  readonly spineItems: readonly EpubSpineItem[]
  readonly spine: readonly string[]
  readonly tocIdref: string | null
  readonly version: string
  /** 声明形态决定了「这一份读不出」的那些文档路径（事实；后果由编排层落空页） */
  readonly unreadableSpineDocs: ReadonlySet<string>
}

export function parseOpf(
  text: string,
  opfPath: string,
  names: ReadonlySet<string>,
  budget: XmlBudget,
  findings: FindingLog,
): OpfData {
  const root = parseXml(text, budget)
  if (localName(root.name) !== 'package')
    rejectBook(`rootfile 指向的不是 OPF 包文档（根元素是 ${root.name}）：${opfPath}`)

  const metadata = firstChild(root, 'metadata')
  const manifest = parseManifest(root, opfPath)
  const spineEl = firstChild(root, 'spine')
  if (spineEl === null) rejectBook(`OPF 里没有 spine（没有阅读顺序）：${opfPath}`)
  const spineItems = parseSpine(spineEl, manifest, names, opfPath, findings)
  const spine = spineItems.filter((s) => s.linear).map((s) => s.path)
  if (spine.length === 0) {
    // 「根本没写」与「每一条都被剪」是两件事：后者要把第一条剪除原因带出去，否则排障得自己猜坏在哪条声明
    const firstPrune = findings.entries().find((f) => f.code === WARN_ITEM_PRUNED)
    const detail = firstPrune === undefined ? '' : `；第一条被剪的原因：${firstPrune.action}`
    rejectBook(
      `OPF 的主序列为空（没有可用的 linear itemref：要么没写，要么每一条都指不到可读的 XHTML 文档${detail}）：${opfPath}`,
    )
  }
  const unreadableSpineDocs = assertSupported(metadata, spineItems, manifest, opfPath, budget, findings)

  return {
    title: firstText(metadata, 'title', budget),
    author: firstText(metadata, 'creator', budget),
    metadata,
    manifest,
    spineItems,
    spine,
    tocIdref: attrOf(spineEl, 'toc'),
    version: attrOf(root, 'version') ?? '',
    unreadableSpineDocs,
  }
}

function parseManifest(root: Element, opfPath: string): Map<string, EpubManifestItem> {
  const manifestEl = firstChild(root, 'manifest')
  if (manifestEl === null) rejectBook(`OPF 里没有 manifest（没有资源清单）：${opfPath}`)
  const out = new Map<string, EpubManifestItem>()
  for (const item of childElements(manifestEl, 'item')) {
    const id = attrOf(item, 'id')
    if (id === null || id.trim() === '') rejectBook(`OPF manifest 条目缺 id：${opfPath}`)
    if (out.has(id)) rejectBook(`OPF manifest 里 id 重复：${id}（${opfPath}）`)
    const href = attrOf(item, 'href')
    if (href === null || href.trim() === '') rejectBook(`OPF manifest 条目 ${id} 缺 href：${opfPath}`)
    const mediaType = attrOf(item, 'media-type')
    if (mediaType === null || mediaType.trim() === '') rejectBook(`OPF manifest 条目 ${id} 缺 media-type：${opfPath}`)
    out.set(id, {
      id,
      path: packageHref(opfPath, href).path,
      mediaType: normalizeMediaType(mediaType),
      properties: (attrOf(item, 'properties') ?? '')
        .trim()
        .split(/\s+/)
        .filter((p) => p !== ''),
    })
  }
  return out
}

/**
 * 阅读序列里读不出的那一条声明：剪掉这一条并留痕，不牵动整本书。一条 `itemref` 坏掉（缺 idref、指不到 manifest、
 * 指到归档里没有的文件、同一资源出现两次）说的是「这一条声明」，不是「这本书没有阅读顺序」——只有**全部**被剪光
 * 才轮到整本判据。剪完之后 `spine` 就是剩下的有序声明，章号由编排层按位置铸。
 */
function parseSpine(
  spineEl: Element,
  manifest: ReadonlyMap<string, EpubManifestItem>,
  names: ReadonlySet<string>,
  opfPath: string,
  findings: FindingLog,
): EpubSpineItem[] {
  const out: EpubSpineItem[] = []
  const seenIdrefs = new Set<string>()
  // 去重落在**解析后的路径**上：两个 id 指向同一 href 时，歧义与同一 idref 写两遍完全一样
  const seenPaths = new Map<string, string>()
  const prune = (resource: string | null, why: string): void => {
    findings.add('itemPruned', WARN_ITEM_PRUNED, resource, why)
  }
  for (const itemref of childElements(spineEl, 'itemref')) {
    const idref = attrOf(itemref, 'idref')
    if (idref === null || idref.trim() === '') {
      prune(opfPath, 'OPF spine 有 itemref 缺 idref（这一条进不了阅读序列）')
      continue
    }
    const item = manifest.get(idref)
    if (item === undefined) {
      prune(opfPath, `OPF spine 的 idref 不在 manifest 里，这一条进不了阅读序列：${idref}`)
      continue
    }
    // 同一资源出现两次：阅读序列是「一章一个位置」，重复的那一条指不到唯一落点——剪掉后出现的并留痕（第一处照读）
    if (seenIdrefs.has(idref)) {
      prune(item.path, `OPF spine 里 idref 重复，后出现的一条被剪：${idref}`)
      continue
    }
    const previous = seenPaths.get(item.path)
    if (previous !== undefined) {
      prune(item.path, `OPF spine 里 ${previous} 与 ${idref} 指向同一路径，后出现的一条被剪：${item.path}`)
      continue
    }
    // 「manifest 写得出路径」不等于「归档里真有」或「是 XHTML」：拒绝理由由 xhtmlRejectionOf 一次判，
    // 后果仍按声明级半径剪这一条（别的章照读）。
    const rejection = xhtmlRejectionOf(item, names)
    if (rejection === 'missing-from-archive') {
      prune(item.path, `OPF spine 指向归档里不存在的文档，这一条被剪：${item.path}（idref ${idref}）`)
      continue
    }
    if (rejection === 'not-xhtml') {
      prune(
        item.path,
        `OPF spine 的这一条不是可读的 XHTML 文档（media-type=${item.mediaType}），这一条被剪：${item.path}`,
      )
      continue
    }
    seenIdrefs.add(idref)
    seenPaths.set(item.path, idref)
    const linear = attrOf(itemref, 'linear') ?? 'yes'
    // 规范只有 yes/no：写歪的值说不出作者要什么，按缺省 yes 读（读得出就别丢），并留痕
    if (linear !== 'yes' && linear !== 'no') {
      findings.add(
        'itemNoted',
        WARN_SPINE_LINEAR_VARIANT,
        item.path,
        `OPF spine 的 linear 取值不是 yes/no（按缺省 yes 读这一条）：${linear}（${idref}）`,
      )
    }
    out.push({
      idref,
      path: item.path,
      // 只有明确的 no 才算补充文档：写歪的值按缺省 yes 读（与上面那条痕说的是同一件事）
      linear: linear !== 'no',
      properties: (attrOf(itemref, 'properties') ?? '')
        .trim()
        .split(/\s+/)
        .filter((p) => p !== ''),
    })
  }
  return out
}

/**
 * 包声明层面就能判定的「不支持」：固定版式与主序列脚本。半径按**声明的主语**分：包级声明（整本固定版式）是书级
 * 事实，仍拒；逐文档声明只说「这一份排不动 / 要靠脚本」，交回痕与 `unreadableSpineDocs`，由编排层落空页。
 */
function assertSupported(
  metadata: Element | null,
  spineItems: readonly EpubSpineItem[],
  manifest: ReadonlyMap<string, EpubManifestItem>,
  opfPath: string,
  budget: XmlBudget,
  findings: FindingLog,
): ReadonlySet<string> {
  const unreadable = new Set<string>()
  for (const meta of metadata === null ? [] : childElements(metadata, 'meta')) {
    // EPUB3：meta property="rendition:layout">pre-paginated
    if (attrOf(meta, 'property') === 'rendition:layout' && textOf(meta, budget).trim() === 'pre-paginated') {
      rejectBook(`EPUB 声明固定版式（rendition:layout=pre-paginated），本插件只支持流式排版：${opfPath}`)
    }
    // EPUB2 时代包的固定版式声明写法：meta name="fixed-layout" content="true"
    if (attrOf(meta, 'name') === 'fixed-layout' && attrOf(meta, 'content') === 'true') {
      rejectBook(`EPUB 声明固定版式（meta name="fixed-layout" content="true"），本插件只支持流式排版：${opfPath}`)
    }
  }
  for (const entry of spineItems) {
    // 逐文档固定版式声明（itemref properties）只说「这一份排不动」：按流式读它、留痕，不判整本死刑
    if (entry.properties.includes('rendition:layout-pre-paginated')) {
      findings.add(
        'documentDegraded',
        WARN_FIXED_LAYOUT_DOC,
        entry.path,
        '文档声明为固定版式（itemref properties="rendition:layout-pre-paginated"），已按流式读（这一页的版式可能失真）',
      )
    }
    if (!entry.linear) continue // 补充文档里的脚本不接进阅读流，不属于「主内容」
    const item = manifest.get(entry.idref)
    if (item !== undefined && item.properties.includes('scripted')) {
      // 这一份要靠脚本才动得了：读端不执行书内脚本，交回「读不出」这份事实，由编排层落空页
      findings.add(
        'blankDocument',
        WARN_SCRIPTED_DOC,
        item.path,
        '主序列文档声明为 scripted（本插件不执行书内脚本，这一页读不出正文）',
      )
      unreadable.add(item.path)
    }
  }
  return unreadable
}

/** 封面候选：EPUB3 的 cover-image 优先，其次 EPUB2 的 meta name="cover" 指向的 manifest 项 */
export function coverCandidates(
  manifest: ReadonlyMap<string, EpubManifestItem>,
  metadata: Element | null,
): EpubManifestItem[] {
  const out: EpubManifestItem[] = []
  const seen = new Set<string>()
  const add = (item: EpubManifestItem | undefined): void => {
    if (item === undefined || seen.has(item.id)) return
    seen.add(item.id)
    out.push(item)
  }
  for (const item of manifest.values()) if (item.properties.includes('cover-image')) add(item)
  if (metadata !== null) {
    for (const meta of childElements(metadata, 'meta')) {
      if (attrOf(meta, 'name') !== 'cover') continue
      const id = attrOf(meta, 'content')
      add(id === null ? undefined : manifest.get(id))
    }
  }
  return out
}
/** 取第一个非空的直接子元素文本（dc:title 这类可能有多条化名，第一条空的跳过） */
function firstText(parent: Element | null, local: string, budget: XmlBudget): string | null {
  if (parent === null) return null
  for (const el of childElements(parent, local)) {
    const text = textOf(el, budget).trim()
    if (text !== '') return text
  }
  return null
}
