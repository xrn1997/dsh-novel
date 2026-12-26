/** 整章有声剧的声线提示词与分片规划（纯函数）。 */
import { genderOfCastScore } from '@dsh-novel/shared/cast-gender.js'
import { NARRATOR_ENTITY_ID } from './planner/types.js'
import type { BookNarrationTone, EntityAgeHint } from './planner/types.js'
import type { TtsChapterPlan } from '@dsh-novel/shared/wire.js'
import type { DramaSegment, DramaVoiceEntity } from './drama-types.js'
// ── 声线提示词与分片规划（纯函数）─────────────────────────────────────────

const AGE_PROMPT: Readonly<Record<EntityAgeHint, string>> = {
  child: 'child',
  teen: 'teenage',
  adult: 'adult',
  elder: 'elderly',
  unknown: 'age-ambiguous',
}

const ROLE_PROMPT: Readonly<Record<'main' | 'supporting' | 'extra', string>> = {
  main: 'leading character',
  supporting: 'supporting character',
  extra: 'minor character',
}

/**
 * 角色声线提示词（稳定英文）：只说音色与演法，不把剧情文本塞进去。
 * 同一实体 + 同一书级基调恒等——VoiceDesign 引擎按角色复用声线时不能每章换一个人。
 */
export function buildVoiceDesignPrompt(entity: DramaVoiceEntity, tone: BookNarrationTone): string {
  if (entity.speakerId === NARRATOR_ENTITY_ID) {
    return (
      `A clear narration voice for audiobook storytelling with a ${tone} tone; ` +
      'steady pacing, natural articulation, no character acting.'
    )
  }
  const castGender = genderOfCastScore(entity.genderScore)
  const gender = castGender === 'unknown' ? 'gender-neutral' : castGender
  const age = AGE_PROMPT[entity.ageHint]
  const role = ROLE_PROMPT[entity.roleTier ?? 'supporting']
  return (
    `A ${age} ${gender} voice for a ${role}, with a ${tone} tone; ` +
    'stable timbre, clear diction, expressive but not theatrical.'
  )
}

function fallbackEntityOf(speakerId: string, displayName: string): DramaVoiceEntity {
  return {
    speakerId,
    displayName,
    genderScore: 0,
    ageHint: 'unknown',
    roleTier: speakerId === NARRATOR_ENTITY_ID ? 'supporting' : 'extra',
  }
}

/**
 * 把章计划翻成导出分片：VoiceDesign 引擎走提示词（不下发稳定音色），其余引擎沿用计划里的
 * 音色 / 指令。空白片跳过（不产空语音），片段文本保持原样（无损）。
 */
export function planDramaSegments(
  plan: Pick<TtsChapterPlan, 'fragments'>,
  opts: {
    hasVoiceDesign: boolean
    entities: Readonly<Record<string, DramaVoiceEntity>>
    tone: BookNarrationTone
    narratorVoice?: string
  },
): DramaSegment[] {
  const segments: DramaSegment[] = []
  for (const fragment of plan.fragments) {
    if (fragment.text.trim() === '') continue
    const isNarration = fragment.kind === 'narration' || fragment.speakerId === NARRATOR_ENTITY_ID
    const base = {
      fragmentId: fragment.id,
      paragraphIndex: fragment.paragraphIndex,
      text: fragment.text,
      pauseBeforeMs: fragment.pauseBeforeMs,
      pauseAfterMs: fragment.pauseAfterMs,
      ...(isNarration ? {} : { speakerId: fragment.speakerId }),
    }
    if (opts.hasVoiceDesign) {
      const entity =
        (Object.hasOwn(opts.entities, fragment.speakerId) ? opts.entities[fragment.speakerId] : undefined) ??
        fallbackEntityOf(fragment.speakerId, fragment.speakerName)
      segments.push({
        ...base,
        voiceDesignPrompt: buildVoiceDesignPrompt(entity, opts.tone),
        ...(fragment.instruction === undefined ? {} : { instruction: fragment.instruction }),
      })
      continue
    }
    const voice = fragment.voiceId ?? opts.narratorVoice
    segments.push({
      ...base,
      ...(voice === undefined ? {} : { voice }),
      ...(fragment.instruction === undefined ? {} : { instruction: fragment.instruction }),
    })
  }
  return segments
}
