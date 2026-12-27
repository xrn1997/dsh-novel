import type { SaxesTagNS } from 'saxes'
import type { ImageBinding } from '@dsh-novel/epub/documents.js'
import { hasVisibleContent } from '@dsh-novel/epub/documents.js'
import type { ContentNode, ContentTag } from '@dsh-novel/shared/wire.js'
import {
  WORD,
  checkTypes,
  enabled,
  headingLevel,
  mergeToggle,
  outline,
  partName,
  readPart,
  readProperties,
  relationAttribute,
  relationships,
  wordAttribute,
  wordStyles,
  type DocxJob,
  type ReadPart,
  type Relationships,
  type WordStyle,
} from '@dsh-novel/server/services/local/docx-parts.js'
import { WordBlocks, numbering } from '@dsh-novel/server/services/local/docx-blocks.js'
import type { RichDocument } from './rich-document.js'

type ElementNode = Extract<ContentNode, { kind: 'element' }>
type LinkNode = Extract<ContentNode, { kind: 'link' }>
interface Note {
  id: string
  kind: 'f' | 'e'
  label: string
  firstRef: string
  marks: ElementNode[]
}
interface Book {
  job: DocxJob
  doc: RichDocument
  styles: ReturnType<typeof wordStyles>
  format: ReturnType<typeof numbering>
  typeOf: (part: string) => string
  read: ReadPart
  notes: Map<string, Note>
  images: Map<string, ImageBinding | null>
  bookmarks: Map<string, string>
  claimed: Set<string>
}
interface Run {
  depth: number
  style?: WordStyle | undefined
  hidden?: boolean
  bold?: boolean
  italic?: boolean
  children: ContentNode[]
}
interface Paragraph {
  style: string
  hasImage?: true
  heading?: number
  numId?: string
  level?: number
  children: ContentNode[]
}
interface Picture {
  depth: number
  alt: string
  itemAlt: string
  items: Array<{ id: string; alt: string }>
  textboxDepth: number
  textboxStyle: string | null
  textboxRun: Run | undefined
  textboxInT: boolean
  textboxCurrent: string[]
  textboxParagraphs: string[]
}

const DRAWING = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
])
const PICTURE = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/picture',
  'http://purl.oclc.org/ooxml/drawingml/picture',
])
const FRAME = new Set([
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing',
])
const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const OMIT = new Set([
  'del',
  'moveFrom',
  'pPrChange',
  'rPrChange',
  'tblPrChange',
  'trPrChange',
  'tcPrChange',
  'tblGridChange',
  'sectPrChange',
])
const headingTags: ContentTag[] = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']
const text = (value: string): ContentNode => ({ kind: 'text', text: value })
type PartKind = 'body' | 'footnotes' | 'endnotes'

function altOf(tag: SaxesTagNS): string {
  return tag.attributes.descr?.value.trim() || tag.attributes.title?.value.trim() || ''
}

/** 正文、脚注与尾注都用同一套 SAX 事件转段落、表格和文字片段，修订前的属性与隐藏片段不参与引用清点。 */
class WordBody {
  private readonly book: Book
  private readonly doc: RichDocument
  private readonly partKind: PartKind
  private readonly pending: ContentNode[] = []
  private readonly deferredTextboxes: string[] = []
  private readonly images: { node: ElementNode; id: string; alt: string }[] = []
  readonly notes = new Map<string, ContentNode[]>()
  private uri = ''
  private seenBody = false
  private blocks: WordBlocks | undefined
  private note: Note | undefined
  private skipDepth = 0
  private picture: Picture | undefined
  private mathDepth = 0
  private mathInText = false
  private mathText: string[] = []
  private p: Paragraph | undefined
  private run: Run | undefined
  private link: LinkNode | undefined
  private inText = false

  constructor(book: Book, partKind: PartKind = 'body') {
    this.book = book
    this.doc = book.doc
    this.partKind = partKind
  }

  parse(data: Uint8Array): void {
    const label = this.partKind === 'footnotes' ? '脚注' : this.partKind === 'endnotes' ? '尾注' : 'word/document.xml'
    readPart(
      this.book.job,
      data,
      label,
      (tag, depth) => this.open(tag, depth),
      (tag, depth) => this.close(tag, depth),
      (chunk) => {
        if (this.picture?.textboxInT) this.picture.textboxCurrent.push(chunk)
        else if (this.mathInText) this.mathText.push(chunk)
        else if (this.inText) this.run?.children.push(text(chunk))
      },
    )
    if (this.partKind === 'body' && !this.seenBody) throw new Error('DOCX 缺少正文')
  }

  private start(tag: SaxesTagNS): void {
    if (tag.uri !== this.uri) return
    if (this.partKind === 'footnotes' || this.partKind === 'endnotes') {
      const expected = this.partKind === 'footnotes' ? 'footnote' : 'endnote'
      if (tag.local !== expected) return
      const type = wordAttribute(tag, 'type')
      const prefix = this.partKind === 'footnotes' ? 'f' : 'e'
      const note = this.book.notes.get(`${prefix}:${wordAttribute(tag, 'id')}`)
      if (!note || (type && type !== 'normal') || this.notes.has(note.id)) return
      this.note = note
      const root: ContentNode[] = []
      this.notes.set(note.id, root)
      this.blocks = new WordBlocks(this.doc, root, this.book.format)
    } else if (tag.local === 'body') {
      if (this.seenBody) throw new Error('DOCX 含多个正文')
      this.seenBody = true
      this.blocks = new WordBlocks(this.doc, this.doc.blocks, this.book.format)
    }
  }

  private style(id: string): WordStyle | undefined {
    const style = this.book.styles.byId.get(id)
    if (!style && id && !headingLevel(id) && !/^(?:title|author|normal)$/i.test(id))
      this.doc.loss('docx-styles', '部分 DOCX 样式缺失，保留正文直接标记')
    return style
  }

  /** 文档默认值先于段落、字符样式生效。直接格式的显式开关具有最终决定权。 */
  private runFlag(run: Run, paragraph: string, key: 'hidden' | 'bold' | 'italic'): boolean {
    const { defaults, byId } = this.book.styles
    const base = mergeToggle(defaults[key], byId.get(paragraph)?.[key])
    return run[key] ?? Boolean(mergeToggle(base, run.style?.[key]))
  }

  private anchor(name: string): string {
    const id = this.book.bookmarks.get(name) ?? this.doc.anchor()
    this.book.bookmarks.set(name, id)
    return id
  }

  private open(tag: SaxesTagNS, depth: number): void {
    const name = tag.local
    if (depth === 1) {
      const rootName = this.partKind === 'body' ? 'document' : this.partKind
      if (!WORD.has(tag.uri) || name !== rootName) throw new Error('DOCX 正文不是 Word 文档')
      this.uri = tag.uri
      return
    }
    if (depth === 2) {
      this.start(tag)
      return
    }
    if (!this.blocks || this.skipDepth) return
    // 文本框是独立的段落流，内层 run 也须通过正文的隐藏判定，不能覆盖外层绘图所在的 run。
    const box = this.picture?.textboxDepth ? this.picture : undefined
    const run = box ? box.textboxRun : this.run
    const p = this.p
    if (run && depth === run.depth + 1 && name !== 'rPr') {
      if (this.runFlag(run, (box ? box.textboxStyle : p?.style) ?? '', 'hidden')) {
        this.skipDepth = run.depth
        if (box) box.textboxRun = undefined
        else this.run = undefined
        return
      }
    }
    if (name === 'Fallback') {
      this.skipDepth = depth
      return
    }
    if (this.mathDepth) {
      if (tag.uri === MATH && name === 't') this.mathInText = true
      return
    }
    if (tag.uri === this.uri && (!this.picture || box)) {
      if (OMIT.has(name)) {
        this.skipDepth = depth
        return
      }
      if (run && name === 'rStyle') {
        run.style = this.style(wordAttribute(tag))
        return
      }
      if (run && name === 'vanish') {
        run.hidden = enabled(tag)
        return
      }
    }
    if (this.picture) {
      const pic = this.picture
      if (pic.textboxDepth) {
        if (tag.uri === this.uri) {
          if (name === 'p') {
            pic.textboxStyle = this.book.styles.paragraph
            pic.textboxCurrent = []
          } else if (name === 'pStyle') {
            pic.textboxStyle = wordAttribute(tag)
          } else if (name === 'r' && pic.textboxStyle !== null) {
            pic.textboxRun = { depth, style: this.book.styles.character, children: [] }
          } else if (name === 't' && run) {
            pic.textboxInT = true
          } else if (name === 'tab' && run) {
            pic.textboxCurrent.push('\t')
          } else if (name === 'noBreakHyphen' && run) {
            pic.textboxCurrent.push('\u2011')
          } else if ((name === 'br' || name === 'cr') && run) {
            pic.textboxCurrent.push('\n')
          }
        }
        return
      }
      if (name === 'txbxContent' && tag.uri === this.uri) {
        pic.textboxDepth = depth
        return
      }
      if (name === 'docPr' && FRAME.has(tag.uri)) {
        const value = altOf(tag)
        if (value) pic.alt = value
      }
      if (name === 'cNvPr' && PICTURE.has(tag.uri)) {
        pic.itemAlt = altOf(tag)
      }
      if (name === 'blip' && DRAWING.has(tag.uri)) {
        pic.items.push({ id: relationAttribute(tag, 'embed'), alt: pic.itemAlt || pic.alt })
        pic.itemAlt = ''
      }
      if (name === 'imagedata' && tag.uri === 'urn:schemas-microsoft-com:vml') {
        pic.items.push({ id: relationAttribute(tag, 'id'), alt: pic.itemAlt || pic.alt })
        pic.itemAlt = ''
      }
      return
    }
    if (tag.uri === MATH && (name === 'oMath' || name === 'oMathPara')) {
      this.mathDepth = depth
      this.mathText = []
      return
    }
    if (tag.uri !== this.uri) return
    switch (name) {
      case 'p':
        if (p) throw new Error('DOCX 段落嵌套错误')
        this.p = { style: this.book.styles.paragraph, children: this.pending.splice(0) }
        return
      case 'pStyle':
        if (p) p.style = wordAttribute(tag)
        return
      case 'outlineLvl':
        if (p) p.heading = outline(tag)
        return
      case 'numId':
        if (p) p.numId = wordAttribute(tag)
        return
      case 'ilvl':
        if (p) p.level = Number(wordAttribute(tag))
        return
      case 'r':
        this.run = { depth, style: this.book.styles.character, children: [] }
        return
      case 'b':
        if (run) run.bold = enabled(tag)
        return
      case 'i':
        if (run) run.italic = enabled(tag)
        return
      case 't':
        this.inText = !!run
        return
      case 'tab':
        run?.children.push(text('\t'))
        return
      case 'noBreakHyphen':
        run?.children.push(text('\u2011'))
        return
      case 'br':
      case 'cr':
        run?.children.push({ kind: 'break', id: this.doc.id() })
        return
      case 'bookmarkStart': {
        const key = wordAttribute(tag, 'name')
        if (!key || this.book.claimed.has(key)) return
        this.book.claimed.add(key)
        this.blocks.retainCell()
        const marker = this.doc.element('span')
        marker.id = this.anchor(key)
        const dest = p?.children ?? this.pending
        dest.push(marker)
        return
      }
      case 'hyperlink': {
        const name = wordAttribute(tag, 'anchor')
        if (!p || !name || relationAttribute(tag, 'id')) {
          this.doc.loss('docx-link', '外部链接或未识别的链接只保留文字')
          return
        }
        this.link = {
          kind: 'link',
          id: this.doc.id(),
          role: 'normal',
          target: { kind: 'chapter', index: 0, anchorId: this.anchor(name) },
          children: [],
        }
        p.children.push(this.link)
        return
      }
      case 'footnoteReference':
        if (run && this.partKind === 'body') this.cite(run, 'f', wordAttribute(tag, 'id'))
        return
      case 'endnoteReference':
        if (run && this.partKind === 'body') this.cite(run, 'e', wordAttribute(tag, 'id'))
        return
      case 'footnoteRef':
        if (run && this.note && this.partKind === 'footnotes') this.backlink(run, this.note)
        return
      case 'endnoteRef':
        if (run && this.note && this.partKind === 'endnotes') this.backlink(run, this.note)
        return
      case 'drawing':
      case 'pict':
        this.picture = {
          depth,
          alt: '',
          itemAlt: '',
          items: [],
          textboxDepth: 0,
          textboxStyle: null,
          textboxRun: undefined,
          textboxInT: false,
          textboxCurrent: [],
          textboxParagraphs: [],
        }
        return
      case 'object':
      case 'altChunk':
        this.doc.loss('docx-media', '无法显示的嵌入对象已略过')
        this.skipDepth = depth
        return
      default:
        this.blocks.open(tag)
    }
  }

  private backlink(run: Run, note: Note): void {
    run.children.push({
      kind: 'link',
      id: this.doc.id(),
      role: 'backlink',
      target: { kind: 'chapter', index: 0, anchorId: note.firstRef },
      children: [text(note.label)],
    })
  }

  private close(tag: SaxesTagNS, depth: number): void {
    if (this.skipDepth) {
      if (depth === this.skipDepth) this.skipDepth = 0
      return
    }
    if (this.mathDepth) {
      if (tag.uri === MATH && tag.local === 't') this.mathInText = false
      if (depth === this.mathDepth) {
        const value = this.mathText.join('').trim()
        this.mathDepth = 0
        this.mathInText = false
        this.mathText = []
        if (value) {
          this.doc.loss('docx-math', '公式仅保留纯文本，排版无法还原')
          const dest = this.run?.children ?? this.link?.children ?? this.p?.children
          if (dest) dest.push(text(value))
          else this.blocks?.paragraph(this.doc.element('p', [text(value)]), undefined, 0)
        }
      }
      return
    }
    if (this.picture) {
      const pic = this.picture
      if (pic.textboxDepth) {
        if (tag.uri === this.uri) {
          if (tag.local === 't') pic.textboxInT = false
          else if (tag.local === 'r') pic.textboxRun = undefined
          else if (tag.local === 'p' && pic.textboxStyle !== null) {
            const line = pic.textboxCurrent.join('').trim()
            if (line) pic.textboxParagraphs.push(line)
            pic.textboxStyle = null
            pic.textboxCurrent = []
          }
        }
        if (depth === pic.textboxDepth) pic.textboxDepth = 0
      }
      if (pic.depth === depth) {
        this.finishPicture(pic)
        this.picture = undefined
      }
      return
    }
    if (tag.uri !== this.uri || !this.blocks) return
    if (depth === 2) {
      this.flushDeferredTextboxes(this.blocks)
      this.blocks = undefined
      this.note = undefined
      this.pending.length = 0
      return
    }
    switch (tag.local) {
      case 't':
        this.inText = false
        break
      case 'hyperlink':
        this.link = undefined
        break
      case 'r':
        if (this.run && this.p) this.finishRun(this.run, this.p)
        this.run = undefined
        break
      case 'p':
        if (this.p) this.finishParagraph(this.p, this.blocks)
        this.p = undefined
        this.flushDeferredTextboxes(this.blocks)
        break
      default:
        this.blocks.close(tag.local)
    }
  }

  private finishPicture(pic: Picture): void {
    if (pic.textboxParagraphs.length > 0) {
      this.doc.loss('docx-textbox', '文本框内容已按正文保留，浮动排版无法还原')
      for (const line of pic.textboxParagraphs) this.deferredTextboxes.push(line)
    }
    if (pic.items.length > 0) {
      // 图片到关系绑定时才填入占位节点。没有替代文字也不能把整段当成重复书目。
      if (this.p) this.p.hasImage = true
      this.blocks?.retainCell()
      for (const { id, alt } of pic.items) {
        const node = this.doc.element('span', alt ? [text(alt)] : [])
        this.run?.children.push(node)
        this.images.push({ node, id, alt })
      }
      return
    }
    if (pic.textboxParagraphs.length === 0) {
      if (pic.alt) {
        this.blocks?.retainCell()
        this.run?.children.push(this.doc.element('span', [text(pic.alt)]))
      }
      this.doc.loss('docx-media', '图表、图形或不支持的绘图对象已略过，仅保留替代文字')
    }
  }

  private flushDeferredTextboxes(blocks: WordBlocks): void {
    if (this.deferredTextboxes.length === 0) return
    for (const line of this.deferredTextboxes.splice(0)) {
      const parts = line.split('\n')
      const children: ContentNode[] = []
      parts.forEach((part, index) => {
        if (index > 0) children.push({ kind: 'break', id: this.doc.id() })
        if (part) children.push(text(part))
      })
      if (children.length > 0) blocks.paragraph(this.doc.element('p', children), undefined, 0)
    }
  }

  private finishRun(run: Run, p: Paragraph): void {
    if (!run.children.length) return
    let nodes = run.children
    if (this.runFlag(run, p.style, 'italic')) nodes = [this.doc.element('em', nodes)]
    if (this.runFlag(run, p.style, 'bold')) nodes = [this.doc.element('strong', nodes)]
    const dest = this.link?.children ?? p.children
    for (const node of nodes) dest.push(node)
  }
  private finishParagraph(p: Paragraph, blocks: WordBlocks): void {
    if (!p.children.length) return
    const style = this.style(p.style)
    if (this.partKind === 'body' && !p.hasImage && this.doc.consumeTitleParagraph(style?.name ?? p.style, p.children))
      return
    const level = p.heading ?? style?.heading ?? headingLevel(p.style) ?? 0
    const node = this.doc.element(level ? (headingTags[level - 1] ?? 'h6') : 'p', p.children)
    if (level > 6) this.doc.headingLevels.set(node.id, level)
    blocks.paragraph(node, p.numId ?? style?.numId, p.level ?? style?.level ?? 0)
  }

  private cite(run: Run, kind: 'f' | 'e', key: string): void {
    if (!key) {
      this.doc.loss('docx-note', kind === 'e' ? '尾注缺少标识，无法显示' : '脚注缺少标识，无法显示')
      return
    }
    const ref = this.doc.id()
    const mapKey = `${kind}:${key}`
    const note: Note = this.book.notes.get(mapKey) ?? {
      id: `d${this.book.job.maxChapters + this.book.notes.size}`,
      kind,
      label: `[${this.book.notes.size + 1}]`,
      firstRef: ref,
      marks: [],
    }
    this.book.notes.set(mapKey, note)
    const mark = this.doc.element('sup', [
      {
        kind: 'link',
        id: ref,
        role: 'noteref',
        target: { kind: 'supplement', documentId: note.id, anchorId: null },
        children: [text(note.label)],
      },
    ])
    note.marks.push(mark)
    run.children.push(mark)
  }

  async bindImages(rels: Relationships): Promise<void> {
    const { read, typeOf, images } = this.book
    for (const { node, id, alt } of this.images) {
      const rel = rels.get(id)
      const path = rel?.type === 'image' ? rel.path : null
      if (path && !images.has(path)) {
        const type = typeOf(path)
        const data = type.startsWith('image/') ? await read(path, true) : null
        images.set(path, data ? this.doc.image(Buffer.from(data.buffer, data.byteOffset, data.byteLength), type) : null)
      }
      const binding = path && images.get(path)
      if (binding) node.children = [{ kind: 'image', id: this.doc.id(), alt, ...binding }]
      else this.doc.loss('docx-media', '内嵌图片缺失、损坏、格式不支持或指向外部，仅保留替代文字')
    }
  }
}

async function loadNotesPart(
  book: Book,
  rels: Relationships,
  kind: 'f' | 'e',
  partKind: 'footnotes' | 'endnotes',
): Promise<void> {
  const wanted = Array.from(book.notes.values()).filter((n) => n.kind === kind)
  if (wanted.length === 0) return
  const name = partName(rels, partKind)
  const data = name && (await book.read(name))
  if (name && data) {
    const notes = new WordBody(book, partKind)
    try {
      notes.parse(data)
    } catch {
      notes.notes.clear()
    }
    if (notes.notes.size) {
      await notes.bindImages(await relationships(book.job, book.doc, book.read, name))
      for (const [id, nodes] of notes.notes) {
        if (hasVisibleContent(nodes) && Buffer.byteLength(JSON.stringify(nodes)) + 256 <= book.job.maxChapterBytes)
          book.doc.notes.set(id, nodes)
      }
    }
  }
  for (const note of wanted) {
    if (book.doc.notes.has(note.id)) continue
    book.doc.loss(
      'docx-note',
      kind === 'e' ? '尾注缺失、损坏或过长，仅保留正文标记' : '脚注缺失、损坏或过长，仅保留正文标记',
    )
    for (const mark of note.marks) mark.children = [text(note.label)]
  }
}

export async function parseDocx(job: DocxJob, doc: RichDocument, read: ReadPart): Promise<void> {
  const typeOf = checkTypes(job)
  readProperties(job, doc, await read('docProps/core.xml'))
  const rels = await relationships(job, doc, read, 'word/document.xml')
  const optional = async (type: string) => {
    const path = partName(rels, type)
    return path ? read(path) : null
  }
  const styles = wordStyles(job, doc, await optional('styles'))
  const format = numbering(job, doc, await optional('numbering'))
  const book: Book = {
    job,
    doc,
    read,
    typeOf,
    styles,
    format,
    images: new Map(),
    notes: new Map(),
    bookmarks: new Map(),
    claimed: new Set(),
  }
  const main = new WordBody(book, 'body')
  main.parse(job.document)
  await main.bindImages(rels)
  await loadNotesPart(book, rels, 'f', 'footnotes')
  await loadNotesPart(book, rels, 'e', 'endnotes')
}
