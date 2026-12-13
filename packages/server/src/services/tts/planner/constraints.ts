import { normalizeEntityName } from './mention.js'
import {
  isNarratorSpeaker,
  isProtagonistSpeaker,
  NARRATOR_DISPLAY_NAME,
  PROTAGONIST_DISPLAY_NAME,
} from '@dsh-novel/shared/wire.js'
import {
  LOW_CONFIDENCE_THRESHOLD,
  NARRATOR_ENTITY_ID,
  PROTAGONIST_I_ENTITY_ID,
  type AttributedFragment,
  type AttributionSource,
  type ChapterCarryState,
  type EntityConstraint,
  type EntityGender,
  type MentionRecord,
  type RawFragment,
} from './types.js'

/**
 * 说话人归因：强说话动词闸 + 三位置显式归因 + 呼语排除 + 无标签乒乓 + 用户覆盖。
 *
 * 最贵的红线是**反例抑制**：`苏晴一愣` / `赵虎脸色大变` / `林远皱起眉头` 是听众反应，
 * 不是说话标签；下段是反应句时，上一句无标签对白宁可留 `fallback-narrator`，也不许把
 * 反应人物抢成说话人。强动词与反应动词同时出现时（`朱铁长老皱起眉头，沉声道：`）以强动词为准。
 *
 * 归因只产出 `speakerEntityId`（命名空间键 + narrator/protagonist 两个占位）；别名合并与
 * representative 重写归 `graph/entity-resolver.ts`。两层分开，用户撤销一条 alias 时不必重跑归因。
 */

// ── 词表 ────────────────────────────────────────────────────────────────

/** 强说话动词源串：出声说话才算；`听见` / `听到` 是感知，不在表里。 */
const STRONG_SPEECH_SOURCE = [
  '说道',
  '笑道',
  '沉声道',
  '低声道',
  '冷声道',
  '淡淡道',
  '冷冷道',
  '轻声道',
  '怒喝道',
  '厉声道',
  '问道',
  '答道',
  '喊道',
  '叫道',
  '喝道',
  '回道',
  '回应道',
  '开口道',
  '解释道',
  '提示道',
  '皱眉道',
  '惊呼道',
  '叹息道',
  '冷笑道',
  '哂笑道',
  '笑骂道',
  '嘀咕道',
  '嘟囔道',
  '喃喃道',
  '反问道',
  '追问道',
  '打断道',
  '附和道',
  '柔声道',
  '恭声道',
  '急声道',
  '缓声道',
  '唤道',
  '微笑道',
  '冷哼道',
  '苦笑道',
  '分析道',
  '传音道',
  '回答道',
  '回应',
  '开口',
  '解释',
  '反问',
  '追问',
  '打断',
  '嘀咕',
  '嘟囔',
  '喃喃',
  '附和',
  '哂笑',
  '冷笑',
  '轻声说',
  '笑骂',
  '惊呼',
  '叹息',
  '说完',
  '说着',
  '(?:说|问|喊|叫|答|喝)(?=[：:。，！？\\s]|$)',
  '(?<![知难不味报])道(?=[：:。，！？\\s]|$)',
].join('|')
const SPEECH_CUE_G = new RegExp(STRONG_SPEECH_SOURCE, 'gu')

/** 心声/心理动词：OS 片段的说话人从邻接叙事里取。 */
const PSYCH_CUE_RE =
  /心想|暗道|暗忖|思忖|心中暗想|心里盘算|默默想到|自言自语|暗自心想|心中想到|心中暗笑|心中一叹|心中一惊|心中一震|心中想|念头/u

/** 硬反应句：即使后面带冒号，也不许按 explicit-verb 抢主语。 */
const HARD_REACTION_RE =
  /一愣|一怔|一惊|一震|脸色大变|脸色发白|脸色一变|脸色惨白|皱起眉头|皱眉|僵住|僵硬|满脸寒霜|沉默|苦笑|叹了口气|吓了一跳|心中一沉|心中一紧|看了过去/u

/** 后置位置的反应/环境描写：没有强动词时不把引号后的名字当说话人。 */
const REACTION_AFTER_RE =
  /点头|摇头|起身|惊呼|叹息|哗然|议论|骚动|倒吸|发愣|发呆|怔住|传来|响起|飘来|涌出|亮起|浮现|闪过|出现/u

/** 祈使/感叹词头双保险：避免非人名呼语写进 `pendingVocative`。 */
const IMPERATIVE_VOCATIVE_RE =
  /^(?:别|快|慢|小心|住手|等等|停|救命|什么|怎么|为何|为什么|难道|不要|不行|不好|不错|没事|算了|好了|够了|下一个|哎|唉|嘿嘿|啧啧|耶|诸位|各位|小子)/u

/** 围观/议论/嘲讽群体场景：重设乒乓对白与待消费呼语，防止把路人台词按给主角。 */
const CROWD_SCENE_RE = /人群|广场|众人|围观|议论|嘲讽|骚动|哄笑|窃窃私语|四周传来|周围传来|附近传来|听着.*议论/u

const SUBJECT_PRONOUN_RE = /(?:^|[，,。！？!?；;\s])([他她])[^，,。！？!?；;]{0,12}$/u

// ── 公共形状 ────────────────────────────────────────────────────────────

export interface AttributeInput {
  fragments: readonly RawFragment[]
  mentions: readonly MentionRecord[]
  chapterIndex: number
  carry?: ChapterCarryState
  constraints?: readonly EntityConstraint[]
}

export interface AttributionResult {
  fragments: readonly AttributedFragment[]
  /** 只回传说话人续接；引号是否仍未闭合归切分器（`split.nextCarry.inQuote`）。 */
  nextCarry: Omit<ChapterCarryState, 'inQuote'>
}

interface SpeakerResult {
  key: string
  display: string
  confidence: number
  source: AttributionSource
}

// ── 键与显示名 ──────────────────────────────────────────────────────────

function keyOfMention(mention: MentionRecord, chapterIndex: number): string {
  if (mention.normalizedKey === PROTAGONIST_I_ENTITY_ID) return PROTAGONIST_I_ENTITY_ID
  return mention.namespace === 'global'
    ? `global:${mention.normalizedKey}`
    : `ch${chapterIndex}:${mention.normalizedKey}`
}

function displayOfKey(key: string): string {
  if (key === NARRATOR_ENTITY_ID) return NARRATOR_DISPLAY_NAME
  if (key === PROTAGONIST_I_ENTITY_ID) return PROTAGONIST_DISPLAY_NAME
  if (key.startsWith('global:')) return key.slice('global:'.length)
  const match = /^ch\d+:(.*)$/u.exec(key)
  if (match?.[1] !== undefined) return match[1]
  return key
}

function keyOfConstraintValue(value: string): string {
  const trimmed = value.trim()
  if (isNarratorSpeaker(trimmed)) return NARRATOR_ENTITY_ID
  if (isProtagonistSpeaker(trimmed)) return PROTAGONIST_I_ENTITY_ID
  if (trimmed.startsWith('global:') || /^ch\d+:/u.test(trimmed) || trimmed.startsWith('__')) return trimmed
  const normalized = normalizeEntityName(trimmed)
  return normalized === '' ? trimmed : `global:${normalized}`
}

function speakerOfMention(
  mention: MentionRecord,
  chapterIndex: number,
  confidence: number,
  source: AttributionSource,
): SpeakerResult {
  const key = keyOfMention(mention, chapterIndex)
  return { key, display: displayOfKey(key), confidence, source }
}

// ── 文本与提及窗口 ──────────────────────────────────────────────────────

/**
 * 名字前紧邻的支配动词：这些提及是感知/接触动作的宾语（`看向苏晴` / `理会朱铁`），
 * 即使贴着强说话动词也不能当说话主语。单字介词（对/向/跟/和/与/给）由 mention 的
 * `roleHint === 'object'` 覆盖，这里补多字动词与 朝/冲/往。
 */
const OBJECT_BEFORE_RE =
  /(?:看向|望向|望着|看着|看了|瞥了|扫了|瞄了|盯了|望了|瞧了|瞪了|盯着|瞧着|瞪着|对着|面对着|面对|朝向|冲着|递给|交给|告诉|询问|质问|抓住|握住|拉住|抱住|扶着|推开|拉起|带着|领着|跟着|陪着|理会|注视|凝视|打量|拦住|挡住|扶住|搂住|背起|抱起|朝|冲|往)$/u

function isObjectMention(context: string, contextStart: number, mention: MentionRecord): boolean {
  if (mention.roleHint === 'object') return true
  const rel = mention.charOffset - contextStart
  if (rel <= 0) return false
  return OBJECT_BEFORE_RE.test(context.slice(Math.max(0, rel - 6), rel))
}

/**
 * 动词/冒号前最近的非宾语提及（C1）：名字必须整名落在 cue 之前，宾语被跳过；
 * 取「最近」天然保证名与 cue 之间不夹第二个非宾语提及。`maxGap` 只给跨行/段头绑定用。
 */
function nearestNonObjectMention(
  context: string,
  contextStart: number,
  mentions: readonly MentionRecord[],
  cueAt: number,
  maxGap?: number,
): MentionRecord | undefined {
  let best: MentionRecord | undefined
  let bestEnd = -1
  for (const mention of mentions) {
    const end = mention.charOffset + mention.surface.length
    if (end > cueAt || end <= bestEnd) continue
    if (isObjectMention(context, contextStart, mention)) continue
    if (maxGap !== undefined && cueAt - end > maxGap) continue
    best = mention
    bestEnd = end
  }
  return best
}

/** 过滤掉「发出一阵惊呼」这类把说话动词当名词用的假 cue。 */
function speechCuePositions(text: string): number[] {
  const out: number[] = []
  SPEECH_CUE_G.lastIndex = 0
  for (let match = SPEECH_CUE_G.exec(text); match !== null; match = SPEECH_CUE_G.exec(text)) {
    const token = match[0]
    const at = match.index
    if (/^(?:惊呼|叹息|冷笑|哂笑)$/u.test(token)) {
      const before = text.slice(Math.max(0, at - 4), at)
      if (/(?:发出|一阵|传来|响起|引起)/u.test(before)) continue
    }
    out.push(at)
    if (token.length === 0) SPEECH_CUE_G.lastIndex += 1
  }
  return out
}

function mentionsInRange(
  mentions: readonly MentionRecord[],
  paragraphIndex: number,
  start: number,
  end: number,
  inQuote: boolean,
): MentionRecord[] {
  return mentions
    .filter(
      (m) =>
        m.paragraphIndex === paragraphIndex && m.inQuote === inQuote && m.charOffset >= start && m.charOffset < end,
    )
    .sort((a, b) => a.charOffset - b.charOffset)
}

// ── 三种显式位置 ────────────────────────────────────────────────────────

/**
 * 前导位置：强动词/冒号前最近的非宾语专名。裸名（`苏晴：`）与宾语（`他看向苏晴：`）不绑；
 * 只有冒号、没有强动词且名后带一段无标点动作描述时，按 action-tag 中置信绑定。
 */
interface SubjectMemory {
  key: string
  display: string
  gender: EntityGender
  paragraphIndex: number
}

function buildGenderMap(mentions: readonly MentionRecord[], chapterIndex: number): Map<string, EntityGender> {
  const scores = new Map<string, number>()
  for (const mention of mentions) {
    if (mention.genderHint === 'unknown') continue
    const key = keyOfMention(mention, chapterIndex)
    const delta = mention.genderHint === 'female' ? 1 : -1
    scores.set(key, (scores.get(key) ?? 0) + delta)
  }
  const out = new Map<string, EntityGender>()
  for (const [key, score] of scores) {
    if (score > 0) out.set(key, 'female')
    else if (score < 0) out.set(key, 'male')
  }
  return out
}

function resolveSubjectPronoun(
  contextBeforeCue: string,
  paragraphIndex: number,
  recentSubjects: readonly SubjectMemory[],
): SpeakerResult | undefined {
  const match = SUBJECT_PRONOUN_RE.exec(contextBeforeCue)
  const pronoun = match?.[1]
  if (pronoun !== '他' && pronoun !== '她') return undefined
  const targetGender: EntityGender = pronoun === '她' ? 'female' : 'male'
  for (let i = recentSubjects.length - 1; i >= 0; i -= 1) {
    const mem = recentSubjects[i]
    if (mem === undefined) continue
    if (paragraphIndex - mem.paragraphIndex > 3) break
    if (mem.gender === targetGender || mem.gender === 'unknown') {
      return {
        key: mem.key,
        display: mem.display,
        confidence: 0.78,
        source: 'carry',
      }
    }
  }
  return undefined
}

function chooseBefore(
  context: string,
  contextStart: number,
  mentions: readonly MentionRecord[],
  chapterIndex: number,
  paragraphIndex: number,
  recentSubjects: readonly SubjectMemory[],
  maxGap?: number,
): SpeakerResult | undefined {
  const cues = speechCuePositions(context)
  const colonAt = context.search(/[：:]\s*$/u)
  if (cues.length === 0 && colonAt < 0) return undefined
  // 纯反应句 + 冒号不是说话标签（`苏晴一愣：`）；强动词在场时反应动作只是伴随动作
  if (cues.length === 0 && HARD_REACTION_RE.test(context)) return undefined

  if (cues.length > 0) {
    const cueRel = cues.at(-1) ?? 0
    const cueAt = contextStart + cueRel
    const chosen = nearestNonObjectMention(context, contextStart, mentions, cueAt, maxGap)
    if (chosen !== undefined) return speakerOfMention(chosen, chapterIndex, 0.92, 'explicit-verb')
    return resolveSubjectPronoun(context.slice(0, cueRel), paragraphIndex, recentSubjects)
  }

  const chosen = nearestNonObjectMention(context, contextStart, mentions, contextStart + colonAt)
  if (chosen === undefined) return undefined
  // 名后到冒号必须是非空、无标点的一段动作描述（`伊劲哉摇了摇头：`）；`苏晴：` 裸名退场
  const between = context.slice(chosen.charOffset - contextStart + chosen.surface.length, colonAt)
  if (between.trim() === '' || /[，,；;。！？!?：:]/u.test(between)) return undefined
  return speakerOfMention(chosen, chapterIndex, 0.86, 'action-tag')
}

/**
 * 后置位置：强动词前最近的非宾语专名；无强动词时按中性动作标签中置信绑定，
 * 反应句不绑。整段有动词但属于别人时，宾语与更远的名字都不会抢占说话权。
 */
function chooseAfter(
  context: string,
  contextStart: number,
  mentions: readonly MentionRecord[],
  chapterIndex: number,
  paragraphIndex: number,
  recentSubjects: readonly SubjectMemory[],
): SpeakerResult | undefined {
  const cues = speechCuePositions(context)
  if (cues.length === 0) {
    if (mentions.length === 0) return undefined
    if (HARD_REACTION_RE.test(context) || REACTION_AFTER_RE.test(context)) return undefined
    const first = mentions.find((m) => !isObjectMention(context, contextStart, m))
    if (first === undefined) return undefined
    return speakerOfMention(first, chapterIndex, 0.74, 'action-tag')
  }
  const cueRel = cues[0] ?? 0
  const cueAt = contextStart + cueRel
  const chosen = nearestNonObjectMention(context, contextStart, mentions, cueAt)
  if (chosen !== undefined) return speakerOfMention(chosen, chapterIndex, 0.9, 'explicit-verb')
  return resolveSubjectPronoun(context.slice(0, cueRel), paragraphIndex, recentSubjects)
}

/** 下段显式标签：只看下段前 24 字，且必须有强说话动词；反应句与引号开头都不算。 */
function chooseNextLine(
  nextText: string,
  mentions: readonly MentionRecord[],
  chapterIndex: number,
  paragraphIndex: number,
  recentSubjects: readonly SubjectMemory[],
): SpeakerResult | undefined {
  const preview = nextText.slice(0, 24)
  if (speechCuePositions(preview).length === 0) return undefined
  const chosen = chooseBefore(preview, 0, mentions, chapterIndex, paragraphIndex, recentSubjects, 12)
  if (chosen === undefined) return undefined
  return { ...chosen, confidence: 0.86 }
}

/** OS：右邻心理描写优先，其次左邻；都只取引号外叙事里的专名。 */
function chooseOs(
  beforeMentions: readonly MentionRecord[],
  afterMentions: readonly MentionRecord[],
  before: string,
  after: string,
  chapterIndex: number,
): SpeakerResult | undefined {
  const afterHasCue = PSYCH_CUE_RE.test(after)
  const beforeHasCue = PSYCH_CUE_RE.test(before)
  const afterFirst = afterMentions[0]
  if (afterHasCue && afterFirst !== undefined)
    return speakerOfMention(afterFirst, chapterIndex, 0.82, 'monologue-neighbor')
  const beforeLast = beforeMentions.at(-1)
  if (beforeHasCue && beforeLast !== undefined)
    return speakerOfMention(beforeLast, chapterIndex, 0.86, 'monologue-neighbor')
  if (afterFirst !== undefined) return speakerOfMention(afterFirst, chapterIndex, 0.82, 'monologue-neighbor')
  if (beforeLast !== undefined) return speakerOfMention(beforeLast, chapterIndex, 0.86, 'monologue-neighbor')
  return undefined
}

// ── 用户覆盖与呼语 ──────────────────────────────────────────────────────

function overrideOf(
  fragment: RawFragment,
  constraints: readonly EntityConstraint[],
  chapterIndex: number,
): SpeakerResult | undefined {
  const matches = constraints
    .filter(
      (c) =>
        c.kind === 'speaker-override' &&
        (c.source === 'user' || c.source === 'director') &&
        c.fragmentId === fragment.id &&
        (c.chapterIndex === undefined || c.chapterIndex === chapterIndex),
    )
    .sort((a, b) => {
      const priorityA = a.source === 'user' ? 1 : 0
      const priorityB = b.source === 'user' ? 1 : 0
      if (priorityA !== priorityB) return priorityB - priorityA
      return b.createdAt - a.createdAt || a.id.localeCompare(b.id)
    })
  const constraint = matches[0]
  if (constraint === undefined) return undefined
  const key = keyOfConstraintValue(constraint.value ?? constraint.a)
  return {
    key,
    display: displayOfKey(key),
    confidence: constraint.source === 'user' ? 1 : 0.88,
    source: constraint.source === 'user' ? 'user-override' : 'director-override',
  }
}

function vocativeOf(
  fragment: RawFragment,
  mentions: readonly MentionRecord[],
  chapterIndex: number,
): SpeakerResult | undefined {
  const found = mentions
    .filter(
      (m) =>
        m.paragraphIndex === fragment.paragraphIndex &&
        m.inQuote &&
        m.roleHint === 'vocative' &&
        !IMPERATIVE_VOCATIVE_RE.test(m.surface) &&
        m.charOffset >= fragment.charStart &&
        m.charOffset < fragment.charEnd,
    )
    .sort((a, b) => a.charOffset - b.charOffset)[0]
  if (found === undefined) return undefined
  return speakerOfMention(found, chapterIndex, 0.78, 'vocative')
}

// ── 主入口 ──────────────────────────────────────────────────────────────

export function attributeSpeakers(input: AttributeInput): AttributionResult {
  const constraints = input.constraints ?? []
  const meetsCarry = input.carry !== undefined && input.carry.activeChapterIndex === input.chapterIndex - 1
  const carry = meetsCarry ? input.carry : undefined

  const listByParagraph = new Map<number, RawFragment[]>()
  for (const fragment of input.fragments) {
    const list = listByParagraph.get(fragment.paragraphIndex)
    if (list === undefined) listByParagraph.set(fragment.paragraphIndex, [fragment])
    else list.push(fragment)
  }
  const textByParagraph = new Map<number, string>()
  for (const [paragraphIndex, list] of listByParagraph) {
    textByParagraph.set(paragraphIndex, list.map((f) => f.text).join(''))
  }

  const mentionsByParagraph = new Map<number, MentionRecord[]>()
  for (const mention of input.mentions) {
    const group = mentionsByParagraph.get(mention.paragraphIndex)
    if (group) group.push(mention)
    else mentionsByParagraph.set(mention.paragraphIndex, [mention])
  }
  const paragraphs = [...textByParagraph.keys()].sort((a, b) => a - b)
  const nextParagraph = new Map(paragraphs.map((index, i) => [index, paragraphs[i + 1]]))
  const genderByKey = buildGenderMap(input.mentions, input.chapterIndex)
  const recentSubjects: SubjectMemory[] = []
  const recordSubject = (key: string, display: string, paragraphIndex: number): void => {
    if (key === NARRATOR_ENTITY_ID || key === PROTAGONIST_I_ENTITY_ID) return
    const gender = genderByKey.get(key) ?? 'unknown'
    recentSubjects.push({ key, display, gender, paragraphIndex })
    if (recentSubjects.length > 12) recentSubjects.shift()
  }

  const attributed: AttributedFragment[] = []
  let lastRealSpeaker: string | null = carry?.lastSpeakerId ?? null
  let pair: [string, string] | null =
    carry?.pingPongPair === null || carry?.pingPongPair === undefined
      ? null
      : [carry.pingPongPair[0], carry.pingPongPair[1]]
  let previousDialogue: SpeakerResult | undefined
  let pendingVocative: SpeakerResult | undefined
  let pendingVocativeParagraph = -1
  let untaggedRun = 0
  let inCrowdScene = false

  const push = (fragment: RawFragment, result: SpeakerResult): void => {
    attributed.push({
      fragment,
      speakerEntityId: result.key,
      speakerDisplayName: result.display,
      confidence: result.confidence,
      attributionSource: result.source,
      isLowConfidence: result.confidence < LOW_CONFIDENCE_THRESHOLD,
    })
  }

  const resolvePair = (): SpeakerResult | undefined => {
    if (pair === null) return undefined
    const [a, b] = pair
    const target = lastRealSpeaker === a ? b : a
    const confidence = Math.max(0.56, 0.8 - 0.08 * untaggedRun)
    return { key: target, display: displayOfKey(target), confidence, source: 'ping-pong' }
  }

  const resolveNextLine = (fragment: RawFragment, list: readonly RawFragment[]): SpeakerResult | undefined => {
    const index = list.indexOf(fragment)
    if (index < 0) return undefined
    // 本段后面还有对白时，下段窥视会张冠李戴
    if (list.slice(index + 1).some((f) => f.kind !== 'narration')) return undefined
    const nextIndex = nextParagraph.get(fragment.paragraphIndex)
    if (nextIndex === undefined) return undefined
    const nextText = textByParagraph.get(nextIndex)
    const nextFirst = listByParagraph.get(nextIndex)?.[0]
    if (nextText === undefined || nextFirst === undefined) return undefined
    if (nextFirst.kind !== 'narration' || nextFirst.charStart !== 0) return undefined
    const preview = nextText.slice(0, 24)
    const nextMentions = mentionsInRange(
      mentionsByParagraph.get(nextIndex) ?? [],
      nextIndex,
      0,
      Math.min(24, nextText.length),
      false,
    )
    return chooseNextLine(preview, nextMentions, input.chapterIndex, nextIndex, recentSubjects)
  }

  for (const fragment of input.fragments) {
    const paragraphMentions = mentionsByParagraph.get(fragment.paragraphIndex) ?? []
    const override = overrideOf(fragment, constraints, input.chapterIndex)
    if (override !== undefined) {
      push(fragment, override)
      if (fragment.kind !== 'narration') {
        inCrowdScene = false
        previousDialogue = override
        if (override.key !== NARRATOR_ENTITY_ID) {
          recordSubject(override.key, override.display, fragment.paragraphIndex)
          if (lastRealSpeaker !== null && lastRealSpeaker !== override.key) pair = [lastRealSpeaker, override.key]
          lastRealSpeaker = override.key
        }
        untaggedRun = 0
      }
      continue
    }

    if (fragment.kind === 'narration') {
      if (CROWD_SCENE_RE.test(fragment.text)) {
        inCrowdScene = true
        pair = null
        pendingVocative = undefined
      } else if (fragment.text.trim().length >= 8 && /[。！？]/u.test(fragment.text)) {
        inCrowdScene = false
      }
      const narMentions = mentionsInRange(
        paragraphMentions,
        fragment.paragraphIndex,
        fragment.charStart,
        fragment.charEnd,
        false,
      )
      for (const m of narMentions) {
        if (!isObjectMention(fragment.text, fragment.charStart, m)) {
          const key = keyOfMention(m, input.chapterIndex)
          recordSubject(key, displayOfKey(key), fragment.paragraphIndex)
        }
      }
      push(fragment, {
        key: NARRATOR_ENTITY_ID,
        display: NARRATOR_DISPLAY_NAME,
        confidence: 1,
        source: 'fallback-narrator',
      })
      continue
    }

    const list = listByParagraph.get(fragment.paragraphIndex) ?? []
    const index = list.indexOf(fragment)
    const previous = index > 0 ? list[index - 1] : undefined
    const beforeDialogue = list
      .slice(0, Math.max(0, index))
      .reverse()
      .find((f) => f.kind !== 'narration')
    const afterDialogue = list.slice(index + 1).find((f) => f.kind !== 'narration')
    const paragraphText = textByParagraph.get(fragment.paragraphIndex) ?? ''
    const beforeStart = beforeDialogue?.charEnd ?? 0
    // 后置标签只窥视闭合引号后 18 字，且不跨句号：更远的名字属于下一句的叙述
    const afterEnd = Math.min(afterDialogue?.charStart ?? paragraphText.length, fragment.charEnd + 18)
    const afterRaw = paragraphText.slice(fragment.charEnd, afterEnd)
    const sentenceEnd = afterRaw.search(/[。！？]/u)
    const after = sentenceEnd >= 0 ? afterRaw.slice(0, sentenceEnd) : afterRaw
    const before = paragraphText.slice(beforeStart, fragment.charStart)
    const beforeMentions = mentionsInRange(
      paragraphMentions,
      fragment.paragraphIndex,
      beforeStart,
      fragment.charStart,
      false,
    )
    const afterMentions = mentionsInRange(
      paragraphMentions,
      fragment.paragraphIndex,
      fragment.charEnd,
      fragment.charEnd + after.length,
      false,
    )

    const priorVocative =
      pendingVocative !== undefined && fragment.paragraphIndex - pendingVocativeParagraph <= 1
        ? pendingVocative
        : undefined
    pendingVocative = undefined
    const currentVocative = vocativeOf(fragment, paragraphMentions, input.chapterIndex)

    let result: SpeakerResult | undefined
    if (fragment.kind === 'inner-monologue') {
      result = chooseOs(beforeMentions, afterMentions, before, after, input.chapterIndex)
    }
    if (result === undefined) {
      result = chooseAfter(
        after,
        fragment.charEnd,
        afterMentions,
        input.chapterIndex,
        fragment.paragraphIndex,
        recentSubjects,
      )
    }
    if (result === undefined && previous?.kind === 'narration' && index >= 2) {
      const beforeNarration = list[index - 2]
      if (
        beforeNarration !== undefined &&
        beforeNarration.kind !== 'narration' &&
        previousDialogue !== undefined &&
        previousDialogue.key !== NARRATOR_ENTITY_ID
      ) {
        result = {
          ...previousDialogue,
          confidence: 0.88,
          source: 'carry',
        }
      }
    }
    if (result === undefined) {
      result = chooseBefore(
        before,
        beforeStart,
        beforeMentions,
        input.chapterIndex,
        fragment.paragraphIndex,
        recentSubjects,
      )
    }
    if (result === undefined && after.trim() === '') {
      result = resolveNextLine(fragment, list)
    }
    if (result !== undefined) {
      inCrowdScene = false
    } else if (inCrowdScene) {
      result = { key: NARRATOR_ENTITY_ID, display: NARRATOR_DISPLAY_NAME, confidence: 0.3, source: 'fallback-narrator' }
      untaggedRun += 1
    }
    if (result === undefined && priorVocative !== undefined) {
      result = priorVocative
    }
    if (result === undefined && speechCuePositions(before).length === 0) {
      result = resolvePair()
      if (result !== undefined) untaggedRun += 1
    }
    if (result === undefined && carry !== undefined && lastRealSpeaker !== null) {
      // 跨章续写只是「可能还说得通」：0.60 < 阈值，作为可见的不确定交给导演复核
      result = { key: lastRealSpeaker, display: displayOfKey(lastRealSpeaker), confidence: 0.6, source: 'carry' }
    }
    if (result === undefined) {
      result = { key: NARRATOR_ENTITY_ID, display: NARRATOR_DISPLAY_NAME, confidence: 0.3, source: 'fallback-narrator' }
      untaggedRun += 1
    }

    push(fragment, result)
    previousDialogue = result
    if (currentVocative !== undefined) {
      pendingVocative = currentVocative
      pendingVocativeParagraph = fragment.paragraphIndex
    }
    if (result.key !== NARRATOR_ENTITY_ID) {
      recordSubject(result.key, result.display, fragment.paragraphIndex)
      if (lastRealSpeaker !== null && lastRealSpeaker !== result.key) pair = [lastRealSpeaker, result.key]
      lastRealSpeaker = result.key
    }
    if (result.source !== 'ping-pong' && result.source !== 'fallback-narrator') untaggedRun = 0
  }

  return {
    fragments: attributed,
    nextCarry: {
      lastSpeakerId: lastRealSpeaker,
      pingPongPair: pair,
      activeChapterIndex: input.chapterIndex,
    },
  }
}
