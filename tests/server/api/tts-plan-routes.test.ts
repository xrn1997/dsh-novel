import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { NARRATOR_ENTITY_ID } from '@dsh-novel/server/services/tts/planner/types.js'
import type { LegacySpeech } from '../../support/fake-speech-service.js'
import { legacyReadService } from '../../support/fake-speech-service.js'
import { bodies, CORDIS_TTS_ENGINE_ID, NOVEL_API_PREFIX, queries, ROUTES } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan, TtsMode, TtsSourceProfile } from '@dsh-novel/shared/wire.js'
import { makeTempDir, trackService } from '../../temp-dir.js'
import { must } from '../../support/fixture.js'
import { errorOf, requestUrl, startServer, valueOf } from './helpers.js'

/**
 * `GET /tts/plan` 的集成钉子：章计划由 ReadingService 生成并进 PlanStore，路由只做 query 解析。
 * 源与正文字段走与阅读面相同的抓取管线（不新造抓章通道），引擎用能消费音色的 T1 订阅。
 */

const BASE = 'https://plan.example'
const BOOK_URL = `${BASE}/book/1/`
const TOC_HTML = '<html><body><div class="ch"><a href="/c/1.html">第一章</a></div></body></html>'
const CONTENT_HTML = [
  '<html><body><div id="content">',
  '第一段旁白。<p>“你来了。”他怒道。</p><p>“嗯。”我答。</p><p>后来谁也没说话。</p>',
  '</div></body></html>',
].join('')

const BASE2 = 'https://plan2.example'
const TOC2_HTML = [
  '<html><body>',
  '<div class="ch"><a href="/c/2-1.html">第一章</a></div>',
  '<div class="ch"><a href="/c/2-2.html">第二章</a></div>',
  '</body></html>',
].join('')
const CONTENT2_1 = '<html><body><div id="content"><p>陆仁说道：“你走吧。”</p></div></body></html>'
const CONTENT2_2 = '<html><body><div id="content"><p>“快走！”</p></div></body></html>'

const BASE3 = 'https://plan3.example'
const TOC3_HTML = [
  '<html><body>',
  '<div class="ch"><a href="/c/3-1.html">第一章</a></div>',
  '<div class="ch"><a href="/c/3-2.html">第二章</a></div>',
  '</body></html>',
].join('')
const CONTENT3_1 = '<html><body><div id="content"><p>陆仁说道：“你走吧。”</p></div></body></html>'
const CONTENT3_2 = '<html><body><div id="content"><p>苏晴说道：“快走！”</p></div></body></html>'

const BASE4 = 'https://plan4.example'
const TOC4_HTML = '<html><body><div class="ch"><a href="/c/4-1.html">第一章</a></div></body></html>'
const CONTENT4_1 = '<html><body><div id="content"><p>苏晴说道：“你来了。”</p></div></body></html>'

const BASE5 = 'https://plan5.example'
const TOC5_HTML = [
  '<html><body>',
  '<div class="ch"><a href="/c/5-1.html">第一章</a></div>',
  '<div class="ch"><a href="/c/5-2.html">第二章</a></div>',
  '</body></html>',
].join('')
const CONTENT5_1 = '<html><body><div id="content"><p>陆仁说道：“你走吧。”</p></div></body></html>'
const CONTENT5_2 = '<html><body><div id="content"><p>“快走！”</p></div></body></html>'

const rawSource = {
  bookSourceName: '计划源',
  bookSourceUrl: BASE,
  ruleTocUrl: `${BASE}/book/1/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const rawSource2 = {
  bookSourceName: '接续源',
  bookSourceUrl: BASE2,
  ruleTocUrl: `${BASE2}/book/2/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const rawSource3 = {
  bookSourceName: '复听源',
  bookSourceUrl: BASE3,
  ruleTocUrl: `${BASE3}/book/3/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const rawSource4 = {
  bookSourceName: '改名源',
  bookSourceUrl: BASE4,
  ruleTocUrl: `${BASE4}/book/4/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const rawSource5 = {
  bookSourceName: '换轨源',
  bookSourceUrl: BASE5,
  ruleTocUrl: `${BASE5}/book/5/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

let svc: ReadingService, base: string, close: () => Promise<void>
let bookKey: string
let sourceId: string

const fetchImpl = async (input: Parameters<typeof globalThis.fetch>[0]): Promise<Response> => {
  const url = requestUrl(input)
  const body = url.includes('/c/5-1.html')
    ? CONTENT5_1
    : url.includes('/c/5-2.html')
      ? CONTENT5_2
      : url.includes('/book/5/')
        ? TOC5_HTML
        : url.includes('/book/4/')
          ? TOC4_HTML
          : url.includes('/c/4-1.html')
            ? CONTENT4_1
            : url.includes('/book/3/')
              ? TOC3_HTML
              : url.includes('/c/3-1.html')
                ? CONTENT3_1
                : url.includes('/c/3-2.html')
                  ? CONTENT3_2
                  : url.includes('/book/2/')
                    ? TOC2_HTML
                    : url.includes('/c/2-1.html')
                      ? CONTENT2_1
                      : url.includes('/c/2-2.html')
                        ? CONTENT2_2
                        : url.includes('/book/1/')
                          ? TOC_HTML
                          : url.includes('/c/1.html')
                            ? CONTENT_HTML
                            : null
  return body === null
    ? new Response('', { status: 404 })
    : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-tts-plan-api-')
  svc = trackService(await ReadingService.create({ dir, fetchImpl }))
  const imported = await svc.sources.importOne(rawSource)
  sourceId = must(imported.sourceId, '导入源 id')
  bookKey = BOOK_URL
  svc.shelf.add(bookKey, { sourceId, title: '计划之书', author: '某作者' })
  await svc.tts.speech.putEngine('http:plan', {
    name: '计划引擎',
    url: 'http://plan.example/tts?t={{java.encodeURI(speakText)}}&v={{speakVoice}}',
    contentType: 'audio/mpeg',
    voices: [
      { id: 'v1', name: '冰糖' },
      { id: 'v2', name: '白桦' },
    ],
  })
  ;({ base, close } = await startServer(svc))
})
afterAll(async () => {
  await svc.flush()
  await close()
})

describe('ReadingService.ttsPlanChapter', () => {
  it('T1 引擎 + expressive 请求 → 钳到 multi；分片带确定性音色指派，PlanStore 命中不重生成', async () => {
    const first = await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'expressive',
    })
    expect(first.effectiveTier).toBe('T1')
    expect(first.mode).toBe('multi')
    expect(first.chapterIndex).toBe(0)
    expect(first.identityKey, '书名 + 作者都是强身份').toMatch(/^[0-9a-f]{64}$/)
    expect(first.planKey).toMatch(/^[0-9a-f]{24}$/)
    expect(first.fragments.length).toBeGreaterThan(1)
    expect(first.fragments.every((fragment) => fragment.paragraphIndex >= 0)).toBe(true)
    // 不同角色分到不同音色；旁白不在指派表里
    const voices = first.castSummary.map((item) => item.voiceId).filter((id): id is string => id !== undefined)
    expect(new Set(voices).size).toBe(voices.length)
    const cast = first.castSummary.filter((item) => item.voiceId !== undefined)
    expect(
      cast.every((item) => item.voiceId !== 'v1'),
      '旁白音色不参与角色轮询',
    ).toBe(true)

    const second = await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    expect(second.planKey).toBe(first.planKey)
    expect(second.generatedAt).toBe(first.generatedAt)
  })

  it('换旁白音色 → 计划键变（voice 参与键与旁白避让）', async () => {
    const before = await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    // 同一本书换一章（目录只有一章，越界会失败）——这里改用不同引擎的画像指纹验另一条键位
    const otherProfile = await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v2',
      mode: 'multi',
    })
    // voice 影响旁白回避与角色音色分配（ADR-0081），切换旁白音色应产出新计划键避免与角色撞声
    expect(otherProfile.planKey).not.toBe(before.planKey)
  })

  it('本书保存的模式（/tts/cast PUT mode）成为后续计划默认档：客户端不传 mode 也照它切', async () => {
    await svc.tts.books.saveCast({ bookKey, engine: 'http:plan', mode: 'single' })
    const plan = await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
    })
    expect(plan.mode).toBe('single')
    expect(plan.fragments.length).toBeGreaterThan(0)
  })
})

describe('ReadingService.ttsPlanChapter：跨章 carry 接线', () => {
  it('顺序规划相邻章：章首无标签对白继承上一章说话人，并标 0.60 低置信', async () => {
    const imported = await svc.sources.importOne(rawSource2)
    const sourceId2 = must(imported.sourceId, '第二源 id')
    const key = `${BASE2}/book/2/`
    svc.shelf.add(key, { sourceId: sourceId2, title: '接续之书', author: '某作者' })

    const first = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    expect(first.fragments.some((fragment) => fragment.kind === 'dialogue')).toBe(true)

    const second = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 1,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    const dialogue = second.fragments.find((fragment) => fragment.kind === 'dialogue')
    expect(dialogue?.speakerName).toBe('陆仁')
    expect(dialogue?.confidence).toBeCloseTo(0.6, 2)
    expect(dialogue?.isLowConfidence).toBe(true)
  })
})

describe('ReadingService.ttsPlanChapter：复听旧章不拿旧指派', () => {
  it('读下一章把实体写进全局历史后，旧章计划失效并按最新历史重算', async () => {
    const imported = await svc.sources.importOne(rawSource3)
    const sourceId3 = must(imported.sourceId, '第三源 id')
    const key = `${BASE3}/book/3/`
    svc.shelf.add(key, { sourceId: sourceId3, title: '复听之书', author: '某作者' })

    const first = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    await new Promise((resolve) => setTimeout(resolve, 2))
    await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 1,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    const again = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    // 键不变（章文本与 graphRevision 都没动），变的是计划本身：旧章缓存已被入图动作失效
    expect(again.planKey).toBe(first.planKey)
    expect(again.generatedAt).toBeGreaterThan(first.generatedAt)
  })
})

describe('ReadingService.shelfPatch：改名后的图谱迁移', () => {
  it('改书名后，旧身份上的人工纠错随新身份可读', async () => {
    const imported = await svc.sources.importOne(rawSource4)
    const sourceId4 = must(imported.sourceId, '第四源 id')
    const key = `${BASE4}/book/4/`
    svc.shelf.add(key, { sourceId: sourceId4, title: '旧名之书', author: '某作者' })
    await svc.tts.books.saveCastConstraint({
      bookKey: key,
      engine: 'http:plan',
      action: 'add',
      constraintId: 'c-rename',
      constraint: { kind: 'alias', a: '苏晴', b: '苏晴儿' },
    })

    svc.shelf.patch(key, { title: '新名之书' })
    await svc.flush()

    const view = await svc.tts.books.bookCast({ bookKey: key, engineId: 'http:plan' })
    expect(view.identity.title).toBe('新名之书')
    expect(view.constraints.map((constraint) => constraint.id)).toContain('c-rename')
  })

  it('改名后跨章 carry 一并换轨：新身份上的下一章仍继承上一章说话人，旧计划键不复用', async () => {
    const imported = await svc.sources.importOne(rawSource5)
    const sourceId5 = must(imported.sourceId, '第五源 id')
    const key = `${BASE5}/book/5/`
    svc.shelf.add(key, { sourceId: sourceId5, title: '迁移之书', author: '某作者' })

    const before = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    svc.shelf.patch(key, { title: '迁移之书·新' })
    await svc.flush()

    const second = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 1,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    const dialogue = second.fragments.find((fragment) => fragment.kind === 'dialogue')
    expect(dialogue?.speakerName).toBe('陆仁')
    expect(dialogue?.confidence).toBeCloseTo(0.6, 2)

    const after = await svc.tts.books.planChapter({
      bookKey: key,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    // 计划键含身份串：换轨后旧键不再复用
    expect(after.planKey).not.toBe(before.planKey)
  })
})

describe('GET /tts/plan', () => {
  it('query → 同一份计划；缺 bookKey → 400', async () => {
    const query = queries.ttsPlan({
      bookKey,
      chapterIndex: 0,
      engineId: 'http:plan',
      voice: 'v1',
      mode: 'multi',
    })
    const plan = await valueOf<TtsChapterPlan>(await fetch(`${base}${NOVEL_API_PREFIX}/${query}`))
    expect(plan.bookKey).toBe(bookKey)
    expect(plan.mode).toBe('multi')
    expect(plan.fragments.length).toBeGreaterThan(0)

    const missing = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsPlan.path}?chapter=0&engine=http%3Aplan`)
    expect(missing.status).toBe(400)
    expect((await errorOf(missing)).message).toContain('bookKey')
  })

  it('非法 chapter / mode → 400（query 形状在 dispatch 收口）', async () => {
    for (const query of [
      `bookKey=${encodeURIComponent(bookKey)}&chapter=-1&engine=http%3Aplan`,
      `bookKey=${encodeURIComponent(bookKey)}&chapter=abc&engine=http%3Aplan`,
      `bookKey=${encodeURIComponent(bookKey)}&chapter=0&engine=http%3Aplan&mode=calm`,
    ]) {
      const res = await fetch(`${base}${NOVEL_API_PREFIX}/${ROUTES.ttsPlan.path}?${query}`)
      expect(res.status, query).toBe(400)
    }
  })
})

/**
 * 模式语义缺陷的钉子：同一 T2 引擎下，用户通过 `/tts/cast` 选更低档的模式后，
 * `ttsPlanChapter` 必须按 `(profile, mode)` 收窄出的有效档案规划——不能拿 T2 画像
 * 继续切多角色 / 下发语气指令。T2 引擎用 cordis 源替身（能力位与音色表同一份读数）。
 */
describe('T2 引擎 + 本书模式：计划按收窄后的有效档案出片', () => {
  const engineId = CORDIS_TTS_ENGINE_ID
  const voices = [
    { id: 'v1', name: '甲' },
    { id: 'v2', name: '乙' },
  ]
  const t2Profile: TtsSourceProfile = {
    tier: 'T2',
    voiceCountSameLang: 2,
    instructionKind: 'free',
    hasAudioTags: false,
    hasServerRate: false,
    hasVoiceDesign: false,
    profileFingerprint: '2030e5f0138cfcb4',
  }
  let t2svc: ReadingService, t2base: string, t2close: () => Promise<void>, t2bookKey: string

  beforeAll(async () => {
    const dir = await makeTempDir('novel-tts-plan-t2-')
    const speech: LegacySpeech = {
      voices,
      profile: t2Profile,
      ready: true,
      synthesize: async () => ({ data: Buffer.from([0x49, 0x44, 0x33]), appliedRate: 1 }),
    }
    t2svc = trackService(
      await ReadingService.create({
        dir,
        fetchImpl,
        tts: { readService: legacyReadService(() => speech) },
      }),
    )
    const imported = await t2svc.sources.importOne(rawSource)
    t2bookKey = BOOK_URL
    t2svc.shelf.add(t2bookKey, {
      sourceId: must(imported.sourceId, 'T2 导入源 id'),
      title: '计划之书',
      author: '某作者',
    })
    ;({ base: t2base, close: t2close } = await startServer(t2svc))
  })
  afterAll(async () => {
    await t2svc.flush()
    await t2close()
  })

  async function saveMode(mode: TtsMode): Promise<void> {
    const res = await fetch(`${t2base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey: t2bookKey, engine: engineId, mode })),
    })
    expect(res.status).toBe(200)
  }

  async function fetchPlan(): Promise<TtsChapterPlan> {
    return valueOf<TtsChapterPlan>(
      await fetch(`${t2base}${NOVEL_API_PREFIX}/${queries.ttsPlan({ bookKey: t2bookKey, chapterIndex: 0, engineId })}`),
    )
  }

  it('single → T0：整段单声旁白，不切角色、不指派角色音色、不下发指令', async () => {
    await saveMode('single')
    const plan = await fetchPlan()
    expect(plan.mode).toBe('single')
    expect(plan.effectiveTier).toBe('T0')
    expect(plan.fragments.length).toBeGreaterThan(1)
    expect(plan.fragments.every((fragment) => fragment.kind === 'narration')).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.speakerId === NARRATOR_ENTITY_ID)).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.voiceId === undefined)).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.instruction === undefined)).toBe(true)
    expect(plan.castSummary).toStrictEqual([])
  })

  it('multi → T1：多角色分片与音色指派照旧，但 instruction 一个都不发', async () => {
    await saveMode('multi')
    const plan = await fetchPlan()
    expect(plan.mode).toBe('multi')
    expect(plan.effectiveTier).toBe('T1')
    expect(plan.fragments.some((fragment) => fragment.kind === 'dialogue')).toBe(true)
    expect(plan.castSummary.length).toBeGreaterThan(0)
    expect(plan.castSummary.some((item) => item.voiceId !== undefined)).toBe(true)
    expect(plan.fragments.every((fragment) => fragment.instruction === undefined)).toBe(true)
  })

  it('expressive → T2：保留原画像与逐片语气指令', async () => {
    await saveMode('expressive')
    const plan = await fetchPlan()
    expect(plan.mode).toBe('expressive')
    expect(plan.effectiveTier).toBe('T2')
    expect(plan.fragments.some((fragment) => fragment.instruction !== undefined)).toBe(true)
  })

  it('GET /tts/cast：按引擎真实能力档位钳位返回 mode（T0 引擎不回传 expressive/multi）', async () => {
    await fetch(`${t2base}${NOVEL_API_PREFIX}/${ROUTES.ttsCastPut.path}`, {
      method: ROUTES.ttsCastPut.method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodies.ttsCastPut({ bookKey: t2bookKey, engine: 'builtin:baidu', mode: 'expressive' })),
    })
    const cast = await valueOf<{ mode: TtsMode }>(
      await fetch(`${t2base}${NOVEL_API_PREFIX}/${queries.ttsCast({ bookKey: t2bookKey, engineId: 'builtin:baidu' })}`),
    )
    expect(cast.mode).toBe('single')
  })
})
