import { describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { FetchError } from '@dsh-novel/server/services/http/errors.js'
import type { FetchedPage, FetchInit, Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { setLogSink } from '@dsh-novel/server/services/http/log.js'
import { TtsAudioCache } from '@dsh-novel/server/services/tts/tts-cache.js'
import { TtsEngineRegistry } from '@dsh-novel/server/services/tts/tts-engines.js'
import { TtsSynthesisError } from '@dsh-novel/server/services/http/errors.js'
import { TTS_AUDIO_MAX_BYTES, TTS_FETCH_TIMEOUT_MS } from '@dsh-novel/server/services/tts/http-engine.js'
import { TtsService } from '@dsh-novel/server/services/tts/tts.js'
import type { LegacySpeech } from '../../../support/fake-speech-service.js'
import { legacyReadService } from '../../../support/fake-speech-service.js'
import type { TtsServiceDeps } from '@dsh-novel/server/services/tts/tts.js'
import { CORDIS_TTS_ENGINE_ID, HOST_TTS_SERVICE_ID } from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { must, pick } from '../../../support/fixture.js'
import { deferred, tick } from '../../../support/async.js'

/**
 * 合成服务：缓存命中 → 回执；未命中 → 内置/注册表 HTTP 引擎或 cordis 服务 → 音频字节 → 入缓存。
 * 所有用例的 fetcher 都是计调用的桩，没有一个字节出网。
 */

type FetchCall = { url: string; init: FetchInit | undefined }

function mockFetcher(respond: (call: FetchCall) => FetchedPage | Error): { fetcher: Fetcher; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetcher: Fetcher = {
    async fetchPage(url, init) {
      const call = { url, init }
      calls.push(call)
      const out = respond(call)
      if (out instanceof Error) throw out
      return out
    },
  }
  return { fetcher, calls }
}

function pageOf(raw: Buffer, contentType: string): FetchedPage {
  return {
    raw,
    finalUrl: 'http://tts.baidu.com/text2audio',
    contentType,
    charset: undefined,
    status: 200,
    setCookie: [],
  }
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

interface Setup {
  dir: string
  engines: TtsEngineRegistry
  svc: TtsService
}

async function setup(opts: {
  fetcher: Fetcher
  speechSynthesis?: () => LegacySpeech | undefined
  readService?: TtsServiceDeps['readService']
  dir?: string
  cache?: TtsAudioCache
}): Promise<Setup> {
  const dir = opts.dir ?? (await makeTempDir('novel-tts-'))
  const engines = trackService(await TtsEngineRegistry.load(dir))
  const readService =
    opts.readService ?? (opts.speechSynthesis === undefined ? undefined : legacyReadService(opts.speechSynthesis))
  const svc = new TtsService({
    // 与 reading.ts 的 create 同形：缓存实例在装配处注入，路径与容量上限不在依赖面
    cache: opts.cache ?? new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000),
    engines,
    fetcher: opts.fetcher,
    jsTimeoutMs: 2_000,
    ...(readService === undefined ? {} : { readService }),
  })
  return { dir, engines, svc }
}

const WAV = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x01])

describe('段合成卸载', () => {
  const request = { engineId: 'builtin:baidu', text: '收尾', rate: 1 }

  it.each([
    '{{java.ajax("https://x.test/one")}}&q={{java.ajax("https://x.test/two")}}',
    '{{java.ajax("https://x.test/one") + java.ajax("https://x.test/two")}}',
  ])('订阅脚本首次请求中卸载，中止在途请求且后续脚本不得出站 %s', async (template) => {
    const started = deferred<undefined>()
    const release = deferred<undefined>()
    const calls: FetchCall[] = []
    const { svc, engines } = await setup({
      fetcher: {
        async fetchPage(url, init) {
          calls.push({ url, init })
          started.resolve(undefined)
          await release.promise
          return pageOf(Buffer.from('ok'), 'text/plain')
        },
      },
    })
    await engines.put('http:script', { name: '脚本', url: 'https://x.test/tts?t=' + template })
    const pending = svc.synthesize({ ...request, engineId: 'http:script' })
    await started.promise
    const closing = svc.dispose()
    release.resolve(undefined)
    await Promise.all([closing, expect(pending).rejects.toThrow(/卸载/)])
    expect(calls.map(({ url }) => url)).toEqual(['https://x.test/one'])
    expect(calls[0]?.init?.signal?.aborted).toBe(true)
  })

  it('读到语音服务、计划尚未返回就卸载：不开始合成，卸载后拒绝新请求', async () => {
    const reading = deferred<undefined>()
    const synthesize = vi.fn(async () => ({ data: WAV, appliedRate: 1, contentType: 'audio/wav' }))
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => {
        reading.resolve(undefined)
        return { ready: true, synthesize }
      },
    })
    const input = { ...request, engineId: CORDIS_TTS_ENGINE_ID }
    const pending = svc.synthesize(input)
    await reading.promise
    await Promise.all([svc.dispose(), expect(pending).rejects.toThrow(/卸载/)])
    await expect(svc.synthesize(input)).rejects.toThrow(/卸载/)
    expect(synthesize).not.toHaveBeenCalled()
  })

  it('缓存查询挂起时卸载：等查询收口，不发请求也不写音频', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache'), 10_000_000)
    const checking = deferred<undefined>()
    const release = deferred<undefined>()
    cache.meta = async () => {
      checking.resolve(undefined)
      await release.promise
      return null
    }
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher, dir, cache })
    const pending = svc.synthesize(request)
    await checking.promise
    let closed = false
    const closing = svc.dispose().then(() => {
      closed = true
    })
    await tick()
    const premature = closed
    release.resolve(undefined)
    await Promise.all([closing, expect(pending).rejects.toThrow(/卸载/)])
    expect(premature).toBe(false)
    expect(mock.calls).toHaveLength(0)
    expect(cache.totalBytes).toBe(0)
  })

  it('同键新请求正在等已取消的旧槽：卸载后旧槽失败不得再开第二发', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache'), 10_000_000)
    const queried = deferred<undefined>()
    const first = deferred<FetchedPage>()
    const fetching = deferred<undefined>()
    const fetchPage = vi.fn(async () => {
      fetching.resolve(undefined)
      return first.promise
    })
    const { svc } = await setup({ dir, cache, fetcher: { fetchPage } })
    const caller = new AbortController()
    const old = svc.synthesize(request, { signal: caller.signal })
    await fetching.promise
    caller.abort(new Error('退场'))
    await expect(old).rejects.toThrow('退场')
    cache.meta = async () => {
      queried.resolve(undefined)
      return null
    }
    const next = svc.synthesize(request)
    await queried.promise
    await tick()
    const closing = svc.dispose()
    first.reject(new Error('旧请求收口'))
    await Promise.all([closing, expect(next).rejects.toThrow(/卸载/)])
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })

  it('上游忽略取消并迟到返回音频：卸载后不能开始写缓存', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache'), 10_000_000)
    const returning = deferred<FetchedPage>()
    const started = deferred<undefined>()
    const { svc } = await setup({
      dir,
      cache,
      fetcher: {
        fetchPage: () => {
          started.resolve(undefined)
          return returning.promise
        },
      },
    })
    const pending = svc.synthesize(request)
    await started.promise
    const closing = svc.dispose()
    returning.resolve(pageOf(WAV, 'audio/mpeg'))
    await Promise.all([closing, expect(pending).rejects.toThrow(/卸载/)])
    expect(cache.totalBytes).toBe(0)
  })

  it('写缓存时卸载：等待者被取消，两次卸载都等到正在写的音频落地', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache'), 10_000_000)
    const writing = deferred<string>()
    const release = deferred<undefined>()
    const put = cache.put.bind(cache)
    cache.put = async (...args) => {
      writing.resolve(args[0])
      await release.promise
      return put(...args)
    }
    const { svc } = await setup({ dir, cache, fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher })
    const pending = svc.synthesize(request)
    const key = await writing.promise
    let closed = 0
    const closing = [svc.dispose(), svc.dispose()].map((done) => done.then(() => ++closed))
    const stopped = expect(pending).rejects.toThrow(/卸载/)
    await tick()
    const premature = closed
    release.resolve(undefined)
    await Promise.all([...closing, stopped])
    expect(premature).toBe(0)
    expect((await svc.readAudio(key))?.bytes).toEqual(WAV)
  })
})

describe('TtsService 合成与缓存', () => {
  it('内置百度引擎：请求走百度翻译合成口，音频入缓存；同参重放命中缓存不发请求', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { dir, svc } = await setup({ fetcher: mock.fetcher })

    const first = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好，世界', rate: 1 })
    expect(first.key).toMatch(/^[0-9a-f]{32}$/)

    const call = pick(mock.calls, 0)
    expect(call.url).toBe(
      'https://fanyi.baidu.com/gettts?lan=zh&text=%E4%BD%A0%E5%A5%BD%EF%BC%8C%E4%B8%96%E7%95%8C&spd=5&source=web',
    )
    expect(call.init?.method).toBeUndefined()
    expect(call.init?.body).toBeUndefined()

    // 缓存住数据根的 cache/tts 下（与 PageCache 的 cache/toc、cache/content 并列）
    expect(await fs.readFile(path.join(dir, 'cache', 'tts', `${first.key}.bin`))).toEqual(WAV)

    const second = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好，世界', rate: 1 })
    expect(second).toEqual(first)
    expect(mock.calls).toHaveLength(1)

    const res = must(await svc.openAudio(first.key), '音频读口')
    expect(res.mediaType).toBe('audio/mpeg')
    expect(res.bytes).toBe(WAV.length)
    expect(await buffer(res.stream)).toEqual(WAV)

    // 整章导出要一次性拿全字节（拼接不能边读边拼）：readAudio 与 openAudio 同一份缓存
    const whole = await svc.readAudio(first.key)
    expect(whole?.mediaType).toBe('audio/mpeg')
    expect(whole?.bytes).toEqual(WAV)
    expect(await svc.readAudio('0'.repeat(32))).toBeNull()
  })

  it('百度口：换 rate 是另一段请求（spd 是键材料，只收 1–7 整数档）', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })
    const normal = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好，世界', rate: 1 })
    const fast = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好，世界', rate: 2 })
    expect(fast.key).not.toBe(normal.key)
    expect(mock.calls).toHaveLength(2)
    expect(pick(mock.calls, 1).url).toContain('&spd=6&')
  })

  it('语速映射落在百度口收的 1–7 整数档', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })
    for (const rate of [0.5, 0.8, 1.2, 1.5, 3]) {
      await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate })
    }
    const spds = mock.calls.map((call) => Number(new URL(call.url).searchParams.get('spd')))
    // rate 1 → 5 钉在中点；低速半段用满 1–4，高速半段用 5–7。
    expect(spds).toEqual([1, 3, 5, 6, 7])
    expect(spds.every((n) => Number.isInteger(n) && n >= 1 && n <= 7)).toBe(true)
  })

  it('同 spd 档内的语速共用缓存键：请求没变就不重复合成', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })
    const a = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 })
    const b = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1.1 })
    expect(b.key).toBe(a.key)
    expect(mock.calls).toHaveLength(1)
  })

  it('内置引擎不消费音色：模板里没有 speakVoice，换音色不改实际请求、不换键、不重复合成', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })
    const female = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 })
    const male = await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1, voice: '1' })
    // 缓存键按**实际请求**算（ADR-0069）：端点不读音色，请求就没变，旧字节即答案。
    expect(male.key).toBe(female.key)
    expect(mock.calls).toHaveLength(1)
    expect(pick(mock.calls, 0).url).not.toContain('per=')
  })

  it('identity 变化 ⟺ 实际请求变化：POST body 随语速变 → 换键并重新合成', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:post', {
      name: 'POST 体',
      url: 'http://x.test/tts,{"method":"POST","body":"spd={{String(speakSpeed)}}&t={{java.encodeURI(speakText)}}"}',
      contentType: 'audio/mpeg',
    })
    const slow = await svc.synthesize({ engineId: 'http:post', text: '你好', rate: 1 })
    const fast = await svc.synthesize({ engineId: 'http:post', text: '你好', rate: 3 })
    // URL 同一个，两次请求只差 body：body 是键材料（method/url/body 那一位）
    expect(fast.key).not.toBe(slow.key)
    expect(mock.calls).toHaveLength(2)
    expect(pick(mock.calls, 0).init?.body).toBe('spd=5&t=%E4%BD%A0%E5%A5%BD')
    expect(pick(mock.calls, 1).init?.body).toBe('spd=25&t=%E4%BD%A0%E5%A5%BD')
  })

  it('静态 header 变更 identity 不变（ADR-0069 钉住现状：headers 不入键，将来不许顺手加进去）', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    const url = 'http://x.test/tts?t={{speakText}}'
    await engines.put('http:hdr', { name: '静态头', url, contentType: 'audio/mpeg', header: '{"X-Api-Key":"K-1"}' })
    const first = await svc.synthesize({ engineId: 'http:hdr', text: '你好', rate: 1 })

    // 同一引擎换静态头：出站请求的头变了，键材料（method/url/body）没变 → 同一段缓存照常命中
    await engines.put('http:hdr', { name: '静态头', url, contentType: 'audio/mpeg', header: '{"X-Api-Key":"K-2"}' })
    const second = await svc.synthesize({ engineId: 'http:hdr', text: '你好', rate: 1 })
    expect(second).toEqual(first)
    expect(mock.calls).toHaveLength(1)

    // 不入键 ≠ 不发：换个正文走未命中，断言出站带的已是新头
    const miss = await svc.synthesize({ engineId: 'http:hdr', text: '另一段', rate: 1 })
    expect(miss.key).not.toBe(first.key)
    expect(pick(mock.calls, 1).init?.headers?.['X-Api-Key']).toBe('K-2')
  })

  it('求值失败先于缓存命中：同参改坏模板后，旧字节不许冒充可用', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:eval', {
      name: '先求值',
      url: 'http://x.test/tts?t={{speakText}}',
      contentType: 'audio/mpeg',
    })
    await svc.synthesize({ engineId: 'http:eval', text: '你好', rate: 1 })

    // 相对地址 = 坏配置（HttpTTS 没有可解析基准）：计划必须在查缓存之前就炸
    await engines.put('http:eval', { name: '先求值', url: '/tts?t={{speakText}}', contentType: 'audio/mpeg' })
    await expect(svc.synthesize({ engineId: 'http:eval', text: '你好', rate: 1 })).rejects.toThrow(UnsupportedRuleError)
    expect(mock.calls).toHaveLength(1) // 既没发新请求，也没把缓存里的旧回执端出来
  })

  it('cordis identity 随 voice / rate 变：键材料就是发给服务的那份参数', async () => {
    const speechCalls: Array<{ text: string; voice?: string; rate?: number }> = []
    const speech: LegacySpeech = {
      ready: true,
      async synthesize(req) {
        speechCalls.push(req)
        return { data: Buffer.from([9, 9]), contentType: 'audio/mpeg', appliedRate: 1 }
      },
    }
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
      speechSynthesis: () => speech,
    })

    const base = await svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '你好', rate: 1, voice: 'v1' })
    const otherVoice = await svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '你好', rate: 1, voice: 'v2' })
    const otherRate = await svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '你好', rate: 1.2, voice: 'v1' })
    expect(otherVoice.key).not.toBe(base.key)
    expect(otherRate.key).not.toBe(base.key)
    expect(speechCalls).toHaveLength(3) // 三个键各合成一次，没被互相吞掉
  })

  it('编译期：缓存由装配处注入——dir / cacheMaxBytes 不在 TtsServiceDeps 的依赖面', () => {
    // 若这两个键回流，下面的类型从 true 塌成 never，tsc 直接红（构造处改签名是机械的，依赖面不是）
    type Injected = Extract<keyof TtsServiceDeps, 'dir' | 'cacheMaxBytes'> extends never ? true : never
    const injected: Injected = true
    expect(injected).toBe(true)
  })

  it('订阅引擎消费 speakVoice：换音色改请求、换键并重新合成', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:voice', {
      name: '带音色',
      url: 'http://x.test/tts?t={{java.encodeURI(speakText)}}&p={{speakVoice}}',
      contentType: 'audio/mpeg',
    })
    const plain = await svc.synthesize({ engineId: 'http:voice', text: '你好', rate: 1 })
    const male = await svc.synthesize({ engineId: 'http:voice', text: '你好', rate: 1, voice: '1' })
    expect(male.key).not.toBe(plain.key)
    expect(mock.calls).toHaveLength(2)
    expect(pick(mock.calls, 1).url).toContain('&p=1')
  })

  it('注册表引擎按 id 取用；未知 id → TTS_ENGINE_MISSING 且不触网', async () => {
    const mock = mockFetcher(() => pageOf(Buffer.from([1, 2, 3]), 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:1', { name: '甲', url: 'http://x.test/tts?t={{speakText}}', contentType: 'audio/mpeg' })

    await svc.synthesize({ engineId: 'http:1', text: '你好', rate: 1 })
    expect(pick(mock.calls, 0).url).toBe('http://x.test/tts?t=%E4%BD%A0%E5%A5%BD')

    const missing = await rejectionOf(() => svc.synthesize({ engineId: 'http:404', text: '你好', rate: 1 }))
    expect(missing.code).toBe('TTS_ENGINE_MISSING')
    expect(missing.message).toContain('http:404')
    expect(mock.calls).toHaveLength(1)
  })

  it('上游 JSON 错误页 → TTS_BAD_RESPONSE，留上游原话，不写缓存', async () => {
    const mock = mockFetcher(() => pageOf(Buffer.from('{"error":"无效的 token"}'), 'application/json; charset=utf-8'))
    const { dir, svc } = await setup({ fetcher: mock.fetcher })

    const err = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_BAD_RESPONSE')
    expect(err.message).toContain('无效的 token')
    await expect(fs.readdir(path.join(dir, 'cache', 'tts'))).rejects.toThrow()

    // 不缓存：同参再来一次仍要重新请求
    const again = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(again.code).toBe('TTS_BAD_RESPONSE')
    expect(mock.calls).toHaveLength(2)
  })

  it('上游 200 但 0 字节音频 → TTS_BAD_RESPONSE，不落缓存（否则那段永久静默）', async () => {
    const mock = mockFetcher(() => pageOf(Buffer.alloc(0), 'audio/mpeg'))
    const { dir, svc } = await setup({ fetcher: mock.fetcher })

    const err = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_BAD_RESPONSE')
    expect(err.message).toContain('0 字节')
    await expect(fs.readdir(path.join(dir, 'cache', 'tts'))).rejects.toThrow()

    // 没有「清缓存」入口（ADR-0068）：入缓存前挡住才修得好，同参再来一次仍要重新请求
    const again = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(again.code).toBe('TTS_BAD_RESPONSE')
    expect(mock.calls).toHaveLength(2)
  })

  it('引擎请求失败 → TTS_UPSTREAM（上游错误类型不外泄给路由面）', async () => {
    const url = 'http://tts.baidu.com/text2audio'
    const mock = mockFetcher(() => new FetchError(`请求失败 500: ${url}`, { url, status: 500 }))
    const { svc } = await setup({ fetcher: mock.fetcher })
    const err = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_UPSTREAM')
    expect(err.message).toContain('百度')
    expect(err.message).toContain('500')
  })

  it('上游失败原话不回显求值后的 URL：模板把 loginInfo 求进地址，消息只留状态事实', async () => {
    const token = 'SECRET-LOGIN-TOKEN-7f2a'
    // fetcher 的原话与 TTS 请求面走的是同一个串：失败消息里的地址就是这次真发出去的那个
    const mock = mockFetcher((call) => new FetchError(`请求失败 500: ${call.url}`, { url: call.url, status: 500 }))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:auth', {
      name: '带凭据',
      url: 'http://x.test/tts?token={{source.getLoginInfoMap().get("appkey")}}',
      contentType: 'audio/mpeg',
      auth: { cookies: {}, loginInfo: { appkey: token } },
    })

    const err = await rejectionOf(() => svc.synthesize({ engineId: 'http:auth', text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_UPSTREAM')
    // 先自证泄漏面存在：凭据确实被求值进了这次请求的地址（否则下面那条断言测不到东西）
    expect(must(mock.calls[0], '上游请求').url).toContain(token)
    expect(err.message, '错误消息不是凭据的新读口').not.toContain(token)
    expect(err.message, '可行动的状态事实照留').toContain('500')
  })

  it('合成响应的字节上限随请求下传：外部订阅回大二进制时在读进内存之前就被拦下', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })
    await svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 })
    expect(pick(mock.calls, 0).init?.maxBytes).toBe(TTS_AUDIO_MAX_BYTES)
    // trust 出站不再共用源抓取的 15s 缺省：长尾合成有独立预算，但仍是有界的
    expect(pick(mock.calls, 0).init?.timeoutMs).toBe(TTS_FETCH_TIMEOUT_MS)
  })

  it('超限响应按上游失败报（502），原话带上限值、不落缓存', async () => {
    const url = 'http://x.test/tts'
    const mock = mockFetcher(
      () => new FetchError(`响应超过大小上限 ${TTS_AUDIO_MAX_BYTES} 字节: ${url}`, { url, status: 200 }),
    )
    const { dir, svc } = await setup({ fetcher: mock.fetcher })
    const err = await rejectionOf(() => svc.synthesize({ engineId: 'builtin:baidu', text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_UPSTREAM')
    expect(err.message).toContain(String(TTS_AUDIO_MAX_BYTES))
    await expect(fs.readdir(path.join(dir, 'cache', 'tts'))).rejects.toThrow()
  })

  it('取消位下传到抓取层：已取消的调用一个出站请求都不发，在途取消不冒充上游失败', async () => {
    const reason = new Error('这一段不要了')
    let seenSignal: AbortSignal | undefined
    const calls: string[] = []
    const fetcher: Fetcher = {
      // 与真实抓取层同一条纪律：认取消位，中止时抛 signal.reason（不是 FetchError、不是超时）
      fetchPage: (url, init) => {
        calls.push(url)
        seenSignal = init?.signal
        const signal = init?.signal
        return new Promise<never>((_, reject) => {
          if (signal === undefined) return
          signal.addEventListener(
            'abort',
            () => {
              const reason: unknown = signal.reason
              reject(reason instanceof Error ? reason : new Error(String(reason)))
            },
            { once: true },
          )
        })
      },
    }
    const { svc } = await setup({ fetcher })

    const caller = new AbortController()
    const pending = svc.synthesize(
      { engineId: 'builtin:baidu', text: '在途的一段', rate: 1 },
      { signal: caller.signal },
    )
    // 求值有 await（模板链），等那一发真出去再判取消位
    await vi.waitFor(() => {
      expect(seenSignal, '请求应已发出').toBeDefined()
    })
    expect(seenSignal?.aborted, '发出时还不该中止').toBe(false)
    caller.abort(reason)
    expect(seenSignal?.aborted, '取消要落到那一发请求的取消位上').toBe(true)
    // 一次作废不是上游失败：错误信封与连败计数都不该收到它当证据
    await expect(pending).rejects.toBe(reason)

    // 出发前就废了：一个请求都不发（合成有副作用，取消了还发等于说谎）
    const done = new AbortController()
    done.abort(reason)
    await expect(
      svc.synthesize({ engineId: 'builtin:baidu', text: '不会发生的合成', rate: 1 }, { signal: done.signal }),
    ).rejects.toBe(reason)
    expect(calls, '已取消的调用不该发出站请求').toHaveLength(1)
  })

  it('取消理由的类型纪律：非 Error 的 reason 也包成 Error，原话不丢，且不算上游失败', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher })

    // 规范允许 abort(reason) 收任何值：上层只认 Error，出口这一层负责收口
    const before = new AbortController()
    before.abort('用户按了停止')
    let err: unknown = null
    try {
      await svc.synthesize({ engineId: 'builtin:baidu', text: '出发前就废了', rate: 1 }, { signal: before.signal })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message, '原话不丢').toBe('用户按了停止')
    expect(err, '取消不包成 TTS_UPSTREAM').not.toBeInstanceOf(TtsSynthesisError)
    expect(mock.calls, '已取消的调用一个请求都不发').toHaveLength(0)
  })

  it('cordis 支的取消同样是作废：抛调用方给的理由，不借服务自己的错误、也不包成上游失败', async () => {
    let seen: AbortSignal | undefined
    const speech: LegacySpeech = {
      ready: true,
      synthesize: (_req, opts) => {
        seen = opts?.signal
        const signal = opts?.signal
        return new Promise((_resolve, reject) => {
          // 服务那一侧被取消时也拒绝了：这一段文本不该被借用
          signal?.addEventListener('abort', () => reject(new Error('服务侧的说法')), { once: true })
        })
      },
    }
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
      speechSynthesis: () => speech,
    })
    const reason = new Error('这一段不要了')
    const caller = new AbortController()
    const pending = svc.synthesize(
      { engineId: 'cordis:speechSynthesis', text: '在途的一段', rate: 1 },
      { signal: caller.signal },
    )
    await vi.waitFor(() => {
      expect(seen, '请求应已交给服务').toBeDefined()
    })
    caller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })

  it('回执报告播放端要补的倍率：模板消费 speakSpeed → 1；不消费 → 整段语速归播放端', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    // 内置百度口：模板里写着 spd={{…speakSpeed…}}，语速是引擎念的
    const builtin = await svc.synthesize({ engineId: 'builtin:baidu', text: '引擎自己念快', rate: 1.7 })
    expect(builtin.playbackRate, '字节里已掺了语速，播放端不许再乘一遍').toBe(1)

    // 订阅引擎不写 speakSpeed：这一发请求里根本没有语速这件事，倍率只能由播放端补
    await engines.put('http:flat', {
      name: '不吃语速',
      url: 'http://x.test/say?text={{speakText}}',
      contentType: 'audio/mpeg',
    })
    const flat = await svc.synthesize({ engineId: 'http:flat', text: '没人念快', rate: 1.7 })
    expect(flat.playbackRate).toBeCloseTo(1.7)
    expect(flat.key).not.toBe(builtin.key)
  })

  it('同一份字节跨倍率重放：补速按这次的请求算，不按第一次写下的那一格（ADR-0081 的不变式）', async () => {
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { engines, svc } = await setup({ fetcher: mock.fetcher })
    await engines.put('http:flat', {
      name: '不吃语速',
      url: 'http://x.test/say?text={{speakText}}',
      contentType: 'audio/mpeg',
    })

    const slow = await svc.synthesize({ engineId: 'http:flat', text: '重放的一段', rate: 1 })
    const fast = await svc.synthesize({ engineId: 'http:flat', text: '重放的一段', rate: 2.4 })
    // 模板不消费语速：请求没变，键也就没变——同一份字节要按新倍率重新算差额
    expect(fast.key).toBe(slow.key)
    expect(slow.playbackRate).toBe(1)
    expect(fast.playbackRate, '拖了滑杆就得按新倍率补，命中的旧回执不许冒充').toBeCloseTo(2.4)
    expect(mock.calls, '换倍率不重新合成：滑杆从「重合成一章」变成「立即生效」').toHaveLength(1)

    const back = await svc.synthesize({ engineId: 'http:flat', text: '重放的一段', rate: 1 })
    expect(back.playbackRate, '回到原速就是 1，不是残留的 2.4').toBe(1)
    expect(mock.calls).toHaveLength(1)
  })

  it('并发合成同键请求合并为一发上游请求，各自按请求语速算补速（ADR-0081）', async () => {
    let calls = 0
    let resolveFetch: (page: FetchedPage) => void = () => {
      throw new Error('fetch gate 未就绪')
    }
    const fetcher: Fetcher = {
      fetchPage: () => {
        calls += 1
        return new Promise<FetchedPage>((resolve) => {
          resolveFetch = resolve
        })
      },
    }
    const { engines, svc } = await setup({ fetcher })
    await engines.put('http:flat', {
      name: '不吃语速',
      url: 'http://x.test/say?text={{speakText}}',
      contentType: 'audio/mpeg',
    })

    const first = svc.synthesize({ engineId: 'http:flat', text: '并发表', rate: 1 })
    const second = svc.synthesize({ engineId: 'http:flat', text: '并发表', rate: 2 })
    await vi.waitFor(() => {
      expect(calls).toBe(1)
    })

    resolveFetch(pageOf(WAV, 'audio/mpeg'))
    const [r1, r2] = await Promise.all([first, second])
    expect(r1.key).toBe(r2.key)
    expect(r1.playbackRate).toBe(1)
    expect(r2.playbackRate).toBeCloseTo(2)
    expect(calls, '同键并发只走一发上游合成').toBe(1)
  })

  it('并发等待方之一取消只自己退场，上游合成继续服务另一等待方（ADR-0082）', async () => {
    let seenSignal: AbortSignal | undefined
    let resolveFetch: (page: FetchedPage) => void = () => {
      throw new Error('fetch gate 未就绪')
    }
    const fetcher: Fetcher = {
      fetchPage: (_url, init) => {
        seenSignal = init?.signal
        return new Promise<FetchedPage>((resolve) => {
          resolveFetch = resolve
        })
      },
    }
    const { svc } = await setup({ fetcher })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = svc.synthesize({ engineId: 'builtin:baidu', text: '共享合成段', rate: 1 }, { signal: c1.signal })
    const p2 = svc.synthesize({ engineId: 'builtin:baidu', text: '共享合成段', rate: 1 }, { signal: c2.signal })
    await vi.waitFor(() => {
      expect(seenSignal).toBeDefined()
    })

    const cancelReason = new Error('先走那一方不要了')
    c1.abort(cancelReason)
    await expect(p1).rejects.toBe(cancelReason)
    expect(seenSignal?.aborted, '仍有活等待方，上游不许中止').toBe(false)

    resolveFetch(pageOf(WAV, 'audio/mpeg'))
    const receipt = await p2
    expect(receipt.key).toMatch(/^[0-9a-f]{32}$/)
  })

  it('并发等待方全员退场时同步中止上游，后续请求重新发起', async () => {
    const signals: Array<AbortSignal | undefined> = []
    let releaseSecond: (page: FetchedPage) => void = () => {
      throw new Error('second gate 未就绪')
    }
    const fetcher: Fetcher = {
      fetchPage: (_url, init) => {
        signals.push(init?.signal)
        if (signals.length === 1) {
          return new Promise<FetchedPage>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted'))
              },
              { once: true },
            )
          })
        }
        return new Promise<FetchedPage>((resolve) => {
          releaseSecond = resolve
        })
      },
    }
    const { svc } = await setup({ fetcher })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = svc.synthesize({ engineId: 'builtin:baidu', text: '全员退场段', rate: 1 }, { signal: c1.signal })
    const p2 = svc.synthesize({ engineId: 'builtin:baidu', text: '全员退场段', rate: 1 }, { signal: c2.signal })
    await vi.waitFor(() => {
      expect(signals).toHaveLength(1)
    })

    c1.abort(new Error('一号退场'))
    await expect(p1).rejects.toThrow('一号退场')
    expect(signals[0]?.aborted, '二号还在等，上游未中止').toBe(false)

    const lastReason = new Error('二号也退场')
    c2.abort(lastReason)
    expect(signals[0]?.aborted, '全员退场同步中止上游').toBe(true)
    await expect(p2).rejects.toBe(lastReason)

    const fresh = svc.synthesize({ engineId: 'builtin:baidu', text: '全员退场段', rate: 1 })
    await vi.waitFor(() => {
      expect(signals).toHaveLength(2)
    })
    releaseSecond(pageOf(WAV, 'audio/mpeg'))
    expect((await fresh).key).toMatch(/^[0-9a-f]{32}$/)
  })

  it('最后等待方取消时旧任务仍在写缓存：同键新请求等它收口并复用结果，不并发二次写', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000)
    const origPut = cache.put.bind(cache)
    let releasePut: () => void = () => {
      throw new Error('put gate 未就绪')
    }
    let putStarted = false
    let putCalls = 0
    cache.put = async (key, bytes, mediaType, appliedRate, degraded) => {
      putCalls += 1
      putStarted = true
      await new Promise<void>((resolve) => {
        releasePut = resolve
      })
      return origPut(key, bytes, mediaType, appliedRate, degraded)
    }
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher, dir, cache })

    const caller = new AbortController()
    const first = svc.synthesize(
      { engineId: 'builtin:baidu', text: '取消写缓存竞态段', rate: 1 },
      { signal: caller.signal },
    )
    await vi.waitFor(() => {
      expect(putStarted).toBe(true)
    })
    caller.abort(new Error('没人听了'))
    await expect(first).rejects.toThrow('没人听了')

    const fresh = svc.synthesize({ engineId: 'builtin:baidu', text: '取消写缓存竞态段', rate: 1 })
    await Promise.resolve()
    expect(mock.calls, '旧写未收口前不开第二发上游').toHaveLength(1)
    releasePut()
    expect((await fresh).key).toMatch(/^[0-9a-f]{32}$/)
    expect(putCalls, '复用旧任务结果，不并发二次写').toBe(1)
    expect(mock.calls).toHaveLength(1)
  })

  it('旧槽收口中新调用方取消立即生效：不等旧槽收口，也不拿成功回执', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000)
    const origPut = cache.put.bind(cache)
    let releasePut: () => void = () => {
      throw new Error('put gate 未就绪')
    }
    let putStarted = false
    cache.put = async (key, bytes, mediaType, appliedRate, degraded) => {
      putStarted = true
      await new Promise<void>((resolve) => {
        releasePut = resolve
      })
      return origPut(key, bytes, mediaType, appliedRate, degraded)
    }
    const mock = mockFetcher(() => pageOf(WAV, 'audio/mpeg'))
    const { svc } = await setup({ fetcher: mock.fetcher, dir, cache })

    const firstCaller = new AbortController()
    const first = svc.synthesize(
      { engineId: 'builtin:baidu', text: '取消写缓存竞态段', rate: 1 },
      { signal: firstCaller.signal },
    )
    await vi.waitFor(() => {
      expect(putStarted).toBe(true)
    })
    firstCaller.abort(new Error('没人听了'))
    await expect(first).rejects.toThrow('没人听了')

    const secondCaller = new AbortController()
    const second = svc.synthesize(
      { engineId: 'builtin:baidu', text: '取消写缓存竞态段', rate: 1 },
      { signal: secondCaller.signal },
    )
    await Promise.resolve()
    secondCaller.abort(new Error('新调用方也不等了'))
    await expect(second).rejects.toThrow('新调用方也不等了')
    releasePut()
  })

  it('旧槽中止后 reject 时，两路并发新调用方合并到同一发新合成，不重复上游请求', async () => {
    const dir = await makeTempDir('novel-tts-')
    const cache = new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000)
    let firstReject!: (e: Error) => void
    let calls = 0
    const fetcher: Fetcher = {
      fetchPage: async () => {
        calls += 1
        if (calls === 1) {
          return await new Promise((_res, rej) => {
            firstReject = rej
          })
        }
        return pageOf(WAV, 'audio/mpeg')
      },
    }
    const { svc } = await setup({ fetcher, dir, cache })

    const firstCaller = new AbortController()
    const first = svc.synthesize(
      { engineId: 'builtin:baidu', text: '并发合并竞态段', rate: 1 },
      { signal: firstCaller.signal },
    )
    await vi.waitFor(() => expect(calls).toBe(1))
    firstCaller.abort(new Error('首个退场'))
    await expect(first).rejects.toThrow('首个退场')

    // 两路并发新调用方都看到已中止但未收口的旧槽
    const b = svc.synthesize({ engineId: 'builtin:baidu', text: '并发合并竞态段', rate: 1 })
    const c = svc.synthesize({ engineId: 'builtin:baidu', text: '并发合并竞态段', rate: 1 })
    await Promise.resolve()
    firstReject(new Error('aborted upstream'))
    const [rb, rc] = await Promise.all([b, c])
    expect(rb.key).toBe(rc.key)
    expect(calls, '旧槽 reject 后只发一发新上游合成，两路新调用方共用').toBe(2)
  })

  it('openAudio：未知/非法键 → null', async () => {
    const { svc } = await setup({ fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher })
    expect(await svc.openAudio('f'.repeat(32))).toBeNull()
    expect(await svc.openAudio('../../shelf.json')).toBeNull()
  })
})

describe('不变量 7：单片降级半径（自定义音色/指令被拒 → 剥参切旁白重试恰好一次）', () => {
  interface ScriptedSpeech {
    speech: LegacySpeech
    calls: Array<{ text: string; voice?: string; instruction?: string; rate?: number; voiceDesignPrompt?: string }>
  }

  function scriptedSpeech(
    onCall: (
      request: { text: string; voice?: string; instruction?: string; rate?: number; voiceDesignPrompt?: string },
      index: number,
    ) => Promise<{ data: Buffer; contentType?: string; appliedRate: number }>,
  ): ScriptedSpeech {
    const calls: ScriptedSpeech['calls'] = []
    const speech: LegacySpeech = {
      ready: true,
      async synthesize(req) {
        calls.push(req)
        return onCall(req, calls.length)
      },
    }
    return { speech, calls }
  }

  const degradedRequest = {
    engineId: 'cordis:speechSynthesis',
    text: '“别走。”',
    rate: 1,
    voice: 'character-v',
    instruction: '压低声音，带一点恳求',
    fallbackVoice: 'narrator-v',
    speakerId: 'ch1:林三',
  }

  it('首次被 400 拒收 → 服务内剥 instruction、切 fallbackVoice 重试成功，回执带 degraded', async () => {
    const warnings: string[] = []
    setLogSink({
      info: () => undefined,
      warn: (...args: unknown[]) => {
        warnings.push(args.map(String).join(' '))
      },
      error: () => undefined,
    })
    try {
      const scripted = scriptedSpeech(async (_request, index) => {
        if (index === 1) throw new Error('HTTP 400: external-option-unsupported (voice / speechInstruction)')
        return { data: Buffer.from([9, 9]), contentType: 'audio/mpeg', appliedRate: 1 }
      })
      const { svc } = await setup({
        fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
        speechSynthesis: () => scripted.speech,
      })

      const receipt = await svc.synthesize(degradedRequest)
      expect(receipt.key).toMatch(/^[0-9a-f]{32}$/)
      expect(receipt.degraded?.reason).toContain('400')
      expect(receipt.degraded).toMatchObject({
        fellBackToNarrator: true,
        usedVoice: 'narrator-v',
      })
      expect(scripted.calls, '恰好重试一次').toHaveLength(2)
      expect(scripted.calls[1]).toEqual({
        text: '“别走。”',
        voice: 'narrator-v',
        rate: 1,
      })
      expect(warnings.some((line) => line.includes('降级') && line.includes('ch1:林三'))).toBe(true)
    } finally {
      setLogSink(console)
    }
  })

  it('降级产物重听仍带黄标：剥参字节的侧车记住 degraded，重试命中不再打上游', async () => {
    const scripted = scriptedSpeech(async (request) => {
      if (request.instruction !== undefined || request.voice === 'character-v') {
        throw new Error('HTTP 400: external-option-unsupported (voice / speechInstruction)')
      }
      return { data: Buffer.from([9, 9]), contentType: 'audio/mpeg', appliedRate: 1 }
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })

    const first = await svc.synthesize(degradedRequest)
    expect(first.degraded?.fellBackToNarrator).toBe(true)

    const second = await svc.synthesize(degradedRequest)
    expect(second.key).toBe(first.key)
    expect(second.degraded, '重听命中缓存也要带黄标').toMatchObject({
      fellBackToNarrator: true,
      usedVoice: 'narrator-v',
    })
    // 第 2 次角色请求仍被拒，但剥参重试命中缓存：上游只见过两次失败 + 第一次重试成功
    expect(scripted.calls).toHaveLength(3)
  })

  it('只有指令没有自定义音色：重试只剥 instruction，不凭空改旁白音色', async () => {
    const scripted = scriptedSpeech(async (request, index) => {
      if (index === 1) throw new Error('HTTP 422: speechInstruction not supported')
      expect(request.voice).toBe('narrator-v')
      return { data: Buffer.from([1]), contentType: 'audio/wav', appliedRate: 1 }
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    const receipt = await svc.synthesize({
      engineId: 'cordis:speechSynthesis',
      text: '一段',
      rate: 1,
      voice: 'narrator-v',
      instruction: '开心',
      fallbackVoice: 'narrator-v',
    })
    expect(receipt.degraded?.fellBackToNarrator).toBe(true)
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.calls[1]).toEqual({ text: '一段', voice: 'narrator-v', rate: 1 })
  })

  it('未选旁白音色时角色音色被拒：剥掉角色 voice 按引擎缺省音色重试一次', async () => {
    const scripted = scriptedSpeech(async (request, index) => {
      if (index === 1) throw new Error('HTTP 400: invalid voice')
      expect(request.voice, '角色 voice 必须剥掉，不能拿同一个参数再撞一次').toBeUndefined()
      return { data: Buffer.from([1]), contentType: 'audio/wav', appliedRate: 1 }
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    const receipt = await svc.synthesize({
      engineId: 'cordis:speechSynthesis',
      text: '“别走。”',
      rate: 1,
      voice: 'character-v',
      speakerId: 'ch1:林三',
    })
    expect(receipt.degraded?.fellBackToNarrator).toBe(true)
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.calls[1]).toEqual({ text: '“别走。”', rate: 1 })
  })

  it('5xx 是整源不可用，不冒充参数拒收：一次都不重试', async () => {
    const scripted = scriptedSpeech(async () => {
      throw new Error('HTTP 503: voice service unavailable')
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    await expect(
      svc.synthesize({
        engineId: 'cordis:speechSynthesis',
        text: '“别走。”',
        rate: 1,
        voice: 'character-v',
        speakerId: 'ch1:林三',
      }),
    ).rejects.toMatchObject({ code: 'TTS_UPSTREAM' })
    expect(scripted.calls, '整源不可用不该白打一次降级重试').toHaveLength(1)
  })

  it('VoiceDesign 提示词被拒：剥提示词并按旁白音色重试（导出也守不变量 7）', async () => {
    const scripted = scriptedSpeech(async (request, index) => {
      if (index === 1) throw new Error('HTTP 400: voiceDesignPrompt not supported')
      expect(request.voiceDesignPrompt).toBeUndefined()
      expect(request.voice).toBe('narrator-v')
      return { data: Buffer.from([1]), contentType: 'audio/wav', appliedRate: 1 }
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    const receipt = await svc.synthesize({
      engineId: 'cordis:speechSynthesis',
      text: '一段',
      rate: 1,
      voiceDesignPrompt: 'A deep male voice for a leading character',
      fallbackVoice: 'narrator-v',
    })
    expect(receipt.degraded?.fellBackToNarrator).toBe(true)
    expect(scripted.calls).toHaveLength(2)
    expect(scripted.calls[1]?.voiceDesignPrompt).toBeUndefined()
  })

  it('连旁白兜底也失败 → 抛兜底失败进入正常错误计数（只重试一次，不无限降级）', async () => {
    const scripted = scriptedSpeech(async (_request, index) => {
      throw new Error(index === 1 ? 'HTTP 400: invalid voice' : 'HTTP 500: narrator upstream down')
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    const err = await rejectionOf(() => svc.synthesize(degradedRequest))
    expect(err.code).toBe('TTS_UPSTREAM')
    expect(err.message).toContain('narrator upstream down')
    expect(scripted.calls).toHaveLength(2)
  })

  it('鉴权 / 额度 / 5xx 不是单片参数问题：不降级、不剥旁白', async () => {
    for (const message of ['HTTP 401: unauthorized', 'HTTP 429: quota exceeded', 'HTTP 500: upstream exploded']) {
      const scripted = scriptedSpeech(async () => {
        throw new Error(message)
      })
      const { svc } = await setup({
        fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
        speechSynthesis: () => scripted.speech,
      })
      await rejectionOf(() => svc.synthesize(degradedRequest))
      expect(scripted.calls, message).toHaveLength(1)
    }
  })

  it('取消不是降级：取消后不重试，原样交回取消理由', async () => {
    const reason = new Error('这一段不要了')
    const gate: { release: (() => void) | null } = { release: null }
    const scripted = scriptedSpeech(async (_request, index) => {
      expect(index).toBe(1)
      return new Promise((_resolve, reject) => {
        gate.release = () => {
          reject(reason)
        }
      })
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    const caller = new AbortController()
    const pending = svc.synthesize(degradedRequest, { signal: caller.signal })
    await vi.waitFor(() => {
      expect(gate.release).not.toBeNull()
    })
    caller.abort(reason)
    const release = gate.release
    if (release === null) throw new Error('取消闸未就绪')
    release()
    await expect(pending).rejects.toBe(reason)
    expect(scripted.calls).toHaveLength(1)
  })

  it('没有可剥离的前提（无 instruction 且音色就是旁白）→ 首次失败不重试', async () => {
    const scripted = scriptedSpeech(async () => {
      throw new Error('HTTP 400: invalid voice')
    })
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      speechSynthesis: () => scripted.speech,
    })
    await rejectionOf(() =>
      svc.synthesize({
        engineId: 'cordis:speechSynthesis',
        text: '一段',
        rate: 1,
        voice: 'narrator-v',
        fallbackVoice: 'narrator-v',
      }),
    )
    expect(scripted.calls).toHaveLength(1)
  })
})

describe('TtsService sourcesView()', () => {
  it('内置 + 浏览器直出 + 注册表引擎；cordis 缺席不列', async () => {
    const { engines, svc } = await setup({ fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher })
    await engines.put('http:1', { name: '甲', url: 'http://x.test/tts' })
    const sources = (await svc.sourcesView()).sources
    // 展示名只属于订阅数据：http 行带订阅名；插件自有源（内置/浏览器）不带 name（归 client 文案）。
    // 内置行也不带 voices：端点不读音色（见 `BUILTIN_TTS_ENGINES` 的实测注），界面因此不渲染音色行。
    expect(sources).toStrictEqual([
      {
        id: 'builtin:baidu',
        kind: 'builtin',
        // 内置百度：单缺省音色、无指令/标签/语速/音色设计位（`profileOf` 的唯一判据）
        profile: {
          tier: 'T0',
          voiceCountSameLang: 1,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: '867e431003a8bfb1',
        },
      },
      {
        id: 'browser:local',
        kind: 'browser',
        // 浏览器直出固定 T0；清单这层拿不到系统语音表，故同语种计数是 0（分档不依赖它）
        profile: {
          tier: 'T0',
          voiceCountSameLang: 0,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: '02a2fc08b0245eea',
        },
      },
      {
        id: 'http:1',
        name: '甲',
        kind: 'http',
        // 订阅没声明音色、URL 不消费 speakVoice/speakSpeed → T0
        profile: {
          tier: 'T0',
          voiceCountSameLang: 0,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: '02a2fc08b0245eea',
        },
      },
    ])
    expect(sources.filter((s) => s.kind !== 'http').every((s) => !('name' in s))).toBe(true)
  })

  it('cordis 源：在场时列出音色表并走 getter 合成；卸装后除名、未缓存段缺席', async () => {
    const speechCalls: Array<{ text: string; voice?: string; rate?: number }> = []
    const speech: LegacySpeech = {
      ready: true,
      voices: [{ id: 'v1', name: '音色一' }],
      async synthesize(req) {
        speechCalls.push(req)
        return { data: Buffer.from([9, 9]), contentType: 'audio/mpeg', appliedRate: 1 }
      },
    }
    let current: LegacySpeech | undefined = speech
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
      speechSynthesis: () => current,
    })

    // 音色名是服务数据，照实透传；源自身的展示名不落服务端（客户端按 kind/id 取词）。
    expect(
      must(
        (await svc.sourcesView()).sources.find((s) => s.kind === 'cordis'),
        'cordis 源',
      ),
    ).toStrictEqual({
      id: 'cordis:speechSynthesis',
      kind: 'cordis',
      voices: [{ id: 'v1', name: '音色一' }],
      profile: {
        tier: 'T0',
        voiceCountSameLang: 1,
        instructionKind: 'free',
        hasAudioTags: false,
        hasServerRate: true,
        hasVoiceDesign: true,
        profileFingerprint: '297706492ce294d9',
      },
    })

    const receipt = await svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '你好', rate: 1.2, voice: 'v1' })
    expect(receipt.key).toMatch(/^[0-9a-f]{32}$/)
    expect(speechCalls).toEqual([{ text: '你好', rate: 1.2, voice: 'v1' }])

    // 同一段命中缓存，服务不再被调用
    await svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '你好', rate: 1.2, voice: 'v1' })
    expect(speechCalls).toHaveLength(1)

    // 服务卸装：源列表除名；没缓存的段按 TTS_ENGINE_MISSING 失败（getter 每次调用重查）
    current = undefined
    expect((await svc.sourcesView()).sources.some((s) => s.kind === 'cordis')).toBe(false)
    const err = await rejectionOf(() => svc.synthesize({ engineId: 'cordis:speechSynthesis', text: '另一段', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_MISSING')
  })

  it('宿主 textToSpeech 未就绪：清单不列它，但 sourceHealth 把修法交出去（不冒充「未检测到」）', async () => {
    const provider = {
      id: 'deepseek',
      name: 'DeepSeek',
      location: 'cloud',
      audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
      maxCharacters: 100,
      voices: ['v1'],
      voice: 'v1',
      availability: { phase: 'unavailable', reason: 'sign-in-required' },
    }
    const { svc } = await setup({
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
      readService: () => ({
        snapshot: () => ({ selected: 'deepseek', providers: [provider] }),
        resolve: () => {
          throw new Error('未就绪的源不该走到合成')
        },
        synthesize: async function* () {
          yield new Uint8Array()
        },
      }),
    })
    const view = await svc.sourcesView()
    // 清单的承诺不变：列出的都在此刻可用
    expect(view.sources.some((source) => source.id === HOST_TTS_SERVICE_ID)).toBe(false)
    const health = view.sourceHealth?.[HOST_TTS_SERVICE_ID]
    expect(health?.state).toBe('not-ready')
    expect(health?.state === 'not-ready' ? health.reason : '').toContain('sign-in-required')
    // 起播按具名原因失败（503 那一档），不是「引擎不存在」也不是 500
    const err = await rejectionOf(() => svc.synthesize({ engineId: HOST_TTS_SERVICE_ID, text: '你好', rate: 1 }))
    expect(err.code).toBe('TTS_ENGINE_UNAVAILABLE')
    expect(err.message).toContain('sign-in-required')
  })

  it('宿主 textToSpeech 抛 rate-limited / quota-exceeded（通用文案含 failed）：不触发参数降级重试', async () => {
    for (const [failureCode, expectedCode] of [
      ['rate-limited', 'TTS_UPSTREAM'],
      ['quota-exceeded', 'TTS_ENGINE_UNAVAILABLE'],
    ] as const) {
      let synthCalls = 0
      const provider = {
        id: 'xiaomi-mimo-tts',
        name: 'Xiaomi MiMo',
        location: 'cloud',
        audio: { encoding: 'pcm-s16le', sampleRate: 24_000 },
        maxCharacters: 100,
        voices: ['v1', 'v2'],
        voice: 'v1',
        availability: { phase: 'ready' },
      }
      const { svc } = await setup({
        fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
        readService: () => ({
          snapshot: () => ({ selected: 'xiaomi-mimo-tts', providers: [provider] }),
          resolve: (input: { text: string; voice: string }) => ({ provider: { info: provider }, input }),
          synthesize: async function* () {
            synthCalls += 1
            yield* []
            throw Object.assign(new Error('Voice Studio speech synthesis failed.'), { code: failureCode })
          },
        }),
      })
      const err = await rejectionOf(() =>
        svc.synthesize({
          engineId: HOST_TTS_SERVICE_ID,
          text: '“别走。”',
          rate: 1,
          voice: 'v2',
          fallbackVoice: 'v1',
          speakerId: 'hero',
        }),
      )
      expect(err.code, failureCode).toBe(expectedCode)
      expect(err.message, failureCode).toContain(failureCode)
      expect(synthCalls, `${failureCode} 整源受限，不应剥参重试`).toBe(1)
    }
  })

  it('缓存保护跟随音频读取：synthesize 不 pin，openAudio 读期间 pin、流结束即释放', async () => {
    const dir = await makeTempDir('novel-tts-pin-')
    const cache = new TtsAudioCache(path.join(dir, 'cache', 'tts'), 10_000_000)
    let released = 0
    const originalPin = cache.pin.bind(cache)
    const pinSpy = vi.spyOn(cache, 'pin').mockImplementation((key: string) => {
      const release = originalPin(key)
      return () => {
        release()
        released += 1
      }
    })
    const engines = trackService(await TtsEngineRegistry.load(dir))
    const svc = new TtsService({
      cache,
      engines,
      fetcher: mockFetcher(() => pageOf(WAV, 'audio/mpeg')).fetcher,
      jsTimeoutMs: 2_000,
    })

    const first = await svc.synthesize({ engineId: 'builtin:baidu', text: '保活片段', rate: 1 })
    const second = await svc.synthesize({ engineId: 'builtin:baidu', text: '保活片段', rate: 1 })
    expect(second.key).toBe(first.key)
    expect(pinSpy, '合成（含命中）不自己 pin：否则每次命中续期 TTL，淘汰永远轮不到它').not.toHaveBeenCalled()

    const resource = must(await svc.openAudio(second.key), '音频读口')
    expect(pinSpy, '读取期间 pin 住这一条').toHaveBeenCalledTimes(1)
    expect(released, '流未结束前不释放').toBe(0)
    for await (const chunk of resource.stream) void chunk
    expect(released, '流结束（end/close）即释放').toBe(1)
  })
})

it('宿主语音源同键在途合并；供应商（作用域）变了就换缓存键', async () => {
  let provider = 'one'
  let count = 0
  const hostService = {
    capabilities: () => ({
      provider: 'mock-provider' as const,
      formats: ['wav'] as const,
      providers: [
        {
          id: 'mock-provider' as const,
          configured: true,
          ready: true,
          selectedModel: 'mock-model',
          selectedVoice: '',
          maxTextLength: 1000,
          models: [
            {
              id: 'mock-model',
              voices: [],
              customVoice: true,
              voiceDesign: false,
              speechInstruction: true,
              audioTags: false,
              voiceRate: false,
              streaming: true,
              duplex: false,
            },
          ],
        },
      ],
    }),
    prepareSynthesis: () => ({
      provider: 'mock-provider',
      format: 'wav',
      engineRevision: 1,
      configFingerprint: provider,
    }),
    synthesize: async () => {
      count++
      return { data: WAV, text: 'x', provider: 'mock-provider', format: 'wav', contentType: 'audio/wav' }
    },
  }
  const { svc } = await setup({
    fetcher: mockFetcher(() => pageOf(WAV, 'audio/wav')).fetcher,
    readService: (name) => (name === 'speechSynthesis' ? hostService : undefined),
  })
  const req = { engineId: CORDIS_TTS_ENGINE_ID, text: '同一句', rate: 1 }
  const [first, second] = await Promise.all([svc.synthesize(req), svc.synthesize(req)])
  expect(first.key).toBe(second.key)
  expect(count).toBe(1)
  provider = 'two'
  expect((await svc.synthesize(req)).key).not.toBe(first.key)
})
