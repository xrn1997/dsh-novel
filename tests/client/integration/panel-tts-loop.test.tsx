// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelView } from '../../../packages/client/src/app/views/NovelView.js'
import { navigate, routeStore } from '../../../packages/client/src/app/store.js'
import { resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import { resetTtsPlayerForTests, stopListening, ttsPlayer } from '../../../packages/client/src/tts/player.js'
import { setReadingProbe } from '../../../packages/client/src/reader/reading-probe.js'
import { planarNavigation } from '@dsh-novel/shared/wire.js'
import type { BookNavigation, ChapterContent, ChapterEntry, ShelfEntry } from '@dsh-novel/shared/wire.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { must } from '../../support/fixture.js'
import { FakeAudio } from '../tts/tts-fakes.js'
import { installHttpBoundary, ok } from './panel-http.js'
import type { FetchCall, HttpBoundary } from './panel-http.js'

/**
 * 面板级集成（只拦网络边界）：书架 → 阅读器 → 听书 pill → 听书条/设置 → 位置落盘。
 *
 * 与 `tests/client/tts/tts-bar.test.tsx` 的分界：那边 mock `api.js`、直接渲染 `ReaderView`
 * 并注入 deps；这里渲染整块 `NovelView`，走**真实** `api.ts` / `fetch` / 播放层单例，
 * 因此 URL 拼装、信封解包、阅读探针到起播的接线也一起进网。出声平台只有 `FakeAudio`：
 * 真音频一次都不启动（`/novel-api/tts/audio` 不在请求清单里）。
 */

const entry: ShelfEntry = shelfEntry({
  sourceId: 's1',
  bookKey: 'https://s.com/book/1',
  title: '斗罗',
  sourceName: 'S',
  totalChapters: 1,
})

// 单章夹具：预取第二仓会让 jsdom 的零矩形章块抢走阅读探针（「视口顶」落到未排版章末），
// 起播段号就不再确定——本文件量的是接线，不是跨章几何（后者归 tts-bar / wiring-reader）。
const chapters: ChapterEntry[] = [{ name: '第一章', url: 'https://s.com/c/1.html' }]
const navigation: BookNavigation = { chapters, items: planarNavigation(chapters) }
const content: ChapterContent = { kind: 'text', text: '第一段。\n第二段。\n第三段。' }

let boundary: HttpBoundary

/** 网络边界：只认本仓 `/novel-api` 已接线的读/写面，未知路径响亮失败。 */
function installBoundary(): HttpBoundary {
  return installHttpBoundary((call) => {
    if (call.path === '/novel-api/shelf' && call.method === 'GET') return ok([entry])
    if (call.path.startsWith('/novel-api/shelf/') && call.method === 'PUT') return ok(entry)
    if (call.path === '/novel-api/navigation' && call.method === 'GET') return ok(navigation)
    if (call.path === '/novel-api/chapter' && call.method === 'GET') return ok(content)
    if (call.path === '/novel-api/tts/synthesize' && call.method === 'POST') {
      const text = typeof call.body.text === 'string' ? call.body.text : ''
      return ok({ key: `key-${text}`, playbackRate: 1 })
    }
    if (call.path === '/novel-api/tts/sources' && call.method === 'GET') {
      return ok({
        sources: [{ id: 'builtin:baidu', kind: 'builtin', voices: [{ id: 'v1', name: '男声一' }] }],
        hostSpeech: { state: 'absent' },
      })
    }
    throw new Error(`未预期的请求：${call.method} ${call.path}`)
  })
}

const synthCalls = (): FetchCall[] => boundary.calls.filter((c) => c.path === '/novel-api/tts/synthesize')
const sourceCalls = (): FetchCall[] => boundary.calls.filter((c) => c.path === '/novel-api/tts/sources')

/** 听书细节轨的落盘（PUT shelf/:key 的 `listen` 支）：位置与播放参数同一条记录。 */
function listenPuts(): Array<Record<string, unknown>> {
  return boundary.calls
    .filter((c) => c.method === 'PUT' && c.path.startsWith('/novel-api/shelf/'))
    .map((c) => c.body.listen)
    .filter((listen): listen is Record<string, unknown> => typeof listen === 'object' && listen !== null)
}

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }
}

/** jsdom 没有布局：把章块与前三段的几何钉在视口顶，阅读探针才稳定落在第 0 章第 0 段。 */
function pinFirstParagraph(): void {
  const block = must(document.querySelector<HTMLElement>('[data-chapter="0"]'), '章块')
  const ps = [...block.querySelectorAll<HTMLElement>('p[data-pidx]')]
  vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(0, 2000))
  vi.spyOn(must(ps[0], '第 1 段'), 'getBoundingClientRect').mockReturnValue(rect(0, 20))
  vi.spyOn(must(ps[1], '第 2 段'), 'getBoundingClientRect').mockReturnValue(rect(20, 20))
  vi.spyOn(must(ps[2], '第 3 段'), 'getBoundingClientRect').mockReturnValue(rect(40, 20))
}

/** 进阅读器并等正文落版（后续每条用例的公共前半段）。 */
async function openReader(): Promise<void> {
  routeStore.set({ route: { name: 'shelf' } })
  render(createElement(NovelView))
  await waitFor(() => expect(screen.getByRole('button', { name: '阅读 斗罗' })).toBeTruthy())
  fireEvent.click(screen.getByRole('button', { name: '阅读 斗罗' }))
  await waitFor(() => expect(routeStore.get().route.name).toBe('reader'))
  await waitFor(() => expect(document.querySelector('[data-chapter="0"] p[data-pidx="0"]')).not.toBeNull())
}

/** 点 pill 起播并等合成请求落地；返回听书条根。 */
async function startListeningFromPill(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: '听书' }))
  await waitFor(() => expect(synthCalls()).toHaveLength(1))
  await waitFor(() => expect(document.querySelector('.novel-tts-bar')).not.toBeNull())
  return must(document.querySelector<HTMLElement>('.novel-tts-bar'), '听书条')
}

beforeEach(() => {
  resetPanelShelf()
  resetTtsPlayerForTests()
  setReadingProbe(null)
  FakeAudio.reset()
  vi.stubGlobal('Audio', FakeAudio)
  boundary = installBoundary()
})

afterEach(() => {
  cleanup()
  stopListening()
  resetTtsPlayerForTests()
  setReadingProbe(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetPanelShelf()
  navigate({ name: 'shelf' })
})

describe('面板级听书链路（真实 api + 假出声平台）', () => {
  it('pill → 听书条可见 → 合成请求带起播段与缺省参数，且不启动真实音频', async () => {
    await openReader()
    pinFirstParagraph()
    const bar = await startListeningFromPill()

    // 屏幕：条上的段读数与当前段预览（起播位置来自阅读探针，不是播放层旧章）。
    expect(bar.textContent).toContain('第 1 / 3 段')
    expect(bar.textContent).toContain('第一段。')
    expect(screen.getByRole('button', { name: '听书' }).getAttribute('aria-pressed')).toBe('true')
    expect(ttsPlayer.get()).toMatchObject({ active: true, bookKey: entry.bookKey, chapterIndex: 0, paragraphIndex: 0 })

    // 请求信封：合成只发这一段正文 + 生效缺省（引擎/语速）；音量是本地出声参数，不进合成体。
    expect(must(synthCalls()[0], '合成请求').body).toMatchObject({
      engineId: 'builtin:baidu',
      text: '第一段。',
      rate: 1,
    })
    // 出声只经 FakeAudio：字节读口一次都没请求过，真音频没起。
    expect(FakeAudio.instances.length).toBeGreaterThan(0)
    expect(boundary.calls.some((c) => c.path === '/novel-api/tts/audio')).toBe(false)
  })

  it('听书设置：引擎清单走宿主读面，改音色/语速后暂停 → listen 落盘带人改的那两格', async () => {
    await openReader()
    pinFirstParagraph()
    await startListeningFromPill()

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    // 引擎清单是打开设置时才取的宿主读面：本文件用替身演它，但请求确实发生了。
    await screen.findByLabelText('引擎')
    await screen.findByLabelText('音色')
    expect(sourceCalls()).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: '听书设置' })).toBeTruthy()

    fireEvent.change(screen.getByLabelText('音色'), { target: { value: 'v1' } })
    fireEvent.change(screen.getByLabelText('语速'), { target: { value: '1.5' } })

    // 暂停立即 flush 防抖中的位置：listen 支要带上人改的音色与语速。
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    await waitFor(() => expect(listenPuts().length).toBeGreaterThan(0))
    expect(must(listenPuts().at(-1), 'listen 落盘')).toMatchObject({
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'builtin:baidu',
      voice: 'v1',
      rate: 1.5,
      volume: 0.8,
    })
  })

  it('停止：条收起、pill 取消选中，位置仍按停前那一段落盘', async () => {
    await openReader()
    pinFirstParagraph()
    await startListeningFromPill()

    fireEvent.click(screen.getByRole('button', { name: '停止听书' }))
    await waitFor(() => expect(document.querySelector('.novel-tts-bar')).toBeNull())
    expect(screen.getByRole('button', { name: '听书' }).getAttribute('aria-pressed')).toBe('false')
    expect(ttsPlayer.get().active).toBe(false)

    // 停止也要把「听到哪」落下：不靠下一次防抖窗碰运气。
    await waitFor(() => expect(listenPuts().length).toBeGreaterThan(0))
    expect(must(listenPuts().at(-1), 'listen 落盘')).toMatchObject({ chapterIndex: 0, paragraphIndex: 0 })
  })
})
