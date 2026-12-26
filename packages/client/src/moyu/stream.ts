import {
  chapterContentLines,
  imagePlaceholderOf,
  normalizeChapterInlineWhitespace,
  playUnitStarts,
  playUnitStartsByNode,
} from '@dsh-novel/shared/chapter-text.js'
import type { ChapterContent, ContentNode, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import type { MoyuStyle } from '../app/store.js'

export const MOYU_TICK_MS = 70
export const MOYU_TICK_CHARS = 6
export const MOYU_PIN_RELEASE_PX = 40

export type MoyuPhase = 'streaming' | 'chapter-ready' | 'complete' | 'error'

export type MoyuInlineSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string; target: ReadingTarget; role: LinkRole; nodeId: string }

export type MoyuTurnBlock =
  | { kind: 'paragraph'; text: string; paragraphIndex: number; nodeId: string | null; segments?: MoyuInlineSegment[] }
  | {
      kind: 'image'
      resourceId: string
      alt: string
      width: number
      height: number
      paragraphIndex: number
      nodeId: string
    }
  | {
      kind: 'link'
      text: string
      target: ReadingTarget
      role: LinkRole
      paragraphIndex: number
      nodeId: string
    }

export interface VisibleMoyuBlock {
  readonly block: MoyuTurnBlock
  readonly text: string
  readonly paragraphOrdinal: number
  readonly live: boolean
  readonly ttsLive: boolean
}

export interface MoyuFormattedParagraph {
  readonly block: Extract<MoyuTurnBlock, { kind: 'paragraph' }>
  readonly text: string
  readonly paragraphOrdinal: number
  readonly live: boolean
  readonly ttsLive: boolean
  readonly boldPrefixLen: number
}

export type MoyuBodyNode =
  | { readonly kind: 'p'; readonly item: MoyuFormattedParagraph }
  | { readonly kind: 'blockquote'; readonly items: readonly MoyuFormattedParagraph[] }
  | { readonly kind: 'ul'; readonly items: readonly MoyuFormattedParagraph[] }
  | { readonly kind: 'hr' }
  | { readonly kind: 'image'; readonly block: Extract<MoyuTurnBlock, { kind: 'image' }> }
  | { readonly kind: 'link'; readonly block: Extract<MoyuTurnBlock, { kind: 'link' }> }

export function isPinnedToTail(box: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= MOYU_PIN_RELEASE_PX
}

export function nextPhase(revealed: number, total: number, isLastChapter: boolean): MoyuPhase {
  if (revealed < total) return 'streaming'
  return isLastChapter ? 'complete' : 'chapter-ready'
}

const DIALOGUE_CLOSE: Record<string, string> = {
  '“': '”',
  '「': '」',
  '『': '』',
  '"': '"',
}

function isDialogueLine(text: string): boolean {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  if (chars.length < 2 || chars.length > 120) return false
  const open = chars[0]
  if (open === undefined) return false
  const close = DIALOGUE_CLOSE[open]
  return close !== undefined && chars.at(-1) === close
}

function isSceneBreakLine(text: string): boolean {
  const trimmed = text.trim()
  if (!/^[*\-=~—·•_\s]{3,}$/.test(trimmed)) return false
  return trimmed.replace(/\s+/g, '').length >= 3
}

function leadBoldLength(text: string, hasSegments: boolean): number {
  if (hasSegments) return 0
  const trimmed = text.trimStart()
  const first = Array.from(trimmed)[0]
  if (first !== undefined && DIALOGUE_CLOSE[first] !== undefined) return 0
  const units = Array.from(text)
  for (let i = 4; i <= 18 && i < units.length - 1; i++) {
    const ch = units[i]
    if (ch === '，' || ch === '。' || ch === '：') return i + 1
  }
  return 0
}

/**
 * 摸鱼正文的确定性 Markdown 排版：只对既有段落做原生 Markdown 分组
 * （引用块 / 短句列表 / 分隔线 / 首句加粗），绝不改写、删添原书任何一个字。
 */
export function formatMoyuBodyNodes(
  visible: readonly VisibleMoyuBlock[],
  style: MoyuStyle,
  totalParagraphs?: number,
): MoyuBodyNode[] {
  const out: MoyuBodyNode[] = []
  const chapterParagraphCount = totalParagraphs ?? visible.filter((entry) => entry.block.kind === 'paragraph').length
  const allowGrouping = style !== 'clean'
  const listMaxLen = style === 'compact' ? 44 : 30
  const listMaxItems = style === 'compact' ? 5 : 4
  const hrInterval = style === 'compact' ? 10 : 14

  let dialogueCooldown = 0
  let sinceHr = 0
  let hrEmitted = false
  let boldAfterHrPending = false
  let initialBoldDone = false
  let i = 0

  while (i < visible.length) {
    const entry = visible[i]
    if (entry === undefined) break
    if (entry.block.kind === 'image') {
      out.push({ kind: 'image', block: entry.block })
      i += 1
      continue
    }
    if (entry.block.kind === 'link') {
      out.push({ kind: 'link', block: entry.block })
      i += 1
      continue
    }

    const block = entry.block
    const ordinal = entry.paragraphOrdinal
    const charLen = Array.from(entry.text).length

    // 规则 1：首段恒为普通段落，不在回答开头起引用 / 列表 / 分隔线
    if (ordinal > 0 && isSceneBreakLine(entry.text)) {
      out.push({ kind: 'hr' })
      sinceHr = 0
      hrEmitted = true
      boldAfterHrPending = allowGrouping
      dialogueCooldown = Math.max(0, dialogueCooldown - 1)
      i += 1
      continue
    }

    // 规则 2：连续对话行 → blockquote（最多 3 段，结束后冷却 >= 2 段）
    if (allowGrouping && ordinal > 0 && dialogueCooldown === 0 && isDialogueLine(entry.text)) {
      const items: MoyuFormattedParagraph[] = []
      while (i < visible.length && items.length < 3) {
        const cur = visible[i]
        if (cur === undefined || cur.block.kind !== 'paragraph' || !isDialogueLine(cur.text)) break
        items.push({
          block: cur.block,
          text: cur.text,
          paragraphOrdinal: cur.paragraphOrdinal,
          live: cur.live,
          ttsLive: cur.ttsLive,
          boldPrefixLen: 0,
        })
        sinceHr += 1
        i += 1
      }
      out.push({ kind: 'blockquote', items })
      dialogueCooldown = 2
      continue
    }

    // 规则 3：2–4（compact 2–5）个连续短句段落 → ul 无序列表；单短段保持普通段落
    const canStartList = allowGrouping && ordinal > 0 && !isDialogueLine(entry.text) && charLen <= listMaxLen
    if (canStartList) {
      const run: VisibleMoyuBlock[] = [entry]
      let look = i + 1
      while (look < visible.length && run.length < listMaxItems) {
        const next = visible[look]
        if (next === undefined || next.block.kind !== 'paragraph') break
        if (isSceneBreakLine(next.text) || isDialogueLine(next.text)) break
        if (Array.from(next.text).length > listMaxLen) break
        run.push(next)
        look += 1
      }
      if (run.length >= 2) {
        out.push({
          kind: 'ul',
          items: run.map((cur) => ({
            block: cur.block as Extract<MoyuTurnBlock, { kind: 'paragraph' }>,
            text: cur.text,
            paragraphOrdinal: cur.paragraphOrdinal,
            live: cur.live,
            ttsLive: cur.ttsLive,
            boldPrefixLen: 0,
          })),
        })
        sinceHr += run.length
        dialogueCooldown = Math.max(0, dialogueCooldown - run.length)
        i = look
        continue
      }
    }

    // 规则 4：结构分隔线 hr（距上次 >= hrInterval、非首段、前一块是 p、非章末 3 段、当前 >= 40 字）
    const prevNode = out.at(-1)
    if (
      ordinal > 0 &&
      sinceHr >= hrInterval &&
      prevNode?.kind === 'p' &&
      charLen >= 40 &&
      ordinal < chapterParagraphCount - 3
    ) {
      out.push({ kind: 'hr' })
      sinceHr = 0
      hrEmitted = true
      boldAfterHrPending = allowGrouping
    }

    // 规则 5：段落首句加粗（只对 hr 后首段或尚无 hr 时第 2 段后的首个 >= 60 字叙事段）
    let boldPrefixLen = 0
    if (allowGrouping && boldAfterHrPending) {
      boldPrefixLen = leadBoldLength(entry.text, block.segments !== undefined)
      boldAfterHrPending = false
    } else if (allowGrouping && !hrEmitted && !initialBoldDone && ordinal >= 2 && charLen >= 60) {
      boldPrefixLen = leadBoldLength(entry.text, block.segments !== undefined)
      if (boldPrefixLen > 0) initialBoldDone = true
    }

    out.push({
      kind: 'p',
      item: {
        block,
        text: entry.text,
        paragraphOrdinal: ordinal,
        live: entry.live,
        ttsLive: entry.ttsLive,
        boldPrefixLen,
      },
    })
    sinceHr += 1
    dialogueCooldown = Math.max(0, dialogueCooldown - 1)
    i += 1
  }

  return out
}

/** 伪装工作区里的章节路径：文件坞、读取行与用户气泡共用一份拼法（别在视图里各拼一遍）。 */
export function moyuChapterPath(index: number, rawTitle: string): string {
  return `chapters/${chapterFileName(index, rawTitle)}`
}

/** 伪装工作区固定文件名（README 预览的入口与标题共用）。 */
export const MOYU_README_NAME = 'README.md'

export function chapterFileName(index: number, rawTitle: string): string {
  const clean =
    rawTitle
      .replace(/^第[一二三四五六七八九十百千0-9]+章\s*/, '')
      .trim()
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/^_+/, '')
      .replace(/_+$/, '') || 'chapter'
  const clipped = Array.from(clean).slice(0, 32).join('')
  return `${String(index + 1).padStart(4, '0')}_${clipped}.ts`
}

export function extractMoyuTurnBlocks(content: ChapterContent, chapterName = ''): MoyuTurnBlock[] {
  const lines = chapterContentLines(content)
  const starts = playUnitStarts(lines)
  if (content.kind === 'text') {
    const blocks: MoyuTurnBlock[] = lines.flatMap((line, index) =>
      line.text.trim() === ''
        ? []
        : [
            {
              kind: 'paragraph' as const,
              text: line.text,
              paragraphIndex: starts[index] ?? 0,
              nodeId: line.nodeId,
            },
          ],
    )
    // PDF 以现有插图卡提供原页，扫描页即使没有可朗读的段落也能展开。
    if (content.pdfPage) {
      blocks.push({
        kind: 'image',
        ...content.pdfPage,
        alt: chapterName,
        nodeId: content.pdfPage.resourceId,
        paragraphIndex: 0,
      })
    }
    return blocks
  }

  const pids = playUnitStartsByNode(lines, starts)
  const hasRichBlocks = lines.some((line) => line.nodeId !== null)
  const nodeOrder = new Map<string, number>()
  const sourceOrder = new WeakMap<ContentNode, number>()
  const nodesById = new Map<string, ContentNode>()
  const verbatimNodes = new Set<string>()
  const paragraphContainers = new Set<string>()
  const collectParagraphContainers = (nodes: readonly ContentNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'element' || node.kind === 'link') {
        if (node.kind === 'element' && pids.has(node.id)) paragraphContainers.add(node.id)
        collectParagraphContainers(node.children)
      }
    }
  }
  collectParagraphContainers(content.nodes)
  let nextOrder = 0
  const indexNodes = (nodes: readonly ContentNode[], insideParagraph: boolean, verbatim = false): void => {
    for (const node of nodes) {
      sourceOrder.set(node, nextOrder)
      if (node.kind !== 'text') {
        nodeOrder.set(node.id, nextOrder)
        nodesById.set(node.id, node)
        if (verbatim) verbatimNodes.add(node.id)
      }
      nextOrder += 1
      if (node.kind === 'element' || node.kind === 'link') {
        indexNodes(
          node.children,
          insideParagraph || paragraphContainers.has(node.id),
          verbatim || (node.kind === 'element' && node.tag === 'pre'),
        )
      }
    }
  }
  indexNodes(content.nodes, false)

  // 文本节点可在 chapterContentLines 拼行时重新接合，只查 JSON 会漏掉跨节点的标记碰撞。
  const source = `${JSON.stringify(content)}\n${lines.map((line) => line.text).join('\n')}`
  let markerSalt = 0
  let markerSeq = 0
  const marker = (): string => {
    let value = `\uE000moyu-${markerSalt}-${markerSeq++}\uE001`
    while (source.includes(value)) {
      markerSalt += 1
      value = `\uE000moyu-${markerSalt}-${markerSeq++}\uE001`
    }
    return value
  }
  const lifted = new Map<string, { kind: 'image' | 'link'; text: string; order: number; standalone: boolean }>()
  const orderMarkers = new Map<string, number>()
  const maskNodes = (nodes: readonly ContentNode[], insideParagraph: boolean, root = false): ContentNode[] =>
    nodes.map((node) => {
      const order = sourceOrder.get(node) ?? nextOrder++
      if (node.kind === 'text') {
        if (!root) return node
        const token = marker()
        orderMarkers.set(token, order)
        return { kind: 'text', text: token + node.text }
      }
      if (node.kind === 'image') {
        const token = marker()
        lifted.set(token, { kind: 'image', text: node.alt, order, standalone: !insideParagraph })
        orderMarkers.set(token, order)
        return { ...node, alt: token }
      }
      if (node.kind !== 'element' && node.kind !== 'link') return node
      const nestedInside = insideParagraph || paragraphContainers.has(node.id)
      const children = maskNodes(node.children, nestedInside)
      if (node.kind === 'link' && !nestedInside) {
        const token = marker()
        lifted.set(token, { kind: 'link', text: node.children.map(textOf).join(''), order, standalone: true })
        orderMarkers.set(token, order)
        return { ...node, children: [{ kind: 'text', text: token }] }
      }
      if (root) {
        const token = marker()
        orderMarkers.set(token, order)
        return { ...node, children: [{ kind: 'text', text: token }, ...children] }
      }
      return { ...node, children }
    })
  const masked = hasRichBlocks ? { ...content, nodes: maskNodes(content.nodes, false, true) } : content
  const maskedLines = chapterContentLines(masked)
  const paragraphs: MoyuTurnBlock[] = []
  const paragraphOrder = new Map<MoyuTurnBlock, number>()
  // 标记式样固定（`\uE000moyu-<salt>-<seq>\uE001`）：单趟正则扫描替代「每个标记 split/join 全文」的 O(L×M) 剔除。
  const MARKER_TOKEN_SOURCE = '\\uE000moyu-\\d+-\\d+\\uE001'
  const MARKER_TOKEN_G = new RegExp(MARKER_TOKEN_SOURCE, 'g')
  // 图片占位与普通标记同一趟剔除：分两趟会让去掉占位后刚接合的字面量被第二趟误认成新标记。
  const MASKED_MARKER_G = new RegExp(`\\[图片：(${MARKER_TOKEN_SOURCE})\\]|(${MARKER_TOKEN_SOURCE})`, 'g')
  const markerOrderOf = (text: string): number | null => {
    let order: number | null = null
    for (const match of text.matchAll(MARKER_TOKEN_G)) {
      const value = orderMarkers.get(match[0])
      if (value !== undefined && (order === null || value < order)) order = value
    }
    return order
  }
  const cleanMaskedText = (text: string): string =>
    text.replace(MASKED_MARKER_G, (match, imageToken: string | undefined, token: string | undefined) => {
      if (imageToken !== undefined) return lifted.get(imageToken)?.kind === 'image' ? '' : match
      return token !== undefined && orderMarkers.has(token) ? '' : match
    })

  if (!hasRichBlocks) {
    const segments = trimInlineSegments(content.nodes.flatMap((node) => inlineSegmentsOf(node, false)))
    const text = segments.map((segment) => segment.text).join('')
    if (text !== '') {
      const block: MoyuTurnBlock = {
        kind: 'paragraph',
        text,
        paragraphIndex: 0,
        nodeId: null,
        ...(segments.some((segment) => segment.kind === 'link') ? { segments } : {}),
      }
      paragraphs.push(block)
      paragraphOrder.set(block, sourceOrder.get(content.nodes[0] as ContentNode) ?? 0)
    }
  } else {
    let previousOrder = 0
    maskedLines.forEach((line, index) => {
      if (line.text.trim() === '') return
      const node = line.nodeId === null ? undefined : nodesById.get(line.nodeId)
      const baseOrder =
        line.nodeId !== null && node !== undefined
          ? (sourceOrder.get(node) ?? previousOrder)
          : (markerOrderOf(line.text) ?? previousOrder)
      previousOrder = baseOrder
      const standalone = [...lifted.entries()]
        .filter(([, item]) => item.standalone)
        .map(([token, item]) => ({ token, item, surface: item.kind === 'image' ? imagePlaceholderOf(token) : token }))
        .sort((a, b) => line.text.indexOf(a.surface) - line.text.indexOf(b.surface))
      const pieces: string[] = []
      let rest = line.text
      for (const { surface } of standalone) {
        const at = rest.indexOf(surface)
        if (at < 0) continue
        pieces.push(rest.slice(0, at))
        rest = rest.slice(at + surface.length)
      }
      pieces.push(rest)
      for (const piece of pieces) {
        const text = cleanMaskedText(piece)
        if (text.trim() === '') continue
        const block: MoyuTurnBlock = {
          kind: 'paragraph',
          text,
          paragraphIndex: starts[index] ?? 0,
          nodeId: line.nodeId,
        }
        if (line.nodeId !== null && node !== undefined && hasAttachment(node)) {
          const segments = inlineSegmentsOf(node, node.kind !== 'text' && verbatimNodes.has(node.id))
          const full = segments.map((segment) => segment.text).join('')
          if (!full.includes('\n')) {
            block.text = trimInlineSegments(segments)
              .map((segment) => segment.text)
              .join('')
            if (block.text.trim() === '') continue
            if (segments.some((segment) => segment.kind === 'link')) block.segments = trimInlineSegments(segments)
          }
        }
        paragraphs.push(block)
        paragraphOrder.set(block, markerOrderOf(piece) ?? baseOrder)
      }
    })
  }

  const attachments: Array<{
    block: MoyuTurnBlock
    order: number
    anchorOrder: number | null
  }> = []
  let paragraphIndex = 0
  const walk = (nodes: readonly ContentNode[], insideParagraph: boolean, anchorOrder: number | null): void => {
    for (const node of nodes) {
      if (node.kind === 'element') {
        const start = pids.get(node.id)
        const nextAnchor = start === undefined ? anchorOrder : (nodeOrder.get(node.id) ?? null)
        if (start !== undefined) paragraphIndex = start
        walk(node.children, insideParagraph || start !== undefined, nextAnchor)
        continue
      }
      if (node.kind === 'image') {
        const order = nodeOrder.get(node.id) ?? nextOrder++
        attachments.push({
          block: {
            kind: 'image',
            resourceId: node.resourceId,
            alt: node.alt,
            width: node.width,
            height: node.height,
            paragraphIndex,
            nodeId: node.id,
          },
          order,
          anchorOrder,
        })
        continue
      }
      if (node.kind === 'link') {
        const order = nodeOrder.get(node.id) ?? nextOrder++
        if (!insideParagraph) {
          attachments.push({
            block: {
              kind: 'link',
              text: normalizeChapterInlineWhitespace(textOf(node)).trim(),
              target: node.target,
              role: node.role,
              paragraphIndex,
              nodeId: node.id,
            },
            order,
            anchorOrder,
          })
        }
        walk(node.children, insideParagraph, anchorOrder)
      }
    }
  }
  walk(content.nodes, !hasRichBlocks, null)

  const out: MoyuTurnBlock[] = []
  const anchored = new Map<number, typeof attachments>()
  const paragraphOrders = new Set(paragraphs.map((paragraph) => paragraphOrder.get(paragraph)))
  const standalone = attachments.filter(
    (attachment) => attachment.anchorOrder === null || !paragraphOrders.has(attachment.anchorOrder),
  )
  for (const attachment of attachments) {
    if (attachment.anchorOrder === null || !paragraphOrders.has(attachment.anchorOrder)) continue
    const list = anchored.get(attachment.anchorOrder) ?? []
    list.push(attachment)
    anchored.set(attachment.anchorOrder, list)
  }
  for (const list of anchored.values()) list.sort((a, b) => a.order - b.order)
  standalone.sort((a, b) => a.order - b.order)
  let standaloneAt = 0
  for (const paragraph of paragraphs) {
    const order = paragraphOrder.get(paragraph) ?? 0
    while (standaloneAt < standalone.length && (standalone[standaloneAt]?.order ?? Infinity) < order) {
      out.push((standalone[standaloneAt++] as (typeof standalone)[number]).block)
    }
    out.push(paragraph)
    for (const attachment of anchored.get(order) ?? []) out.push(attachment.block)
  }
  for (; standaloneAt < standalone.length; standaloneAt += 1)
    out.push((standalone[standaloneAt] as (typeof standalone)[number]).block)
  return out
}

function trimInlineSegments(segments: MoyuInlineSegment[]): MoyuInlineSegment[] {
  const out = segments.map((segment) => ({ ...segment }))
  const first = out[0]
  if (first?.kind === 'text') first.text = first.text.trimStart()
  const last = out.at(-1)
  if (last?.kind === 'text') last.text = last.text.trimEnd()
  return out.filter((segment) => segment.kind !== 'text' || segment.text !== '')
}

function inlineSegmentsOf(node: ContentNode, verbatim = false): MoyuInlineSegment[] {
  const out: MoyuInlineSegment[] = []
  const pushText = (text: string): void => {
    if (text === '') return
    const last = out.at(-1)
    if (last?.kind === 'text') last.text += text
    else out.push({ kind: 'text', text })
  }
  const visit = (current: ContentNode, nestedVerbatim = verbatim): void => {
    switch (current.kind) {
      case 'text':
        pushText(nestedVerbatim ? current.text : normalizeChapterInlineWhitespace(current.text))
        return
      case 'element':
        current.children.forEach((child) => visit(child, nestedVerbatim || current.tag === 'pre'))
        return
      case 'link':
        out.push({
          kind: 'link',
          text: nestedVerbatim ? textOf(current) : normalizeChapterInlineWhitespace(textOf(current)).trim(),
          target: current.target,
          role: current.role,
          nodeId: current.id,
        })
        return
      case 'break':
        pushText('\n')
        return
      case 'image':
      case 'rule':
        return
    }
  }
  visit(node)
  return out
}

function hasAttachment(node: ContentNode): boolean {
  if (node.kind === 'image' || node.kind === 'link') return true
  return (node.kind === 'element' ? node.children : []).some(hasAttachment)
}

function textOf(node: ContentNode): string {
  switch (node.kind) {
    case 'text':
      return node.text
    case 'element':
    case 'link':
      return node.children.map(textOf).join('')
    case 'break':
      return '\n'
    case 'image':
    case 'rule':
      return ''
  }
}
