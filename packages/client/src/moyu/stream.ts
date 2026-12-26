import { chapterContentLines, playUnitStarts, richChapterLines } from '@dsh-novel/shared/chapter-text.js'
import type { RichChapterLine } from '@dsh-novel/shared/chapter-text.js'
import type { ChapterContent, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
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
      link?: { target: ReadingTarget; role: LinkRole }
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
    // 脚注链接也可能只有几个星号，保留可点击的原文。
    if (ordinal > 0 && block.segments === undefined && isSceneBreakLine(entry.text)) {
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

interface LinkPlacement {
  readonly first: RichChapterLine
  standalone: boolean
  hasText: boolean
}

/** 只有根级的单行纯文字链接独立成卡。跨行和包块的链接随正文起听，纯图链接随图片展开。 */
function linkPlacements(lines: readonly RichChapterLine[]): Map<string, LinkPlacement> {
  const links = new Map<string, LinkPlacement>()
  for (const line of lines) {
    if (!line.parts) continue
    for (const { text, link, image } of line.parts) {
      if (!link) continue
      const placement = links.get(link.id) ?? { first: line, standalone: !!line.root, hasText: false }
      if (placement.first !== line || image) placement.standalone = false
      if (!image && text.trim() !== '') placement.hasText = true
      links.set(link.id, placement)
    }
  }
  return links
}

export function extractMoyuTurnBlocks(content: ChapterContent, chapterName = ''): MoyuTurnBlock[] {
  const lines: RichChapterLine[] = content.kind === 'rich' ? richChapterLines(content) : chapterContentLines(content)
  const starts = playUnitStarts(lines)
  const blocks: MoyuTurnBlock[] = []
  const hasRichBlocks = content.kind === 'rich' && lines.some((line) => line.nodeId !== null)
  const links = content.kind === 'rich' ? linkPlacements(lines) : null
  const images = new Set<string>()
  let anchor = 0
  for (const [index, line] of lines.entries()) {
    const paragraphIndex = starts[index] ?? 0
    if (line.nodeId !== null) anchor = paragraphIndex
    if (!line.parts) {
      if (line.text.trim() !== '')
        blocks.push({ kind: 'paragraph', text: line.text, paragraphIndex, nodeId: line.nodeId })
      continue
    }

    // 先给整行确定段号，再把资源提成附件。块内图片随所属行，根级附件仍跟随上一个块。
    const attachments: MoyuTurnBlock[] = []
    let segments: MoyuInlineSegment[] = []
    const flush = (): void => {
      const text = segments.map((segment) => segment.text).join('')
      if (text.trim() !== '') {
        blocks.push({
          kind: 'paragraph',
          text,
          paragraphIndex,
          nodeId: line.nodeId,
          ...(segments.some((segment) => segment.kind === 'link') && { segments }),
        })
      }
      segments = []
    }
    for (const { text, image, link } of line.parts) {
      if (image) {
        // 替代文字可能有换行，同一资源节点只出一张卡。
        if (images.has(image.id)) continue
        images.add(image.id)
        const standalone = line.root && hasRichBlocks && !link
        if (standalone) flush()
        const { id, resourceId, alt, width, height } = image
        const target = standalone ? blocks : attachments
        target.push({
          kind: 'image',
          nodeId: id,
          resourceId,
          alt,
          width,
          height,
          paragraphIndex: standalone ? anchor : paragraphIndex,
          ...(link && !links?.get(link.id)?.hasText && { link: { target: link.target, role: link.role } }),
        })
        continue
      }
      const last = segments.at(-1)
      if (!link) {
        if (last?.kind === 'text') last.text += text
        else segments.push({ kind: 'text', text })
        continue
      }
      const { id, target, role } = link
      if (hasRichBlocks && links?.get(id)?.standalone) {
        flush()
        const previous = blocks.at(-1)
        if (previous?.kind === 'link' && previous.nodeId === id) previous.text += text
        else blocks.push({ kind: 'link', text, nodeId: id, target, role, paragraphIndex: anchor })
      } else if (last?.kind === 'link' && last.nodeId === id) last.text += text
      else segments.push({ kind: 'link', text, nodeId: id, target, role })
    }
    flush()
    for (const attachment of attachments) blocks.push(attachment)
  }

  // PDF 以现有插图卡提供原页，扫描页即使没有可朗读的段落也能展开。
  if (content.kind === 'text' && content.pdfPage) {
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
