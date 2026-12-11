import type { TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import { NARRATOR_DISPLAY_NAME } from '@dsh-novel/shared/wire.js'
import { attributeSpeakers } from './constraints.js'
import { classifyEmotion, computePauseMs, detectBookNarrationTone, projectInstruction } from './emotion.js'
import { extractMentions } from './mention.js'
import { splitParagraphs } from './splitter.js'
import {
  NARRATOR_ENTITY_ID,
  type ChapterCarryState,
  type ChapterPlanDraft,
  type EntityConstraint,
  type PlanFragmentDraft,
} from './types.js'
import { resolveEntities } from '../graph/entity-resolver.js'

/**
 * `planChapter`：规划的唯一门面。
 *
 * T0 是**快速旁路**：不切对白、不提及、不做情绪，只按非空段落出单声旁白——T0 引擎没有多音色，
 * 切角色块只会白花 CPU 并制造假的角色承诺。
 *
 * T1/T2 走完整链路：无损切分 → 提及 → 归因 → 可重放实体图谱 → 旁白基调/情绪/指令/停顿。
 * 这里是唯一把各层粘起来的地方；任何一层都不反向认识门面。
 */

export interface PlanChapterInput {
  bookIdentityKey: string | null
  chapterIndex: number
  paragraphs: readonly string[]
  profile: TtsSourceProfile
  carry?: ChapterCarryState
  constraints?: readonly EntityConstraint[]
  /** 用户锁过音色的实体键：导演级 exclude 不得剔除它们（与视图侧同一判据）。 */
  protectedEntityIds?: ReadonlySet<string>
}

const OPEN_QUOTE_RE = /[“「『"]/u
const CLOSE_QUOTE_RE = /[”」』"]/u

function coldCarry(chapterIndex: number): ChapterCarryState {
  return { inQuote: false, lastSpeakerId: null, pingPongPair: null, activeChapterIndex: chapterIndex }
}

/** T0：每个非空段落一条整段旁白；文本与偏移原样保留，不做任何切分。 */
function t0Plan(input: PlanChapterInput): ChapterPlanDraft {
  const fragments: PlanFragmentDraft[] = []
  input.paragraphs.forEach((text, paragraphIndex) => {
    if (text.trim() === '') return
    fragments.push({
      id: `ch${input.chapterIndex}:p${paragraphIndex}:f0`,
      paragraphIndex,
      fragmentIndex: 0,
      charStart: 0,
      charEnd: text.length,
      text,
      kind: 'narration',
      hasOpenQuote: OPEN_QUOTE_RE.test(text),
      hasCloseQuote: CLOSE_QUOTE_RE.test(text),
      speakerEntityId: NARRATOR_ENTITY_ID,
      speakerDisplayName: NARRATOR_DISPLAY_NAME,
      confidence: 1,
      attributionSource: 'fallback-narrator',
      emotionTag: 'neutral',
      pauseBeforeMs: 0,
      pauseAfterMs: 150,
      isLowConfidence: false,
    })
  })
  return {
    bookIdentityKey: input.bookIdentityKey,
    chapterIndex: input.chapterIndex,
    tier: 'T0',
    profileFingerprint: input.profile.profileFingerprint,
    narrationTone: 'neutral',
    fragments,
    entities: [],
    nextCarry: coldCarry(input.chapterIndex),
  }
}

export function planChapter(input: PlanChapterInput): ChapterPlanDraft {
  if (input.profile.tier === 'T0') return t0Plan(input)

  const split = splitParagraphs(input.paragraphs, input.chapterIndex, input.carry)
  // 提及抽取与切分器共用同一份跨章引号状态：章首续写的对白不能记成「引号外」。
  const mentions = extractMentions(input.paragraphs, input.chapterIndex, input.carry)
  const attribution = attributeSpeakers({
    fragments: split.fragments,
    mentions,
    chapterIndex: input.chapterIndex,
    ...(input.carry === undefined ? {} : { carry: input.carry }),
    ...(input.constraints === undefined ? {} : { constraints: input.constraints }),
  })

  const drafts: PlanFragmentDraft[] = attribution.fragments.map((attributed) => ({
    ...attributed.fragment,
    speakerEntityId: attributed.speakerEntityId,
    speakerDisplayName: attributed.speakerDisplayName,
    confidence: attributed.confidence,
    attributionSource: attributed.attributionSource,
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 150,
    isLowConfidence: attributed.isLowConfidence,
  }))

  const resolved = resolveEntities(
    mentions,
    input.constraints ?? [],
    drafts,
    input.chapterIndex,
    input.protectedEntityIds,
  )

  // 无损切分保证同段片段拼回原段；情绪窗口与停顿都从这份原文取上下文
  const textByParagraph = new Map<number, string>()
  for (const fragment of split.fragments) {
    textByParagraph.set(fragment.paragraphIndex, (textByParagraph.get(fragment.paragraphIndex) ?? '') + fragment.text)
  }

  const tone = detectBookNarrationTone(input.paragraphs)
  const fragments = resolved.fragments.map((fragment, index): PlanFragmentDraft => {
    const paragraphText = textByParagraph.get(fragment.paragraphIndex) ?? ''
    const before = paragraphText.slice(0, fragment.charStart)
    const after = paragraphText.slice(fragment.charEnd)
    const emotionTag = classifyEmotion(fragment, before, after)
    const instruction = projectInstruction(emotionTag, fragment.kind, input.profile)
    const pauses = computePauseMs(resolved.fragments[index - 1], fragment, tone)
    return {
      ...fragment,
      emotionTag,
      pauseBeforeMs: pauses.pauseBeforeMs,
      pauseAfterMs: pauses.pauseAfterMs,
      ...(instruction === undefined ? {} : { instruction }),
    }
  })

  return {
    bookIdentityKey: input.bookIdentityKey,
    chapterIndex: input.chapterIndex,
    tier: input.profile.tier,
    profileFingerprint: input.profile.profileFingerprint,
    narrationTone: tone,
    fragments,
    entities: resolved.entities,
    nextCarry: {
      inQuote: split.nextCarry.inQuote,
      lastSpeakerId:
        attribution.nextCarry.lastSpeakerId === null
          ? null
          : resolved.representativeOf(attribution.nextCarry.lastSpeakerId),
      pingPongPair:
        attribution.nextCarry.pingPongPair === null
          ? null
          : [
              resolved.representativeOf(attribution.nextCarry.pingPongPair[0]),
              resolved.representativeOf(attribution.nextCarry.pingPongPair[1]),
            ],
      activeChapterIndex: input.chapterIndex,
    },
  }
}
