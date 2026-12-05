import { describe, expect, it } from 'vitest'
import {
  classifyEmotion,
  computePauseMs,
  detectBookNarrationTone,
  projectInstruction,
} from '../../../../src/services/tts/planner/emotion.js'
import type {
  EmotionTag,
  FragmentKind,
} from '../../../../src/services/tts/planner/types.js'
import type { TtsSourceProfile } from '../../../../src/shared/wire.js'

/**
 * 情绪面的三条钉子：
 * ① 10 个固定 EmotionTag 各有可触发的词/标点线索；
 * ② `instructionKind === 'enum'` 只许命中 `instructionEnumIds`，匹配不到返回 undefined——
 *    绝不把中文自由文本发给只收枚举 id 的外部适配器（会 400）；
 * ③ 停顿按「旁白↔对白切换 / 同段同人 / 句末强标点 / 悬疑基调」分层，且有上限。
 */

function profile(over: Partial<TtsSourceProfile> = {}): TtsSourceProfile {
  return {
    tier: 'T2',
    voiceCountSameLang: 2,
    instructionKind: 'none',
    hasAudioTags: false,
    hasServerRate: false,
    hasVoiceDesign: false,
    profileFingerprint: '0123456789abcdef',
    ...over,
  }
}

function emotion(text: string, before = '', after = '', kind: FragmentKind = 'dialogue'): EmotionTag {
  return classifyEmotion({ kind, text }, before, after)
}

describe('detectBookNarrationTone', () => {
  it('悬疑 cue 密度高 → suspense', () => {
    expect(detectBookNarrationTone([
      '深夜，寂静的走廊里寒意阵阵，黑影一闪而过。',
      '阴森的密室中，杀机悄然浮现。',
    ])).toBe('suspense')
  })

  it('喜剧 cue 密度高 → comedy', () => {
    expect(detectBookNarrationTone([
      '他哈哈一笑，场面十分滑稽，众人哭笑不得。',
      '这段吐槽实在太搞笑，连他自己都觉得荒唐。',
    ])).toBe('comedy')
  })

  it('温情 cue 密度高 → warm', () => {
    expect(detectBookNarrationTone([
      '阳光温暖，她温柔地笑着，家里充满幸福。',
      '炊烟升起，灯火可亲，亲人围坐，心里满是暖意。',
    ])).toBe('warm')
  })

  it('史诗 cue 密度高 → epic', () => {
    expect(detectBookNarrationTone([
      '天地苍茫，山河浩荡，万军冲锋，剑光如雷霆。',
      '苍穹之下，传说再起，众生仰望星辰。',
    ])).toBe('epic')
  })

  it('普通叙述保持 neutral（不因一两个词抖动）', () => {
    expect(detectBookNarrationTone(['他走进房间，拿起一本书看了起来。'])).toBe('neutral')
    expect(detectBookNarrationTone([])).toBe('neutral')
  })
})

describe('classifyEmotion：10 类标签全覆盖', () => {
  it('neutral：无情绪线索的普通对白', () => {
    expect(emotion('你来了。')).toBe('neutral')
  })

  it('happy：笑意修饰词', () => {
    expect(emotion('好极了！', '他大笑一声，')).toBe('happy')
  })

  it('sad：哽咽/悲伤', () => {
    expect(emotion('对不起……', '她哽咽着，')).toBe('sad')
  })

  it('angry：怒喝/咆哮', () => {
    expect(emotion('滚出去！', '他怒喝道：')).toBe('angry')
  })

  it('fear：颤声/惊恐', () => {
    expect(emotion('别过来！', '她颤声道：')).toBe('fear')
  })

  it('whisper：轻声/低语', () => {
    expect(emotion('别出声。', '他压低声音，')).toBe('whisper')
  })

  it('serious：沉声/肃然', () => {
    expect(emotion('此事非同小可。', '他沉声道：')).toBe('serious')
  })

  it('sarcastic：冷笑/嘲讽', () => {
    expect(emotion('真是好本事。', '他冷笑一声，')).toBe('sarcastic')
  })

  it('excited：兴奋/激动', () => {
    expect(emotion('我们赢了！', '他兴奋地喊道：')).toBe('excited')
  })

  it('tender：温柔/软声', () => {
    expect(emotion('别怕。', '她温柔地说：')).toBe('tender')
  })

  it('内心独白默认 whisper；上下文有冷笑则切 sarcastic', () => {
    expect(emotion('……', '', '', 'inner-monologue')).toBe('whisper')
    expect(emotion('真是可笑。', '', '他心中冷笑。', 'inner-monologue')).toBe('sarcastic')
  })

  it('旁白不吃自身文本：旁白里的「低声」不再把旁白判成 whisper', () => {
    expect(emotion('陆仁低声道：', '', '', 'narration')).toBe('neutral')
    expect(emotion('我低声道歉。', '', '', 'dialogue')).toBe('whisper')
  })
})

describe('projectInstruction：能力位护栏', () => {
  it('instructionKind none / 非 T2 → undefined', () => {
    expect(projectInstruction('angry', 'dialogue', profile({ instructionKind: 'none' }))).toBeUndefined()
    expect(projectInstruction('angry', 'dialogue', profile({ tier: 'T1', instructionKind: 'free' }))).toBeUndefined()
  })

  it('free + T2：中性旁白不硬塞指令，情绪对白给简练中文描述', () => {
    expect(projectInstruction('neutral', 'narration', profile({ instructionKind: 'free' }))).toBeUndefined()
    const angry = projectInstruction('angry', 'dialogue', profile({ instructionKind: 'free' }))
    expect(angry).toBeTypeOf('string')
    expect(angry?.length ?? 0).toBeGreaterThan(0)
    const whisper = projectInstruction('whisper', 'dialogue', profile({ instructionKind: 'free' }))
    expect(whisper).toContain('低')
  })

  it('enum：命中枚举 id 时返回原 id（忽略大小写）', () => {
    const enumProfile = profile({ instructionKind: 'enum', instructionEnumIds: ['happy', 'sad', 'angry'] })
    expect(projectInstruction('happy', 'dialogue', enumProfile)).toBe('happy')
    expect(projectInstruction('sad', 'dialogue', enumProfile)).toBe('sad')
    expect(projectInstruction('angry', 'dialogue', enumProfile)).toBe('angry')
    const upper = profile({ instructionKind: 'enum', instructionEnumIds: ['HAPPY'] })
    expect(projectInstruction('happy', 'dialogue', upper)).toBe('HAPPY')
  })

  it('enum：whisper 不在枚举里 → undefined，绝不发自由文本', () => {
    const enumProfile = profile({ instructionKind: 'enum', instructionEnumIds: ['happy', 'sad', 'angry'] })
    expect(projectInstruction('whisper', 'dialogue', enumProfile)).toBeUndefined()
    expect(projectInstruction('neutral', 'narration', enumProfile)).toBeUndefined()
    expect(projectInstruction('tender', 'dialogue', profile({ instructionKind: 'enum' }))).toBeUndefined()
  })
})

describe('computePauseMs', () => {
  it('旁白↔对白切换：前后各 200ms', () => {
    const pauses = computePauseMs(
      { kind: 'narration', text: '他抬头。', paragraphIndex: 0 },
      { kind: 'dialogue', text: '“你来了。”', paragraphIndex: 0 },
      'neutral',
    )
    expect(pauses.pauseBeforeMs).toBe(200)
    expect(pauses.pauseAfterMs).toBe(200)
  })

  it('同段同说话人中间分割：pauseBeforeMs=90', () => {
    const pauses = computePauseMs(
      { kind: 'dialogue', text: '“前半句。”', paragraphIndex: 0, speakerEntityId: 'global:陆仁' },
      { kind: 'dialogue', text: '“后半句。”', paragraphIndex: 0, speakerEntityId: 'global:陆仁' },
      'neutral',
    )
    expect(pauses.pauseBeforeMs).toBe(90)
  })

  it('句末强标点抬高 pauseAfterMs：！/？ → 300，…… → 320', () => {
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '“快走！”' }, 'neutral').pauseAfterMs).toBe(300)
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '“谁？”' }, 'neutral').pauseAfterMs).toBe(300)
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '“等等……”' }, 'neutral').pauseAfterMs).toBe(320)
  })

  it('悬疑基调额外 +40ms（句末强标点 300 / 320 各加 40）', () => {
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '“快走！”' }, 'suspense').pauseAfterMs).toBe(340)
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '“等等……”' }, 'suspense').pauseAfterMs).toBe(360)
    // 550ms 的封顶在当前取值域（≤360ms）内触达不到，写「≤550」只是恒真断言；
    // 真要量封顶，得先有更长的停顿来源，届时不补就删。
  })

  it('闭合引号的替代定界符同样先剥再判句末', () => {
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '「你来了！」' }, 'neutral').pauseAfterMs).toBe(300)
    expect(computePauseMs(undefined, { kind: 'dialogue', text: '『我想想……』' }, 'neutral').pauseAfterMs).toBe(320)
  })

  it('首片段 pauseBeforeMs=0', () => {
    expect(computePauseMs(undefined, { kind: 'narration', text: '开头。' }, 'neutral').pauseBeforeMs).toBe(0)
  })
})