import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import type {
  SpeechCapabilities,
  SpeechProviderCapabilities,
  SpeechProviderId,
  SpeechRequest,
  SpeechSynthesisService,
} from 'dsh-xiaomi-tts/host-api'
import type { Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { TtsAudioCache } from '@dsh-novel/server/services/tts/tts-cache.js'
import { TtsEngineRegistry } from '@dsh-novel/server/services/tts/tts-engines.js'
import { TtsService } from '@dsh-novel/server/services/tts/tts.js'
import { SERVICE_SYNTHESIS_TIMEOUT_MS, SpeechConfigurationChanged } from '@dsh-novel/server/services/tts/tts-cancel.js'
import { CordisSpeechEngine, cordisCacheIdentity } from '@dsh-novel/server/services/tts/tts-cordis.js'
import type { SpeechEngine } from '@dsh-novel/server/services/tts/speech-registry.js'
import { TtsSynthesisError } from '@dsh-novel/server/services/http/errors.js'
import { setLogSink } from '@dsh-novel/server/services/http/log.js'
import { must, pick } from '../../../support/fixture.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'

/**
 * cordis `speechSynthesis` 源：宿主语音服务的私有契约 → 插件归一形状，再经
 * TtsService 的 cordis 分流落到缓存与源清单。
 *
 * 服务替身只实现被消费的几面（`capabilities` / `synthesize`，外加用例显式给的
 * `currentProvider`），其余成员一律「不应被调用」：谁能碰服务、碰哪一面，由这里钉住。
 * 类型只经 type-only import 从服务包的 host-api 进测试与适配器——运行时连那个包都不需要
 * 存在（包名见 `package.json`，来历见 `README.md`）。
 */

const AUDIO = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00])
const VOICES = [
  { id: 'female_0033_b', name: '知性女声' },
  { id: 'male_0004_a', name: '沉稳男声' },
]
const CORDIS_ENGINE_ID = 'cordis:speechSynthesis'

function engineOf(svc: SpeechSynthesisService): SpeechEngine {
  return new CordisSpeechEngine((name) => (name === 'speechSynthesis' ? svc : undefined)).resolve()
}

/** 测试侧薄壳：直接走新的一跳 SpeechEngine 计划/产出面，保持旧用例的断言形状（映射逻辑不在测试里复制）。 */
function normalizeSpeechSynthesis(svc: SpeechSynthesisService) {
  const engine = engineOf(svc)
  return {
    ready: engine.health?.state === 'ready',
    ...(engine.health?.state === 'not-ready' && engine.health.reason !== undefined
      ? { unavailableReason: engine.health.reason }
      : {}),
    voices: engine.source.voices,
    profile: engine.source.profile,
    scope: engine.scope,
    async synthesize(
      req: {
        text: string
        voice?: string
        rate?: number
        instruction?: string
        voiceDesignPrompt?: string
        format?: 'wav' | 'mp3'
      },
      opts?: { signal?: AbortSignal },
    ): Promise<{ data: Buffer; contentType?: string; appliedRate: number }> {
      const plan = await engine.plan(
        { engineId: CORDIS_ENGINE_ID, rate: 1, ...req },
        Number.MAX_SAFE_INTEGER,
        opts?.signal,
      )
      const out = await plan.produce(opts?.signal)
      return { data: out.bytes, contentType: out.mediaType, appliedRate: out.appliedRate }
    },
  }
}

/** 一家供应商的能力声明：模型能力位（`voiceRate`）按用例给，音色表按需，就绪态按用例改。 */
function providerCapabilities(opts: {
  id: SpeechProviderId
  model: string
  voiceRate: boolean
  voices?: { id: string; name: string }[]
  ready?: boolean
  configured?: boolean
  unavailableReason?: string
}): SpeechProviderCapabilities {
  return {
    id: opts.id,
    configured: opts.configured ?? true,
    ready: opts.ready ?? true,
    ...(opts.unavailableReason === undefined ? {} : { unavailableReason: opts.unavailableReason }),
    selectedModel: opts.model,
    selectedVoice: opts.voices?.[0]?.id ?? '',
    maxTextLength: 1000,
    models: [
      {
        id: opts.model,
        voices: opts.voices ?? [],
        customVoice: false,
        voiceDesign: false,
        speechInstruction: true,
        audioTags: false,
        voiceRate: opts.voiceRate,
        streaming: true,
        duplex: false,
      },
    ],
  }
}

/** capabilities 的当前有效供应商 + 所选模型（音色表按这一格取）：小米没有 voiceRate 参数。 */
function capabilitiesWith(voices: { id: string; name: string }[]): SpeechCapabilities {
  return {
    provider: 'xiaomi',
    formats: ['wav', 'mp3'],
    providers: [providerCapabilities({ id: 'xiaomi', model: 'mimo-v2', voiceRate: false, voices })],
  }
}

/** 豆包风格：当前供应商的所选模型声明支持 voiceRate（宿主契约值域 0.5–2）。 */
function doubaoCapabilities(): SpeechCapabilities {
  return {
    provider: 'doubao',
    formats: ['wav', 'mp3'],
    providers: [providerCapabilities({ id: 'doubao', model: 'doubao-tts', voiceRate: true, voices: VOICES })],
  }
}

/** 外部接管：`capabilities().provider` 仍是内置（豆包，模型声明支持 voiceRate），但
 *  `currentProvider()` 指向 `external:*`——有效供应商是外部提供方，宿主对它一律拒 voiceRate。 */
function externalTakeoverCapabilities(): SpeechCapabilities {
  return {
    provider: 'doubao',
    formats: ['wav', 'mp3'],
    providers: [
      providerCapabilities({ id: 'doubao', model: 'doubao-tts', voiceRate: true, voices: VOICES }),
      providerCapabilities({ id: 'external:test', model: 'external-model', voiceRate: false }),
    ],
  }
}

interface SpeechMock {
  service: SpeechSynthesisService
  requests: SpeechRequest[]
}

/** 宿主服务替身：只留 capabilities / synthesize，其余成员被调用即响亮失败。
 *  `currentProvider` 是宿主契约里的**可选**方法：只在用例显式提供时存在，未提供时就是 undefined
 *  （不改成必有的抛错桩——适配器要真的兼容「旧宿主没有这个方法」这条来路）。 */
function mockSpeechService(
  opts: { capabilities?: SpeechCapabilities; currentProvider?: () => SpeechProviderId } = {},
): SpeechMock {
  const requests: SpeechRequest[] = []
  const unused = (): never => {
    throw new Error('测试替身：该方法不应被调用')
  }
  const service: SpeechSynthesisService = {
    registerProvider: unused,
    engineState: unused,
    subscribeEngine: unused,
    configureProvider: unused,
    resolveProvider: unused,
    prepareSynthesis: unused,
    streamPcm: unused,
    capabilities: () => opts.capabilities ?? capabilitiesWith(VOICES),
    synthesize: async (request) => {
      requests.push(request)
      return {
        data: AUDIO,
        text: request.text,
        provider: 'xiaomi',
        format: 'wav',
        contentType: 'audio/wav',
      }
    },
    ...(opts.currentProvider === undefined ? {} : { currentProvider: opts.currentProvider }),
    exportAudio: unused,
    registerDelivery: unused,
    hasDelivery: unused,
    setDeliveryEnabled: unused,
    isAutomaticDeliveryEnabled: unused,
    setAutomaticDeliveryEnabled: unused,
    deliver: unused,
  }
  // 旧版服务没有快照接口。
  Reflect.deleteProperty(service, 'prepareSynthesis')
  return { service, requests }
}

/** cordis 源不走 HTTP：fetcher 一旦被碰即失败（合成支走 getter，不是出站请求）。 */
async function serviceWith(readSpeech: () => SpeechSynthesisService | undefined): Promise<TtsService> {
  const dir = await makeTempDir('novel-tts-cordis-')
  const engines = trackService(await TtsEngineRegistry.load(dir))
  const fetcher: Fetcher = {
    fetchPage: async () => {
      throw new Error('cordis 源不应发出站请求')
    },
  }
  return new TtsService({
    // 与 reading.ts 的 create 同形：缓存实例在装配处注入（cordis 支不走出站请求，缓存照常）
    cache: new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000),
    engines,
    fetcher,
    jsTimeoutMs: 2_000,
    readService: (name) => (name === 'speechSynthesis' ? readSpeech() : undefined),
  })
}

async function rejectionOf(fn: () => Promise<unknown>): Promise<TtsSynthesisError> {
  try {
    await fn()
  } catch (e) {
    if (e instanceof TtsSynthesisError) return e
    throw e
  }
  throw new Error('预期抛 TtsSynthesisError，实际成功返回')
}

/** 请求里除取消位之外的那几格，显式投影：`signal` 每次现造且只问「在不在」，混进
 *  `toStrictEqual` 会逼着用例写 `expect.any`（那会带上 `any` 类型，把断言变成不设防的）。
 *  字段缺席与 `undefined` 是两回事，投影也照这个口径只收在场的那几格。 */
function spokenOf(request: SpeechRequest): {
  text: string
  voice?: string
  voiceRate?: number
  speechInstruction?: string
} {
  return {
    text: request.text,
    ...(request.voice === undefined ? {} : { voice: request.voice }),
    ...(request.voiceRate === undefined ? {} : { voiceRate: request.voiceRate }),
    ...(request.speechInstruction === undefined ? {} : { speechInstruction: request.speechInstruction }),
  }
}

/** 每一发都带了取消位（适配器的不变式：合成必须可被调用方中止）。 */
function expectAllCancellable(requests: readonly SpeechRequest[]): void {
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every((request) => request.signal instanceof AbortSignal)).toBe(true)
}

describe('normalizeSpeechSynthesis：host-api 契约 → 插件归一形状', () => {
  it('当前有效模型不支持 voiceRate（小米）：rate 不落成请求字段；text / voice 照映射，未给的字段不传', async () => {
    const mock = mockSpeechService()
    const normalized = normalizeSpeechSynthesis(mock.service)

    const out = await normalized.synthesize({ text: '你好，世界', voice: 'female_0033_b', rate: 1.2 })
    expect(out.data).toBe(AUDIO)
    expect(out.contentType).toBe('audio/wav')
    // 缺能力位时整个 voiceRate 字段缺席（不是发 1）；toStrictEqual 顺带钉住「一个字段都不许多」
    expect(mock.requests.map(spokenOf)).toStrictEqual([{ text: '你好，世界', voice: 'female_0033_b' }])
    expectAllCancellable(mock.requests)

    await normalized.synthesize({ text: '只有正文' })
    // 缺席的可选字段不落成 `voice: undefined`——host-api 的 exactOptional 口径同样只认缺席
    expect(spokenOf(pick(mock.requests, 1))).toStrictEqual({ text: '只有正文' })
  })

  it('当前有效模型支持 voiceRate（豆包风格）：按宿主契约 0.5–2 夹取，1.2 原样', async () => {
    const mock = mockSpeechService({ capabilities: doubaoCapabilities() })
    const normalized = normalizeSpeechSynthesis(mock.service)

    await normalized.synthesize({ text: '太快', rate: 2.5 })
    await normalized.synthesize({ text: '太慢', rate: 0.3 })
    await normalized.synthesize({ text: '原样', rate: 1.2 })
    expect(mock.requests.map(spokenOf)).toStrictEqual([
      { text: '太快', voiceRate: 2 },
      { text: '太慢', voiceRate: 0.5 },
      { text: '原样', voiceRate: 1.2 },
    ])
    expectAllCancellable(mock.requests)
  })

  it('外部接管（currentProvider 优先于 capabilities().provider）：voiceRate 整字段缺席', async () => {
    const mock = mockSpeechService({
      capabilities: externalTakeoverCapabilities(),
      currentProvider: () => 'external:test',
    })
    const normalized = normalizeSpeechSynthesis(mock.service)

    // capabilities().provider 是豆包（模型声明支持），但有效供应商被外部接管：契约一律拒 voiceRate
    await normalized.synthesize({ text: '接管', rate: 1.5 })
    expect(mock.requests.map(spokenOf)).toStrictEqual([{ text: '接管' }])
    expectAllCancellable(mock.requests)
  })

  it('能力位读不出：有效供应商不在清单 → 未就绪具名失败且不发上游；所选模型不在清单 → 按不支持处理，字段缺席', async () => {
    const missingProvider = mockSpeechService({
      capabilities: { ...doubaoCapabilities(), provider: 'breeze' },
    })
    const missingEngine = normalizeSpeechSynthesis(missingProvider.service)
    expect(missingEngine.ready).toBe(false)
    await expect(missingEngine.synthesize({ text: '缺供应商', rate: 1.2 })).rejects.toMatchObject({
      code: 'TTS_ENGINE_UNAVAILABLE',
    })
    expect(missingProvider.requests).toHaveLength(0)

    const orphanModel = doubaoCapabilities()
    const missingModel = mockSpeechService({
      capabilities: {
        ...orphanModel,
        providers: orphanModel.providers.map((p) => ({ ...p, selectedModel: 'not-listed' })),
      },
    })
    await normalizeSpeechSynthesis(missingModel.service).synthesize({ text: '缺模型', rate: 1.2 })
    expect(missingModel.requests.map(spokenOf)).toStrictEqual([{ text: '缺模型' }])
    expectAllCancellable(missingModel.requests)
  })

  it('capabilities 的音色表进 voices；所选模型没有音色 → 缺席（UI 不渲染音色行）', () => {
    const mock = mockSpeechService()
    expect(normalizeSpeechSynthesis(mock.service).voices).toStrictEqual(VOICES)

    const bare = mockSpeechService({ capabilities: capabilitiesWith([]) })
    expect(normalizeSpeechSynthesis(bare.service).voices).toBeUndefined()
  })

  it('调用方取消随请求进宿主服务：中止后不再为没人听的段付上游钱，拒绝的是取消理由不是上游失败', async () => {
    // 不配合的服务（认不认 signal 都不在我们的控制里）也必须被取消落定：这一发永不 settle，
    // 只有取消那条腿能把它收掉——收掉的理由是调用方给的，不是我们编的。
    let seen: SpeechRequest | undefined
    const slow: SpeechSynthesisService = {
      ...mockSpeechService().service,
      synthesize: (request) => {
        seen = request
        return new Promise<never>(() => {})
      },
    }
    const reason = new Error('这一段不要了')
    const caller = new AbortController()

    const pending = normalizeSpeechSynthesis(slow).synthesize(
      { text: '取消的一段', rate: 1 },
      { signal: caller.signal },
    )
    await vi.waitFor(() => expect(seen, '请求应已交给服务').toBeDefined())
    expect(seen?.signal?.aborted, '发出时还不该中止').toBe(false)

    caller.abort(reason)
    expect(seen?.signal?.aborted, '取消要落到递给服务的那只信号上').toBe(true)
    await expect(pending).rejects.toBe(reason)
  })

  it('已取消的调用一个字节都不发：服务一次都不被碰（与出站请求同一条纪律）', async () => {
    const mock = mockSpeechService()
    const reason = new Error('出发前就废了')
    const caller = new AbortController()
    caller.abort(reason)

    await expect(
      normalizeSpeechSynthesis(mock.service).synthesize({ text: '不会发生的合成' }, { signal: caller.signal }),
    ).rejects.toBe(reason)
    expect(mock.requests, '取消了还发等于说谎').toHaveLength(0)
  })

  it('宿主服务永不落定：到死线按 TTS_UPSTREAM 拒绝，并把这一发的取消位一起落下去', async () => {
    vi.useFakeTimers()
    try {
      // 卡住的服务：synthesize 交出永不落定的 promise（HTTP 支有 fetcher 的请求超时，这里没有）
      let stuckSignal: AbortSignal | undefined
      const stuck: SpeechSynthesisService = {
        ...mockSpeechService().service,
        synthesize: (request) => {
          stuckSignal = request.signal
          return new Promise<never>(() => {})
        },
      }
      const pending = normalizeSpeechSynthesis(stuck).synthesize({ text: '卡住的一段', rate: 1 })
      let state = 'pending'
      void pending.then(
        () => {
          state = 'resolved'
        },
        () => {
          state = 'rejected'
        },
      )

      await vi.advanceTimersByTimeAsync(SERVICE_SYNTHESIS_TIMEOUT_MS - 1)
      expect(state, '死线之前不该落定').toBe('pending')
      expect(stuckSignal?.aborted, '死线之前不该中止服务那一侧').toBe(false)

      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).rejects.toMatchObject({
        name: 'TtsSynthesisError',
        code: 'TTS_UPSTREAM',
      })
      await expect(pending).rejects.toThrow(String(SERVICE_SYNTHESIS_TIMEOUT_MS))
      // 本地死线之外还要把取消递到服务手里：否则我们只是不等了，上游照样把整段念完并计费
      expect(stuckSignal?.aborted, '死线到点要连带中止服务那一侧').toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('cordis 源经 TtsService：源清单与合成分流', () => {
  it('有效供应商未就绪（没配密钥）：清单不列这一行，健康读数点名原因，合成按具名不可用失败', async () => {
    const caps: SpeechCapabilities = {
      provider: 'xiaomi',
      formats: ['wav', 'mp3'],
      providers: [
        providerCapabilities({
          id: 'xiaomi',
          model: 'mimo-v2',
          voiceRate: false,
          voices: VOICES,
          configured: false,
          ready: false,
          unavailableReason: 'api-key-not-configured',
        }),
      ],
    }
    const mock = mockSpeechService({ capabilities: caps })
    const svc = await serviceWith(() => mock.service)

    expect(
      (await svc.sourcesView()).sources.some((s) => s.kind === 'cordis'),
      '清单承诺只列此刻可用的源',
    ).toBe(false)
    expect((await svc.sourcesView()).hostSpeech).toEqual({
      state: 'not-ready',
      reason: 'api-key-not-configured',
    })

    const err = await rejectionOf(() => svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '一段', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_UNAVAILABLE')
    expect(err.message, '原因码要跟着进消息，读的人才有的放矢').toContain('api-key-not-configured')
    expect(mock.requests, '未就绪不该先把请求打到服务').toHaveLength(0)
  })

  it('能力清单里读不出有效供应商 → 按不可用处理（缺读不是可用），但不编一个原因码', async () => {
    const caps: SpeechCapabilities = { provider: 'xiaomi', formats: ['wav'], providers: [] }
    const svc = await serviceWith(() => mockSpeechService({ capabilities: caps }).service)
    expect((await svc.sourcesView()).hostSpeech).toEqual({ state: 'not-ready' })
    const err = await rejectionOf(() => svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '一段', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_UNAVAILABLE')
  })

  it('就绪报 ready、服务不在场报 absent：两件事不折叠成同一个读数', async () => {
    const live = await serviceWith(() => mockSpeechService().service)
    expect((await live.sourcesView()).hostSpeech).toEqual({ state: 'ready' })
    expect((await live.sourcesView()).sources.some((s) => s.kind === 'cordis')).toBe(true)

    const none = await serviceWith(() => undefined)
    expect((await none.sourcesView()).hostSpeech).toEqual({ state: 'absent' })
  })

  it('getter 返 undefined → sourcesView() 无 cordis 行，cordis 合成抛 TTS_ENGINE_MISSING', async () => {
    const svc = await serviceWith(() => undefined)

    expect((await svc.sourcesView()).sources.some((s) => s.kind === 'cordis')).toBe(false)
    const err = await rejectionOf(() => svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '未缓存的一段', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_MISSING')
  })

  it('服务读数抛错：只除名 cordis，内置 / 浏览器源仍在；在场读不出按未就绪报，不冒充没装', async () => {
    const warnings: string[] = []
    setLogSink({
      info: () => undefined,
      warn: (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '))
      },
      error: () => undefined,
    })
    try {
      const svc = await serviceWith(() => {
        throw new Error('capabilities boom')
      })
      expect(
        (await svc.sourcesView()).sources.map((s) => s.kind),
        '一个可选服务失败不拖垮其余源',
      ).toEqual(['builtin', 'browser'])
      // 「装了但读不出」与「没装」是两个主语：折叠成一个空会让用户去重装插件（ADR-0083）
      expect((await svc.sourcesView()).hostSpeech, '在场读不出 = 未就绪，不是缺席').toEqual({
        state: 'not-ready',
      })
      const err = await rejectionOf(() =>
        svc.synthesize({
          engineId: CORDIS_ENGINE_ID,
          text: '服务读不出的一段',
          rate: 1,
        }),
      )
      expect(err.code, '不是「引擎不存在」（那是 400），是此刻不可用').toBe('TTS_ENGINE_UNAVAILABLE')
      expect(
        warnings.some((line) => line.includes('宿主朗读服务读数失败')),
        '失败要留痕，不静默',
      ).toBe(true)
    } finally {
      setLogSink(console)
    }
  })

  it('getter 在场 → 源行带适配后的音色表；合成按映射后的请求走服务并落缓存', async () => {
    const mock = mockSpeechService()
    const svc = await serviceWith(() => mock.service)

    expect(
      must(
        (await svc.sourcesView()).sources.find((s) => s.kind === 'cordis'),
        'cordis 源',
      ),
    ).toStrictEqual({
      id: CORDIS_ENGINE_ID,
      kind: 'cordis',
      voices: VOICES,
      // 两个中文音色 + 模型声明 speechInstruction → T2 / free（分档随音色表同一份 capabilities 快照）
      profile: {
        tier: 'T2',
        voiceCountSameLang: 2,
        instructionKind: 'free',
        hasAudioTags: false,
        hasServerRate: false,
        hasVoiceDesign: false,
        profileFingerprint: '2030e5f0138cfcb4',
      },
    })

    const receipt = await svc.synthesize({
      engineId: CORDIS_ENGINE_ID,
      text: '第一段',
      rate: 1.2,
      voice: 'female_0033_b',
    })
    expect(receipt.key).toMatch(/^[0-9a-f]{32}$/)
    expect(mock.requests.map(spokenOf)).toStrictEqual([{ text: '第一段', voice: 'female_0033_b' }])
    expectAllCancellable(mock.requests)
  })

  it('回执报出播放端要补的倍率：服务端念到它的上限，剩下的归播放端', async () => {
    const mock = mockSpeechService({ capabilities: doubaoCapabilities() })
    const svc = await serviceWith(() => mock.service)

    // 宿主只收 0.5–2：用户要的 3.0 里服务端负责 2.0，播放端补 1.5（旧行为是悄悄停在 2.0）
    const fast = await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '超出夹取的一段', rate: 3 })
    expect(pick(mock.requests, 0).voiceRate).toBe(2)
    expect(fast.playbackRate).toBeCloseTo(1.5)

    const within = await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '范围内的一段', rate: 1.4 })
    expect(pick(mock.requests, 1).voiceRate).toBe(1.4)
    expect(within.playbackRate, '服务端全做到了就不许再补').toBe(1)
  })

  it('服务端没有语速参数（小米 / 外部接管）：整段语速由播放端补', async () => {
    const mock = mockSpeechService()
    const svc = await serviceWith(() => mock.service)

    const slow = await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '慢一点', rate: 0.8 })
    expect(pick(mock.requests, 0).voiceRate, '不支持时整字段缺席').toBeUndefined()
    expect(slow.playbackRate).toBeCloseTo(0.8)

    const plain = await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '原速', rate: 1 })
    expect(plain.playbackRate, '原速必须恰好是 1，不是 0.9999').toBe(1)
  })

  it('同模型切默认音色换键，忽略的语速复用音频，快照不含正文', async () => {
    const mock = mockSpeechService()
    let fingerprint = 'a'
    mock.service.prepareSynthesis = (options) => {
      expect(options).toEqual({})
      return { provider: 'xiaomi', format: 'wav', engineRevision: 1, configFingerprint: fingerprint }
    }
    const svc = await serviceWith(() => mock.service)
    const req = { engineId: CORDIS_ENGINE_ID, text: '快照', rate: 1 }
    const first = await svc.synthesize(req)
    expect(await svc.synthesize({ ...req, rate: 1.5 })).toMatchObject({ key: first.key, playbackRate: 1.5 })
    fingerprint = 'b'
    expect((await svc.synthesize(req)).key).not.toBe(first.key)
    expect(mock.requests.map((r) => r.expectedConfigFingerprint)).toEqual(['a', 'b'])
  })

  it('配置冲突重新取快照，保留角色参数并只写新键', async () => {
    const mock = mockSpeechService()
    let fingerprint = 'old'
    mock.service.prepareSynthesis = () => ({
      provider: 'xiaomi',
      format: 'wav',
      engineRevision: 1,
      configFingerprint: fingerprint,
    })
    const synth = mock.service.synthesize.bind(mock.service)
    mock.service.synthesize = async (req) => {
      if (fingerprint === 'old') {
        fingerprint = 'new'
        throw Object.assign(new Error('voice changed'), { code: 'speech-engine-changed', status: 409 })
      }
      return synth(req)
    }
    const svc = await serviceWith(() => mock.service)
    const req = { engineId: CORDIS_ENGINE_ID, text: '换声', rate: 1, voice: 'female_0033_b', speakerId: 'role' }
    const result = await svc.synthesize(req)
    expect(await svc.synthesize(req)).toEqual(result)
    expect(mock.requests).toMatchObject([{ voice: 'female_0033_b', expectedConfigFingerprint: 'new' }])
  })

  it('外部供应商同指纹只在同实例复用，卸载后可续播最近缓存', async () => {
    function external() {
      const mock = mockSpeechService({
        capabilities: externalTakeoverCapabilities(),
        currentProvider: () => 'external:test',
      })
      mock.service.prepareSynthesis = () => ({
        provider: 'external:test',
        format: 'wav',
        engineRevision: 1,
        configFingerprint: 'same',
      })
      return mock.service
    }
    let live: SpeechSynthesisService | undefined = external()
    const svc = await serviceWith(() => live)
    const req = { engineId: CORDIS_ENGINE_ID, text: '重载', rate: 1 }
    const first = await svc.synthesize(req)
    expect(await svc.synthesize(req)).toEqual(first)
    live = external()
    const second = await svc.synthesize(req)
    expect(second.key).not.toEqual(first.key)
    live = undefined
    expect(await svc.synthesize(req)).toEqual(second)
  })

  it('连续配置冲突最多重试一次，不触发旁白兜底', async () => {
    const mock = mockSpeechService()
    mock.service.prepareSynthesis = () => ({
      provider: 'xiaomi',
      format: 'wav',
      engineRevision: 1,
      configFingerprint: 'stale',
    })
    mock.service.synthesize = async (req) => {
      mock.requests.push(req)
      throw Object.assign(new Error('voice changed'), { code: 'speech-engine-changed', status: 409 })
    }
    const svc = await serviceWith(() => mock.service)
    const req = { engineId: CORDIS_ENGINE_ID, text: '重试', rate: 1, voice: 'female_0033_b', speakerId: 'role' }
    expect((await rejectionOf(() => svc.synthesize(req))).code).toBe('TTS_ENGINE_UNAVAILABLE')
    expect(mock.requests.map((r) => r.voice)).toEqual(['female_0033_b', 'female_0033_b'])
  })

  it('目录显式语言优先于汉字名，音色表保留选角特征', () => {
    const voices = [{ id: 'jp', name: '玲子', language: 'ja', gender: 'female', ageGroup: 'young' }, ...VOICES]
    const service = normalizeSpeechSynthesis(mockSpeechService({ capabilities: capabilitiesWith(voices) }).service)
    expect(service.profile?.voiceCountSameLang).toBe(2)
    expect(service.voices).toEqual(voices)
  })

  it('播放中服务卸装：源除名、下一段抛缺席；已缓存的段照常服务（缓存先于 getter）', async () => {
    const mock = mockSpeechService()
    // 与组合根同形：每次调用重查并重新归一（服务可能中途缺席）
    let live: SpeechSynthesisService | undefined = mock.service
    const svc = await serviceWith(() => live)

    const first = await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '已缓存的一段', rate: 1 })

    live = undefined
    expect((await svc.sourcesView()).sources.some((s) => s.kind === 'cordis')).toBe(false)
    const err = await rejectionOf(() => svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '另一段', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_MISSING')

    // 缓存是既定事实：服务缺席不影响已合成过的段（播放层续播的腿）
    expect(await svc.synthesize({ engineId: CORDIS_ENGINE_ID, text: '已缓存的一段', rate: 1 })).toEqual(first)
    expect(mock.requests).toHaveLength(1)
  })
})

/** 外部适配器：`capabilities.engine` 声明模型枚举指令，provider 侧仍有音色表（T2 / enum）。 */
function externalEnumCapabilities(): SpeechCapabilities {
  return {
    provider: 'external:test',
    formats: ['wav'],
    providers: [
      providerCapabilities({
        id: 'external:test',
        model: 'ext-model',
        voiceRate: false,
        voices: VOICES,
      }),
    ],
    engine: {
      provider: 'external:test',
      revision: 1,
      name: '外部适配器',
      ready: true,
      formats: ['wav'],
      maxTextLength: 1000,
      streaming: false,
      selection: { model: 'ext-model', voice: 'female_0033_b' },
      models: [
        {
          id: 'ext-model',
          name: '外部模型',
          voices: VOICES,
          instructions: [
            { id: 'angry', name: '愤怒' },
            { id: 'happy', name: '开心' },
          ],
        },
      ],
    },
  }
}

/** 模型声明「不收指令」：`instructionKind === 'none'`。 */
function noInstructionCapabilities(): SpeechCapabilities {
  const caps = capabilitiesWith(VOICES)
  return {
    ...caps,
    providers: caps.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model, speechInstruction: false })),
    })),
  }
}

describe('speechInstruction：严格按 profile.instructionKind 透传（枚举只发命中 id）', () => {
  it('free：原样透传', async () => {
    const mock = mockSpeechService()
    const normalized = normalizeSpeechSynthesis(mock.service)
    await normalized.synthesize({ text: '开心一点', instruction: '开心，语速轻快' })
    expect(spokenOf(must(mock.requests[0], '宿主请求')).speechInstruction).toBe('开心，语速轻快')
  })

  it('enum：只发 instructionEnumIds 命中的 id，枚举外文本忽略（避免外部适配器 400）', async () => {
    const mock = mockSpeechService({ capabilities: externalEnumCapabilities() })
    const normalized = normalizeSpeechSynthesis(mock.service)
    expect(normalized.profile?.instructionKind).toBe('enum')
    expect(normalized.profile?.instructionEnumIds).toEqual(['angry', 'happy'])

    await normalized.synthesize({ text: '第一段', instruction: 'angry' })
    await normalized.synthesize({ text: '第二段', instruction: '自由文本不在枚举里' })
    await normalized.synthesize({ text: '第三段', instruction: 'happy' })
    expect(mock.requests.map((r) => spokenOf(r).speechInstruction)).toEqual(['angry', undefined, 'happy'])
  })

  it('none：不传 speechInstruction（即使调用方给了自由文本）', async () => {
    const mock = mockSpeechService({ capabilities: noInstructionCapabilities() })
    const normalized = normalizeSpeechSynthesis(mock.service)
    await normalized.synthesize({ text: '不传指令', instruction: '这条不该发出' })
    expect(spokenOf(must(mock.requests[0], '宿主请求')).speechInstruction).toBeUndefined()
  })

  it('缓存身份带 instruction / model / provider：任一变化即换键（ADR-0069）', () => {
    const base = cordisCacheIdentity({ voice: 'v1', rate: 1, instruction: '开心', model: 'm1', provider: 'p1' })
    expect(base).not.toBe(cordisCacheIdentity({ voice: 'v1', rate: 1, model: 'm1', provider: 'p1' }))
    expect(base).not.toBe(
      cordisCacheIdentity({ voice: 'v1', rate: 1, instruction: '开心', model: 'm2', provider: 'p1' }),
    )
    expect(base).not.toBe(
      cordisCacheIdentity({ voice: 'v1', rate: 1, instruction: '开心', model: 'm1', provider: 'p2' }),
    )
    // 容器格式也是键的一部分：同一段文字要 WAV 与要 MP3 是两份不同字节。
    expect(base).not.toBe(
      cordisCacheIdentity({
        voice: 'v1',
        rate: 1,
        instruction: '开心',
        model: 'm1',
        provider: 'p1',
        format: 'wav',
      }),
    )
    expect(cordisCacheIdentity({ voice: 'v1', rate: 1, format: 'wav' })).not.toBe(
      cordisCacheIdentity({ voice: 'v1', rate: 1, format: 'mp3' }),
    )
    // 旧调用（无这三格）等价于 null，不制造第三种空态
    expect(cordisCacheIdentity({ voice: 'v1', rate: 1 })).toBe(
      JSON.stringify(['cordis:speechSynthesis', 'v1', 1, null, null, null]),
    )
  })

  it('源作用域带 provider / model：服务层据此算缓存身份', () => {
    const mock = mockSpeechService({ capabilities: doubaoCapabilities() })
    const normalized = normalizeSpeechSynthesis(mock.service)
    expect(normalized.scope).toBe(JSON.stringify([CORDIS_ENGINE_ID, 'doubao', 'doubao-tts']))
  })
})

/** 模型声明 VoiceDesign（`voiceDesign: true` 且没有稳定音色）：能力分档 T0，只进整章导出。 */
function voiceDesignCapabilities(): SpeechCapabilities {
  const caps = capabilitiesWith(VOICES)
  return {
    ...caps,
    providers: caps.providers.map((provider) => ({
      ...provider,
      models: provider.models.map((model) => ({ ...model, voiceDesign: true, voices: [] })),
    })),
  }
}

describe('voiceDesignPrompt：只随 VoiceDesign 画像下发（整章导出专用）', () => {
  it('hasVoiceDesign 源的提示词原样交给宿主服务', async () => {
    const mock = mockSpeechService({ capabilities: voiceDesignCapabilities() })
    const normalized = normalizeSpeechSynthesis(mock.service)
    expect(normalized.profile?.hasVoiceDesign).toBe(true)
    await normalized.synthesize({ text: '设计一个声音', voiceDesignPrompt: 'A deep male voice' })
    expect(must(mock.requests[0], '宿主请求').voiceDesignPrompt).toBe('A deep male voice')
  })

  it('非 VoiceDesign 源即使调用方递了提示词也丢掉（逐片流式保持 T0 隔离）', async () => {
    const mock = mockSpeechService()
    const normalized = normalizeSpeechSynthesis(mock.service)
    expect(normalized.profile?.hasVoiceDesign).toBe(false)
    await normalized.synthesize({ text: '不该带提示词', voiceDesignPrompt: 'A deep male voice' })
    expect(must(mock.requests[0], '宿主请求').voiceDesignPrompt).toBeUndefined()
  })

  it('缓存身份带 voiceDesignPrompt；缺席不追加字段（旧缓存键保持稳定）', () => {
    expect(cordisCacheIdentity({ voice: 'v1', rate: 1, voiceDesignPrompt: 'a' })).not.toBe(
      cordisCacheIdentity({ voice: 'v1', rate: 1, voiceDesignPrompt: 'b' }),
    )
    expect(cordisCacheIdentity({ voice: 'v1', rate: 1 })).toBe(
      JSON.stringify(['cordis:speechSynthesis', 'v1', 1, null, null, null]),
    )
  })
})

describe('跨插件类型的边界', () => {
  it('编译期：host-api 的 SpeechSynthesisService 可被一跳 SpeechEngine 适配器消费', () => {
    // 纯类型面断言：参数或返回形状漂移时 tsc 在这一行红，运行期什么也不发生
    const accepts: (svc: SpeechSynthesisService) => SpeechEngine = engineOf
    expect(typeof accepts).toBe('function')
  })

  it('适配器对 dsh-xiaomi-tts 只有 type-only import（运行时零依赖，构建期被擦除）', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../../packages/server/src/services/tts/tts-cordis.ts', import.meta.url)),
      'utf8',
    )
    const imported = staticImportsOf(source).filter((i) => i.specifier.startsWith('dsh-xiaomi-tts'))
    expect(imported).toStrictEqual([{ specifier: 'dsh-xiaomi-tts/host-api', typeOnly: true }])
  })
})

describe('effectiveVoice：非 customVoice 模型只发目录内音色（目录外旧音色退回缺省）', () => {
  it('customVoice=false 且目录非空时：目录外旧音色从 synthesize 与 prepare 剥离，目录内音色原样透传', async () => {
    const preparedVoices: Array<string | undefined> = []
    const mock = mockSpeechService()
    mock.service.prepareSynthesis = (req) => {
      preparedVoices.push(req?.voice)
      return {
        provider: 'xiaomi',
        format: 'wav',
        engineRevision: 1,
        configFingerprint: 'fp-1',
      }
    }
    const engine = engineOf(mock.service)
    const direct = normalizeSpeechSynthesis(mock.service)
    await direct.synthesize({ text: '旧书残留', voice: 'stale-other-provider-voice' })
    const plan = await engine.plan(
      { engineId: CORDIS_ENGINE_ID, rate: 1, text: '快照残留', voice: 'stale-other-provider-voice' },
      Number.MAX_SAFE_INTEGER,
      undefined,
    )
    await plan.produce(undefined)
    await direct.synthesize({ text: '命中目录', voice: 'female_0033_b' })

    expect(mock.requests.map((r) => r.voice)).toEqual([undefined, undefined, 'female_0033_b'])
    expect(preparedVoices).toEqual([undefined, undefined, 'female_0033_b'])
  })

  it('customVoice=true 时：目录外自定义音色原样透传', async () => {
    const base = capabilitiesWith(VOICES)
    const caps: SpeechCapabilities = {
      ...base,
      providers: base.providers.map((p) => ({
        ...p,
        models: p.models.map((m) => ({ ...m, customVoice: true })),
      })),
    }
    const mock = mockSpeechService({ capabilities: caps })
    const normalized = normalizeSpeechSynthesis(mock.service)
    await normalized.synthesize({ text: '自定义声线', voice: 'custom-user-voice' })
    expect(spokenOf(must(mock.requests[0], '宿主请求')).voice).toBe('custom-user-voice')
  })

  it('external:* 供应商：engine.models[].voices 非空时过滤目录外音色，为空时原样透传', async () => {
    const withCatalog = mockSpeechService({ capabilities: externalEnumCapabilities() })
    const normalizedWithCatalog = normalizeSpeechSynthesis(withCatalog.service)
    await normalizedWithCatalog.synthesize({ text: '旧音色', voice: 'stale-voice' })
    await normalizedWithCatalog.synthesize({ text: '有效音色', voice: 'male_0004_a' })
    expect(withCatalog.requests.map((r) => r.voice)).toEqual([undefined, 'male_0004_a'])

    const emptyCatalog = mockSpeechService({
      capabilities: externalTakeoverCapabilities(),
      currentProvider: () => 'external:test',
    })
    const normalizedEmpty = normalizeSpeechSynthesis(emptyCatalog.service)
    await normalizedEmpty.synthesize({ text: '无列表模型', voice: 'external-voice-id' })
    expect(spokenOf(must(emptyCatalog.requests[0], '外部请求')).voice).toBe('external-voice-id')
  })

  it('plan 与 produce 之间宿主服务卸装或换实例：produce 重查服务并具名报错或要求重规划', async () => {
    const first = mockSpeechService()
    first.service.prepareSynthesis = () => ({
      provider: 'xiaomi',
      format: 'wav',
      engineRevision: 1,
      configFingerprint: 'fp-a',
    })
    const second = mockSpeechService()
    second.service.prepareSynthesis = () => ({
      provider: 'xiaomi',
      format: 'wav',
      engineRevision: 2,
      configFingerprint: 'fp-b',
    })
    let current: SpeechSynthesisService | undefined = first.service
    const cordis = new CordisSpeechEngine((name) => (name === 'speechSynthesis' ? current : undefined))

    const planSwap = await cordis.resolve().plan({ engineId: CORDIS_ENGINE_ID, text: '换实例', rate: 1 }, 999)
    current = second.service
    await expect(planSwap.produce(undefined)).rejects.toBeInstanceOf(SpeechConfigurationChanged)
    expect(first.requests).toHaveLength(0)

    const planUnload = await cordis.resolve().plan({ engineId: CORDIS_ENGINE_ID, text: '卸装', rate: 1 }, 999)
    current = undefined
    await expect(planUnload.produce(undefined)).rejects.toMatchObject({
      name: 'TtsSynthesisError',
      code: 'TTS_ENGINE_MISSING',
    })
  })
})

/** 静态 import 的（specifier, 是否 type-only）清单：与 `eslint.config.ts` 分层门的判读法一致。 */
function staticImportsOf(source: string): { specifier: string; typeOnly: boolean }[] {
  const file = ts.createSourceFile('tts-cordis.ts', source, ts.ScriptTarget.Latest, true)
  return file.statements.filter(ts.isImportDeclaration).map((d) => ({
    specifier: ts.isStringLiteral(d.moduleSpecifier) ? d.moduleSpecifier.text : '',
    typeOnly: d.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword,
  }))
}
