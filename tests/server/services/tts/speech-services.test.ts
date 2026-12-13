import { describe, expect, it } from 'vitest'
import { readSpeechEngine } from '@dsh-novel/server/services/tts/speech-services.js'
import type { SpeechEngine } from '@dsh-novel/server/services/tts/speech-registry.js'
import { TtsSynthesisError } from '@dsh-novel/server/services/http/errors.js'
import { HOST_TTS_SERVICE_ID } from '@dsh-novel/shared/wire.js'
import type { SynthesisRequest } from '@dsh-novel/shared/wire.js'

/**
 * 宿主 `textToSpeech` 的读数边界：**缺席 / 需登录 / 配置坏了 / 音频格式不支持 / 没有字数上限**是五种修法，
 * 每一种都必须带自己的理由出去（`ADR-0083` 三态不折叠、`ADR-0121` 原话上屏）。读数本身不再抛错——
 * 健康读数随引擎交出去，合成期的失败才按 `TtsSynthesisError` 具名拒绝。
 */

type HostProvider = {
  availability: unknown
  audio: { encoding: unknown; sampleRate: number }
  maxCharacters: number
  voices: string[]
  voice?: string
}

function hostOf(provider: Partial<HostProvider> | null, selected = 'local', resolve?: (request: unknown) => unknown) {
  const ready: HostProvider = {
    availability: { phase: 'ready' },
    audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
    maxCharacters: 8,
    voices: ['甲'],
    voice: '甲',
    ...provider,
  }
  return {
    snapshot: () => ({ selected, providers: provider === null ? [] : [{ id: 'local', ...ready }] }),
    resolve:
      resolve ??
      (() => {
        throw new Error('读数测试不该走到合成')
      }),
    synthesize: async function* () {
      yield new Uint8Array()
    },
  }
}

function requestOf(text = '甲乙'): SynthesisRequest {
  return { engineId: HOST_TTS_SERVICE_ID, text, rate: 1 }
}

function errorOf(run: () => unknown): TtsSynthesisError {
  try {
    run()
  } catch (e) {
    expect(e).toBeInstanceOf(TtsSynthesisError)
    return e as TtsSynthesisError
  }
  throw new Error('这一次读数应当具名失败')
}

/** 未就绪的理由走健康读数（清单读它），合成失败的理由走 plan 抛错（起播读它）——两处必须是同一句话。 */
function reasonOf(engine: SpeechEngine): string {
  const health = engine.health
  expect(health?.state).toBe('not-ready')
  const fromPlan = errorOf(() => engine.plan(requestOf(), 8 * 1024 * 1024)).message
  if (health?.state === 'not-ready' && health.reason !== undefined) expect(fromPlan).toContain(health.reason)
  return fromPlan
}

describe('读宿主语音服务', () => {
  it('服务缺席 → health absent，合成按 TTS_ENGINE_MISSING 具名失败（不冒充「未就绪」）', () => {
    const engine = readSpeechEngine(() => undefined)
    expect(engine.health).toEqual({ state: 'absent' })
    const missing = errorOf(() => engine.plan(requestOf(), 1024))
    expect(missing.code).toBe('TTS_ENGINE_MISSING')
    expect(missing.message).toContain('朗读服务缺席')
  })

  it('未选定供应商 → 未就绪，理由点名选的 id', () => {
    expect(reasonOf(readSpeechEngine(() => hostOf(null)))).toContain('宿主未选定可用的语音供应商：local')
  })

  it('供应商需登录 → 未就绪，理由带服务方原因码与修法', () => {
    const reason = reasonOf(
      readSpeechEngine(() => hostOf({ availability: { phase: 'unavailable', reason: 'sign-in-required' } })),
    )
    expect(reason).toContain('sign-in-required')
    expect(reason).toContain('登录')
  })

  it('供应商配置失败 → 未就绪，理由带宿主诊断原文（不折成一句「未就绪」）', () => {
    const reason = reasonOf(
      readSpeechEngine(() => hostOf({ availability: { phase: 'failed', message: 'api key 无效' } })),
    )
    expect(reason).toContain('api key 无效')
  })

  it('音频格式不支持 → 理由点名 enc 与 pcm-s16le（拼接只认这一档）', () => {
    const reason = reasonOf(readSpeechEngine(() => hostOf({ audio: { encoding: 'mp3', sampleRate: 24_000 } })))
    expect(reason).toContain('mp3')
    expect(reason).toContain('pcm-s16le')
  })

  it('没有字数上限 → 理由点名缺的是哪一格', () => {
    expect(reasonOf(readSpeechEngine(() => hostOf({ maxCharacters: 0 })))).toContain('单次字数上限')
  })

  it('就绪 → 引擎身份用宿主服务的保留 id，作用域带供应商', () => {
    const engine = readSpeechEngine(() => hostOf({}))
    expect(engine.health).toEqual({ state: 'ready' })
    expect(engine.source.id).toBe(HOST_TTS_SERVICE_ID)
    expect(engine.source.kind).toBe('service')
    expect(engine.scope).toContain('local')
    expect(engine.source.voices?.map((voice) => voice.id)).toEqual(['甲'])
  })

  it('目录外的音色退回供应商缺省：宿主 `resolve` 不因旧存档音色抛错', () => {
    const seen: (string | undefined)[] = []
    const engine = readSpeechEngine(() =>
      hostOf({ voices: ['甲', '乙'] }, 'local', (request) => {
        seen.push((request as { voice?: string }).voice)
        return { provider: { info: { id: 'local' } } }
      }),
    )
    void engine.plan({ ...requestOf(), voice: '已下架的音色' }, 8 * 1024 * 1024)
    expect(seen).toEqual(['甲'])
  })

  it('计划期宿主读失败包成 TTS_ENGINE_UNAVAILABLE（503 而不是 500）：可选服务的读数失败不冒充服务端故障', () => {
    const engine = readSpeechEngine(() =>
      hostOf({}, 'local', () => {
        throw new Error('provider 已注销')
      }),
    )
    const failure = errorOf(() => engine.plan(requestOf(), 8 * 1024 * 1024))
    expect(failure.code).toBe('TTS_ENGINE_UNAVAILABLE')
    expect(failure.message).toContain('provider 已注销')
  })

  it('宿主 deepseek-tts 与 xiaomi-mimo-tts-breeze 命中预置语种与画像，不误判 ASCII 降为 T0', () => {
    const deepseek = readSpeechEngine(() => ({
      snapshot: () => ({
        selected: 'deepseek-tts',
        providers: [
          {
            id: 'deepseek-tts',
            availability: { phase: 'ready' },
            audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
            maxCharacters: 200,
            voices: ['stella', 'tide'],
            voice: 'stella',
          },
        ],
      }),
      resolve: () => {
        throw new Error('不应进入合成')
      },
      synthesize: async function* () {
        yield new Uint8Array()
      },
    }))
    expect(deepseek.source.profile?.tier).toBe('T1')
    expect(deepseek.source.profile?.voiceCountSameLang).toBe(2)
    expect(deepseek.castingVoices?.every((v) => v.presetLanguage === 'zh' && v.features !== undefined)).toBe(true)

    const breeze = readSpeechEngine(() => ({
      snapshot: () => ({
        selected: 'xiaomi-mimo-tts-breeze',
        providers: [
          {
            id: 'xiaomi-mimo-tts-breeze',
            availability: { phase: 'ready' },
            audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
            maxCharacters: 200,
            voices: ['voc_rh6e8hdbraz6', 'voc_reys5un5t4ed'],
            voice: 'voc_rh6e8hdbraz6',
          },
        ],
      }),
      resolve: () => {
        throw new Error('不应进入合成')
      },
      synthesize: async function* () {
        yield new Uint8Array()
      },
    }))
    expect(breeze.source.profile?.tier).toBe('T1')
    expect(breeze.castingVoices?.every((v) => v.features !== undefined)).toBe(true)

    const nonPresetOwner = readSpeechEngine(() => hostOf({ voices: ['stella', 'tide'], voice: 'stella' }, 'local'))
    expect(nonPresetOwner.source.profile?.tier).toBe('T0')
    expect(nonPresetOwner.castingVoices?.every((v) => v.features === undefined)).toBe(true)
  })

  it('health.reason 只传原始原因码或短诊断，不含整句中文包装', () => {
    const engine = readSpeechEngine(() =>
      hostOf({ availability: { phase: 'unavailable', reason: 'sign-in-required' } }),
    )
    expect(engine.health).toEqual({ state: 'not-ready', reason: 'sign-in-required' })
  })

  it('调用方以非 Error 原因取消时，readSpeechEngine 与 produce 统一归一成 Error 抛出', async () => {
    const ctrl = new AbortController()
    ctrl.abort('cancelled')
    let readCaught: unknown
    try {
      readSpeechEngine(() => hostOf({}), ctrl.signal)
    } catch (e) {
      readCaught = e
    }
    expect(readCaught).toBeInstanceOf(Error)
    expect((readCaught as Error).message).toBe('cancelled')

    const readyEngine = readSpeechEngine(() => hostOf({}, 'local', () => ({ provider: { info: { id: 'local' } } })))
    const plan = await readyEngine.plan(requestOf(), 8 * 1024 * 1024)
    const runCtrl = new AbortController()
    runCtrl.abort('stopped-midway')
    let produceCaught: unknown
    try {
      await plan.produce(runCtrl.signal)
    } catch (e) {
      produceCaught = e
    }
    expect(produceCaught).toBeInstanceOf(Error)
    expect((produceCaught as Error).message).toBe('stopped-midway')
  })

  it('合成抛 SpeechSynthesisError（含 Voice Studio 通用文案）：按 code 映射并保留原始错误码', async () => {
    for (const [failureCode, expectedCode] of [
      ['sign-in-required', 'TTS_ENGINE_UNAVAILABLE'],
      ['api-key-invalid', 'TTS_ENGINE_UNAVAILABLE'],
      ['quota-exceeded', 'TTS_ENGINE_UNAVAILABLE'],
      ['service-unavailable', 'TTS_ENGINE_UNAVAILABLE'],
      ['rate-limited', 'TTS_UPSTREAM'],
      ['timeout', 'TTS_UPSTREAM'],
      ['text-rejected', 'TTS_UPSTREAM'],
      ['service-error', 'TTS_UPSTREAM'],
    ] as const) {
      const engine = readSpeechEngine(() => ({
        snapshot: () => ({
          selected: 'local',
          providers: [
            {
              id: 'local',
              availability: { phase: 'ready' },
              audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
              maxCharacters: 8,
              voices: ['甲'],
              voice: '甲',
            },
          ],
        }),
        resolve: () => ({ provider: { info: { id: 'local' } } }),
        synthesize: async function* () {
          yield* []
          throw Object.assign(new Error('Voice Studio speech synthesis failed.'), { code: failureCode })
        },
      }))
      const plan = await engine.plan(requestOf(), 8 * 1024 * 1024)
      let caught: unknown
      try {
        await plan.produce(new AbortController().signal)
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(TtsSynthesisError)
      const err = caught as TtsSynthesisError
      expect(err.code, failureCode).toBe(expectedCode)
      expect(err.message, failureCode).toContain(failureCode)
    }
  })

  it('readSpeechEngine 抛空消息 Error 时，health 省略空的 reason 字段', () => {
    const engine = readSpeechEngine(() => {
      throw new Error('')
    })
    expect(engine.health).toEqual({ state: 'not-ready' })
  })
})
