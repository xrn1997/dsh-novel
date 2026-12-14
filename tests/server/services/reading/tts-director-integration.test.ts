import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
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

let svc: ReadingService
let bookKey: string
let sourceId: string
const llm = controlledClient()

beforeAll(async () => {
  const dir = await makeTempDir('novel-director-reading-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl,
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
  const imported = await svc.importOne(rawSource)
  sourceId = must(imported.sourceId, '导入源 id')
  bookKey = BOOK_URL
  svc.shelfAdd(bookKey, { sourceId, title: '导演之书', author: '某作者' })
  await svc.ttsEnginePut('http:director', {
    name: '导演引擎',
    url: 'http://director.example/tts?t={{java.encodeURI(speakText)}}&v={{speakVoice}}',
    contentType: 'audio/mpeg',
    voices: [
      { id: 'v1', name: '冰糖' },
      { id: 'v2', name: '白桦' },
    ],
  })
})

afterAll(async () => {
  await svc.flush()
})

describe('ReadingService × 章节导演', () => {
  it('先返回带 directorPending 的规则计划，模型迟到才抬 planVersion 修补', async () => {
    const params = {
      bookKey,
      chapterIndex: 0,
      engineId: 'http:director',
      voice: 'v1',
      mode: 'expressive' as const,
    }
    const first = await svc.ttsPlanChapter(params)
    expect(first.directorPending, '规则计划立刻返回，后台导演在途').toBe(true)
    expect(llm.calls, '排了一次后台请求').toHaveLength(1)
    const target = must(
      first.fragments.find((fragment) => fragment.isLowConfidence === true),
      '低置信度片段',
    )

    // 在途期间再 GET：命中 PlanStore，不重发第二发模型请求。
    const cached = await svc.ttsPlanChapter(params)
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
        const patched = await svc.ttsPlanChapter(params)
        expect(patched.planVersion).toBe(2)
      },
      { timeout: 2000 },
    )
    const patched = await svc.ttsPlanChapter(params)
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
    await svc.ttsPlanChapter({
      bookKey,
      chapterIndex: 1,
      engineId: 'http:director',
      voice: 'v1',
      mode: 'expressive' as const,
    })

    await svc.ttsSaveCastConstraint({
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
    await svc.ttsPlanChapter(ch3Params)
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
        const settled = await svc.ttsPlanChapter(ch3Params)
        expect(settled.directorPending).toBe(false)
      },
      { timeout: 2000 },
    )
  })

  it('ttsOrganizeCast 整理未确认实体与别名、写入导演约束并递增 graphRevision', async () => {
    const beforeCast = await svc.ttsBookCast({ bookKey, engineId: 'http:director' })
    const beforeRev = beforeCast.graphRevision
    const callsBefore = llm.calls.length

    const organizing = svc.ttsOrganizeCast({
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
