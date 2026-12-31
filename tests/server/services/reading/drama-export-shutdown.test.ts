import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '@dsh-novel/server/config.js'
import { BookNotOnShelfError } from '@dsh-novel/server/services/http/errors.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { TtsPlan } from '@dsh-novel/server/services/tts/tts-plan.js'
import { TtsService } from '@dsh-novel/server/services/tts/tts.js'
import { TtsEngineRegistry } from '@dsh-novel/server/services/tts/tts-engines.js'
import { TtsAudioCache } from '@dsh-novel/server/services/tts/tts-cache.js'
import { ChapterDirectorPlugin } from '@dsh-novel/server/services/tts/director/director-plugin.js'
import { BookTtsState } from '@dsh-novel/server/services/tts/book-tts-state.js'
import { PlanStore } from '@dsh-novel/server/services/tts/plan-store.js'
import { Shelf } from '@dsh-novel/server/services/local/shelf.js'
import { DramaExporter, wavBytesOf } from '@dsh-novel/server/services/tts/drama-export.js'
import { identityOf } from '@dsh-novel/server/services/tts/book-identity.js'
import type { LegacySpeech } from '../../../support/fake-speech-service.js'
import { legacyReadService } from '../../../support/fake-speech-service.js'
import { BookGraphStore, storageKeyOf } from '@dsh-novel/server/services/tts/graph/book-graph-store.js'
import { CORDIS_TTS_ENGINE_ID } from '@dsh-novel/shared/wire.js'
import type { SynthesisRequest, TtsSourceProfile } from '@dsh-novel/shared/wire.js'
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

/** 正文与目录在相邻读取间可变。收集真正交给合成器的分片，避免按内部调用次数推断结果。 */
async function dramaFor(speech: () => Omit<LegacySpeech, 'synthesize'>, read: () => string) {
  const dir = await makeTempDir('novel-drama-snapshot-')
  const complete = vi.fn(async () => JSON.stringify({ fragmentPatches: [] }))
  const readService = legacyReadService(() => ({
    ...speech(),
    synthesize: async () => {
      throw new Error('测试只处理导出分片')
    },
  }))
  const live = resolveConfig({ ttsDirectorEnabled: true, ttsDirectorProvider: 'test', ttsDirectorModel: 'model' })
  const shelf = trackService(await Shelf.load(dir))
  shelf.add({ sourceId: 'source', bookKey: BOOK_URL, title: '试音' })
  const engines = trackService(await TtsEngineRegistry.load(dir))
  const tts = new TtsService({
    cache: new TtsAudioCache(path.join(dir, 'cache', 'tts'), () => live.ttsCacheMaxBytes),
    engines,
    fetcher: {} as never,
    jsTimeoutMs: () => live.jsTimeoutMs,
    readService,
  })
  const planStore = new PlanStore()
  const graphStore = new BookGraphStore(dir)
  const state = trackService(new BookTtsState({ shelf, planStore, graphStore }))
  const director = new ChapterDirectorPlugin({ planStore, graphStore, llm: () => ({ complete }) })
  const requests: SynthesisRequest[] = []
  const bytes = wavBytesOf({ channels: 1, sampleRate: 8000, bitsPerSample: 16, blockAlign: 2 }, Buffer.alloc(16))
  const dramaExporter = new DramaExporter({
    dir: null,
    concurrency: 1,
    synthesize: async (request) => {
      requests.push(request)
      return { key: 'test', playbackRate: 1 }
    },
    loadAudio: async () => ({ bytes, mediaType: 'audio/wav' }),
  })
  const plans = new TtsPlan({
    live,
    state,
    graphStore,
    planStore,
    tts,
    director,
    dramaExporter,
    signal: new AbortController().signal,
    getChapterContent: async () => ({ kind: 'text', text: read() }),
  })
  const params = { bookKey: BOOK_URL, engineId: CORDIS_TTS_ENGINE_ID, chapterIndex: 0 }
  const exportChapter = async (chapterIndex = params.chapterIndex) => {
    await plans.dramaStart({ ...params, chapterIndex })
    await dramaExporter.flush()
    expect(dramaExporter.status()?.phase).toBe('done')
    return requests.splice(0)
  }
  return { plans, state, shelf, planStore, director, params, exportChapter, complete }
}

describe('整章导出与即时播放的选角', () => {
  it('计划读盘返回时移除最后一个架位，旧任务不能重新留下章计划和跨章状态', async () => {
    const { plans, state, shelf, planStore, params } = await dramaFor(
      () => ({ ready: true, profile: voiceDesignProfile }),
      () => '林远说道：“天亮了。”',
    )
    const { storageKey } = state.bookOf(params.bookKey)
    const reading = deferred<undefined>()
    const loaded = deferred<null>()
    vi.spyOn(planStore, 'load').mockImplementationOnce(() => {
      reading.resolve(undefined)
      return loaded.promise
    })
    const planning = plans.planChapter(params)
    await reading.promise
    loaded.resolve(null)
    // 缓存读数与删书先后在同一轮返回，删除必须覆盖旧任务产生的全部派生状态。
    const removal = Promise.resolve().then(() => state.onBooksRemoved(shelf.removeMany([params.bookKey]), shelf.list()))
    await expect(planning).rejects.toThrow(BookNotOnShelfError)
    await removal
    expect(planStore.size).toBe(0)
    expect(state.carryOf(storageKey)).toBeUndefined()
  })

  it('准备中切换供应商：本轮的旁白和角色都沿用首次目录，下次取新目录', async () => {
    let provider = 'a'
    let switchAfterRead = false
    const { plans, params, exportChapter } = await dramaFor(
      () => {
        const active = provider
        if (switchAfterRead) provider = 'b'
        return {
          ready: true,
          provider: active,
          voices: ['旁白', '角色'].map((name) => ({ id: active + name, name, language: 'zh' })),
          profile: { ...voiceDesignProfile, tier: 'T1', hasVoiceDesign: false, voiceCountSameLang: 2 },
        }
      },
      () => '林远说道：“天亮了。”',
    )
    for (provider of ['b', 'a']) {
      await plans.saveCast({ bookKey: BOOK_URL, engine: params.engineId, narratorVoiceId: provider + '旁白' })
    }
    switchAfterRead = true
    for (const expected of ['a', 'b']) {
      const requests = await exportChapter()
      expect(requests.map((request) => request.voice)).toEqual([expected + '旁白', expected + '角色'])
      expect(requests.every((request) => request.fallbackVoice === expected + '旁白')).toBe(true)
    }
  })

  it('播放中导出非相邻章：不重置跨章音色避让、不替换播放计划、不触发章节导演', async () => {
    let text = '林远说道：“天亮了。”'
    const { plans, state, planStore, director, params, exportChapter, complete } = await dramaFor(
      () => ({
        ready: true,
        voices: ['旁白', '甲', '乙'].map((name) => ({ id: name, name, language: 'zh' })),
        profile: { ...voiceDesignProfile, tier: 'T1', hasVoiceDesign: false, voiceCountSameLang: 3 },
      }),
      () => text,
    )
    const first = await plans.planChapter({ ...params, voice: '旁白' })
    const before = must(first.fragments.find((fragment) => fragment.kind === 'dialogue')?.voiceId, '第一章对白声')
    text = '“你来了。”\n“嗯。”'
    await exportChapter(7)
    expect(complete).not.toHaveBeenCalled()
    expect(planStore.get(first.planKey)).toEqual(first)
    expect(state.carryOf(must(first.storageKey, '首章存储键'))?.activeChapterIndex).toBe(0)
    text = '苏晴说道：“明天见。”'
    const next = await plans.planChapter({ ...params, chapterIndex: 1, voice: '旁白' })
    const after = must(next.fragments.find((fragment) => fragment.kind === 'dialogue')?.voiceId, '第二章对白声')
    expect(after).not.toBe(before)
    // 同一章即时播放时确有需要导演复核的对白。
    text = '“你来了。”\n“嗯。”'
    await plans.planChapter({ ...params, chapterIndex: 7, voice: '旁白' })
    await director.settle()
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('纯 VoiceDesign 只切本次正文，导出不写播放计划或图谱，即时播放仍走 T0', async () => {
    const first = '林远说道：“天亮了。”'
    const second = '苏晴笑道：“明天见。”'
    let text = first
    const { plans, state, planStore, params, exportChapter } = await dramaFor(
      () => ({ ready: true, profile: voiceDesignProfile }),
      () => {
        const page = text
        text = second
        return page
      },
    )
    for (const expected of [first, second]) {
      const requests = await exportChapter()
      expect(requests.map((request) => request.text).join('')).toBe(expected)
      expect(requests.length).toBeGreaterThan(1)
      expect(requests.every((request) => request.voiceDesignPrompt !== undefined)).toBe(true)
    }
    const cast = await plans.bookCast(params)
    expect(cast.chaptersRecorded).toBe(0)
    expect(planStore.size).toBe(0)
    expect(state.carryOf(cast.storageKey)).toBeUndefined()
    const plan = await plans.planChapter(params)
    expect(plan.effectiveTier).toBe('T0')
    expect(plan.fragments.map((fragment) => fragment.text)).toEqual([second])
  })
})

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
    const imported = await svc.sources.importOne({
      ...rawSource,
      searchUrl: `${BASE}/search?q={{key}}`,
      ruleBookList: '@css:.b',
      ruleBookName: 'tag.a@text',
      ruleBookUrl: 'tag.a@href',
    })
    svc.shelf.add(BOOK_URL, { sourceId: must(imported.sourceId, '导入源 id'), title: '卸载之书', author: '某作者' })

    const started = await svc.tts.books.dramaStart({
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

    svc.sources.startBatchProbeJob([must(imported.sourceId, '导入源 id')])
    await probing.promise
    const closing = svc.shutdown()
    try {
      expect(aborted, '在途合成收到取消位').toBe(true)
    } finally {
      release.resolve(undefined)
      await closing
    }
    expect(svc.tts.drama.status()?.phase, '卸载后任务不许停在 running').toBe('cancelled')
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
    const { sourceId } = await svc.sources.importOne(rawSource)
    svc.shelf.add(BOOK_URL, { sourceId: must(sourceId, '导入源 id'), title: '卸载之书' })
    const params = { bookKey: BOOK_URL, chapterIndex: 0, engineId: CORDIS_TTS_ENGINE_ID }
    const pending = svc.tts.books.dramaStart(params)
    await reading.promise
    await svc.shutdown()
    release.resolve(undefined)
    await expect(pending).rejects.toThrow(/卸载/)
    await expect(svc.tts.books.dramaStart(params)).rejects.toThrow(/卸载/)
    expect(svc.tts.drama.status()).toBeNull()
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
    const imported = await svc.sources.importOne(rawSource)
    svc.shelf.add(BOOK_URL, { sourceId: must(imported.sourceId, '导入源 id'), title: '导出迁移书', author: '某作者' })

    try {
      const started = await svc.tts.books.dramaStart({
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
