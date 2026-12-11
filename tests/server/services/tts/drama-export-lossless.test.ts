import { describe, expect, it } from 'vitest'
import { splitParagraphs } from '@dsh-novel/shared/chapter-text.js'
import { planChapter } from '@dsh-novel/server/services/tts/planner/chapter-planner.js'
import { SlotCaster } from '@dsh-novel/server/services/tts/casting/slot-caster.js'
import { planDramaSegments } from '@dsh-novel/server/services/tts/drama-export.js'
import type { TtsChapterPlan, TtsSourceProfile } from '@dsh-novel/shared/wire.js'

const profileOf = (tier: 'T0' | 'T1', hasVoiceDesign: boolean): TtsSourceProfile => ({
  tier,
  voiceCountSameLang: tier === 'T0' ? 1 : 2,
  instructionKind: 'none',
  hasAudioTags: false,
  hasServerRate: false,
  hasVoiceDesign,
  profileFingerprint: `fp-${tier}-${hasVoiceDesign}`,
})

function planOf(
  paragraphs: readonly string[],
  profile: TtsSourceProfile,
  voices: readonly { id: string; name: string }[],
): TtsChapterPlan {
  const draft = planChapter({ bookIdentityKey: 'k', chapterIndex: 0, paragraphs, profile })
  const cast = new SlotCaster().cast({
    engineId: 'http:repro',
    narratorVoiceId: '',
    availableVoices: voices,
    entities: draft.entities,
    storedEntities: {},
    fragments: draft.fragments,
    chapterIndex: 0,
  })
  return {
    planKey: 'p',
    planVersion: 1,
    bookKey: 'b',
    identityKey: 'k',
    storageKey: 's',
    chapterIndex: 0,
    effectiveTier: profile.tier,
    mode: profile.tier === 'T0' ? 'single' : 'multi',
    profileFingerprint: profile.profileFingerprint,
    fragments: cast.fragments,
    castSummary: cast.castSummary,
    generatedAt: 0,
  }
}

const chapter = [
  '第一段旁白，交代夜色与来客。',
  '“你终于来了。”苏晴说道。',
  '林远皱起眉头，没有回答。',
  '“我等了你很久。”',
  '这一段是收尾旁白，只有叙述。',
]

describe('导出切片与章节内容一致性（复现：内容不一致 / 复读）', () => {
  it('T1：切片拼回去逐字等于章节，且没有相邻重复片', () => {
    const plan = planOf(chapter, profileOf('T1', false), [
      { id: 'v1', name: '一' },
      { id: 'v2', name: '二' },
    ])
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: false,
      entities: {},
      tone: 'neutral',
    })
    expect(segments.map((s) => s.text).join('')).toBe(chapter.join(''))
    for (let i = 1; i < segments.length; i += 1) {
      expect(segments[i]?.text, `第 ${i + 1} 片与上一片重复`).not.toBe(segments[i - 1]?.text)
    }
  })

  it('超长段（被播放单元切开）与跨单元的未闭合引号：拼回去仍逐字等于原文', () => {
    const long = `${'甲'.repeat(400)}。“${'乙'.repeat(700)}，${'丙'.repeat(400)}。”`
    expect(splitParagraphs(long).join('')).toBe(long)
    const units = splitParagraphs(long)
    const plan = planOf(units, profileOf('T1', false), [
      { id: 'v1', name: '一' },
      { id: 'v2', name: '二' },
    ])
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: false,
      entities: {},
      tone: 'neutral',
    })
    expect(segments.map((s) => s.text).join('')).toBe(long)
  })

  it('跨段未闭合引号：拼回去仍逐字等于章节，不重复引号内文字', () => {
    const paras = ['他说：“你来了。', '我很好。”苏晴说道。', '最后一段。']
    const plan = planOf(paras, profileOf('T1', false), [
      { id: 'v1', name: '一' },
      { id: 'v2', name: '二' },
    ])
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: false,
      entities: {},
      tone: 'neutral',
    })
    expect(segments.map((s) => s.text).join('')).toBe(paras.join(''))
  })

  it('VoiceDesign：借用 T1 剖面切片后，拼回去仍逐字等于章节', () => {
    const plan = planOf(chapter, profileOf('T1', true), [])
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: true,
      entities: {},
      tone: 'neutral',
    })
    expect(segments.map((s) => s.text).join('')).toBe(chapter.join(''))
  })
})
