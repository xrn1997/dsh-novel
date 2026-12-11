import { PROTAGONIST_I_ENTITY_ID, type ChapterCarryState, type MentionRecord } from './types.js'
import { scanQuotes } from './splitter.js'
import type { QuoteScan } from './splitter.js'
import { COLLECTIVE_WO_RE, TITLE_SUFFIXES, tokenize } from './mention-lexicon.js'
import type { SegToken } from './mention-lexicon.js'
import {
  type Candidate,
  hasActionColonAfter,
  hasTightSpeechCue,
  matchPersonalNameTokens,
  matchRoleLabelTokens,
  matchSeedTokens,
  stripTitleSuffix,
  tryDiscoverSeed,
} from './mention-match.js'
import { ageOf, roleHintOf, spanAt } from './mention-hint.js'

/**
 * 章的扫描状态机与统计：第一遍收统计与强锚点种子，第二遍按统计与种子回扫（两遍共用同一走法）。
 * 候选取舍「长名需要证据，退短是默认」也住这里。
 */

// ── 章内统计与候选取舍 ──────────────────────────────────────────────────

export interface ScanBase {
  text: string
  tokens: readonly SegToken[]
  tokenIndex: number
  offset: number
  paragraphIndex: number
  spans: readonly { start: number; end: number }[]
}

export type ScanEvent =
  | { kind: 'protagonist'; base: ScanBase }
  | { kind: 'role'; base: ScanBase; candidate: Candidate }
  | { kind: 'seed'; base: ScanBase; candidate: Candidate }
  | { kind: 'personal'; base: ScanBase; options: readonly Candidate[] }
  | { kind: 'unmatched'; base: ScanBase }

export interface MentionStats {
  standaloneShort: Map<string, number>
  longCount: Map<string, number>
  seeds: Set<string>
  anchoredNames: Set<string>
  hasDialoguesInChapter: boolean
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/**
 * 一章的扫描状态机（词边界对齐 + 引号携带同源 `splitParagraphs`）。
 * 两次遍历共用它：第一遍收统计与锚点种子，第二遍按统计与种子回扫。
 */
export function walkChapter(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry: ChapterCarryState | undefined,
  seeds: ReadonlySet<string>,
  visit: (event: ScanEvent) => number,
  /** 分词 / 引号扫描的读口：`extractMentions` 两遍扫描共用一份缓存，别的调用方走缺省现算。 */
  tokensOf: (text: string) => SegToken[] = tokenize,
  scanOf: (text: string, startInQuote: boolean) => QuoteScan = scanQuotes,
): void {
  const consecutive = carry !== undefined && carry.activeChapterIndex === chapterIndex - 1
  let inQuote = consecutive ? carry.inQuote : false
  paragraphs.forEach((text, paragraphIndex) => {
    const scan = scanOf(text, inQuote)
    inQuote = scan.endInQuote
    const spans = scan.spans
    const tokens = tokensOf(text)
    let t = 0
    while (t < tokens.length) {
      const tok = tokens[t]
      if (tok === undefined) break
      const base: ScanBase = {
        text,
        tokens,
        tokenIndex: t,
        offset: tok.start,
        paragraphIndex,
        spans,
      }
      if (!tok.isHan) {
        t += 1
        continue
      }
      if (tok.text === '我' || (tok.text.startsWith('我') && !COLLECTIVE_WO_RE.test(tok.text))) {
        if (spanAt(spans, tok.start) === undefined) {
          t += Math.max(1, visit({ kind: 'protagonist', base }))
        } else {
          t += 1
        }
        continue
      }
      const role = matchRoleLabelTokens(text, tokens, t, seeds)
      if (role !== undefined) {
        if (role.kind === 'skip') {
          t += role.tokenCount
          continue
        }
        t += Math.max(1, visit({ kind: 'role', base, candidate: role.candidate }))
        continue
      }
      const seedCandidate = matchSeedTokens(text, tokens, t, seeds)
      if (seedCandidate !== undefined) {
        t += Math.max(1, visit({ kind: 'seed', base, candidate: seedCandidate }))
        continue
      }
      if (
        (tok.text === '和' || tok.text === '与' || tok.text === '跟') &&
        tokens[t + 1] !== undefined &&
        (matchSeedTokens(text, tokens, t + 1, seeds) !== undefined ||
          matchPersonalNameTokens(text, tokens, t + 1).length > 0)
      ) {
        t += 1
        continue
      }
      const options = matchPersonalNameTokens(text, tokens, t)
      if (options.length > 0) {
        t += Math.max(1, visit({ kind: 'personal', base, options }))
        continue
      }
      t += Math.max(1, visit({ kind: 'unmatched', base }))
    }
  })
}

export function collectStatsAndSeeds(
  paragraphs: readonly string[],
  chapterIndex: number,
  carry: ChapterCarryState | undefined,
  tokensOf?: (text: string) => SegToken[],
  scanOf?: (text: string, startInQuote: boolean) => QuoteScan,
): MentionStats {
  const stats: MentionStats = {
    standaloneShort: new Map(),
    longCount: new Map(),
    seeds: new Set(),
    anchoredNames: new Set(),
    hasDialoguesInChapter: false,
  }
  walkChapter(
    paragraphs,
    chapterIndex,
    carry,
    stats.seeds,
    (event) => {
      if (event.base.spans.length > 0) stats.hasDialoguesInChapter = true
      if (event.kind === 'personal') {
        const longest = event.options[0]
        if (longest === undefined) return 1
        if (event.options.length === 1) bump(stats.standaloneShort, longest.surface)
        else bump(stats.longCount, longest.surface)
        for (const opt of event.options) {
          const inQuote = spanAt(event.base.spans, event.base.offset) !== undefined
          const isVoc =
            inQuote &&
            roleHintOf(event.base.text, event.base.offset, opt.surface, true, event.base.spans) === 'vocative'
          if (
            opt.hasTitle ||
            isVoc ||
            hasTightSpeechCue(event.base.text, event.base.offset, opt.surface.length) ||
            hasActionColonAfter(event.base.text, event.base.offset + opt.surface.length)
          ) {
            stats.anchoredNames.add(opt.surface)
            stats.anchoredNames.add(stripTitleSuffix(opt.surface))
          }
        }
        return longest.tokenCount
      }
      if (event.kind === 'role') return event.candidate.tokenCount
      if (event.kind === 'unmatched' && spanAt(event.base.spans, event.base.offset) === undefined) {
        tryDiscoverSeed(event.base.text, event.base.tokens, event.base.tokenIndex, stats.seeds)
      }
      return 1
    },
    tokensOf,
    scanOf,
  )
  // 种子前缀清理：若已有短名/短种子 `P`，则删掉 `P + 非称谓尾巴` 的粘连种子（如 `银儿很快`/`银儿分析` → `银儿`）
  for (const seed of [...stats.seeds]) {
    for (let len = 2; len < seed.length; len += 1) {
      const prefix = seed.slice(0, len)
      const hasShort = stats.seeds.has(prefix) || (stats.standaloneShort.get(prefix) ?? 0) > 0
      if (!hasShort) continue
      const tail = seed.slice(len)
      if (!TITLE_SUFFIXES.includes(tail)) {
        stats.seeds.delete(seed)
        break
      }
    }
  }
  return stats
}

/**
 * 同位置的候选取舍：**长名需要证据，退短是默认**。
 * 证据 = 有歧义位置的长名出现次数 > 独立短名出现次数，或长名后紧跟说话提示。
 * 弱姓 2 字候选必须紧跟说话提示或称谓，绝不凭复现晋级。
 */
export function chooseCandidate(
  options: readonly Candidate[],
  stats: MentionStats,
  base: ScanBase,
): Candidate | undefined {
  const longest = options[0]
  const shortest = options[options.length - 1]
  if (longest === undefined || shortest === undefined) return undefined
  const picked =
    options.length === 1
      ? longest
      : (() => {
          const longCount = stats.longCount.get(longest.surface) ?? 0
          const standalone = stats.standaloneShort.get(shortest.surface) ?? 0
          return longCount > standalone || hasTightSpeechCue(base.text, base.offset, longest.surface.length)
            ? longest
            : shortest
        })()
  if (picked.weakSurname && picked.surface.length === 2 && !picked.hasTitle) {
    if (
      !hasTightSpeechCue(base.text, base.offset, picked.surface.length) &&
      !hasActionColonAfter(base.text, base.offset + picked.surface.length)
    ) {
      return undefined
    }
  }
  return picked
}

export function protagonistMention(base: ScanBase): MentionRecord {
  const window = base.text.slice(Math.max(0, base.offset - 12), Math.min(base.text.length, base.offset + 13))
  return {
    surface: '我',
    normalizedKey: PROTAGONIST_I_ENTITY_ID,
    namespace: 'global',
    paragraphIndex: base.paragraphIndex,
    charOffset: base.offset,
    inQuote: false,
    roleHint: 'subject',
    genderHint: 'unknown',
    ageHint: ageOf(window),
    contextWeight: 0.95,
  }
}
