import { SaxesParser, type SaxesTagNS } from 'saxes'
import { decodeEpubXml, xmlBudget } from '@dsh-novel/epub/xml.js'
import { EpubHrefError } from '@dsh-novel/epub/errors.js'
import { resolveEpubHref } from '@dsh-novel/epub/package-href.js'
import type { RichDocument } from './rich-document.js'
import type { MarkupJob } from './document-workers.js'

export type DocxJob = Extract<MarkupJob, { format: 'docx' }>
export type ReadPart = (part: string, media?: boolean) => Promise<Uint8Array | null>

export const WORD = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main',
])
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types'
const CORE = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties'
const DC = 'http://purl.org/dc/elements/1.1/'
const MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'

/** 在工作线程中逐元素读取 OPC 部件。共用归档的编码与结构预算，不构造整棵 Word DOM。
 *  禁止 DTD，不请求外部资源。只在 XML 完整闭合后接受结果。 */
export function readPart(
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

/** 只认正文精确声明。图片声明还要与解压出的真实字节逐一对照。 */
export function checkTypes(job: DocxJob): (part: string) => string {
  const defaults = new Map<string, string>()
  const overrides = new Map<string, string>()
  let declarations = 0
  readPart(job, job.types, '[Content_Types].xml', (tag, depth) => {
    if (depth === 1 && (tag.uri !== TYPES || tag.local !== 'Types')) throw new Error('DOCX 内容类型清单无效')
    if (depth !== 2 || tag.uri !== TYPES) return
    const type = tag.attributes.ContentType?.value ?? ''
    if (tag.local === 'Default') {
      const ext = tag.attributes.Extension?.value.toLowerCase()
      if (ext) defaults.set(ext, defaults.has(ext) ? '' : type)
    }
    if (tag.local !== 'Override') return
    const path = tag.attributes.PartName?.value
    if (path) overrides.set(path, overrides.has(path) ? '' : type)
    if (path !== '/word/document.xml') return
    declarations++
    if (declarations > 1 || tag.attributes.ContentType?.value !== MAIN)
      throw new Error('DOCX 正文类型无效，不支持带宏或重复声明的文档')
  })
  if (declarations === 0) throw new Error('DOCX 缺少正文类型声明')
  return (part) => overrides.get('/' + part) ?? defaults.get(part.slice(part.lastIndexOf('.') + 1).toLowerCase()) ?? ''
}

export function readProperties(job: DocxJob, result: RichDocument, core: Uint8Array | null): void {
  if (!core) return
  let field: 'title' | 'creator' | null = null
  const properties = { title: '', creator: '' }
  try {
    readPart(
      job,
      core,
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

export function wordAttribute(tag: SaxesTagNS, name = 'val'): string {
  return Object.values(tag.attributes).find((a) => a.local === name && WORD.has(a.uri))?.value ?? ''
}

export function headingLevel(style: string): number | undefined {
  const match = /^(?:heading|标题)\s*([1-9])$/i.exec(style)
  return match ? Number(match[1]) : undefined
}
export function outline(tag: SaxesTagNS): number {
  const value = wordAttribute(tag)
  return /^[0-8]$/.test(value) ? Number(value) + 1 : 0
}
export interface WordStyle {
  name: string
  base: string
  heading?: number | undefined
  hidden?: boolean | undefined
  bold?: boolean | undefined
  italic?: boolean | undefined
  numId?: string | undefined
  level?: number | undefined
}

export function enabled(tag: SaxesTagNS): boolean {
  return !/^(?:0|false|off)$/i.test(wordAttribute(tag))
}

/** OOXML toggle 属性（b / i / vanish）：未声明继承父值，显式关闭覆盖为 false，显式开启翻转父值。 */
export function mergeToggle(base: boolean | undefined, child: boolean | undefined): boolean | undefined {
  if (child === undefined) return base
  if (!child) return false
  return !base
}

type RunDefaults = Pick<WordStyle, 'bold' | 'italic' | 'hidden'>
function readRunProperty(target: RunDefaults, tag: SaxesTagNS): void {
  if (tag.local === 'b') target.bold = enabled(tag)
  if (tag.local === 'i') target.italic = enabled(tag)
  if (tag.local === 'vanish') target.hidden = enabled(tag)
}

interface WordStyles {
  byId: Map<string, WordStyle>
  paragraph: string
  character?: WordStyle
  defaults: RunDefaults
}

/** 样式 ID 可能只是数字。只取标题、列表、可见性和强调，不把 Word 属性带进阅读页。 */
export function wordStyles(job: DocxJob, result: RichDocument, data: Uint8Array | null): WordStyles {
  const table: WordStyles = { byId: new Map(), paragraph: '', defaults: {} }
  if (!data) return table
  const styles = table.byId
  let current: WordStyle | undefined
  let docDefaults = false
  let defaultRun = false
  let parent = ''
  let list = false
  try {
    readPart(job, data, 'word/styles.xml', (tag, depth) => {
      if (depth === 1 && (!WORD.has(tag.uri) || tag.local !== 'styles')) throw new Error('无效的样式表')
      if (depth === 2) {
        current = undefined
        docDefaults = WORD.has(tag.uri) && tag.local === 'docDefaults'
        if (!WORD.has(tag.uri) || tag.local !== 'style') return
        const type = wordAttribute(tag, 'type')
        if (type !== 'paragraph' && type !== 'character') return
        const id = wordAttribute(tag, 'styleId')
        if (!id) return
        current = { name: id, base: '' }
        styles.set(id, current)
        if (/^(?:1|true|on)$/i.test(wordAttribute(tag, 'default'))) {
          if (type === 'paragraph') table.paragraph = id
          else table.character = current
        }
      } else if (docDefaults) {
        if (depth === 3) parent = WORD.has(tag.uri) ? tag.local : ''
        if (depth === 4) defaultRun = parent === 'rPrDefault' && WORD.has(tag.uri) && tag.local === 'rPr'
        if (depth === 5 && defaultRun && WORD.has(tag.uri)) readRunProperty(table.defaults, tag)
      } else if (current && depth === 3) {
        parent = WORD.has(tag.uri) ? tag.local : ''
        if (!WORD.has(tag.uri)) return
        if (tag.local === 'name') current.name = wordAttribute(tag)
        if (tag.local === 'basedOn') current.base = wordAttribute(tag)
      } else if (current && depth === 4 && WORD.has(tag.uri)) {
        list = parent === 'pPr' && tag.local === 'numPr'
        if (parent === 'pPr' && tag.local === 'outlineLvl') current.heading = outline(tag)
        if (parent === 'rPr') readRunProperty(current, tag)
      } else if (current && depth === 5 && list && WORD.has(tag.uri)) {
        if (tag.local === 'numId') current.numId = wordAttribute(tag)
        if (tag.local === 'ilvl') current.level = Number(wordAttribute(tag))
      }
    })
  } catch {
    result.loss('docx-styles', '无法读取 DOCX 样式，分章与文字可见性仅按正文自身的标记处理')
    return { byId: new Map(), paragraph: '', defaults: {} }
  }
  for (const [id, style] of styles) {
    style.heading ??= headingLevel(id) ?? headingLevel(style.name)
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
      if (style.base && !styles.has(style.base)) result.loss('docx-styles', 'DOCX 继承样式缺失，仅保留可识别的直接格式')
      style = styles.get(style.base)
    }
    for (const item of [...chain].reverse()) {
      item.heading ??= style?.heading
      item.numId ??= style?.numId
      item.level ??= style?.level
      item.bold = mergeToggle(style?.bold, item.bold)
      item.italic = mergeToggle(style?.italic, item.italic)
      // 样式中的 vanish 遵循三态规则：未声明继承、显式关闭强制可见、显式开启翻转父值。
      item.hidden = mergeToggle(style?.hidden, item.hidden)
      resolved.add(item)
      style = item
    }
  }
  return table
}

const RELATIONSHIPS = new Set([
  'http://schemas.openxmlformats.org/package/2006/relationships',
  'http://purl.oclc.org/ooxml/package/relationships',
])
const DOCUMENT_RELS = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
]
export function relationAttribute(tag: SaxesTagNS, name: string): string {
  return Object.values(tag.attributes).find((a) => a.local === name && DOCUMENT_RELS.includes(a.uri))?.value ?? ''
}
interface Relationship {
  type: string
  path: string | null
}
export type Relationships = Map<string, Relationship>
/** 关系按所在部件解释。仅包内相对路径和包根绝对路径可引用归档，外链不解析，更不会发往网络。 */
export async function relationships(
  job: DocxJob,
  doc: RichDocument,
  read: ReadPart,
  part: string,
): Promise<Relationships> {
  const at = part.lastIndexOf('/') + 1
  const data = await read(part.slice(0, at) + '_rels/' + part.slice(at) + '.rels')
  const rels: Relationships = new Map()
  if (!data) return rels
  try {
    readPart(job, data, '关系文件', (tag, depth) => {
      if (depth === 1 && (!RELATIONSHIPS.has(tag.uri) || tag.local !== 'Relationships')) throw new Error('关系文件无效')
      if (depth !== 2 || !RELATIONSHIPS.has(tag.uri) || tag.local !== 'Relationship') return
      const id = tag.attributes.Id?.value
      const full = tag.attributes.Type?.value ?? ''
      const base = DOCUMENT_RELS.find((prefix) => full.startsWith(prefix + '/'))
      if (!base || !id) return
      const type = full.slice(base.length + 1)
      if (rels.has(id)) {
        rels.set(id, { type, path: null })
        doc.loss('docx-relationships', 'DOCX 关系标识重复，已取消相应引用')
        return
      }
      const raw = tag.attributes.Target?.value.trim() ?? ''
      let path: string | null = null
      if (raw && !/[?#]/.test(raw) && (tag.attributes.TargetMode?.value ?? 'Internal') === 'Internal') {
        try {
          path = raw.startsWith('/') ? resolveEpubHref('', raw.slice(1)).path : resolveEpubHref(part, raw).path
        } catch (error) {
          if (!(error instanceof EpubHrefError)) throw error
          doc.loss('docx-relationships', '已忽略无效的 DOCX 部件引用')
        }
      }
      rels.set(id, { type, path })
    })
  } catch {
    rels.clear()
    doc.loss('docx-relationships', '无法读取 DOCX 关系文件，部分引用无法还原')
  }
  return rels
}

export function partName(rels: Relationships, type: string): string | null {
  for (const rel of rels.values()) if (rel.type === type) return rel.path
  return 'word/' + type + '.xml'
}
