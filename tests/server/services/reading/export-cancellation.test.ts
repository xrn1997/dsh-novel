import { describe, expect, it, vi } from 'vitest'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { makeTempDir, trackService } from '../../../temp-dir.js'
import { deferred } from '../../../support/async.js'
import { must } from '../../../support/fixture.js'
import { requestUrl } from '../../api/helpers.js'

const BASE = 'https://directory.example'
const BOOK = BASE + '/book'
const NEXT = BASE + '/page2'
const first = '<div class="ch"><a href="/c1">第一章</a></div><a class="next" href="/page2">下一页</a>'
const last = '<div class="ch"><a href="/c2">第二章</a></div>'

/** 首次出站故意不理会 abort，借此验证迟到的响应不能继续追页、写缓存或清掉下一发。 */
async function setup(over: Record<string, unknown> = {}) {
  const calls: string[] = []
  const firstSignal = deferred<AbortSignal>()
  const release = deferred<undefined>()
  const svc = trackService(
    await ReadingService.create({
      dir: await makeTempDir('novel-export-cancel-'),
      fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input)
        calls.push(url)
        if (calls.length === 1) {
          firstSignal.resolve(must(init?.signal ?? (input instanceof Request ? input.signal : null), '目录请求的信号'))
          await release.promise
        }
        const html = url === NEXT ? last : url === BOOK ? first : '<div id="content">正文</div>'
        return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    }),
  )
  const { sourceId } = await svc.sources.importOne({
    bookSourceUrl: BASE,
    bookSourceName: '分页源',
    searchUrl: BASE + '/search?q={{key}}',
    ruleBookList: '@css:.ch',
    ruleBookName: 'tag.a@text',
    ruleBookUrl: 'tag.a@href',
    ruleChapterName: 'tag.a@text',
    ruleChapterUrl: 'tag.a@href',
    nextTocUrl: '@css:a.next@href',
    ruleContent: '@css:#content@text',
    ...over,
  })
  const id = must(sourceId, '书源已导入')
  const start = (ctrl: AbortController) =>
    svc.reading.exportRange(id, BOOK, null, null, { title: '书', delayMs: 0, signal: ctrl.signal })
  return { svc, id, start, calls, firstSignal: firstSignal.promise, release: () => release.resolve(undefined) }
}

describe('导出首包前的目录取消', () => {
  it('在第一页取消，最后一个等待者离开立即中止上游；即使旧页晚到也不跟进第二页', async () => {
    const h = await setup()
    const ctrl = new AbortController()
    const plan = h.start(ctrl)
    const upstream = await h.firstSignal
    ctrl.abort()
    try {
      await expect(plan).rejects.toMatchObject({ name: 'AbortError' })
      expect(upstream.aborted).toBe(true)
      // 旧请求仍未返回，新的阅读不能被它堵住。
      const toc = await h.svc.reading.toc(h.id, BOOK)
      expect(toc.map((c) => c.name)).toEqual(['第一章', '第二章'])
    } finally {
      h.release()
    }
    await h.svc.reading.toc(h.id, BOOK)
    expect(h.calls).toEqual([BOOK, BOOK, NEXT])
  })

  it('普通读者加入后，取消先发的导出立即退出，目录仍用同一次请求完成后续脚本和追页', async () => {
    const h = await setup({ ruleChapterName: '@js:"脚本取名"' })
    const ctrl = new AbortController()
    const plan = h.start(ctrl)
    const upstream = await h.firstSignal
    const reader = h.svc.reading.toc(h.id, BOOK)
    const settled = vi.fn<(outcome: unknown) => void>()
    const observed = plan.then(
      () => settled('plan'),
      (e: unknown) => settled(e),
    )
    ctrl.abort()
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' })))
      expect(upstream.aborted).toBe(false)
    } finally {
      h.release()
    }
    await observed
    expect((await reader).map((c) => c.name)).toEqual(['脚本取名', '脚本取名'])
    expect(h.calls).toEqual([BOOK, NEXT])
  })

  it('两个导出共享详情页，最后一人取消才中止，不能再请求解析出来的目录', async () => {
    const h = await setup({ ruleTocUrl: '@css:a.next@href' })
    const a = new AbortController(),
      b = new AbortController()
    const plans = Promise.allSettled([h.start(a), h.start(b)])
    const upstream = await h.firstSignal
    a.abort()
    expect(upstream.aborted).toBe(false)
    b.abort()
    h.release()
    expect(await plans).toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'rejected', reason: { name: 'AbortError' } },
    ])
    expect(upstream.aborted).toBe(true)
    expect(h.calls).toEqual([BOOK])
  })

  it('可取消的正文请求先发，导出仍等目录时允许发起方退出和释放其脚本环境', async () => {
    const h = await setup({ ruleChapterName: '@js:"共享脚本"' })
    const chapter = new AbortController()
    const request = h.svc.reading.chapter(h.id, BOOK, 0, { signal: chapter.signal })
    const upstream = await h.firstSignal
    const exporting = h.start(new AbortController())
    chapter.abort()
    try {
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
      expect(upstream.aborted).toBe(false)
    } finally {
      h.release()
    }
    const outcome = await exporting
    if (outcome.kind !== 'plan') throw new Error('应能继续导出')
    let text = ''
    for await (const part of outcome.plan.stream) text += part
    expect(text).toContain('共享脚本')
    expect(text).toContain('正文')
    expect(text).not.toContain('中断')
    expect(h.calls).toEqual([BOOK, NEXT, BASE + '/c1', BASE + '/c2'])
  })

  it('已经取消的导出不读取冷目录', async () => {
    const h = await setup()
    const ctrl = new AbortController()
    ctrl.abort()
    h.release()
    await expect(h.start(ctrl)).rejects.toMatchObject({ name: 'AbortError' })
    expect(h.calls).toEqual([])
  })
})
