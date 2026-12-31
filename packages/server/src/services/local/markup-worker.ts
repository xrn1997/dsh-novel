import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { load } from 'cheerio'
import type { AnyNode, Element } from 'domhandler'
import iconv from 'iconv-lite'
import { Marked, marked } from 'marked'
import { isScalar, isSeq, parseDocument } from 'yaml'
import {
  descendants,
  firstDescendant,
  isCdataNode,
  isTextNode,
  localName,
  parseXml,
  textOf,
  xmlBudget,
} from '@dsh-novel/epub/xml.js'
import { EpubDocumentError, EpubImportError } from '@dsh-novel/epub/errors.js'
import { importEpubArchive } from '@dsh-novel/epub/import.js'
import { convertXhtml, hasVisibleContent, scanXhtml, type ImageBinding } from '@dsh-novel/epub/documents.js'
import { DEFAULT_EPUB_LIMITS } from '@dsh-novel/epub/archive.js'
import { RichDocument } from '@dsh-novel/server/services/local/rich-document.js'
import { parseDocx } from '@dsh-novel/server/services/local/docx.js'
import { assertReadableDecodedText, decodeLocalText } from '@dsh-novel/server/services/local/text-import.js'
import type { ContentNode } from '@dsh-novel/shared/wire.js'
import type { DocxPartRequest, EpubJob, EpubPartRequest, MarkupJob, MarkupReply } from './document-workers.js'

const OMIT = new Set([
  'head',
  'script',
  'style',
  'template',
  'noscript',
  'iframe',
  'frame',
  'object',
  'embed',
  'canvas',
  'svg',
  'audio',
  'video',
  'form',
  'button',
  'select',
  'textarea',
  'input',
])

/** 只看开头有明确书目字段的 YAML。普通分隔线、损坏或无法识别的块按原文处理。
 *  只取标量和作者列表，任何别名都不展开。 */
function markdownBody(text: string, result: RichDocument): string {
  if (!text.startsWith('---')) return text
  const head = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*\r?\n/.exec(text.slice(0, 64 * 1024))
  if (!head?.[1]) return text
  const meta = parseDocument(head[1], { schema: 'failsafe', resolveKnownTags: false, prettyErrors: false })
  if (meta.errors.length || meta.warnings.length) return text
  const title = meta.get('title')
  const author = meta.get('author')
  const authors = isSeq(author)
    ? author.items.flatMap((item: unknown) => (isScalar(item) && typeof item.value === 'string' ? [item.value] : []))
    : typeof author === 'string'
      ? [author]
      : []
  result.title = typeof title === 'string' ? title.trim().slice(0, 512) || null : null
  result.author =
    authors
      .map((a) => a.trim())
      .filter(Boolean)
      .join('、')
      .slice(0, 512) || null
  return result.title || result.author ? text.slice(head[0].length) : text
}

const DATA_IMAGE_RE = /^data:(image\/(?:png|jpe?g|gif|webp))(?:;[^;,]+)*;base64,/i
interface MarkdownFootnote {
  readonly order: number
  readonly documentId: string
  readonly firstRefId: string
  readonly markdown: string
}

/** 由 marked 先识别块、再识别行内内容。脚注定义可晚于引用，代码、转义和 HTML 属性不参与改写。 */
function parseMarkdown(body: string, maxChapters: number, result: RichDocument) {
  const defs = new Map<string, string>()
  const used = new Map<string, { order: number; count: number }>()
  const footnotes: MarkdownFootnote[] = []
  const parser = new Marked({
    extensions: [
      {
        name: 'footnoteDefinition',
        level: 'block',
        start(src) {
          // 定义可紧接正文。只找本段内的首个定义，遇空行即停，避免每段扫描全书。
          const next = /\n(?:[ \t]*\n| {0,3}(\[\^[^\s\]^]+\]:))/.exec(src)
          return next?.[1] ? next.index + 1 : undefined
        },
        tokenizer(src) {
          const match = /^ {0,3}\[\^([^\s\]^]+)\]:[ \t]*([^\n]*)/.exec(src)
          if (!match?.[1]) return
          const id = match[1]
          const chunks = [match[2] ?? '']
          let end = match[0].length
          // 空行仅在后面仍有缩进续段时归入本注，连续空行只扫描一次。
          const continuation = /\n((?:[ \t]*\n)*)(?: {2,4}|\t)([^\n]*)/y
          while (end < src.length) {
            continuation.lastIndex = end
            const next = continuation.exec(src)
            if (!next) break
            if (next[1]) chunks.push('')
            chunks.push(next[2] ?? '')
            end = continuation.lastIndex
          }
          if (defs.has(id)) result.loss('markup-note', '重复的脚注定义取首次出现的内容')
          else defs.set(id, chunks.join('\n').trim())
          return { type: 'space', raw: src.slice(0, end) }
        },
      },
      {
        name: 'footnoteReference',
        level: 'inline',
        tokenizer(src) {
          if (!src.startsWith('[^') || this.lexer.state.inLink || this.lexer.state.inRawBlock) return
          const match = /^\[\^([^\s\]^]+)\](?!:)/.exec(src)
          if (!match?.[1]) return
          const id = match[1]
          const markdown = defs.get(id)
          if (markdown === undefined) return
          let entry = used.get(id)
          if (!entry) {
            const order = footnotes.length + 1
            const documentId = `d${maxChapters + footnotes.length}`
            footnotes.push({ order, documentId, firstRefId: `__md_fnref_${order}_0`, markdown })
            entry = { order, count: 0 }
            used.set(id, entry)
          }
          const refId = `__md_fnref_${entry.order}_${entry.count++}`
          const text = `<sup><a id="${refId}" role="doc-noteref" href="#__md_fn_${entry.order}">[${entry.order}]</a></sup>`
          return { type: 'html', raw: match[0], text, block: false }
        },
      },
    ],
  })
  return { html: parser.parse(body, { async: false, breaks: true }), footnotes }
}

function decodeDataImage(src: string, result: RichDocument): ImageBinding | null {
  const mime = DATA_IMAGE_RE.exec(src)
  if (!mime?.[1]) return null
  const base64 = src.slice(mime[0].length).replace(/\s+/g, '')
  if (base64.length > 4 * Math.ceil(DEFAULT_EPUB_LIMITS.entryBytes / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64))
    return null
  return result.image(Buffer.from(base64, 'base64'), mime[1])
}

function degradeBrokenSupplements(nodes: ContentNode[], valid: ReadonlySet<string>): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (!node) continue
    if ('children' in node) degradeBrokenSupplements(node.children, valid)
    if (node.kind === 'link' && node.target.kind === 'supplement' && !valid.has(node.target.documentId)) {
      nodes[i] = {
        kind: 'element',
        id: node.id,
        tag: 'span',
        children: node.children,
        rowSpan: null,
        colSpan: null,
        start: null,
        value: null,
      }
    }
  }
}

/** 声明在文件头内预读。借 HTML 解析器排除注释、脚本里的示例标签，不在任意正文里搜索 charset。
 *  BOM 优先，其次为 XHTML 的 XML 声明和 HTML 的 meta，最后才按普通文本探测。 */
function decodeHtml(bytes: Buffer, xhtml: boolean, result: RichDocument): { text: string; encoding: string } {
  const prefix = bytes.subarray(0, 4096)
  const probe = decodeLocalText(prefix, iconv)
  const bom = probe.encoding === 'utf-8-bom' ? 'utf-8' : probe.encoding.startsWith('utf-16') ? probe.encoding : null
  const head = bom ? probe.text : prefix.toString('latin1')
  const declarations: string[] = []
  const xml = xhtml && /^<\?xml\s[^>]*?\bencoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1]
  if (xml) declarations.push(xml)
  if (/<meta[\s/>]/i.test(head)) {
    for (const meta of load(head)('head > meta').toArray()) {
      const attrs = meta.attribs
      if (attrs.charset !== undefined) declarations.push(attrs.charset)
      else if (attrs['http-equiv']?.trim().toLowerCase() === 'content-type') {
        const charset = /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/i.exec(attrs.content ?? '')?.[1]
        if (charset) declarations.push(charset)
      }
    }
  }
  let declared: TextDecoder | undefined
  for (const label of declarations) {
    let decoder: TextDecoder
    try {
      decoder = new TextDecoder(label.trim(), { fatal: true })
    } catch {
      result.loss('markup-encoding', '无法识别字符编码声明，已忽略该声明')
      continue
    }
    const prior = bom ?? declared?.encoding
    if (prior && prior !== decoder.encoding && !(prior.startsWith('utf-16') && /^utf-16$/i.test(label.trim())))
      result.loss('markup-encoding', '字符编码声明与文件头或先前声明冲突，已忽略该声明')
    declared ??= decoder
  }
  if (!bom && declared) {
    try {
      return { text: declared.decode(bytes), encoding: declared.encoding }
    } catch {
      result.loss('markup-encoding', '文件内容与声明的字符编码不符，已重新探测编码')
    }
  }
  return decodeLocalText(bytes, iconv)
}

function parseMarkup(job: Extract<MarkupJob, { format: 'html' | 'markdown' }>, result: RichDocument): void {
  const bytes = readFileSync(job.file)
  const { text, encoding } =
    job.format === 'html' ? decodeHtml(bytes, job.xhtml, result) : decodeLocalText(bytes, iconv)
  assertReadableDecodedText(text)
  result.encoding = encoding
  const { html, footnotes } =
    job.format === 'markdown'
      ? parseMarkdown(markdownBody(text, result), job.maxChapters, result)
      : { html: text, footnotes: [] }
  const budget = xmlBudget('正文', job, 'content')
  const root = job.xhtml ? parseXml(html, budget) : load(html)('html').get(0)
  if (!root || localName(root.name) !== 'html') throw new Error('HTML 缺少正文')
  const body = firstDescendant(root, 'body', budget)
  if (!body) throw new Error('HTML 缺少正文')
  const head = firstDescendant(root, 'head', budget)
  if (head) {
    const title = firstDescendant(head, 'title', budget)
    if (title) result.title ??= textOf(title, budget).trim().slice(0, 512) || null
    const author = descendants(head, 'meta', budget).find((meta) => meta.attribs.name === 'author')
    result.author ??= author?.attribs.content?.trim().slice(0, 512) || null
  }
  let nodes = 0
  const overBudget = new Error('文档层级或节点数超过导入预算')
  let atFront = true
  const slugs = new Map<string, number>()
  const titleAnchors = new Set<string>()
  const figures: string[] = []
  const hidden = (node: Element): boolean => {
    const attrs = node.attribs
    return (
      Object.hasOwn(attrs, 'hidden') ||
      attrs['aria-hidden']?.toLowerCase() === 'true' ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b/i.test(attrs.style ?? '')
    )
  }
  // 先按单文件 HTML 的口径过滤隐藏、交互内容。清点和绑定只能看过滤后的同一棵树。
  const keep = (node: AnyNode, depth: number, parentTag = ''): boolean => {
    if (++nodes > job.nodes || depth > job.depth) throw overBudget
    if (isTextNode(node)) {
      if (node.data.trim()) atFront = false
      return true
    }
    if (isCdataNode(node)) {
      if (textOf(node, budget).trim()) atFront = false
      return true
    }
    if (!('attribs' in node)) return false
    const tag = localName(node.name).toLowerCase()
    // <picture> 内的 <source> 仅用于响应式候选，兜底 <img> 在同容器内，不误报活动内容。
    if (tag === 'source' && parentTag === 'picture') return false
    if (OMIT.has(tag) || hidden(node)) {
      result.loss('markup-skipped', '已略过隐藏内容或不支持的嵌入内容')
      return false
    }
    const wasFront = atFront
    node.children = node.children.filter((child) => keep(child, depth + 1, tag))
    const heading = /^h[1-6]$/.test(tag)
    if (
      wasFront &&
      (heading || tag === 'p') &&
      node.children.every(isTextNode) &&
      result.isTitlePageField(node.attribs.class ?? '', textOf(node, budget))
    ) {
      if (node.attribs.id) titleAnchors.add(node.attribs.id)
      atFront = true
      return false
    }
    if (tag === 'img') atFront = false
    // figure 与一般容器都归为 div。临时锚名不会出现在正文里，让图和图注在分章时仍是完整的块。
    if (tag === 'figure') {
      node.attribs.id ||= `\0figure${nodes}`
      figures.push(node.attribs.id)
    }
    // Markdown 标题默认没有 id，给常用的 #章节名 链接建本篇别名。重复标题以 -1、-2 区分。
    if (job.format === 'markdown' && heading && !node.attribs.id) {
      const slug = textOf(node, budget)
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
        .replace(/\s+/g, '-')
      if (slug) {
        const nth = slugs.get(slug) ?? 0
        slugs.set(slug, nth + 1)
        node.attribs.id = nth ? `${slug}-${nth}` : slug
      }
    }
    return true
  }
  if (!keep(body, 0)) throw new Error('文档没有可读正文')
  const scan = scanXhtml(root, budget, () => result.anchor())
  if (scan.duplicates.length) result.loss('markup-anchor', '重复锚点取首次出现的位置', scan.duplicates.length)
  const images = new Map<string, ImageBinding | null>()
  const fnByAnchor = new Map(footnotes.map((fn) => [`__md_fn_${fn.order}`, fn]))
  const convert = (element: Element, source: typeof scan): ContentNode[] => {
    for (const src of source.images) {
      if (!images.has(src)) images.set(src, decodeDataImage(src, result))
    }
    const converted = convertXhtml(element, {
      anchors: source.anchors,
      budget,
      nextNodeId: () => result.id(),
      resolveLink: (href) => {
        if (!href.startsWith('#')) {
          result.loss('markup-external', '外部链接只保留可见文字')
          return null
        }
        let fragment = href.slice(1)
        try {
          fragment = decodeURIComponent(fragment)
        } catch {
          result.loss('document-link', '无法定位的内链仅保留文字')
          return null
        }
        const fn = source === scan ? fnByAnchor.get(fragment) : undefined
        if (fn) return { kind: 'supplement', documentId: fn.documentId, anchorId: null }
        if (!fragment || fragment === scan.documentAnchor || titleAnchors.has(fragment))
          return { kind: 'chapter', index: 0, anchorId: null }
        const anchorId = scan.anchors.get(fragment) ?? source.anchors.get(fragment)
        if (anchorId) return { kind: 'chapter', index: 0, anchorId }
        result.loss('document-link', '无法定位的内链仅保留文字')
        return null
      },
      resolveImage: (src) => {
        const image = images.get(src)
        if (!image) result.loss('markup-image', '图片未随原件提供或无法读取，仅保留替代文字')
        return image ?? null
      },
    })
    for (const finding of converted.findings) {
      if (finding.code === 'epub-img-without-src')
        result.loss('markup-image', '图片缺少内容，仅保留替代文字', finding.count)
      else result.loss('markup-skipped', '已略过隐藏内容、活动属性或不支持的嵌入内容', finding.count)
    }
    return converted.nodes
  }
  const main = convert(root, scan)
  if (footnotes.length > 0) {
    atFront = false
    const validSupplements = new Set<string>()
    for (const fn of footnotes) {
      let noteNodes: ContentNode[] = []
      if (fn.markdown && nodes < job.nodes) {
        const $note = load(marked.parse(fn.markdown, { async: false, breaks: true }))
        const noteBody = $note('body').first().get(0)
        const noteRoot = $note('html').first().get(0)
        try {
          if (noteBody && noteRoot && keep(noteBody, 0))
            noteNodes = convert(
              noteRoot,
              scanXhtml(noteRoot, budget, () => result.anchor()),
            )
        } catch (error) {
          // 单注超深只取消该引用。累计节点预算不重置，图片落盘错误仍向上报。
          if (error !== overBudget && !(error instanceof EpubDocumentError)) throw error
        }
      }
      if (!hasVisibleContent(noteNodes)) {
        result.loss('markup-note', '脚注内容缺失或超过解析上限，仅保留正文标记')
        continue
      }
      const refAnchor = scan.anchors.get(fn.firstRefId)
      if (refAnchor) {
        noteNodes.unshift(
          result.element('p', [
            {
              kind: 'link',
              id: result.id(),
              role: 'backlink',
              target: { kind: 'chapter', index: 0, anchorId: refAnchor },
              children: [{ kind: 'text', text: `[${fn.order}]` }],
            },
          ]),
        )
      }
      if (Buffer.byteLength(JSON.stringify(noteNodes)) + 256 <= job.maxChapterBytes) {
        result.notes.set(fn.documentId, noteNodes)
        validSupplements.add(fn.documentId)
      } else {
        result.loss('markup-note', '脚注内容缺失或过长，仅保留正文标记')
      }
    }
    if (validSupplements.size < footnotes.length) degradeBrokenSupplements(main, validSupplements)
  }
  const groups = new Set<string>()
  for (const figure of figures) {
    const id = scan.anchors.get(figure)
    if (id) groups.add(id)
  }
  result.flow(main, groups)
}

async function run(job: MarkupJob | EpubJob): Promise<void> {
  const port = parentPort
  if (!port) throw new Error('图文导入仅在工作线程中运行')
  if (job.format === 'epub') {
    // 两遍按需向同一归档请求条目。只回传索引，DOM 和完整正文不跨线程复制。
    const epub = await importEpubArchive(
      {
        entries: job.entries,
        read: (part, cap) =>
          new Promise<Buffer>((resolve) => {
            port.once('message', (bytes: Uint8Array) =>
              resolve(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)),
            )
            port.postMessage({ part, cap } satisfies EpubPartRequest)
          }),
      },
      job.output,
    )
    port.postMessage({ epub })
    return
  }
  const result = new RichDocument(job)
  if (job.format === 'docx')
    await parseDocx(
      job,
      result,
      (part, media = false) =>
        new Promise((resolve) => {
          port.once('message', resolve)
          port.postMessage({ part, media } satisfies DocxPartRequest)
        }),
    )
  else parseMarkup(job, result)
  port.postMessage(result.finish())
}

const job = workerData as MarkupJob | EpubJob
try {
  await run(job)
} catch (error) {
  // 不把底层文件系统错误与绝对路径回显给客户端。
  if (error instanceof Error && 'code' in error) throw error
  if (job.format === 'epub') {
    // 只转递导入器已经判定的书级错误，未知运行时异常仍走服务错误。
    if (!(error instanceof EpubImportError) || error.constructor !== EpubImportError) throw error
    parentPort?.postMessage({ error: error.message } satisfies MarkupReply)
  } else {
    const reason = error instanceof Error ? error.message.slice(0, 300) : '文档无法解析'
    parentPort?.postMessage({ error: `${job.format.toUpperCase()} 导入失败，${reason}` } satisfies MarkupReply)
  }
}
