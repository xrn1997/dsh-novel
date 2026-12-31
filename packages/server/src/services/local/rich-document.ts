import { closeSync, openSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { containerNode, hasVisibleContent, type ImageBinding } from '@dsh-novel/epub/documents.js'
import { DEFAULT_EPUB_LIMITS } from '@dsh-novel/epub/archive.js'
import { EpubResourceError } from '@dsh-novel/epub/errors.js'
import { validateImage } from '@dsh-novel/epub/resources.js'
import { chapterContentToText } from '@dsh-novel/shared/chapter-text.js'
import { PHRASING_TAGS } from '@dsh-novel/shared/content-tags.js'
import { CHAPTER_RE, splitChapters } from '@dsh-novel/server/services/local/text-import.js'
import type {
  ChapterContent,
  ContentNode,
  ContentTag,
  LocalImportWarning,
  ReadingTarget,
} from '@dsh-novel/shared/wire.js'
import type { RichChapter, RichMeta, RichSpan } from './local-meta.js'
import type { MarkupJob, MarkupReply } from './document-workers.js'

type ElementNode = Extract<ContentNode, { kind: 'element' }>
type Heading = NonNullable<RichChapter['headings']>[number]
interface Section {
  name: string
  generatedName?: true
  nodes: ContentNode[]
  headings: Heading[]
  titleInBody?: true
}

const blockTags = new Set<ContentTag>([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'details',
  'summary',
  'pre',
  'table',
  'ul',
  'ol',
])
const blockText = (node: ContentNode) => chapterContentToText({ kind: 'rich', documentId: '', nodes: [node] })
/** 目录上限按 UTF-16 码元计，末尾不截断代理对。 */
const headingLabel = (label: string): string => label.slice(0, 512).replace(/[\ud800-\udbff]$/, '')

/** 非交互修饰不影响扉页和大纲识别。生成正文时仍保留修饰过的标题。 */
function staticHeading(node: ContentNode): boolean {
  return (
    node.kind === 'text' ||
    (node.kind === 'element' && ['span', 'em', 'strong'].includes(node.tag) && node.children.every(staticHeading))
  )
}

function plain(node: ContentNode): boolean {
  return node.kind === 'text' || (node.kind === 'element' && node.tag === 'span' && node.children.every(plain))
}

function hasLineBreak(node: ContentNode): boolean {
  return node.kind === 'break' || ('children' in node && node.children.some(hasLineBreak))
}

function walk(nodes: ContentNode[], visit: (node: Exclude<ContentNode, { kind: 'text' }>) => void): void {
  for (const node of nodes) {
    if (node.kind === 'text') continue
    visit(node)
    if ('children' in node) walk(node.children, visit)
  }
}

/** 仅在文档流的块边界切章。引用、列表、表格、代码都是不可拆的块，容器本身的锚点随首块移动。 */
export class RichDocument {
  title: string | null = null
  author: string | null = null
  encoding: string | null = null
  readonly blocks: ContentNode[] = []
  readonly resources: RichMeta['resources'] = {}
  readonly notes = new Map<string, ContentNode[]>()
  readonly headingLevels = new Map<string, number>()
  private readonly losses = new Map<string, { code: string; message: string; count: number }>()
  private readonly aliases = new Map<string, string>()
  private readonly targets = new Map<string, ReadingTarget>()
  private serial = 0
  private imageCount = 0
  private imageBytes = 0
  private readonly job: MarkupJob

  constructor(job: MarkupJob) {
    this.job = job
  }

  /** 只发布静态光栅图。类型、容器完整性、尺寸、旋转和像素预算都沿用 EPUB 的判据。 */
  image(bytes: Buffer, mediaType: string): ImageBinding | null {
    const limits = DEFAULT_EPUB_LIMITS
    if (
      !/^image\/(?:png|jpe?g|gif|webp)$/i.test(mediaType) ||
      bytes.length > limits.entryBytes ||
      this.imageBytes + bytes.length > limits.totalBytes ||
      this.imageCount >= limits.entries
    )
      return null
    try {
      const { facts } = validateImage(bytes, {
        what: '内嵌图片',
        path: '',
        declaredMediaType: mediaType,
        imagePixels: limits.imagePixels,
        domLimits: this.job,
      })
      if (facts.kind !== 'raster') return null
      const resourceId = `r${this.imageCount++}`
      const file = resourceId + '.' + facts.ext
      writeFileSync(path.join(path.dirname(this.job.output), file), bytes, { flag: 'wx' })
      this.imageBytes += bytes.length
      this.resources[resourceId] = { file, mediaType: facts.mediaType }
      return { resourceId, width: facts.width, height: facts.height }
    } catch (error) {
      if (error instanceof EpubResourceError) return null
      throw error
    }
  }

  id(): string {
    return `n${this.serial++}`
  }
  anchor(): string {
    return `a${this.serial++}`
  }
  element(tag: ContentTag, children: ContentNode[] = []): ElementNode {
    return { ...containerNode(this.id(), children), tag }
  }
  loss(code: string, message: string, count = 1): void {
    const key = code + '\0' + message
    const existing = this.losses.get(key)
    if (existing) existing.count += count
    else this.losses.set(key, { code, message, count })
  }
  isTitlePageField(style: string, value: string): boolean {
    if (this.blocks.length) return false
    const field = style.toLowerCase()
    return (field === 'title' && value.trim() === this.title) || (field === 'author' && value.trim() === this.author)
  }
  /** 省略与书目信息重复的扉页段，但保留指向书首的书签。 */
  consumeTitleParagraph(style: string, children: ContentNode[]): boolean {
    if (this.blocks.length || !children.every(staticHeading)) return false
    if (!this.isTitlePageField(style, chapterContentToText({ kind: 'rich', documentId: '', nodes: children })))
      return false
    this.markBookStart(children)
    return true
  }
  private markBookStart(nodes: ContentNode[]): void {
    const start: ReadingTarget = { kind: 'chapter', index: 0, anchorId: null }
    walk(nodes, (node) => this.targets.set(node.id, start))
  }
  heading(text: string): void {
    if (text.trim()) this.blocks.push(this.element('h1', [{ kind: 'text', text }]))
  }

  /** 展开文章包装，只在非块级内容之间保留原来连续的空格。 */
  flow(nodes: ContentNode[], groups: ReadonlySet<string>): void {
    let inline: ContentNode[] = []
    const flush = (): void => {
      if (hasVisibleContent(inline) || inline.some((n) => n.kind !== 'text'))
        this.blocks.push(this.element('p', inline))
      inline = []
    }
    for (const node of nodes) {
      if (node.kind !== 'rule' && !(node.kind === 'element' && blockTags.has(node.tag))) {
        inline.push(node)
        continue
      }
      flush()
      if (node.kind === 'element' && node.tag === 'div' && !groups.has(node.id)) {
        const at = this.blocks.length
        this.flow(node.children, groups)
        const first = this.blocks[at]
        if (first && first.kind !== 'text') this.aliases.set(node.id, first.id)
        else this.blocks.push(node) // 空容器仍可带命名锚点，交给后面的对齐处理。
      } else this.blocks.push(node)
    }
    flush()
  }

  /** 将行内标记里的换行提到段落一级。首片保留锚点，后续片复制样式和链接目标，避免复制 ID。
   * 限制嵌套标记产生的额外节点，达到预算后在原标记内保留换行。 */
  private *inlineLines(nodes: ContentNode[]): Generator<ContentNode> {
    for (const node of nodes) {
      if (node.kind !== 'link' && !(node.kind === 'element' && PHRASING_TAGS.has(node.tag))) {
        yield node
        continue
      }
      let id = node.id
      let children: ContentNode[] = []
      for (const child of this.inlineLines(node.children)) {
        if (child.kind !== 'break' || this.serial >= this.job.nodes) {
          children.push(child)
          continue
        }
        yield { ...node, id, children }
        yield child
        children = []
        id = this.id()
      }
      yield { ...node, id, children }
    }
  }

  /** 首行保留段 ID，后续行沿用换行符 ID。 */
  private *paragraphs(block: ElementNode): Generator<ContentNode> {
    let id = block.id
    let children: ContentNode[] = []
    for (const child of this.inlineLines(block.children)) {
      if (child.kind !== 'break') {
        children.push(child)
        continue
      }
      yield { ...block, id, children }
      id = child.id
      children = []
    }
    yield { ...block, id, children }
  }

  /** 硬换行需要独立的听书段。列表项、引用和单元格可直接放行内内容，只拆它们内部的段，
   *  不复制编号或表格格子。标题与预格式块保留各自完整的排版。 */
  private *lines(nodes: ContentNode[]): Generator<ContentNode> {
    let inline: ContentNode[] = []
    const flush = (): Iterable<ContentNode> =>
      this.serial < this.job.nodes && inline.some(hasLineBreak) ? this.paragraphs(this.element('p', inline)) : inline
    for (const block of nodes) {
      if (block.kind !== 'rule' && (block.kind !== 'element' || PHRASING_TAGS.has(block.tag))) {
        inline.push(block)
        continue
      }
      if (inline.length) {
        yield* flush()
        inline = []
      }
      if (block.kind === 'element' && block.tag !== 'pre' && !/^h[1-6]$/.test(block.tag) && hasLineBreak(block)) {
        if (block.tag === 'p') {
          yield* this.paragraphs(block)
          continue
        }
        block.children = [...this.lines(block.children)]
      }
      yield block
    }
    if (inline.length) yield* flush()
  }

  /** 没有正文的命名锚点跟随下一个可见块，尤其是章名前的 <a name>。 */
  private alignAnchors(): void {
    const pending: string[] = []
    const aligned: ContentNode[] = []
    for (const block of this.lines(this.blocks)) {
      if (block.kind !== 'rule' && !hasVisibleContent([block])) {
        walk([block], (n) => pending.push(n.id))
        continue
      }
      if (block.kind !== 'text') for (const id of pending) this.aliases.set(id, block.id)
      pending.length = 0
      aligned.push(block)
    }
    this.blocks.length = 0
    for (const block of aligned) this.blocks.push(block)
    const last = aligned.at(-1)
    if (last && last.kind !== 'text') for (const id of pending) this.aliases.set(id, last.id)
  }

  /** 无结构标题时，仅把普通独立段与纯文本 pre 中的小说章名提升，不切代码围栏和表格单元格。 */
  private inferHeadings(): void {
    if (this.blocks.some((n) => n.kind === 'element' && /^h[1-6]$/.test(n.tag))) return
    const only = this.blocks.length === 1 ? this.blocks[0] : undefined
    if (
      only?.kind === 'element' &&
      only.tag === 'pre' &&
      only.children.length === 1 &&
      only.children[0]?.kind === 'text'
    ) {
      const text = only.children[0].text
      const spans = splitChapters(text, 512)
      if (spans.some((s) => s.name !== '正文') && spans.some((s) => text.slice(s.start, s.end).trim())) {
        this.blocks.length = 0
        this.targets.set(only.id, { kind: 'chapter', index: 0, anchorId: null })
        for (const span of spans) {
          if (span.name !== '正文') this.heading(span.name)
          const body = text.slice(span.start, span.end)
          if (body.trim()) this.blocks.push(this.element('pre', [{ kind: 'text', text: body }]))
        }
      }
      return
    }
    const candidates: ElementNode[] = []
    for (const node of this.blocks) {
      if (node.kind !== 'element' || node.tag !== 'p' || !node.children.every(plain)) continue
      const line = blockText(node)
      if (line.length <= 512 && CHAPTER_RE.test(line)) candidates.push(node)
    }
    if (candidates.length < this.blocks.length) for (const node of candidates) node.tag = 'h1'
  }

  /** 超过单章上限的孤立块单独降级。分段保留 UTF-16 代理对，预格式块优先在换行处分段。 */
  private *boundedBlocks(cap: number): Generator<{ block: ContentNode; bytes: number; continuation?: true }> {
    for (const block of this.blocks) {
      const bytes = Buffer.byteLength(JSON.stringify(block)) + 1
      if (bytes <= cap) {
        yield { block, bytes }
        continue
      }
      this.loss('document-block-size', '超长内容块已分段保留文字，部分排版无法保留')
      const pre = block.kind === 'element' && block.tag === 'pre'
      const text = blockText(block)
      for (let start = 0; start < text.length; ) {
        let end = Math.min(text.length, start + Math.floor((cap - 256) / 6))
        if (end < text.length) {
          const line = text.lastIndexOf('\n', end - 1)
          if (line > start + (end - start) / 2) end = line + 1
          if (/[\ud800-\udbff]/.test(text.charAt(end - 1))) end--
        }
        const part = this.element(pre ? 'pre' : 'p', [{ kind: 'text', text: text.slice(start, end) }])
        if (start === 0 && block.kind !== 'text') part.id = block.id
        yield {
          block: part,
          bytes: Buffer.byteLength(JSON.stringify(part)) + 1,
          ...(start ? { continuation: true } : {}),
        }
        start = end
      }
    }
  }

  private sections(job: MarkupJob): Section[] {
    if (!hasVisibleContent(this.blocks)) throw new Error('文档没有可读正文')
    this.alignAnchors()
    this.inferHeadings()
    const headings = new Map<ContentNode, Heading>()
    for (const node of this.blocks) {
      if (node.kind !== 'element' || !/^h[1-6]$/.test(node.tag)) continue
      const label = blockText(node).trim()
      if (label)
        headings.set(node, { id: node.id, label, level: this.headingLevels.get(node.id) ?? Number(node.tag.slice(1)) })
    }
    const highest = (): number => {
      let min = Infinity
      for (const h of headings.values()) min = Math.min(min, h.level)
      return min
    }
    let level = highest()
    const first = this.blocks[0]
    const next = this.blocks[1]
    const cover = first && headings.get(first)
    if (
      first?.kind === 'element' &&
      cover &&
      cover.level === level &&
      next &&
      headings.has(next) &&
      first.children.every(staticHeading) &&
      cover.label.length <= 512 &&
      (!this.title || this.title === cover.label) &&
      Array.from(headings.values()).filter((h) => h.level === level).length === 1
    ) {
      this.title ??= cover.label
      this.markBookStart([first])
      this.blocks.shift()
      headings.delete(first)
      level = highest()
    }
    // 文末的纯标题没有后续正文，留在当前章。全文都是标题时，也能按正文原样投影。
    const trailing = new Set<ContentNode>()
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const node = this.blocks[i]
      if (!node || node.kind === 'rule') continue
      if (node.kind !== 'element' || headings.get(node)?.level !== level || !node.children.every(plain)) break
      trailing.add(node)
    }
    // 链接在所有章号确定后才绑定，给章号增长和记录头留余量。
    const cap = Math.floor(job.maxChapterBytes * 0.9)
    const sections: Section[] = []
    let current: Section | undefined
    let used = 0
    const begin = (name?: string): Section => {
      if (sections.length >= job.maxChapters) throw new Error('文档章节数超过导入上限')
      used = 0
      // 自动分段名和截短的目录名只用于导航。长标题全文已在正文中，不再导出它的前缀。
      const section: Section = {
        name: name === undefined ? (sections.length ? `续篇 ${sections.length + 1}` : '正文') : headingLabel(name),
        ...(name === undefined || name.length > 512 ? { generatedName: true } : {}),
        nodes: [],
        headings: [],
      }
      sections.push(section)
      return section
    }
    // 开头的分隔线或两个章名之间的分隔线随第一段正文落位，不为它们建立空白章。
    const rules: ContentNode[] = []
    let ruleBytes = 0
    for (const { block, bytes, continuation } of this.boundedBlocks(cap)) {
      if (block.kind === 'rule' && !current?.nodes.length) {
        rules.push(block)
        ruleBytes += bytes
        continue
      }
      const h = headings.get(block)
      const simple = h && h.label.length <= 512 && block.kind === 'element' && block.children.every(plain)
      const previous = current && current.nodes.length === 0 ? current : undefined
      if (
        h &&
        h.level === level &&
        block.kind === 'element' &&
        !trailing.has(block) &&
        (!previous || (simple && previous.name.length + 3 + h.label.length <= 512))
      ) {
        if (previous) {
          previous.name += ` · ${h.label}`
          current = previous
        } else current = begin(h.label)
        if (simple) {
          const target: ReadingTarget = { kind: 'chapter', index: sections.length - 1, anchorId: null }
          this.targets.set(block.id, target)
          walk(block.children, (n) => this.targets.set(n.id, target))
          continue
        }
        current.titleInBody = true
      } else {
        if (!current || continuation || used + bytes > cap) current = begin()
        if (h) current.headings.push({ ...h, label: headingLabel(h.label) })
      }
      if (rules.length) {
        if (used + bytes + ruleBytes <= cap) {
          for (const rule of rules) current.nodes.push(rule)
          used += ruleBytes
        } else this.loss('document-block-size', '过多的分隔线已略过')
        rules.length = 0
        ruleBytes = 0
      }
      used += bytes
      current.nodes.push(block)
    }
    this.blocks.length = 0
    for (const [index, section] of sections.entries()) {
      walk(section.nodes, (n) => this.targets.set(n.id, { kind: 'chapter', index, anchorId: n.id }))
    }
    for (const [documentId, nodes] of this.notes)
      walk(nodes, (n) => this.targets.set(n.id, { kind: 'supplement', documentId, anchorId: n.id }))
    for (const [from, to] of Array.from(this.aliases).reverse()) {
      const target = this.targets.get(to)
      if (target) this.targets.set(from, target)
    }
    return sections
  }

  /** 内链的临时锚点只在工作线程中使用，正文与补充文档在写出前完成绑定。 */
  private bind(nodes: ContentNode[]): void {
    for (const [i, node] of nodes.entries()) {
      if ('children' in node) this.bind(node.children)
      if (node.kind !== 'link' || node.target.anchorId === null) continue
      const target = this.targets.get(node.target.anchorId)
      if (target) node.target = target
      else {
        nodes[i] = { ...containerNode(node.id, node.children), tag: 'span' }
        this.loss('document-link', '无法定位的内链仅保留文字')
      }
    }
  }

  finish(): MarkupReply {
    const job = this.job
    const sections = this.sections(job)
    const chapters: RichChapter[] = []
    const supplements: RichMeta['supplements'] = {}
    const fd = openSync(job.output, 'wx')
    let offset = 0
    const append = (documentId: string, nodes: ContentNode[], titleInBody?: true): RichSpan => {
      this.bind(nodes)
      const content: ChapterContent = { kind: 'rich', documentId, nodes, ...(titleInBody ? { titleInBody } : {}) }
      const data = JSON.stringify(content) + '\n'
      const bytes = Buffer.byteLength(data)
      if (bytes > job.maxChapterBytes || offset + bytes > job.maxBytes) throw new Error('文档正文超过导入预算')
      writeFileSync(fd, data)
      nodes.length = 0
      const start = offset
      offset += bytes
      return { documentId, start, end: offset }
    }
    try {
      for (const { name, generatedName, nodes, headings, titleInBody } of sections) {
        const span = append(`d${chapters.length}`, nodes, titleInBody)
        chapters.push({
          ...span,
          name,
          ...(generatedName ? { generatedName } : {}),
          ...(titleInBody ? { titleInBody } : {}),
          ...(headings.length ? { headings } : {}),
        })
      }
      for (const [id, nodes] of this.notes) supplements[id] = append(id, nodes)
    } finally {
      closeSync(fd)
    }
    const warnings: LocalImportWarning[] = Array.from(this.losses.values(), ({ code, message, count }) => ({
      code,
      message: count > 1 ? `${message}（${count} 处）` : message,
      resource: null,
    }))
    return {
      encoding: this.encoding,
      data: { title: this.title, author: this.author, chapters, supplements, resources: this.resources, warnings },
    }
  }
}
