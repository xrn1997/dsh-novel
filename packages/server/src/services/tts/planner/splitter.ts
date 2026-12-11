import type { ChapterCarryState, FragmentKind, RawFragment } from './types.js'

/**
 * 无损角色块切分器。
 *
 * 唯一的硬不变量：同一段产出的所有片段按序拼接**逐字符等于原段**——引号定界符、空白、标点
 * 一个都不丢（`charStart[0] === 0`、相邻片段首尾相接、末片段 `charEnd === paragraph.length`）。
 * UI 高亮与音频字节都靠这条；任何「为了好看」的裁剪都会让播放器与正文错位。
 *
 * 跨段引号只有在 `carry.activeChapterIndex === chapterIndex - 1` 时接续；跳章一律冷启动，
 * 绝不倒抓上一章或扫全书目录——非连续阅读（用户跳读）必须先回到 `inQuote = false`。
 *
 * 非对白引号（拟声/强调/术语）留在旁白块里，不拆成独立 dialogue；右邻心理描写把引号回标成
 * `inner-monologue`，这是「他心想」写在引号后面的网文常见句式。
 */

// ── 引号扫描 ────────────────────────────────────────────────────────────

const QUOTE_PAIRS = new Map<string, string>([
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
  ['"', '"'],
])
const CLOSING_QUOTES = new Set(['”', '」', '』', '"'])

interface QuoteSpan {
  /** 段内起点（含定界符） */
  start: number
  /** 段内终点（开区间，含闭合定界符） */
  end: number
}

export interface QuoteScan {
  /** 最外层引号区间，按出现序、互不重叠 */
  spans: QuoteSpan[]
  endInQuote: boolean
}

/**
 * 扫一段的**最外层**引号区间。嵌套引号只用来配对，不会把外层提前关闭；
 * 段首携带进来的未闭合引号用一个「任意闭合符」的哨兵表示（carry 只存布尔，不存引号种类）。
 * 导出给提及层复用：`inQuote` 必须与切分器同一套状态机，不能各扫各的。
 */
export function scanQuotes(text: string, startInQuote: boolean): QuoteScan {
  const stack: { closer: string | null }[] = startInQuote ? [{ closer: null }] : []
  const spans: QuoteSpan[] = []
  let outerStart: number | null = startInQuote ? 0 : null
  let firstNonSpace = -1
  for (let k = 0; k < text.length; k += 1) {
    const ch = text[k]
    if (ch !== undefined && !/\s/u.test(ch)) {
      firstNonSpace = k
      break
    }
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === undefined) break
    const top = stack[stack.length - 1]

    if (top === undefined) {
      const closer = QUOTE_PAIRS.get(ch)
      if (closer !== undefined) {
        stack.push({ closer })
        outerStart = i
      }
      continue
    }

    if (top.closer === null) {
      // 携带中的引号：段首重复的开引号是网文续段排版（必须在闭合判定之前跳过，避免 ASCII `"` 被当成闭合），
      // 其余位置出现闭合符即收尾。
      const closer = QUOTE_PAIRS.get(ch)
      if (closer !== undefined && i === firstNonSpace) continue
      if (CLOSING_QUOTES.has(ch)) {
        stack.pop()
        if (stack.length === 0) {
          spans.push({ start: outerStart ?? 0, end: i + 1 })
          outerStart = null
        }
        continue
      }
      if (closer !== undefined) {
        stack.push({ closer })
      }
      continue
    }

    if (ch === top.closer) {
      stack.pop()
      if (stack.length === 0) {
        spans.push({ start: outerStart ?? 0, end: i + 1 })
        outerStart = null
      }
      continue
    }

    const closer = QUOTE_PAIRS.get(ch)
    if (closer !== undefined) stack.push({ closer })
  }

  if (stack.length > 0) spans.push({ start: outerStart ?? 0, end: text.length })
  return { spans, endInQuote: stack.length > 0 }
}

/** 剥掉最外层定界符；未闭合段末引号只剥开引号。 */
function innerTextOf(spanText: string): string {
  let inner = spanText
  const first = inner[0]
  if (first !== undefined && QUOTE_PAIRS.has(first)) inner = inner.slice(1)
  const last = inner.slice(-1)
  if (CLOSING_QUOTES.has(last)) inner = inner.slice(0, -1)
  return inner
}

// ── 非对白引号过滤器 ────────────────────────────────────────────────────

/** 出声说话动词（只做「附近有没有人在说」的判断，不承担归因）。 */
const SPEECH_CUE_RE =
  /说道|笑道|沉声道|低声道|冷声道|淡淡道|冷冷道|轻声道|怒喝道|厉声道|问道|答道|喊道|叫道|喝道|回道|回应|开口|解释|反问|追问|打断|嘀咕|嘟囔|喃喃|附和|哂笑|冷笑|轻声说|笑骂|惊呼|叹息|说完|说着|(?:说|问|喊|叫|答|喝)(?=[：:。，！？\s]|$)|(?<![知难不味报])道(?=[：:。，！？\s]|$)/u

/** 心理/独白动词：两侧任一出现，说明这是心声而不是出声对白。 */
const PSYCH_CUE_RE =
  /心想|暗道|暗忖|思忖|心中暗想|心里盘算|默默想到|自言自语|暗自心想|心中想到|心中暗笑|心中一叹|心中一惊|心中一震|心中想|念头/u

/** 术语/固定词：短引用即使没有句末标点也不该当对白。 */
const TERMS = new Set(['系统', '禁地', '禁区', '天才', '规则', '任务', '属性', '面板', '技能', '副本', '宗门', '秘境'])

const QUALIFIER_BEFORE_RE =
  /(?:所谓的|名为|号称|被称为|称作|唤作|写着|刻着|印着|几个大字|这四个字|这几个字|两个字|三个字|四个字)\s*$/u
const QUALIFIER_AFTER_RE =
  /^\s*(?:(?:这|那)(?:一|两|二|三|四|五|六|七|八|九|十|几)?个?(?:大)?字|(?:一|两|二|三|四|五|六|七|八|九|十|几)个?(?:大)?字)/u

/** 拟声字表 + 叠字模式：`轰隆隆` / `咔嚓嚓` / `咚咚咚` 都算拟声，不是对白。 */
const ONO_CHARS = new Set('砰啪轰隆咔嚓哗啦叮咚嘀嗒沙吱呀咕噜噼里啪啦当哐啷唰嗖呼哧噗通扑通嗡哈咚哒嗒滴答')
/** 纯感叹/语气词：即使带 `！` 也是对白，不是拟声。 */
const INTERJECTION_ONLY_RE = /^[哈啊哦嘿喂嗯唉呀哇哟啦嘛]+$/u

function isOnomatopoeia(compact: string): boolean {
  // 句末标点不改变拟声性质：`砰！` / `轰隆！` 仍是音效；纯语气词单独排除
  const s = compact.replace(/[~～\-—…·]/gu, '').replace(/[。！？!?]+$/u, '')
  if (s.length < 1 || s.length > 8) return false
  if (INTERJECTION_ONLY_RE.test(s)) return false
  if (Array.from(s).every((c) => ONO_CHARS.has(c))) return true
  if (/^(.)\1+$/u.test(s)) return true
  return /^(.{1,2})\1+$/u.test(s)
}

/**
 * 非对白引号判据：附近没有强说话/心理动词，且满足「短引用无句末标点」「拟声」「术语」
 * 或「引导词（所谓的/被称为/四个字）」之一。带 `！`/`？`/`……`/`。` 的句子一律保持对白。
 */
export function isNonDialogueQuote(innerText: string, beforeText: string, afterText: string): boolean {
  const inner = innerText.trim()
  const before = beforeText.slice(-10)
  const after = afterText.slice(0, 10)
  if (
    SPEECH_CUE_RE.test(before) ||
    SPEECH_CUE_RE.test(after) ||
    PSYCH_CUE_RE.test(before) ||
    PSYCH_CUE_RE.test(after)
  ) {
    return false
  }
  // 冒号后紧跟引号是明确的说话提示（哪怕动词被省掉，如「伊劲哉摇了摇头：」）
  if (/[：:]\s*$/u.test(before)) return false

  const compact = inner.replace(/\s+/gu, '')
  const length = Array.from(compact).length
  const hasSentencePunctuation = /[。！？!?…]/u.test(compact)
  if (length <= 3 && !hasSentencePunctuation) return true
  if (isOnomatopoeia(compact)) return true
  if (TERMS.has(compact)) return true
  if (QUALIFIER_BEFORE_RE.test(before) || QUALIFIER_AFTER_RE.test(after)) return true
  return false
}

/** 左邻 / 右邻 OS 判据：只在附近没有出声说话动词时生效。 */
function isInnerMonologue(before: string, after: string): boolean {
  const beforeWindow = before.slice(-12)
  const afterWindow = after.slice(0, 12)
  if (SPEECH_CUE_RE.test(beforeWindow) || SPEECH_CUE_RE.test(afterWindow)) return false
  return PSYCH_CUE_RE.test(beforeWindow) || PSYCH_CUE_RE.test(afterWindow)
}

// ── 原子与片段 ──────────────────────────────────────────────────────────

interface Atom {
  start: number
  end: number
  kind: FragmentKind
}

function kindOfSpan(text: string, span: QuoteSpan): FragmentKind {
  const before = text.slice(Math.max(0, span.start - 12), span.start)
  const after = text.slice(span.end, span.end + 12)
  if (isInnerMonologue(before, after)) return 'inner-monologue'
  if (isNonDialogueQuote(innerTextOf(text.slice(span.start, span.end)), before, after)) return 'narration'
  return 'dialogue'
}

/** 一段 → 原子（引号块 + 引号之间的旁白块），顺序覆盖整段。 */
function atomsOf(text: string, spans: readonly QuoteSpan[]): Atom[] {
  const atoms: Atom[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) atoms.push({ start: cursor, end: span.start, kind: 'narration' })
    atoms.push({ start: span.start, end: span.end, kind: kindOfSpan(text, span) })
    cursor = span.end
  }
  if (cursor < text.length) atoms.push({ start: cursor, end: text.length, kind: 'narration' })
  return atoms
}

const OPEN_QUOTE_RE = /[“「『"]/u
const CLOSE_QUOTE_RE = /[”」』"]/u

/** 相邻旁白原子并成一块；对白/独白各自成块。 */
function fragmentsOfAtoms(
  atoms: readonly Atom[],
  text: string,
  paragraphIndex: number,
  chapterIndex: number,
): RawFragment[] {
  const out: RawFragment[] = []
  let start: number | null = null
  let end = 0
  let kind: FragmentKind | null = null

  const flush = (): void => {
    if (start === null || kind === null || end <= start) {
      start = null
      return
    }
    const fragmentText = text.slice(start, end)
    const fragmentIndex = out.length
    out.push({
      id: `ch${chapterIndex}:p${paragraphIndex}:f${fragmentIndex}`,
      paragraphIndex,
      fragmentIndex,
      charStart: start,
      charEnd: end,
      text: fragmentText,
      kind,
      hasOpenQuote: OPEN_QUOTE_RE.test(fragmentText),
      hasCloseQuote: CLOSE_QUOTE_RE.test(fragmentText),
    })
    start = null
  }

  for (const atom of atoms) {
    if (atom.end <= atom.start) continue
    if (kind === 'narration' && atom.kind === 'narration') {
      end = atom.end
      continue
    }
    flush()
    start = atom.start
    end = atom.end
    kind = atom.kind
  }
  flush()
  return out
}

// ── 入口 ────────────────────────────────────────────────────────────────

/**
 * 切一章。纯空白段不产片段，也不占片段序号；未闭合引号只在同章相邻段之间传递。
 * 返回的 `nextCarry` 把 `inQuote` 与说话人状态一起交给下一章，但**只有相邻章**才会被下一章接住。
 */
export function splitParagraphs(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry?: ChapterCarryState,
): { fragments: RawFragment[]; nextCarry: ChapterCarryState } {
  const consecutive = carry !== undefined && carry.activeChapterIndex === chapterIndex - 1
  let inQuote = consecutive ? carry.inQuote : false
  const fragments: RawFragment[] = []

  paragraphs.forEach((text, paragraphIndex) => {
    if (text.trim() === '') return
    const scan = scanQuotes(text, inQuote)
    inQuote = scan.endInQuote
    fragments.push(...fragmentsOfAtoms(atomsOf(text, scan.spans), text, paragraphIndex, chapterIndex))
  })

  return {
    fragments,
    nextCarry: {
      inQuote,
      lastSpeakerId: consecutive ? carry.lastSpeakerId : null,
      pingPongPair: consecutive ? carry.pingPongPair : null,
      activeChapterIndex: chapterIndex,
    },
  }
}
