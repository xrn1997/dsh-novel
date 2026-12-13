import { describe, expect, it } from 'vitest'
import {
  buildDirectorPrompt,
  selectDirectorCandidates,
  type DirectorPromptEntity,
} from '@dsh-novel/server/services/tts/director/prompt.js'
import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'

/** Task 3 上半：只截低置信度窗口 + ±2 上下文 + 角色名册，产出紧凑中文 JSON 请求。 */

function fragment(patch: Partial<TtsPlanFragment> & { id: string; fragmentIndex: number }): TtsPlanFragment {
  return {
    paragraphIndex: patch.paragraphIndex ?? patch.fragmentIndex,
    charStart: 0,
    charEnd: 2,
    text: `片段${patch.fragmentIndex}`,
    kind: 'dialogue',
    speakerId: 'global:林三',
    speakerName: '林三',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 100,
    confidence: 0.9,
    ...patch,
  }
}

function planOf(fragments: readonly TtsPlanFragment[]): TtsChapterPlan {
  return {
    planKey: 'plan-prompt',
    planVersion: 1,
    bookKey: 'book',
    identityKey: 'identity',
    chapterIndex: 2,
    effectiveTier: 'T2',
    mode: 'expressive',
    profileFingerprint: 'fp',
    fragments: [...fragments],
    castSummary: [],
    generatedAt: 1,
  }
}

const entities: readonly DirectorPromptEntity[] = [
  { speakerId: 'global:林三', displayName: '林三', aliases: ['三哥'], gender: 'male' },
  { speakerId: 'global:苏晴', displayName: '苏晴', aliases: [], gender: 'female' },
]

describe('selectDirectorCandidates', () => {
  it('只收低置信度对白，或中性情绪且 confidence < 0.8 的对白；旁白与已高置信的不收', () => {
    const fragments = [
      fragment({ id: 'f0', fragmentIndex: 0, kind: 'narration', isLowConfidence: true }),
      fragment({ id: 'f1', fragmentIndex: 1, confidence: 0.56, isLowConfidence: true }),
      fragment({ id: 'f2', fragmentIndex: 2, confidence: 0.9 }),
      fragment({ id: 'f3', fragmentIndex: 3, confidence: 0.72, emotionTag: 'angry' }),
      fragment({ id: 'f4', fragmentIndex: 4, confidence: 0.79 }),
    ]
    expect(selectDirectorCandidates(planOf(fragments), 40).map((item) => item.id)).toEqual(['f1', 'f4'])
  })

  it('按片序取前 maxFragments 条', () => {
    const fragments = Array.from({ length: 6 }, (_, index) =>
      fragment({ id: `f${index}`, fragmentIndex: index, confidence: 0.5, isLowConfidence: true }),
    )
    expect(selectDirectorCandidates(planOf(fragments), 2).map((item) => item.id)).toEqual(['f0', 'f1'])
    expect(selectDirectorCandidates(planOf(fragments), 0)).toEqual([])
  })
})

describe('buildDirectorPrompt', () => {
  it('script 按章序包含对白与 ±1 邻接旁白，远离对白的旁白不进 prompt，并标出 needsReview', () => {
    const fragments = [
      fragment({
        id: 'f0',
        fragmentIndex: 0,
        kind: 'narration',
        text: '远景旁白0。',
        paragraphIndex: 0,
        confidence: 1,
      }),
      fragment({
        id: 'f1',
        fragmentIndex: 1,
        kind: 'narration',
        text: '远景旁白1。',
        paragraphIndex: 1,
        confidence: 1,
      }),
      fragment({
        id: 'f2',
        fragmentIndex: 2,
        kind: 'narration',
        text: '邻接前旁白2。',
        paragraphIndex: 2,
        confidence: 1,
      }),
      fragment({
        id: 'f3',
        fragmentIndex: 3,
        text: '“你来了。”',
        paragraphIndex: 3,
        confidence: 0.5,
        isLowConfidence: true,
      }),
      fragment({
        id: 'f4',
        fragmentIndex: 4,
        kind: 'narration',
        text: '邻接后旁白4。',
        paragraphIndex: 4,
        confidence: 1,
      }),
      fragment({
        id: 'f5',
        fragmentIndex: 5,
        kind: 'narration',
        text: '远景旁白5。',
        paragraphIndex: 5,
        confidence: 1,
      }),
      fragment({
        id: 'f6',
        fragmentIndex: 6,
        kind: 'dialogue',
        text: '“我一直在。”',
        paragraphIndex: 6,
        confidence: 0.95,
      }),
      fragment({
        id: 'f7',
        fragmentIndex: 7,
        kind: 'narration',
        text: '邻接后旁白7。',
        paragraphIndex: 7,
        confidence: 1,
      }),
    ]
    const prompt = buildDirectorPrompt({
      plan: planOf(fragments),
      maxFragments: 40,
      entities,
    })
    expect(prompt.fragmentIds).toEqual(['f3', 'f6'])
    expect(prompt.text).toContain('邻接前旁白2。')
    expect(prompt.text).toContain('邻接后旁白4。')
    expect(prompt.text).toContain('远景旁白5。') // f6 的前一片邻接
    expect(prompt.text).toContain('邻接后旁白7。')
    expect(prompt.text).not.toContain('远景旁白0。')
    expect(prompt.text).not.toContain('远景旁白1。')
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      characters: { id: string; name: string; aliases: string[]; gender: string }[]
      script: Array<{
        fragmentId: string
        kind: string
        text: string
        needsReview?: boolean
      }>
      output: Record<string, unknown>
    }
    expect(payload.script.map((item) => item.fragmentId)).toEqual(['f2', 'f3', 'f4', 'f5', 'f6', 'f7'])
    expect(payload.script.find((item) => item.fragmentId === 'f3')?.needsReview).toBe(true)
    expect(payload.script.find((item) => item.fragmentId === 'f6')?.needsReview).toBeUndefined()
    expect(Object.keys(payload.output)).toEqual([
      'fragmentPatches',
      'newEntities',
      'aliasSuggestions',
      'excludeEntities',
      'genderUpdates',
    ])
  })

  it('角色名册只含四格字段，不把音色 / 计数带进 prompt', () => {
    const prompt = buildDirectorPrompt({
      plan: planOf([fragment({ id: 'f0', fragmentIndex: 0, confidence: 0.5, isLowConfidence: true })]),
      maxFragments: 40,
      entities: [
        {
          speakerId: 'global:林三',
          displayName: '林三',
          aliases: ['三哥'],
          gender: 'male',
          voiceId: 'v9',
        } as DirectorPromptEntity,
        ...entities.slice(1),
      ],
    })
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      characters: Record<string, unknown>[]
    }
    expect(payload.characters).toEqual([
      { id: 'global:林三', name: '林三', aliases: ['三哥'], gender: 'male' },
      { id: 'global:苏晴', name: '苏晴', aliases: [], gender: 'female' },
    ])
  })

  it('没有实体名册时退回 castSummary 的说话人，仍只给四格', () => {
    const plan = planOf([fragment({ id: 'f0', fragmentIndex: 0, confidence: 0.5, isLowConfidence: true })])
    plan.castSummary = [{ speakerId: 'global:林三', speakerName: '林三', mentionCount: 4, dialogueCount: 2 }]
    const prompt = buildDirectorPrompt({ plan, maxFragments: 40 })
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      characters: Record<string, unknown>[]
    }
    expect(payload.characters).toEqual([{ id: 'global:林三', name: '林三', aliases: [], gender: 'unknown' }])
  })

  it('明确要求只输出 JSON、固定 10 情绪枚举、四类输出键与禁止推翻用户约束', () => {
    const prompt = buildDirectorPrompt({
      plan: planOf([fragment({ id: 'f0', fragmentIndex: 0, confidence: 0.5, isLowConfidence: true })]),
      maxFragments: 40,
      entities,
    })
    expect(prompt.text).toMatch(/只输出/u)
    expect(prompt.text).toContain('fragmentId')
    expect(prompt.text).toContain('aliasSuggestions')
    expect(prompt.text).toContain('newEntities')
    expect(prompt.text).toContain('excludeEntities')
    for (const tag of [
      'neutral',
      'happy',
      'sad',
      'angry',
      'fear',
      'whisper',
      'serious',
      'sarcastic',
      'excited',
      'tender',
    ]) {
      expect(prompt.text).toContain(tag)
    }
    expect(prompt.text).toMatch(/用户|user/u)
    expect(prompt.text).not.toContain('```')
  })

  it('长章触发字符预算与 maxFragments 双重钳制；纯旁白章节在 organize 模式下附带前几段旁白', () => {
    const long = '长'.repeat(500)
    const fragments = Array.from({ length: 60 }, (_, index) =>
      fragment({
        id: `f${index}`,
        fragmentIndex: index,
        text: long,
        confidence: 0.5,
        isLowConfidence: true,
      }),
    )
    const prompt = buildDirectorPrompt({
      plan: planOf(fragments),
      maxFragments: 2,
      entities,
    })
    expect(prompt.fragmentIds).toEqual(['f0', 'f1', 'f2'])
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      script: { text: string }[]
    }
    expect(payload.script.length).toBeLessThanOrEqual(4)
    expect(payload.script[0]?.text.length).toBeLessThan(250)

    const pureNarration = Array.from({ length: 20 }, (_, index) =>
      fragment({
        id: `n${index}`,
        fragmentIndex: index,
        kind: 'narration',
        text: `第${index}段旁白`,
        speakerId: '__narrator__',
        speakerName: 'narrator',
        confidence: 1,
      }),
    )
    const orgPrompt = buildDirectorPrompt({
      plan: planOf(pureNarration),
      maxFragments: 40,
      entities,
      mode: 'organize',
    })
    const orgPayload = JSON.parse(orgPrompt.text.slice(orgPrompt.text.indexOf('{'))) as {
      script: { fragmentId: string }[]
    }
    expect(orgPayload.script).toHaveLength(12)
  })
})
