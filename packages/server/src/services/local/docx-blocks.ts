import type { SaxesTagNS } from 'saxes'
import { hasVisibleContent } from '@dsh-novel/epub/documents.js'
import { WORD, enabled, readPart, wordAttribute, type DocxJob } from '@dsh-novel/server/services/local/docx-parts.js'
import type { ContentNode } from '@dsh-novel/shared/wire.js'
import type { RichDocument } from './rich-document.js'

type ElementNode = Extract<ContentNode, { kind: 'element' }>
interface NumberFormat {
  tag: 'ol' | 'ul'
  start: number
}
type Numbering = (id: string, level: number) => NumberFormat | undefined
function startValue(raw: string): number {
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : 1
}

/** numId 指向抽象编号表，同一个模板的多份实例各自拥有起始值和计数。 */
export function numbering(job: DocxJob, doc: RichDocument, data: Uint8Array | null): Numbering {
  const levels = new Map<string, Map<number, NumberFormat>>()
  const instances = new Map<string, { base: string; starts: Map<number, number> }>()
  if (!data) return () => undefined
  let abstract: Map<number, NumberFormat> | undefined
  let instance: ReturnType<typeof instances.get>
  let spec: NumberFormat | undefined
  let override = 0
  try {
    readPart(job, data, '编号文件', (tag, depth) => {
      const name = tag.local
      if (depth === 1 && (!WORD.has(tag.uri) || name !== 'numbering')) throw new Error('无效的编号文件')
      if (!WORD.has(tag.uri)) return
      const value = wordAttribute(tag)
      if (depth === 2) {
        abstract = undefined
        instance = undefined
        if (name === 'abstractNum') {
          abstract = new Map()
          levels.set(wordAttribute(tag, 'abstractNumId'), abstract)
        } else if (name === 'num') {
          instance = { base: '', starts: new Map() }
          instances.set(wordAttribute(tag, 'numId'), instance)
        }
      } else if (depth === 3) {
        spec = undefined
        if (abstract && name === 'lvl') {
          spec = { tag: 'ol', start: 1 }
          abstract.set(Number(wordAttribute(tag, 'ilvl')), spec)
        }
        if (instance && name === 'abstractNumId') instance.base = value
        if (instance && name === 'lvlOverride') override = Number(wordAttribute(tag, 'ilvl'))
      } else if (depth === 4) {
        if (instance && name === 'startOverride') instance.starts.set(override, startValue(value))
        if (spec && name === 'start') spec.start = startValue(value)
        if (spec && name === 'numFmt') {
          if (value === 'bullet' || value === 'none') spec.tag = 'ul'
          else if (value !== 'decimal') doc.loss('docx-number-style', '特殊编号按普通有序列表显示')
        }
      }
    })
  } catch {
    doc.loss('docx-numbering', '编号文件无法读取，列表改用项目符号')
    return () => undefined
  }
  return (id, level) => {
    const num = instances.get(id)
    const fmt = num && levels.get(num.base)?.get(level)
    return fmt ? { ...fmt, start: num.starts.get(level) ?? fmt.start } : undefined
  }
}

interface ListLevel {
  level: number
  numId: string
  list: ElementNode
  item: ElementNode
}
interface Cell {
  node: ElementNode
  retained?: true
  vertical?: 'restart' | 'continue'
  horizontal?: 'restart' | 'continue'
}
interface Table {
  rows: ContentNode[]
  cells: Cell[]
  header: boolean
  gridBefore: number
  previous: Map<number, ElementNode>
}

/** 只在同一个正文流和单元格内合并列表。表格单独维护各列的合并起点，错误的跨度就地退回普通单元格。 */
export class WordBlocks {
  private readonly doc: RichDocument
  private readonly root: ContentNode[]
  private readonly format: Numbering
  private readonly lists: ListLevel[] = []
  private readonly counters = new Map<string, number[]>()
  private readonly tables: Table[] = []
  constructor(doc: RichDocument, root: ContentNode[], format: Numbering) {
    this.doc = doc
    this.root = root
    this.format = format
  }

  /** 书签和等候绑定的图都可能没有可见文字，合并时仍要保留它们的单元格。 */
  retainCell(): void {
    const cell = this.tables.at(-1)?.cells.at(-1)
    if (cell) cell.retained = true
  }

  private output(): ContentNode[] {
    const table = this.tables.at(-1)
    if (!table) return this.root
    const cell = table.cells.at(-1)
    if (cell) return cell.node.children
    this.badTable()
    return this.root
  }

  paragraph(node: ElementNode, numId: string | undefined, depth: number): void {
    if (!numId || numId === '0' || node.tag !== 'p') {
      this.lists.length = 0
      this.output().push(node)
      return
    }
    const level = Number.isInteger(depth) && depth >= 0 && depth <= 8 ? depth : 0
    const counters = this.counters.get(numId) ?? []
    this.counters.set(numId, counters)
    counters.length = level + 1
    const item = this.doc.element('li', node.children)
    item.id = node.id
    while (this.lists.length) {
      const last = this.lists.at(-1)
      if (!last || last.level < level) break
      if (last.level === level && last.numId === numId) {
        last.item = item
        last.list.children.push(item)
        counters[level] = (counters[level] ?? 1) + 1
        return
      }
      this.lists.pop()
    }
    const fmt = this.format(numId, level)
    if (!fmt) this.doc.loss('docx-numbering', '列表缺少有效编号，改用项目符号')
    const list = this.doc.element(fmt?.tag ?? 'ul', [item])
    if (fmt?.tag === 'ol') {
      const start = counters[level] ?? fmt.start
      if (Number.isSafeInteger(start)) {
        list.start = start
        counters[level] = start + 1
      } else {
        list.tag = 'ul'
        this.doc.loss('docx-numbering', '列表续编号超过可用范围，改用项目符号')
      }
    }
    const dest = this.lists.at(-1)?.item.children ?? this.output()
    dest.push(list)
    this.lists.push({ level, numId, list, item })
  }

  open(tag: SaxesTagNS): void {
    const name = tag.local
    if (name === 'tbl') {
      this.lists.length = 0
      const body = this.doc.element('tbody')
      this.output().push(this.doc.element('table', [body]))
      this.tables.push({ rows: body.children, cells: [], header: false, gridBefore: 0, previous: new Map() })
      return
    }
    const table = this.tables.at(-1)
    if (!table) return
    if (name === 'tr') {
      table.header = false
      table.gridBefore = 0
    }
    if (name === 'tblHeader') table.header = enabled(tag)
    if (name === 'gridBefore' && table.cells.length === 0) {
      const before = Number(wordAttribute(tag))
      if (Number.isSafeInteger(before) && before >= 0 && before <= 1000) table.gridBefore = before
      else this.badTable()
    }
    if (name === 'tc') {
      this.lists.length = 0
      table.cells.push({ node: this.doc.element(table.header ? 'th' : 'td') })
    }
    const cell = table.cells.at(-1)
    if (!cell) return
    const value = wordAttribute(tag)
    if (name === 'gridSpan') {
      const span = Number(value)
      if (Number.isSafeInteger(span) && span > 0 && span <= 1000) cell.node.colSpan = span
      else this.badTable()
    }
    if (name === 'vMerge' || name === 'hMerge') {
      if (value && value !== 'continue' && value !== 'restart') {
        this.badTable()
        return
      }
      cell[name === 'vMerge' ? 'vertical' : 'horizontal'] = value === 'restart' ? 'restart' : 'continue'
    }
  }

  close(name: string): void {
    if (name === 'tbl') {
      this.tables.pop()
      this.lists.length = 0
      return
    }
    const table = this.tables.at(-1)
    if (!table || name !== 'tr') return
    const row = this.doc.element('tr')
    const next = new Map<number, ElementNode>()
    // 先按行收拢横向 hMerge（同时保留 vertical 标记以支持二维合并格），再与上一行对齐 vMerge。
    const merged: Cell[] = []
    let left: Cell | undefined
    for (const cell of table.cells) {
      const span = cell.node.colSpan ?? 1
      const empty = !cell.retained && !hasVisibleContent(cell.node.children)
      if (
        cell.horizontal === 'continue' &&
        left &&
        empty &&
        left.vertical === cell.vertical &&
        (left.node.colSpan ?? 1) + span <= 1000
      ) {
        left.node.colSpan = (left.node.colSpan ?? 1) + span
        continue
      }
      if (cell.horizontal === 'continue') this.badTable()
      left = cell.horizontal === 'restart' ? cell : undefined
      merged.push(cell)
    }
    if (table.gridBefore > 0) this.badTable()
    let column = table.gridBefore
    for (const { node, vertical, retained } of merged) {
      const span = node.colSpan ?? 1
      const above = table.previous.get(column)
      const empty = !retained && !hasVisibleContent(node.children)
      if (vertical === 'continue' && above && empty && (above.colSpan ?? 1) === span && (above.rowSpan ?? 1) < 1000) {
        above.rowSpan = (above.rowSpan ?? 1) + 1
        next.set(column, above)
      } else {
        if (vertical === 'continue') this.badTable()
        if (vertical === 'restart') next.set(column, node)
        row.children.push(node)
      }
      column += span
    }
    table.previous = next
    table.rows.push(row)
    table.cells.length = 0
    table.gridBefore = 0
    this.lists.length = 0
  }
  private badTable(): void {
    this.doc.loss('docx-table', '表格结构或合并范围不完整，已逐格保留可读内容')
  }
}
