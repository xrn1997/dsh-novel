import { describe, expect, it } from 'vitest'
import { planChapter } from '@dsh-novel/server/services/tts/planner/chapter-planner.js'
import {
  NARRATOR_ENTITY_ID,
  type ChapterCarryState,
  type EntityConstraint,
  type PlanFragmentDraft,
} from '@dsh-novel/server/services/tts/planner/types.js'
import type { TtsEngineTier, TtsInstructionKind, TtsSourceProfile } from '@dsh-novel/shared/wire.js'

/**
 * `planChapter` 门面：T0 必须零开销短路；T1/T2 走完整管线（切分→提及→归因→实体→情绪→指令→停顿）。
 * 这里同时钉住「无损」在门面层仍成立：任何片段的 charStart/charEnd 与原段对齐，拼回原文逐字符一致。
 */

function profile(
  tier: TtsEngineTier,
  instructionKind: TtsInstructionKind = 'none',
  instructionEnumIds?: readonly string[],
): TtsSourceProfile {
  return {
    tier,
    voiceCountSameLang: tier === 'T0' ? 1 : 2,
    instructionKind,
    ...(instructionEnumIds === undefined ? {} : { instructionEnumIds: [...instructionEnumIds] }),
    hasAudioTags: false,
    hasServerRate: false,
    hasVoiceDesign: false,
    profileFingerprint: 'fedcba9876543210',
  }
}

function plan(
  paragraphs: readonly string[],
  source: TtsSourceProfile,
  options: { chapterIndex?: number; carry?: ChapterCarryState; constraints?: readonly EntityConstraint[] } = {},
) {
  return planChapter({
    bookIdentityKey: 'book-key',
    chapterIndex: options.chapterIndex ?? 1,
    paragraphs,
    profile: source,
    ...(options.carry === undefined ? {} : { carry: options.carry }),
    ...(options.constraints === undefined ? {} : { constraints: options.constraints }),
  })
}

function expectLossless(paragraphs: readonly string[], fragments: readonly PlanFragmentDraft[]): void {
  paragraphs.forEach((paragraph, p) => {
    const own = fragments.filter((f) => f.paragraphIndex === p)
    if (paragraph.trim() === '') {
      expect(own, `纯空白段 p${p}`).toEqual([])
      return
    }
    expect(own.map((f) => f.text).join(''), `p${p} 无损`).toBe(paragraph)
    expect(own[0]?.charStart).toBe(0)
    expect(own.at(-1)?.charEnd).toBe(paragraph.length)
  })
}

describe('planChapter：T0 快速旁路', () => {
  it('非空段落直接生成单声旁白：不切对白、不带指令、零额外开销', () => {
    const paragraphs = ['第一段。', '   ', '他说道：“你好。”']
    const result = plan(paragraphs, profile('T0'))
    expect(result.tier).toBe('T0')
    expect(result.fragments).toHaveLength(2)
    for (const fragment of result.fragments) {
      expect(fragment.kind).toBe('narration')
      expect(fragment.speakerEntityId).toBe(NARRATOR_ENTITY_ID)
      expect(fragment.speakerDisplayName).toBe('narrator')
      expect(fragment.confidence).toBe(1)
      expect(fragment.pauseBeforeMs).toBe(0)
      expect(fragment.pauseAfterMs).toBe(150)
      expect(fragment.emotionTag).toBe('neutral')
      expect('instruction' in fragment).toBe(false)
    }
    expect(result.entities).toEqual([])
    expect(result.fragments.map((f) => f.text)).toEqual(['第一段。', '他说道：“你好。”'])
    expectLossless(paragraphs, result.fragments)
  })

  it('T0 也复制书身份与画像指纹', () => {
    const result = plan(['旁白。'], profile('T0'))
    expect(result.bookIdentityKey).toBe('book-key')
    expect(result.profileFingerprint).toBe('fedcba9876543210')
    expect(result.chapterIndex).toBe(1)
    expect(result.nextCarry).toEqual({
      inQuote: false,
      lastSpeakerId: null,
      pingPongPair: null,
      activeChapterIndex: 1,
    })
  })
})

describe('planChapter：T1 完整链路', () => {
  it('对白按显式标签归人，旁白归 narrator；T1 不发 instruction', () => {
    const paragraphs = ['陆仁沉声道：“你来了。”', '“我来了。”云青瑶冷声道。']
    const result = plan(paragraphs, profile('T1'))
    expect(result.tier).toBe('T1')
    expectLossless(paragraphs, result.fragments)
    const dialogues = result.fragments.filter((f) => f.kind !== 'narration')
    expect(dialogues.map((f) => f.speakerDisplayName)).toEqual(['陆仁', '云青瑶'])
    for (const fragment of result.fragments) {
      expect('instruction' in fragment, 'T1 不得发指令').toBe(false)
    }
    expect(result.entities.some((e) => e.displayName === '陆仁')).toBe(true)
    expect(result.entities.some((e) => e.displayName === '云青瑶')).toBe(true)
  })

  it('片段序号/ID 稳定，同输入两次结果一致', () => {
    const paragraphs = ['陆仁说道：“你来了。”', '“我来了。”']
    const a = plan(paragraphs, profile('T1'))
    const b = plan(paragraphs, profile('T1'))
    expect(b.fragments).toEqual(a.fragments)
    expect(b.entities).toEqual(a.entities)
  })

  it('T2 中性旁白仍不带 instruction；自由文本只在有情绪时出现', () => {
    const result = plan(['他抬头看了看天。', '他怒喝道：“滚出去！”'], profile('T2', 'free'))
    const narration = result.fragments.find((f) => f.kind === 'narration')
    const dialogue = result.fragments.find((f) => f.kind === 'dialogue')
    expect('instruction' in (narration as PlanFragmentDraft)).toBe(false)
    expect(dialogue?.emotionTag).toBe('angry')
    expect(dialogue?.instruction).toContain('怒')
  })
})

describe('planChapter：T2 enum 严格映射', () => {
  it('命中枚举 id 时用原 id；不在枚举里的情绪返回 undefined，绝不发自由文本', () => {
    const enumProfile = profile('T2', 'enum', ['happy', 'sad', 'angry'])
    const result = plan(['他怒喝道：“滚出去！”', '他低声道：“别出声。”'], enumProfile)
    const angry = result.fragments.find((f) => f.kind === 'dialogue' && f.emotionTag === 'angry')
    const whisper = result.fragments.find((f) => f.kind === 'dialogue' && f.emotionTag === 'whisper')
    expect(angry?.instruction).toBe('angry')
    expect(whisper?.instruction).toBeUndefined()
    for (const fragment of result.fragments) {
      if (fragment.instruction !== undefined) {
        expect(['happy', 'sad', 'angry'], '指令只能是枚举 id').toContain(fragment.instruction)
      }
    }
  })
})

describe('planChapter：跨章 carry 与冷启动', () => {
  it('跳章冷启动：lastSpeaker/pair 复位，inQuote 从当前章重新起算', () => {
    const carry: ChapterCarryState = {
      inQuote: true,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: ['global:陆仁', 'global:云青瑶'],
      activeChapterIndex: 4,
    }
    const result = plan(['他说完就走了。'], profile('T1'), { chapterIndex: 8, carry })
    expect(result.nextCarry.lastSpeakerId).toBeNull()
    expect(result.nextCarry.pingPongPair).toBeNull()
    expect(result.nextCarry.inQuote).toBe(false)
    expect(result.fragments[0]?.kind).toBe('narration')
  })

  it('相邻章 carry：无标签对白继承上一章最后说话人，且标 0.60 低置信', () => {
    const carry: ChapterCarryState = {
      inQuote: false,
      lastSpeakerId: 'global:陆仁',
      pingPongPair: null,
      activeChapterIndex: 2,
    }
    const result = plan(['“你来了。”'], profile('T1'), { chapterIndex: 3, carry })
    const dialogue = result.fragments.find((f) => f.kind === 'dialogue')
    expect(dialogue?.speakerEntityId).toBe('global:陆仁')
    expect(dialogue?.attributionSource).toBe('carry')
    expect(dialogue?.confidence).toBeCloseTo(0.6, 2)
    expect(dialogue?.isLowConfidence).toBe(true)
    expect(result.nextCarry.lastSpeakerId).toBe('global:陆仁')
  })

  it('未闭合引号写进 nextCarry.inQuote，且不产 placeholder 片段', () => {
    const result = plan(['“未闭合的引号……'], profile('T1'))
    expect(result.nextCarry.inQuote).toBe(true)
    expectLossless(['“未闭合的引号……'], result.fragments)
  })

  it('nextCarry.inQuote 以本章真实扫描为准，不照抄输入的 carry', () => {
    const carry: ChapterCarryState = {
      inQuote: true,
      lastSpeakerId: null,
      pingPongPair: null,
      activeChapterIndex: 4,
    }
    const result = plan(['你来了。”'], profile('T1'), { chapterIndex: 5, carry })
    expect(result.fragments[0]?.kind).toBe('dialogue')
    expect(result.nextCarry.inQuote).toBe(false)
  })

  it('P0 回归：“你走吧。”苏晴一愣，林远却道：“快走！” → 两句都归林远', () => {
    const result = plan(['“你走吧。”苏晴一愣，林远却道：“快走！”'], profile('T1'))
    const dialogues = result.fragments.filter((f) => f.kind === 'dialogue')
    expect(dialogues.map((f) => f.speakerDisplayName)).toEqual(['林远', '林远'])
  })
})

describe('planChapter：实体别名合并', () => {
  it('user alias 合并两个称谓后，片段共用同一 representative', () => {
    const paragraphs = ['云青瑶说道：“甲。”', '云青瑶仙子说道：“乙。”']
    const constraints: EntityConstraint[] = [
      {
        id: 'alias-1',
        kind: 'alias',
        a: 'global:云青瑶',
        b: 'global:云青瑶仙子',
        source: 'user',
        weight: 1,
        createdAt: 1,
      },
    ]
    const result = plan(paragraphs, profile('T1'), { constraints })
    const dialogues = result.fragments.filter((f) => f.kind === 'dialogue')
    expect(dialogues).toHaveLength(2)
    expect(new Set(dialogues.map((f) => f.speakerEntityId)).size).toBe(1)
    expect(new Set(dialogues.map((f) => f.speakerDisplayName)).size).toBe(1)
    expect(result.entities.filter((e) => e.entityId !== NARRATOR_ENTITY_ID)).toHaveLength(1)
  })

  it('别名合并也会把 nextCarry 的 lastSpeakerId 与 pingPongPair 归一化到代表实体', () => {
    const paragraphs = ['林远说道：“甲。”', '林先生说道：“乙。”']
    const constraints: EntityConstraint[] = [
      {
        id: 'alias-carry',
        kind: 'alias',
        a: 'global:林远',
        b: 'global:林先生',
        source: 'user',
        weight: 1,
        createdAt: 1,
      },
    ]
    const result = plan(paragraphs, profile('T1'), { constraints })
    const kept = result.entities.find((e) => e.entityId !== NARRATOR_ENTITY_ID)?.entityId
    expect(kept).toBeTruthy()
    expect(result.nextCarry.lastSpeakerId).toBe(kept)
    if (result.nextCarry.pingPongPair !== null) {
      expect(result.nextCarry.pingPongPair.every((id) => id === kept)).toBe(true)
    }
  })
})

describe('planChapter：旁白基调', () => {
  it('悬疑 cue 密度高时整章 narrationTone=suspense', () => {
    const result = plan(['深夜，寂静的走廊里寒意阵阵，黑影一闪而过。', '阴森的密室中，杀机悄然浮现。'], profile('T1'))
    expect(result.narrationTone).toBe('suspense')
    const narration = result.fragments.find((f) => f.kind === 'narration')
    expect(narration?.pauseAfterMs).toBeGreaterThanOrEqual(150)
  })
})
