import type { ChapterContent, ContentNode } from './wire.js'

/**
 * 正文投影与播放单元切分：文字面在 Node 半与浏览器半之间的唯一口径（导出、AI 工具、阅读器与播放层共用）。
 * 播放层按 `splitParagraphs` 切单元，屏上段号是这批单元的对位面（`playUnitStarts` / `playUnitStartsByNode`）。
 * 零运行时依赖（只 type-only import `./wire.js`）；本文件 inline 进 client bundle，纯度门管这一条。
 *
 * 两个分支：① `text` 行内逐字通过，只做空白行规约（`normalizeChapterText`，幂等），不解释尖括号、
 * 不解实体——再解释一次会吃掉小说里合法的标签字样；② `rich` 只遍历本树，不追链接目标（会绕圈重复整本），
 * 文字输出不含资源/节点 ID 与任何存储路径。展示读口可另取行内链接和图片的来源。
 *
 * 结构映射（正文契约按 `\n` 分段）：块级元素各自落一行，行内只留文字；表格行以 `\n` 分隔、单元格以制表符
 * 分列；`<br>` 落成换行；分隔线不发明字符但同样收行（`a<hr/>b` → `a\nb`）；图片输出 `[图片：替代文字]`
 * 或 `[图片]`；pre 子树逐字保留。块级元素出现在行内上下文时仍按块自己的投影取值（钉子见
 * `tests/shared/chapter-text.test.ts` 的「链接里套 pre」）。
 *
 * rich 分支的行规约（源码空白折单空格、逐行 trim、丢空行）由投影自己承担：rich 不过 `normalizeChapterText`，
 * 而逐行 trim 会丢 pre 缩进；投影里不规约又会把排版 XHTML 的缩进带进文字面。故非 pre 收口、pre 整棵绕过。
 * 折叠边界是「源码排版 vs 硬断行」：只有 `<br>` 与块级边界才断行；pre 两样都不做。口径见 `SOURCE_WS`。
 */

/** 块级元素：边界即换行（浏览器渲染语义）。b/i 与结构容器在导入期已规范为 strong/em/div */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  // 折叠只影响阅读器显示。标题、正文和后续段落在朗读、导出时仍各自成行。
  'details',
  'summary',
  'pre',
  'ul',
  'ol',
  'li',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
])

/** 单元格：表格行内的列边界（见 rowLines） */
const CELL_TAGS: ReadonlySet<string> = new Set(['td', 'th'])

/** 源码的可折叠空白：HTML 渲染把连续空白折成一个空格；`\s` 含 NBSP 与全角空格。对照口径是
 *  `packages/engine/src/dom.ts` 的 `nodeText`，不是 `cleanText`（后者不折 NBSP）。 */
const SOURCE_WS = /\s+/g

/** 一条已定形的行（行内无换行）+ 起始块节点 id（null = 行内内容/硬断行/分隔线起头）。
 *  行携带块身份，才能让文字面、播放单元与段号共用同一份清单。 */
export interface ChapterContentLine {
  readonly text: string
  readonly nodeId: string | null
}

/** 正文 → 行清单（文字面与阅读器段号的共同来源）；text 分支无块身份。 */
export function chapterContentLines(content: ChapterContent): ChapterContentLine[] {
  if (content.kind === 'text') {
    const text = normalizeChapterText(content.text)
    return text === '' ? [] : text.split('\n').map((line) => ({ text: line, nodeId: null }))
  }
  return flowLines(content.nodes, false)
}

/** 图片在文字面里的占位字面（`[图片：替代文字]` / `[图片]`）。判空与输出用同一个 trim：
 *  `alt: ' 地图 '` 的输出里不留源文件的排版空白。消费方要认「这一行是图片」时用同一份格式，别抄第二次。 */
export function imagePlaceholderOf(alt: string): string {
  const trimmed = alt.trim()
  return trimmed === '' ? '[图片]' : `[图片：${trimmed}]`
}

/** 扫描页仍可看原图，但没有可用于起听的文字层。未载入的页要等读到正文才能判断。 */
export function isScannedPdfPage(content: ChapterContent | null | undefined): boolean {
  return content?.kind === 'text' && !!content.pdfPage && !content.text.trim()
}

export function chapterContentToText(content: ChapterContent): string {
  // text 分支只做空白行规约：不套 contentToText/htmlToText（头注 ①）
  if (content.kind === 'text') return normalizeChapterText(content.text)
  return flowLines(content.nodes, false)
    .map((line) => line.text)
    .join('\n')
}

/** 正文文字的行规约：逐行 trim → 去首尾空行 → 相邻空行折叠一个；对已规约文本幂等，只动空白与换行。 */
export function normalizeChapterText(raw: string): string {
  // 先裁边再分行，避免长篇的前导空行逐次 shift 移动整个数组。
  const text = raw.trim()
  if (!text.includes('\n')) return text
  const lines = text.split('\n')
  let count = 0
  let unchanged = true
  for (const value of lines) {
    const line = value.trim()
    if (value.length !== line.length) unchanged = false
    // 写游标只覆盖已读区域，不额外构造两份行数组。
    if (line !== '' || lines[count - 1] !== '') lines[count++] = line
  }
  if (unchanged && count === lines.length) return text
  lines.length = count
  return lines.join('\n')
}

/** 行内空白折单空格；边界 trim 由完整行负责，片段自身不 trim，以免吃掉节点间真实空格。 */
export function normalizeChapterInlineWhitespace(text: string): string {
  return text.replace(SOURCE_WS, ' ')
}

type Link = Extract<ContentNode, { kind: 'link' }>
type Image = Extract<ContentNode, { kind: 'image' }>
type ElementNode = Extract<ContentNode, { kind: 'element' }>

/** 仅展示需要的来源。片段拼回的文字严格等于原行，图片的文字仍是共享占位。 */
export interface ChapterLinePart {
  readonly text: string
  readonly link?: Link
  readonly image?: Image
}

export interface RichChapterLine extends ChapterContentLine {
  /** 只给带链接或图片的行分配片段。 */
  readonly parts?: readonly ChapterLinePart[]
  /** 片段不在块内。硬断行的续行也可能没有 nodeId，不能据它判断。 */
  readonly root?: true
}

/** 和文字、语音共用同一趟拼行，只在需要交互的读口保留来源。 */
export function richChapterLines(content: Extract<ChapterContent, { kind: 'rich' }>): RichChapterLine[] {
  return flowLines(content.nodes, false, { root: true })
}

interface InlineContext {
  readonly root: boolean
  readonly link?: Link
}

/** 块行按自己的规约落定，尤其是 pre、表格和被链接包裹的块，不再交外层折空白。 */
function blockLines(node: ElementNode, verbatim: boolean, source?: InlineContext): RichChapterLine[] {
  const nested = source?.root ? { ...source, root: false } : source
  const lines =
    node.tag === 'tr'
      ? rowLines(node, verbatim, nested)
      : flowLines(node.children, verbatim || node.tag === 'pre', nested)
  // 嵌套共用一行时段号归内层（真正承载锚点的元素）。
  const first = lines[0]
  if (first !== undefined && first.nodeId === null) lines[0] = { ...first, nodeId: node.id }
  return lines
}

/** 软文本合并，硬断行收行，块级边界在收行后原样插入子树。非 pre 逐行折空白、trim 并丢空行。 */
function flowLines(
  nodes: readonly ContentNode[],
  verbatim: boolean,
  source?: InlineContext,
  stray = false,
): RichChapterLine[] {
  const lines: RichChapterLine[] = []
  let inline = ''
  let parts: ChapterLinePart[] | undefined
  let afterBreak = false
  let trimNext = !verbatim
  const flush = (hard = false): void => {
    const text = verbatim ? inline : inline.trimEnd()
    if (text !== '' || (verbatim && (hard || afterBreak))) {
      const line: RichChapterLine = { text, nodeId: null }
      if (parts) {
        const last = parts.at(-1)
        if (last && text.length !== inline.length) {
          parts.pop()
          if (last.text !== ' ') parts.push({ ...last, text: last.text.trimEnd() })
        }
        lines.push(source?.root ? { ...line, parts, root: true } : { ...line, parts })
      } else lines.push(line)
    }
    inline = ''
    parts = undefined
    afterBreak = hard
    trimNext = !verbatim
  }
  const put = (value: string, link?: Link, image?: Image): void => {
    // 源码空白在文字节点内已收口，这里只合并跨节点的连续空白。pre 的空行和缩进逐字留。
    const text = trimNext ? value.trimStart() : value
    if (text === '') return
    // 只检查新片段的末尾，避免每拼一次都把累计字符串重新展平。
    trimNext = !verbatim && text.endsWith(' ')
    if (!parts && (link || image)) parts = inline === '' ? [] : [{ text: inline }]
    if (parts) parts.push({ text, ...(link && { link }), ...(image && { image }) })
    inline += text
  }
  const multiline = (value: string, link?: Link, image?: Image): void => {
    for (const [index, part] of value.split('\n').entries()) {
      if (index > 0) flush(true)
      put(verbatim ? part : normalizeChapterInlineWhitespace(part), link, image)
    }
  }
  const visit = (node: ContentNode, origin?: InlineContext): void => {
    if (node.kind === 'text') {
      if (verbatim && node.text.includes('\n')) multiline(node.text, origin?.link)
      else put(verbatim ? node.text : normalizeChapterInlineWhitespace(node.text), origin?.link)
    } else if (node.kind === 'image') {
      multiline(imagePlaceholderOf(node.alt), origin?.link, origin ? node : undefined)
    } else if (node.kind === 'break') {
      flush(true)
    } else if (node.kind === 'rule' || (node.kind === 'element' && BLOCK_TAGS.has(node.tag))) {
      const block = node.kind === 'rule' ? [] : blockLines(node, verbatim, origin)
      if (stray) {
        // 非规范的表格行里，单元格外的块仍按旧口径两侧加换行，作为末列的普通文字收口。
        flush(true)
        for (const [index, line] of block.entries()) {
          if (index > 0) flush(true)
          if (line.parts) {
            for (const part of line.parts) multiline(part.text, part.link, part.image)
          } else multiline(line.text)
        }
        flush(true)
      } else {
        flush()
        if (block.some((line) => line.text.trim() !== '')) {
          for (const line of block) lines.push(line)
        }
      }
    } else {
      const nested = origin && node.kind === 'link' ? { ...origin, link: node } : origin
      for (const child of node.children) visit(child, nested)
    }
  }
  for (const node of nodes) visit(node, source)
  flush()
  return lines
}

/** 单元格先各自收口，杂散内容整体并入末列（不为它猜列序）。 */
function rowLines(row: ElementNode, verbatim: boolean, source?: InlineContext): RichChapterLine[] {
  const cells: RichChapterLine[][] = []
  const stray: ContentNode[] = []
  for (const child of row.children) {
    if (child.kind === 'element' && CELL_TAGS.has(child.tag)) cells.push(flowLines(child.children, verbatim, source))
    else stray.push(child)
  }
  if (stray.length > 0) {
    const tail = flowLines(stray, verbatim, source, true)
    if (tail.length > 0) cells.push(tail)
  }
  return joinCells(cells)
}

/** 前一格末行和下一格首行合并，保留前格起始块身份。空单元格也占一个制表符。 */
function joinCells(cells: readonly RichChapterLine[][]): RichChapterLine[] {
  const out: RichChapterLine[] = []
  let parts: ChapterLinePart[] | undefined
  for (const cell of cells) {
    const head = cell[0] ?? { text: '', nodeId: null }
    const last = out.at(-1)
    if (last === undefined) out.push(head)
    else {
      const text = last.text + '\t' + head.text
      if (!parts && (last.parts || head.parts)) parts = last.parts?.slice() ?? [{ text: last.text }]
      if (parts) {
        parts.push({ text: '\t' })
        for (const part of head.parts ?? [{ text: head.text }]) parts.push(part)
      }
      out[out.length - 1] = parts ? { text, nodeId: last.nodeId, parts } : { text, nodeId: last.nodeId }
    }
    if (cell.length > 1) {
      parts = undefined
      for (let i = 1; i < cell.length; i++) {
        const line = cell[i]
        if (line) out.push(line)
      }
    }
  }
  return out
}

// ── 播放单元切分（听书）──────────────────────────────────────────────────────

/** 播放单元上限（code point 计）：按 UTF-16 码元切会把 emoji 代理对切坏。 */
export const PLAY_UNIT_MAX = 300

/** 句界：超长段在这些字符后二次切开，分隔符留在前片末尾；只收全角句读，半角 `.` 在数字/缩写里太常见。 */
const SENTENCE_END: ReadonlySet<string> = new Set(['。', '！', '？', '；', '…'])

/** 纯空白/标点/符号段不送引擎（legado notReadAloudRegex 口径）。用字符类而非 `\s|\p{C}|…` 交替：
 *  成员重叠会把近匹配串逼成指数回溯——内容可触发的卡死。 */
const NOT_READ_ALOUD = /^[\s\p{C}\p{P}\p{Z}\p{S}]+$/u

/** 正文 → 播放单元：按 `\n` 切段、trim、滤空与纯标点段，超限再切；顺序即播放顺序，切分只动边界不动字。 */
export function splitParagraphs(text: string): string[] {
  const units: string[] = []
  for (const line of text.split('\n')) {
    const para = line.trim()
    if (para === '' || NOT_READ_ALOUD.test(para)) continue
    for (const unit of splitLongParagraph(para)) units.push(unit)
  }
  return units
}

/** 超长段 → ≤ PLAY_UNIT_MAX 的单元：优先句界拼满整句，无句界或一句超限才按 code point 硬切。 */
function splitLongParagraph(para: string): string[] {
  const cps = Array.from(para)
  if (cps.length <= PLAY_UNIT_MAX) return [para]
  const units: string[] = []
  let pending: string[] = []
  for (const piece of sentencePieces(cps)) {
    if (pending.length + piece.length <= PLAY_UNIT_MAX) {
      pending.push(...piece)
      continue
    }
    if (pending.length > 0) {
      units.push(pending.join(''))
      pending = []
    }
    for (let i = 0; i < piece.length; i += PLAY_UNIT_MAX) {
      const chunk = piece.slice(i, i + PLAY_UNIT_MAX)
      if (i + PLAY_UNIT_MAX < piece.length) units.push(chunk.join(''))
      else pending = chunk
    }
  }
  if (pending.length > 0) units.push(pending.join(''))
  return units
}

/** 按句界把 code point 序列切成一串候选片：句界字符留在片尾，末尾没有句界的残片自成一单元 */
function sentencePieces(cps: readonly string[]): string[][] {
  const pieces: string[][] = []
  let start = 0
  for (const [i, ch] of cps.entries()) {
    if (!SENTENCE_END.has(ch)) continue
    pieces.push(cps.slice(start, i + 1))
    start = i + 1
  }
  if (start < cps.length) pieces.push(cps.slice(start))
  return pieces
}

/**
 * 行清单 → 起段号：第 i 项 = 第 i 行之前已占的播放单元数。尺就是 `splitParagraphs`，屏上段号
 * （data-pidx、跟读高亮、从本段听、探针起播）与播放层单元序号共用它；空行与纯标点行占 0 格。
 * 消费点：`ChapterBody` 文字章段号（另加剥章名前缀）与 `ReaderView` 取剥掉行数的前缀。
 */
export function playUnitStarts(lines: readonly { text: string }[]): number[] {
  const starts: number[] = []
  let next = 0
  for (const line of lines) {
    starts.push(next)
    next += splitParagraphs(line.text).length
  }
  return starts
}

/**
 * 行清单 → 块起段号：每个 `nodeId` 首次出现那一行的起段号；无块身份的行不收。段号按行数而非文档序，
 * 同一块占多行时只认起行；起段号仍由 `playUnitStarts` 一份产出，这里只按块身份挑行。
 */
export function playUnitStartsByNode(
  lines: readonly ChapterContentLine[],
  starts: readonly number[] = playUnitStarts(lines),
): Map<string, number> {
  const byNode = new Map<string, number>()
  // 行清单与起段号同趟等长，按下标对位取：挑行的活只在这里，累计的活只在 playUnitStarts
  //（可复用调用方已算好的那一份，不再重算第二遍）。
  starts.forEach((start, index) => {
    const nodeId = lines[index]?.nodeId ?? null
    if (nodeId !== null && !byNode.has(nodeId)) byNode.set(nodeId, start)
  })
  return byNode
}

function defaultChapterTitle(n: number): string {
  return `第 ${n} 章`
}

/**
 * 章节展示名（空串 / 纯空白回退到「第 N 章」，`chapterIndex` 为 0 基）。
 *
 * 为什么不能只用 `??`：书源 `ruleChapterName` 命中空节点或空 List 时产出的是 `""`（或纯空白），
 * 缓存与 wire 里仍是合法字符串，`??` 拦不住它——目录抽屉按钮被压成 12px 空白条、顶条与章首
 * 标题留白、TXT 导出印出 `《书名》· `。不在抓取期改写 `ChapterEntry.name`：既保住缓存槽位、
 * 脚本变量 `chapter.title` 与多语言切换，也能直接救起已落盘的存量目录缓存与空标签本地书。
 *
 * `fallback` 缺省给中文「第 N 章」（Node 半的导出与工具 render 直用）；浏览器半经 `displayChapterTitle`
 * 接入客户端文案单点 `reader.chapterFallback`。
 */
export function chapterTitleOrFallback(
  name: string | null | undefined,
  chapterIndex: number,
  fallback: (n: number) => string = defaultChapterTitle,
): string {
  const trimmed = name?.trim() ?? ''
  return trimmed !== '' ? trimmed : fallback(chapterIndex + 1)
}
