import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { LegacySpeech } from '../support/fake-speech-service.js'
import { legacyReadService } from '../support/fake-speech-service.js'
import { bodies, CORDIS_TTS_ENGINE_ID, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  SourcePublic,
  SynthesisReceipt,
  TtsChapterPlan,
  TtsSourceProfile,
  TtsSourcesView,
} from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { errorOf, requestUrl, startServer, valueOf, waitImport } from '../server/api/helpers.js'

/**
 * 听书主链路（只走 `/novel-api` 路由）：导入书源 → 加架 → 章计划（正文经阅读链路取出并切成播放分片）
 * → 段合成回执 → 音频读口拿回同一份字节；失败档按「引擎缺席 / 服务未就绪 / 上游拒收」分开报。
 *
 * 宿主朗读服务在组合根注入处换成假服务（零真网络、零真计费），抓取边界同样用假 HTML 拦住；
 * 数据目录是真实临时目录，段音频缓存走生产同一份 `cache/tts`。
 */

const BASE = 'https://listen.example'
const BOOK_URL = `${BASE}/book/1/`
const TOC_HTML = '<html><body><div class="ch"><a href="/c/1.html">第一章</a></div></body></html>'
const CONTENT_HTML = [
  '<html><body><div id="content">',
  '<p>“你来了。”他怒道。</p>',
  '<p>“嗯。”我答。</p>',
  '<p>后来谁也没说话。</p>',
  '</div></body></html>',
].join('')

const rawSource = {
  bookSourceName: '听书源',
  bookSourceUrl: BASE,
  ruleTocUrl: `${BASE}/book/1/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

/** 一小段可当音频事实的字节（读口只校验「同一份字节」与响应头，不解析容器）。 */
const AUDIO = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45])

const VOICES = [
  { id: 'v-a', name: '男声' },
  { id: 'v-b', name: '女声' },
]

/** T2 画像：多角色分片 + 自由文本指令都开放（与生产「有音色表且支持指令」的服务同档）。 */
const PROFILE: TtsSourceProfile = {
  tier: 'T2',
  voiceCountSameLang: VOICES.length,
  instructionKind: 'free',
  hasAudioTags: false,
  hasServerRate: true,
  hasVoiceDesign: false,
  profileFingerprint: 'fp-listen-loop',
}

type SpeechState = 'ready' | 'not-ready' | 'absent'
let speechState: SpeechState = 'ready'

interface Spoken {
  text: string
  voice?: string
  instruction?: string
  rate?: number
}
const services = new Map<string, unknown>()
const spoken: Spoken[] = []

/** 组合根注入的归一朗读服务：每次用到时重查（与生产 `ctx.get('speechSynthesis')` 的活 getter 同形）。 */
function speechOf(): LegacySpeech | undefined {
  if (speechState === 'absent') return undefined
  return {
    ready: speechState === 'ready',
    ...(speechState === 'not-ready' ? { unavailableReason: 'provider-not-configured' } : {}),
    voices: VOICES,
    profile: PROFILE,
    provider: 'fake-provider',
    model: 'fake-model',
    synthesize: async (req) => {
      spoken.push({
        text: req.text,
        ...(req.instruction === undefined ? {} : { instruction: req.instruction }),
        ...(req.voice === undefined ? {} : { voice: req.voice }),
        ...(req.rate === undefined ? {} : { rate: req.rate }),
      })
      return { data: AUDIO, contentType: 'audio/wav', appliedRate: 1 }
    },
  }
}

let svc: ReadingService
let base = ''
let close: () => Promise<void>
let sourceId = ''
let bookKey = ''
let chapterText = ''

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

async function synthesizeOf(input: {
  engineId: string
  text: string
  rate: number
  voice?: string
  instruction?: string
  format?: 'wav'
}): Promise<Response> {
  return api(ROUTES.ttsSynthesize.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bodies.ttsSynthesize(input)),
  })
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-listen-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL) => {
        const url = requestUrl(input)
        if (url.includes('/book/1/')) {
          return new Response(TOC_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.includes('/c/1.html')) {
          return new Response(CONTENT_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        return new Response('', { status: 404 })
      },
      tts: { readService: legacyReadService(speechOf, (name) => services.get(name)) },
    }),
  )
  ;({ base, close } = await startServer(svc))

  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.import([{ name: 'listen.json', text: JSON.stringify(rawSource) }])),
    }),
  )
  expect(await waitImport(api, started.jobId)).toMatchObject({
    kind: 'import',
    phase: 'done',
    counts: { ok: 1, failed: 0 },
  })
  sourceId = pick(await valueOf<SourcePublic[]>(await api('sources')), 0).id

  // 听书面只认在架书：计划读口以架位为根取书身份与正文
  bookKey = BOOK_URL
  await valueOf(
    await api(`shelf/${encodeURIComponent(bookKey)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId, title: '听书之书', author: '某作者' }),
    }),
  )

  const chapter = await valueOf<ChapterContent>(await api(queries.chapter({ sourceId, url: bookKey, index: 0 })))
  chapterText = chapter.kind === 'text' ? chapter.text : ''
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('听书主链路：源清单 → 章计划 → 段合成 → 音频读口', () => {
  it('① 源清单与宿主服务同一份读数：cordis 源在列且带音色表', async () => {
    const view = await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))
    expect(view.hostSpeech).toEqual({ state: 'ready' })
    const cordis = must(
      view.sources.find((source) => source.id === CORDIS_TTS_ENGINE_ID),
      'cordis 朗读源',
    )
    expect(cordis).toMatchObject({ kind: 'cordis' })
    expect(cordis.voices?.map((voice) => voice.id)).toEqual(['v-a', 'v-b'])
    expect(cordis.profile?.tier).toBe('T2')
  })

  it('② 章计划：同一份正文经阅读链路取出后切成可播放分片', async () => {
    const plan = await valueOf<TtsChapterPlan>(
      await api(
        queries.ttsPlan({
          bookKey,
          chapterIndex: 0,
          engineId: CORDIS_TTS_ENGINE_ID,
          mode: 'multi',
        }),
      ),
    )
    // 计划档位跟着本次请求模式走（multi → T1；T2 只在 expressive 下保留）；源画像 T2 已由 ① 钉住
    expect(plan).toMatchObject({
      bookKey,
      chapterIndex: 0,
      effectiveTier: 'T1',
      mode: 'multi',
    })
    expect(plan.fragments.length).toBeGreaterThanOrEqual(2)
    const allText = plan.fragments.map((fragment) => fragment.text).join('')
    expect(allText).toContain('你来了')
    expect(allText).toContain('后来谁也没说话')
    // 计划里的正文与阅读面读到的是同一份（没有第二条取章通道）
    expect(chapterText).toContain('你来了')
    expect(plan.fragments.every((fragment) => fragment.text.trim() !== '')).toBe(true)
  })

  it('③ 段合成：回执带缓存键，音频读口按该键拿回同一份字节', async () => {
    const plan = await valueOf<TtsChapterPlan>(
      await api(queries.ttsPlan({ bookKey, chapterIndex: 0, engineId: CORDIS_TTS_ENGINE_ID, mode: 'multi' })),
    )
    const fragment = pick(must(plan.fragments, '章计划分片'), 0)
    const receipt = await valueOf<SynthesisReceipt>(
      await synthesizeOf({
        engineId: CORDIS_TTS_ENGINE_ID,
        text: fragment.text,
        rate: 1,
        ...(fragment.voiceId === undefined ? {} : { voice: fragment.voiceId }),
      }),
    )
    expect(receipt.key).toMatch(/^[0-9a-f]{32}$/)
    expect(receipt.playbackRate).toBe(1)
    expect(spoken.at(-1)?.text).toBe(fragment.text)

    const res = await fetch(`${base}/novel-api/${queries.ttsAudio({ key: receipt.key })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('audio/wav')
    expect(res.headers.get('content-length')).toBe(String(AUDIO.length))
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await res.arrayBuffer())).toEqual(AUDIO)
  })

  it('④ 同一段重复合成：命中段缓存，只向宿主服务要过一次', async () => {
    const text = '缓存命中测试的一段正文'
    const first = await valueOf<SynthesisReceipt>(await synthesizeOf({ engineId: CORDIS_TTS_ENGINE_ID, text, rate: 1 }))
    const callsAfterFirst = spoken.length
    const second = await valueOf<SynthesisReceipt>(
      await synthesizeOf({ engineId: CORDIS_TTS_ENGINE_ID, text, rate: 1 }),
    )
    expect(second.key).toBe(first.key)
    expect(spoken.length).toBe(callsAfterFirst)
    // 命中后字节仍可读：缓存里那份就是音频读口的答案
    const res = await fetch(`${base}/novel-api/${queries.ttsAudio({ key: second.key })}`)
    expect(res.status).toBe(200)
    expect(Buffer.from(await res.arrayBuffer())).toEqual(AUDIO)
  })

  it('⑤ 宿主服务自报未就绪：清单不列该源，合成按 503 带原因码', async () => {
    speechState = 'not-ready'
    try {
      const view = await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))
      expect(view.hostSpeech).toEqual({ state: 'not-ready', reason: 'provider-not-configured' })
      expect(view.sources.some((source) => source.id === CORDIS_TTS_ENGINE_ID)).toBe(false)

      const res = await synthesizeOf({ engineId: CORDIS_TTS_ENGINE_ID, text: '未就绪的一段', rate: 1 })
      expect(res.status).toBe(503)
      const error = await errorOf(res)
      expect(error.code).toBe('TTS_ENGINE_UNAVAILABLE')
      expect(error.message).toContain('provider-not-configured')
    } finally {
      speechState = 'ready'
    }
  })

  it('⑥ 服务缺席与未知引擎：两张失败档分开报（400 / 点名引擎）', async () => {
    speechState = 'absent'
    try {
      const view = await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))
      expect(view.hostSpeech).toEqual({ state: 'absent' })

      const absent = await synthesizeOf({ engineId: CORDIS_TTS_ENGINE_ID, text: '服务不在的一段', rate: 1 })
      expect(absent.status).toBe(400)
      const absentError = await errorOf(absent)
      expect(absentError.code).toBe('TTS_ENGINE_MISSING')
      expect(absentError.message).toContain(CORDIS_TTS_ENGINE_ID)
    } finally {
      speechState = 'ready'
    }

    const unknown = await synthesizeOf({ engineId: 'http:no-such-engine', text: '未知引擎的一段', rate: 1 })
    expect(unknown.status).toBe(400)
    const unknownError = await errorOf(unknown)
    expect(unknownError.code).toBe('TTS_ENGINE_MISSING')
    expect(unknownError.message).toContain('http:no-such-engine')
  })

  it('⑦ 空正文在契约边界就 400，不落到引擎也不进缓存', async () => {
    const before = spoken.length
    const res = await synthesizeOf({ engineId: CORDIS_TTS_ENGINE_ID, text: '   ', rate: 1 })
    expect(res.status).toBe(400)
    const error = await errorOf(res)
    expect(error.code).toBe('BadRequest')
    expect(error.message).toBe('缺 body 字段 text')
    expect(spoken.length).toBe(before)
  })
})

describe('独立语音服务', () => {
  it('宿主不依赖音色工坊：UTF-16 安全分片，PCM 入 WAV，默认音色换键', async () => {
    const engineId = 'cordis:textToSpeech'
    const calls: string[] = []
    const info = {
      id: 'local',
      voices: ['甲', '乙'],
      voice: '甲',
      audio: { encoding: 'pcm-s16le', sampleRate: 24000 },
      maxCharacters: 2,
      availability: { phase: 'ready' },
    }
    services.set('textToSpeech', {
      snapshot: () => ({ selected: info.id, providers: [info] }),
      resolve: (req: { text: string; voice: string }) => ({ ...req, provider: { info } }),
      async *synthesize(req: { text: string; voice: string }, signal: AbortSignal) {
        signal.throwIfAborted()
        calls.push(req.voice + req.text)
        yield Uint8Array.of(1, 2)
      },
    })
    speechState = 'absent'
    const req = { engineId, text: '天🌙地', rate: 1 }
    try {
      const view = await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))
      expect(view.sources.find((s) => s.id === engineId)?.profile?.tier).toBe('T1')
      expect(view.hostSpeech.state).toBe('absent')
      const receipt = await valueOf<SynthesisReceipt>(await synthesizeOf(req))
      expect(await valueOf(await synthesizeOf(req))).toEqual(receipt)
      expect(calls).toEqual(['甲天', '甲🌙', '甲地'])
      const wav = Buffer.from(await (await api(queries.ttsAudio({ key: receipt.key }))).arrayBuffer())
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
      expect(wav.readUInt32LE(24)).toBe(24000)
      expect([...wav.subarray(44)]).toEqual([1, 2, 1, 2, 1, 2])
      info.voice = '乙'
      expect((await valueOf<SynthesisReceipt>(await synthesizeOf(req))).key).not.toBe(receipt.key)
      services.delete('textToSpeech')
      expect((await errorOf(await synthesizeOf(req))).code).toBe('TTS_ENGINE_MISSING')
      expect(
        (await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))).sources.some((s) => s.kind === 'builtin'),
      ).toBe(true)
    } finally {
      services.clear()
      speechState = 'ready'
    }
  })

  it('宿主目录失败时，模拟第三方服务仍提供 T2 章计划和指令', async () => {
    const engineId = CORDIS_TTS_ENGINE_ID
    services.set('textToSpeech', {
      snapshot() {
        throw new Error('offline')
      },
    })
    try {
      const view = await valueOf<TtsSourcesView>(await api(ROUTES.ttsSources.path))
      expect(view.sources.find((s) => s.id === engineId)?.profile?.tier).toBe('T2')
      expect(view.sources.some((s) => s.id === 'cordis:textToSpeech')).toBe(false)
      const plan = await valueOf<TtsChapterPlan>(
        await api(queries.ttsPlan({ bookKey, chapterIndex: 0, engineId, mode: 'expressive' })),
      )
      expect(plan.effectiveTier).toBe('T2')
      await valueOf(await synthesizeOf({ engineId, text: '出发', rate: 1, voice: 'v-b', instruction: '开心' }))
      expect(spoken.at(-1)).toMatchObject({ voice: 'v-b', instruction: '开心' })
    } finally {
      services.clear()
    }
  })
})
