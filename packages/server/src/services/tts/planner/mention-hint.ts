import { PROTAGONIST_I_ENTITY_ID, type EntityAgeHint, type EntityGender, type MentionRecord } from './types.js'
import { IMPERATIVE_VOCATIVE_RE, SPEECH_CUE_RE } from './mention-lexicon.js'
import { hasActionColonAfter, hasTightSpeechCue } from './mention-match.js'
import type { Candidate } from './mention-match.js'

/**
 * 提及线索推断：性别 / 年龄 / 段内角色位置 / 上下文权重，以及把候选落成 `MentionRecord`。
 * 只读段文本与引号区间，不持有扫描状态，也不改变匹配结果。
 */

// ── 引号辅助 ────────────────────────────────────────────────────────────

/** 锚点证据（两遍扫描同一判据）：有称谓 / 呼语 / 紧贴说话动词 / 动作冒号。 */
export function hasAnchorEvidence(
  text: string,
  offset: number,
  surface: string,
  hasTitle: boolean,
  spans: readonly { start: number; end: number }[],
): boolean {
  const isVoc = spanAt(spans, offset) !== undefined && roleHintOf(text, offset, surface, true, spans) === 'vocative'
  return (
    hasTitle ||
    isVoc ||
    hasTightSpeechCue(text, offset, surface.length) ||
    hasActionColonAfter(text, offset + surface.length)
  )
}

export function spanAt(
  spans: readonly { start: number; end: number }[],
  offset: number,
): { start: number; end: number } | undefined {
  return spans.find((s) => offset >= s.start && offset < s.end)
}

// ── 性别/年龄/位置线索 ──────────────────────────────────────────────────

const FEMALE_TITLES_AND_ROLES = [
  '小姐姐',
  '师姐',
  '师妹',
  '师娘',
  '师姑',
  '仙子',
  '小姐',
  '姑娘',
  '夫人',
  '太太',
  '少女',
  '女子',
  '妇人',
  '老妪',
  '婆子',
  '婆婆',
  '侍女',
  '丫鬟',
  '丫头',
  '宫女',
  '婢女',
  '女侠',
  '道姑',
  '尼姑',
  '尼师',
  '圣女',
  '魔女',
  '神女',
  '妖女',
  '公主',
  '皇后',
  '太后',
  '贵妃',
  '王妃',
  '世子妃',
  '郡主',
  '姐姐',
  '妹妹',
  '大姐',
  '二姐',
  '三姐',
  '小妹',
  '母亲',
  '妈妈',
  '阿妈',
  '娘亲',
  '奶奶',
  '外婆',
  '姥姥',
  '阿姨',
  '婶婶',
  '大娘',
  '大妈',
  '姑姑',
  '姑母',
  '姨母',
  '舅妈',
  '表姐',
  '表妹',
  '堂姐',
  '堂妹',
  '学姐',
  '学妹',
  '女儿',
  '闺女',
  '侄女',
  '媳妇',
  '妻子',
  '老婆',
  '娘子',
  '小姨',
  '老太',
  '老妇',
] as const

const MALE_TITLES_AND_ROLES = [
  '大师兄',
  '二师兄',
  '三师兄',
  '师兄',
  '师弟',
  '师叔',
  '师伯',
  '公子',
  '少爷',
  '老爷',
  '先生',
  '大叔',
  '男子',
  '少年',
  '汉子',
  '大汉',
  '壮汉',
  '老者',
  '老翁',
  '老头',
  '老汉',
  '小伙',
  '小厮',
  '车夫',
  '船夫',
  '樵夫',
  '渔夫',
  '和尚',
  '道士',
  '道长',
  '方丈',
  '哥哥',
  '弟弟',
  '大哥',
  '二哥',
  '三哥',
  '父亲',
  '爸爸',
  '阿爸',
  '爹爹',
  '爷爷',
  '外公',
  '姥爷',
  '叔叔',
  '伯伯',
  '伯父',
  '叔父',
  '舅舅',
  '大爷',
  '老伯',
  '表哥',
  '表弟',
  '堂哥',
  '堂弟',
  '学长',
  '学弟',
  '儿子',
  '侄子',
  '丈夫',
  '老公',
  '夫君',
  '相公',
  '皇子',
  '太子',
  '王爷',
  '世子',
  '国公',
  '侯爷',
  '镖师',
] as const

/** 同一张称谓表派生名词与前置同位语两枚正则；形状只写一次。 */
function titleRe(titles: readonly string[], tail = ''): RegExp {
  return new RegExp(`(?:${titles.join('|')})${tail}`, 'u')
}

const PRE_APPOSITIVE_TAIL = '(?:的|正是|名为|叫作|叫做)?$'

const FEMALE_NOUN_RE = titleRe(FEMALE_TITLES_AND_ROLES)
const MALE_NOUN_RE = titleRe(MALE_TITLES_AND_ROLES)

const FEMALE_PRE_APPOSITIVE_RE = titleRe(FEMALE_TITLES_AND_ROLES, PRE_APPOSITIVE_TAIL)
const MALE_PRE_APPOSITIVE_RE = titleRe(MALE_TITLES_AND_ROLES, PRE_APPOSITIVE_TAIL)

const POST_APPOSITIVE_LEAD_RE =
  /^(?:这(?:个|名|位)?|那(?:个|名|位)?|是个|是一位|是一名|身为|本是|乃(?:是)?|原是|，\s*(?:是个|是一位|是一名|一个|一位|一名|乃|这(?:个|名|位)))[^，,。！？!?；;\n]{0,6}/u
const SENTENCE_PUNCT_RE = /[。！？!?；;\n]/u
const NON_SINGULAR_OR_COMPOUND_TA_RE =
  /(?:他们|她们|其他|他人|他日|他乡|他处|他年|他国|他方|他物|他山|利他|无他|排他|吉他)/gu
const OBJECT_BEFORE_RE =
  /(?:对|向|跟|和|与|给|把|被|将|让|朝|冲|在|从|往|到|于|为|因|由|替|帮|陪|随|伴|同|看|看着|望|望着|盯|盯着|拍|拍了拍|拉|拉住|拉着|抓|抓住|抱|抱住|扶|扶起|扶着|牵|问|告诉|叫|喊|救|杀|打|推|送|等|找|见|瞥|瞧|瞪|转向|看向|望向|对着|面对|面对着|顺着|朝着|冲着|看着的)$/u
const COREF_CLAUSE_START_RE =
  /(?:^|[，,、]\s*(?:随即|随后|接着|然后|于是|只见|这时|此时|忽然|突然|便|就|却|也|又|还|只|只是|不过)?)\s*$/u
const PROTAGONIST_MALE_SELF_RE =
  /^(?:这(?:个|名|位)?|堂堂(?:一个|一名)?|一个|一名)?(?:大男人|男子汉|老爷们|老头子|小子)/u
const PROTAGONIST_FEMALE_SELF_RE =
  /^(?:这(?:个|名|位)?|堂堂(?:一个|一名)?|一个|一名)?(?:丫头|小丫头|姑娘|女子|女人|老太婆|老婆子)/u
const FEMALE_TAIL_RE = /[姐妹婆婶姨姑妪妃妈娘]$/u
const MALE_TAIL_RE = /[哥弟叔伯爷翁爸爹]$/u
const PRONOUN_RE = /([他她])/gu
const AGE_CUES: readonly [RegExp, EntityAgeHint][] = [
  [/孩童|小孩|孩子|幼童/u, 'child'],
  [/少女|少年|青年|及笄/u, 'teen'],
  [/老者|老人|前辈|老夫|老婆婆|老妪|老翁|白发/u, 'elder'],
  [/中年|成年/u, 'adult'],
]

/** 从称谓/后缀/角色标签本身判断固有性别，不被旁白里其他人物代词带偏。 */
function surfaceGenderOf(surface: string): EntityGender {
  const clean = surface.trim()
  if (clean === '') return 'unknown'
  const isFemaleSuffix = FEMALE_TITLES_AND_ROLES.some((title) => clean.endsWith(title))
  const isMaleSuffix = MALE_TITLES_AND_ROLES.some((title) => clean.endsWith(title))
  if (isFemaleSuffix && !isMaleSuffix) return 'female'
  if (isMaleSuffix && !isFemaleSuffix) return 'male'
  if (clean.length >= 2) {
    const tail = clean.slice(1)
    if (FEMALE_TAIL_RE.test(tail)) return 'female'
    if (MALE_TAIL_RE.test(tail)) return 'male'
  }
  return 'unknown'
}

function stripNonSingularPronouns(text: string): string {
  return text.replace(NON_SINGULAR_OR_COMPOUND_TA_RE, (match) => ' '.repeat(match.length))
}

function sentenceAndQuoteBounds(
  text: string,
  startOffset: number,
  endOffset: number,
  inQuote: boolean,
  spans: readonly { start: number; end: number }[],
): { segStart: number; segEnd: number } {
  let segStart = 0
  let segEnd = text.length
  if (inQuote) {
    const enclosing = spanAt(spans, startOffset)
    if (enclosing !== undefined) {
      segStart = enclosing.start + 1
      segEnd = enclosing.end
    }
  } else {
    for (const span of spans) {
      if (span.end <= startOffset) segStart = Math.max(segStart, span.end)
      if (span.start >= endOffset) segEnd = Math.min(segEnd, span.start)
    }
  }
  for (let i = startOffset - 1; i >= segStart; i -= 1) {
    const ch = text[i]
    if (ch !== undefined && SENTENCE_PUNCT_RE.test(ch)) {
      segStart = i + 1
      break
    }
  }
  for (let i = endOffset; i < segEnd; i += 1) {
    const ch = text[i]
    if (ch !== undefined && SENTENCE_PUNCT_RE.test(ch)) {
      segEnd = i
      break
    }
  }
  return { segStart, segEnd }
}

function inferMentionGender(
  text: string,
  mention: MentionRecord,
  spans: readonly { start: number; end: number }[],
  nextMentionOffset: number,
): EntityGender {
  const endOffset = mention.charOffset + mention.surface.length
  const { segStart, segEnd } = sentenceAndQuoteBounds(text, mention.charOffset, endOffset, mention.inQuote, spans)
  const corefEnd = Math.min(segEnd, nextMentionOffset)

  if (mention.normalizedKey === PROTAGONIST_I_ENTITY_ID) {
    const afterSelf = text.slice(endOffset, corefEnd)
    if (PROTAGONIST_FEMALE_SELF_RE.test(afterSelf)) return 'female'
    if (PROTAGONIST_MALE_SELF_RE.test(afterSelf)) return 'male'
    return 'unknown'
  }

  const bySurface = surfaceGenderOf(mention.surface)
  if (bySurface !== 'unknown') return bySurface

  const before = text.slice(segStart, mention.charOffset)
  if (FEMALE_PRE_APPOSITIVE_RE.test(before)) return 'female'
  if (MALE_PRE_APPOSITIVE_RE.test(before)) return 'male'

  const afterCoref = text.slice(endOffset, corefEnd)
  const postAppositive = POST_APPOSITIVE_LEAD_RE.exec(afterCoref)?.[0]
  if (postAppositive !== undefined) {
    const postFemale = FEMALE_NOUN_RE.test(postAppositive)
    const postMale = MALE_NOUN_RE.test(postAppositive)
    if (postFemale && !postMale) return 'female'
    if (postMale && !postFemale) return 'male'
  }

  if (mention.roleHint === 'object' || mention.roleHint === 'vocative') return 'unknown'
  if (OBJECT_BEFORE_RE.test(before.trimEnd())) return 'unknown'

  const afterClean = stripNonSingularPronouns(afterCoref)
  let maleVotes = 0
  let femaleVotes = 0
  PRONOUN_RE.lastIndex = 0
  for (;;) {
    const match = PRONOUN_RE.exec(afterClean)
    if (match === null) break
    const prefix = afterClean.slice(0, match.index)
    if (OBJECT_BEFORE_RE.test(prefix.trimEnd())) continue
    if (!COREF_CLAUSE_START_RE.test(prefix)) continue
    if (match[1] === '她') femaleVotes += 1
    else if (match[1] === '他') maleVotes += 1
  }
  if (femaleVotes > maleVotes) return 'female'
  if (maleVotes > femaleVotes) return 'male'
  return 'unknown'
}

export function finalizeParagraphGenders(
  text: string,
  spans: readonly { start: number; end: number }[],
  paraMentions: MentionRecord[],
): void {
  for (let i = 0; i < paraMentions.length; i += 1) {
    const current = paraMentions[i]
    if (current === undefined) continue
    const nextOffset = paraMentions[i + 1]?.charOffset ?? text.length
    current.genderHint = inferMentionGender(text, current, spans, nextOffset)
  }
}

export function ageOf(window: string): EntityAgeHint {
  let best: { at: number; age: EntityAgeHint } | undefined
  for (const [re, age] of AGE_CUES) {
    const at = window.search(re)
    if (at >= 0 && (best === undefined || at < best.at)) best = { at, age }
  }
  return best?.age ?? 'unknown'
}

function roleAgeOf(label: string): EntityAgeHint {
  if (/孩童|小孩/u.test(label)) return 'child'
  if (/少女|少年/u.test(label)) return 'teen'
  if (/老/u.test(label)) return 'elder'
  return 'adult'
}

/** 段内角色位置：引号外近说话动词→主语；介词后→宾语；引号开头呼语→vocative（拦祈使感叹词）。 */
export function roleHintOf(
  text: string,
  offset: number,
  surface: string,
  inQuote: boolean,
  spans: readonly { start: number; end: number }[],
): MentionRecord['roleHint'] {
  if (inQuote) {
    if (IMPERATIVE_VOCATIVE_RE.test(surface)) return 'none'
    const span = spanAt(spans, offset)
    const innerStart = span === undefined ? -1 : span.start + 1
    const next = text[offset + surface.length] ?? ''
    if (innerStart >= 0 && offset <= innerStart + 1 && '，,！!？?、：:'.includes(next)) return 'vocative'
    return 'none'
  }
  const before = text.slice(Math.max(0, offset - 3), offset)
  if (/[对向跟和与给]/u.test(before.slice(-1))) return 'object'
  const after = text.slice(offset + surface.length, offset + surface.length + 10)
  if (SPEECH_CUE_RE.test(after)) return 'subject'
  return 'none'
}

function weightOf(candidate: Candidate, window: string, inQuote: boolean): number {
  const base = candidate.namespace === 'chapter' ? 0.3 : 0.55
  const speech = SPEECH_CUE_RE.test(window) ? 0.2 : 0
  const title = candidate.hasTitle || candidate.compound ? 0.1 : 0
  const quoted = inQuote ? -0.15 : 0
  return Math.max(0, Math.min(1, base + speech + title + quoted))
}

export function mentionOf(
  text: string,
  candidate: Candidate,
  offset: number,
  paragraphIndex: number,
  spans: readonly { start: number; end: number }[],
): MentionRecord {
  const inQuote = spanAt(spans, offset) !== undefined
  const window = text.slice(Math.max(0, offset - 12), Math.min(text.length, offset + candidate.surface.length + 12))
  const age = candidate.namespace === 'chapter' ? roleAgeOf(candidate.surface) : ageOf(window)
  return {
    surface: candidate.surface,
    normalizedKey: candidate.surface,
    namespace: candidate.namespace,
    paragraphIndex,
    charOffset: offset,
    inQuote,
    roleHint: roleHintOf(text, offset, candidate.surface, inQuote, spans),
    genderHint: 'unknown',
    ageHint: age,
    contextWeight: weightOf(candidate, window, inQuote),
  }
}
