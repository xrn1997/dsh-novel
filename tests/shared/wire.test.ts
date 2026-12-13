import { describe, expect, it } from 'vitest'
import { BODY, PARAMS, bodies, isTtsEmotionTag, queries, ROUTES, TTS_EMOTION_TAGS } from '@dsh-novel/shared/wire.js'
import { readBodies } from '@dsh-novel/shared/body-readers.js'
import type { TtsMode, TtsPlanFragment } from '@dsh-novel/shared/wire.js'

/**
 * 跨半契约的钉子：`tts/plan` 路由与 `ttsSynthesize` 的新增参数只在 `shared/wire.ts` 长一次。
 * `wire.ts` 的零运行时依赖由 `eslint.config.ts` 的 boundaries 规则单点把守，这里不另抄一份扫描。
 */

describe('tts/plan 路由与 query 构造器', () => {
  it('路由身份：GET tts/plan，segs 与 path 同源', () => {
    expect(ROUTES.ttsPlan).toEqual({ method: 'GET', path: 'tts/plan', segs: ['tts', 'plan'] })
  })

  it('参数名只住 PARAMS；URL query 构造器（不带前缀；可选位缺席不出现）', () => {
    expect(PARAMS.bookKey).toBe('bookKey')
    expect(PARAMS.chapter).toBe('chapter')
    expect(PARAMS.engine).toBe('engine')
    expect(PARAMS.voice).toBe('voice')
    expect(PARAMS.mode).toBe('mode')
    const p = {
      bookKey: 'https://a/b?x=1',
      chapterIndex: 3,
      engineId: 'cordis:speechSynthesis',
      voice: 'v1',
      mode: 'expressive' as TtsMode,
    }
    expect(queries.ttsPlan(p)).toBe(
      'tts/plan?bookKey=https%3A%2F%2Fa%2Fb%3Fx%3D1&chapter=3&engine=cordis%3AspeechSynthesis&voice=v1&mode=expressive',
    )
    // 可选位缺席就不出现在 query 里（null 与 undefined 同口径）
    expect(queries.ttsPlan({ bookKey: 'k', chapterIndex: 0, engineId: 'e' })).toBe(
      'tts/plan?bookKey=k&chapter=0&engine=e',
    )
    expect(queries.ttsPlan({ bookKey: 'k', chapterIndex: 0, engineId: 'e', voice: null })).toBe(
      'tts/plan?bookKey=k&chapter=0&engine=e',
    )
  })

  it('ttsCastPut / ttsCastConstraint 拒收原型污染键名（__proto__ / constructor / prototype）', () => {
    // 形状必须走到守卫那一层：`ttsCastPut` 读 `engine` 与嵌套的 `voiceLock`，`ttsCastConstraint` 读 `action` 与
    // 嵌套的 `constraint`；少写必填位只会先撞「缺字段」，守卫其实一次都没跑。
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      expect(
        () =>
          readBodies.ttsCastPut({
            bookKey: 'b',
            engine: 'e',
            voiceLock: { entityId: key, voiceId: 'v1' },
          }),
        key,
      ).toThrow(new RegExp(BODY.voiceLock))
      for (const field of [BODY.a, BODY.b, BODY.value]) {
        expect(
          () =>
            readBodies.ttsCastConstraint({
              bookKey: 'b',
              engine: 'e',
              action: 'add',
              constraint:
                field === BODY.value
                  ? { [PARAMS.kind]: 'speaker-override', a: 'e1', value: key, chapterIndex: 0, fragmentId: 'f' }
                  : { [PARAMS.kind]: 'alias', [BODY.a]: 'e1', b: 'e2', [field]: key },
            }),
          `${key}@${field}`,
        ).toThrow(new RegExp(`${BODY.constraint}\\.${field}`))
      }
    }
  })
})

describe('ttsSynthesize body：instruction / fallbackVoice / speakerId 成对住 wire', () => {
  const full = {
    engineId: 'cordis:speechSynthesis',
    text: '“别走。”',
    rate: 1.2,
    voice: 'v2',
    instruction: '压低声音，带一点恳求',
    fallbackVoice: 'narrator-v',
    speakerId: 'ch1:林三',
  }

  it('构造器把三格写进 body，读口原样收回来', () => {
    const body = bodies.ttsSynthesize(full)
    expect(body).toHaveProperty(BODY.instruction, full.instruction)
    expect(body).toHaveProperty(BODY.fallbackVoice, full.fallbackVoice)
    expect(body).toHaveProperty(BODY.speakerId, full.speakerId)
    expect(readBodies.ttsSynthesize(body)).toEqual(full)
  })

  it('缺席就是缺席：不补 undefined 键（旧调用方与旧缓存键不变）', () => {
    const body = bodies.ttsSynthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 })
    expect(Object.hasOwn(body, BODY.instruction)).toBe(false)
    expect(Object.hasOwn(body, BODY.fallbackVoice)).toBe(false)
    expect(Object.hasOwn(body, BODY.speakerId)).toBe(false)
    expect(readBodies.ttsSynthesize(body)).toEqual({ engineId: 'builtin:baidu', text: '你好', rate: 1 })
  })

  it('非字符串或超长指令拒收（不把参数错误带进合成链）', () => {
    for (const field of [BODY.instruction, BODY.fallbackVoice, BODY.speakerId]) {
      expect(() => readBodies.ttsSynthesize({ engineId: 'e', text: 'x', rate: 1, [field]: 42 }), field).toThrow(
        new RegExp(field),
      )
      expect(
        () => readBodies.ttsSynthesize({ engineId: 'e', text: 'x', rate: 1, [field]: 'x'.repeat(501) }),
        field,
      ).toThrow(new RegExp(field))
    }
  })
})

describe('计划值形状：片段与会话回执共用 wire', () => {
  it('情绪标签集合与判据同源：十枚固定词，越界值不算标签', () => {
    expect(TTS_EMOTION_TAGS).toHaveLength(10)
    for (const tag of TTS_EMOTION_TAGS) expect(isTtsEmotionTag(tag)).toBe(true)
    expect(isTtsEmotionTag('melancholy')).toBe(false)
    expect(isTtsEmotionTag(null)).toBe(false)
    expect(isTtsEmotionTag(42)).toBe(false)
  })

  it('TtsPlanFragment 平移到线上时字段齐全（类型面用例，运行期只证明模块可导入）', () => {
    const fragment: TtsPlanFragment = {
      id: 'ch0:p1:f0',
      paragraphIndex: 1,
      fragmentIndex: 0,
      charStart: 0,
      charEnd: 3,
      text: '你好。',
      kind: 'narration',
      speakerId: '__narrator__',
      speakerName: 'narrator',
      emotionTag: 'neutral',
      pauseBeforeMs: 0,
      pauseAfterMs: 150,
      confidence: 1,
    }
    expect(fragment.text).toBe('你好。')
  })
})
