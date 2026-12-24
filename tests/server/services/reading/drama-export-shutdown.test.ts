import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import type { LegacySpeech } from '../../../support/fake-speech-service.js'
import { legacyReadService } from '../../../support/fake-speech-service.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { CORDIS_TTS_ENGINE_ID } from '@dsh-novel/shared/wire.js'
import type { TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { deferred } from '../../../support/async.js'
import { must } from '../../../support/fixture.js'
import { requestUrl } from '../../api/helpers.js'

/**
 * 插件卸载时的导出收口：`ReadingService.shutdown` 必须先取消在途导出、`flush` 等它落定。
 * 否则后台合成会越过插件生命周期继续跑（还可能写盘）。
 */

const BASE = 'https://shutdown.example'
const BOOK_URL = `${BASE}/book/1/`
const TOC_HTML = '<html><body><div class="ch"><a href="/c/1.html">第一章</a></div></body></html>'
const CONTENT_HTML =
  '<html><body><div id="content">第一段旁白。<p>“你来了。”他怒道。</p><p>“嗯。”我答。</p></div></body></html>'

const rawSource = {
  bookSourceName: '卸载源',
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

const voiceDesignProfile: TtsSourceProfile = {
  tier: 'T0',
  voiceCountSameLang: 0,
  instructionKind: 'none',
  hasAudioTags: false,
  hasServerRate: false,
  hasVoiceDesign: true,
  profileFingerprint: '5d5a000000000002',
}

describe('ReadingService 生命周期 × 整章导出', () => {
  it('卸载立刻取消在途导出，不等阻塞中的书源验证返回', async () => {
    const probing = deferred<undefined>()
    const release = deferred<undefined>()
    let synthCalls = 0
    let aborted = false
    const speech: LegacySpeech = {
      profile: voiceDesignProfile,
      ready: true,
      synthesize: (_request, opts) => {
        synthCalls += 1
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        })
      },
    }
    const dir = await makeTempDir('novel-drama-shutdown-')
    const svc = trackService(
      await ReadingService.create({
        dir,
        fetchImpl: async (input) => {
          if (requestUrl(input).includes('/search')) {
            probing.resolve(undefined)
            await release.promise
          }
          return fetchImpl(input)
        },
        tts: { readService: legacyReadService(() => speech) },
      }),
    )
    const imported = await svc.importOne({
      ...rawSource,
      searchUrl: `${BASE}/search?q={{key}}`,
      ruleBookList: '@css:.b',
      ruleBookName: 'tag.a@text',
      ruleBookUrl: 'tag.a@href',
    })
    svc.shelfAdd(BOOK_URL, { sourceId: must(imported.sourceId, '导入源 id'), title: '卸载之书', author: '某作者' })

    const started = await svc.ttsDramaExportStart({
      bookKey: BOOK_URL,
      chapterIndex: 0,
      engineId: CORDIS_TTS_ENGINE_ID,
    })
    expect(started.phase).toBe('running')
    // 等第一发合成真的发出去，再模拟插件卸载：否则取消只是「还没开始就取消」，证明不了在途收口。
    for (let attempt = 0; attempt < 200 && synthCalls === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(synthCalls, '导出已进入合成阶段').toBeGreaterThan(0)

    svc.startBatchProbeJob([must(imported.sourceId, '导入源 id')])
    await probing.promise
    const closing = svc.shutdown()
    try {
      expect(aborted, '在途合成收到取消位').toBe(true)
    } finally {
      release.resolve(undefined)
      await closing
    }
    expect(svc.ttsDramaExportStatus()?.phase, '卸载后任务不许停在 running').toBe('cancelled')
    expect(synthCalls).toBeGreaterThan(0)
  })

  it('准备导出时卸载：迟到的章节不能再启动合成', async () => {
    const reading = deferred<undefined>()
    const release = deferred<undefined>()
    const synthesize = vi.fn(async () => {
      throw new Error('不应启动合成')
    })
    const svc = trackService(
      await ReadingService.create({
        dir: await makeTempDir('novel-drama-prepare-'),
        fetchImpl: async (input) => {
          if (requestUrl(input).includes('/c/1.html')) {
            reading.resolve(undefined)
            await release.promise
          }
          return fetchImpl(input)
        },
        tts: {
          readService: legacyReadService(() => ({ profile: voiceDesignProfile, ready: true, synthesize })),
        },
      }),
    )
    const { sourceId } = await svc.importOne(rawSource)
    svc.shelfAdd(BOOK_URL, { sourceId: must(sourceId, '导入源 id'), title: '卸载之书' })
    const params = { bookKey: BOOK_URL, chapterIndex: 0, engineId: CORDIS_TTS_ENGINE_ID }
    const pending = svc.ttsDramaExportStart(params)
    await reading.promise
    await svc.shutdown()
    release.resolve(undefined)
    await expect(pending).rejects.toThrow(/卸载/)
    await expect(svc.ttsDramaExportStart(params)).rejects.toThrow(/卸载/)
    expect(svc.ttsDramaExportStatus()).toBeNull()
    expect(synthesize).not.toHaveBeenCalled()
  })

  it('prepareDrama 经过 loadCasting 读取图谱：迁移写盘失败时仍沿用认领到的旧版旁白音色', async () => {
    const dir = await makeTempDir('novel-drama-migrate-')
    const identity = identityOf('导出迁移书', '某作者')
    const key = storageKeyOf(identity, BOOK_URL)
    const graphFile = path.join(dir, 'tts-graph', `${key}.json`)
    await fs.mkdir(path.dirname(graphFile), { recursive: true })
    await fs.writeFile(
      graphFile,
      JSON.stringify({
        schemaVersion: 1,
        bookKey: BOOK_URL,
        identityKey: identity.key,
        title: identity.title,
        author: identity.author,
        graphRevision: 1,
        updatedAt: 1,
        narratorVoiceId: 'legacy-narrator',
        entities: {},
        constraints: [],
      }),
      'utf8',
    )

    const seenVoices: Array<string | undefined> = []
    const speech: LegacySpeech = {
      provider: 'mock',
      voices: [
        { id: 'default-v', name: '默认声' },
        { id: 'legacy-narrator', name: '旧旁白' },
      ],
      profile: {
        tier: 'T1',
        voiceCountSameLang: 2,
        instructionKind: 'none',
        hasAudioTags: false,
        hasServerRate: false,
        hasVoiceDesign: false,
        profileFingerprint: 'fp-drama-t1',
      },
      ready: true,
      synthesize: (req, opts) => {
        seenVoices.push(req.voice)
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
    }

    const persistSpy = vi
      .spyOn(BookGraphStore.prototype as unknown as { persist: () => Promise<void> }, 'persist')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(new Error('disk full'))

    const svc = trackService(
      await ReadingService.create({
        dir,
        fetchImpl,
        tts: { readService: legacyReadService(() => speech) },
      }),
    )
    const imported = await svc.importOne(rawSource)
    svc.shelfAdd(BOOK_URL, { sourceId: must(imported.sourceId, '导入源 id'), title: '导出迁移书', author: '某作者' })

    try {
      const started = await svc.ttsDramaExportStart({
        bookKey: BOOK_URL,
        chapterIndex: 0,
        engineId: CORDIS_TTS_ENGINE_ID,
      })
      expect(started.phase).toBe('running')
      for (let attempt = 0; attempt < 200 && seenVoices.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(seenVoices[0], 'prepareDrama 必须经 loadCasting 认领旧旁白，不能用 loadOrCreate 读回未迁移缓存').toBe(
        'legacy-narrator',
      )
    } finally {
      persistSpy.mockRestore()
      await svc.shutdown()
    }
  })
})
