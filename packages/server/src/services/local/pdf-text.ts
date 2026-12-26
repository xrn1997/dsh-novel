/**
 * PDF 单页字符框 → 按阅读顺序重排的纯文本（纯函数，无 PDFium 运行时依赖）。
 *
 * 思路：先将同一基线且未跨栏缝的字符合并成水平片段，再剥离跨栏的通栏行（页眉、通栏标题、
 * 页脚），最后对窄栏区做垂直栏缝切分。紧凑的短格表格不误拆成多栏，保持行内制表符分列。
 */

export interface PdfCharBox {
  readonly codePoint: number
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
  readonly generated: boolean
}

export interface OrderedPdfText {
  readonly text: string
  readonly multiColumn: boolean
}

interface Glyph {
  readonly char: string
  readonly cjk: boolean
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
  readonly height: number
  readonly spaceBefore: boolean
}

interface Segment {
  readonly x0: number
  readonly y0: number
  readonly x1: number
  readonly y1: number
  readonly text: string
  readonly chars: number
}

interface VisualRow {
  readonly y0: number
  readonly y1: number
  readonly segments: Segment[]
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u

function isControlOrSpace(cp: number): boolean {
  if (cp <= 0x20 || cp === 0x7f || cp === 0x00a0 || cp === 0xfeff || cp === 0xfffe || cp === 0xffff) return true
  return (cp >= 0x2000 && cp <= 0x200e) || cp === 0x3000
}

function median(values: number[], fallback: number): number {
  if (values.length === 0) return fallback
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? fallback
}

function sameLine(a: { y0: number; y1: number }, b: { y0: number; y1: number }): boolean {
  const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
  const minH = Math.max(1, Math.min(a.y1 - a.y0, b.y1 - b.y0))
  if (overlap >= minH * 0.4) return true
  const cyA = (a.y0 + a.y1) / 2
  const cyB = (b.y0 + b.y1) / 2
  const maxH = Math.max(1, Math.max(a.y1 - a.y0, b.y1 - b.y0))
  return Math.abs(cyA - cyB) <= maxH * 0.42
}

function groupRows<T extends { x0: number; y0: number; x1: number; y1: number }>(
  items: readonly T[],
): Array<{ y0: number; y1: number; items: T[] }> {
  const sorted = [...items].sort((a, b) => (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2 || a.x0 - b.x0)
  const rows: Array<{ y0: number; y1: number; items: T[] }> = []
  for (const item of sorted) {
    let placed = false
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (!row) continue
      if (item.y0 > row.y1 + Math.max(row.y1 - row.y0, item.y1 - item.y0) * 1.5) break
      if (sameLine(row, item)) {
        row.items.push(item)
        row.y0 = Math.min(row.y0, item.y0)
        row.y1 = Math.max(row.y1, item.y1)
        placed = true
        break
      }
    }
    if (!placed) rows.push({ y0: item.y0, y1: item.y1, items: [item] })
  }
  rows.sort((a, b) => a.y0 - b.y0)
  for (const row of rows) row.items.sort((a, b) => a.x0 - b.x0)
  return rows
}

function buildSegments(glyphs: readonly Glyph[], pageWidth: number, lineHeight: number): Segment[] {
  const gutterThreshold = Math.max(lineHeight * 1.65, pageWidth * 0.025)
  const segments: Segment[] = []
  for (const row of groupRows(glyphs)) {
    let chunk: Glyph[] = []
    const flush = (): void => {
      if (chunk.length === 0) return
      let text = ''
      let x0 = Infinity
      let y0 = Infinity
      let x1 = -Infinity
      let y1 = -Infinity
      let prev: Glyph | undefined
      for (const g of chunk) {
        if (prev !== undefined) {
          const gap = g.x0 - prev.x1
          // GetCharBox 给的是紧致字形墨盒，数字 1 与小写字母侧边距较大；显式空格已由 spaceBefore 保留，
          // 几何兜底阈值放宽到 0.42 倍行高，避免 "12" 被拆成 "1 2"。
          const refH = Math.max(lineHeight, prev.height, g.height)
          const spaceThreshold = prev.cjk && g.cjk ? refH * 0.55 : refH * 0.42
          if (g.spaceBefore || gap > spaceThreshold) text += ' '
        }
        text += g.char
        x0 = Math.min(x0, g.x0)
        y0 = Math.min(y0, g.y0)
        x1 = Math.max(x1, g.x1)
        y1 = Math.max(y1, g.y1)
        prev = g
      }
      const trimmed = text.trim()
      if (trimmed) segments.push({ x0, y0, x1, y1, text: trimmed, chars: Array.from(trimmed).length })
      chunk = []
    }
    for (const g of row.items) {
      const prev = chunk.at(-1)
      if (prev && g.x0 - prev.x1 > gutterThreshold) flush()
      chunk.push(g)
    }
    flush()
  }
  return segments
}

function splitColumns(segments: readonly Segment[], minGutter: number): Segment[][] {
  if (segments.length < 2) return [segments.slice()]
  const byX = [...segments].sort((a, b) => a.x0 - b.x0 || a.x1 - b.x1)
  const groups: Segment[][] = []
  let current: Segment[] = []
  let maxX1 = -Infinity
  for (const seg of byX) {
    if (current.length > 0 && seg.x0 - maxX1 >= minGutter) {
      groups.push(current)
      current = [seg]
      maxX1 = seg.x1
    } else {
      current.push(seg)
      maxX1 = Math.max(maxX1, seg.x1)
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * 区分多栏正文与紧凑表格：
 * - 多栏正文通常是 2–3 栏、至少两栏各有 2+ 行且栏宽占页面显著比例（或左右基线错开）；
 * - 紧凑表格则每格短且基线逐行对齐，应按行用制表符连接，不能竖着拆栏。
 */
function isMultiColumnProse(columns: readonly Segment[][], pageWidth: number): boolean {
  if (columns.length < 2 || columns.length > 3) return false
  const rows = columns.map(groupRows)
  const rowCounts = rows.map((col) => col.length)
  const multiLineCols = rowCounts.filter((n) => n >= 2).length
  if (multiLineCols === 0) return false
  let leftEdge = Infinity
  let rightEdge = -Infinity
  const colWidths = columns.map((col) => {
    let minX = Infinity
    let maxX = -Infinity
    for (const s of col) {
      minX = Math.min(minX, s.x0)
      maxX = Math.max(maxX, s.x1)
    }
    leftEdge = Math.min(leftEdge, minX)
    rightEdge = Math.max(rightEdge, maxX)
    return Math.max(0, maxX - minX)
  })
  const avgCharsPerRow = columns.map((col, idx) => {
    const rows = rowCounts[idx] ?? 1
    const total = col.reduce((sum, s) => sum + s.chars, 0)
    return total / Math.max(1, rows)
  })
  // 左右行基线是否错开：对齐表格通常每行同基线；错开基线几乎必然是多栏正文。
  const leftRows = rows[0] ?? []
  const rightRows = rows[1] ?? []
  // 只比较短列确实有内容的行，空单元格不算错行。两列已按纵坐标排序，各扫一次。
  const shorter = Math.min(leftRows.length, rightRows.length)
  let matched = 0
  let j = 0
  for (const left of leftRows) {
    while (j < rightRows.length) {
      const right = rightRows[j]
      if (!right) break
      if (sameLine(left, right)) {
        matched++
        j++
        break
      }
      if (right.y0 > left.y0) break
      j++
    }
  }
  const staggered = shorter >= 2 && matched / shorter < 0.65
  if (staggered) return true
  // 两栏以上均有多行且至少一栏达到正文栏宽/字数门槛。
  const totalSpan = rightEdge - leftEdge
  const wideProse =
    multiLineCols >= 2 &&
    totalSpan >= pageWidth * 0.45 &&
    colWidths.some((w) => w >= pageWidth * 0.22) &&
    avgCharsPerRow.some((avg) => avg >= 10)
  return wideProse
}

function renderRows(segments: readonly Segment[]): string[] {
  const rows = groupRows(segments)
  return rows.map((row) => row.items.map((s) => s.text).join('\t'))
}

/** 找出能把多数行分为左右两侧的主栏缝中线（忽略跨栏的标题、居中页眉与页脚）。 */
function findSpanningSplitX(rows: readonly VisualRow[], pageWidth: number, minGutter: number): number | null {
  const candidates: number[] = []
  for (const row of rows) {
    for (let i = 0; i + 1 < row.segments.length; i++) {
      const left = row.segments[i]
      const right = row.segments[i + 1]
      if (!left || !right) continue
      if (right.x0 - left.x1 >= minGutter) candidates.push((left.x1 + right.x0) / 2)
    }
    // 左右栏基线完全错开时单行只有一段，也采集窄段边缘作为候选栏缝。
    if (row.segments.length === 1) {
      const seg = row.segments[0]
      if (seg && seg.x1 - seg.x0 < pageWidth * 0.65) {
        candidates.push(seg.x1 + minGutter / 2, seg.x0 - minGutter / 2)
      }
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a - b)
  let bestX: number | null = null
  let bestScore = 0
  let lastTested = -Infinity
  for (const x of candidates) {
    if (x - lastTested < minGutter * 0.5) continue
    lastTested = x
    if (x < pageWidth * 0.15 || x > pageWidth * 0.85) continue
    let leftRows = 0
    let rightRows = 0
    let crossingRows = 0
    for (const row of rows) {
      let hasLeft = false
      let hasRight = false
      let crosses = false
      for (const seg of row.segments) {
        if (seg.x0 < x - minGutter * 0.35 && seg.x1 > x + minGutter * 0.35) crosses = true
        else if (seg.x1 <= x) hasLeft = true
        else if (seg.x0 >= x) hasRight = true
      }
      if (crosses) crossingRows++
      else {
        if (hasLeft) leftRows++
        if (hasRight) rightRows++
      }
    }
    if (leftRows >= 2 && rightRows >= 2 && crossingRows > 0 && crossingRows < rows.length) {
      const score = leftRows + rightRows - crossingRows * 2
      if (score > bestScore) {
        bestScore = score
        bestX = x
      }
    }
  }
  return bestX
}

function layoutRegion(
  segments: readonly Segment[],
  pageWidth: number,
  lineHeight: number,
  depth = 0,
): { lines: string[]; multiColumn: boolean } {
  if (segments.length <= 1 || depth > 6) return { lines: renderRows(segments), multiColumn: false }
  const minGutter = Math.max(lineHeight * 1.25, pageWidth * 0.025)
  const directColumns = splitColumns(segments, minGutter)
  if (directColumns.length >= 2 && isMultiColumnProse(directColumns, pageWidth)) {
    const lines: string[] = []
    for (const col of directColumns) {
      const sub = layoutRegion(col, pageWidth, lineHeight, depth + 1)
      lines.push(...sub.lines)
    }
    return { lines, multiColumn: true }
  }
  // 剥离跨主栏缝的通栏行（通栏标题、居中短标题、居中页脚），避免它们挡住正文区的垂直栏缝。
  const rows: VisualRow[] = groupRows(segments).map((r) => ({ y0: r.y0, y1: r.y1, segments: r.items }))
  const splitX = findSpanningSplitX(rows, pageWidth, minGutter)
  if (splitX !== null) {
    const isSpanning = (row: VisualRow): boolean =>
      row.segments.some((s) => s.x0 < splitX - minGutter * 0.35 && s.x1 > splitX + minGutter * 0.35)
    const runs: Array<{ spanning: boolean; segments: Segment[] }> = []
    for (const row of rows) {
      const spanning = isSpanning(row)
      const last = runs.at(-1)
      if (last && last.spanning === spanning) last.segments.push(...row.segments)
      else runs.push({ spanning, segments: [...row.segments] })
    }
    if (runs.length > 1) {
      const lines: string[] = []
      let multiColumn = false
      for (const run of runs) {
        if (run.spanning) {
          lines.push(...renderRows(run.segments))
        } else {
          const sub = layoutRegion(run.segments, pageWidth, lineHeight, depth + 1)
          lines.push(...sub.lines)
          if (sub.multiColumn) multiColumn = true
        }
      }
      return { lines, multiColumn }
    }
  }
  return { lines: renderRows(segments), multiColumn: false }
}

function sourceOrder(chars: readonly PdfCharBox[]): OrderedPdfText {
  const text = chars
    .map(({ codePoint }) =>
      Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '',
    )
    .join('')
  return { text: text.trim(), multiColumn: false }
}

/** 竖排正文中，原序相邻的汉字大多在同一列紧邻。换列与横排换行不算竖向连续。 */
function isVerticalText(glyphs: readonly Glyph[]): boolean {
  let vertical = 0
  for (let i = 1; i < glyphs.length; i++) {
    const a = glyphs[i - 1]
    const b = glyphs[i]
    if (!a?.cjk || !b?.cjk) continue
    const height = Math.max(a.height, b.height)
    const dx = Math.abs(a.x0 + a.x1 - b.x0 - b.x1) / 2
    const dy = (b.y0 + b.y1 - a.y0 - a.y1) / 2
    if (dx < height * 0.5 && dy >= height * 0.5 && dy <= height * 2) vertical++
  }
  return vertical >= 2 && vertical * 2 >= glyphs.length
}

/** 按页面几何重排文字顺序，并标记是否触发多栏重排。 */
export function orderPdfText(chars: readonly PdfCharBox[], pageWidth: number, pageHeight: number): OrderedPdfText {
  const glyphs: Glyph[] = []
  const heights: number[] = []
  let pendingSpace = false
  for (const c of chars) {
    if (isControlOrSpace(c.codePoint)) {
      if (!c.generated && (c.codePoint === 0x20 || c.codePoint === 0x09 || c.codePoint === 0x00a0)) pendingSpace = true
      continue
    }
    let char: string
    try {
      char = String.fromCodePoint(c.codePoint)
    } catch {
      continue
    }
    // 几何分栏需要完整的字符坐标与从左到右的横排，否则保留 PDFium 的原始字符顺序和分隔符。
    if (
      !Number.isFinite(c.x0) ||
      !Number.isFinite(c.y0) ||
      !Number.isFinite(c.x1) ||
      !Number.isFinite(c.y1) ||
      /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\u200f\u202b\u202e\u2067]/u.test(
        char,
      )
    ) {
      return sourceOrder(chars)
    }
    const x0 = Math.min(c.x0, c.x1)
    const x1 = Math.max(c.x0, c.x1)
    const y0 = Math.min(c.y0, c.y1)
    const y1 = Math.max(c.y0, c.y1)
    const height = Math.max(1, y1 - y0)
    if (height <= pageHeight * 0.5) heights.push(height)
    glyphs.push({ char, cjk: CJK_RE.test(char), x0, y0, x1, y1, height, spaceBefore: pendingSpace })
    pendingSpace = false
  }
  if (glyphs.length === 0) return { text: '', multiColumn: false }
  if (isVerticalText(glyphs)) return sourceOrder(chars)
  const lineHeight = Math.max(4, Math.min(72, median(heights, 12)))
  const segments = buildSegments(glyphs, Math.max(1, pageWidth), lineHeight)
  if (segments.length === 0) return { text: '', multiColumn: false }
  const { lines, multiColumn } = layoutRegion(segments, Math.max(1, pageWidth), lineHeight)
  return { text: lines.join('\n').trim(), multiColumn }
}
