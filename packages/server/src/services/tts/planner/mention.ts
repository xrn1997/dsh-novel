import type { ChapterCarryState, MentionRecord } from './types.js'
import { scanQuotes } from './splitter.js'
import type { QuoteScan } from './splitter.js'
import { tokenize } from './mention-lexicon.js'
import type { SegToken } from './mention-lexicon.js'
import { hasActionColonAfter, hasHumanContext, hasTightSpeechCue } from './mention-match.js'
import { finalizeParagraphGenders, mentionOf, roleHintOf, spanAt } from './mention-hint.js'
import {
  type ScanBase,
  chooseCandidate,
  collectStatsAndSeeds,
  protagonistMention,
  walkChapter,
} from './mention-scan.js'

export { normalizeEntityName } from './mention-lexicon.js'
export { isStopWordName, stripTitleSuffix } from './mention-match.js'

/**
 * 角色提及抽取：**零外部依赖，以 Node 原生 `Intl.Segmenter` 词边界为基础**，
 * 结合「姓氏表 + 称谓后缀 + 停用词」与「锚点优先非姓氏发现 + 章内种子回扫」。
 *
 * 最重要的一条不变量：**整名优先，退短需要证据，步进按实际词块走**。
 * - `林明远` 与 `林明哲`、`欧阳修` 与 `欧阳锋` 各自成键；
 * - 绝不从多字常用词内部起头（`前方出现` 不会切出 `方出现`），被拒候选只前进 1 个词元，
 *   绝不吞掉后面的真名（`前方叶尘走了过来` 仍能抽到 `叶尘`）；
 * - 弱姓（`冷/计/明/方/云…`）的 2 字词必须紧贴说话提示或称谓才算人名，3 字候选同样拦截
 *   虚词中字与动词尾字（`云青瑶` 不受影响，`东出事`/`马等他`/`却在计` 直接拦截）；
 * - 西幻音译、绰号、职衔（`克莱恩`/`奥黛丽`/`小舞`/`药老`/`大师兄`/`系统`）在强说话/动作
 *   主语槽位发现后记入本章种子，并回扫全章。
 *
 * 命名空间：有姓专名与锚点种子走 `global`；`黑衣人` / `掌柜` / `灰袍老者` 等无名临时角色走 `chapter`。
 */

// ── 主入口 ──────────────────────────────────────────────────────────────

/**
 * 扫一章的段落，产出按出现序的提及。顺序是归因面的时间轴：同一段里先出现的提及先被读到。
 * 第一人称「我」只在引号外注册；引号内的「我」是对话词，不能成为本章说话人实体。
 *
 * 两遍遍历：第一遍只收**本章**统计与强锚点种子，第二遍据统计与种子回扫。
 * 抽取不读全书历史，同一章同一输入恒等（`ADR-0132` 的确定性）。
 */
export function extractMentions(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry?: ChapterCarryState,
): MentionRecord[] {
  // 两遍扫描（统计一遍、产出提及一遍）共用同一份分词与引号扫描：段文本与起始引号态在第二遍逐段
  // 复现，故缓存全命中；没有它，`Intl.Segmenter` 与引号扫描各要跑两遍（实测占 ~31%）。
  const tokenCache = new Map<string, SegToken[]>()
  const scanCache = new Map<string, { startInQuote: boolean; scan: QuoteScan }>()
  const tokensOf = (text: string): SegToken[] => {
    let tokens = tokenCache.get(text)
    if (tokens === undefined) {
      tokens = tokenize(text)
      tokenCache.set(text, tokens)
    }
    return tokens
  }
  const scanOf = (text: string, startInQuote: boolean): QuoteScan => {
    const hit = scanCache.get(text)
    if (hit !== undefined && hit.startInQuote === startInQuote) return hit.scan
    const scan = scanQuotes(text, startInQuote)
    scanCache.set(text, { startInQuote, scan })
    return scan
  }
  const stats = collectStatsAndSeeds(paragraphs, chapterIndex, carry, tokensOf, scanOf)
  const mentions: MentionRecord[] = []
  let activeParaIndex = -1
  let activeParaText = ''
  let activeParaSpans: readonly { start: number; end: number }[] = []
  let paraBuffer: MentionRecord[] = []

  const flushParagraph = (): void => {
    if (paraBuffer.length === 0) return
    finalizeParagraphGenders(activeParaText, activeParaSpans, paraBuffer)
    mentions.push(...paraBuffer)
    paraBuffer = []
  }

  const pushMention = (base: ScanBase, record: MentionRecord): void => {
    if (base.paragraphIndex !== activeParaIndex) {
      flushParagraph()
      activeParaIndex = base.paragraphIndex
      activeParaText = base.text
      activeParaSpans = base.spans
    }
    paraBuffer.push(record)
  }

  walkChapter(
    paragraphs,
    chapterIndex,
    carry,
    stats.seeds,
    (event) => {
      if (event.kind === 'protagonist') {
        pushMention(event.base, protagonistMention(event.base))
        return 1
      }
      if (event.kind === 'role' || event.kind === 'seed') {
        pushMention(
          event.base,
          mentionOf(event.base.text, event.candidate, event.base.offset, event.base.paragraphIndex, event.base.spans),
        )
        return event.candidate.tokenCount
      }
      if (event.kind === 'personal') {
        const picked = chooseCandidate(event.options, stats, event.base)
        if (picked !== undefined) {
          const inQuote = spanAt(event.base.spans, event.base.offset) !== undefined
          const isVoc =
            inQuote &&
            roleHintOf(event.base.text, event.base.offset, picked.surface, true, event.base.spans) === 'vocative'
          const isAnchored =
            picked.hasTitle ||
            isVoc ||
            stats.anchoredNames.has(picked.surface) ||
            (stats.standaloneShort.get(picked.surface) ?? 0) >= 2 ||
            hasTightSpeechCue(event.base.text, event.base.offset, picked.surface.length) ||
            hasActionColonAfter(event.base.text, event.base.offset + picked.surface.length)
          if (
            stats.hasDialoguesInChapter &&
            picked.weakSurname &&
            !isAnchored &&
            !(picked.surface.length >= 3 && hasHumanContext(event.base.text, event.base.offset, picked.surface.length))
          ) {
            return 1
          }
          pushMention(
            event.base,
            mentionOf(event.base.text, picked, event.base.offset, event.base.paragraphIndex, event.base.spans),
          )
          // 若被否决的最长候选只是「基名 + 称谓后缀」（如 `王林师兄` 退成 `王林`），必须跨过称谓词元，
          // 防止后面的 `师兄` 又被当成 `师` 姓人物重新抽出。
          const longest = event.options[0]
          if (longest !== undefined && longest.hasTitle && longest.surface.startsWith(picked.surface)) {
            return longest.tokenCount
          }
          return picked.tokenCount
        }
        return 1
      }
      return 1
    },
    tokensOf,
    scanOf,
  )
  flushParagraph()
  return mentions
}
