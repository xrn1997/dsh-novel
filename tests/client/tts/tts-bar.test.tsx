// @vitest-environment jsdom
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { MoyuListenDraft } from '../../../packages/client/src/moyu/views/MoyuListenMenu.js'
import { useMoyuListenReadout } from '../../../packages/client/src/moyu/views/use-moyu-listen-readout.js'
import { shelfEntry } from '../../support/shelf-fixture.js'
import { ROUTES, TTS_RATE } from '@dsh-novel/shared/wire.js'
import type {
  ChapterContent,
  ChapterEntry,
  RouteTarget,
  ShelfEntry,
  TtsSourceInfo,
  WriteMethod,
} from '@dsh-novel/shared/wire.js'
import { apiGet, apiSend } from '../../../packages/client/src/app/api.js'
import { panelShelf, resetPanelShelf } from '../../../packages/client/src/shelf/panel-shelf.js'
import {
  resetTtsPlayerForTests,
  seekParagraph,
  setListenRate,
  setListenTimer,
  startListening,
  ttsPlayer,
} from '../../../packages/client/src/tts/player.js'
import { RATE_STEPS, TtsSettingsRows, useDirectVoices } from '../../../packages/client/src/tts/TtsSettings.js'
import { listenFaceOf } from '../../../packages/client/src/tts/listen-readout.js'
import { readingProbeNow, setReadingProbe } from '../../../packages/client/src/reader/reading-probe.js'
import { readingPositionAt } from '../../../packages/client/src/reader/reader-geometry.js'
import { ReaderView } from '../../../packages/client/src/reader/views/ReaderView.js'
import { makeReaderDeps } from '../fake-deps.js'
import type { DepsOverrides, FakeReaderDeps } from '../fake-deps.js'
import { readerRouteGet, readerRouteGetMock } from '../reader/reader-fakes.js'
import { deferred } from '../../support/async.js'
import { must } from '../../support/fixture.js'
import { FakeAudio, FakeSpeechSynthesis, FakeUtterance, FakeVoice } from './tts-fakes.js'

/**
 * 阅读器听书集成的行为网：真播放层（模块级 store/动作）+ 真 ReaderView/ChapterBody，
 * mock 掉 `/novel-api`、`Audio` 与（直出用例的）`speechSynthesis`。
 *
 * 这一层钉的是**接线**：pill 的续听语义、条的读数与设置面板、选区起播、阅读探针注册、
 * 音色行的「不可用不渲染」与错误码 → 文案。播放层自身的行为网在 tts-player / tts-direct。
 */
vi.mock('../../../packages/client/src/app/api.js', () => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  apiUpload: vi.fn(),
  apiEventStream: vi.fn(),
  describeError: (error: unknown): string => (error instanceof Error ? error.message : String(error)),
}))

const chapter = (name: string): ChapterEntry => ({ name, url: name })

let chapterNames: string[]
let chapterTexts: string[][]
let shelf: ShelfEntry[]
let ttsSources: TtsSourceInfo[]

function textOf(index: number): string {
  return must(chapterTexts[index], `chapter text ${index}`).join('\n')
}

/** 阅读器一侧的依赖：目录/正文/书架/引擎清单都走它（与播放层各自 mock 的 `api.js` 同源读数）。
 *  `chapterGates` = 按章号挂住的正文读取（演「该章还没载」；用例自己放行）。 */
function readerDeps(
  over: DepsOverrides = {},
  chapterGates: ReadonlyMap<number, Promise<void>> = new Map(),
): FakeReaderDeps {
  return makeReaderDeps({
    apiGet: readerRouteGetMock({
      chapters: () => chapterNames.map((name) => chapter(name)),
      chapter: async (index) => {
        const gate = chapterGates.get(index)
        if (gate !== undefined) await gate
        return { kind: 'text', text: textOf(index) } satisfies ChapterContent
      },
      ttsSources: () => ({ sources: ttsSources, hostSpeech: { state: 'absent' } }),
      shelf: () => shelf,
    }),
    ...over,
  })
}

function renderReader(deps: FakeReaderDeps): ReturnType<typeof render> {
  return render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: '书一', deps }))
}

/** 翻页舞台量完一屏、DOM 已带 `.is-settled` 后，BookStage 的 viewportShift 清钮 effect 还要一拍
 *  才跑完；悬停若抢在它前面，120ms 的显示定时器会被清掉。等这一拍结束再发指针事件。 */
async function settlePagedLayout(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function shelfPuts(): Record<string, unknown>[] {
  return vi
    .mocked(apiSend)
    .mock.calls.filter(([target]) => target.path.startsWith('shelf/'))
    .map(([, body]) => (body ?? {}) as Record<string, unknown>)
}

/** 交给合成口的文本（按调用序）：pill 的暂停 / 继续不该重新取段音频。 */
function synthTexts(): string[] {
  return vi
    .mocked(apiSend)
    .mock.calls.filter(([target]) => target.path === ROUTES.ttsSynthesize.path)
    .map(([, body]) => ((body ?? {}) as { text?: string }).text ?? '')
}

/** 单章夹具：jsdom 没有布局，滚动/预取判据会把「当前章」推到已载的最后一章；只测 pill 的
 *  「当前章 0 段」时把书目收成一章，读数才不依赖几何桩。 */
function singleChapter(): void {
  chapterNames = ['第一章']
  chapterTexts = [['第一段。', '第二段。', '第三段。']]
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

function box(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
}

/** jsdom 没有布局：把所有段顶都算成 0 会让阅读探针落到本章最后一段。把视口顶钉在首段上，
 *  pill 的起播位置才不受几何噪声影响（需要别的段落时用例自己再覆盖）。 */
function pinFirstParagraph(container: HTMLElement): void {
  const block = must(container.querySelector<HTMLElement>('[data-chapter="0"]'), 'chapter block')
  const ps = [...block.querySelectorAll('p[data-pidx]')] as HTMLElement[]
  vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(0, 2000))
  vi.spyOn(must(ps[0], 'p0'), 'getBoundingClientRect').mockReturnValue(rect(0, 20))
  vi.spyOn(must(ps[1], 'p1'), 'getBoundingClientRect').mockReturnValue(rect(20, 20))
  vi.spyOn(must(ps[2], 'p2'), 'getBoundingClientRect').mockReturnValue(rect(40, 20))
}

beforeEach(() => {
  resetTtsPlayerForTests()
  resetPanelShelf()
  setReadingProbe(null)
  FakeAudio.reset()
  vi.stubGlobal('Audio', FakeAudio)
  vi.clearAllMocks()
  chapterNames = ['第一章', '第二章']
  chapterTexts = [
    ['第一段。', '第二段。', '第三段。'],
    ['第二章第一段。', '第二章第二段。'],
  ]
  shelf = []
  ttsSources = [{ id: 'builtin:baidu', kind: 'builtin' }]

  vi.mocked(apiGet).mockImplementation(
    readerRouteGet({
      chapters: () => chapterNames.map((name) => chapter(name)),
      chapter: (index) => ({ kind: 'text', text: textOf(index) }),
      navigation: () => [],
      shelf: () => shelf,
      strict: true,
    }),
  )
  vi.mocked(apiSend).mockImplementation(async (target: RouteTarget<WriteMethod>, body?: unknown) => {
    if (target.path === ROUTES.ttsSynthesize.path) {
      const record = (body ?? {}) as { text?: unknown }
      const text = typeof record.text === 'string' ? record.text : ''
      return { key: `k-${text}`, mediaType: 'audio/mpeg' }
    }
    if (target.path.startsWith('shelf/')) return {}
    throw new Error(`unexpected ${target.method} ${target.path}`)
  })
})

afterEach(() => {
  cleanup()
  resetTtsPlayerForTests()
  setReadingProbe(null)
  vi.unstubAllGlobals()
})

describe('听书 pill：起播与续听', () => {
  it('无存档 → 从阅读器此刻看得见的段起播', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())

    pinFirstParagraph(container)

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({
      bookKey: 'k1',
      sourceId: 's1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
    })
  })

  it('有 listen 存档 → 位置跟阅读器走，引擎/音色/语速/音量仍走存档回退链', async () => {
    singleChapter()
    shelf = [
      shelfEntry({
        listen: {
          chapterIndex: 1,
          paragraphIndex: 1,
          engineId: 'http:book',
          voice: 'vb',
          rate: 1.6,
          volume: 0.3,
        },
      }),
    ]
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    await waitFor(() => expect(panelShelf.get().books).not.toBeNull())

    pinFirstParagraph(container)

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({
      // 位置来自阅读器（第 0 章第 0 段），不被更早的听书存档拽回/拽走
      chapterIndex: 0,
      paragraphIndex: 0,
      // 播放参数仍按本书 listen 存档回退
      engineId: 'http:book',
      voice: 'vb',
      rate: 1.6,
      volume: 0.3,
    })
  })

  it('播放中条渲染段读数与当前段预览', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    pinFirstParagraph(container)

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    const bar = must(container.querySelector<HTMLElement>('.novel-tts-bar'), 'tts bar')
    expect(bar.textContent).toContain('第 1 / 3 段')
    expect(bar.textContent).toContain('第一段。')
  })

  it('本书正在听时 pill 是暂停 / 继续：再按不重置位置、不重新起播', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    pinFirstParagraph(container)

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    await act(async () => {
      seekParagraph(2)
    })
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 2 })

    // 第一次再按 = 暂停：会话还在，段号不动；暂停走 pauseListening 而不是第二次 startListening。
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    expect(ttsPlayer.get()).toMatchObject({ active: true, playing: false, paragraphIndex: 2 })
    const synthAfterPause = synthTexts().length

    // 第二次再按 = 继续：仍是第 2 段（不回 0、不改章），已取到的段音频原地续播、不重新合成。
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 2 })
    expect(synthTexts().length).toBe(synthAfterPause)
  })
})

describe('设置面板', () => {
  it('改语速 → setListenRate 并随位置落盘写回 listen 支', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    pinFirstParagraph(container)

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    // 面板的其余入口都在场：音量、跳章、「从阅读位置起播」（引擎选择是 select）
    expect(screen.getByLabelText('音量')).toBeTruthy()
    expect(screen.getByLabelText('引擎')).toBeTruthy()
    expect(screen.getByRole('button', { name: '上一章' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '下一章' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '从阅读位置起播' })).toBeTruthy()
    // 浮窗尺寸是浮窗自己的现场，不投影给阅读器条
    expect(screen.queryByText('浮窗大小')).toBeNull()
    const slider = screen.getByLabelText('语速')
    fireEvent.change(slider, { target: { value: '1.5' } })
    expect(ttsPlayer.get().rate).toBe(1.5)

    // pause 立即 flush 防抖中的位置（不拿墙钟等 2s 防抖窗）：listen 支的参数要带上新语速。
    // 阅读器子树在场时 progress 归阅读会话（ADR-0093），本用例只钉 listen 这一笔。
    fireEvent.click(screen.getByRole('button', { name: '暂停' }))
    const puts = shelfPuts()
    const listen = must(
      puts.find((body) => 'listen' in body),
      'listen body',
    ).listen as Record<string, unknown>
    expect(listen.rate).toBe(1.5)
  })

  it('设置面板走共享浮层契约：入场焦点在面板内，Esc 关闭并还焦触发钮', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))

    const opener = screen.getByRole('button', { name: '听书设置' })
    opener.focus()
    fireEvent.click(opener)
    const panel = screen.getByRole('dialog', { name: '听书设置' })
    expect(panel.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '听书设置' })).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('设置卡头行：左边是可见卡名、右边是关闭钮，卡名就是 dialog 的无障碍名', async () => {
    singleChapter()
    const { container } = renderReader(readerDeps())
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))

    const panel = screen.getByRole('dialog', { name: '听书设置' })
    const title = panel.querySelector('.novel-tts-panel-title')
    expect(title?.textContent, '头行左侧不是空白').toBe('听书设置')
    // 头行两件是兄弟：卡名在前、关闭钮在后（右上角孤零零一颗 X 就是这里缺了标题）
    const close = screen.getByRole('button', { name: '关闭听书设置' })
    expect(title?.nextElementSibling).toBe(close)
    expect(panel.getAttribute('aria-labelledby')).toBe(title?.id)
  })

  it('引擎源没有 voices → 音色行不渲染', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))

    await screen.findByRole('option', { name: '内置朗读' })
    expect(screen.queryByLabelText('音色')).toBeNull()
  })

  it('定时器档位归会话：条卸载再挂回来，chip 仍显示已定的那一档', async () => {
    singleChapter()
    const { container } = renderReader(readerDeps())
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    setListenTimer('chapter')

    // 宿主切走面板 = 阅读器子树整棵卸载；会话与定时器按 ADR-0072 留在场
    cleanup()
    const again = renderReader(readerDeps())
    await waitFor(() => expect(again.container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))

    // 档位只存在 ttsPlayer 里；组件本地态会在重挂时归零，chip 就说谎成「没定」。
    // 查询收进面板内：条上的定时读数与面板里的档位 chip 会给出同一段文字，全局查会撞。
    expect(ttsPlayer.get().timerChoice).toBe('chapter')
    const panel = screen.getByRole('dialog', { name: '听书设置' })
    const chapterChip = [...panel.querySelectorAll('button')].find((b) => b.textContent === '本章结束')
    expect(chapterChip?.getAttribute('aria-pressed')).toBe('true')
  })

  /** 行为裁决（本计划明列的唯一行为变化）：条上的定时 chip 从「只显档位」改为与浮窗同一读数
   *  ——计时中显倒计时、否则档位。两个表面同一件事一个读数，不再各说各话。 */
  it('定时 chip 与浮窗同一读数：计时中显倒计时、否则档位', async () => {
    singleChapter()
    const { container } = renderReader(readerDeps())
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))

    expect(screen.getByTitle('定时').textContent, '没定 → 显「定时」').toBe('定时')
    act(() => {
      setListenTimer(15)
    })
    expect(screen.getByTitle('定时').textContent, '计时中 → 倒计时 m:ss，不再只显档位').toMatch(/^\d+:\d{2}$/)
    expect(screen.getByTitle('定时').textContent).not.toBe('15 分')
    act(() => {
      setListenTimer('chapter')
    })
    expect(screen.getByTitle('定时').textContent, '本章档没有到点时刻，不倒计时').toBe('本章结束')
    act(() => {
      setListenTimer(null)
    })
    expect(screen.getByTitle('定时').textContent, '取消定时回档位空缺').toBe('定时')
  })

  it('引擎清单每次打开设置都重取：配置页新增订阅不靠组件重挂', async () => {
    singleChapter()
    ttsSources = [{ id: 'builtin:baidu', kind: 'builtin' }]
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const select = await screen.findByLabelText<HTMLSelectElement>('引擎')
    await waitFor(() => expect([...select.options].some((o) => o.textContent === '内置朗读')).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    ttsSources = [...ttsSources, { id: 'http:new', kind: 'http', name: '新订阅' }]
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    await waitFor(() =>
      expect(
        [...screen.getByLabelText<HTMLSelectElement>('引擎').options].some((o) => o.textContent === '新订阅'),
      ).toBe(true),
    )
  })

  it('引擎源带 voices → 音色行渲染并可选', async () => {
    singleChapter()
    ttsSources = [
      {
        id: 'builtin:baidu',
        kind: 'builtin',
        voices: [{ id: 'v1', name: '男声一' }],
      },
    ]
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const voice = await screen.findByLabelText('音色')
    fireEvent.change(voice, { target: { value: 'v1' } })
    expect(ttsPlayer.get().voice).toBe('v1')
  })

  it('T1/T2 分片模式切换回默认音色：先落盘 PUT /tts/cast，完成后才发 GET /tts/plan', async () => {
    singleChapter()
    const engineId = 'http:multi'
    ttsSources = [
      {
        id: engineId,
        name: '多声引擎',
        kind: 'http',
        voices: [{ id: 'v1', name: '女声一' }],
        profile: {
          tier: 'T1',
          voiceCountSameLang: 2,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: 'fp-t1',
        },
      },
    ]
    let narratorOnServer: string | null = 'v1'
    let planFetches = 0
    const order: string[] = []
    let releaseCastPut: () => void = () => undefined
    const castPutGate = new Promise<void>((resolve) => {
      releaseCastPut = resolve
    })
    const castView = () => ({
      identity: { key: 'id-k1', title: '书一', author: '作者', schemaVersion: 1 },
      storageKey: 'id-k1',
      graphRevision: 1,
      mode: 'multi' as const,
      narratorScoped: true as const,
      narratorVoiceId: narratorOnServer,
      entities: [],
      constraints: [],
      chaptersRecorded: 1,
      titleRewriteSuggestions: [],
    })
    const baseGet = readerRouteGet({
      chapters: () => chapterNames.map((name) => chapter(name)),
      chapter: () => ({ kind: 'text', text: textOf(0) }),
      shelf: () => [
        shelfEntry({
          listen: {
            chapterIndex: 0,
            paragraphIndex: 0,
            engineId,
            voice: 'v1',
            rate: 1,
            volume: 0.8,
          },
        }),
      ],
      strict: true,
    })
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.startsWith(ROUTES.ttsCastGet.path)) return castView()
      if (path.startsWith(ROUTES.ttsPlan.path)) {
        planFetches += 1
        order.push(`plan:${narratorOnServer ?? 'null'}`)
        return {
          planKey: `plan-${planFetches}`,
          planVersion: 1,
          bookKey: 'k1',
          identityKey: 'id-k1',
          chapterIndex: 0,
          effectiveTier: 'T1',
          mode: 'multi',
          profileFingerprint: 'fp-t1',
          fragments: [
            {
              id: 'ch0:p0:f0',
              paragraphIndex: 0,
              fragmentIndex: 0,
              charStart: 0,
              charEnd: 3,
              text: '第一段。',
              kind: 'narration',
              speakerId: '__narrator__',
              speakerName: '旁白',
              ...(narratorOnServer === null ? {} : { voiceId: narratorOnServer }),
              emotionTag: 'neutral',
              pauseBeforeMs: 0,
              pauseAfterMs: 150,
              confidence: 1,
            },
          ],
          castSummary: [],
          generatedAt: 1,
        }
      }
      return baseGet(path)
    })
    vi.mocked(apiSend).mockImplementation(async (target: RouteTarget<WriteMethod>, body?: unknown) => {
      if (target.path === ROUTES.ttsCastPut.path) {
        order.push('put-start')
        await castPutGate
        const payload = body as { narratorVoiceId?: string }
        if (payload.narratorVoiceId !== undefined) {
          narratorOnServer = payload.narratorVoiceId === '' ? null : payload.narratorVoiceId
        }
        order.push('put-done')
        return castView()
      }
      if (target.path === ROUTES.ttsSynthesize.path) return { key: 'k-frag', playbackRate: 1 }
      if (target.path.startsWith('shelf/')) return {}
      throw new Error(`unexpected ${target.method} ${target.path}`)
    })

    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId,
    })
    await waitFor(() => expect(planFetches).toBe(1))
    expect(ttsPlayer.get().voice).toBe('v1')

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const voice = await screen.findByLabelText<HTMLSelectElement>('音色')
    fireEvent.change(voice, { target: { value: '' } })

    expect(ttsPlayer.get().voice).toBeNull()
    expect(order).toEqual(['plan:v1', 'put-start'])
    expect(planFetches).toBe(1)

    releaseCastPut()
    await waitFor(() => expect(planFetches).toBe(2))
    expect(order).toEqual(['plan:v1', 'put-start', 'put-done', 'plan:null'])
  })

  it('T1/T2 切换旁白 PUT /tts/cast 失败时回滚 ttsPlayer.voice，且不拿失败态重拉 /tts/plan', async () => {
    singleChapter()
    const engineId = 'http:multi'
    ttsSources = [
      {
        id: engineId,
        name: '多声引擎',
        kind: 'http',
        voices: [
          { id: 'v1', name: '女声一' },
          { id: 'v2', name: '男声二' },
        ],
        profile: {
          tier: 'T1',
          voiceCountSameLang: 2,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: 'fp-t1',
        },
      },
    ]
    const planUrls: string[] = []
    const baseGet = readerRouteGet({
      chapters: () => chapterNames.map((name) => chapter(name)),
      chapter: () => ({ kind: 'text', text: textOf(0) }),
      ttsSources: () => ({ sources: ttsSources, hostSpeech: { state: 'absent' } }),
      shelf: () => [
        shelfEntry({
          listen: {
            chapterIndex: 0,
            paragraphIndex: 0,
            engineId,
            voice: 'v1',
            rate: 1,
            volume: 0.8,
          },
        }),
      ],
      strict: true,
    })
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.startsWith(ROUTES.ttsCastGet.path)) {
        return {
          identity: { key: 'id-k1', title: '书一', author: '作者', schemaVersion: 1 },
          storageKey: 'id-k1',
          graphRevision: 1,
          mode: 'multi' as const,
          narratorScoped: true as const,
          narratorVoiceId: 'v1',
          entities: [],
          constraints: [],
          chaptersRecorded: 1,
          titleRewriteSuggestions: [],
        }
      }
      if (path.startsWith(ROUTES.ttsPlan.path)) {
        planUrls.push(path)
        return {
          planKey: `plan-${planUrls.length}`,
          planVersion: 1,
          bookKey: 'k1',
          identityKey: 'id-k1',
          chapterIndex: 0,
          effectiveTier: 'T1',
          mode: 'multi',
          profileFingerprint: 'fp-t1',
          fragments: [
            {
              id: 'ch0:p0:f0',
              paragraphIndex: 0,
              fragmentIndex: 0,
              charStart: 0,
              charEnd: 3,
              text: '第一段。',
              kind: 'narration',
              speakerId: '__narrator__',
              speakerName: '旁白',
              voiceId: 'v1',
              emotionTag: 'neutral',
              pauseBeforeMs: 0,
              pauseAfterMs: 150,
              confidence: 1,
            },
          ],
          castSummary: [],
          generatedAt: 1,
        }
      }
      return baseGet(path)
    })
    vi.mocked(apiSend).mockImplementation(async (target: RouteTarget<WriteMethod>) => {
      if (target.path === ROUTES.ttsCastPut.path) throw new Error('朗读源未就绪')
      if (target.path === ROUTES.ttsSynthesize.path) return { key: 'k-frag', playbackRate: 1 }
      if (target.path.startsWith('shelf/')) return {}
      throw new Error(`unexpected ${target.method} ${target.path}`)
    })

    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId,
    })
    await waitFor(() => expect(planUrls).toHaveLength(1))
    expect(ttsPlayer.get().voice).toBe('v1')

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const voice = await screen.findByLabelText<HTMLSelectElement>('音色')
    fireEvent.change(voice, { target: { value: 'v2' } })

    expect(ttsPlayer.get().voice).toBe('v2')
    await waitFor(() => expect(ttsPlayer.get().voice).toBe('v1'))
    await waitFor(() => expect(planUrls).toHaveLength(2))
    expect(
      planUrls.some((url) => url.includes('v2')),
      'PUT /tts/cast 失败后绝不能拿失败的 v2 拉 /tts/plan',
    ).toBe(false)
    expect(planUrls[1], '回滚后按原旁白 v1 重建章计划').toContain('v1')
  })

  it.each([
    { failed: 'v2', confirmed: 'v3' },
    { failed: 'v3', confirmed: 'v2' },
  ])('浮窗先返回、听书条后返回，$failed 保存失败时播放器与章计划都使用 $confirmed', async ({ failed, confirmed }) => {
    singleChapter()
    const engineId = 'http:multi'
    ttsSources = [
      {
        id: engineId,
        name: '多声引擎',
        kind: 'http',
        voices: [
          { id: 'v1', name: '女声一' },
          { id: 'v2', name: '男声二' },
          { id: 'v3', name: '女声三' },
        ],
        profile: {
          tier: 'T1',
          voiceCountSameLang: 2,
          instructionKind: 'none',
          hasAudioTags: false,
          hasServerRate: false,
          hasVoiceDesign: false,
          profileFingerprint: 'fp-t1',
        },
      },
    ]
    let narratorOnServer: string | null = 'v1'
    const planVoices: Array<string | null> = []
    let releaseV2: () => void = () => undefined
    const v2Gate = new Promise<void>((resolve) => {
      releaseV2 = resolve
    })
    const castView = () => ({
      identity: { key: 'id-k1', title: '书一', author: '作者', schemaVersion: 1 },
      storageKey: 'id-k1',
      graphRevision: 1,
      mode: 'multi' as const,
      narratorScoped: true as const,
      narratorVoiceId: narratorOnServer,
      entities: [],
      constraints: [],
      chaptersRecorded: 1,
      titleRewriteSuggestions: [],
    })
    const baseGet = readerRouteGet({
      chapters: () => chapterNames.map((name) => chapter(name)),
      chapter: () => ({ kind: 'text', text: textOf(0) }),
      ttsSources: () => ({ sources: ttsSources, hostSpeech: { state: 'absent' } }),
      shelf: () => [
        shelfEntry({
          listen: {
            chapterIndex: 0,
            paragraphIndex: 0,
            engineId,
            voice: 'v1',
            rate: 1,
            volume: 0.8,
          },
        }),
      ],
      strict: true,
    })
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.startsWith(ROUTES.ttsCastGet.path)) return castView()
      if (path.startsWith(ROUTES.ttsPlan.path)) {
        const voice = new URLSearchParams(path.split('?')[1] ?? '').get('voice')
        planVoices.push(voice)
        return {
          planKey: `plan-${planVoices.length}`,
          planVersion: 1,
          bookKey: 'k1',
          identityKey: 'id-k1',
          chapterIndex: 0,
          effectiveTier: 'T1',
          mode: 'multi',
          profileFingerprint: 'fp-t1',
          fragments: [
            {
              id: 'ch0:p0:f0',
              paragraphIndex: 0,
              fragmentIndex: 0,
              charStart: 0,
              charEnd: 3,
              text: '第一段。',
              kind: 'narration',
              speakerId: '__narrator__',
              speakerName: '旁白',
              ...(narratorOnServer === null ? {} : { voiceId: narratorOnServer }),
              emotionTag: 'neutral',
              pauseBeforeMs: 0,
              pauseAfterMs: 150,
              confidence: 1,
            },
          ],
          castSummary: [],
          generatedAt: 1,
        }
      }
      return baseGet(path)
    })
    vi.mocked(apiSend).mockImplementation(async (target: RouteTarget<WriteMethod>, body?: unknown) => {
      if (target.path === ROUTES.ttsCastPut.path) {
        const payload = body as { narratorVoiceId?: string }
        if (payload.narratorVoiceId === 'v2') await v2Gate
        if (payload.narratorVoiceId === failed) throw new Error('保存失败')
        if (payload.narratorVoiceId !== undefined) {
          narratorOnServer = payload.narratorVoiceId === '' ? null : payload.narratorVoiceId
        }
        return castView()
      }
      if (target.path === ROUTES.ttsSynthesize.path) return { key: 'k-frag', playbackRate: 1 }
      if (target.path.startsWith('shelf/')) return {}
      throw new Error(`unexpected ${target.method} ${target.path}`)
    })

    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId,
    })
    await waitFor(() => expect(planVoices).toHaveLength(1))
    expect(ttsPlayer.get().voice).toBe('v1')

    // 听书条（第一张设置面）：选 v2，PUT 挂起；随后关闭这张设置面。
    const bar = render(createElement(TtsSettingsRows, { sources: ttsSources, surface: 'bar', bookKey: 'k1' }))
    const barVoice = await screen.findByLabelText<HTMLSelectElement>('音色')
    fireEvent.change(barVoice, { target: { value: 'v2' } })
    expect(ttsPlayer.get().voice).toBe('v2')
    bar.unmount()

    // 浮窗（第二张设置面）先返回。若它失败，此时 v2 尚未确认，播放器应先回到 v1。
    render(createElement(TtsSettingsRows, { sources: ttsSources, surface: 'float', bookKey: 'k1' }))
    const floatVoice = await screen.findByLabelText<HTMLSelectElement>('音色')
    fireEvent.change(floatVoice, { target: { value: 'v3' } })
    const interim = failed === 'v3' ? 'v1' : 'v3'
    await waitFor(() => expect(planVoices[1]).toBe(interim))
    expect(ttsPlayer.get().voice).toBe(interim)

    releaseV2()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(narratorOnServer).toBe(confirmed)
    expect(ttsPlayer.get().voice).toBe(confirmed)
    expect(planVoices.at(-1)).toBe(confirmed)
    expect(planVoices, '失败态不该被拿去重拉计划').not.toContain(failed)
  })

  it('待机绑定（摸鱼待机卡）：读入服务端旁白、选音色落盘 PUT /tts/cast、失败回滚，且切引擎不清成 null 遮蔽 narratorOf', async () => {
    const sources: TtsSourceInfo[] = [
      {
        id: 'http:a',
        name: '源甲',
        kind: 'http',
        voices: [
          { id: 'va1', name: '甲一' },
          { id: 'va2', name: '甲二' },
        ],
      },
      {
        id: 'http:b',
        name: '源乙',
        kind: 'http',
        voices: [{ id: 'vb1', name: '乙一' }],
      },
    ]
    const serverVoices = new Map<string, string | null>([
      ['http:a', 'va1'],
      ['http:b', 'vb1'],
    ])
    let failNextPut = false
    const castPuts: Array<{ engine: string; narratorVoiceId?: string }> = []
    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.startsWith(ROUTES.ttsCastGet.path)) {
        const query = new URLSearchParams(path.split('?')[1] ?? '')
        const engineId = query.get('engine') ?? 'http:a'
        const voiceId = serverVoices.get(engineId) ?? null
        return {
          identity: { key: 'id-k1', title: '书一', author: '作者', schemaVersion: 1 },
          storageKey: 'id-k1',
          graphRevision: 1,
          mode: 'single' as const,
          narratorScoped: true as const,
          narratorVoiceId: voiceId,
          entities: [],
          constraints: [],
          chaptersRecorded: 1,
          titleRewriteSuggestions: [],
        }
      }
      throw new Error(`unexpected GET ${path}`)
    })
    vi.mocked(apiSend).mockImplementation(async (target: RouteTarget<WriteMethod>, body?: unknown) => {
      if (target.path === ROUTES.ttsCastPut.path) {
        if (failNextPut) throw new Error('503 service unavailable')
        const payload = body as { engine: string; narratorVoiceId?: string }
        castPuts.push(payload)
        const next = payload.narratorVoiceId === '' ? null : (payload.narratorVoiceId ?? null)
        serverVoices.set(payload.engine, next)
        return {
          identity: { key: 'id-k1', title: '书一', author: '作者', schemaVersion: 1 },
          storageKey: 'id-k1',
          graphRevision: 2,
          mode: 'single' as const,
          narratorScoped: true as const,
          narratorVoiceId: next,
          entities: [],
          constraints: [],
          chaptersRecorded: 1,
          titleRewriteSuggestions: [],
        }
      }
      throw new Error(`unexpected ${target.method} ${target.path}`)
    })

    const onListen = vi.fn()
    function Harness() {
      const [draft, setDraft] = useState<MoyuListenDraft>({})
      const ttsState = ttsPlayer.get()
      const readout = useMoyuListenReadout({
        t: (key) => key,
        listen: { showing: false, active: false, busy: false, chapterIndex: 0, paragraphIndex: 0 },
        tts: ttsState,
        listenFace: listenFaceOf(ttsState),
        toc: [{ name: '第一章', url: 'u1' }],
        currentChapter: 0,
        listenDraft: draft,
        setListenDraft: setDraft,
        savedListen: { engineId: 'http:a', voice: null, rate: 1, volume: 0.8 },
        listenSources: sources,
        onListen,
        setListenPanelOpen: () => undefined,
      })
      return createElement(
        'div',
        null,
        createElement(TtsSettingsRows, {
          sources,
          surface: 'bar',
          bookKey: 'k1',
          binding: readout.idleSettingsBinding,
        }),
        createElement('button', { type: 'button', onClick: () => readout.startMoyuListen(false) }, 'idle-start'),
      )
    }

    render(createElement(Harness))
    const voiceSelect = await screen.findByLabelText<HTMLSelectElement>('音色')
    await waitFor(() => expect(voiceSelect.value).toBe('va1'))

    // 1. 待机下选新音色 → 落盘 PUT /tts/cast
    fireEvent.change(voiceSelect, { target: { value: 'va2' } })
    await waitFor(() => expect(castPuts).toContainEqual({ bookKey: 'k1', engine: 'http:a', narratorVoiceId: 'va2' }))
    expect(voiceSelect.value).toBe('va2')

    // 2. PUT /tts/cast 失败 → 回滚显示与待机草稿到 va2（起播不再发出失败的 va1）
    failNextPut = true
    fireEvent.change(voiceSelect, { target: { value: 'va1' } })
    expect(voiceSelect.value).toBe('va1')
    await waitFor(() => expect(voiceSelect.value).toBe('va2'))
    fireEvent.click(screen.getByRole('button', { name: 'idle-start' }))
    expect(onListen).toHaveBeenLastCalledWith({ voice: 'va2' })
    onListen.mockClear()

    // 3. 切换引擎到 http:b → 读取服务端保存的 vb1，且起播不传 voice: null（让 startSession 查 narratorOf）
    fireEvent.change(screen.getByLabelText('引擎'), { target: { value: 'http:b' } })
    await waitFor(() => expect(voiceSelect.value).toBe('vb1'))
    fireEvent.click(screen.getByRole('button', { name: 'idle-start' }))
    expect(onListen).toHaveBeenCalledWith({ engineId: 'http:b' })
  })

  it('直出模式音色行读 browserTtsVoices()', async () => {
    singleChapter()
    const synth = new FakeSpeechSynthesis()
    synth.voices = [new FakeVoice('bv1', '本地女声', 'zh-CN')]
    vi.stubGlobal('speechSynthesis', synth)
    vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)

    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
      engineId: 'browser:local',
    })
    await waitFor(() => expect(container.querySelector('.novel-tts-bar')).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const voice = await screen.findByLabelText('音色')
    // 语区跟着名字上屏：平台表里几十支跨语种的音色，只给厂商昵称就是让用户盲选
    expect(voice.textContent).toContain('本地女声（zh-CN）')
  })

  it('平台音色迟到（voiceschanged）：投影随事件补上，不等下一次重渲染碰运气', () => {
    const synth = new FakeSpeechSynthesis()
    vi.stubGlobal('speechSynthesis', synth)
    const h = renderHook(() => useDirectVoices())
    expect(h.result.current, '冷启动空表').toEqual([])

    synth.voices = [new FakeVoice('late', '迟到的嗓音')]
    act(() => {
      synth.emitVoicesChanged()
    })
    expect(h.result.current).toEqual([{ id: 'late', name: '迟到的嗓音', lang: 'zh-CN' }])
    h.unmount()
    // 退订要真的退掉：卸载后再来一发不该把已走的订阅者叫回来
    synth.voices = [new FakeVoice('later', '更晚的嗓音')]
    act(() => {
      synth.emitVoicesChanged()
    })
    expect(h.result.current, '已卸载的订阅不复活').toEqual([{ id: 'late', name: '迟到的嗓音', lang: 'zh-CN' }])
  })
})

describe('条上直接控制：语速 / 定时单击循环', () => {
  async function openListeningBar(): Promise<void> {
    singleChapter()
    const { container } = renderReader(readerDeps())
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))
  }

  it('语速按钮单击循环：1x → 1.25x → 1.5x → 1.75x；越过 3x 回 0.5x；不弹设置卡', async () => {
    await openListeningBar()
    const rate = screen.getByTitle('语速')
    expect(ttsPlayer.get().rate).toBe(1)

    fireEvent.click(rate)
    expect(ttsPlayer.get().rate).toBe(1.25)
    fireEvent.click(rate)
    expect(ttsPlayer.get().rate).toBe(1.5)
    fireEvent.click(rate)
    expect(ttsPlayer.get().rate).toBe(1.75)
    expect(screen.queryByRole('dialog', { name: '听书设置' }), '语速循环不打开设置卡').toBeNull()

    act(() => {
      setListenRate(3)
    })
    fireEvent.click(rate)
    expect(ttsPlayer.get().rate, '上限回卷到最低档').toBe(0.5)
    act(() => {
      setListenRate(1.13)
    })
    fireEvent.click(rate)
    expect(ttsPlayer.get().rate, '非档位值落到下一个更大的档').toBe(1.25)
  })

  it('定时按钮单击循环：关闭 → 15 → 30 → 60 → 本章结束 → 关闭；不弹设置卡', async () => {
    await openListeningBar()
    const timer = screen.getByTitle('定时')
    expect(timer.getAttribute('aria-label'), '未设定时报档位，不重复名词').toBe('定时 关闭，点击切换下一档')

    fireEvent.click(timer)
    expect(ttsPlayer.get().timerChoice).toBe(15)
    expect(screen.getByTitle('定时').textContent).toMatch(/^\d+:\d{2}$/)
    expect(timer.getAttribute('aria-label'), '计时中仍报预设档位，不把倒计时当选项').toBe('定时 15 分，点击切换下一档')
    fireEvent.click(timer)
    expect(ttsPlayer.get().timerChoice).toBe(30)
    fireEvent.click(timer)
    expect(ttsPlayer.get().timerChoice).toBe(60)
    fireEvent.click(timer)
    expect(ttsPlayer.get().timerChoice).toBe('chapter')
    expect(screen.getByTitle('定时').textContent).toBe('本章结束')
    expect(timer.getAttribute('aria-label')).toBe('定时 本章结束，点击切换下一档')
    fireEvent.click(timer)
    expect(ttsPlayer.get().timerChoice, '本章结束再点回到关闭').toBeNull()
    expect(screen.getByTitle('定时').textContent).toBe('定时')
    expect(timer.getAttribute('aria-label')).toBe('定时 关闭，点击切换下一档')
    expect(screen.queryByRole('dialog', { name: '听书设置' }), '定时循环不打开设置卡').toBeNull()
  })

  it('条上语速档位落在 TTS_RATE 定义域内且升序', () => {
    const steps = [...RATE_STEPS]
    expect(steps[0], '首档跟定义域下限').toBe(TTS_RATE.min)
    expect(steps.at(-1), '末档跟定义域上限').toBe(TTS_RATE.max)
    expect(
      [...steps].sort((a, b) => a - b),
      '档位升序',
    ).toEqual(steps)
    expect(
      steps.every((step) => step >= TTS_RATE.min && step <= TTS_RATE.max),
      '无一越界',
    ).toBe(true)
  })
})

describe('起播入口：悬停 / 选区与阅读位置', () => {
  it('悬停正文段 → 左缘「从本段听」微按钮 → 从该段起播', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())

    const p = must(container.querySelector<HTMLElement>('[data-chapter="0"] p[data-pidx="1"]'), 'paragraph 1')
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(box(100, 100, 300, 24))
    fireEvent.pointerMove(p, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 110 })

    const button = await screen.findByRole('button', { name: '从本段听' })
    expect(button.className).toContain('is-hover')
    fireEvent.click(button)
    await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 1 })
    expect(screen.queryByRole('button', { name: '从本段听' }), '起播后按钮收起').toBeNull()
  })

  it('鼠标拖选正文不弹选区浮钮；键盘划选仍弹备用胶囊起播', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())

    const p = must(container.querySelector<HTMLElement>('[data-chapter="0"] p[data-pidx="1"]'), 'paragraph 1')
    fireEvent.pointerDown(p, { pointerType: 'mouse', button: 0 })
    const range = document.createRange()
    range.selectNodeContents(p)
    const selection = window.getSelection()
    expect(selection).not.toBeNull()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent(document, new Event('selectionchange'))
    fireEvent.mouseUp(p)
    expect(screen.queryByRole('button', { name: '从本段听' }), '鼠标拖选不弹浮钮').toBeNull()

    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    fireEvent(document, new Event('selectionchange'))
    const capsule = await screen.findByRole('button', { name: '从本段听' })
    expect(capsule.className).toContain('is-selection')
    fireEvent.click(capsule)
    await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
    expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 1 })
  })

  it('「从阅读位置起播」读探针的 DOM 几何（视口顶所在段）', async () => {
    singleChapter()
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(ttsPlayer.get().playing).toBe(true))

    const block = must(container.querySelector<HTMLElement>('[data-chapter="0"]'), 'chapter block')
    const ps = [...block.querySelectorAll('p[data-pidx]')] as HTMLElement[]
    vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(-200, 2000))
    vi.spyOn(must(ps[0], 'p0'), 'getBoundingClientRect').mockReturnValue(rect(-200, 20))
    vi.spyOn(must(ps[1], 'p1'), 'getBoundingClientRect').mockReturnValue(rect(-20, 20))
    vi.spyOn(must(ps[2], 'p2'), 'getBoundingClientRect').mockReturnValue(rect(80, 20))

    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    fireEvent.click(screen.getByRole('button', { name: '从阅读位置起播' }))
    await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(1))
    expect(ttsPlayer.get().chapterIndex).toBe(0)
  })

  it('本书不是正在听的那本 → 不渲染条形与「从阅读位置起播」', async () => {
    await startListening({
      sourceId: 's1',
      bookKey: 'k2',
      title: '书二',
      chapterIndex: 0,
      paragraphIndex: 0,
    })
    expect(ttsPlayer.get().active).toBe(true)

    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    expect(container.querySelector('.novel-tts-bar')).toBeNull()
    expect(screen.queryByRole('button', { name: '从阅读位置起播' })).toBeNull()
    expect(screen.getByRole('button', { name: '听书' })).toBeTruthy()
  })
})

describe('失败码 → 文案（不渲染裸码）', () => {
  it('空目录起播 → 本地化提示，不含 TTS_CHAPTERS_EMPTY', async () => {
    chapterNames = []
    chapterTexts = []
    const pushError = vi.fn()
    const deps = readerDeps({ pushError })
    renderReader(deps)
    await waitFor(() => expect(screen.getByRole('button', { name: '听书' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() => expect(pushError).toHaveBeenCalledWith('这本书没有可朗读的章节。'))
    expect(String(pushError.mock.calls[0]?.[0])).not.toContain('TTS_')
  })

  it('直出源无音色起播 → 本地化提示，不含 TTS_NO_VOICES', async () => {
    shelf = [
      shelfEntry({
        listen: {
          chapterIndex: 0,
          paragraphIndex: 0,
          engineId: 'browser:local',
          voice: null,
          rate: 1,
          volume: 0.8,
        },
      }),
    ]
    const pushError = vi.fn()
    const deps = readerDeps({ pushError })
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    await waitFor(() => expect(panelShelf.get().books).not.toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '听书' }))
    await waitFor(() =>
      expect(pushError).toHaveBeenCalledWith('当前设备没有可用的浏览器语音——可在听书设置里换用内置朗读。'),
    )
    expect(String(pushError.mock.calls[0]?.[0])).not.toContain('TTS_')
  })
})

describe('定位到正在念的段', () => {
  it('目标章不在已载窗口：点击定位会显式导航到那一章（写进度是这次导航自己的语义）', async () => {
    shelf = [shelfEntry({ totalChapters: 3 })]
    chapterNames = ['第一章', '第二章', '第三章']
    chapterTexts = [['第一章第一段。'], ['第二章第一段。'], ['第三章第一段。']]
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 2,
      paragraphIndex: 0,
    })
    // 跟读可以先于预取发出请求。直接挡住目标章，并且只认点击后送出的进度。
    const target = deferred<undefined>()
    const deps = readerDeps({}, new Map([[2, target.promise]]))
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    expect(ttsPlayer.get().chapterIndex).toBe(2)
    expect(container.querySelector('[data-chapter="2"]'), '章 2 还没载').toBeNull()

    deps.apiSend.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
    await waitFor(() =>
      expect(
        deps.apiSend.mock.calls.some(([, body]) => {
          const progress = (body as { progress?: { chapterIndex?: number } } | null)?.progress
          return progress?.chapterIndex === 2
        }),
      ).toBe(true),
    )

    target.resolve(undefined)
    await waitFor(() => expect(container.querySelector('[data-chapter="2"]')).not.toBeNull())
    expect(container.querySelector('[data-chapter="2"] .novel-tts-live')?.textContent).toBe('第三章第一段。')
  })

  it.each([2400, 1850])('章到货后定位到命中段，读到屏底夹取时仍从该段起播（内容高 %i）', async (height) => {
    chapterNames = ['第一章', '第二章', '第三章']
    chapterTexts = [['第一章第一段。'], ['第二章第一段。'], ['第三章第一段。', '第三章第二段。', '第三章第三段。']]
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 2,
      paragraphIndex: 1,
    })
    // 阅读器的真实滚动容器：可视高 600。jsdom 没有排版引擎，替身要自己保一条
    // 几何关系——章块的「内容坐标」固定，rect 随容器 scrollTop 平移。静态矩形下「先落位再
    // 跳章」与「先跳章再落位」的两次加法可交换，量不出本次回归（最终都是章首高度 + 顶对齐位移）。
    const scrollport = document.createElement('div')
    scrollport.style.overflowY = 'auto'
    Object.defineProperty(scrollport, 'clientHeight', { value: 600, configurable: true })
    Object.defineProperty(scrollport, 'scrollHeight', { value: height, configurable: true })
    let scrollTop = 0
    Object.defineProperty(scrollport, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.min(height - 600, Math.max(0, value))
      },
      configurable: true,
    })
    document.body.append(scrollport)
    const chapterTop = [0, 800, 1500]
    const chapterHeight = [800, 700, height - 1500]
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ): DOMRect {
      if (this === scrollport) return rect(0, 600) // 视口盒钉在屏幕顶
      const chapter = this.closest('[data-chapter]')
      if (chapter === null) return rect(0, 0)
      const index = Number(chapter.getAttribute('data-chapter'))
      const top = chapterTop[index] ?? 0
      if (this === chapter) return rect(top - scrollport.scrollTop, chapterHeight[index] ?? 0)
      const pidx = this.getAttribute('data-pidx')
      // 段在章内的固定位置：内容坐标 = 章顶 + 100 + 段号 × 100
      return pidx === null ? rect(0, 0) : rect(top + 100 + Number(pidx) * 100 - scrollport.scrollTop, 20)
    })
    try {
      const target = deferred<undefined>()
      const deps = readerDeps({}, new Map([[2, target.promise]]))
      const { container } = render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: '书一', deps }), {
        container: scrollport,
      })
      await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
      expect(container.querySelector('[data-chapter="2"]'), '章 2 还没载').toBeNull()

      fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
      target.resolve(undefined)
      await waitFor(() => expect(container.querySelector('[data-chapter="2"]')).not.toBeNull())
      // 命中段是第三章第二段：内容坐标 1500 + 100 + 1×100 = 1700，高 20。顶对齐即
      // 1700（落到带顶）。章首对齐那条路会给 1500——差的就是「先落位再顶对齐」。
      await waitFor(() => expect(scrollport.scrollTop).toBe(Math.min(1700, height - 600)))
      await waitFor(() => expect(readingProbeNow()?.()).toEqual({ chapterIndex: 2, paragraphIndex: 1 }))
      fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
      fireEvent.click(screen.getByRole('button', { name: '从阅读位置起播' }))
      await waitFor(() => expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 2, paragraphIndex: 1 }))
    } finally {
      rectSpy.mockRestore()
      scrollport.remove()
    }
  })
})

describe('剥重复章名后的段号（ReaderView 接线）', () => {
  it('正文首行重复章名被剥掉：data-pidx 从 1 起，跟读高亮落在真正的第一行正文上', async () => {
    // 播放层念的是原样正文（第一段就是章名），屏上却由 h2 单独出章名、正文首行被剥。
    // 两套号差 1：ReaderView 的 paragraphBase 不接到 ChapterBody，高亮与「从本段听」就整体早一段。
    chapterNames = ['第一章']
    chapterTexts = [['第一章', '正文一。', '正文二。', '正文三。']]
    const deps = readerDeps()
    const { container } = renderReader(deps)
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    expect([...container.querySelectorAll('[data-chapter="0"] p')].map((p) => p.getAttribute('data-pidx'))).toEqual([
      '1',
      '2',
      '3',
    ])
    expect(container.querySelector('[data-chapter="0"] p[data-pidx="0"]'), '被剥的章名行不在屏上').toBeNull()

    await act(async () => {
      await startListening({ sourceId: 's1', bookKey: 'k1', title: '书一', chapterIndex: 0, paragraphIndex: 1 })
    })
    const live = must(container.querySelector('.novel-tts-live'), '命中段')
    expect(live.getAttribute('data-pidx')).toBe('1')
    expect(live.textContent).toBe('正文一。')
  })
})

describe('阅读探针', () => {
  it('翻页正文尚未到达时不虚构第零段，让起播层按书架记录回退', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    chapterNames = ['第一章']
    chapterTexts = [['第一章第一段。']]
    setPref({ readingMode: 'page' })
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { container, unmount } = renderReader(readerDeps({}, new Map([[0, gate]])))
    try {
      await waitFor(() => expect(screen.getByLabelText('下一页')).toBeTruthy())
      expect(must(readingProbeNow(), 'probe')()).toBeNull()
      release()
      await waitFor(() => expect(container.querySelector('[data-pidx]')).not.toBeNull())
      await waitFor(() => expect(must(readingProbeNow(), 'probe')()).toEqual({ chapterIndex: 0, paragraphIndex: 0 }))
    } finally {
      unmount()
      release()
      setPref({ readingMode: 'scroll' })
    }
  })

  it('摸鱼切到第二章的轨迹页，从阅读位置起播仍以当前阅读章兜底', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    chapterNames = ['第一章', '第二章']
    chapterTexts = [['第一章第一段。'], ['第二章第一段。']]
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    await startListening({ sourceId: 's1', bookKey: 'k1', title: '书一', chapterIndex: 0, paragraphIndex: 0 })
    const { container, unmount } = renderReader(readerDeps())
    try {
      fireEvent.click(await screen.findByRole('button', { name: '下一章' }))
      await waitFor(() => expect(container.querySelector('[data-turn-index="1"]')).not.toBeNull())
      fireEvent.click(screen.getByRole('tab', { name: '轨迹' }))
      expect(must(readingProbeNow(), 'probe')()).toBeNull()
      fireEvent.click(must(container.querySelector<HTMLElement>('[data-composer-stat="listen"]'), 'listen dock cell'))
      fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
      fireEvent.click(screen.getByRole('button', { name: '从阅读位置起播' }))
      await waitFor(() => expect(ttsPlayer.get().chapterIndex).toBe(1))
    } finally {
      unmount()
      setPref({ readingMode: 'scroll', moyuReveal: 'stream' })
    }
  })

  it('挂载注册、卸载注销', async () => {
    const deps = readerDeps()
    const { container, unmount } = renderReader(deps)
    expect(readingProbeNow()).not.toBeNull()
    await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
    unmount()
    expect(readingProbeNow()).toBeNull()
  })

  it('返值与 DOM 几何一致：视口顶所在章 + 章内该段', () => {
    const holder = document.createElement('div')
    document.body.append(holder)
    const makeChapter = (tops: number[]): { block: HTMLElement; ps: HTMLElement[] } => {
      const block = document.createElement('div')
      block.dataset.chapter = '0'
      const ps = tops.map((top, i) => {
        const p = document.createElement('p')
        p.dataset.pidx = String(i)
        block.append(p)
        vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(rect(top, 20))
        return p
      })
      holder.append(block)
      return { block, ps }
    }

    const first = makeChapter([-200, -20, 80])
    const second = makeChapter([180, 260])
    vi.spyOn(first.block, 'getBoundingClientRect').mockReturnValue(rect(-200, 400))
    vi.spyOn(second.block, 'getBoundingClientRect').mockReturnValue(rect(180, 200))

    expect(readingPositionAt([first.block, second.block], 0)).toEqual({ chapterIndex: 0, paragraphIndex: 1 })
    expect(readingPositionAt([first.block, second.block], 190)).toEqual({ chapterIndex: 1, paragraphIndex: 0 })
    expect(readingPositionAt([null, second.block], 0)).toEqual({ chapterIndex: 1, paragraphIndex: 0 })
    expect(readingPositionAt([], 0)).toBeNull()
    holder.remove()
  })

  it('稀疏章数组（跳章打开时的洞）按在场章块量，不炸', () => {
    const holder = document.createElement('div')
    document.body.append(holder)
    const block = document.createElement('div')
    block.dataset.chapter = '2'
    const p = document.createElement('p')
    p.dataset.pidx = '4'
    block.append(p)
    holder.append(block)
    vi.spyOn(block, 'getBoundingClientRect').mockReturnValue(rect(-100, 500))
    vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(rect(-100, 20))

    // 跳章打开时 ReaderView 先把 chapterRefs 清空、逐章渲染才补格：缺席下标是 undefined 洞，
    // 不是显式 null。对洞取几何会抛，抛点会被播放层当「量不到」吞掉、静默退回比例估算。
    const sparse: Array<Element | null> = []
    sparse[2] = block
    expect(Object.hasOwn(sparse, 0)).toBe(false)

    expect(readingPositionAt(sparse, 0)).toEqual({ chapterIndex: 2, paragraphIndex: 4 })
    holder.remove()
  })

  it('摸鱼模式与另两种模式共用同一个阅读位置探针：章＝当前章，段＝舞台滚动区视口顶所在段', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    chapterNames = ['第一章', '第二章']
    chapterTexts = [['第一段。', '第二段。', '第三段。'], ['第二章正文。']]
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    const deps = readerDeps()
    const { container, unmount } = renderReader(deps)
    try {
      await waitFor(() => expect(container.querySelectorAll('.novel-moyu-column [data-pidx]').length).toBe(3))
      // 舞台滚动区视口顶钉在第 2 段：第 1 段整条离线、第 2 段跨线（判据见 `viewport-top.ts`）
      const scroller = must(container.querySelector<HTMLElement>('.novel-moyu-scroll'), 'moyu scroll')
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(rect(0, 700))
      const ps = [...container.querySelectorAll<HTMLElement>('.novel-moyu-column [data-pidx]')]
      vi.spyOn(must(ps[0], 'p0'), 'getBoundingClientRect').mockReturnValue(rect(-60, 20))
      vi.spyOn(must(ps[1], 'p1'), 'getBoundingClientRect').mockReturnValue(rect(-20, 40))
      // jsdom 未桩的元素是零矩形，会假冒「压线」：第 3 段必须显式放到线下方
      vi.spyOn(must(ps[2], 'p2'), 'getBoundingClientRect').mockReturnValue(rect(80, 20))

      const probe = readingProbeNow()
      expect(probe, '摸鱼模式必须和滚动 / 翻页一样交出阅读位置（否则「起播」只能退回播放层旧章）').not.toBeNull()
      expect(must(probe, 'probe')()).toEqual({ chapterIndex: 0, paragraphIndex: 1 })
    } finally {
      unmount()
      setPref({ readingMode: 'scroll', moyuReveal: 'stream' })
    }
  })

  it('摸鱼的「从阅读位置起播」读同一枚探针：从舞台可见段起播，不从正在播放的旧段续上', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    singleChapter()
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    await act(async () => {
      await startListening({ sourceId: 's1', bookKey: 'k1', title: '书一', chapterIndex: 0, paragraphIndex: 0 })
    })
    const deps = readerDeps()
    const { container, unmount } = renderReader(deps)
    try {
      await waitFor(() => expect(container.querySelectorAll('.novel-moyu-column [data-pidx]').length).toBe(3))
      const scroller = must(container.querySelector<HTMLElement>('.novel-moyu-scroll'), 'moyu scroll')
      vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(rect(0, 700))
      const ps = [...container.querySelectorAll<HTMLElement>('.novel-moyu-column [data-pidx]')]
      vi.spyOn(must(ps[0], 'p0'), 'getBoundingClientRect').mockReturnValue(rect(-60, 20))
      vi.spyOn(must(ps[1], 'p1'), 'getBoundingClientRect').mockReturnValue(rect(-20, 20))
      vi.spyOn(must(ps[2], 'p2'), 'getBoundingClientRect').mockReturnValue(rect(0, 40))

      // 控制器与设置卡都收在状态坞的听书格弹层里：先点开那一格
      fireEvent.click(must(container.querySelector<HTMLElement>('[data-composer-stat="listen"]'), 'listen dock cell'))
      fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
      fireEvent.click(screen.getByRole('button', { name: '从阅读位置起播' }))
      // 起播落点跟探针走：视口顶在第 3 段 → 从第 3 段起，而不是正在念的第 1 段。
      await waitFor(() => expect(ttsPlayer.get().paragraphIndex).toBe(2))
      expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 2 })
    } finally {
      unmount()
      setPref({ readingMode: 'scroll', moyuReveal: 'stream' })
    }
  })

  it('摸鱼模式悬停段落的「从本段听」：从目标段起播（独立于会暂停的开关入口）', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    singleChapter()
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    const deps = readerDeps()
    const { container, unmount } = renderReader(deps)
    try {
      await waitFor(() => expect(container.querySelectorAll('.novel-moyu-column [data-pidx]').length).toBe(3))
      const p = must(container.querySelector<HTMLElement>('.novel-moyu-column [data-pidx="1"]'), 'moyu paragraph 1')
      vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(box(100, 100, 300, 24))
      fireEvent.pointerMove(p, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 110 })

      const button = await screen.findByRole('button', { name: '从本段听' })
      expect(button.className).toContain('is-moyu')
      fireEvent.click(button)
      await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
      expect(ttsPlayer.get()).toMatchObject({ bookKey: 'k1', chapterIndex: 0, paragraphIndex: 1 })
    } finally {
      unmount()
      setPref({ readingMode: 'scroll', moyuReveal: 'stream' })
    }
  })

  it('摸鱼模式挂在 ReaderView 下：用户让位后听书显式跳章仍能接回跟随并切章（父级不清空共享基线）', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    const { jumpToChapter } = await import('../../../packages/client/src/tts/player.js')
    chapterNames = ['第一章', '第二章', '第三章']
    chapterTexts = [['第一章正文。'], ['第二章正文。'], ['第三章正文。']]
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
    })
    setPref({ readingMode: 'moyu', moyuReveal: 'instant' })
    const deps = readerDeps()
    const { container, unmount } = renderReader(deps)
    try {
      await waitFor(() => expect(container.querySelector('[data-turn-index="0"]')).not.toBeNull())
      // 用户主动方向键跳章 → 摸鱼进入让位态（chapter 0 -> 1）
      fireEvent.keyDown(document, { key: 'ArrowRight' })
      await waitFor(() => expect(container.querySelector('[data-turn-index="1"]')).not.toBeNull())
      // 听书显式跳章到第 3 章（0 -> 2）：父级 useReaderLifecycle 不得清空共享 chapterBaseline，摸鱼应接回跟随并切到第 3 章
      await act(async () => {
        await jumpToChapter(2)
      })
      await waitFor(() => expect(container.querySelector('[data-turn-index="2"]')).not.toBeNull())
    } finally {
      unmount()
      setPref({ readingMode: 'scroll', moyuReveal: 'stream' })
    }
  })
})

describe('翻页模式与听书联动集成', () => {
  it('翻页模式自动跟翻跨章、用户翻页让位、点击定位恢复跟随并对齐章、设置卡片打开时让出翻页键', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    chapterNames = ['第一章', '第二章', '第三章']
    chapterTexts = [['第一章第一段。'], ['第二章第一段。'], ['第三章第一段。', '第三章第二段。']]
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
    })
    setPref({ readingMode: 'page' })
    const deps = readerDeps()
    try {
      const { container } = render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: '书一', deps }))
      await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())

      // 1. 听书跳章到第 1 章：翻页模式自动跟翻到第 1 章
      seekParagraph(0)
      act(() => {
        // 用 player 的 skipChapter 驱动跨章
        void import('../../../packages/client/src/tts/player.js').then((m) => m.jumpToChapter(1))
      })
      await waitFor(() => expect(container.querySelector('[data-chapter="1"]')).not.toBeNull())

      // 2. 打开听书设置卡后按 ArrowRight 不触发翻页（keyboardBlocked 生效）
      fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
      expect(screen.getByRole('dialog', { name: '听书设置' })).toBeTruthy()
      fireEvent.keyDown(document, { key: 'ArrowRight' })
      expect(container.querySelector('[data-chapter="1"]')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '关闭听书设置' }))

      // 3. 用户主动点下一页跨到第 2 章 → 跟读让位，随后听书跳到第 0 章不会自动拉走用户
      fireEvent.click(screen.getByLabelText('下一页'))
      await waitFor(() => expect(container.querySelector('[data-chapter="2"]')).not.toBeNull())

      // 4. 点「定位到正在念的段」恢复跟随并跳回当前听书章（第 1 章）
      fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
      await waitFor(() => expect(container.querySelector('[data-chapter="1"]')).not.toBeNull())
    } finally {
      setPref({ readingMode: 'scroll', pageAnimation: 'flip' })
    }
  })

  it('让位后读一次阅读位置探针不触发接回与跳章', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    chapterNames = ['第一章', '第二章']
    chapterTexts = [['第一章第一段。'], ['第二章第一段。']]
    await startListening({
      sourceId: 's1',
      bookKey: 'k1',
      title: '书一',
      chapterIndex: 0,
      paragraphIndex: 0,
    })
    setPref({ readingMode: 'page' })
    const deps = readerDeps()
    try {
      const { container } = render(createElement(ReaderView, { sourceId: 's1', bookKey: 'k1', title: '书一', deps }))
      await waitFor(() => expect(container.querySelector('[data-chapter="0"]')).not.toBeNull())
      fireEvent.click(screen.getByLabelText('下一页'))
      await waitFor(() => expect(container.querySelector('[data-chapter="1"]')).not.toBeNull())

      await waitFor(() =>
        expect(must(readingProbeNow(), 'probe')(), '探针读的是眼前这一页').toEqual({
          chapterIndex: 1,
          paragraphIndex: 0,
        }),
      )
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(container.querySelector('[data-chapter="1"]'), '读探针不改当前章').not.toBeNull()
      expect(container.querySelector('[data-chapter="0"]'), '不跳回听书章').toBeNull()
    } finally {
      setPref({ readingMode: 'scroll', pageAnimation: 'flip' })
    }
  })

  it('翻页模式点「从本段听」微按钮（含内部 svg）从该段起播且不翻页', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    singleChapter()
    setPref({ readingMode: 'page', pageColumns: 'single', pageAnimation: 'none' })
    const deps = readerDeps()
    try {
      const { container } = renderReader(deps)
      await waitFor(() => expect(container.querySelector('.novel-book-track.is-settled')).not.toBeNull())
      await waitFor(() => expect(container.querySelector('.novel-book-track [data-pidx="1"]')).not.toBeNull())
      await settlePagedLayout()
      const p = must(container.querySelector<HTMLElement>('.novel-book-track [data-pidx="1"]'), 'paragraph 1')
      vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(box(100, 100, 300, 24))
      const pageBefore = container.querySelector('[data-novel-page-num]')?.textContent

      fireEvent.pointerMove(p, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 110 })
      const button = await screen.findByRole('button', { name: '从本段听' })
      expect(button.className).toContain('is-hover')
      expect(button.closest('.novel-book-shell'), '按钮挂在阅读器根上，不进书页点击链').toBeNull()

      const path = must(button.querySelector('svg path'), 'icon path')
      fireEvent.click(path)
      await waitFor(() => expect(ttsPlayer.get().active).toBe(true))
      expect(ttsPlayer.get()).toMatchObject({ chapterIndex: 0, paragraphIndex: 1 })
      expect(container.querySelector('[data-novel-page-num]')?.textContent, '点击起播不翻页').toBe(pageBefore)
    } finally {
      setPref({ readingMode: 'scroll', pageColumns: 'auto', pageAnimation: 'flip' })
    }
  })

  it('翻页模式翻页（onViewportShift 接线）：旧悬停钮立即收起', async () => {
    const { setPref } = await import('../../../packages/client/src/app/store.js')
    const scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('novel-book-track') ? 5000 : 0
    })
    singleChapter()
    setPref({ readingMode: 'page', pageColumns: 'single', pageAnimation: 'none' })
    const deps = readerDeps()
    try {
      const { container } = renderReader(deps)
      await waitFor(() => expect(container.querySelector('.novel-book-track.is-settled')).not.toBeNull())
      await settlePagedLayout()
      const p = must(container.querySelector<HTMLElement>('.novel-book-track [data-pidx="1"]'), 'paragraph 1')
      vi.spyOn(p, 'getBoundingClientRect').mockReturnValue(box(100, 100, 300, 24))
      fireEvent.pointerMove(p, { pointerType: 'mouse', buttons: 0, clientX: 120, clientY: 110 })
      expect(await screen.findByRole('button', { name: '从本段听' })).toBeTruthy()
      const pageBefore = container.querySelector('[data-novel-page-num]')?.textContent
      fireEvent.keyDown(document, { key: 'ArrowRight' })
      await waitFor(() => expect(container.querySelector('[data-novel-page-num]')?.textContent).not.toBe(pageBefore))
      expect(screen.queryByRole('button', { name: '从本段听' }), '翻页清掉旧几何上的钮').toBeNull()
    } finally {
      scrollWidth.mockRestore()
      setPref({ readingMode: 'scroll', pageColumns: 'auto', pageAnimation: 'flip' })
    }
  })
})
