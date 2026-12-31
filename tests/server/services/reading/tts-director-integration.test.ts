import { describe, expect, it, vi } from 'vitest'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { deferred } from '../../../support/async.js'
import { resolveConfig } from '@dsh-novel/server/config.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { DirectorLlmClient } from '@dsh-novel/server/services/tts/director/llm-bridge.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { must } from '../../../support/fixture.js'
import { requestUrl } from '../../api/helpers.js'

/**
 * 导演门面集成：`ttsPlanChapter` 只排后台导演、**不等模型**；回执落地后 PlanStore 的同一
 * `planKey` 抬 `planVersion` 并把低置信度片段修补掉。默认关闭与宿主 llm 缺席由插件单测覆盖，
 * 这里钉住「接线 + 零首句阻塞」这条真实链路。
 */

const BASE = 'https://director-reading.example'
const BOOK_URL = `${BASE}/book/1/`
const TOC_HTML =
  '<html><body><div class="ch"><a href="/c/1.html">第一章</a></div><div class="ch"><a href="/c/2.html">第二章</a></div><div class="ch"><a href="/c/3.html">第三章</a></div></body></html>'
const CONTENT_HTML = [
  '<html><body><div id="content">',
  '夜色很浓。<p>“你来了。”</p><p>“嗯。”</p><p>后来谁也没说话。</p>',
  '</div></body></html>',
].join('')
const CONTENT_HTML_2 = [
  '<html><body><div id="content">',
  '<p>苏晴说道：“走吧。”</p>',
  '<p>林远站在门外。</p>',
  '<p>王强说道：“来了。”</p>',
  '</div></body></html>',
].join('')
const CONTENT_HTML_3 = [
  '<html><body><div id="content">',
  '<p>苏晴说道：“走吧。”</p>',
  '<p>王强说道：“来了。”</p>',
  '<p>“嗯。”</p>',
  '<p>“真的吗？”</p>',
  '<p>“去看看。”</p>',
  '<p>“谁在外面？”</p>',
  '</div></body></html>',
].join('')

const rawSource = {
  bookSourceName: '导演源',
  bookSourceUrl: BASE,
  ruleTocUrl: `${BASE}/book/1/`,
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

const fetchImpl = async (input: Parameters<typeof globalThis.fetch>[0]): Promise<Response> => {
  const url = requestUrl(input)
  const body = url.includes('/book/1/')
    ? TOC_HTML
    : url.includes('/c/1.html')
      ? CONTENT_HTML
      : url.includes('/c/2.html')
        ? CONTENT_HTML_2
        : url.includes('/c/3.html')
          ? CONTENT_HTML_3
          : null
  return body === null
    ? new Response('', { status: 404 })
    : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

/** 可控模型面：测试自己决定什么时候放行，`ttsPlanChapter` 必须在此之前就返回。 */
function controlledClient(): {
  client: DirectorLlmClient
  calls: { prompt: string; signal: AbortSignal }[]
  resolve: (value: string) => void
} {
  const calls: { prompt: string; signal: AbortSignal }[] = []
  let release: ((value: string) => void) | null = null
  const client: DirectorLlmClient = {
    complete(prompt, opts) {
      calls.push({ prompt, signal: opts.signal })
      return new Promise<string>((resolve) => {
        release = resolve
      })
    },
  }
  return {
    client,
    calls,
    resolve: (value: string) => {
      release?.(value)
    },
  }
}

async function makeDirector(fetcher = fetchImpl) {
  const llm = controlledClient()
  const dir = await makeTempDir('novel-director-reading-')
  const svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: fetcher,
      config: resolveConfig({
        ttsDirectorEnabled: true,
        ttsDirectorProvider: 'test-provider',
        ttsDirectorModel: 'test-model',
        ttsDirectorTimeoutMs: 8000,
        ttsDirectorMaxFragments: 40,
      }),
      directorLlm: () => llm.client,
    }),
  )
  const imported = await svc.sources.importOne(rawSource)
  const sourceId = must(imported.sourceId, '导入源 id')
  const bookKey = BOOK_URL
  svc.shelf.add(bookKey, { sourceId, title: '导演之书', author: '某作者' })
  await svc.tts.speech.putEngine('http:director', {
    name: '导演引擎',
    url: 'http://director.example/tts?t={{java.encodeURI(speakText)}}&v={{speakVoice}}',
    contentType: 'audio/mpeg',
    voices: [
      { id: 'v1', name: '冰糖' },
      { id: 'v2', name: '白桦' },
    ],
  })
  return { svc, bookKey, sourceId, llm, dir }
}

async function derivedFiles(dir: string): Promise<string[]> {
  const files = await readdir(dir, { recursive: true })
  const data = files.filter(
    (file) => /^tts-(graph|plans)$/.test(file.split(path.sep)[0] ?? '') && file.endsWith('.json'),
  )
  return Promise.all(data.sort().map(async (file) => file + (await readFile(path.join(dir, file), 'utf8'))))
}

describe('ReadingService × 章节导演', () => {
  it('读取演员表期间移除作品，旧书名不会重新出现在同作者的改名候选中', async () => {
    const { svc, bookKey, sourceId } = await makeDirector()
    const engineId = 'http:director'
    const cast = svc.tts.books.bookCast({ bookKey, engineId })
    await Promise.all([svc.shelf.removeBook(bookKey), expect(cast).rejects.toThrow(/书架/)])
    const other = `${BASE}/new/`
    svc.shelf.add(other, { sourceId, title: '导演之书续篇', author: '某作者' })
    expect((await svc.tts.books.bookCast({ bookKey: other, engineId })).titleRewriteSuggestions).toEqual([])
  })

  it('跨源共享同一章计划，来回切换与移除一个架位都只返回当前书键', async () => {
    const { svc, bookKey, sourceId } = await makeDirector()
    const other = `${BASE}/same-title/`
    svc.shelf.add(other, { sourceId, title: '导演之书', author: '某作者' })
    const plan = (key: string) =>
      svc.tts.books.planChapter({ bookKey: key, chapterIndex: 1, engineId: 'builtin:baidu' })
    const first = await plan(bookKey)
    expect(await plan(other)).toMatchObject({ planKey: first.planKey, bookKey: other })
    expect(await plan(bookKey)).toMatchObject({ planKey: first.planKey, bookKey })
    await svc.shelf.removeBook(bookKey)
    expect(await plan(other)).toMatchObject({ planKey: first.planKey, bookKey: other })
  })

  it('改名迁移未完成时重新加入原作，两个架位都保留用户的听书偏好', async () => {
    const { svc, bookKey, sourceId } = await makeDirector()
    const other = `${BASE}/other/`
    const engine = 'http:director'
    await svc.tts.books.saveCast({ bookKey, engine, mode: 'single' })
    svc.shelf.patch(bookKey, { title: '修订版' })
    svc.shelf.add(other, { sourceId, title: '导演之书', author: '某作者' })
    await svc.flush()
    for (const key of [bookKey, other]) {
      expect(await svc.tts.books.bookCast({ bookKey: key, engineId: engine, lite: true }), key).toMatchObject({
        mode: 'single',
      })
    }
  })

  it.each(['移除', '移除再加', '改名再改回'])('%s后，迟到的正文不能写回旧章计划和图谱', async (action) => {
    const started = deferred<undefined>()
    const resume = deferred<undefined>()
    const { svc, bookKey, sourceId, dir } = await makeDirector(async (input) => {
      if (requestUrl(input).includes('/c/2.html')) {
        started.resolve(undefined)
        await resume.promise
      }
      return fetchImpl(input)
    })
    const pending = svc.tts.books.planChapter({ bookKey, chapterIndex: 1, engineId: 'builtin:baidu' })
    await started.promise
    if (action === '改名再改回') {
      svc.shelf.patch(bookKey, { title: '另一部作品' })
      svc.shelf.patch(bookKey, { title: '导演之书' })
      await svc.flush()
    } else {
      await svc.shelf.removeBook(bookKey)
      if (action === '移除再加') svc.shelf.add(bookKey, { sourceId, title: '导演之书', author: '某作者' })
    }
    const before = await derivedFiles(dir)
    resume.resolve(undefined)
    await expect(pending).rejects.toThrow(/书架|身份/)
    await svc.flush()
    expect(await derivedFiles(dir)).toEqual(before)
  })

  it('AI 整理等待模型期间移除最后一个架位，不写回迟到的角色', async () => {
    const { svc, bookKey, llm, dir } = await makeDirector()
    const pending = svc.tts.books.organizeCast({ bookKey, engine: 'http:director', chapterIndex: 1 })
    await vi.waitFor(() => expect(llm.calls.length).toBe(1))
    await svc.shelf.removeBook(bookKey)
    llm.resolve(JSON.stringify({ newEntities: [{ name: '药老', gender: 'male' }] }))
    await expect(pending).rejects.toThrow(/书架/)
    await svc.flush()
    expect(await derivedFiles(dir)).toEqual([])
  })

  it('先返回带 directorPending 的规则计划，模型迟到才抬 planVersion 修补', async () => {
    const { svc, bookKey, llm } = await makeDirector()
    const params = {
      bookKey,
      chapterIndex: 0,
      engineId: 'http:director',
      voice: 'v1',
      mode: 'expressive' as const,
    }
    const [first, concurrent] = await Promise.all([
      svc.tts.books.planChapter(params),
      svc.tts.books.planChapter(params),
    ])
    expect(concurrent).toMatchObject({ planKey: first.planKey, directorPending: true })
    expect(first.directorPending, '规则计划立刻返回，后台导演在途').toBe(true)
    expect(llm.calls, '排了一次后台请求').toHaveLength(1)
    const target = must(
      first.fragments.find((fragment) => fragment.isLowConfidence === true),
      '低置信度片段',
    )

    // 在途期间再 GET：命中 PlanStore，不重发第二发模型请求。
    const cached = await svc.tts.books.planChapter(params)
    expect(cached.planKey).toBe(first.planKey)
    expect(cached.planVersion).toBe(1)
    expect(llm.calls).toHaveLength(1)

    llm.resolve(
      JSON.stringify({
        fragmentPatches: [{ fragmentId: target.id, emotionTag: 'sad', confidence: 0.92 }],
      }),
    )
    await vi.waitFor(
      async () => {
        const patched = await svc.tts.books.planChapter(params)
        expect(patched.planVersion).toBe(2)
      },
      { timeout: 2000 },
    )
    const patched = await svc.tts.books.planChapter(params)
    expect(patched.directorPending).toBe(false)
    const updated = must(
      patched.fragments.find((fragment) => fragment.id === target.id),
      '同一片',
    )
    expect(updated.emotionTag).toBe('sad')
    expect(updated.confidence).toBeGreaterThanOrEqual(0.9)
    expect(updated.text, '时间轴与文本不动，只修补判别字段').toBe(target.text)
  })

  it('directorCatalogOf 过滤掉已剔除与未准入的实体，不塞给导演名册', async () => {
    const { svc, bookKey, llm } = await makeDirector()
    await svc.tts.books.planChapter({
      bookKey,
      chapterIndex: 1,
      engineId: 'http:director',
      voice: 'v1',
      mode: 'expressive' as const,
    })

    await svc.tts.books.saveCastConstraint({
      bookKey,
      engine: 'http:director',
      action: 'add',
      constraint: { kind: 'exclude-entity', a: 'global:王强' },
    })

    const ch3Params = {
      bookKey,
      chapterIndex: 2,
      engineId: 'http:director',
      voice: 'v1',
      mode: 'expressive' as const,
    }
    const callsBefore = llm.calls.length
    await svc.tts.books.planChapter(ch3Params)
    expect(llm.calls.length).toBe(callsBefore + 1)
    const promptText = must(llm.calls.at(-1), '导演调用').prompt
    const jsonStart = promptText.indexOf('{')
    const payload = JSON.parse(promptText.slice(jsonStart)) as {
      characters: Array<{ id: string; name: string }>
    }
    const ids = payload.characters.map((c) => c.id)
    expect(ids).toContain('global:苏晴')
    expect(ids, '未准入实体不得进导演名册').not.toContain('global:林远')
    expect(ids, '已剔除实体不得进导演名册').not.toContain('global:王强')
    llm.resolve(JSON.stringify({ fragmentPatches: [] }))
    await vi.waitFor(
      async () => {
        const settled = await svc.tts.books.planChapter(ch3Params)
        expect(settled.directorPending).toBe(false)
      },
      { timeout: 2000 },
    )
  })

  it('ttsOrganizeCast 整理未确认实体与别名、写入导演约束并递增 graphRevision', async () => {
    const { svc, bookKey, llm } = await makeDirector()
    await svc.tts.books.planChapter({ bookKey, chapterIndex: 1, engineId: 'http:director', mode: 'expressive' })
    const beforeCast = await svc.tts.books.bookCast({ bookKey, engineId: 'http:director' })
    const beforeRev = beforeCast.graphRevision
    const callsBefore = llm.calls.length

    const organizing = svc.tts.books.organizeCast({
      bookKey,
      engine: 'http:director',
      chapterIndex: 1,
    })
    await vi.waitFor(() => expect(llm.calls.length).toBe(callsBefore + 1))
    const promptText = must(llm.calls.at(-1), 'AI 整理调用').prompt
    const payload = JSON.parse(promptText.slice(promptText.indexOf('{'))) as {
      characters: Array<{ id: string }>
    }
    expect(
      payload.characters.some((c) => c.id === 'global:林远'),
      'AI 整理携带未确认实体供清理',
    ).toBe(true)

    llm.resolve(
      JSON.stringify({
        newEntities: [{ name: '药老', gender: 'male', ageHint: 'elder' }],
        excludeEntities: ['global:林远'],
        aliasSuggestions: [{ a: '苏晴', b: '晴小姐' }],
        fragmentPatches: [],
      }),
    )
    const result = await organizing
    expect(result.summary).toEqual({
      addedEntities: 1,
      mergedAliases: 1,
      excludedEntities: 1,
      updatedGenders: 0,
      patchedFragments: 0,
    })
    expect(result.view.graphRevision).toBeGreaterThan(beforeRev)
    expect(result.view.entities.some((e) => e.entityId === 'global:药老')).toBe(true)
    expect(result.view.entities.some((e) => e.entityId === 'global:林远')).toBe(false)
    expect(result.view.constraints.some((c) => c.kind === 'exclude-entity' && c.source === 'director')).toBe(true)
  })
})
