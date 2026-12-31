import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { bodies, queries } from '@dsh-novel/shared/wire.js'
import type { SourcePublic } from '@dsh-novel/shared/wire.js'
import { must, pick } from '../support/fixture.js'
import { deferred } from '../support/async.js'
import { makeTempDir, trackService } from '../temp-dir.js'
import { envelopeOf, errorOf, requestUrl, startServer, valueOf, waitImport } from '../server/api/helpers.js'

/**
 * 导出主链路（只走 `GET /novel-api/export`）：目录 → 逐章正文 → 流式文本包。
 * 断言用户拿到的文件本身：BOM、章头格式、章序、响应头里的区间与段内章数，
 * 以及空目录 / 倒置区间 / 非整数 / 中途抓章失败四类边界的表现。
 *
 * 正文抓取全由注入的假 fetch 承接（零真网络）；数据目录是真实临时目录。
 */

const BASE = 'https://export.example'
const FULL_BOOK = `${BASE}/book/full/`
const EMPTY_BOOK = `${BASE}/book/empty/`
const FAIL_BOOK = `${BASE}/book/fail/`
const SLOW_BOOK = `${BASE}/book/slow/`
function slowRead() {
  return { signal: deferred<AbortSignal>(), release: deferred<undefined>() }
}
const slow = new Map<string, ReturnType<typeof slowRead>>()

const TOC_FULL =
  '<html><body>' +
  '<div class="ch"><a href="/c/f1.html">第一章</a></div>' +
  '<div class="ch"><a href="/c/f2.html">第二章</a></div>' +
  '<div class="ch"><a href="/c/f3.html">第三章</a></div>' +
  '</body></html>'
const TOC_FAIL =
  '<html><body>' +
  '<div class="ch"><a href="/c/x1.html">第一章</a></div>' +
  '<div class="ch"><a href="/c/x2.html">第二章</a></div>' +
  '<div class="ch"><a href="/c/x3.html">第三章</a></div>' +
  '</body></html>'
const EMPTY_TOC = '<html><body></body></html>'

function contentOf(mark: string): string {
  return `<html><body><div id="content">${mark}正文</div></body></html>`
}

const rawSource = {
  bookSourceName: '导出源',
  bookSourceUrl: BASE,
  searchUrl: `${BASE}/search?q={{key}}`,
  ruleBookList: '@css:.b',
  ruleBookName: 'tag.a@text',
  ruleBookUrl: 'tag.a@href',
  ruleChapterList: '@css:.ch',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@textNodes',
}

let svc: ReadingService
let base = ''
let close: () => Promise<void>
let sourceId = ''

const api = (path: string, init?: RequestInit): Promise<Response> => fetch(`${base}/novel-api/${path}`, init)

function exportUrl(p: { url: string; title: string; from?: number; to?: number }): string {
  return queries.exportBook({ sourceId, ...p })
}

/** 按 UTF-8（保留 BOM）解码导出体：`Response.text()` 按 WHATWG 会吞 BOM，字节事实只能自己解。 */
async function bodyOf(res: Response): Promise<{ text: string; buf: Uint8Array }> {
  const buf = new Uint8Array(await res.arrayBuffer())
  return { text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf), buf }
}

beforeAll(async () => {
  const dir = await makeTempDir('novel-int-export-')
  svc = trackService(
    await ReadingService.create({
      dir,
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input)
        const reader = slow.get(url)
        if (reader !== undefined) {
          reader.signal.resolve(
            must(init?.signal ?? (input instanceof Request ? input.signal : null), '等待目录的信号'),
          )
          await reader.release.promise
          return new Response(TOC_FULL, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.includes('/book/full/')) {
          return new Response(TOC_FULL, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.includes('/book/fail/')) {
          return new Response(TOC_FAIL, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.includes('/book/empty/')) {
          return new Response(EMPTY_TOC, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        if (url.includes('/c/f1.html'))
          return new Response(contentOf('第一章'), { headers: { 'content-type': 'text/html' } })
        if (url.includes('/c/f2.html'))
          return new Response(contentOf('第二章'), { headers: { 'content-type': 'text/html' } })
        if (url.includes('/c/f3.html'))
          return new Response(contentOf('第三章'), { headers: { 'content-type': 'text/html' } })
        if (url.includes('/c/x1.html'))
          return new Response(contentOf('第一章'), { headers: { 'content-type': 'text/html' } })
        // 中途失败：第二章的正文请求真失败（导出必须停在这里并留痕，不许静默补空章）
        if (url.includes('/c/x2.html'))
          return new Response('upstream exploded', { status: 500, headers: { 'content-type': 'text/plain' } })
        return new Response('', { status: 404 })
      },
    }),
  )
  ;({ base, close } = await startServer(svc, { exportDelayMs: 1 })) // 测试不睡节流

  const started = await valueOf<{ jobId: string }>(
    await api('sources/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bodies.import([{ name: 'export.json', text: JSON.stringify(rawSource) }])),
    }),
  )
  expect(await waitImport(api, started.jobId)).toMatchObject({ phase: 'done', counts: { ok: 1, failed: 0 } })
  sourceId = pick(await valueOf<SourcePublic[]>(await api('sources')), 0).id
})

afterAll(async () => {
  await svc.flush()
  await close()
})

describe('GET /novel-api/export：范围导出的文件事实与边界', () => {
  it('真实 HTTP 对端在首包前断开，正在抓取的冷目录收到中止', async () => {
    const reader = slowRead()
    slow.set(SLOW_BOOK, reader)
    const ctrl = new AbortController()
    const request = api(exportUrl({ url: SLOW_BOOK, title: '取消' }), { signal: ctrl.signal })
    try {
      const upstream = await reader.signal.promise
      ctrl.abort()
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
      await vi.waitFor(() => expect(upstream.aborted).toBe(true))
    } finally {
      reader.release.resolve(undefined)
      slow.delete(SLOW_BOOK)
    }
  })

  it.each(['toc', 'navigation', 'chapter'] as const)(
    '导出取消后由 %s 继续等待，最后一个 HTTP 读者断开才停抓目录',
    async (route) => {
      const url = SLOW_BOOK + route
      const reader = slowRead()
      slow.set(url, reader)
      const ctrl = new AbortController()
      const query =
        route === 'chapter' ? queries.chapter({ sourceId, url, index: 0 }) : queries[route]({ sourceId, url })
      const request = api(query, { signal: ctrl.signal })
      try {
        const upstream = await reader.signal.promise
        const exporting = new AbortController()
        const plan = svc.reading.exportRange(sourceId, url, null, null, {
          title: '书',
          delayMs: 0,
          signal: exporting.signal,
        })
        exporting.abort()
        await expect(plan).rejects.toMatchObject({ name: 'AbortError' })
        expect(upstream.aborted).toBe(false)
        ctrl.abort()
        await expect(request).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => expect(upstream.aborted).toBe(true))
      } finally {
        reader.release.resolve(undefined)
        slow.delete(url)
      }
    },
  )

  it('① 全本：BOM 开头，三章按目录序各一段，响应头给出段内章数与 1-N 区间', async () => {
    const res = await fetch(`${base}/novel-api/${exportUrl({ url: FULL_BOOK, title: '范围之书' })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename*=UTF-8''${encodeURIComponent('范围之书')}.txt`,
    )
    expect(res.headers.get('x-novel-total-chapters')).toBe('3')
    expect(res.headers.get('x-novel-range')).toBe('1-3')

    const { text, buf } = await bodyOf(res)
    expect([buf[0], buf[1], buf[2]]).toEqual([0xef, 0xbb, 0xbf])
    expect(text).toContain('《范围之书》· 第一章\n\n第一章正文')
    expect(text).toContain('《范围之书》· 第二章\n\n第二章正文')
    expect(text).toContain('《范围之书》· 第三章\n\n第三章正文')
    expect(text.indexOf('第一章正文')).toBeLessThan(text.indexOf('第二章正文'))
    expect(text.indexOf('第二章正文')).toBeLessThan(text.indexOf('第三章正文'))
  })

  it('② 范围：from=2&to=3 只输出这一段，章头用全书绝对章号', async () => {
    const res = await fetch(`${base}/novel-api/${exportUrl({ url: FULL_BOOK, title: '范围之书', from: 2, to: 3 })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-novel-total-chapters')).toBe('2')
    expect(res.headers.get('x-novel-range')).toBe('2-3')
    const { text } = await bodyOf(res)
    expect(text).toContain('《范围之书》· 第二章')
    expect(text).toContain('《范围之书》· 第三章')
    expect(text).not.toContain('第一章正文')
  })

  it('③ 越界裁剪：from=0&to=99 回到 [1,3]，全书照出而不是报错', async () => {
    const res = await fetch(`${base}/novel-api/${exportUrl({ url: FULL_BOOK, title: '范围之书', from: 0, to: 99 })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-novel-range')).toBe('1-3')
    const { text } = await bodyOf(res)
    expect(text).toContain('第一章正文')
    expect(text).toContain('第三章正文')
  })

  it('④ 空目录：422 EmptyToc 错误信封（不是只有 BOM 的空文件）', async () => {
    const res = await fetch(`${base}/novel-api/${exportUrl({ url: EMPTY_BOOK, title: '空书' })}`)
    expect(res.status).toBe(422)
    expect(res.headers.get('content-type')).toContain('application/json')
    const error = await errorOf(res)
    expect(error.code).toBe('EmptyToc')
    expect(error.message).toBe('目录为空，无内容可导出')
  })

  it('⑤ 倒置区间：422 BadRange，文案带裁剪后的两端（不是原始入参）', async () => {
    const inverted = await fetch(`${base}/novel-api/${exportUrl({ url: FULL_BOOK, title: 't', from: 3, to: 2 })}`)
    expect(inverted.status).toBe(422)
    expect((await errorOf(inverted)).code).toBe('BadRange')

    const clipped = await fetch(`${base}/novel-api/${exportUrl({ url: FULL_BOOK, title: 't', from: 9, to: 1 })}`)
    expect(clipped.status).toBe(422)
    const error = await errorOf(clipped)
    expect(error.code).toBe('BadRange')
    expect(error.message).toBe('导出范围非法：from(3) > to(1)')
  })

  it('⑥ 非整数范围参数：400 在目录抓取之前快速失败', async () => {
    const res = await fetch(
      `${base}/novel-api/export?sourceId=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(FULL_BOOK)}&from=abc`,
    )
    expect(res.status).toBe(400)
    const envelope = await envelopeOf(res)
    expect(envelope.ok).toBe(false)
    expect(envelope.error?.code).toBe('BadRequest')
    expect(envelope.error?.message).toContain('from')
  })

  it('⑦ 章中途失败：200 流尾留中断标记，后续章不再出（不做静默补空）', async () => {
    const res = await fetch(`${base}/novel-api/${exportUrl({ url: FAIL_BOOK, title: '中断之书' })}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-novel-total-chapters')).toBe('3')
    const { text } = await bodyOf(res)
    expect(text).toContain('《中断之书》· 第一章\n\n第一章正文')
    expect(text).toContain('[导出中断于第 2 章《第二章》：')
    expect(text).toContain('请求失败 500')
    expect(text).not.toContain('第三章正文')
  })
})
