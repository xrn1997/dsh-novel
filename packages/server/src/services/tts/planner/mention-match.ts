import type { MentionNamespace } from './types.js'
import {
  ACTION_COLON_RE,
  ACTION_TAIL,
  ANCHOR_REACTION_START_RE,
  COMPOUND_SURNAMES,
  COMPOUND_SURNAME_SET,
  FUNCTION_LIKE_SURNAMES,
  FUNCTION_TAIL,
  HAN_ONLY,
  HARD_PARTICLE_MID,
  HARD_REACTION_START_RE,
  HUMAN_CONTEXT_AFTER_RE,
  HUMAN_CONTEXT_BEFORE_RE,
  IDIOM_ABAB_RE,
  NAME_TAIL_CONTINUATION,
  NICKNAME_SEED_RE,
  NON_GIVEN_2CHAR,
  NON_SEED_HEAD_CHARS,
  NON_SEED_WORDS,
  PRONOUN_CHARS,
  PRONOUN_PREFIX_TOKENS,
  RANK_SEED_RE,
  REJECT_TAIL,
  REJECT_TAIL_EXTRA,
  ROLE_LABELS_BY_FIRST,
  ROLE_PATTERNS,
  SINGLE_SURNAMES,
  SPEECH_CUE_RE,
  STOP_WORDS,
  SUFFIX_TITLE_SEED_RE,
  TIGHT_SPEECH_RE,
  TITLE_SUFFIXES,
  WEAK_SURNAMES,
} from './mention-lexicon.js'
import { normalizeEntityName } from './mention-lexicon.js'
import type { SegToken } from './mention-lexicon.js'

/**
 * 姓名与称谓匹配：词元边界上的候选生成（姓 + 名 + 可选称谓）、无名角色标签与锚点种子发现。
 * 行为契约仍由 `mention.ts` 的 `extractMentions` 出口测试钉住；本模块不新增抽象层，只搬移。
 */

const COMMON_NON_NAMES = new Set([
  '道路',
  '路边',
  '路口',
  '白色',
  '白天',
  '白云',
  '白雪',
  '高兴',
  '高速',
  '高处',
  '高原',
  '黄金',
  '林间',
  '林中',
  '林内',
  '林外',
  '苏州',
  '陈年',
  '李子',
  '王朝',
  '王道',
  '江湖',
  '江水',
  '杨树',
  '柳树',
  '花丛',
  '石头',
  '张家',
  '王家',
  '李家',
  '刘家',
  '陈家',
  '杨家',
  '赵家',
  '周家',
  '吴家',
  '郑家',
  '冯家',
  '苏家',
  '林家',
  '马家',
  '牛家',
  '高家',
  '黄家',
  '何家',
  '郭家',
  '罗家',
  '梁家',
  '宋家',
  '唐家',
  '许家',
  '韩家',
  '曾家',
  '彭家',
  '萧家',
])

const STOPWORD_PATTERN =
  /(一愣|一怔|一惊|一震|脸色|眉头|目光|眼神|声音|语气|心中|心里|心头|众人|此时|这时|那时|忽然|突然|顿时|片刻|随后|紧接着|什么|怎么|为什么|不知|难道|只见|听见|听到|看着|看到|看见|两人|二人|几人|那人|此人|大家)/u

/** 停用词 / 非人名黑名单：`此时`、`众人`、`脸色大变` 一律不是人。 */
export function isStopWordName(raw: string): boolean {
  const name = normalizeEntityName(raw)
  if (name === '') return true
  if (STOP_WORDS.has(name)) return true
  if (COMMON_NON_NAMES.has(name)) return true
  if (name.length === 2 && name.endsWith('家')) return true
  return STOPWORD_PATTERN.test(name)
}

/** 去尾部的称谓后缀（`王林师兄` → `王林`）；不是称谓、或去完不足 2 字，就原样返回。 */
export function stripTitleSuffix(name: string): string {
  const title = TITLE_SUFFIXES.find((suffix) => name.endsWith(suffix) && name.length > suffix.length + 1)
  return title === undefined ? name : name.slice(0, -title.length)
}

// ── 候选匹配（基于词元边界）────────────────────────────────────────────

export interface Candidate {
  surface: string
  namespace: MentionNamespace
  hasTitle: boolean
  compound: boolean
  weakSurname: boolean
  tokenCount: number
}

function lastChar(s: string): string {
  return s.slice(-1)
}

/** 2 字名拦功能字/动作/代词尾；3–4 字名拦截动词/人体/虚字尾——`唐三`/`张三` 放行。 */
function tailAllowed(name: string): boolean {
  const tail = lastChar(name)
  if (tail === '') return false
  if (PRONOUN_CHARS.has(tail)) return false
  if (name.length <= 2) return !FUNCTION_TAIL.has(tail) && !ACTION_TAIL.has(tail)
  if (REJECT_TAIL.has(tail) || REJECT_TAIL_EXTRA.has(tail)) return false
  return true
}

function validName(surface: string): boolean {
  if (surface.length < 2 || surface.length > 5) return false
  if (!HAN_ONLY.test(surface)) return false
  if (isStopWordName(surface)) return false
  return tailAllowed(surface)
}

function hasBannedPronounOrMid(base: string, surnameLen: number, compound: boolean): boolean {
  const given = base.slice(surnameLen)
  for (const ch of given) {
    if (PRONOUN_CHARS.has(ch)) return true
  }
  if (!compound && base.length >= 3) {
    const mid = base[1]
    if (mid !== undefined && HARD_PARTICLE_MID.has(mid)) return true
  }
  return false
}

export function hasHumanContext(text: string, startOffset: number, surfaceLen: number): boolean {
  const after = text.slice(startOffset + surfaceLen, startOffset + surfaceLen + 8)
  if (HUMAN_CONTEXT_AFTER_RE.test(after)) return true
  const before = text.slice(Math.max(0, startOffset - 6), startOffset)
  return HUMAN_CONTEXT_BEFORE_RE.test(before)
}

export function hasTightSpeechCue(text: string, offset: number, length: number): boolean {
  return TIGHT_SPEECH_RE.test(text.slice(offset + length))
}

const reactionAt = new RegExp(HARD_REACTION_START_RE.source.slice(1), 'uy')
const actionAt = new RegExp(ACTION_COLON_RE.source.slice(1), 'uy')

export function hasActionColonAfter(text: string, endOffset: number): boolean {
  reactionAt.lastIndex = endOffset
  if (reactionAt.test(text)) return false
  actionAt.lastIndex = endOffset
  return actionAt.test(text)
}

function hasContinuationConflict(base: string, text: string, endOffset: number): boolean {
  const continuations = NAME_TAIL_CONTINUATION.get(lastChar(base))
  if (continuations === undefined) return false
  return continuations.some((word) => text.startsWith(word, endOffset - 1))
}

/** 匹配词元对齐的称谓后缀（兼容单 token `长老` 与切开的 `师 | 兄`）。 */
const titlesByFirst = Map.groupBy(TITLE_SUFFIXES, (title) => title.charAt(0))
function matchTitleAfter(
  text: string,
  tokens: readonly SegToken[],
  nextTokenIndex: number,
): { title: string; endTokenIndex: number } | undefined {
  const startTok = tokens[nextTokenIndex]
  if (startTok === undefined || !startTok.isHan) return undefined
  for (const title of titlesByFirst.get(text.charAt(startTok.start)) ?? []) {
    if (!text.startsWith(title, startTok.start)) continue
    const targetEnd = startTok.start + title.length
    let endIdx = nextTokenIndex
    while (endIdx < tokens.length) {
      const tok = tokens[endIdx]
      if (tok === undefined || !tok.isHan || tok.end > targetEnd) break
      if (tok.end === targetEnd) {
        return { title, endTokenIndex: endIdx + 1 }
      }
      endIdx += 1
    }
  }
  return undefined
}

function matchTokenSpanEnd(
  tokens: readonly SegToken[],
  startTokenIndex: number,
  targetEnd: number,
): number | undefined {
  let idx = startTokenIndex
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok === undefined || !tok.isHan || tok.end > targetEnd) return undefined
    if (tok.end === targetEnd) return idx + 1
    idx += 1
  }
  return undefined
}

function pushWithOptionalTitle(
  options: Candidate[],
  text: string,
  tokens: readonly SegToken[],
  base: string,
  baseTokenCount: number,
  endTokenIndex: number,
  flags: { compound: boolean; weakSurname: boolean },
): void {
  if (!validName(base)) return
  options.push({
    surface: base,
    namespace: 'global',
    hasTitle: false,
    compound: flags.compound,
    weakSurname: flags.weakSurname,
    tokenCount: baseTokenCount,
  })
  const title = matchTitleAfter(text, tokens, endTokenIndex)
  if (title !== undefined) {
    const withTitle = base + title.title
    if (validName(withTitle)) {
      options.push({
        surface: withTitle,
        namespace: 'global',
        hasTitle: true,
        compound: flags.compound,
        weakSurname: flags.weakSurname,
        tokenCount: baseTokenCount + (title.endTokenIndex - endTokenIndex),
      })
    }
  }
}

/** 按词边界匹配「姓 + 1–2 个名字字 + 可选称谓」，返回按长度降序的候选列表。 */
export function matchPersonalNameTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
): readonly Candidate[] {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return []

  const pos = tok.start
  if (pos > 0) {
    const previous = text[pos - 1]
    const current = text[pos]
    if (previous !== undefined && current !== undefined && isStopWordName(previous + current)) return []
  }

  const options: Candidate[] = []

  // 复姓（单 2 字词元如 `欧阳`，或两枚单字词元拼出复姓如 `澹 | 台`）
  let compound: string | undefined
  let surnameTokens = 0
  if (tok.text.length === 2 && COMPOUND_SURNAME_SET.has(tok.text)) {
    compound = tok.text
    surnameTokens = 1
  } else if (tok.text.length === 1) {
    const next = tokens[tokenIndex + 1]
    if (next !== undefined && next.isHan && next.text.length === 1) {
      const joined = tok.text + next.text
      if (COMPOUND_SURNAME_SET.has(joined)) {
        compound = joined
        surnameTokens = 2
      }
    }
  }

  if (compound !== undefined) {
    const afterIdx = tokenIndex + surnameTokens
    const t1 = tokens[afterIdx]
    const t2 = tokens[afterIdx + 1]
    if (t1 !== undefined && t1.isHan) {
      if (t1.text.length === 1) {
        if (t2 !== undefined && t2.isHan && t2.text.length === 1) {
          const base3 = compound + t1.text + t2.text
          if (!hasBannedPronounOrMid(base3, 2, true) && !hasContinuationConflict(base3, text, t2.end)) {
            pushWithOptionalTitle(options, text, tokens, base3, surnameTokens + 2, afterIdx + 2, {
              compound: true,
              weakSurname: false,
            })
          }
        }
        const base2 = compound + t1.text
        if (!hasBannedPronounOrMid(base2, 2, true) && !hasContinuationConflict(base2, text, t1.end)) {
          pushWithOptionalTitle(options, text, tokens, base2, surnameTokens + 1, afterIdx + 1, {
            compound: true,
            weakSurname: false,
          })
        }
      } else if (
        t1.text.length === 2 &&
        !STOP_WORDS.has(t1.text) &&
        !COMMON_NON_NAMES.has(t1.text) &&
        !NON_GIVEN_2CHAR.has(t1.text)
      ) {
        const base = compound + t1.text
        if (!hasBannedPronounOrMid(base, 2, true) && !hasContinuationConflict(base, text, t1.end)) {
          pushWithOptionalTitle(options, text, tokens, base, surnameTokens + 1, afterIdx + 1, {
            compound: true,
            weakSurname: false,
          })
        }
      }
    }
    options.sort((a, b) => b.surface.length - a.surface.length)
    return options
  }

  // 整个 2 字常用词被 ICU 切成单 token（如 `高远`、`计划`、`冷静`、`前方`）
  // 绝不从内部切分或向后吞 1 字；仅在紧跟说话提示、动作冒号或称谓时放行（且非副词/修饰语黑名单）。
  if (tok.text.length === 2) {
    const firstChar = tok.text[0]
    if (firstChar === undefined || !SINGLE_SURNAMES.has(firstChar)) return []
    if (FUNCTION_LIKE_SURNAMES.has(firstChar) && pos > 0) {
      const previous = text[pos - 1]
      if (previous !== undefined && HAN_ONLY.test(previous)) return []
    }
    const prevTok = tokenIndex > 0 ? tokens[tokenIndex - 1] : undefined
    if (prevTok !== undefined && PRONOUN_PREFIX_TOKENS.has(prevTok.text)) return []
    const nextChar = text[tok.end]
    if (nextChar === '地' || nextChar === '的' || nextChar === '着') return []
    if (isStopWordName(tok.text) || NON_GIVEN_2CHAR.has(tok.text)) return []
    if (hasBannedPronounOrMid(tok.text, 1, false)) return []
    const weakSurname = WEAK_SURNAMES.has(firstChar)
    const tightSpeech = hasTightSpeechCue(text, tok.start, tok.text.length)
    const actionColon = hasActionColonAfter(text, tok.end)
    const title = matchTitleAfter(text, tokens, tokenIndex + 1)
    // 句中位置的弱姓 2 字名：紧贴说话提示或动作冒号就是证据，不该被「非句首」一刀切掉
    if (weakSurname && !isClauseStart(text, tok.start) && !tightSpeech && !actionColon && title === undefined) return []
    if (title !== undefined && validName(tok.text + title.title)) {
      options.push({
        surface: tok.text + title.title,
        namespace: 'global',
        hasTitle: true,
        compound: false,
        weakSurname,
        tokenCount: title.endTokenIndex - tokenIndex,
      })
    }
    if ((tightSpeech || actionColon || title !== undefined) && validName(tok.text)) {
      options.push({
        surface: tok.text,
        namespace: 'global',
        hasTitle: false,
        compound: false,
        weakSurname,
        tokenCount: 1,
      })
    }
    options.sort((a, b) => b.surface.length - a.surface.length)
    return options
  }

  // 单字姓词元
  if (tok.text.length !== 1 || !SINGLE_SURNAMES.has(tok.text)) return []
  if (FUNCTION_LIKE_SURNAMES.has(tok.text) && pos > 0) {
    const previous = text[pos - 1]
    if (previous !== undefined && HAN_ONLY.test(previous)) return []
  }
  const weakSurname = WEAK_SURNAMES.has(tok.text)

  // 姓 + 称谓（`林先生` / `周教授`）
  const directTitle = matchTitleAfter(text, tokens, tokenIndex + 1)
  if (directTitle !== undefined) {
    const withTitle = tok.text + directTitle.title
    if (validName(withTitle)) {
      options.push({
        surface: withTitle,
        namespace: 'global',
        hasTitle: true,
        compound: false,
        weakSurname,
        tokenCount: directTitle.endTokenIndex - tokenIndex,
      })
    }
  }

  // 姓 + 名字词元
  const t1 = tokens[tokenIndex + 1]
  if (t1 !== undefined && t1.isHan) {
    if (t1.text.length === 1) {
      const t2 = tokens[tokenIndex + 2]
      if (t2 !== undefined && t2.isHan && t2.text.length === 1) {
        const base3 = tok.text + t1.text + t2.text
        const t3 = tokens[tokenIndex + 3]
        const tailSplitWord = t3 !== undefined && t3.isHan && t3.text.length === 1 ? t2.text + t3.text : undefined
        const splitModifier =
          tailSplitWord !== undefined &&
          (STOP_WORDS.has(tailSplitWord) || NON_GIVEN_2CHAR.has(tailSplitWord) || COMMON_NON_NAMES.has(tailSplitWord))
        const midAllowed =
          !weakSurname ||
          (!REJECT_TAIL.has(t1.text) &&
            !REJECT_TAIL_EXTRA.has(t1.text) &&
            !HARD_PARTICLE_MID.has(t1.text) &&
            !PRONOUN_CHARS.has(t1.text))
        const title3 = matchTitleAfter(text, tokens, tokenIndex + 3)
        const weakContextOk =
          !weakSurname ||
          title3 !== undefined ||
          hasTightSpeechCue(text, tok.start, base3.length) ||
          hasActionColonAfter(text, t2.end) ||
          hasHumanContext(text, tok.start, base3.length)
        if (
          !splitModifier &&
          midAllowed &&
          weakContextOk &&
          !hasBannedPronounOrMid(base3, 1, false) &&
          !hasContinuationConflict(base3, text, t2.end)
        ) {
          pushWithOptionalTitle(options, text, tokens, base3, 3, tokenIndex + 3, {
            compound: false,
            weakSurname,
          })
        }
      }
      const base2 = tok.text + t1.text
      if (!hasBannedPronounOrMid(base2, 1, false) && !hasContinuationConflict(base2, text, t1.end)) {
        const allowWeak2 = !weakSurname || hasTightSpeechCue(text, tok.start, base2.length)
        if (allowWeak2) {
          pushWithOptionalTitle(options, text, tokens, base2, 2, tokenIndex + 2, {
            compound: false,
            weakSurname,
          })
        } else {
          // 弱姓 2 字本身不能直接当人名，但如果后面紧跟称谓（`云师兄` 已在上面的「姓 + 称谓」处理；`云青师兄` 无此形），仍保留带称谓候选
          const titleAfter2 = matchTitleAfter(text, tokens, tokenIndex + 2)
          if (titleAfter2 !== undefined) {
            const withTitle = base2 + titleAfter2.title
            if (validName(withTitle)) {
              options.push({
                surface: withTitle,
                namespace: 'global',
                hasTitle: true,
                compound: false,
                weakSurname,
                tokenCount: titleAfter2.endTokenIndex - tokenIndex,
              })
            }
          }
        }
      }
    } else if (t1.text.length === 2) {
      // 单姓 + 2 字词元（如 `林 | 明哲` / `林 | 向前` / `别 | 冲动`）
      const base3 = tok.text + t1.text
      const tightSpeech = hasTightSpeechCue(text, tok.start, base3.length)
      const titleAfter = matchTitleAfter(text, tokens, tokenIndex + 2)
      const dictBlocked = STOP_WORDS.has(t1.text) || COMMON_NON_NAMES.has(t1.text) || NON_GIVEN_2CHAR.has(t1.text)
      const weakBlocked = weakSurname && !tightSpeech && titleAfter === undefined
      const contBlocked = !tightSpeech && hasContinuationConflict(base3, text, t1.end)
      if (!weakBlocked && (!dictBlocked || tightSpeech) && !contBlocked && !hasBannedPronounOrMid(base3, 1, false)) {
        pushWithOptionalTitle(options, text, tokens, base3, 2, tokenIndex + 2, {
          compound: false,
          weakSurname,
        })
      }
    }
  }

  options.sort((a, b) => b.surface.length - a.surface.length)
  return options
}

export type RoleMatch = { kind: 'emit'; candidate: Candidate } | { kind: 'skip'; tokenCount: number }

/** 在词元位置匹配无名临时角色；若后紧跟专名或种子（`老者林远`），让位给专名。 */
export function matchRoleLabelTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: ReadonlySet<string>,
): RoleMatch | undefined {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return undefined
  const first = text[tok.start]
  const exact =
    first === undefined
      ? undefined
      : ROLE_LABELS_BY_FIRST.get(first)?.find((label) => text.startsWith(label, tok.start))
  let patterned = exact
  if (patterned === undefined) {
    // 模式都带 `^`：只在字面标签没命中时才切尾巴，省掉每个词元一份字符串。
    const tail = text.slice(tok.start)
    for (const re of ROLE_PATTERNS) {
      const match = re.exec(tail)
      if (match !== null) {
        patterned = match[0]
        break
      }
    }
  }
  if (patterned === undefined) return undefined
  const endTokenIdx = matchTokenSpanEnd(tokens, tokenIndex, tok.start + patterned.length)
  if (endTokenIdx === undefined) return undefined
  const tokenCount = endTokenIdx - tokenIndex

  if (matchSeedTokens(text, tokens, endTokenIdx, seeds) !== undefined) {
    return { kind: 'skip', tokenCount }
  }
  const following = matchPersonalNameTokens(text, tokens, endTokenIdx)
  if (following.length > 0) return { kind: 'skip', tokenCount }
  return {
    kind: 'emit',
    candidate: {
      surface: patterned,
      namespace: 'chapter',
      hasTitle: false,
      compound: false,
      weakSurname: false,
      tokenCount,
    },
  }
}

export function matchSeedTokens(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: ReadonlySet<string>,
): Candidate | undefined {
  if (seeds.size === 0) return undefined
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan) return undefined
  let best: Candidate | undefined
  const firstCode = text.charCodeAt(tok.start)
  for (const seed of seeds) {
    if (seed.charCodeAt(0) !== firstCode || !text.startsWith(seed, tok.start)) continue
    const endIdx = matchTokenSpanEnd(tokens, tokenIndex, tok.start + seed.length)
    if (endIdx === undefined) continue
    if (best === undefined || seed.length > best.surface.length) {
      best = {
        surface: seed,
        namespace: 'global',
        hasTitle: false,
        compound: false,
        weakSurname: false,
        tokenCount: endIdx - tokenIndex,
      }
    }
  }
  return best
}

// ── 锚点优先非姓氏发现 ──────────────────────────────────────────────────

const CLAUSE_BOUNDARY_RE = /[\s，,。！？!?；;：:“”"'「」『』]/u
const SENTENCE_BOUNDARY_RE = /[\s。！？!?；;：:“”"'「」『』]/u
const ANCHOR_CLAUSE_RE = /^[^。！？!?；;\n“”"'「」『』]*/u
const SPEECH_ENDING_RE = /[：:]\s*$/u

function isClauseStart(text: string, offset: number): boolean {
  if (offset === 0) return true
  const prev = text[offset - 1]
  return prev === undefined || CLAUSE_BOUNDARY_RE.test(prev)
}

function isSentenceStart(text: string, offset: number): boolean {
  if (offset === 0) return true
  const prev = text[offset - 1]
  return prev === undefined || SENTENCE_BOUNDARY_RE.test(prev)
}

function hasSentenceAnchorAfter(text: string, startOffset: number, surface: string): boolean {
  const endOffset = startOffset + surface.length
  if (hasTightSpeechCue(text, startOffset, surface.length)) return true
  if (hasActionColonAfter(text, endOffset)) return true
  const clauseMatch = ANCHOR_CLAUSE_RE.exec(text.slice(endOffset))
  const clause = clauseMatch?.[0] ?? ''
  if (clause.length === 0 || clause.length > 16) return false
  if (!ANCHOR_REACTION_START_RE.test(clause)) return false
  return SPEECH_CUE_RE.test(clause) || SPEECH_ENDING_RE.test(clause)
}

function isValidSeedCandidate(surface: string, tokenCount: number, sentenceStart: boolean): boolean {
  if (surface.length < 2 || surface.length > 4) return false
  if (!HAN_ONLY.test(surface)) return false
  if (NON_SEED_WORDS.has(surface)) return false
  if (isStopWordName(surface)) return false
  if (IDIOM_ABAB_RE.test(surface)) return false
  const head = surface[0]
  if (head !== undefined && NON_SEED_HEAD_CHARS.has(head)) return false
  for (const ch of surface) {
    if (PRONOUN_CHARS.has(ch)) return false
  }
  const tail = lastChar(surface)
  if (FUNCTION_TAIL.has(tail) || ACTION_TAIL.has(tail)) return false

  const isRank = RANK_SEED_RE.test(surface) || SUFFIX_TITLE_SEED_RE.test(surface)
  const hasTitleEnd = TITLE_SUFFIXES.some((t) => surface.endsWith(t) && surface.length > t.length)
  if (surface.length === 4 && !isRank && !hasTitleEnd && !COMPOUND_SURNAMES.some((c) => surface.startsWith(c))) {
    return false
  }
  if (isRank) return true

  const isNickname = NICKNAME_SEED_RE.test(surface)
  if (isNickname) {
    if (tokenCount >= 2) return true
    const second = surface[1]
    return surface.length === 2 && second !== undefined && SINGLE_SURNAMES.has(second)
  }

  // 西幻音译 / 无姓双字人名：只认句首/引号后主语，且至少跨越 2 个词元，避免把 `，一字一句道` 误当人名
  if (!sentenceStart || tokenCount < 2) return false
  if (surface.length >= 3 && (REJECT_TAIL.has(tail) || REJECT_TAIL_EXTRA.has(tail))) return false
  return true
}

export function tryDiscoverSeed(
  text: string,
  tokens: readonly SegToken[],
  tokenIndex: number,
  seeds: Set<string>,
): void {
  const tok = tokens[tokenIndex]
  if (tok === undefined || !tok.isHan || !isClauseStart(text, tok.start)) return
  if (matchSeedTokens(text, tokens, tokenIndex, seeds) !== undefined) return
  const sentenceStart = isSentenceStart(text, tok.start)

  const candidateAt = (span: number): string | undefined => {
    const endIdx = tokenIndex + span
    if (endIdx > tokens.length) return undefined
    const sliceTokens = tokens.slice(tokenIndex, endIdx)
    if (!sliceTokens.every((item) => item.isHan)) return undefined
    const surface = sliceTokens.map((item) => item.text).join('')
    if (!isValidSeedCandidate(surface, span, sentenceStart)) return undefined
    const lastTok = sliceTokens[sliceTokens.length - 1]
    if (
      lastTok !== undefined &&
      !RANK_SEED_RE.test(surface) &&
      !TITLE_SUFFIXES.some((t) => surface.endsWith(t)) &&
      (STOP_WORDS.has(lastTok.text) || NON_GIVEN_2CHAR.has(lastTok.text))
    ) {
      return undefined
    }
    return surface
  }

  // 先找紧贴强说话提示的（2 字昵称/称谓优先于误吞动词的 3 词元切分，如 `小舞惊呼道` → `小舞`）
  for (const span of [2, 3, 1] as const) {
    const surface = candidateAt(span)
    if (surface !== undefined && hasTightSpeechCue(text, tok.start, surface.length)) {
      seeds.add(surface)
      return
    }
  }

  // 再回退到动作冒号与「反应词+同句说话」锚点（按最长优先：`奥黛丽微微颔首，说道`）
  for (const span of [3, 2, 1] as const) {
    const surface = candidateAt(span)
    if (surface !== undefined && hasSentenceAnchorAfter(text, tok.start, surface)) {
      seeds.add(surface)
      return
    }
  }
}
