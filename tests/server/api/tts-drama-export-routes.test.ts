import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { LegacySpeech } from '../../support/fake-speech-service.js'
import { legacyReadService } from '../../support/fake-speech-service.js'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/server/services/tts/planner/types.js'
import { bodies, CORDIS_TTS_ENGINE_ID, NOVEL_API_PREFIX, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import type { JobEnvelope, TtsChapterPlan, TtsDramaExportView, TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { must } from '../../support/fixture.js'
import { errorOf, requestUrl, startServer, valueOf } from './helpers.js'

/**
 * 整章有声剧导出的 HTTP 面：启动 / 状态 / 下载三条真实路由 + VoiceDesign 提示词只在
 * 这条通路出现（逐片合成的 body 读口不认它，wire-builders 已钉）。
 */

const BASE = 'https://drama.example'
const BOOK_URL = `${BASE}/book/1/`
const TOC_HTML = '<html><body><div class="ch"><a href="/c/1.html">第一章</a></div></body></html>'
const CONTENT_HTML = [
  '<html><body><div id="content">',
  '第一段旁白。<p>“你来了。”他怒道。</p><p>“嗯。”我答。</p><p>后来谁也没说话。</p>',
  '</div></body></html>',
].join('')

const rawSource = {
  bookSourceName: '导出源',
  bookSourceUrl: BASE,
  ruleTocUrl: `${BASE}/book/1/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const fetchImpl = async (input: Parameters<typeof globalThis.fetch>[0]): Promise<Response> => {
  const url = requestUrl(input)
  const body = url.includes('/book/1/') ? TOC_HTML : url.includes('/c/1.html') ? CONTENT_HTML : null
  return body === null
    ? new Response('', { status: 404 })
    : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

/** 一小段合法 WAV：导出拼接要能读头、读 data、重算长度。 */
function wavOf(samples: readonly number[]): Buffer {
  const sampleRate = 1000
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((sample, index) => data.writeInt16LE(sample, index * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const voiceDesignProfile: TtsSourceProfile = {
  tier: 'T0',
  voiceCountSameLang: 0,
  instructionKind: 'none',
  hasAudioTags: false,
  hasServerRate: false,
  hasVoiceDesign: true,
  profileFingerprint: '5d5a000000000001',
}

let svc: ReadingService
let base: string
let close: () => Promise<void>
let bookKey: string
const requests: Array<{ text: string; voice?: string; voiceDesignPrompt?: string; format?: string }> = []

beforeAll(async () => {
  const speech: LegacySpeech = {
    profile: voiceDesignProfile,
    ready: true,
    synthesize: async (request) => {
      requests.push({
        text: request.text,
        ...(request.voice === undefined ? {} : { voice: request.voice }),
        ...(request.voiceDesignPrompt === undefined ? {} : { voiceDesignPrompt: request.voiceDesignPrompt }),
        ...(request.format === undefined ? {} : { format: request.format }),
      })
      return { data: wavOf([1, 2]), contentType: 'audio/wav', appliedRate: 1 }
    },
  }
  const dir = await makeTempDir('novel-drama-export-api-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl,
      tts: { readService: legacyReadService(() => speech) },
    }),
  )
  const imported = await svc.importOne(rawSource)
  bookKey = BOOK_URL
  svc.shelfAdd(bookKey, { sourceId: must(imported.sourceId, '导入源 id'), title: '导出之书', author: '某作者' })
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

async function statusOf(): Promise<TtsDramaExportView | null> {
  return (
    await valueOf<JobEnvelope<TtsDramaExportView>>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExportStatus.path}`),
    )
  ).job
}

async function untilSettled(): Promise<TtsDramaExportView> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const job = await statusOf()
    if (job !== null && job.phase !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('导出未在超时内结束')
}

describe('POST /tts/drama-export → GET 状态 → 下载', () => {
  it('VoiceDesign 引擎整章导出：每片带声线提示词、不走稳定音色；完成后可下载 WAV', async () => {
    const started = await valueOf<TtsDramaExportView>(
      await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExport.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          bodies.ttsDramaExport({
            bookKey,
            chapterIndex: 0,
            engineId: CORDIS_TTS_ENGINE_ID,
          }),
        ),
      }),
    )
    expect(started.phase).toBe('running')
    expect(started.total).toBeGreaterThan(1)

    const done = await untilSettled()
    expect(done.phase, done.error ?? '').toBe('done')
    expect(done.done).toBe(done.total)
    expect(done.mediaType).toBe('audio/wav')
    expect(done.downloadKey).toBe(done.id)
    expect(done.fileName).toBe('chapter-1.wav')
    expect(done.byteLength).toBeGreaterThan(44)

    // VoiceDesign 唯一解锁点：每个合成请求都带提示词，没有请求带稳定音色 id。
    expect(requests.length).toBe(done.total)
    expect(requests.every((request) => (request.voiceDesignPrompt ?? '') !== '')).toBe(true)
    expect(requests.every((request) => request.voice === undefined)).toBe(true)
    // 导出固定向宿主请求 WAV：MP3 没有可移植静音帧，拼接后的 Xing/Info 头还会让播放器拖不动。
    expect(requests.every((request) => request.format === 'wav')).toBe(true)
    expect(
      requests.some(
        (request) =>
          (request.voiceDesignPrompt ?? '').includes('leading character') ||
          (request.voiceDesignPrompt ?? '').includes('voice for a'),
      ),
    ).toBe(true)

    const download = await fetch(
      `${base}${NOVEL_API_PREFIX}/${queries.ttsDramaExportAudio({ key: done.downloadKey ?? '' })}`,
    )
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('audio/wav')
    expect(download.headers.get('content-disposition')).toContain('chapter-1.wav')
    const bytes = Buffer.from(await download.arrayBuffer())
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF')
    expect(bytes.length).toBe(done.byteLength)

    // 未知下载键 → 发头前 404，不是空文件
    const missing = await fetch(`${base}${NOVEL_API_PREFIX}/${queries.ttsDramaExportAudio({ key: 'f'.repeat(32) })}`)
    expect(missing.status).toBe(404)
    expect((await errorOf(missing)).code).toBe('NotFound')
  })

  it('body 形状与书不在架：400 点名字段 / 可行动原因', async () => {
    const badChapter = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExport.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, chapter: -1, engine: CORDIS_TTS_ENGINE_ID }),
    })
    expect(badChapter.status).toBe(400)
    expect((await errorOf(badChapter)).message).toContain('chapter')

    const missingEngine = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExport.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookKey, chapter: 0 }),
    })
    expect(missingEngine.status).toBe(400)
    expect((await errorOf(missingEngine)).message).toContain('engine')

    const notOnShelf = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExport.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        bodies.ttsDramaExport({
          bookKey: `${BASE}/book/404/`,
          chapterIndex: 0,
          engineId: CORDIS_TTS_ENGINE_ID,
        }),
      ),
    })
    expect(notOnShelf.status).toBe(400)
    expect((await errorOf(notOnShelf)).message).toContain('书架')
  })

  it('取消端在无任务时如实回 cancelled:false（不把「没有」报成失败）；带 jobId 同口径；坏形状 → 400', async () => {
    const url = `${base}${NOVEL_API_PREFIX}/${ROUTES.ttsDramaExportCancel.path}`
    const res = await fetch(url, { method: 'POST' })
    const receipt = await valueOf<{ cancelled: boolean }>(res)
    expect(receipt.cancelled).toBe(false)
    const withId = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.dramaExportCancel('export-x')),
    })
    expect(await valueOf<{ cancelled: boolean }>(withId)).toEqual({ cancelled: false })
    const bad = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 42 }),
    })
    expect(bad.status).toBe(400)
  })
})

describe('T0 隔离：逐片流式绝不因 VoiceDesign 能力开锁', () => {
  it('GET /tts/plan 对 VoiceDesign 引擎仍是单声整段旁白', async () => {
    const plan = await valueOf<TtsChapterPlan>(
      await fetch(
        `${base}${NOVEL_API_PREFIX}/${queries.ttsPlan({
          bookKey,
          chapterIndex: 0,
          engineId: CORDIS_TTS_ENGINE_ID,
        })}`,
      ),
    )
    expect(plan.effectiveTier).toBe('T0')
    expect(plan.mode).toBe('single')
    expect(plan.fragments.every((fragment) => fragment.kind === 'narration')).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.speakerId === NARRATOR_ENTITY_ID)).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.voiceId === undefined)).toBe(true)
  })

  it('POST /tts/synthesize 的 body 里塞 voiceDesignPrompt 也传不到引擎', async () => {
    const before = requests.length
    const res = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsSynthesize.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        engineId: CORDIS_TTS_ENGINE_ID,
        text: '逐片流式的一段',
        rate: 1,
        voiceDesignPrompt: 'a deep male voice',
      }),
    })
    expect(res.status).toBe(200)
    expect(requests.length).toBe(before + 1)
    expect(requests.at(-1)?.voiceDesignPrompt).toBeUndefined()
  })
})
