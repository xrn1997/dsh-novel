// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  planarNavigation,
  type BookNavigation,
  type ChapterContent,
  type ContentNode,
  type LocalReading,
} from '@dsh-novel/shared/wire.js'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { DEFAULT_PREFS, navigate, setPref } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { readingProbeNow } from '../../../packages/client/src/reader/reading-probe.js'
import {
  requestReaderRelocation,
  resetTtsPlayerForTests,
  skipChapter,
  startListening,
  stopListening,
  ttsPlayer,
} from '../../../packages/client/src/tts/player.js'
import { FakeAudio } from '../tts/tts-fakes.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { deferred } from '../../support/async.js'
import { installHttpBoundary, ok, urlOf } from './panel-http.js'

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  stopListening()
  resetTtsPlayerForTests()
  FakeAudio.reset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setPref(DEFAULT_PREFS)
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

function showBook(local: LocalReading, contents: ChapterContent[], key: string = local.format, start = 0) {
  const book = shelfEntry({
    sourceId: '__local__',
    bookKey: 'local:' + key,
    sourceName: null,
    title: '渡口',
    totalChapters: contents.length,
    progress: { chapterIndex: start, offsetRatio: 0.42, updatedAt: 1 },
  })
  const chapters = contents.map((content, i) => ({
    ...(local.content === 'pages' && content.kind === 'text' ? { pdfHasText: !!content.text } : {}),
    name: local.content === 'pages' ? `第 ${i + 1} 页` : `航线 ${i + 1}`,
    url: `${book.bookKey}#${i}`,
  }))
  const nav: BookNavigation = { chapters, items: planarNavigation(chapters), local }
  const boundary = installHttpBoundary(({ path, method, query }) => {
    if (path === '/novel-api/shelf') return ok([book])
    if (path.startsWith('/novel-api/shelf/') && method === 'PUT') return ok(book)
    if (path === '/novel-api/tts/synthesize') return ok({ key: '测试音频', playbackRate: 1 })
    if (path === '/novel-api/tts/sources') return ok({ sources: [], hostSpeech: { state: 'absent' } })
    if (path === '/novel-api/navigation') return ok(nav)
    if (path === '/novel-api/local/warnings') return ok([])
    if (path === '/novel-api/local/original') {
      return new Response(new Uint8Array([37, 80, 68, 70]), {
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''sample.${local.format}`,
        },
      })
    }
    if (path === '/novel-api/export') return new Response('正文')
    if (path === '/novel-api/chapter') return ok(contents[Number(query.get('index'))])
    throw new Error(`未预期的请求 ${method} ${path}`)
  })
  navigate({ name: 'shelf' })
  render(<NovelView />)
  return boundary
}

async function laidOut(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
}

async function enter(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: '阅读 渡口' }))
}
function preferences() {
  fireEvent.click(screen.getByRole('button', { name: '阅读设置' }))
  return within(screen.getByRole('dialog', { name: '阅读设置' }))
}
const rich: Extract<ChapterContent, { kind: 'rich' }> = {
  kind: 'rich',
  documentId: 'doc',
  nodes: [
    {
      kind: 'element',
      tag: 'blockquote',
      id: 'quote',
      rowSpan: null,
      colSpan: null,
      start: null,
      value: null,
      children: [{ kind: 'text', text: '风停开渡' }],
    },
  ],
}

const pdfPage = (i: number, text: string): ChapterContent => ({
  kind: 'text',
  text,
  pdfPage: { resourceId: `page-${i}`, width: 900, height: 1200 },
})

describe('本地书的阅读版式', () => {
  it('本地目录未返回时不能误改小说设置或打开文字操作，识别扫描本后只开放原版设置', async () => {
    showBook({ format: 'pdf', content: 'pages', textLayer: 'none' }, [pdfPage(0, '')], 'slow-nav')
    const gate = deferred<undefined>()
    const fetchNow = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(urlOf(input), 'http://novel.test').pathname === '/novel-api/navigation') await gate.promise
      return fetchNow(input, init)
    })
    await enter()
    const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
    expect(button('阅读设置').disabled).toBe(true)
    expect(button('听书').disabled).toBe(true)
    expect(button('下载').disabled).toBe(true)
    gate.resolve(undefined)
    await screen.findByRole('img', { name: '第 1 页原版' })
    expect(button('阅读设置').disabled).toBe(false)
    expect(button('听书').disabled).toBe(true)
    expect(button('下载').disabled).toBe(false)
    expect(preferences().queryByRole('button', { name: '增大字号' })).toBeNull()
  })

  it.each(['scroll', 'page'] as const)(
    '原版从当前物理页首句起听，切 %s 保留播放位置，浏览扫描页仍可暂停和停止',
    async (readingMode) => {
      setPref({ readingMode })
      vi.stubGlobal('Audio', FakeAudio)
      const api = showBook(
        { format: 'pdf', content: 'pages', textLayer: 'some' },
        [pdfPage(0, '上一页。'), pdfPage(1, '到达码头。\n下一班船。'), pdfPage(2, '')],
        `pdf-tts-${readingMode}`,
        1,
      )
      await enter()
      await screen.findByRole('img', { name: '第 2 页原版' })
      expect(readingProbeNow()?.()).toBeNull()
      const synth = () => api.calls.filter((call) => call.path.endsWith('/tts/synthesize'))
      const progress = () => api.calls.flatMap((call) => call.body.progress ?? [])
      fireEvent.click(screen.getByRole('button', { name: '从本页听' }))
      await screen.findByRole('button', { name: '下一段' })
      await waitFor(() => expect(synth()[0]?.body.text).toBe('到达码头。'))
      expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 1, paragraphIndex: 0, active: true })
      fireEvent.click(screen.getByRole('button', { name: '下一段' }))
      await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(1))
      const before = synth().length
      fireEvent.click(screen.getByRole('button', { name: '切换到文字重排' }))
      await screen.findByText('到达码头。')
      await laidOut()
      fireEvent.click(screen.getByRole('button', { name: '查看 PDF 原版' }))
      await screen.findByRole('img', { name: '第 2 页原版' })
      expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 1, paragraphIndex: 1, active: true })
      expect(synth()).toHaveLength(before)
      expect(progress()).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: '下一页' }))
      await screen.findByRole('img', { name: '第 3 页原版' })
      fireEvent.click(screen.getByRole('button', { name: '暂停' }))
      await waitFor(() => expect(api.calls.some((call) => call.body.listen !== undefined)).toBe(true))
      expect(api.calls.filter((call) => call.body.listen).at(-1)?.body.listen).toMatchObject({
        chapterIndex: 1,
        paragraphIndex: 1,
      })
      expect(progress()).toMatchObject([{ chapterIndex: 2, offsetRatio: 0 }])
      fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
      expect((await screen.findByRole('button', { name: '从阅读位置起播' })).hasAttribute('disabled')).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: '停止听书' }))
      expect(ttsPlayer.get().active).toBe(false)
    },
  )

  it('指定无文字的 PDF 页起听时拒绝接管，保留已经在播的内容', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    showBook({ format: 'pdf', content: 'pages', textLayer: 'some' }, [pdfPage(0, '出航。'), pdfPage(1, '')], 'empty')
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    await act(async () => {
      await expect(
        startListening({ sourceId: '__local__', bookKey: 'local:empty', title: '渡口', chapterIndex: 1 }),
      ).rejects.toMatchObject({ code: 'TTS_PDF_NO_TEXT' })
    })
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, playing: true })
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const chapter = await screen.findByRole<HTMLSelectElement>('combobox', { name: '起播章' })
    fireEvent.change(chapter, { target: { value: '1' } })
    await laidOut()
    expect(chapter.value).toBe('0')
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, playing: true })
  })

  it('混合 PDF 手动前后切章跨过扫描页，书尾无朗读内容时保留当前播放', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    showBook(
      { format: 'pdf', content: 'pages', textLayer: 'some' },
      [pdfPage(0, '出航。'), pdfPage(1, ''), pdfPage(2, '到达。'), pdfPage(3, '')],
      'manual-scan',
    )
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    for (const [direction, index] of [
      [1, 2],
      [1, 2],
      [-1, 0],
    ] as const) {
      await act(() => skipChapter(direction))
      expect(ttsPlayer.get()).toMatchObject({ chapterIndex: index, playing: true })
    }
  })

  it('原版页内手动平移后跨页连播不抢视口，主动定位恢复跟读', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    const api = showBook(
      { format: 'pdf', content: 'pages', textLayer: 'all' },
      [pdfPage(0, '出航。'), pdfPage(1, '靠岸。')],
      'manual',
    )
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    const audio = FakeAudio.instances.find((a) => !a.paused)
    if (!audio) throw new Error('首页未起播')
    const port = screen.getByRole('region', { name: 'PDF 原版' })
    fireEvent.scroll(port, { target: { scrollTop: 100 } })
    act(() => audio.fireEnded())
    await waitFor(() => expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 1, playing: true }))
    await laidOut()
    expect(screen.queryByRole('img', { name: '第 1 页原版' })).toBeTruthy()
    expect(api.calls.filter((c) => c.body.progress)).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
    await screen.findByRole('img', { name: '第 2 页原版' })
  })

  it('原版连播越过扫描页，在下一有字页跟读并分别保存两份位置', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    const api = showBook(
      { format: 'pdf', content: 'pages', textLayer: 'some' },
      [pdfPage(0, '出航。'), pdfPage(1, ''), pdfPage(2, '到达东岸。\n换乘。')],
      'across-scan',
    )
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    const audio = FakeAudio.instances.find((a) => !a.paused)
    if (!audio) throw new Error('首页未起播')
    act(() => audio.fireEnded())
    await waitFor(() => expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 2, paragraphIndex: 0, playing: true }))
    await screen.findByRole('img', { name: '第 3 页原版' })
    fireEvent.click(screen.getByRole('button', { name: '下一段' }))
    await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    await waitFor(() =>
      expect(api.calls.filter((c) => c.body.listen).at(-1)?.body.listen).toMatchObject({
        chapterIndex: 2,
        paragraphIndex: 1,
      }),
    )
    const writes = api.calls.filter((c) => c.body.progress)
    expect(writes.at(-1)?.body.progress).toMatchObject({ chapterIndex: 2, offsetRatio: 0 })
    const spoken = api.calls.filter((c) => c.path.endsWith('/tts/synthesize')).map((c) => c.body.text)
    expect(spoken).toEqual(expect.arrayContaining(['出航。', '到达东岸。', '换乘。']))
    expect(spoken.every((text) => text === '出航。' || text === '到达东岸。' || text === '换乘。')).toBe(true)
  })

  it('从迷你条回原版时，即使目录先于存档到达也只定位不写页首', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    const api = showBook(
      { format: 'pdf', content: 'pages', textLayer: 'all' },
      [pdfPage(0, '旧船'), pdfPage(1, '泊岸。\n清晨。')],
      'return',
      1,
    )
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    fireEvent.click(await screen.findByRole('button', { name: '下一段' }))
    await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(1))
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    await waitFor(() => expect(api.calls.some((call) => call.body.listen)).toBe(true))
    cleanup()
    resetPanelShelf()
    api.calls.length = 0
    const gate = deferred<undefined>()
    const fetchNow = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(urlOf(input), 'http://novel.test').pathname === '/novel-api/shelf') await gate.promise
      return fetchNow(input, init)
    })
    requestReaderRelocation('__local__', 'local:return', 1, 1)
    navigate({ name: 'reader', sourceId: '__local__', bookKey: 'local:return', title: '渡口' })
    render(<NovelView />)
    await screen.findByRole('toolbar', { name: 'PDF 原版' })
    await laidOut()
    await act(async () => {
      gate.resolve(undefined)
      await gate.promise
    })
    await screen.findByRole('img', { name: '第 2 页原版' })
    await laidOut()
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 1, paragraphIndex: 1 })
    expect(api.calls.filter((call) => call.body.progress)).toHaveLength(0)
  })

  it('从浮窗回文档时若目录迟到，落到点击时的章节后接着跟随最新的播放章', async () => {
    vi.stubGlobal('Audio', FakeAudio)
    const key = 'local:late-return'
    showBook({ format: 'html', content: 'rich' }, [rich, rich, rich], 'late-return')
    await screen.findByRole('button', { name: '阅读 渡口' })
    await act(async () => {
      await startListening({ sourceId: '__local__', bookKey: key, title: '渡口', chapterIndex: 1, paragraphIndex: 0 })
    })
    const gate = deferred<undefined>()
    const fetchNow = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(urlOf(input), 'http://novel.test').pathname === '/novel-api/navigation') await gate.promise
      return fetchNow(input, init)
    })
    requestReaderRelocation('__local__', key, 1, 0)
    act(() => navigate({ name: 'reader', sourceId: '__local__', bookKey: key, title: '渡口' }))
    await screen.findByRole('button', { name: '阅读设置' })
    await act(async () => {
      await skipChapter(1)
    })
    expect(ttsPlayer.get().chapterIndex).toBe(2)
    gate.resolve(undefined)
    await screen.findByRole('button', { name: /渡口.*航线 3/ })
  })

  it('跟读中切换到文字翻页再退出不把重测后的页首写回主进度', async () => {
    setPref({ readingMode: 'page' })
    vi.stubGlobal('Audio', FakeAudio)
    const api = showBook(
      { format: 'pdf', content: 'pages', textLayer: 'all' },
      [pdfPage(0, '第一段。\n第二段。')],
      'listen-switch',
    )
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '从本页听' }))
    await screen.findByRole('button', { name: '下一段' })
    fireEvent.click(screen.getByRole('button', { name: '切换到文字重排' }))
    await screen.findByText('第二段。')
    await laidOut()
    fireEvent.click(screen.getByRole('button', { name: '停止听书' }))
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    await screen.findByRole('button', { name: '阅读 渡口' })
    expect(api.calls.filter((call) => call.body.progress)).toHaveLength(0)
  })

  function captureDownloads(): string[] {
    const names: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download)
    })
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL() {
          return 'blob:download'
        }
        static override revokeObjectURL() {}
      },
    )
    return names
  }

  it('摸鱼直接下载原件可在舞台内取消，附件校验失败也有提示', async () => {
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    showBook({ format: 'txt', content: 'text' }, [{ kind: 'text', text: '渡船停靠' }])
    await enter()
    const start = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '更多操作' }))
      fireEvent.click(screen.getByRole('menuitem', { name: '导出记录' }))
    }
    await screen.findByText('渡船停靠')
    const aborted = vi.fn()
    vi.mocked(fetch).mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted()
            reject(new DOMException('', 'AbortError'))
          })
        }),
    )
    await start()
    fireEvent.click(await screen.findByRole('button', { name: '取消导出' }))
    await waitFor(() => expect(aborted).toHaveBeenCalledOnce())
    vi.mocked(fetch).mockResolvedValueOnce(new Response('非附件'))
    await start()
    expect((await screen.findByRole('alert')).textContent).toContain('未收到与原书格式匹配的附件')
  })

  it.each(['txt', 'pdf'] as const)('本地 %s 只有原文件可下载时直接保存，不弹范围或格式选择', async (format) => {
    const names = captureDownloads()
    const api =
      format === 'txt'
        ? showBook({ format, content: 'text' }, [{ kind: 'text', text: '没有标题的一份手记' }])
        : showBook({ format, content: 'pages', textLayer: 'none' }, [pdfPage(0, '')])
    await enter()
    const download = await screen.findByRole<HTMLButtonElement>('button', { name: '下载' })
    await waitFor(() => expect(download.disabled).toBe(false))
    fireEvent.click(download)
    await waitFor(() => expect(names).toEqual([`sample.${format}`]))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.calls.filter((c) => c.path.endsWith('/local/original')).map((c) => c.query.get('id'))).toEqual([
      'local:' + format,
    ])
    expect(api.calls.some((c) => c.path.endsWith('/export'))).toBe(false)
  })

  it.each(['html', 'docx', 'epub', 'markdown', 'pdf'] as const)(
    '%s 只选输出格式，从非首页导出仍请求整本 TXT',
    async (format) => {
      const names = captureDownloads()
      const api =
        format === 'pdf'
          ? showBook({ format, content: 'pages', textLayer: 'some' }, [pdfPage(0, '出发'), pdfPage(1, '')], format, 1)
          : showBook({ format, content: 'rich' }, [rich, rich], format, 1)
      await enter()
      const download = await screen.findByRole<HTMLButtonElement>('button', { name: '下载' })
      await waitFor(() => expect(download.disabled).toBe(false))
      fireEvent.click(download)
      const panel = within(screen.getByRole('dialog', { name: '整本下载' }))
      const label = format === 'markdown' ? 'Markdown' : format.toUpperCase()
      expect(panel.getByRole('button', { name: `原文件（${label}）` })).toBeTruthy()
      expect(panel.queryByRole('spinbutton')).toBeNull()
      expect(panel.queryByText(/共 .* [章页]/)).toBeNull()
      fireEvent.click(panel.getByRole('button', { name: '纯文本（TXT）' }))
      await waitFor(() => expect(names).toEqual(['渡口.txt']))
      const query = api.calls.find((c) => c.path.endsWith('/export'))?.query
      expect(query?.get('url')).toBe('local:' + format)
      expect(query?.has('from')).toBe(false)
      expect(query?.has('to')).toBe(false)
    },
  )

  it('文字重排读到扫描页仍可转到整本原版', async () => {
    setPref({ readingMode: 'page' })
    showBook({ format: 'pdf', content: 'pages', textLayer: 'some' }, [pdfPage(0, '码头'), pdfPage(1, '')], 'mixed')
    await enter()
    fireEvent.click(await screen.findByRole('button', { name: '切换到文字重排' }))
    await screen.findByText('码头')
    await laidOut()
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    await screen.findByRole('img', { name: '第 2 页原版' })
    fireEvent.click(screen.getByRole('button', { name: '查看 PDF 原版' }))
    expect(await screen.findByRole('toolbar', { name: 'PDF 原版' })).toBeTruthy()
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: '跳到页码' }).value).toBe('2')
  })

  it('扫描本隐藏无效的文字操作，原版设置独立持久，页码输入和键盘使用物理页序', async () => {
    const api = showBook(
      { format: 'pdf', content: 'pages', textLayer: 'none' },
      [pdfPage(0, ''), pdfPage(1, ''), pdfPage(2, '')],
      'scan',
    )
    await enter()
    await screen.findByRole('img', { name: '第 1 页原版' })
    expect(screen.getByRole('button', { name: '下载' }).hasAttribute('disabled')).toBe(false)
    expect(screen.getByRole('button', { name: '听书' }).hasAttribute('disabled')).toBe(true)
    const panel = preferences()
    expect(panel.queryByRole('button', { name: '增大字号' })).toBeNull()
    fireEvent.click(panel.getByRole('button', { name: '连续' }))
    fireEvent.click(panel.getByRole('button', { name: '适宽' }))
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(api.calls.some((c) => c.body.progress)).toBe(false)
    fireEvent.click(panel.getByRole('button', { name: '关闭' }))
    await screen.findByRole('img', { name: '第 2 页原版' })
    const jump = screen.getByRole('spinbutton', { name: '跳到页码' })
    fireEvent.change(jump, { target: { value: '3' } })
    fireEvent.keyDown(jump, { key: 'ArrowLeft' })
    fireEvent.submit(jump)
    await waitFor(() =>
      expect(
        api.calls.some((c) => (c.body.progress as { chapterIndex?: number } | undefined)?.chapterIndex === 2),
      ).toBe(true),
    )
    await screen.findByRole('img', { name: '第 3 页原版' })
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: '跳到页码' }).value).toBe('2'))
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    await enter()
    await screen.findByRole('img', { name: '第 1 页原版' })
    const reopened = preferences()
    expect(reopened.getByRole('button', { name: '连续', pressed: true })).toBeTruthy()
    expect(reopened.getByRole('button', { name: '适宽', pressed: true })).toBeTruthy()
    fireEvent.click(reopened.getByRole('button', { name: '恢复 PDF 默认设置' }))
  })

  it.each(['page', 'scroll'] as const)(
    'PDF 在小说 %s 偏好下从原版打开，切换和缩放不覆盖文字位置，翻页才提交',
    async (readingMode) => {
      setPref({ readingMode })
      const api = showBook(
        { format: 'pdf', content: 'pages', textLayer: 'some' },
        [pdfPage(0, '航线说明'), pdfPage(1, ''), pdfPage(2, '归港')],
        'pdf-' + readingMode,
      )
      await enter()
      await screen.findByRole('img', { name: '第 1 页原版' })
      expect(screen.queryByText('航线说明')).toBeNull()
      const controls = within(screen.getByRole('toolbar', { name: 'PDF 原版' }))
      fireEvent.click(controls.getByRole('button', { name: '放大' }))
      expect(controls.getByRole('button', { name: '缩小' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '切换到文字重排' }))
      await screen.findByText('航线说明')
      fireEvent.click(screen.getByRole('button', { name: '查看 PDF 原版' }))
      await screen.findByRole('img', { name: '第 1 页原版' })
      const writes = () => api.calls.flatMap(({ body }) => (body.progress === undefined ? [] : [body.progress]))
      expect(writes()).toEqual([])
      fireEvent.click(screen.getByRole('button', { name: '下一页' }))
      await screen.findByRole('img', { name: '第 2 页原版' })
      await waitFor(() => expect(writes()).toMatchObject([{ chapterIndex: 1, offsetRatio: 0 }]))
      expect(screen.getByRole('button', { name: '听书' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: '下载' }).hasAttribute('disabled')).toBe(false)
      expect(screen.queryByRole('button', { name: '切换到文字重排' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '下一页' }))
      await screen.findByRole('img', { name: '第 3 页原版' })
      fireEvent.click(screen.getByRole('button', { name: '切换到文字重排' }))
      await screen.findByText('归港')
      expect(
        preferences().getByRole('button', { name: readingMode === 'page' ? '翻页阅读' : '上下滚动', pressed: true }),
      ).toBeTruthy()
    },
  )

  it('旧 EPUB 的图文沿用小说偏好，听书中改用文档排版仍接同一段', async () => {
    setPref({ readingMode: 'page', fontSize: 26 })
    vi.stubGlobal('Audio', FakeAudio)
    const second: ContentNode = {
      kind: 'element',
      tag: 'p',
      id: 'shore',
      rowSpan: null,
      colSpan: null,
      start: null,
      value: null,
      children: [{ kind: 'text', text: '到了对岸。' }],
    }
    const api = showBook({ format: 'epub', content: 'rich' }, [{ ...rich, nodes: [...rich.nodes, second] }])
    await enter()
    await screen.findByText('到了对岸。')
    const initial = preferences()
    expect(initial.getByRole('button', { name: '小说排版', pressed: true })).toBeTruthy()
    expect(initial.getByRole('button', { name: '翻页阅读', pressed: true })).toBeTruthy()
    fireEvent.click(initial.getByRole('button', { name: '关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    fireEvent.click(await screen.findByRole('button', { name: '下一段' }))
    await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(1))
    const calls = () => api.calls.filter((c) => c.path.endsWith('/tts/synthesize'))
    await waitFor(() => expect(calls().some((call) => call.body.text === '到了对岸。')).toBe(true))
    const count = calls().length
    const changed = preferences()
    fireEvent.click(changed.getByRole('button', { name: '文档排版' }))
    expect(changed.getByRole('button', { name: '文档排版', pressed: true })).toBeTruthy()
    await laidOut()
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 1, active: true })
    expect(calls()).toHaveLength(count)
    expect(api.calls.filter((c) => c.body.progress)).toHaveLength(0)
  })

  it('不同书共享同格式段距，HTML、DOCX 各自保存和重置', async () => {
    const open = async (format: 'html' | 'docx', key: string) => {
      cleanup()
      resetPanelShelf()
      showBook({ format, content: 'rich' }, [rich], key)
      await enter()
      await screen.findByText('风停开渡')
      const prefs = preferences()
      return { prefs, gap: prefs.getByRole<HTMLInputElement>('slider', { name: '段距' }) }
    }
    const first = await open('html', 'h1')
    fireEvent.change(first.gap, { target: { value: '1.3' } })
    const word = await open('docx', 'd1')
    expect(word.gap.value).toBe('0.8')
    expect(word.prefs.queryByRole('checkbox', { name: '代码自动换行' })).toBeNull()
    fireEvent.change(word.gap, { target: { value: '0.2' } })
    const next = await open('html', 'h2')
    expect(next.gap.value).toBe('1.3')
    fireEvent.click(next.prefs.getByRole('button', { name: '恢复文档默认设置' }))
    expect(next.gap.value).toBe('0.8')
    expect((await open('docx', 'd1')).gap.value).toBe('0.2')
  })

  it('有小说翻页偏好时 Markdown 仍默认使用文档排版，修改后切换再打开保留各自偏好', async () => {
    setPref({ readingMode: 'page', fontSize: 26 })
    const api = showBook({ format: 'markdown', content: 'rich' }, [rich])
    await enter()
    await screen.findByText('风停开渡')
    const settings = preferences()
    expect(settings.getByRole('button', { name: '文档排版', pressed: true })).toBeTruthy()
    fireEvent.click(settings.getByRole('button', { name: '增大字号' }))
    fireEvent.click(settings.getByRole('checkbox', { name: '代码自动换行' }))
    fireEvent.click(settings.getByRole('button', { name: '夜间' }))
    expect(settings.getByText('字号（当前 20px）')).toBeTruthy()
    fireEvent.click(settings.getByRole('button', { name: '小说排版' }))
    expect(settings.getByText('字号（当前 26px）')).toBeTruthy()
    expect(settings.getByRole('button', { name: '翻页阅读', pressed: true })).toBeTruthy()
    expect(settings.getByRole('button', { name: '夜间', pressed: false })).toBeTruthy()
    expect(screen.getByText('风停开渡')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    await enter()
    await screen.findByText('风停开渡')
    const reopened = preferences()
    expect(reopened.getByRole('button', { name: '小说排版', pressed: true })).toBeTruthy()
    fireEvent.click(reopened.getByRole('button', { name: '文档排版' }))
    expect(reopened.getByText('字号（当前 20px）')).toBeTruthy()
    expect(reopened.getByRole('button', { name: '夜间', pressed: true })).toBeTruthy()
    expect(reopened.getByRole('checkbox', { name: '代码自动换行', checked: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '书架' }))
    expect(api.calls.filter((call) => call.body.progress !== undefined)).toHaveLength(0)
  })
})
