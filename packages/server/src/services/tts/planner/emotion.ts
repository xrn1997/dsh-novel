import type { TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import type { BookNarrationTone, EmotionTag, FragmentKind } from './types.js'

/**
 * 规则情绪与指令投影。
 *
 * 这里不做「理解」：词表 + 标点 + 能力位，产出的永远是 10 个固定 `EmotionTag` 之一。
 * 最贵的护栏是 `instructionKind === 'enum'`：只许回 `instructionEnumIds` 里的原 id，
 * 匹配不到就返回 `undefined`——`free` 的中文语气描述只走 `free` 分支，绝不越界到枚举适配器。
 */

// ── 旁白基调 ────────────────────────────────────────────────────────────

const TONE_CUES: Readonly<Record<Exclude<BookNarrationTone, 'neutral'>, readonly string[]>> = {
  suspense: [
    '阴森',
    '寂静',
    '诡异',
    '寒意',
    '杀机',
    '黑影',
    '暗处',
    '阴谋',
    '深夜',
    '冷风',
    '密道',
    '危险',
    '紧张',
    '恐惧',
    '颤抖',
    '死寂',
    '悄无声息',
    '毛骨悚然',
    '不寒而栗',
    '血',
    '尸',
    '鬼',
  ],
  comedy: [
    '哈哈',
    '滑稽',
    '尴尬',
    '吐槽',
    '逗',
    '荒唐',
    '哭笑不得',
    '无奈',
    '打趣',
    '揶揄',
    '搞笑',
    '戏谑',
    '噗嗤',
    '笑',
  ],
  warm: [
    '温暖',
    '阳光',
    '温柔',
    '笑容',
    '家',
    '亲人',
    '拥抱',
    '安心',
    '春风',
    '暖意',
    '炊烟',
    '灯火',
    '团圆',
    '幸福',
    '甜蜜',
    '笑',
  ],
  epic: [
    '天地',
    '苍穹',
    '山河',
    '万军',
    '剑光',
    '轰鸣',
    '浩荡',
    '传说',
    '王座',
    '神魔',
    '血战',
    '风云',
    '天下',
    '众生',
    '星辰',
    '洪荒',
    '远古',
    '巨龙',
    '雷霆',
  ],
}

const TONE_ORDER: readonly Exclude<BookNarrationTone, 'neutral'>[] = ['suspense', 'comedy', 'warm', 'epic']

function countOf(text: string, token: string): number {
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(token, from)
    if (at < 0) return count
    count += 1
    from = at + token.length
  }
}

/**
 * 本章/本书旁白基调。只有最高分 `>= 3` **且**比第二名至少高 1 时才偏离 neutral（否则留 neutral）；
 * 常规叙事里零星一个「笑」或「血」不会让整章换基调。
 */
export function detectBookNarrationTone(paragraphs: readonly string[]): BookNarrationTone {
  const text = paragraphs.join('\n')
  if (text === '') return 'neutral'
  const scores = TONE_ORDER.map((tone) => ({
    tone,
    score: TONE_CUES[tone].reduce((sum, cue) => sum + countOf(text, cue), 0),
  })).sort((a, b) => b.score - a.score)
  const top = scores[0]
  const second = scores[1]
  if (top === undefined || top.score < 3) return 'neutral'
  // 并列时留 neutral：喜剧与温情共用「笑」线索，只有一条线索的章节不足以二选一
  if (second !== undefined && top.score - second.score < 1) return 'neutral'
  return top.tone
}

// ── 情绪分类 ────────────────────────────────────────────────────────────

/** 线索按「越具体越先」排序：冷笑先于冷声，轻声先于沉声之外的泛化词。 */
const EMOTION_CUES: readonly [EmotionTag, readonly string[]][] = [
  ['sarcastic', ['冷笑', '嘲讽', '讥讽', '哂笑', '嗤笑', '皮笑肉不笑', '阴阳怪气']],
  ['whisper', ['轻声', '低语', '耳语', '压低声音', '低声', '喃喃', '嘀咕', '嘟囔', '悄声']],
  ['angry', ['怒喝', '咆哮', '怒吼', '厉声', '冷声', '咬牙切齿', '怒道', '怒视', '愤', '恼羞成怒']],
  ['fear', ['惊恐', '颤声', '发抖', '吓了一跳', '惊惧', '害怕', '畏惧', '恐惧', '心惊']],
  ['sad', ['哽咽', '哭泣', '抽泣', '悲伤', '黯然', '叹息', '叹道', '泪', '哀']],
  ['happy', ['大笑', '忍俊不禁', '眉开眼笑', '笑道', '笑骂', '欢喜', '高兴', '喜悦']],
  ['excited', ['兴奋', '激动', '高呼', '惊呼', '大喜', '狂热', '热血']],
  ['tender', ['温柔', '轻抚', '软声', '柔声', '温声']],
  ['serious', ['沉声', '肃然', '郑重', '正色', '严肃', '凝重']],
]

function cueEmotion(text: string): EmotionTag | undefined {
  for (const [tag, cues] of EMOTION_CUES) {
    if (cues.some((cue) => text.includes(cue))) return tag
  }
  return undefined
}

/**
 * 情绪分类：上下文修饰词优先，其次引号内情绪词，最后才看标点。
 * 内心独白没有线索时默认 `whisper`——心声不该用出声对白的音量。
 */
export function classifyEmotion(
  fragment: { kind: FragmentKind; text: string },
  contextBefore: string,
  contextAfter: string,
): EmotionTag {
  // 旁白不吃自身文本：旁白里的「低声道：」是它*转述*的标签，不是旁白自己在低声说话
  const nearby =
    fragment.kind === 'narration'
      ? `${contextBefore.slice(-16)}${contextAfter.slice(0, 16)}`
      : `${contextBefore.slice(-16)}${fragment.text}${contextAfter.slice(0, 16)}`
  const explicit = cueEmotion(nearby)
  if (explicit !== undefined) return explicit
  if (fragment.kind === 'inner-monologue') return 'whisper'

  if (/[？！?!]{2}|！？|\?!|!\?/u.test(fragment.text)) return 'angry'
  if (fragment.text.includes('！')) return 'excited'
  if (fragment.text.includes('……')) return 'sad'
  return 'neutral'
}

// ── 指令投影 ────────────────────────────────────────────────────────────

/** 枚举 id 的精确同义词：按候选顺序取第一个命中的 id（忽略大小写）。 */
const ENUM_SYNONYMS: Readonly<Record<EmotionTag, readonly string[]>> = {
  neutral: ['neutral', 'calm'],
  happy: ['happy', 'joyful', 'cheerful'],
  sad: ['sad', 'sorrow', 'sadness'],
  angry: ['angry', 'anger', 'mad'],
  fear: ['fear', 'fearful', 'scared'],
  whisper: ['whisper', 'soft', 'quiet'],
  serious: ['serious', 'solemn'],
  sarcastic: ['sarcastic', 'sarcasm', 'ironic'],
  excited: ['excited', 'excitement', 'enthusiastic'],
  tender: ['tender', 'gentle', 'warm'],
}

const FREE_INSTRUCTIONS: Readonly<Record<Exclude<EmotionTag, 'neutral'>, string>> = {
  happy: '语气轻快愉悦，带着笑意',
  sad: '语气低沉悲伤，语速放缓',
  angry: '语气愤怒冷峻，语速略急促',
  fear: '语气惊惧颤抖，气息不稳',
  whisper: '压低声音轻声低语，节奏放缓',
  serious: '语气沉稳严肃，吐字清晰',
  sarcastic: '语气讥讽冷淡，带一点拖腔',
  excited: '语气兴奋高昂，节奏加快',
  tender: '语气温柔轻缓，气息柔和',
}

/**
 * 能力位 → 语气指令。`none` / 非 T2 一律不发；`enum` 只回枚举内的原 id；
 * `free` 才允许中文描述，且中性旁白返回 undefined（普通旁白不硬塞指令）。
 */
export function projectInstruction(tag: EmotionTag, kind: FragmentKind, profile: TtsSourceProfile): string | undefined {
  if (profile.instructionKind === 'none' || profile.tier !== 'T2') return undefined
  if (tag === 'neutral') return undefined

  if (profile.instructionKind === 'enum') {
    const ids = profile.instructionEnumIds ?? []
    for (const candidate of ENUM_SYNONYMS[tag]) {
      const found = ids.find((id) => id.toLowerCase() === candidate)
      if (found !== undefined) return found
    }
    // 枚举源匹配不到就只能缺席：自由中文会让外部适配器直接 400
    return undefined
  }

  void kind
  return FREE_INSTRUCTIONS[tag]
}

// ── 停顿 ────────────────────────────────────────────────────────────────

export interface PauseFragment {
  kind: FragmentKind
  text: string
  paragraphIndex?: number
  speakerEntityId?: string
}

const SENTENCE_END_RE = /[！？!?]$/u
const ELLIPSIS_END_RE = /……$/u

/**
 * 停顿预算：旁白↔对白切换 200ms；同段同人中间分割 90ms；句末强标点 300–320ms；
 * 悬疑基调 +40ms，整体封顶 550ms。返回值只描述 `curr` 的前后停顿；相邻片段各自计算。
 */
export function computePauseMs(
  prev: PauseFragment | undefined,
  curr: PauseFragment,
  tone: BookNarrationTone,
): { pauseBeforeMs: number; pauseAfterMs: number } {
  const sameParagraph = prev?.paragraphIndex !== undefined && prev.paragraphIndex === curr.paragraphIndex
  const sameSpeaker = prev?.speakerEntityId !== undefined && prev.speakerEntityId === curr.speakerEntityId
  const transition = prev !== undefined && (prev.kind === 'narration') !== (curr.kind === 'narration')

  let pauseBeforeMs = 0
  if (sameParagraph && sameSpeaker) pauseBeforeMs = 90
  else if (transition) pauseBeforeMs = 200

  let pauseAfterMs = transition ? 200 : 150
  // 片段文本含闭合定界符（无损切分），判句末前先剥掉右引号
  const text = curr.text
    .trimEnd()
    .replace(/[”」』"]+$/u, '')
    .trimEnd()
  if (ELLIPSIS_END_RE.test(text)) pauseAfterMs = 320
  else if (SENTENCE_END_RE.test(text)) pauseAfterMs = 300
  if (tone === 'suspense') pauseAfterMs += 40
  pauseAfterMs = Math.max(0, Math.min(550, pauseAfterMs))

  return { pauseBeforeMs, pauseAfterMs }
}
