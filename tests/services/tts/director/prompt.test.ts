import { describe, expect, it } from 'vitest'
import {
  buildDirectorPrompt,
  selectDirectorCandidates,
  type DirectorPromptEntity,
} from '../../../../src/services/tts/director/prompt.js'
import type { TtsChapterPlan, TtsPlanFragment } from '../../../../src/shared/wire.js'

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
    planKey: 'plan-prompt', planVersion: 1, bookKey: 'book', identityKey: 'identity', chapterIndex: 2,
    effectiveTier: 'T2', mode: 'expressive', profileFingerprint: 'fp',
    fragments: [...fragments], castSummary: [], generatedAt: 1,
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
      fragment({ id: `f${index}`, fragmentIndex: index, confidence: 0.5, isLowConfidence: true }))
    expect(selectDirectorCandidates(planOf(fragments), 2).map((item) => item.id)).toEqual(['f0', 'f1'])
    expect(selectDirectorCandidates(planOf(fragments), 0)).toEqual([])
  })
})

describe('buildDirectorPrompt', () => {
  it('candidates 带 ±2 片上下文；窗口外的远片不进 prompt', () => {
    const fragments = Array.from({ length: 8 }, (_, index) => fragment({
      id: `f${index}`, fragmentIndex: index, text: `第${index}片正文`, paragraphIndex: index,
      confidence: index === 3 ? 0.5 : 0.9, isLowConfidence: index === 3,
    }))
    const prompt = buildDirectorPrompt({
      plan: planOf(fragments), paragraphs: fragments.map((item) => item.text), maxFragments: 40, entities,
    })
    expect(prompt.fragmentIds).toEqual(['f3'])
    expect(prompt.text).toContain('第1片正文')
    expect(prompt.text).toContain('第5片正文')
    expect(prompt.text).not.toContain('第0片正文')
    expect(prompt.text).not.toContain('第6片正文')
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      characters: { id: string; name: string; aliases: string[]; gender: string }[]
      candidates: {
        fragmentId: string; text: string; kind: string; speakerId: string; speakerName: string
        emotionTag: string; confidence: number
        before: { fragmentId: string }[]
        after: { fragmentId: string }[]
      }[]
      output: Record<string, unknown>
    }
    expect(payload.candidates).toHaveLength(1)
    const candidate = payload.candidates[0]
    expect(candidate?.fragmentId).toBe('f3')
    expect(candidate?.before.map((item) => item.fragmentId)).toEqual(['f1', 'f2'])
    expect(candidate?.after.map((item) => item.fragmentId)).toEqual(['f4', 'f5'])
    expect(Object.keys(payload.output)).toEqual(['fragmentPatches', 'aliasSuggestions'])
    expect(payload.output).toHaveProperty('fragmentPatches')
    expect(payload.output).toHaveProperty('aliasSuggestions')
  })

  it('角色名册只含四格字段，不把音色 / 计数带进 prompt', () => {
    const prompt = buildDirectorPrompt({
      plan: planOf([fragment({ id: 'f0', fragmentIndex: 0, confidence: 0.5, isLowConfidence: true })]),
      paragraphs: ['片段0'],
      maxFragments: 40,
      entities: [
        { speakerId: 'global:林三', displayName: '林三', aliases: ['三哥'], gender: 'male', voiceId: 'v9' } as DirectorPromptEntity,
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
    plan.castSummary = [
      { speakerId: 'global:林三', speakerName: '林三', mentionCount: 4, dialogueCount: 2 },
    ]
    const prompt = buildDirectorPrompt({ plan, paragraphs: ['片段0'], maxFragments: 40 })
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      characters: Record<string, unknown>[]
    }
    expect(payload.characters).toEqual([{ id: 'global:林三', name: '林三', aliases: [], gender: 'unknown' }])
  })

  it('明确要求只输出 JSON、固定 10 情绪枚举与禁止推翻用户约束', () => {
    const prompt = buildDirectorPrompt({
      plan: planOf([fragment({ id: 'f0', fragmentIndex: 0, confidence: 0.5, isLowConfidence: true })]),
      paragraphs: ['片段0'], maxFragments: 40, entities,
    })
    expect(prompt.text).toMatch(/只输出/u)
    expect(prompt.text).toContain('fragmentId')
    expect(prompt.text).toContain('aliasSuggestions')
    for (const tag of ['neutral', 'happy', 'sad', 'angry', 'fear', 'whisper', 'serious', 'sarcastic', 'excited', 'tender']) {
      expect(prompt.text).toContain(tag)
    }
    expect(prompt.text).toMatch(/用户|user/u)
    expect(prompt.text).not.toContain('```')
  })

  it('candidate 数与上限一致，且候选文本超长时截断（不把整章全本送出去）', () => {
    const long = '长'.repeat(500)
    const fragments = Array.from({ length: 4 }, (_, index) => fragment({
      id: `f${index}`, fragmentIndex: index, text: long, confidence: 0.5, isLowConfidence: true,
    }))
    const prompt = buildDirectorPrompt({
      plan: planOf(fragments), paragraphs: fragments.map(() => long), maxFragments: 2, entities,
    })
    expect(prompt.fragmentIds).toEqual(['f0', 'f1'])
    const payload = JSON.parse(prompt.text.slice(prompt.text.indexOf('{'))) as {
      candidates: { text: string }[]
    }
    expect(payload.candidates).toHaveLength(2)
    expect(payload.candidates[0]?.text.length).toBeLessThan(250)
  })
})