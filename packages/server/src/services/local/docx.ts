import { SaxesParser, type SaxesTagNS } from 'saxes'
import { decodeEpubXml, xmlBudget } from '@dsh-novel/epub/xml.js'
import type { MarkupJob } from './documents.js'

type DocxJob = Extract<MarkupJob, { format: 'docx' }>
interface DocumentWriter {
  title: string | null
  author: string | null
  line(text: string): void
  heading(text: string): void
  isTitlePageField(style: string, text: string): boolean
  loss(code: string, message: string): void
}

const WORD = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
])
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const CORE = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties'
const DC = 'http://purl.org/dc/elements/1.1/'
const MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'

/** 在工作线程中逐元素读取 OPC 部件。共用归档的编码与结构预算，不构造整棵 Word DOM。
 *  禁止 DTD，不解析关系文件，也不请求外部资源。只在 XML 完整闭合后接受结果。 */
function readPart(
  job: DocxJob,
  data: Uint8Array,
  name: string,
  open: (tag: SaxesTagNS, depth: number) => void,
  close?: (tag: SaxesTagNS, depth: number) => void,
  text?: (chunk: string) => void,
): void {
  const xml = decodeEpubXml(Buffer.from(data.buffer, data.byteOffset, data.byteLength), xmlBudget(name, job, 'content'))
  const parser = new SaxesParser({ xmlns: true })
  let depth = 0
  let nodes = 0
  const count = (): void => {
    if (++nodes > job.nodes || depth > job.depth) throw new Error(`${name} 层级或节点数超过导入预算`)
  }
  parser.on('doctype', () => {
    throw new Error(`${name} 不接受 DTD 声明`)
  })
  parser.on('error', () => {
    throw new Error(`${name} XML 结构错误（第 ${parser.line} 行）`)
  })
  parser.on('opentag', (tag) => {
    depth++
    count()
    open(tag, depth)
  })
  parser.on('closetag', (tag) => {
    close?.(tag, depth)
    depth--
  })
  const characters = (value: string): void => {
    count()
    text?.(value)
  }
  parser.on('text', characters)
  parser.on('cdata', characters)
  parser.write(xml).close()
}

function checkTypes(job: DocxJob): void {
  let declarations = 0
  readPart(job, job.types, '[Content_Types].xml', (tag, depth) => {
    if (depth === 1 && (tag.uri !== TYPES || tag.local !== 'Types')) throw new Error('DOCX 内容类型清单无效')
    if (depth !== 2 || tag.uri !== TYPES || tag.local !== 'Override') return
    if (tag.attributes.PartName?.value !== '/word/document.xml') return
    declarations++
    if (declarations > 1 || tag.attributes.ContentType?.value !== MAIN)
      throw new Error('DOCX 正文类型无效，不支持带宏或重复声明的文档')
  })
  if (declarations === 0) throw new Error('DOCX 缺少正文类型声明')
}

function readProperties(job: DocxJob, result: DocumentWriter): void {
  if (!job.core) return
  let field: 'title' | 'creator' | null = null
  const properties = { title: '', creator: '' }
  try {
    readPart(
      job,
      job.core,
      'docProps/core.xml',
      (tag, depth) => {
        if (depth === 1 && (tag.uri !== CORE || tag.local !== 'coreProperties')) throw new Error('无效的书目信息')
        if (depth === 2 && tag.uri === DC && (tag.local === 'title' || tag.local === 'creator')) field = tag.local
      },
      (_tag, depth) => {
        if (depth === 2) field = null
      },
      (chunk) => {
        if (field) properties[field] += chunk.slice(0, 512 - properties[field].length)
      },
    )
    result.title = properties.title.trim() || null
    result.author = properties.creator.trim() || null
  } catch {
    result.loss('docx-metadata', '无法读取 DOCX 书目信息，已使用文件名')
  }
}

function wordAttribute(tag: SaxesTagNS, name = 'val'): string {
  return Object.values(tag.attributes).find((a) => a.local === name && WORD.has(a.uri))?.value ?? ''
}

const HEADING = /^(heading|标题)\s*[1-9]$/i
interface WordStyle {
  name: string
  base: string
  heading?: boolean
  hidden: boolean
}

function enabled(tag: SaxesTagNS): boolean {
  return !/^(?:0|false|off)$/i.test(wordAttribute(tag))
}

/** 样式 ID 可能只是数字。只取分章和文字可见性所需的属性，不处理版式、字体或外部关系。 */
function wordStyles(job: DocxJob, result: DocumentWriter): Map<string, WordStyle> {
  const styles = new Map<string, WordStyle>()
  if (!job.styles) return styles
  let current: WordStyle | undefined
  let parent = ''
  try {
    readPart(job, job.styles, 'word/styles.xml', (tag, depth) => {
      if (depth === 1 && (!WORD.has(tag.uri) || tag.local !== 'styles')) throw new Error('无效的样式表')
      if (depth === 2) {
        current = undefined
        if (!WORD.has(tag.uri) || tag.local !== 'style') return
        const type = wordAttribute(tag, 'type')
        if (type !== 'paragraph' && type !== 'character') return
        const id = wordAttribute(tag, 'styleId')
        if (!id) return
        current = { name: id, base: '', hidden: false }
        styles.set(id, current)
      } else if (current && depth === 3) {
        parent = WORD.has(tag.uri) ? tag.local : ''
        if (!WORD.has(tag.uri)) return
        if (tag.local === 'name') current.name = wordAttribute(tag)
        if (tag.local === 'basedOn') current.base = wordAttribute(tag)
      } else if (current && depth === 4 && WORD.has(tag.uri)) {
        if (parent === 'pPr' && tag.local === 'outlineLvl') current.heading = /^[0-8]$/.test(wordAttribute(tag))
        if (parent === 'rPr' && tag.local === 'vanish') current.hidden = enabled(tag)
      }
    })
  } catch {
    result.loss('docx-styles', '无法读取 DOCX 样式，分章与文字可见性仅按正文自身的标记处理')
    styles.clear()
    return styles
  }
  for (const [id, style] of styles) {
    if (HEADING.test(id) || HEADING.test(style.name)) style.heading ??= true
  }
  // 先读完整个表再处理前向引用。逐条回填，任意深度的继承链只走一次，遇环也不会递归耗尽栈。
  const resolved = new Set<WordStyle>()
  for (const start of styles.values()) {
    if (resolved.has(start)) continue
    const chain = new Set<WordStyle>()
    let style: WordStyle | undefined = start
    while (style && !resolved.has(style)) {
      if (chain.has(style)) {
        result.loss('docx-styles', 'DOCX 样式存在循环继承，已略过循环引用')
        style = undefined
        break
      }
      chain.add(style)
      style = styles.get(style.base)
    }
    for (const item of [...chain].reverse()) {
      item.heading ??= style?.heading ?? false
      // 样式中的 vanish 切换继承值，正文直接声明的开关则覆盖样式。
      if (style?.hidden) item.hidden = !item.hidden
      resolved.add(item)
      style = item
    }
  }
  return styles
}

/** 段落和行内样式只依赖当前的祖先。隐藏、删除与嵌入内容到对应标签闭合即结束。 */
class WordBody {
  private readonly result: DocumentWriter
  private readonly styles: ReadonlyMap<string, WordStyle>
  private uri = ''
  private seenBody = false
  private inBody = false
  private skipDepth = 0
  private mediaDepth = 0
  private runDepth = 0
  private styleHidden = false
  private runHidden: boolean | undefined
  private paragraph: { style: string; heading?: boolean; parts: string[] } | null = null
  private inText = false

  constructor(result: DocumentWriter, styles: ReadonlyMap<string, WordStyle>) {
    this.result = result
    this.styles = styles
  }

  read(job: DocxJob): void {
    readPart(
      job,
      job.document,
      'word/document.xml',
      (tag, depth) => this.open(tag, depth),
      (tag, depth) => this.close(tag, depth),
      (chunk) => {
        if (this.inText) this.paragraph?.parts.push(chunk)
      },
    )
    if (!this.seenBody) throw new Error('DOCX 缺少正文')
  }

  private open(tag: SaxesTagNS, depth: number): void {
    const name = tag.local
    if (depth === 1) {
      if (!WORD.has(tag.uri) || name !== 'document') throw new Error('DOCX 正文不是 Word 文档')
      this.uri = tag.uri
      return
    }
    if (depth === 2 && tag.uri === this.uri && name === 'body') {
      if (this.seenBody) throw new Error('DOCX 含多个正文')
      this.inBody = this.seenBody = true
      return
    }
    if (!this.inBody || this.skipDepth) return
    // 整段 rPr 读完再决定，给直接声明的 vanish=false 覆盖继承样式的机会。
    if (this.runDepth && depth === this.runDepth + 1 && name !== 'rPr' && (this.runHidden ?? this.styleHidden)) {
      this.skipDepth = this.runDepth
      return
    }
    const p = this.paragraph
    if (this.mediaDepth) {
      if (name === 'docPr') p?.parts.push(tag.attributes.descr?.value ?? tag.attributes.title?.value ?? '')
      return
    }
    if (name === 'Fallback') {
      this.skipDepth = depth
      return
    }
    if (tag.uri !== this.uri) return
    switch (name) {
      case 'del':
      case 'moveFrom':
      case 'pPrChange':
      case 'rPrChange':
        this.skipDepth = depth
        break
      case 'p':
        if (p) throw new Error('DOCX 段落嵌套错误')
        this.paragraph = { style: '', parts: [] }
        break
      case 'pStyle':
        if (p) p.style = wordAttribute(tag)
        break
      case 'outlineLvl':
        if (p) p.heading = /^[0-8]$/.test(wordAttribute(tag))
        break
      case 'r':
        this.runDepth = depth
        this.styleHidden = p ? (this.styles.get(p.style)?.hidden ?? false) : false
        this.runHidden = undefined
        break
      case 'rStyle':
        if (this.runDepth && this.styles.get(wordAttribute(tag))?.hidden) this.styleHidden = !this.styleHidden
        break
      case 'vanish':
        if (this.runDepth) this.runHidden = enabled(tag)
        break
      case 't':
        this.inText = true
        break
      case 'tab':
        if (this.runDepth) p?.parts.push('\t')
        break
      case 'br':
      case 'cr':
        p?.parts.push('\n')
        break
      case 'drawing':
      case 'pict':
      case 'object':
      case 'altChunk':
        this.mediaDepth = depth
        this.result.loss('docx-media', '图片和嵌入对象只保留替代文字')
    }
  }

  private close(tag: SaxesTagNS, depth: number): void {
    if (this.mediaDepth) {
      if (depth === this.mediaDepth) this.mediaDepth = 0
      return
    }
    if (this.runDepth === depth) this.runDepth = 0
    if (this.skipDepth) {
      if (depth === this.skipDepth) this.skipDepth = 0
      return
    }
    if (!this.inBody || tag.uri !== this.uri) return
    if (depth === 2 && tag.local === 'body') this.inBody = false
    if (tag.local === 't') this.inText = false
    if (tag.local !== 'p' || !this.paragraph) return
    const { parts, style, heading } = this.paragraph
    this.paragraph = null
    const text = parts.join('')
    const declared = this.styles.get(style)
    if (this.result.isTitlePageField(declared?.name ?? style, text)) return
    if (heading ?? declared?.heading ?? HEADING.test(style)) this.result.heading(text)
    else this.result.line(text)
  }
}

export function parseDocx(job: DocxJob, result: DocumentWriter): void {
  checkTypes(job)
  readProperties(job, result)
  new WordBody(result, wordStyles(job, result)).read(job)
}
