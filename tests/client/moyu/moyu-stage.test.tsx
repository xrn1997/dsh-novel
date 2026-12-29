// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../../support/async.js'
import * as moyuStream from '../../../packages/client/src/moyu/stream.js'
import { MOYU_TICK_MS } from '../../../packages/client/src/moyu/stream.js'
import type { ListenScope } from '../../../packages/client/src/tts/listen-scope.js'
import * as ttsPlayerModule from '../../../packages/client/src/tts/player.js'
import { resetTtsPlayerForTests, ttsPlayer } from '../../../packages/client/src/tts/player.js'
import { DEFAULT_PREFS, prefsStore, setPref } from '../../../packages/client/src/app/store.js'
import { isNarrowMoyuStageOf } from '../../../packages/client/src/moyu/geometry.js'
import type { Prefs } from '../../../packages/client/src/app/store.js'
import { ls } from '../../../packages/client/src/app/util.js'
import {
  isMoyuRevealed,
  moyuRevealMemoryOf,
  resetMoyuRevealForTests,
} from '../../../packages/client/src/moyu/reveal.js'
import {
  attachMoyuHost,
  bindMoyuWorkspace,
  patchMoyuHostPort,
  refreshMoyuWorkspaces,
  resetMoyuHostForTests,
} from '../../../packages/client/src/moyu/host.js'
import {
  moyuDraftStore,
  resetMoyuDraftForTests,
  watchMoyuDraftLifecycle,
} from '../../../packages/client/src/moyu/draft.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'
import type { ReaderSceneState } from '../../../packages/client/src/reader/reader-scene.js'
import type { ReaderSessionState } from '../../../packages/client/src/reader/reader-session.js'
import {
  deriveMoyuEscState,
  EscStopSequence,
  MoyuStage,
  escLayerOf,
} from '../../../packages/client/src/moyu/views/MoyuStage.js'
import { moyuMenuPlacementOf, moyuPointMenuPlacementOf } from '../../../packages/client/src/moyu/views/moyu-menu.js'
import type { MoyuStageProps } from '../../../packages/client/src/moyu/views/MoyuStage.js'
import { createFollowController } from '../../../packages/client/src/tts/follow-controller.js'
import type { MoyuFollowPort } from '../../../packages/client/src/tts/follow-controller.js'
import type { ChapterContent } from '@dsh-novel/shared/wire.js'
import { must, pick } from '../../support/fixture.js'
import { rect } from '../scroll-stub.js'

const chapters: ChapterContent[] = [
  { kind: 'text', text: '第一段正文。\n第二段正文，这里是一句足够长的叙事描写内容。' },
  { kind: 'text', text: '第二章正文。' },
  { kind: 'text', text: '第三章正文。' },
]

function state(over: Partial<ReaderSessionState> = {}): ReaderSessionState {
  return {
    layout: null,
    toc: chapters.map((_, index) => ({ name: `第${index + 1}章`, url: `u${index + 1}` })),
    navigation: null,
    chapters,
    loadingIdx: null,
    error: null,
    domRevision: 0,
    currentChapter: 0,
    returnDepth: 0,
    ...over,
  }
}

const sceneState: ReaderSceneState = {
  surface: null,
  note: null,
  askShelf: false,
  seatAdded: false,
  joinBusy: false,
  joinError: null,
  mask: false,
  escOwner: 'none',
}

const listen: ListenScope = { showing: false, active: false, busy: false, chapterIndex: 0, paragraphIndex: 0 }

function setup(
  over: {
    prefs?: Partial<Prefs>
    readerState?: Partial<ReaderSessionState>
    readerSceneState?: Partial<ReaderSceneState>
    listenScope?: Partial<ListenScope>
    overlays?: ReactNode
    defaultDockOpen?: boolean
    follow?: MoyuFollowPort
  } = {},
) {
  // 窄口背后的真控制器（此文件只测舞台的 actuation）：不手写让位/同步替身，避免替身与真实现漂移。
  const followController = createFollowController({
    bookKey: 'k1',
    reveal: () => {},
    cancel: () => {},
  })
  const follow: MoyuFollowPort = over.follow ?? {
    get yielded() {
      return followController.getSnapshot()
    },
    takeOver: followController.takeOver,
    resume: followController.resume,
    syncPlayback: (live) => followController.syncPlayback(live),
  }
  const requestJump = vi.fn()
  const retry = vi.fn()
  const toggle = vi.fn()
  const exitToShelf = vi.fn()
  const session = { requestJump, waitingForShelf: false, pageTargetPlaced: vi.fn() }
  const scene = { toggle, exitToShelf }
  const onOpenExport = vi.fn()
  const onListen = vi.fn()
  const onListenFrom = vi.fn()
  const onClose = vi.fn()
  const onNavigate = vi.fn()
  const onTtsError = vi.fn()
  const apiGet = vi.fn(() => new Promise<never>(() => undefined))
  const props: MoyuStageProps = {
    session,
    sourceId: 's1',
    bookKey: 'k1',
    title: '测试书名',
    state: state(over.readerState),
    prefs: { ...DEFAULT_PREFS, readingMode: 'moyu', ...over.prefs },
    scene,
    sceneState:
      over.readerSceneState?.joinBusy === true
        ? { ...sceneState, ...over.readerSceneState, joinBusy: true, joinError: null }
        : {
            ...sceneState,
            ...over.readerSceneState,
            joinBusy: false,
            joinError: over.readerSceneState?.joinError ?? sceneState.joinError,
          },
    listen: { ...listen, ...over.listenScope },
    importNotesCount: 0,
    onOpenExport,
    onListen,
    onStartFromReading: vi.fn(),
    onListenFrom,
    onClose,
    onNavigate,
    onTtsError,
    apiGet,
    follow,
    ...(over.overlays === undefined ? {} : { overlays: over.overlays }),
    ...(over.defaultDockOpen === undefined ? {} : { defaultDockOpen: over.defaultDockOpen }),
  }
  const view = render(<MoyuStage {...props} />)
  return {
    ...view,
    props,
    requestJump,
    retry,
    toggle,
    exitToShelf,
    onOpenExport,
    onListen,
    onListenFrom,
    onClose,
    onNavigate,
    onTtsError,
  }
}

/** 听书控制器与设置卡都收在坞的听书格弹层里：先点开那一格。 */
function openListenDock(view: ReturnType<typeof setup>): void {
  const cell = view.container.querySelector<HTMLElement>('[data-composer-stat="listen"]')
  if (cell === null) throw new Error('missing listen dock cell')
  fireEvent.click(cell)
}

beforeEach(() => {
  resetTtsPlayerForTests()
  resetMoyuRevealForTests()
  setPref(DEFAULT_PREFS)
  ls.removeItem('novel.moyu.workspace')
  ls.removeItem('novel.moyu.dockWidth')
  resetMoyuDraftForTests()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetTtsPlayerForTests()
})

describe('MoyuStage', () => {
  it('未挂载工作区服务时仍可通过章末按钮和方向键翻章', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    expect(screen.getByRole('dialog', { name: /测试书名/ })).toBeTruthy()
    expect(screen.getAllByText('测试书名').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: '添加文件或调用指令' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '在工作区启动新会话' }).disabled).toBe(true)

    // 轮尾「下一章」按钮真跳章；末章不再渲染它
    fireEvent.click(screen.getByRole('button', { name: '下一章' }))
    expect(view.requestJump).toHaveBeenCalledWith(1)

    view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 1 })} />)
    expect(view.container.querySelectorAll('[data-visited="true"]')).toHaveLength(2)
    expect(view.container.querySelector('[data-chapter-file="2"]')?.getAttribute('data-visited')).toBe('false')

    // 键盘左右方向键翻章（非输入控件、非分隔条、无菜单）
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(view.requestJump).toHaveBeenCalledWith(2)
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(view.requestJump).toHaveBeenCalledWith(0)

    view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 2 })} />)
    expect(screen.queryByRole('button', { name: '下一章' })).toBeNull()
  })

  it('在输入框或文件坞分隔条聚焦时，左右方向键不误触翻章', () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    try {
      const view = setup({
        prefs: { moyuReveal: 'instant' },
        readerState: { currentChapter: 1 },
        defaultDockOpen: true,
      })
      const box = screen.getByRole('textbox')
      box.focus()
      fireEvent.keyDown(box, { key: 'ArrowRight' })
      expect(view.requestJump).not.toHaveBeenCalled()

      const sep = view.container.querySelector<HTMLElement>('[role="separator"]')
      if (sep === null) throw new Error('missing dock separator')
      sep.focus()
      fireEvent.keyDown(sep, { key: 'ArrowLeft' })
      expect(view.requestJump).not.toHaveBeenCalled()
    } finally {
      stop()
      resetMoyuHostForTests()
    }
  })

  it('输入法组字中的回车不提交；组字结束后的回车才向工作区发射', async () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    bindMoyuWorkspace('w-1')
    try {
      setup({ prefs: { moyuReveal: 'instant' } })
      await waitFor(() => expect(host.connectCalls).toEqual([{ workspaceId: 'w-1', sessionId: 's-1' }]))
      const box = screen.getByRole('textbox')
      fireEvent.change(box, { target: { value: '帮我看下代码' } })
      fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
      expect(host.conversation.submits).toEqual([])
      fireEvent.keyDown(box, { key: 'Enter' })
      await waitFor(() => expect(host.openSessionCalls).toEqual(['s-1']))
      expect(host.conversation.submits).toEqual([
        { sessionId: 's-1', draft: '帮我看下代码', mode: 'queue', source: 'enter' },
      ])
    } finally {
      stop()
      resetMoyuHostForTests()
    }
  })

  it('菜单落位：贴右时改挂右缘（文件坞收起后「⋯」在窗口右缘，左缘对齐会整块长出窗口）', () => {
    // ⋯ 贴窗口右边（坞收起）：改挂右缘，整块仍在窗口内
    const atRight = moyuMenuPlacementOf(
      { left: 1230, right: 1262, top: 12, bottom: 40 },
      { width: 1280, height: 900 },
      'below',
    )
    expect(atRight.right).toBe(18)
    expect(atRight.left).toBeUndefined()
    expect(atRight.maxWidth).toBe(360)
    expect(1280 - (atRight.right ?? 0) - (atRight.maxWidth ?? 0)).toBeGreaterThanOrEqual(8)
    expect(atRight.top).toBe(44)

    // 左半边左侧放得下最大菜单宽：仍按左缘对齐（不无谓换边）
    const atLeft = moyuMenuPlacementOf(
      { left: 200, right: 232, top: 12, bottom: 40 },
      { width: 1280, height: 900 },
      'below',
    )
    expect(atLeft.left).toBe(200)
    expect(atLeft.right).toBeUndefined()
    expect(atLeft.maxWidth).toBe(360)

    // 调用方钉死 alignEnd（头栏「⋯」）：左侧余量够也照样贴锚点右缘、向左长
    const pinned = moyuMenuPlacementOf(
      { left: 648, right: 676, top: 12, bottom: 40 },
      { width: 1280, height: 900 },
      'below',
      'end',
    )
    expect(pinned.right).toBe(604)
    expect(pinned.left).toBeUndefined()
    expect(pinned.maxWidth).toBe(360)
    expect(pinned.top).toBe(44)

    // 钉死 alignEnd 的窄屏：不越出窗口左缘，宽度夹进可用空间
    const pinnedNarrow = moyuMenuPlacementOf(
      { left: 300, right: 330, top: 12, bottom: 40 },
      { width: 360, height: 700 },
      'below',
      'end',
    )
    expect(pinnedNarrow.right).toBe(30)
    expect(pinnedNarrow.maxWidth).toBe(322)

    // 窄屏两侧都放不下：挑较宽的一侧，并把宽度夹进该侧可用空间（不再溢出）
    const narrow = moyuMenuPlacementOf(
      { left: 100, right: 130, top: 12, bottom: 40 },
      { width: 360, height: 700 },
      'above',
    )
    expect(narrow.left).toBe(100)
    expect(narrow.maxWidth).toBe(252)
    expect((narrow.left ?? 0) + (narrow.maxWidth ?? 0)).toBeLessThanOrEqual(360 - 8)
    expect(narrow.bottom).toBe(692)

    // 居中对齐（状态坞四格弹层）：按触发钮中轴居中，并夹进视口左右边距
    const centered = moyuMenuPlacementOf(
      { left: 500, right: 560, top: 700, bottom: 722 },
      { width: 1280, height: 900 },
      'above',
      'center',
      300,
    )
    expect(centered.left).toBe(380)
    expect(centered.maxWidth).toBe(360)
    expect(centered.bottom).toBe(204)

    const centeredLeftEdge = moyuMenuPlacementOf(
      { left: 12, right: 60, top: 700, bottom: 722 },
      { width: 375, height: 700 },
      'above',
      'center',
      308,
    )
    expect(centeredLeftEdge.left).toBe(8)

    // 没有窗口可量（静态渲染）：只按锚点左缘摆，不写夹宽
    expect(moyuMenuPlacementOf({ left: 40, right: 72, top: 0, bottom: 20 }, { width: 0, height: 0 }, 'below')).toEqual({
      left: 40,
      top: 24,
    })

    // 右键菜单：光标处向下展开；贴右左移、贴底翻到光标上方
    expect(
      moyuPointMenuPlacementOf({ x: 100, y: 100 }, { width: 800, height: 600 }, { width: 200, height: 150 }),
    ).toEqual({ left: 100, top: 100 })
    expect(
      moyuPointMenuPlacementOf({ x: 780, y: 100 }, { width: 800, height: 600 }, { width: 200, height: 150 }),
    ).toEqual({ left: 592, top: 100 })
    expect(
      moyuPointMenuPlacementOf({ x: 100, y: 560 }, { width: 800, height: 600 }, { width: 200, height: 150 }),
    ).toEqual({ left: 100, top: 410 })
    expect(moyuPointMenuPlacementOf({ x: 40, y: 30 }, { width: 0, height: 0 }, { width: 200, height: 150 })).toEqual({
      left: 40,
      top: 30,
    })
  })

  it('Esc 层序表与双击停止窗口是纯函数契约', () => {
    expect(
      escLayerOf({
        menuOpen: true,
        quickOpen: true,
        detailOpen: true,
        previewOpen: true,
        searchOpen: true,
        filter: 'x',
      }),
    ).toBe('menu')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: true,
        detailOpen: true,
        previewOpen: true,
        searchOpen: true,
        filter: 'x',
      }),
    ).toBe('quick-open')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: false,
        detailOpen: true,
        previewOpen: true,
        searchOpen: true,
        filter: 'x',
      }),
    ).toBe('detail')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: false,
        detailOpen: false,
        previewOpen: true,
        searchOpen: true,
        filter: 'x',
      }),
    ).toBe('preview')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: false,
        detailOpen: false,
        previewOpen: false,
        searchOpen: true,
        filter: 'x',
      }),
    ).toBe('search-clear')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: false,
        detailOpen: false,
        previewOpen: false,
        searchOpen: true,
        filter: '',
      }),
    ).toBe('search-close')
    expect(
      escLayerOf({
        menuOpen: false,
        quickOpen: false,
        detailOpen: false,
        previewOpen: false,
        searchOpen: false,
        filter: '',
      }),
    ).toBe('exit')
    const layer = {
      menu: null,
      ctxOpen: false,
      quickOpen: false,
      detailSelected: null,
      activeTab: 'chat' as const,
      dockOpen: false,
      activeDockTab: 'files',
      searchOpen: false,
      filter: '',
    }
    expect(deriveMoyuEscState({ ...layer, menu: 'more' }, false)).toMatchObject({ menuOpen: true })
    expect(deriveMoyuEscState({ ...layer, ctxOpen: true }, false)).toMatchObject({ menuOpen: true })
    expect(deriveMoyuEscState(layer, true), '宿主 composer 浮层也算 menu 层').toMatchObject({ menuOpen: true })
    expect(deriveMoyuEscState({ ...layer, detailSelected: 'c1', activeTab: 'trajectory' }, false)).toMatchObject({
      detailOpen: true,
    })
    expect(deriveMoyuEscState({ ...layer, detailSelected: 'c1', activeTab: 'chat' }, false)).toMatchObject({
      detailOpen: false,
    })
    expect(deriveMoyuEscState({ ...layer, dockOpen: true, activeDockTab: 'readme' }, false)).toMatchObject({
      previewOpen: true,
    })
    expect(deriveMoyuEscState({ ...layer, searchOpen: true, filter: 'x' }, false)).toMatchObject({
      searchOpen: true,
      filter: 'x',
    })
    const seq = new EscStopSequence()
    expect(seq.press(1_000, true)).toBe(false)
    expect(seq.press(1_240, true)).toBe(true)
    expect(seq.press(3_000, true)).toBe(false)
    expect(seq.press(3_100, false)).toBe(false)
    expect(seq.press(3_120, true)).toBe(false)
    expect(seq.press(3_200, true)).toBe(true)
    seq.reset()
    expect(seq.press(3_300, true)).toBe(false)
    // 时钟起点就是 0 / 靠近 0（假定时器、页面刚加载）时，第一次按键不得被当成双击的第二次：
    // 哨兵是 -Infinity 而不是 0，`0` 是合法的单调读数值。
    const zero = new EscStopSequence()
    expect(zero.press(0, true)).toBe(false)
    expect(zero.press(120, true)).toBe(true)
    const nearZero = new EscStopSequence()
    expect(nearZero.press(0.5, true)).toBe(false)
    expect(nearZero.press(600, true)).toBe(false)
  })

  it('被会话窗口裁掉的章不再挂在正文流里，但它的投影仍供章节树「章名+正文」搜索使用', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    expect(screen.getByText('第一段正文。')).toBeTruthy()
    view.rerender(
      <MoyuStage
        {...view.props}
        state={state({ currentChapter: 1, chapters: [null, chapters[1] ?? null, chapters[2] ?? null] })}
      />,
    )
    // 正文只留当前章：第 0 章那一轮已经离开流
    expect(screen.queryByText('第一段正文。')).toBeNull()
    // 但它的正文投影没跟着丢：按正文搜索仍能命中被裁的那一章
    fireEvent.click(screen.getByRole('button', { name: '搜索文件' }))
    fireEvent.click(screen.getByRole('button', { name: '搜索设置' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '章名+正文' }))
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索文件' }), { target: { value: '第一段正文' } })
    expect(view.container.querySelector('[data-chapter-file="0"]')).not.toBeNull()
  })

  it('completes streaming with Space', () => {
    vi.useFakeTimers()
    setup()
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS)
    })
    fireEvent.keyDown(document, { key: ' ' })
    expect(screen.getByText('第一段正文。')).toBeTruthy()
    expect(screen.getByText('第二段正文，这里是一句足够长的叙事描写内容。')).toBeTruthy()
  })

  it('复用正文投影：剥掉重复章名并保留听书段号基数', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [{ kind: 'text', text: '第1章\n正文' }] },
    })
    const paragraphs = [...view.container.querySelectorAll<HTMLElement>('[data-pidx]')]
    expect(paragraphs.map((paragraph) => paragraph.textContent)).toEqual(['正文'])
    expect(paragraphs[0]?.dataset.pidx).toBe('1')
  })

  it('章末附件也占揭示预算，不会在段落恰好揭示完时永久消失', () => {
    vi.useFakeTimers()
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc-tail-image',
      nodes: [
        {
          kind: 'element',
          id: 'p-tail',
          tag: 'p',
          children: [{ kind: 'text', text: '正文' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'image', id: 'tail-image', resourceId: 'tail.png', alt: '章末图', width: 10, height: 10 },
      ],
    }
    setup({ prefs: { moyuReveal: 'stream' }, readerState: { chapters: [rich] } })
    expect(screen.queryByRole('button', { name: /tail\.png/ })).toBeNull()
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS)
    })
    expect(screen.getByRole('button', { name: /tail\.png/ })).toBeTruthy()
  })

  it('章未到货时停在加载态，不推进也不误判完成', () => {
    vi.useFakeTimers()
    const view = setup({ readerState: { chapters: [null, null, null], loadingIdx: 0 } })
    expect(screen.getByText('加载中…')).toBeTruthy()
    expect(view.requestJump).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS * 10)
    })
    expect(view.requestJump).not.toHaveBeenCalled()
    expect(screen.queryByText('已到本书末章')).toBeNull()
  })

  it('跟读尾端：流式新增内容自动贴底；上滚即让位，滚回底部重新接上', () => {
    vi.useFakeTimers()
    const view = setup({
      readerState: { chapters: [{ kind: 'text', text: '甲'.repeat(200) }, chapters[1] ?? null, chapters[2] ?? null] },
    })
    const scroller = view.container.querySelector('[data-novel-moyu-scroll]') as HTMLElement
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 })

    // 流式推进＝正文在长：没往回滚就自动贴底（不需要手拉），也不浮「回到底部」
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS)
    })
    expect(scroller.scrollTop).toBe(2000)
    expect(screen.queryByRole('button', { name: '回到底部' })).toBeNull()

    // 用户往回滚：让位，后续增长不再把人拽回底部
    scroller.scrollTop = 100
    fireEvent.scroll(scroller)
    expect(screen.getByRole('button', { name: '回到底部' })).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS)
    })
    expect(scroller.scrollTop).toBe(100)

    // 滚回底部：跟读重新接上，下一次增长仍贴底
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 3000 })
    scroller.scrollTop = 2990
    fireEvent.scroll(scroller)
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS)
    })
    expect(scroller.scrollTop).toBe(3000)
    expect(screen.queryByRole('button', { name: '回到底部' })).toBeNull()
  })

  it('已揭示过的章再进摸鱼台不重放：首次等揭示、重进直接满篇', () => {
    vi.useFakeTimers()
    const first = setup({ prefs: { moyuReveal: 'stream' } })
    expect(first.container.textContent).not.toContain('第一段正文')
    act(() => {
      vi.advanceTimersByTime(MOYU_TICK_MS * 200)
    })
    expect(first.container.textContent).toContain('第一段正文')
    first.unmount()

    const second = setup({ prefs: { moyuReveal: 'stream' } })
    expect(second.container.textContent).toContain('第一段正文')
    // 台账按书 × 章记：同一章不会因为是新挂载而从章首再流一遍
    expect(isMoyuRevealed(moyuRevealMemoryOf('k1'), 0)).toBe(true)
  })

  it('正文只留当前章：从第 3 章跳去第 2 章不会出现「先 3 后 2」两轮', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, readerState: { currentChapter: 2 } })
    expect(view.container.querySelectorAll('[data-turn-index]')).toHaveLength(1)
    expect(view.container.querySelector('[data-turn-index="2"]')).not.toBeNull()

    view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 1 })} />)
    expect(view.container.querySelectorAll('[data-turn-index]')).toHaveLength(1)
    expect(view.container.querySelector('[data-turn-index="1"]')).not.toBeNull()
    expect(view.container.querySelector('[data-turn-index="2"]')).toBeNull()
  })

  it('跳章落位：即时直出落到该轮开头（不贴底），「回到底部」可随时接手', () => {
    vi.useFakeTimers()
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const scroller = view.container.querySelector('[data-novel-moyu-scroll]') as HTMLElement
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 5000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 })

    const row = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
    if (row === null) throw new Error('missing chapter file row')
    fireEvent.click(row)
    expect(view.requestJump).toHaveBeenCalledWith(1)

    // 会话把第 2 章正文送到、当前章前移：新轮次入流，落位效应把它对齐到该轮开头
    view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 1 })} />)
    const turn = view.container.querySelector<HTMLElement>('[data-turn-index="1"]')
    if (turn === null) throw new Error('missing jumped turn')
    turn.getBoundingClientRect = () => new DOMRect(0, 500, 400, 100)
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 600)
    act(() => {
      vi.advanceTimersByTime(32)
    })
    expect(scroller.scrollTop).toBe(500)
    // 即时直出不跟底：离尾很远，浮出「回到底部」
    expect(screen.getByRole('button', { name: '回到底部' })).toBeTruthy()
  })

  it('consumes Esc one layer at a time before leaving the stage', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByText('显示与阅读设置')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByText('显示与阅读设置')).toBeNull()
    expect(view.onClose).not.toHaveBeenCalled()

    // README 预览 tab：Esc 先关预览回「文件」tab，再按才退舞台。
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))
    expect(screen.getByRole('tab', { name: 'README.md', selected: true })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('tab', { name: '文件', selected: true })).toBeTruthy()
    expect(view.onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.onClose).toHaveBeenCalledTimes(1)
  })

  it('文件坞收起后 Esc 不再先「关」一枚不可见的预览 tab', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))
    expect(screen.getByRole('tab', { name: 'README.md', selected: true })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起侧边栏' }))
    expect(screen.queryByRole('tab', { name: 'README.md' })).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.onClose).toHaveBeenCalledTimes(1)
  })

  it('流式中双击 Esc 在同一键盘层仲裁里补完，第一次不卸载舞台', () => {
    // vitest 5 起默认档把 `performance.now()` 也接到假时钟上（起点 0）。`EscStopSequence` 曾拿 0
    // 当「没有上一次」的哨兵，于是这一次按键被算成双击的第二次——哨兵已改成 -Infinity，这里就用
    // 默认档跑，让「假时钟起点 0」这件事留在覆盖里。
    vi.useFakeTimers()
    const view = setup({
      prefs: { moyuReveal: 'stream' },
      readerState: { chapters: [{ kind: 'text', text: '这是一段需要流式揭示的长正文。'.repeat(20) }] },
    })
    const active = () => screen.queryByRole('button', { name: /正在读取文件/, expanded: true })
    expect(active()).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.onClose).not.toHaveBeenCalled()
    expect(active()).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(view.onClose).not.toHaveBeenCalled()
    expect(active()).toBeNull()
  })

  it('听书中浏览扫描页，摸鱼设置不能从无文字的阅读位置重播', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        layout: { local: { format: 'pdf', content: 'pages', textLayer: 'some' }, plan: { view: 'moyu', mode: 'moyu' } },
        chapters: [
          { kind: 'text', text: '', pdfPage: { resourceId: 'p-1', width: 720, height: 960 } },
          ...chapters.slice(1),
        ],
      },
      listenScope: { showing: true, active: true, chapterIndex: 1, paragraphIndex: 0 },
    })
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const restart = screen.getByRole<HTMLButtonElement>('button', { name: '从阅读位置起播' })
    expect(restart.disabled).toBe(true)
    const panel = restart.closest<HTMLElement>('[role="dialog"]')
    if (!panel) throw new Error('听书设置没有打开')
    expect(within(panel).getByRole<HTMLButtonElement>('button', { name: '下一章' }).disabled).toBe(false)
  })

  it('摸鱼设置切换起播章后按目标页判断扫描页', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        layout: { local: { format: 'pdf', content: 'pages', textLayer: 'some' }, plan: { view: 'moyu', mode: 'moyu' } },
        chapters: [
          { kind: 'text', text: '开场', pdfPage: { resourceId: 'p-1', width: 720, height: 960 } },
          { kind: 'text', text: '', pdfPage: { resourceId: 'p-2', width: 720, height: 960 } },
        ],
      },
    })
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: '开始朗读' })
    expect(start().disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('起播章'), { target: { value: '1' } })
    expect(start().disabled).toBe(true)
    expect(screen.getByText(/本页没有文字层/)).toBeTruthy()
  })

  it.each(['none', 'some'] as const)('扫描页在摸鱼的快捷菜单、轮尾和控制卡保持一致，整书文字覆盖为 %s', (textLayer) => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        layout: { local: { format: 'pdf', content: 'pages', textLayer }, plan: { view: 'moyu', mode: 'moyu' } },
        chapters: [{ kind: 'text', text: '', pdfPage: { resourceId: 'p-1', width: 720, height: 960 } }],
      },
    })
    const disabled = (role: string, name: string) => screen.getByRole<HTMLButtonElement>(role, { name }).disabled
    expect(disabled('button', '朗读本章')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    // 即使没有文字层也能下载完整 PDF，听书仍按当前页的文字判定。
    expect(disabled('menuitem', '导出记录')).toBe(false)
    expect(disabled('menuitem', '语音朗读（听书）')).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    openListenDock(view)
    expect(disabled('button', '开始朗读')).toBe(true)
    expect(
      screen.getByText(textLayer === 'none' ? /整本 PDF 没有文字层/ : /本页没有文字层，无法从本页起听/),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    expect(disabled('button', '开始朗读')).toBe(true)
  })

  it('routes menu commands to ReaderScene and shows the mapped error code chip', () => {
    const view = setup({
      readerState: {
        chapters: [null, chapters[1] ?? null, chapters[2] ?? null],
        error: { code: 'NetworkError', message: '上游超时' },
      },
      listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
    })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByText('显示与阅读设置'))
    expect(view.toggle).toHaveBeenCalledWith('prefs')
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByText('导出记录'))
    expect(view.onOpenExport).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByText('语音朗读（听书）'))
    expect(view.onListen).toHaveBeenCalledTimes(1)

    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    expect(screen.getByText('NETWORK')).toBeTruthy()
    expect(view.retry).not.toHaveBeenCalled()
  })

  it('失败痕迹只活在当前轮：跳走不带去好章，跳回来由会话现场重新判', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        chapters: [null, chapters[1] ?? null, chapters[2] ?? null],
        error: { code: 'NetworkError', message: '上游超时' },
      },
    })
    expect(screen.getByText('本轮运行失败')).toBeTruthy()
    // 跳到已载好章：会话可能仍保留上一章的全局 error，好章不能背错
    view.rerender(
      <MoyuStage
        {...view.props}
        state={state({
          currentChapter: 1,
          error: { code: 'NetworkError', message: '上游超时' },
          chapters: [null, chapters[1] ?? null, chapters[2] ?? null],
        })}
      />,
    )
    expect(screen.queryByText('本轮运行失败')).toBeNull()
    // 跳回第 0 章：会话仍报同一处错误（失败痕迹不跨轮归档，现场由 state.error 重放）
    view.rerender(
      <MoyuStage
        {...view.props}
        state={state({
          currentChapter: 0,
          error: { code: 'NetworkError', message: '上游超时' },
          chapters: [null, chapters[1] ?? null, chapters[2] ?? null],
        })}
      />,
    )
    expect(screen.getByText('本轮运行失败')).toBeTruthy()
  })

  it('新章加载中不把上一章错误渲染成新章失败', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [null, null, null], error: { code: 'NetworkError', message: '上一章超时' } },
    })
    view.rerender(
      <MoyuStage
        {...view.props}
        state={state({
          currentChapter: 1,
          chapters: [null, null, null],
          loadingIdx: 1,
          error: { code: 'NetworkError', message: '上一章超时' },
        })}
      />,
    )
    // 加载中的新章不背上一章的错误：正文区没有失败行
    expect(screen.queryByText('本轮运行失败')).toBeNull()
    // 跳回上一章：同一处失败现场重新出现在当前轮
    view.rerender(
      <MoyuStage
        {...view.props}
        state={state({
          currentChapter: 0,
          chapters: [null, null, null],
          error: { code: 'NetworkError', message: '上一章超时' },
        })}
      />,
    )
    expect(screen.getByText('本轮运行失败')).toBeTruthy()
  })

  it('进入摸鱼台时听书已在另一章：首次观察即同步章节，定位键也能纠正', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: true, active: true, chapterIndex: 1, paragraphIndex: 0 },
    })
    expect(view.requestJump).toHaveBeenCalledWith(1)
    view.requestJump.mockClear()
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
    expect(view.requestJump).toHaveBeenCalledWith(1)
  })

  it('听书推进时跟章；用户跳章后让位，播放继续推进也不把视口拉回', () => {
    const four = ['第一段正文。', '第二章正文。', '第三章正文。', '第四章正文。']
    const fourState = (over: Partial<ReturnType<typeof state>> = {}) =>
      state({
        toc: four.map((_, index) => ({ name: `第${index + 1}章`, url: `u${index + 1}` })),
        chapters: four.map((text) => ({ kind: 'text', text })),
        ...over,
      })
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: fourState(),
      listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
    })
    expect(view.requestJump).not.toHaveBeenCalled()

    // 自然推进 0 -> 1：跟到下一章
    view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, chapterIndex: 1, paragraphIndex: 0 }} />)
    expect(view.requestJump).toHaveBeenCalledWith(1)
    view.requestJump.mockClear()

    // 会话把当前章推到 1；用户按「下一章」去第 2 章 = reader took over
    view.rerender(
      <MoyuStage
        {...view.props}
        state={fourState({ currentChapter: 1 })}
        listen={{ ...view.props.listen, chapterIndex: 1, paragraphIndex: 0 }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '下一章' }))
    expect(view.requestJump).toHaveBeenLastCalledWith(2)
    view.requestJump.mockClear()

    // 播放继续自然推进到第 2、3 章：用户已接管，视口不再被拉回播放章
    view.rerender(
      <MoyuStage
        {...view.props}
        state={fourState({ currentChapter: 2 })}
        listen={{ ...view.props.listen, chapterIndex: 1, paragraphIndex: 0 }}
      />,
    )
    expect(view.requestJump).not.toHaveBeenCalled()
    view.rerender(
      <MoyuStage
        {...view.props}
        state={fourState({ currentChapter: 2 })}
        listen={{ ...view.props.listen, chapterIndex: 2, paragraphIndex: 0 }}
      />,
    )
    expect(view.requestJump).not.toHaveBeenCalled()
    view.rerender(
      <MoyuStage
        {...view.props}
        state={fourState({ currentChapter: 2 })}
        listen={{ ...view.props.listen, chapterIndex: 3, paragraphIndex: 0 }}
      />,
    )
    expect(view.requestJump).not.toHaveBeenCalled()

    // 显式定位 = 重新接上：跳到正在念的第 4 章
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
    expect(view.requestJump).toHaveBeenLastCalledWith(3)
  })

  it('显式 seek 接回跟随时同一拍跳章：不读渲染期的 yielded 快照', () => {
    const controller = createFollowController({ bookKey: 'k1', reveal: () => {}, cancel: () => {} })
    controller.takeOver()
    // 渲染期快照停在「已让位」：resume() 后它不会立刻变（生产里要等下一次 React 渲染）。
    const stale: MoyuFollowPort = {
      yielded: true,
      takeOver: controller.takeOver,
      resume: controller.resume,
      syncPlayback: (live) => controller.syncPlayback(live),
    }
    const three = ['第一段正文。', '第二章正文。', '第三章正文。', '第四章正文。']
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        toc: three.map((_, index) => ({ name: `第${index + 1}章`, url: `u${index + 1}` })),
        chapters: three.map((text) => ({ kind: 'text', text })),
      },
      listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
      follow: stale,
    })
    expect(view.requestJump).not.toHaveBeenCalled()

    // 显式跳到第 3 章（0 → 2 是跨章显式 seek）：同一拍接回跟随并跳章，不能因旧 yielded 快照丢跳。
    view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, chapterIndex: 2, paragraphIndex: 0 }} />)
    expect(view.requestJump).toHaveBeenCalledWith(2)
  })

  it('听书跟段：段推进把正在念的段居中；读者滚走即让位，再推进不拉回；定位接回', () => {
    /** 滚动位与段位置联动：段落 rect 随 scrollTop 上移，落位后的第二次判定才是真读数。 */
    let scrollTop = 0
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ): DOMRect {
      if (this.hasAttribute('data-novel-moyu-scroll')) return rect(0, 600)
      // 吸底输入座占掉视口底部 120px：跟段与定位都得扣掉这一段（实机口径）。
      if (this.hasAttribute('data-novel-moyu-seat')) return rect(480, 120)
      const pid = this.getAttribute('data-pidx')
      // 四段各差 800px：第 1 段在可视带内，第 3 / 4 段在带外。
      if (pid !== null) return rect(100 + Number(pid) * 800 - scrollTop, 40)
      return rect(0, 0)
    })
    try {
      const view = setup({
        prefs: { moyuReveal: 'instant' },
        readerState: { chapters: [{ kind: 'text', text: '第一段正文。\n第二段正文。\n第三段正文。\n第四段正文。' }] },
        listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
      })
      const scroller = view.container.querySelector('[data-novel-moyu-scroll]') as HTMLElement
      Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 3000 })
      Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = value
        },
      })

      // 首拍念第 1 段：段在安全带内，视口不动
      expect(view.container.querySelector('[data-pidx][aria-current="true"]')?.textContent).toContain('第一段')
      expect(scroller.scrollTop).toBe(0)

      // 推进到第 3 段（带外）：居中落位（0 + 1700 − (600 − 120 − 40) / 2）
      view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, paragraphIndex: 2 }} />)
      expect(view.container.querySelector('[data-pidx][aria-current="true"]')?.textContent).toContain('第三段')
      expect(scroller.scrollTop).toBe(1480)

      // 读者滚走 = 让位：段再推进也不把视口拉回（换成第 4 段，effect 一定会重跑才算数）
      scroller.scrollTop = 0
      fireEvent.wheel(scroller, { deltaY: -120 })
      view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, paragraphIndex: 3 }} />)
      expect(scroller.scrollTop).toBe(0)

      // 定位 = 接回：手动落到正在念的段，之后的推进重新跟
      openListenDock(view)
      fireEvent.click(screen.getByRole('button', { name: '定位到正在念的段' }))
      expect(scroller.scrollTop, '定位把正在念的段居中到输入卡上方').toBe(2280)
      view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, paragraphIndex: 3 }} />)
      expect(scroller.scrollTop).toBe(2280)
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('输入卡操作不让位：无操作 / 方向下键 / 滚轮 / 轻触后下一段仍跟随到输入座上方', async () => {
    const cases: Array<{ name: string; act: (box: HTMLElement) => void }> = [
      { name: '无操作', act: () => undefined },
      {
        name: '方向下键',
        act: (box) => {
          box.focus()
          fireEvent.keyDown(box, { key: 'ArrowDown' })
        },
      },
      { name: '滚轮', act: (box) => fireEvent.wheel(box, { deltaY: 120 }) },
      { name: '轻触', act: (box) => fireEvent.touchStart(box) },
    ]
    for (const item of cases) {
      const host = makeFakeMoyuHost()
      const stop = attachMoyuHost(host.port)
      refreshMoyuWorkspaces(host.port)
      host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
      bindMoyuWorkspace('w-1')
      let scrollTop = 0
      const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element,
      ): DOMRect {
        if (this.hasAttribute('data-novel-moyu-scroll')) return rect(0, 600)
        if (this.hasAttribute('data-novel-moyu-seat')) return rect(480, 120)
        const pid = this.getAttribute('data-pidx')
        if (pid !== null) return rect(100 + Number(pid) * 800 - scrollTop, 40)
        return rect(0, 0)
      })
      try {
        const view = setup({
          prefs: { moyuReveal: 'instant' },
          readerState: {
            chapters: [{ kind: 'text', text: '第一段正文。\n第二段正文。\n第三段正文。\n第四段正文。' }],
          },
          listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
        })
        await waitFor(() => expect(host.connectCalls).toHaveLength(1))
        const scroller = must(
          view.container.querySelector<HTMLElement>('[data-novel-moyu-scroll]'),
          `${item.name}：对话流滚动区`,
        )
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 3000 })
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
        Object.defineProperty(scroller, 'scrollTop', {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = value
          },
        })
        const box = must(screen.getByRole<HTMLTextAreaElement>('textbox'), `${item.name}：输入框`)
        expect(box.disabled, `${item.name}：输入框应启用`).toBe(false)
        item.act(box)

        view.rerender(<MoyuStage {...view.props} listen={{ ...view.props.listen, paragraphIndex: 1 }} />)
        expect(scroller.scrollTop, `${item.name}：下一段仍居中到输入座上方`).toBe(680)
      } finally {
        rectSpy.mockRestore()
        cleanup()
        stop()
        resetMoyuHostForTests()
        resetMoyuDraftForTests()
      }
    }
  })

  it('正文行内链接上的滚轮与轻触仍算读者接管', () => {
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'd1',
      nodes: [
        {
          kind: 'element',
          id: 'p1',
          tag: 'p',
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
          children: [
            { kind: 'text', text: '正文' },
            {
              kind: 'link',
              id: 'l1',
              target: { kind: 'chapter', index: 1, anchorId: null },
              role: 'normal',
              children: [{ kind: 'text', text: '链接' }],
            },
          ],
        },
      ],
    }
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [rich, { kind: 'text', text: '第二章。' }] },
      listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 0 },
    })
    const link = screen.getByRole('button', { name: '链接' })
    fireEvent.wheel(link, { deltaY: 120 })
    expect(view.props.follow.yielded, '正文行内链接上的滚轮仍让位').toBe(true)
    view.props.follow.resume()
    fireEvent.touchStart(link)
    expect(view.props.follow.yielded, '正文行内链接上的轻触仍让位').toBe(true)
  })

  it('听书控制器收进状态坞：坞面只留段读数，弹层无多余进度条且支持原地设置', () => {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 1,
      paragraphCount: 3,
      playing: true,
      rate: 1,
      paragraphText: '第二段正文。',
    })
    // 不挂宿主发射服务：听书格与控制弹层仍要在（这不是 entryReady 的子面）
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: true, active: true, paragraphIndex: 1 },
    })
    // 独立播放器退场：没有 dock、没有可拖滑杆
    expect(screen.queryByRole('slider')).toBeNull()
    // 坞面：听书格显示来自播放层的段读数，控制器不占芯片行
    const listenCell = view.container.querySelector('[data-composer-stat="listen"]')
    expect(listenCell?.textContent).toBe('2/3·1x')
    // 点开听书格：弹层不画多余的进度条与底栏，停止钮提升至主传输行（与暂停同行，2:1 分栏）+ 2×2 配置格
    openListenDock(view)
    const panel = screen.getByRole('dialog', { name: '语音朗读' })
    expect(within(panel).queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('button', { name: '上一段' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '停止听书' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '下一段' })).toBeTruthy()
    // 定时未定显示「定时」+「关闭」而不是「定时 定时」
    expect(screen.getByRole('button', { name: /定时/ }).textContent).toBe('定时关闭')
    // 当前句不常显：段读数由头行与状态坞提供
    expect(panel.textContent).not.toContain('第二段正文。')
    // 设置卡原地切入弹层，按 Esc 先回控制卡，再按 Esc 关弹层。两发都从**层内元素**冒上来：
    // 弹层面的 `closest('[role="dialog"]')` 守卫要让内层设置卡先认领第一发，直接从 document 派发会绕过它。
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    expect(screen.queryByRole('button', { name: '暂停' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: '关闭听书设置' }), { key: 'Escape' })
    expect(screen.queryByRole('button', { name: '关闭听书设置' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: '暂停' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).toBeNull()
  })

  it('空章：不画进度线，控制组上方留一行中性提示', () => {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 0,
      paragraphCount: 0,
      playing: false,
      rate: 1,
    })
    const view = setup({ prefs: { moyuReveal: 'instant' }, listenScope: { showing: true, active: true } })
    openListenDock(view)
    expect(view.container.querySelector('[role="progressbar"]')).toBeNull()
    expect(screen.getByText('本章没有可朗读的段落')).toBeTruthy()
  })

  it('连败暂停：坞面留错误点并把停因写进标签，弹层里留一行失败提示，不静默', () => {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 1,
      paragraphCount: 3,
      playing: false,
      rate: 1,
      halt: { reason: 'consecutive-failures', failures: 2 },
    })
    const view = setup({ prefs: { moyuReveal: 'instant' }, listenScope: { showing: true, active: true } })
    // 弹层收起时也要看得出「停了」：听书格留一枚错误点，读屏标签带停因
    const cell = must(view.container.querySelector<HTMLElement>('[data-composer-stat="listen"]'), 'listen cell')
    expect(cell.getAttribute('aria-label')).toContain('播放已暂停（连续失败 2 段）')
    openListenDock(view)
    expect(screen.getByText(/连续 2 段播放失败/)).toBeTruthy()
  })

  it('＋ 钮：「添加」菜单按宿主分区展示文件、指令与「引用当前章节到输入框」，不混入杂项', async () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    bindMoyuWorkspace('w-1')
    try {
      setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: false })
      await waitFor(() => expect(host.connectCalls).toHaveLength(1))
      const addButton = screen.getByRole('button', { name: '添加文件或调用指令' })

      fireEvent.click(addButton)
      const addMenu = screen.getByRole('menu', { name: '添加' })
      expect(within(addMenu).getByRole('menuitem', { name: '文件' })).toBeTruthy()
      expect(within(addMenu).getByRole('menuitem', { name: /引用当前章节到输入框/ })).toBeTruthy()
      expect(within(addMenu).queryByRole('menuitem', { name: 'README.md' })).toBeNull()
      expect(within(addMenu).queryByRole('menuitem', { name: '跳转章节' })).toBeNull()
      expect(within(addMenu).queryByRole('menuitem', { name: '阅读快捷指令' })).toBeNull()
      expect(within(addMenu).getByText('小说')).toBeTruthy()

      fireEvent.click(within(addMenu).getByRole('menuitem', { name: /引用当前章节到输入框/ }))
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('《测试书名》第1章：')
      expect(screen.queryByRole('menu', { name: '添加' })).toBeNull()
    } finally {
      stop()
      resetMoyuHostForTests()
      resetMoyuDraftForTests()
    }
  })

  it('folds rich images by default and reveals the TTS controls from player state', () => {
    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 1,
      paragraphCount: 3,
      playing: true,
      rate: 1,
    })
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'doc',
      nodes: [
        {
          kind: 'element',
          id: 'p1',
          tag: 'p',
          children: [{ kind: 'text', text: '图文正文' }],
          rowSpan: null,
          colSpan: null,
          start: null,
          value: null,
        },
        { kind: 'image', id: 'img1', resourceId: 'asset.png', alt: '插图', width: 320, height: 180 },
      ],
    }
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [rich, chapters[1] ?? null, chapters[2] ?? null] },
      listenScope: { showing: true, active: true },
    })
    openListenDock(view)
    expect(screen.getByRole('button', { name: '停止听书' })).toBeTruthy()
    const card = screen.getByRole('button', { name: /asset\.png · 点击预览/ })
    expect(view.container.querySelector('img')).toBeNull()
    fireEvent.click(card)
    expect(screen.getByAltText('插图')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '收起预览' }))
    expect(view.container.querySelector('img')).toBeNull()
  })

  it('扫描版 PDF 没有文字时仍能从资源卡预览本页', () => {
    const scan: ChapterContent = { kind: 'text', text: '', pdfPage: { resourceId: 'page-0', width: 900, height: 1200 } }
    setup({ prefs: { moyuReveal: 'instant' }, readerState: { chapters: [scan, null, null] } })
    fireEvent.click(screen.getByRole('button', { name: /page-0 · 点击预览/ }))
    expect(screen.getByRole('img').getAttribute('src')).toContain('resourceId=page-0')
  })

  it.each(['航线', ''])('图文内链只有插图（alt="%s"）时，资源卡可跳转且不伪造正文段', (alt) => {
    const target = { kind: 'chapter', index: 2, anchorId: 'dock' } as const
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'route',
      nodes: [
        {
          kind: 'link',
          id: 'map-link',
          role: 'normal',
          target,
          children: [{ kind: 'image', id: 'map', resourceId: 'route.png', alt, width: 320, height: 180 }],
        },
        { kind: 'break', id: 'next' },
        { kind: 'text', text: '到达西岸' },
      ],
    }
    const view = setup({ prefs: { moyuReveal: 'instant' }, readerState: { chapters: [rich, null, null] } })
    const card = screen.getByRole('button', { name: /route\.png/ })
    expect(card.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(card)
    expect(screen.getByAltText(alt).getAttribute('src')).toContain('resourceId=route.png')
    expect(screen.getByText('到达西岸').getAttribute('data-pidx')).toBe('1')
    expect(view.container.querySelector('[data-pidx="0"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: alt || 'route.png' }))
    expect(view.onNavigate).toHaveBeenCalledWith(target, 'normal')
  })

  it('跨段链接的星号脚注仍能点击，纯符号不单占播放单元', () => {
    const target = { kind: 'supplement', documentId: 'notes', anchorId: 'n1' } as const
    const rich: ChapterContent = {
      kind: 'rich',
      documentId: 'note',
      nodes: [
        {
          kind: 'link',
          id: 'fn',
          role: 'noteref',
          target,
          children: [
            { kind: 'text', text: '注释' },
            { kind: 'break', id: 'break' },
            { kind: 'text', text: '***' },
          ],
        },
        { kind: 'break', id: 'after' },
        { kind: 'text', text: '正文继续' },
      ],
    }
    const view = setup({ prefs: { moyuReveal: 'instant' }, readerState: { chapters: [rich, null, null] } })
    expect(screen.getByText('正文继续').getAttribute('data-pidx')).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: '***' }))
    expect(view.onNavigate).toHaveBeenCalledWith(target, 'noteref')
  })

  it('keeps the error code chip visible when the current chapter failed before content arrived', () => {
    setup({
      readerState: {
        chapters: [null, chapters[1] ?? null, chapters[2] ?? null],
        error: { code: 'UnsupportedRuleError', message: '目录已到，正文加载失败' },
      },
    })
    expect(screen.getByText('PARSE')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('traps Tab focus inside the stage', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    const buttons = [...view.container.querySelectorAll<HTMLButtonElement>('button:not([disabled])')]
    const first = buttons[0]
    const last = buttons.at(-1)
    if (first === undefined || last === undefined) throw new Error('missing stage buttons')
    last.focus()
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
  })

  it('keeps the long paragraph highlighted across split playback units', () => {
    const longParagraph = '句。'.repeat(200)
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        chapters: [{ kind: 'text', text: `${longParagraph}\n第二段` }, chapters[1] ?? null, chapters[2] ?? null],
      },
      listenScope: { showing: true, active: true, chapterIndex: 0, paragraphIndex: 1 },
    })
    expect(view.container.querySelector('[data-pidx="0"]')?.getAttribute('aria-current')).toBe('true')
  })

  it('进场文件坞收起（章节列表是按需面）：点「打开右侧边栏」才展开、可再收起', () => {
    setup({ prefs: { moyuReveal: 'instant' } })
    expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '打开右侧边栏' }))
    expect(screen.queryByRole('complementary', { name: '文件' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '收起右侧边栏' }))
    expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
  })

  it('坞收起时从对话流读取行开文档预览：坞自动展开并挂上预览 tab', () => {
    setup({ prefs: { moyuReveal: 'instant' } })
    expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
    // 已收口轮的过程组默认折叠：先点组头展开，才见读取行的文件链接
    fireEvent.click(screen.getByRole('button', { name: /已完成分析/, expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: /chapters\// }))
    expect(screen.queryByRole('complementary', { name: '文件' })).not.toBeNull()
    expect(screen.getByRole('tab', { name: /0001_chapter/, selected: true })).toBeTruthy()
  })

  it('starts visit history at the restored chapter instead of chapter zero', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { toc: null, chapters: [null, null, null], currentChapter: 0 },
      defaultDockOpen: true,
    })
    expect(view.container.querySelector('[data-turn-index]')).toBeNull()
    view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 2 })} />)
    expect(view.container.querySelectorAll('[data-turn-index]')).toHaveLength(1)
    expect(view.container.querySelector('[data-turn-index="2"]')).not.toBeNull()
    expect(view.container.querySelector('[data-chapter-file="0"]')?.getAttribute('data-visited')).toBe('false')
    expect(view.container.querySelector('[data-chapter-file="2"]')?.getAttribute('data-visited')).toBe('true')
  })

  it('再点同一触发钮能收起菜单（外部点按不许抢在 click 前关掉再被开回来）', () => {
    setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const button = screen.getByRole('button', { name: '更多操作' })
    fireEvent.click(button)
    expect(screen.getByRole('menu', { name: '更多操作' })).toBeTruthy()

    fireEvent.mouseDown(button)
    fireEvent.click(button)
    expect(screen.queryByRole('menu', { name: '更多操作' })).toBeNull()
  })

  it('舞台内可打开覆盖面板', () => {
    setup({
      prefs: { moyuReveal: 'instant' },
      overlays: (
        <div role="dialog" aria-label="测试面板">
          panel
        </div>
      ),
    })
    expect(
      within(screen.getByRole('dialog', { name: /测试书名/ })).getByRole('dialog', { name: '测试面板' }),
    ).toBeTruthy()
  })

  it('surfaces TTS skip failures through the provided error reporter', async () => {
    const failure = new Error('skip failed')
    const skip = vi.spyOn(ttsPlayerModule, 'skipParagraph').mockRejectedValueOnce(failure)
    try {
      const view = setup({ listenScope: { showing: true, active: true } })
      openListenDock(view)
      fireEvent.click(screen.getByRole('button', { name: '下一段' }))
      await waitFor(() => expect(view.onTtsError).toHaveBeenCalledWith(failure))
    } finally {
      skip.mockRestore()
    }
  })

  it('renders the host turn shell with settled process group collapsed by default', () => {
    setup({ prefs: { moyuReveal: 'instant' } })
    expect(screen.getByText('请读取 chapters/0001_chapter.ts，梳理本节上下文脉络并输出完整分析记录。')).toBeTruthy()

    // 已收口轮的过程组默认折叠（仅见「已完成分析并已读取文件」组头），点开后才见思考/读取行
    const groupHdr = screen.getByRole('button', { name: /已完成分析/, expanded: false })
    expect(screen.queryByText('思考')).toBeNull()
    fireEvent.click(groupHdr)
    expect(groupHdr.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('思考')).toBeTruthy()
    expect(screen.getByText('读取')).toBeTruthy()

    const think = screen.getByRole('button', { name: /思考/ })
    fireEvent.click(think)
    expect(screen.getByText(/本章上下文：共 2 段/)).toBeTruthy()
  })

  it('uses authentic Markdown primitives in body and removes fake stage headings / interleaved tool rows', () => {
    const longText = [
      '夜幕低垂，城外营地一片安静。',
      '“前面有人吗？”',
      '“没有，只有巡夜的灯火。”',
      '他推门进屋。',
      '桌上留着一封信。',
      '他伸手拆开火漆。',
      '信纸上只有短短几行字迹，写着明晨三更在渡口汇合，切勿惊动城中守军。',
    ].join('\n')
    setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [{ kind: 'text', text: longText }, chapters[1] ?? null, chapters[2] ?? null] },
    })
    expect(screen.getByRole('blockquote')).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText(/阶段 \d+/)).toBeNull()
    expect(screen.queryByText('本章上下文与历史锚点')).toBeNull()
  })

  it('opens the README document preview tab with workspace metadata（README 没有可打开的章）', () => {
    setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))
    expect(screen.getByText(/3 modules \(0001 ~ 0003\)/)).toBeTruthy()
    expect(screen.getByText(/novel-core · read-stream/)).toBeTruthy()
    // README 不是章：不给「在阅读器打开」（此前会静默跳到第 1 章）。
    expect(screen.queryByRole('button', { name: '在阅读器打开' })).toBeNull()
  })

  it('坞条 ＋ 是打开入口：菜单 →「打开文件…」→ 快速打开过滤、Enter 开布景文件预览', () => {
    setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }))
    const dialog = screen.getByRole('dialog', { name: '打开文件' })
    const input = within(dialog).getByRole('textbox', { name: '按文件名搜索' })
    fireEvent.change(input, { target: { value: 'tsconfig' } })
    expect(within(dialog).getByRole('option', { name: /tsconfig\.json/ })).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('dialog', { name: '打开文件' })).toBeNull()
    expect(screen.getByRole('complementary', { name: '文件' }).textContent).toContain('"target": "ES2022"')
    expect(screen.getByText('json')).toBeTruthy()
  })

  it('快速打开吃掉第一层 Esc：关面板但不退舞台；没有匹配项时给空态', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }))
    const input = screen.getByRole('textbox', { name: '按文件名搜索' })
    fireEvent.change(input, { target: { value: '没有这一项' } })
    expect(screen.getByText('没有匹配项')).toBeTruthy()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '打开文件' })).toBeNull()
    expect(view.onClose).not.toHaveBeenCalled()
  })

  it('文件行右键菜单：跳章 / 在阅读器打开 / 以预览打开', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const openCtx = (): void => {
      const row = view.container.querySelector('[data-chapter-file="1"]')
      if (!(row instanceof HTMLElement)) throw new Error('missing chapter row')
      fireEvent.contextMenu(row, { clientX: 120, clientY: 160 })
    }
    openCtx()
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '打开（跳到该章）' }),
    )
    expect(view.requestJump).toHaveBeenCalledWith(1)

    openCtx()
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '在阅读器打开' }),
    )
    expect(view.requestJump).toHaveBeenCalledTimes(2)
    expect(view.onClose).toHaveBeenCalledTimes(1)

    openCtx()
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '以预览打开' }),
    )
    expect(screen.getByRole('complementary', { name: '文件' }).textContent).toContain('第二章正文。')
  })

  it('标签中键关闭当前预览 tab：回「文件」tab，不误伤其余标签', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    const row = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="0"]')
    if (row === null) throw new Error('missing chapter file row')
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 })
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '以预览打开' }),
    )
    const tabs = within(screen.getByRole('complementary', { name: '文件' }))
    expect(tabs.getAllByRole('tab')).toHaveLength(3)

    const activeTab = tabs.getByRole('tab', { name: '0001_chapter.ts', selected: true })
    fireEvent(activeTab, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    expect(screen.getByRole('tab', { name: '文件', selected: true })).toBeTruthy()
    expect(tabs.queryByRole('tab', { name: '0001_chapter.ts' })).toBeNull()
    expect(tabs.getByRole('tab', { name: 'README.md' })).toBeTruthy()
  })

  it('已打开分区列 tab、点击聚焦、关闭；文件头全部折叠隐藏章节行', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))

    // 切回「文件」tab 看已打开分区
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    expect(screen.getByText('已打开')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '打开 README.md' }))
    expect(screen.getByRole('tab', { name: 'README.md', selected: true })).toBeTruthy()

    // 回文件 tab，用已打开分区的 × 关掉唯一预览
    fireEvent.click(screen.getByRole('tab', { name: '文件' }))
    const strip = within(screen.getByRole('complementary', { name: '文件' })).getByRole('tablist')
    fireEvent.click(within(strip).getByRole('button', { name: '关闭 README.md' }))
    expect(screen.queryByRole('tab', { name: 'README.md' })).toBeNull()
    expect(screen.queryByText('已打开')).toBeNull()

    // 全部折叠：章节行收起，按钮转为「全部展开」
    fireEvent.click(screen.getByRole('button', { name: '全部折叠' }))
    expect(view.container.querySelector('[data-chapter-file="0"]')).toBeNull()
    expect(screen.getByRole('button', { name: '全部展开' })).toBeTruthy()
  })

  it('文件树行＝目录项：点章节文件真跳章、不开预览；点当前章不动', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const next = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
    if (next === null) throw new Error('missing chapter file row')
    fireEvent.click(next)
    expect(view.requestJump).toHaveBeenCalledWith(1)
    // 文件行不再开只读预览：查看文件走 + 添加菜单与对话流读取行的 fileLink
    expect(screen.getByRole('tab', { name: '文件', selected: true })).toBeTruthy()

    view.requestJump.mockClear()
    const current = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="0"]')
    if (current === null) throw new Error('missing current chapter row')
    fireEvent.click(current)
    expect(view.requestJump).not.toHaveBeenCalled()
  })

  it('当前章在载时从预览打开另一章：仍走统一跳章通路并关闭舞台', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [null, chapters[1] ?? null, chapters[2] ?? null], loadingIdx: 0 },
      defaultDockOpen: true,
    })
    const row = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
    if (row === null) throw new Error('missing chapter file row')
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 })
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '以预览打开' }),
    )
    fireEvent.click(screen.getByRole('button', { name: '在阅读器打开' }))
    expect(view.requestJump).toHaveBeenCalledWith(1)
    expect(view.onClose).toHaveBeenCalledTimes(1)
  })

  it('窄屏判据读实测舞台宽（不是视口宽）：宿主侧栏挤窄主区也按窄屏收坞，主区够宽则保持展开', () => {
    const original = window.innerWidth
    const renderInPort = (portWidth: number) => {
      const fixture = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
      fixture.unmount()
      const main = document.createElement('div')
      main.setAttribute('data-novel-main', '')
      main.getBoundingClientRect = () => new DOMRect(200, 0, portWidth, 700)
      document.body.appendChild(main)
      const view = render(<MoyuStage {...fixture.props} />, { container: main })
      return { view, main, requestJump: fixture.requestJump }
    }

    try {
      // 视口 1024（jsdom 缺省，> 768）但舞台只有 500：旧判据按视口宽会误判宽屏。
      expect(window.innerWidth).toBeGreaterThanOrEqual(768)
      const narrow = renderInPort(500)
      const narrowSep = narrow.view.container.querySelector<HTMLElement>('[role="separator"]')
      if (narrowSep === null) throw new Error('missing dock separator')
      // 500 宽舞台放不下「正文 400 + 坞 300」：界收缩到同一点，不会许诺更宽的坞
      expect(narrowSep.getAttribute('aria-valuemin')).toBe('300')
      expect(narrowSep.getAttribute('aria-valuemax')).toBe('300')
      const narrowRow = narrow.view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
      if (narrowRow === null) throw new Error('missing chapter file row')
      expect(screen.queryByRole('complementary', { name: '文件' })).not.toBeNull()
      fireEvent.click(narrowRow)
      expect(narrow.requestJump).toHaveBeenCalledWith(1)
      expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
      narrow.view.unmount()
      narrow.main.remove()

      // 反过来：视口只有 800（< 1024）但舞台实测 1080，仍按宽屏保持展开。
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
      const wide = renderInPort(1080)
      const wideSep = wide.view.container.querySelector<HTMLElement>('[role="separator"]')
      if (wideSep === null) throw new Error('missing dock separator')
      // 1080 的 70% = 756，但 1080 − 400 = 680：上限按正文最小 400 收
      expect(wideSep.getAttribute('aria-valuemax')).toBe('680')
      const wideRow = wide.view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
      if (wideRow === null) throw new Error('missing chapter file row')
      fireEvent.click(wideRow)
      expect(wide.requestJump).toHaveBeenCalledWith(1)
      expect(screen.queryByRole('complementary', { name: '文件' })).not.toBeNull()
      wide.view.unmount()
      wide.main.remove()

      // 未量到舞台（无 [data-novel-main]）：判据退回视口宽，不拿 1280 假定宽把手机判成宽屏。
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 })
      const unmeasured = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
      const unmeasuredRow = unmeasured.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
      if (unmeasuredRow === null) throw new Error('missing chapter file row')
      expect(screen.queryByRole('complementary', { name: '文件' })).not.toBeNull()
      fireEvent.click(unmeasuredRow)
      expect(unmeasured.requestJump).toHaveBeenCalledWith(1)
      expect(screen.queryByRole('complementary', { name: '文件' })).toBeNull()
      unmeasured.unmount()

      // 判据边界与 CSS 容器查询同口径（767 窄、768 宽），别让视图侧比样式侧多/少 1px。
      expect(isNarrowMoyuStageOf(767)).toBe(true)
      expect(isNarrowMoyuStageOf(768)).toBe(false)
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: original })
    }
  })

  it('章节预览可调整换行、切换纯文本并在阅读器打开', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const row = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="0"]')
    if (row === null) throw new Error('missing chapter file row')
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 })
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '以预览打开' }),
    )
    expect(screen.getByText('typescript')).toBeTruthy()
    const preview = within(screen.getByRole('complementary', { name: '文件' }))
    expect(preview.getByRole('code').textContent).toContain('第一段正文。')

    fireEvent.click(screen.getByRole('button', { name: '在阅读器打开' }))
    expect(view.requestJump).toHaveBeenCalledWith(0)
    expect(view.onClose).toHaveBeenCalledTimes(1)

    const wrapBtn = screen.getByRole('button', { name: '取消换行' })
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(wrapBtn)
    expect(screen.getByRole('button', { name: /换行/, pressed: false })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '切换预览方式' }))
    expect(preview.queryByRole('code')).toBeNull()
    expect(preview.getByText(/第一段正文。/).textContent).toContain('第二段正文')

    fireEvent.click(screen.getByRole('button', { name: '关闭 0001_chapter.ts' }))
    expect(screen.getByRole('tab', { name: '文件', selected: true })).toBeTruthy()
  })

  it('未载入章的预览不假装是空章：给「尚未载入」空态', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      defaultDockOpen: true,
      readerState: { chapters: [chapters[0] ?? null, null, null] },
    })
    const row = view.container.querySelector<HTMLButtonElement>('[data-chapter-file="1"]')
    if (row === null) throw new Error('missing chapter file row')
    fireEvent.contextMenu(row, { clientX: 120, clientY: 160 })
    fireEvent.click(
      within(screen.getByRole('menu', { name: '文件操作' })).getByRole('menuitem', { name: '以预览打开' }),
    )
    expect(screen.getByText('这一章还没有载入正文；跳到该章后即可查看')).toBeTruthy()
    expect(within(screen.getByRole('complementary', { name: '文件' })).queryByRole('code')).toBeNull()
  })

  it('switches presentation style and output cadence from the more actions menu', () => {
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '流式揭示' }))
    expect(prefsStore.get().moyuReveal).toBe('stream')
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: '紧凑日志流' }))
    expect(prefsStore.get().moyuStyle).toBe('compact')
  })

  it('does not reproject every chapter on each reveal tick', () => {
    vi.useFakeTimers()
    const project = vi.spyOn(moyuStream, 'extractMoyuTurnBlocks')
    try {
      setup()
      const initialCalls = project.mock.calls.length
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 3)
      })
      expect(project.mock.calls.length).toBe(initialCalls)
    } finally {
      project.mockRestore()
    }
  })

  it('轨迹显示事件时间线及表格，从事件详情跳回阅读器', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { currentChapter: 1, chapters: [null, chapters[0] ?? null, null] },
    })
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }))

    // 3-band: toolbar + 3-lane timeline + 2-column table（正文只留当前章＝一条轮次）
    expect(screen.getByRole('button', { name: '时长' })).toBeTruthy()
    expect(screen.getByText('输入')).toBeTruthy()
    expect(screen.getByText('模型')).toBeTruthy()
    expect(screen.getAllByText('工具').length).toBeGreaterThanOrEqual(2)
    expect(view.container.querySelectorAll('button[data-kind]')).toHaveLength(3)
    expect(view.container.querySelectorAll('[data-event-key]')).toHaveLength(3)
    expect(screen.getAllByText('read_file')).toHaveLength(1)
    expect(screen.getAllByText('助手')).toHaveLength(1)

    // 点选单条事件 → 右侧内联分栏检视器（含 tabs 与「在阅读器打开」）
    const firstRow = view.container.querySelector<HTMLTableRowElement>('tr[data-event-key="t-1"]')
    if (firstRow === null) throw new Error('missing tool row')
    fireEvent.click(firstRow)
    expect(screen.getByRole('complementary', { name: '事件详情' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '参数' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '结果' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '在阅读器打开' }))
    expect(view.requestJump).toHaveBeenCalledWith(1)
    expect(view.onClose).toHaveBeenCalledTimes(1)
  })

  it('supports trajectory turn/call folding and event-level search dimming', () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { currentChapter: 1, chapters: [null, chapters[0] ?? null, null] },
    })
    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }))

    // 收起调用：工具行折成 summary 行
    fireEvent.click(screen.getByRole('button', { name: '收起所有调用' }))
    expect(screen.getAllByText(/1 个工具调用 · read_file/)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '展开所有调用' }))

    // 收起轮次：保留 user 行并出 20px 汇总行
    fireEvent.click(screen.getByRole('button', { name: '收起所有轮次' }))
    expect(screen.getAllByText(/1 个步骤 · 1 个工具调用/)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '展开所有轮次' }))

    // 事件级搜索：未命中的时间线 bar 变暗
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索轨迹' }), { target: { value: '第9章' } })
    expect(view.container.querySelectorAll('[data-event-key]')).toHaveLength(0)
    expect(view.container.querySelectorAll('[data-search-match="false"]')).toHaveLength(3)
  })

  it('状态坞四格是真读数：章进度 / 本章剩余 / 全书进度 / 听书格', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    const cells = view.container.querySelectorAll('[data-composer-stat]')
    expect(cells).toHaveLength(4)
    expect(screen.getByText('1/3')).toBeTruthy()
    // 本章 28 字 / 300 字每分钟 → 最少报 1 分钟；副读数是整章篇幅
    expect(screen.getByText('剩 1 分钟')).toBeTruthy()
    expect(screen.getByText('28 字')).toBeTruthy()
    expect(view.container.querySelector('[data-composer-stat="progress"]')?.textContent).toMatch(/^\d+%/)
    // 听书未开：只有图标，不占数字位
    expect(view.container.querySelector('[data-composer-stat="listen"]')?.textContent).toBe('')
    expect(screen.getByText('用量 ~18 tok')).toBeTruthy()
    expect(screen.getAllByText('09:30').length).toBeGreaterThan(0)
  })

  it('状态坞四格各自点开弹层：章节目录 / 本章明细 / 阅读统计 / 听书起播', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    const openCell = (stat: string): void => {
      const cell = view.container.querySelector<HTMLElement>(`[data-composer-stat="${stat}"]`)
      if (cell === null) throw new Error(`missing dock cell ${stat}`)
      fireEvent.click(cell)
    }
    openCell('chapter')
    expect(screen.getByText('章节目录')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })

    openCell('chapter-remaining')
    expect(screen.getByText('预计总耗时')).toBeTruthy()
    expect(screen.getByText('当前定位')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })

    openCell('progress')
    expect(screen.getByText('阅读统计')).toBeTruthy()
    expect(screen.getByText('当前位置')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })

    openCell('listen')
    const playBtn = screen.getByRole<HTMLButtonElement>('button', { name: '开始朗读' })
    expect(playBtn).toBeTruthy()
    expect(playBtn.disabled).toBe(false)
    // 待机态无进度条、无灰掉的在听传输/停止钮；语速/定时/起播定位/设置全部可点
    expect(view.container.querySelector('[role="progressbar"]')).toBeNull()
    expect(screen.queryByRole('button', { name: '上一段' })).toBeNull()
    expect(screen.queryByRole('button', { name: '下一段' })).toBeNull()
    expect(screen.queryByRole('button', { name: '停止听书' })).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /语速/ }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /定时/ }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /起播定位/ }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '听书设置' }).disabled).toBe(false)

    // dialog 外点关闭要求按下+抬起都在弹层外：从弹层内拖出到 body 不关闭
    const listenCard = screen.getByRole('dialog', { name: '语音朗读' })
    fireEvent.mouseDown(listenCard)
    fireEvent.mouseUp(document.body)
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).not.toBeNull()
    // 反向也不关闭：在弹层外按下、拉回弹层内松手（拖选正文路过弹层的另一半）
    fireEvent.mouseDown(document.body)
    fireEvent.mouseUp(listenCard)
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).not.toBeNull()
    // 双侧都在外才关闭
    fireEvent.mouseDown(document.body)
    fireEvent.mouseUp(document.body)
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).toBeNull()
  })

  it('轮尾「朗读本章」按当前阅读位置起播，不消费控制卡预选的起播定位', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: /语速/ }))
    // 起播定位切到「本章开头」——控制卡会据此生成 target
    fireEvent.click(screen.getByRole('button', { name: /起播定位/ }))
    expect(screen.getByRole('button', { name: /起播定位/ }).textContent).toContain('本章开头')
    // 收起弹层，点轮尾的一键听书：播放参数带出，但快捷入口不替用户跳去卡里预选的起点
    fireEvent.click(must(view.container.querySelector<HTMLElement>('[data-composer-stat="listen"]'), 'listen cell'))
    fireEvent.click(screen.getByRole('button', { name: '朗读本章' }))
    expect(view.onListen).toHaveBeenCalledWith({ rate: 1.25 })
  })

  it('开启朗读前即可预配语速、定时、起播定位与设置，不触碰他书在播会话并在起播时带出', () => {
    // 另一本书 other-book 正在播放，调当前书的待机配置绝不能污染他书会话
    ttsPlayer.set({
      active: true,
      bookKey: 'other-book',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 1,
      paragraphCount: 4,
      playing: true,
      rate: 1.25,
      volume: 0.9,
      timerChoice: 60,
    })
    const view = setup({ prefs: { moyuReveal: 'instant' }, listenScope: { showing: false, active: false } })
    openListenDock(view)

    // 1. 调语速、定时、起播定位
    fireEvent.click(screen.getByRole('button', { name: /语速/ }))
    expect(screen.getByRole('button', { name: /语速/ }).textContent).toContain('1.25x')
    fireEvent.click(screen.getByRole('button', { name: /定时/ }))
    expect(screen.getByRole('button', { name: /定时/ }).textContent).toContain('15 分')
    fireEvent.click(screen.getByRole('button', { name: /起播定位/ }))
    expect(screen.getByRole('button', { name: /起播定位/ }).textContent).toContain('本章开头')

    // 2. 待机进入设置卡片：可调音量、起播章并按 Esc 退回控制卡
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const volumeSlider = screen.getByLabelText<HTMLInputElement>('音量')
    fireEvent.change(volumeSlider, { target: { value: '0.6' } })
    const startChapterSelect = screen.getByLabelText<HTMLSelectElement>('起播章')
    fireEvent.change(startChapterSelect, { target: { value: '1' } })

    // 确认他书会话完全未被改写
    expect(ttsPlayer.get()).toMatchObject({
      bookKey: 'other-book',
      rate: 1.25,
      volume: 0.9,
      timerChoice: 60,
    })

    // Esc 退回控制卡，能看到预设的起播章「第 2 章」（从层内元素派发：经弹层面的 dialog 守卫让内层认领）
    fireEvent.keyDown(volumeSlider, { key: 'Escape' })
    expect(screen.queryByLabelText('音量')).toBeNull()
    expect(screen.getByRole('button', { name: /起播定位/ }).textContent).toContain('第 2 章')

    // 3. 点击开始朗读：把预配参数与目标一起交出
    fireEvent.click(screen.getByRole('button', { name: '开始朗读' }))
    expect(view.onListen).toHaveBeenCalledWith({
      rate: 1.25,
      volume: 0.6,
      timerChoice: 15,
      target: { chapterIndex: 1, paragraphIndex: 0 },
    })
  })

  it('轮尾一键听书按三态切换：待机「朗读本章」、在播「暂停朗读」、暂停「继续朗读」', () => {
    const idle = setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(screen.getByRole('button', { name: '朗读本章' }))
    expect(idle.onListen).toHaveBeenCalledTimes(1)
    idle.unmount()

    ttsPlayer.set({
      active: true,
      bookKey: 'k1',
      sourceId: 's1',
      chapterIndex: 0,
      paragraphIndex: 0,
      paragraphCount: 2,
      playing: true,
      rate: 1,
    })
    const playing = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: true, active: true, busy: true },
    })
    expect(screen.getByRole('button', { name: '暂停朗读' })).toBeTruthy()
    playing.unmount()

    const resumeSpy = vi.spyOn(ttsPlayerModule, 'resumeListening').mockImplementation(() => {})
    try {
      ttsPlayer.set({
        active: true,
        bookKey: 'k1',
        sourceId: 's1',
        chapterIndex: 0,
        paragraphIndex: 0,
        paragraphCount: 2,
        playing: false,
        loading: false,
        rate: 1,
      })
      setup({ prefs: { moyuReveal: 'instant' }, listenScope: { showing: true, active: true, busy: false } })
      fireEvent.click(screen.getByRole('button', { name: '继续朗读' }))
      expect(resumeSpy).toHaveBeenCalledTimes(1)
    } finally {
      resumeSpy.mockRestore()
    }
  })

  it('章节目录弹层：按章名与章号过滤、空态提示、关闭清空过滤、支持键盘上下选与跳转', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    const chapterCell = must(
      view.container.querySelector<HTMLElement>('[data-composer-stat="chapter"]'),
      'chapter cell',
    )
    fireEvent.click(chapterCell)
    const search = screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索章节…' })
    // 没输入也支持章号检索
    fireEvent.change(search, { target: { value: '2' } })
    expect(screen.getByRole('option', { name: /第2章/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /第1章/ })).toBeNull()
    // 无匹配给空态
    fireEvent.change(search, { target: { value: '不存在的章' } })
    expect(screen.getByText('没有匹配项')).toBeTruthy()
    // 关后重开过滤词已清空
    fireEvent.keyDown(search, { key: 'Escape' })
    fireEvent.click(chapterCell)
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: '搜索章节…' }).value).toBe('')
    // 方向键 + 回车跳章
    const search2 = screen.getByRole('searchbox', { name: '搜索章节…' })
    fireEvent.keyDown(search2, { key: 'ArrowDown' })
    fireEvent.keyDown(search2, { key: 'Enter' })
    expect(view.requestJump).toHaveBeenCalledWith(1)

    // 行上按回车＝跳**焦点那一行**：Tab 走到第 3 章就该去第 3 章，不认仍在当前章的激活行
    view.requestJump.mockClear()
    fireEvent.click(chapterCell)
    const rows = screen.getAllByRole('option')
    fireEvent.keyDown(pick(rows, 2), { key: 'Enter' })
    expect(view.requestJump).toHaveBeenCalledWith(2)

    // 行上 ↑↓ 与搜索框同一套游标：焦点跟着高亮走，回车跳的就是高亮那一行
    view.requestJump.mockClear()
    fireEvent.click(chapterCell)
    const focusRows = screen.getAllByRole('option')
    pick(focusRows, 0).focus()
    fireEvent.keyDown(pick(focusRows, 0), { key: 'ArrowDown' })
    expect(document.activeElement).toBe(pick(focusRows, 1))
    fireEvent.keyDown(pick(focusRows, 1), { key: 'Enter' })
    expect(view.requestJump).toHaveBeenCalledWith(1)
  })

  it('空目录 / 无正文 / 不足 3 章样本不伪造读数', () => {
    const emptyBook = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { toc: null, chapters: [null], currentChapter: 0 },
    })
    expect(
      must(emptyBook.container.querySelector('[data-composer-stat="chapter"]'), 'empty chapter cell').textContent,
    ).toBe('—')
    expect(
      must(emptyBook.container.querySelector('[data-composer-stat="chapter-remaining"]'), 'empty remaining cell')
        .textContent,
    ).toBe('—')
    expect(
      must(emptyBook.container.querySelector('[data-composer-stat="progress"]'), 'empty progress cell').textContent,
    ).toBe('—')
    expect(emptyBook.container.textContent).not.toContain('1/0')
    expect(emptyBook.container.textContent).not.toContain('本章已读完')
    fireEvent.click(
      must(
        emptyBook.container.querySelector<HTMLElement>('[data-composer-stat="chapter-remaining"]'),
        'empty remaining cell',
      ),
    )
    expect(screen.queryByText(/1\/1 段/)).toBeNull()
    // 目录没取到 ≠ 搜不到：目录弹层说「加载中」，脚注不摆「全书 0 章」
    fireEvent.click(
      must(emptyBook.container.querySelector<HTMLElement>('[data-composer-stat="chapter"]'), 'empty chapter cell'),
    )
    const chapterPanel = screen.getByRole('dialog', { name: '章节目录' })
    expect(within(chapterPanel).getByText('目录加载中…')).toBeTruthy()
    expect(within(chapterPanel).queryByText('没有匹配项')).toBeNull()
    expect(chapterPanel.textContent).not.toContain('0 章')
    fireEvent.keyDown(document, { key: 'Escape' })
    // 没有目录就没有起播章可选：设置视图里整行不渲染
    openListenDock(emptyBook)
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    expect(screen.queryByLabelText('起播章')).toBeNull()
    emptyBook.unmount()

    const twoChapters = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { chapters: [{ kind: 'text', text: '第一章正文' }, { kind: 'text', text: '第二章正文' }, null] },
    })
    fireEvent.click(
      must(
        twoChapters.container.querySelector<HTMLElement>('[data-composer-stat="progress"]'),
        'two chapters progress cell',
      ),
    )
    expect(screen.getByText('载入满 3 章后估算全书字数')).toBeTruthy()
    expect(screen.queryByText('全书字数')).toBeNull()
  })

  it('贴底即章尾：贴底时读成「本章已读完」、末章读完才报 100%，离开底就退回剩余分钟', () => {
    // 末章：全书进度只有「章内比例到 1」才允许报 100%。正文两段到货（同章内容变一次 → 舞台当场重测位置与章尾）。
    const view = setup({ prefs: { moyuReveal: 'instant' }, readerState: { currentChapter: 2 } })
    const scroller = must(view.container.querySelector<HTMLElement>('[data-novel-moyu-scroll]'), 'moyu scroller')
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 0 })
    const remaining = must(view.container.querySelector('[data-composer-stat="chapter-remaining"]'), 'remaining cell')
    const progress = must(view.container.querySelector('[data-composer-stat="progress"]'), 'progress cell')
    // 章首：报剩余时间，末章刚开头也不许报 100%
    expect(remaining.textContent).not.toContain('本章已读完')
    expect(progress.textContent).not.toContain('100%')
    const land = (text: string): void => {
      view.rerender(
        <MoyuStage
          {...view.props}
          state={state({
            currentChapter: 2,
            chapters: [chapters[0] ?? null, chapters[1] ?? null, { kind: 'text', text }],
          })}
        />,
      )
    }

    // 贴底：正文再落一版 → 这一章看完了（探针只给最后一段段首，不能拿它当比例）
    scroller.scrollTop = 1700
    land('第三章正文。又补一句。')
    expect(remaining.textContent).toContain('本章已读完')
    expect(progress.textContent).toContain('100%')

    // 上滚离开底：章尾撤回，读数退回剩余分钟（章尾跟着滚动走，不粘在章上）
    scroller.scrollTop = 900
    land('第三章正文。又补两句。')
    expect(remaining.textContent).not.toContain('本章已读完')
    expect(progress.textContent).not.toContain('100%')
  })

  it('navigates back to the shelf from the breadcrumb parent segment', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(screen.getByRole('button', { name: '测试书名' }))
    expect(view.exitToShelf).toHaveBeenCalledTimes(1)
  })

  it('exposes the dock separator with 45% default width and keyboard resize', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const sep = view.container.querySelector<HTMLElement>('[role="separator"]')
    if (sep === null) throw new Error('missing dock separator')
    expect(sep.getAttribute('aria-valuemin')).toBe('300')
    // 1280 的 70% = 896，但还要给正文留 400：上限 880（舞台宽 − 400）
    expect(sep.getAttribute('aria-valuemax')).toBe('880')
    expect(sep.getAttribute('aria-valuenow')).toBe('576')
    fireEvent.keyDown(sep, { key: 'ArrowLeft' })
    expect(sep.getAttribute('aria-valuenow')).toBe('596')
    fireEvent.keyDown(sep, { key: 'Home' })
    expect(sep.getAttribute('aria-valuenow')).toBe('300')
    fireEvent.keyDown(sep, { key: 'ArrowRight' })
    expect(sep.getAttribute('aria-valuenow')).toBe('300')
  })

  it('揭示台账护栏：跳去更短章的那一帧不把新章记成已揭示', () => {
    vi.useFakeTimers()
    const memory = moyuRevealMemoryOf('k1')
    const readerChapters: (ChapterContent | null)[] = [
      { kind: 'text', text: '长'.repeat(120) },
      { kind: 'text', text: '短' },
      null,
    ]
    try {
      const view = setup({ prefs: { moyuReveal: 'stream' }, readerState: { chapters: readerChapters } })
      // 第 1 章流式揭示完（120 字，每拍 6 字）
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 40)
      })
      expect(isMoyuRevealed(memory, 0)).toBe(true)
      // 跳去只有 1 字的第 2 章：这一帧的 revealed 还是上一章的值，不许被记到新章头上
      view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 1, chapters: readerChapters })} />)
      expect(isMoyuRevealed(memory, 1)).toBe(false)
      // 新章自己的流走完照常记账（护栏只拦跨章，不拦本章）
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 5)
      })
      expect(isMoyuRevealed(memory, 1)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('流式中跳去更短章：新章从 0 起照常揭示（上一章的 revealed 不许判它「已流完」）', () => {
    vi.useFakeTimers()
    const memory = moyuRevealMemoryOf('k1')
    const readerChapters: (ChapterContent | null)[] = [
      { kind: 'text', text: '长'.repeat(120) },
      { kind: 'text', text: '新章开头的那句话。' },
      null,
    ]
    try {
      const view = setup({ prefs: { moyuReveal: 'stream' }, readerState: { chapters: readerChapters } })
      // 第 1 章流到一半（5 拍 = 30/120 字）：此时 revealed 远小于旧章的 total
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 5)
      })
      expect(isMoyuRevealed(memory, 0)).toBe(false)
      // 流式未完成就跳去更短的章：这一帧的 revealed 还是上一章的 30，比新章 total（9）大。
      // 拿它判「流完了」会让新章停在 0 字、记账也不再发生（离开再回来才恢复）。
      view.rerender(<MoyuStage {...view.props} state={state({ currentChapter: 1, chapters: readerChapters })} />)
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 5)
      })
      expect(view.container.textContent).toContain('新章开头')
      expect(isMoyuRevealed(memory, 1)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('快速打开只在打开时量坞盒：揭示 tick 不强制布局，重开按新坞盒重新量', () => {
    vi.useFakeTimers()
    try {
      setup({ prefs: { moyuReveal: 'stream' }, defaultDockOpen: true })
      const dock = screen.getByRole('complementary', { name: '文件' })
      let calls = 0
      dock.getBoundingClientRect = () => {
        calls += 1
        return new DOMRect(800, 0, 480, 800)
      }
      // 菜单触发钮同样不在渲染期量（旧实现 JSX 里每 tick 读一次 getBoundingClientRect）
      const moreButton = screen.getByRole('button', { name: '更多操作' })
      let headerReads = 0
      moreButton.getBoundingClientRect = () => {
        headerReads += 1
        return new DOMRect(900, 10, 28, 28)
      }
      // 揭示期推进三拍：渲染路径不再读坞盒与触发钮盒（旧实现每 70ms 强制一次布局）
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 3)
      })
      expect(calls).toBe(0)
      expect(headerReads).toBe(0)

      fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
      fireEvent.click(
        within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }),
      )
      expect(screen.getByRole('dialog', { name: '打开文件' })).toBeTruthy()
      const measured = calls
      expect(measured).toBeGreaterThan(0)
      // 面板开着时揭示继续走：不再重摆、不再读坞盒
      act(() => {
        vi.advanceTimersByTime(MOYU_TICK_MS * 3)
      })
      expect(calls).toBe(measured)

      // 坞变宽后重开：按新坞盒重摆（最宽 560、贴坞居中）
      fireEvent.keyDown(screen.getByRole('textbox', { name: '按文件名搜索' }), { key: 'Escape' })
      dock.getBoundingClientRect = () => {
        calls += 1
        return new DOMRect(700, 0, 620, 800)
      }
      fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
      fireEvent.click(
        within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }),
      )
      expect(screen.getByRole('dialog', { name: '打开文件' })).toBeTruthy()
      expect(calls).toBeGreaterThan(measured)
    } finally {
      vi.useRealTimers()
    }
  })

  it('快速打开选中 / Esc 收起后焦点回到坞 tab（不落在 body，Tab 圈不被绕开）', async () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }))
    const input = screen.getByRole('textbox', { name: '按文件名搜索' })
    fireEvent.change(input, { target: { value: 'tsconfig' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'tsconfig.json', selected: true }))
    })

    // 再开一次用 Esc 收起：焦点同样交给激活的坞 tab
    fireEvent.click(screen.getByRole('button', { name: '打开文件' }))
    fireEvent.click(within(screen.getByRole('menu', { name: '打开文件' })).getByRole('menuitem', { name: '打开文件…' }))
    fireEvent.keyDown(screen.getByRole('textbox', { name: '按文件名搜索' }), { key: 'Escape' })
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'tsconfig.json', selected: true }))
    })
    expect(view.onClose).not.toHaveBeenCalled()
  })

  it('坞宽拖拽：过程只改预览不落盘，松手落一次；键盘步进即时落盘', () => {
    const view = setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    const sep = view.container.querySelector<HTMLElement>('[role="separator"]')
    if (sep === null) throw new Error('missing dock separator')
    sep.setPointerCapture = () => undefined
    sep.releasePointerCapture = () => undefined
    const writes: string[] = []
    const spy = vi.spyOn(ls, 'setItem').mockImplementation((key, value) => {
      if (key === 'novel.moyu.dockWidth') writes.push(value)
    })
    try {
      fireEvent.pointerDown(sep, { button: 0, clientX: 1000, pointerId: 1 })
      fireEvent.pointerMove(sep, { clientX: 900, pointerId: 1 })
      fireEvent.pointerMove(sep, { clientX: 850, pointerId: 1 })
      // 拖拽期只走 state：读数在变，盘上没动
      expect(sep.getAttribute('aria-valuenow')).toBe('726')
      expect(writes).toEqual([])
      fireEvent.pointerUp(sep, { clientX: 850, pointerId: 1 })
      // 松手只落一次
      expect(writes).toEqual(['726'])
      // 键盘提交是一步一次明确落盘
      fireEvent.keyDown(sep, { key: 'ArrowLeft' })
      expect(writes).toEqual(['726', '746'])
    } finally {
      spy.mockRestore()
    }
  })

  it('空章的末章不报「全书完」：空章提示与全书完不同屏；末章有正文时照常报', () => {
    const emptyLast = setup({
      prefs: { moyuReveal: 'instant' },
      readerState: {
        currentChapter: 2,
        chapters: [chapters[0] ?? null, chapters[1] ?? null, { kind: 'text', text: '' }],
      },
    })
    expect(screen.getByText('本章没有可显示内容')).toBeTruthy()
    expect(screen.queryByText('— 全书完 —')).toBeNull()
    emptyLast.unmount()

    setup({
      prefs: { moyuReveal: 'instant' },
      readerState: { currentChapter: 2, chapters: [chapters[0] ?? null, chapters[1] ?? null, chapters[2] ?? null] },
    })
    expect(screen.getByText('— 全书完 —')).toBeTruthy()
  })

  it('可及性：坞 tab 的 role 挂在可聚焦主按钮、关闭钮名带文件名、舞台名是会话级', () => {
    setup({ prefs: { moyuReveal: 'instant' }, defaultDockOpen: true })
    // 舞台的可及名是「书名 · 阅读方式」，不是「对话」tab 名
    expect(screen.getByRole('dialog', { name: '测试书名 · 摸鱼模式' })).toBeTruthy()
    // role=tab 挂在可聚焦的 <button> 上：Tab 圈不会绕过标签（不可聚焦的容器拿不到焦点）
    const strip = within(screen.getByRole('complementary', { name: '文件' })).getByRole('tablist')
    const filesTab = within(strip).getByRole('tab', { name: '文件', selected: true })
    filesTab.focus()
    expect(document.activeElement).toBe(filesTab)

    // 打开一枚预览 tab：关闭钮的可及名带文件名（不再一排都是「关闭标签页」）
    fireEvent.click(screen.getByRole('button', { name: 'README.md' }))
    expect(within(strip).getByRole('button', { name: '关闭 README.md' })).toBeTruthy()
    const readmeTab = within(strip).getByRole('tab', { name: 'README.md', selected: true })
    readmeTab.focus()
    expect(document.activeElement).toBe(readmeTab)
  })
})

describe('MoyuStage 从本段听', () => {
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

  async function settle(ms = 150): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms))
    })
  }

  async function hoverParagraph(view: ReturnType<typeof setup>, pidx: number): Promise<HTMLElement> {
    const paragraph = must(
      view.container.querySelector<HTMLElement>(`[data-turn-index="0"] p[data-pidx="${pidx}"]`),
      `moyu paragraph ${pidx}`,
    )
    vi.spyOn(paragraph, 'getBoundingClientRect').mockReturnValue(box(100, 100 + pidx * 80, 300, 24))
    fireEvent.pointerMove(paragraph, {
      pointerType: 'mouse',
      buttons: 0,
      clientX: 120,
      clientY: 110 + pidx * 80,
    })
    await settle()
    return paragraph
  }

  it('待机点击段落：带出草稿播放参数，点击位置覆盖草稿预选的起播章', async () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    openListenDock(view)
    fireEvent.click(screen.getByRole('button', { name: /语速/ }))
    fireEvent.click(screen.getByRole('button', { name: '听书设置' }))
    const volume = screen.getByLabelText<HTMLInputElement>('音量')
    fireEvent.change(screen.getByLabelText<HTMLSelectElement>('起播章'), { target: { value: '1' } })
    fireEvent.keyDown(volume, { key: 'Escape' })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).toBeNull()

    await hoverParagraph(view, 0)
    const button = screen.getByRole('button', { name: '从本段听' })
    fireEvent.click(button)
    expect(view.onListenFrom).toHaveBeenCalledWith(0, 0, { rate: 1.25 })
    expect(view.onListen, '从本段听不走会暂停的开关入口').not.toHaveBeenCalled()
  })

  it('在播：当前朗读段隐藏，其他段显示并跳段（不调暂停开关）', async () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: true, active: true, busy: true, chapterIndex: 0, paragraphIndex: 0 },
    })
    const paragraphs = view.container.querySelectorAll<HTMLElement>('[data-turn-index="0"] p[data-pidx]')
    expect(paragraphs.length).toBe(2)
    expect(must(paragraphs[0], 'p0').getAttribute('aria-current')).toBe('true')

    await hoverParagraph(view, 0)
    expect(screen.queryByRole('button', { name: '从本段听' }), '正在朗读的当前段隐藏').toBeNull()

    await hoverParagraph(view, 1)
    const button = screen.getByRole('button', { name: '从本段听' })
    fireEvent.click(button)
    expect(view.onListenFrom).toHaveBeenCalledWith(0, 1, {})
    expect(view.onListen).not.toHaveBeenCalled()
  })

  it('本书已暂停：暂停所在段仍显示并从目标段重新起播', async () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: true, active: true, busy: false, chapterIndex: 0, paragraphIndex: 0 },
    })
    const p0 = must(view.container.querySelector<HTMLElement>('[data-turn-index="0"] p[data-pidx="0"]'), 'p0')
    expect(p0.getAttribute('aria-current')).toBe('true')

    await hoverParagraph(view, 0)
    fireEvent.click(screen.getByRole('button', { name: '从本段听' }))
    expect(view.onListenFrom).toHaveBeenCalledWith(0, 0, {})
  })

  it('正在听另一本书：显示并按当前书目标段起播', async () => {
    const view = setup({
      prefs: { moyuReveal: 'instant' },
      listenScope: { showing: false, active: true, busy: true, chapterIndex: 2, paragraphIndex: 1 },
    })
    await hoverParagraph(view, 0)
    fireEvent.click(screen.getByRole('button', { name: '从本段听' }))
    expect(view.onListenFrom).toHaveBeenCalledWith(0, 0, {})
  })

  it('菜单 / 轨迹页自动隐藏；键盘划选在摸鱼下仍出备用胶囊', async () => {
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    openListenDock(view)
    await hoverParagraph(view, 0)
    expect(screen.queryByRole('button', { name: '从本段听' }), '菜单打开时收起').toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '语音朗读' })).toBeNull()

    await hoverParagraph(view, 0)
    expect(screen.getByRole('button', { name: '从本段听' })).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: '轨迹' }))
    expect(screen.queryByRole('button', { name: '从本段听' }), '轨迹页收起').toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '对话' }))

    const p = must(view.container.querySelector<HTMLElement>('[data-turn-index="0"] p[data-pidx="0"]'), 'p0')
    const range = document.createRange()
    range.selectNodeContents(p)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.keyDown(document, { key: 'ArrowRight', shiftKey: true })
    fireEvent(document, new Event('selectionchange'))
    const capsule = screen.getByRole('button', { name: '从本段听' })
    fireEvent.click(capsule)
    expect(view.onListenFrom).toHaveBeenCalledWith(0, 0, {})
  })
})

describe('MoyuStage 工作区会话草稿', () => {
  beforeEach(() => {
    resetMoyuHostForTests()
    resetMoyuDraftForTests()
    // 租约释放的触发口住在插件级生命周期（生产 apply 时注册），舞台本身不注册；
    // 本组用例经它验「端口 / 工作区失效 → 舞台输入面跟着降级」这条集成路径。
    watchMoyuDraftLifecycle({
      effect: (setup: () => () => void) => {
        setup()
      },
    } as unknown as Parameters<typeof watchMoyuDraftLifecycle>[0])
  })
  afterEach(() => {
    resetMoyuHostForTests()
    resetMoyuDraftForTests()
  })

  function setupHost() {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([
      { workspaceId: 'w-1', title: '工作区一' },
      { workspaceId: 'w-2', title: '工作区二' },
    ])
    return { host, stop }
  }

  it('选工作区只记住目标，进入舞台后懒建隐藏租约且不切屏', async () => {
    const { host } = setupHost()
    setup({ prefs: { moyuReveal: 'instant' } })

    fireEvent.click(screen.getByRole('button', { name: '选择工作区' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '选择目标工作区「工作区一」' }))
    await waitFor(() => expect(host.connectCalls).toEqual([{ workspaceId: 'w-1', sessionId: 's-1' }]))
    expect(host.openSessionCalls).toEqual([])
    expect(screen.getByRole('button', { name: '工作区一' })).toBeTruthy()
  })

  it('0.4+ 同名工作区在下拉菜单附主目录路径以区分，唯一标题保持单行无冗余路径', async () => {
    const host = makeFakeMoyuHost()
    attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([
      { workspaceId: 'w-1', title: 'app', path: '/repo/a' },
      { workspaceId: 'w-2', title: 'app', path: '/repo/b' },
      { workspaceId: 'w-3', title: 'docs', path: '/repo/docs' },
    ])
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(screen.getByRole('button', { name: '选择工作区' }))
    const dupA = screen.getByRole('menuitem', { name: '选择目标工作区「app」（/repo/a）' })
    const dupB = screen.getByRole('menuitem', { name: '选择目标工作区「app」（/repo/b）' })
    const unique = screen.getByRole('menuitem', { name: '选择目标工作区「docs」' })
    expect(dupA.textContent).toContain('/repo/a')
    expect(dupB.textContent).toContain('/repo/b')
    expect(unique.textContent).not.toContain('/repo/docs')

    fireEvent.click(dupB)
    await waitFor(() => expect(host.connectCalls).toEqual([{ workspaceId: 'w-2', sessionId: 's-1' }]))
  })

  it('0.4+ 目标工作区默认环境主目录变化时，舞台自动重连干净空白会话', async () => {
    const host = makeFakeMoyuHost()
    attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: 'app', path: '/dir/a', defaultEnvironmentId: 'env-1' }])
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toEqual([{ workspaceId: 'w-1', sessionId: 's-1' }]))

    act(() => {
      host.workspaces.setEnvironments([{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/dir/b' }] }])
    })
    await waitFor(() => expect(host.connectCalls).toHaveLength(2))
    expect(host.sessions.releasedSessionIds).toContain('s-1')
  })

  it('目标工作区从枚举面消失：隐藏租约被释放（不留无主的宿主引用）', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    expect(host.sessions.releasedSessionIds).toEqual([])

    act(() => {
      host.workspaces.setItems([{ workspaceId: 'w-2', title: '工作区二' }])
    })
    await waitFor(() => expect(host.sessions.releasedSessionIds).toContain('s-1'))
  })

  it('目标工作区消失且已有草稿：释放租约但留下「打开宿主会话」的可恢复现场', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '写了一半的消息' } })
    await waitFor(() => expect(box.value).toBe('写了一半的消息'))

    act(() => {
      host.workspaces.setItems([{ workspaceId: 'w-2', title: '工作区二' }])
    })
    await waitFor(() => expect(host.sessions.releasedSessionIds).toContain('s-1'))
    // 不静默丢稿：失效提示 + 宿主会话入口都在场（草稿不在本地自建的发件队列里）。
    expect(screen.getByText(/目标工作区已失效/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '打开宿主会话' }))
    expect(host.openSessionCalls).toEqual(['s-1'])
  })

  it('附件入口失败要说话：宿主拒绝挂载时出失败提示', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    host.conversation.throwOnAddAttachments = true
    const fileInput = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (fileInput === null) throw new Error('missing file input')
    fireEvent.change(fileInput, { target: { files: [new File(['a'], 'a.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('附件上传失败'))
  })

  it('有草稿发送：递交后精确导航到同一会话并清空输入', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    expect(screen.queryByRole('button', { name: '打开宿主会话' })).toBeNull()
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '请帮我排查构建问题' } })
    fireEvent.click(screen.getByRole('button', { name: '在工作区启动新会话' }))
    await waitFor(() => expect(host.openSessionCalls).toEqual(['s-1']))
    expect(host.conversation.submits).toEqual([
      { sessionId: 's-1', draft: '请帮我排查构建问题', mode: 'queue', source: 'enter' },
    ])
    await waitFor(() => expect(box.value).toBe(''))
    expect(view.requestJump).not.toHaveBeenCalled()
  })

  it('空草稿按 Enter：既不提交也不翻章', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '在工作区启动新会话' })
    expect(send.disabled).toBe(true)
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(host.conversation.submits).toEqual([])
    expect(view.requestJump).not.toHaveBeenCalled()
  })

  it('＋ 菜单同时显示宿主命令、文件与小说专属动作', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    host.inputTriggers.seedMenu({
      open: false,
      hit: null,
      generation: 1,
      groups: [{ source: 'command', status: 'ready', items: [{ name: 'compact', label: '压缩' }] }],
      highlight: { source: 'command', index: 0 },
    })
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: '添加文件或调用指令' }))
    expect(screen.getByRole('menuitem', { name: /压缩/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: '文件' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /引用当前章节到输入框/ })).toBeTruthy()
  })

  it('文件选择注册附件并显示 tray，附件-only 可发送', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (input === null) throw new Error('missing file input')
    const file = new File(['a'], 'a.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy())
    const send = screen.getByRole<HTMLButtonElement>('button', { name: '在工作区启动新会话' })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    await waitFor(() => expect(host.openSessionCalls).toEqual(['s-1']))
  })

  it('粘贴与拖放文件走同一附件注册路径', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const box = screen.getByRole('textbox')
    const pasted = new File(['p'], 'pasted.txt', { type: 'text/plain' })
    fireEvent.paste(box, { clipboardData: { files: [pasted], types: ['Files'] } })
    await waitFor(() => expect(screen.getByText('pasted.txt')).toBeTruthy())
    const dropped = new File(['d'], 'dropped.txt', { type: 'text/plain' })
    fireEvent.drop(box, { dataTransfer: { files: [dropped], types: ['Files'] } })
    await waitFor(() => expect(screen.getByText('dropped.txt')).toBeTruthy())

    // 拖放绑在整卡上：卡留白 / 附件条同样是落点（不是只有 textarea 能收）
    const card = screen.getByRole('button', { name: '添加文件或调用指令' })
    const prevented = fireEvent.dragOver(card, { dataTransfer: { files: [], types: ['Files'] } })
    expect(prevented).toBe(false)
    const cardDropped = new File(['c'], 'card-dropped.txt', { type: 'text/plain' })
    fireEvent.drop(card, { dataTransfer: { files: [cardDropped], types: ['Files'] } })
    await waitFor(() => expect(screen.getByText('card-dropped.txt')).toBeTruthy())
    expect(host.conversation.createdDrafts).toHaveLength(3)
  })

  it('附件上传中禁用发送', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (input === null) throw new Error('missing file input')
    fireEvent.change(input, { target: { files: [new File(['a'], 'a.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy())
    const id = host.conversation.attachmentsOf('s-1')[0]?.id
    if (id === undefined) throw new Error('missing attachment id')
    host.conversation.setUploadStates({ [id]: { status: 'uploading', loaded: 1, total: 2 } })
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '在工作区启动新会话' }).disabled).toBe(true),
    )
  })

  it('正常就绪态不显示「打开宿主会话」；仅冲突态或发送已收但导航失败时才显示恢复入口', async () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    expect(screen.queryByRole('button', { name: '打开宿主会话' })).toBeNull()

    host.failNextOpenSession = new Error('nav failed')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello host' } })
    fireEvent.click(screen.getByRole('button', { name: '在工作区启动新会话' }))
    const recoverBtn = await screen.findByRole('button', { name: '打开宿主会话' })
    fireEvent.click(recoverBtn)
    expect(host.openSessionCalls).toEqual(['s-1', 's-1'])
    stop()
  })

  it('非空宿主草稿显示冲突与打开入口，不接管', async () => {
    const host = makeFakeMoyuHost()
    host.reuseSessionId = 's-existing'
    host.sessions.knownSessionIds.add('s-existing')
    host.conversation.seedDraft('s-existing', 'host draft')
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByText('宿主新会话已有草稿或附件，请先在宿主中处理')).toBeTruthy())
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').disabled).toBe(true)
    // 冲突现场同样锁定工作区选择：换工作区会把「打开宿主会话」的入口留在旧会话上。
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '工作区一' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '打开宿主会话' }))
    expect(host.openSessionCalls).toEqual(['s-existing'])
    stop()
  })

  it('有内容时锁定工作区选择，避免跨工作区丢附件', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep me' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '工作区一' }).disabled).toBe(true)
  })

  it('宿主必需服务退场时释放隐藏租约并禁用输入', async () => {
    const { host, stop } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    stop()
    host.port.sessions = undefined
    const stopDegraded = attachMoyuHost({ ...host.port, sessions: undefined })
    await waitFor(() => expect(host.sessions.releasedSessionIds).toContain('s-1'))
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').disabled).toBe(true)
    stopDegraded()
  })

  it('必需服务退场且已有草稿：留可恢复现场，不只留文本', async () => {
    const { host, stop } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '别丢我的稿' } })
    stop()
    const stopDegraded = attachMoyuHost({ ...host.port, sessions: undefined })
    try {
      await waitFor(() => expect(host.sessions.releasedSessionIds).toContain('s-1'))
      // 草稿仍在输入面，且给出「服务已退场、可打开宿主会话」的现场（不是静默丢稿）
      expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('别丢我的稿')
      expect(screen.getByText(/宿主会话服务已退场/)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: '打开宿主会话' }))
      expect(host.openSessionCalls).toEqual(['s-1'])
    } finally {
      stopDegraded()
    }
  })

  it('accepted 现场遇必需服务退场再回来：保留现场，重绑不许覆盖', async () => {
    const { host, stop } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    // 宿主收下消息但导航失败：accepted 现场只等用户点「打开宿主会话」。
    host.failNextOpenSession = new Error('导航失败')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '已经发出的消息' } })
    fireEvent.click(screen.getByRole('button', { name: '在工作区启动新会话' }))
    await screen.findByRole('button', { name: '打开宿主会话' })
    expect(host.connectCalls).toHaveLength(1)
    // 现场已交还宿主：工作区选择随之锁定，换工作区不会把它留在旧会话上。
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '工作区一' }).disabled).toBe(true)

    // 草稿面退场（租约必需面之一）：accepted 现场被保留，不是空终端。
    stop()
    let degraded: () => void = () => undefined
    act(() => {
      degraded = attachMoyuHost({ ...host.port, conversation: undefined })
    })
    await waitFor(() => expect(moyuDraftStore.get()).toMatchObject({ status: 'accepted', sessionId: 's-1' }))
    degraded()
    // 服务回来：bind effect 不许把刚留下的现场重绑成新会话。
    let restored: () => void = () => undefined
    act(() => {
      restored = attachMoyuHost(host.port)
    })
    await act(async () => {})
    expect(host.connectCalls).toHaveLength(1)
    expect(moyuDraftStore.get()).toMatchObject({ status: 'accepted', sessionId: 's-1' })
    expect(screen.getByRole('button', { name: '打开宿主会话' })).toBeTruthy()
    restored()
  })

  it('附件重试不可用时给提示，不静默无反应', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')
    if (input === null) throw new Error('missing file input')
    fireEvent.change(input, { target: { files: [new File(['a'], 'a.txt', { type: 'text/plain' })] } })
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy())
    const id = host.conversation.attachmentsOf('s-1')[0]?.id
    if (id === undefined) throw new Error('missing attachment id')
    host.conversation.setUploadStates({ [id]: { status: 'error', message: '网络中断' } })
    const retryBtn = await screen.findByRole('button', { name: '重试上传 a.txt' })
    host.conversation.retryFileUpload = () => {
      throw new Error('retry down')
    }
    fireEvent.click(retryBtn)
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('宿主附件重试服务不可用'))
  })

  function setupLaunchHost() {
    const host = makeFakeMoyuHost({ launchFaces: true })
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    return { host, stop }
  }

  it('三枚发射 chip 现身并显示宿主缺省：模式 / 访问模式 / 模型', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())
    expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('标准模式')
    expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }).textContent).toContain('工作区内修改')
    const modelBtn = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })
    expect(modelBtn.textContent).toContain('DeepSeek V4')
    expect(modelBtn.textContent).toContain('高')
    expect(modelBtn.textContent).not.toContain('·')
    expect(host.openSessionCalls).toEqual([])
  })

  it('选模式 / 访问模式 / 模型后发送：三项参数随发射送达，成功后回到宿主缺省', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /PTC 模式/ }))
    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /仅可查看/ }))
    fireEvent.click(screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek V4 Flash' }))

    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '按新参数跑' } })
    fireEvent.keyDown(box, { key: 'Enter' })

    await waitFor(() =>
      expect(host.conversation.submits).toEqual([
        { sessionId: 's-1', draft: '按新参数跑', mode: 'queue', source: 'enter' },
      ]),
    )
    expect(host.openSessionCalls).toEqual(['s-1'])
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'ptc' }])
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission read-only' }])
    expect(host.launch.modelSelectCalls).toEqual([{ sessionId: 's-1', provider: 'deepseek', model: 'v4-flash' }])

    // 发射即归宿主：下一次发射从缺省起步
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('标准模式'),
    )
    expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })).toBeTruthy()
  })

  it('本代宿主新增的「聊天模式」按宿主文案出现在模式菜单，选中后随发射送达', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }))
    const chatRow = screen.getByRole('menuitemradio', { name: /聊天模式/ })
    expect(chatRow.textContent).toContain('接近 DeepSeek 网页端的对话体验')
    fireEvent.click(chatRow)
    expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('聊天模式')

    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '聊两句' } })
    fireEvent.keyDown(box, { key: 'Enter' })

    await waitFor(() =>
      expect(host.conversation.submits).toEqual([
        { sessionId: 's-1', draft: '聊两句', mode: 'queue', source: 'enter' },
      ]),
    )
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'chat' }])
  })

  it('新版会话模式按可选名册展示，关闭代码工作视图仍可选智能体模式，提交沿用 ptc', async () => {
    const { host } = setupLaunchHost()
    host.sessions.setAgentPreset('s-1', 'standard')
    host.launch.presetRoster = {
      presets: [{ id: 'ptc' }, { id: 'chat' }, { id: 'standard', isDefault: true }],
      legacyIds: ['standard', 'cordis'],
      legacyEnabled: true,
      unavailable: { minimal: { id: 'minimal' }, cordis: { id: 'standard' } },
    }
    host.port.modeSettings = { developerTools: false }
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    const picker = await screen.findByRole('button', { name: '选择新任务使用的 Agent 预设' })
    expect(picker.textContent).toContain('传统模式')
    fireEvent.click(picker)
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(2)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /智能体模式/ }))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '继续这项任务' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'ptc' }]))
  })

  it('会话模式仅有当前一项时隐藏选择器，聊天开关热更后清除已撤下的显式选择', async () => {
    const { host } = setupLaunchHost()
    host.sessions.setAgentPreset('s-1', 'ptc')
    host.launch.presetRoster = {
      presets: [{ id: 'ptc', isDefault: true }, { id: 'chat' }],
      legacyEnabled: false,
      legacyIds: ['standard', 'cordis'],
    }
    const listeners = new Set<() => void>()
    let chatEnabled = true
    host.port.modeSettings = {
      get chatEnabled() {
        return chatEnabled
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    bindMoyuWorkspace('w-1')
    const view = setup({ prefs: { moyuReveal: 'instant' } })
    const label = { name: '选择新任务使用的 Agent 预设' }
    fireEvent.click(await screen.findByRole('button', label))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /聊天模式/ }))
    const toggle = () => {
      chatEnabled = !chatEnabled
      for (const listener of listeners) listener()
    }
    fireEvent.click(screen.getByRole('button', label))
    act(toggle)
    await waitFor(() => expect(screen.queryByRole('button', label)).toBeNull())
    act(toggle)
    expect((await screen.findByRole('button', label)).textContent).toContain('智能体模式')
    expect(screen.queryByRole('menuitemradio')).toBeNull()
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '跟随宿主缺省' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.conversation.submits).toHaveLength(1))
    expect(host.launch.presetSelectCalls).toEqual([])
    view.unmount()
    expect(listeners.size).toBe(0)
  })

  function setupSessionModes() {
    const { host } = setupLaunchHost()
    const listeners = new Set<() => void>()
    const settings = {
      chatEnabled: true,
      legacyEnabled: true,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    host.port.modeSettings = settings
    host.launch.presetRoster = {
      presets: [{ id: 'ptc', isDefault: true }, { id: 'chat' }, { id: 'standard' }],
      legacyIds: ['standard', 'cordis'],
      legacyEnabled: true,
      unavailable: { cordis: { id: 'standard' } },
    }
    host.workspaces.setItems([
      { workspaceId: 'w-1', title: '工作区一' },
      { workspaceId: 'w-2', title: '工作区二' },
    ])
    bindMoyuWorkspace('w-1')
    const notify = () => {
      for (const listener of listeners) listener()
    }
    const presets = host.port.agentPresets
    if (presets === undefined) throw new Error('缺少模式目录')
    return { host, presets, settings, notify, label: { name: '选择新任务使用的 Agent 预设' } }
  }

  it.each([
    ['chat', /聊天模式/],
    ['standard', /传统模式/],
  ] as const)('切换工作区时已写入 %s，关闭后发送前同步空白会话的实际模式', async (id, name) => {
    const { host, presets, settings, notify, label } = setupSessionModes()
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(await screen.findByRole('button', label))
    fireEvent.click(screen.getByRole('menuitemradio', { name }))
    fireEvent.click(screen.getByRole('button', { name: '工作区一' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '选择目标工作区「工作区二」' }))
    await waitFor(() => expect(host.connectCalls[1]).toMatchObject({ sessionId: 's-2', agentPreset: id }))
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox').disabled).toBe(false))
    if (id === 'chat') settings.chatEnabled = false
    else settings.legacyEnabled = false
    // 刷新尚未返回，不能再把已撤下的模式投给宿主。
    const gate = deferred<unknown>()
    presets.list = async () => ({ ok: true, value: await gate.promise })
    act(notify)
    expect(screen.getByRole('button', label).textContent).toContain('智能体模式')
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '按当前模式发出' } })
    vi.spyOn(presets, 'select').mockResolvedValueOnce({ ok: false, error: { message: '暂时无法切换' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('暂时无法切换'))
    expect(host.conversation.submits).toHaveLength(0)
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('按当前模式发出')
    await act(async () => gate.resolve(host.launch.presetRoster))
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.conversation.submits).toHaveLength(1))
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-2', preset: 'ptc' }])
  })

  it('刷新名册失败时保留上次的聊天选择，不能悄悄改用智能体模式', async () => {
    const { host, notify, label } = setupSessionModes()
    host.sessions.setAgentPreset('s-1', 'ptc')
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(await screen.findByRole('button', label))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /聊天模式/ }))
    host.launch.failPresetList = true
    await act(async () => notify())
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '仅聊天' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.conversation.submits).toHaveLength(1))
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'chat' }])
  })

  it('未记录模式时回显实际组合，切工作区后忽略旧响应，随后以会话投影为准', async () => {
    const { host, presets, label } = setupSessionModes()
    const previous = deferred<string>()
    presets.composed = async (id) => ({ ok: true, value: id === 's-1' ? await previous.promise : 'chat' })
    setup({ prefs: { moyuReveal: 'instant' } })
    await screen.findByRole('button', label)
    fireEvent.click(screen.getByRole('button', { name: '工作区一' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '选择目标工作区「工作区二」' }))
    await waitFor(() => expect(screen.getByRole('button', label).textContent).toContain('聊天模式'))
    await act(async () => previous.resolve('standard'))
    expect(screen.getByRole('button', label).textContent).toContain('聊天模式')
    act(() => host.sessions.setAgentPreset('s-2', 'ptc'))
    expect(screen.getByRole('button', label).textContent).toContain('智能体模式')
  })

  it('自定义宿主的聊天设置晚于名册就绪时立即采用新版可选集', async () => {
    const { host, label } = setupSessionModes()
    const listeners = new Set<(source: 'view') => void>()
    const settings = {
      chatEnabled: undefined as boolean | undefined,
      subscribe(listener: (source: 'view') => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    host.port.modeSettings = settings
    host.launch.presetRoster = { presets: [{ id: 'ptc', isDefault: true }, { id: 'chat' }] }
    host.sessions.setAgentPreset('s-1', 'ptc')
    setup({ prefs: { moyuReveal: 'instant' } })
    await screen.findByRole('button', label)
    settings.chatEnabled = false
    act(() => {
      for (const listener of listeners) listener('view')
    })
    expect(screen.queryByRole('button', label)).toBeNull()
  })

  it('临时缺少设置与权限目录不会抹掉明确选择的聊天、只读', async () => {
    const { host, settings, label } = setupSessionModes()
    host.sessions.setAgentPreset('s-1', 'ptc')
    host.sessions.setPermissionProjection('s-1', 'danger-full-access')
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(await screen.findByRole('button', label))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /聊天模式/ }))
    fireEvent.click(screen.getByRole('button', { name: /访问模式，当前/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /仅可查看/ }))
    host.launch.failPermissionCatalog = true
    await act(async () => patchMoyuHostPort({ modeSettings: undefined }))
    await act(async () => patchMoyuHostPort({ modeSettings: settings }))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '只读就好' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.conversation.submits).toHaveLength(1))
    expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'chat' }])
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission read-only' }])
  })

  it('关闭当前传统默认模式时等待新默认值，不能把名册第一项当成明确选择', async () => {
    const { host, presets, settings, notify, label } = setupSessionModes()
    host.launch.presetRoster = {
      presets: [{ id: 'ptc' }, { id: 'chat' }, { id: 'standard', isDefault: true }],
      legacyIds: ['standard'],
      legacyEnabled: true,
    }
    host.sessions.setAgentPreset('s-1', 'standard')
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(await screen.findByRole('button', label))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /传统模式/ }))
    const gate = deferred<unknown>()
    presets.list = async () => ({ ok: true, value: await gate.promise })
    settings.legacyEnabled = false
    act(notify)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '等待默认值' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await act(async () =>
      gate.resolve({ presets: [{ id: 'ptc' }, { id: 'chat', isDefault: true }], legacyEnabled: false }),
    )
    expect(host.conversation.submits).toHaveLength(0)
    expect(screen.getByRole('button', label).textContent).toContain('聊天模式')
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.launch.presetSelectCalls).toEqual([{ sessionId: 's-1', preset: 'chat' }]))
  })

  it('组合查询失败时不把已有会话标成默认聊天，刷新后回显未列入名册的模式 id', async () => {
    const { host, presets, label, notify } = setupSessionModes()
    host.launch.presetRoster = { presets: [{ id: 'chat', isDefault: true }, { id: 'ptc' }], legacyEnabled: false }
    presets.composed = async () => ({ ok: false, error: { message: '暂不可用' } })
    setup({ prefs: { moyuReveal: 'instant' } })
    const picker = await screen.findByRole('button', label)
    expect(picker.textContent).not.toContain('聊天模式')
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '确认后再发' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(screen.getByRole('status').textContent).toContain('无法确认会话模式')
    expect(host.conversation.submits).toHaveLength(0)
    presets.composed = async () => ({ ok: true, value: 'research' })
    await act(async () => notify())
    expect(picker.textContent).toContain('research')
  })

  it('复用隐藏模式的空白会话时回显实际模式，唯一可切换项仍可选且不把旧别名列入菜单', async () => {
    const { host, settings, label } = setupSessionModes()
    settings.chatEnabled = false
    settings.legacyEnabled = false
    host.launch.presetRoster = {
      presets: [{ id: 'ptc', isDefault: true }, { id: 'chat' }],
      legacyEnabled: false,
      unavailable: { cordis: { id: 'standard' } },
    }
    host.sessions.setAgentPreset('s-1', 'cordis')
    setup({ prefs: { moyuReveal: 'instant' } })
    const picker = await screen.findByRole('button', label)
    expect(picker.textContent).toContain('传统模式')
    fireEvent.click(picker)
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(1)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /智能体模式/ }))
    expect(screen.queryByRole('button', label)).toBeNull()
  })

  it('模式菜单跟宿主名册：滤掉 broken 行、开发者工具关闭时藏 PTC / 极简、无描述行给「暂无描述。」', async () => {
    const { host } = setupLaunchHost()
    host.launch.presetRoster = {
      presets: [
        { id: 'standard', isDefault: true },
        { id: 'chat' },
        { id: 'ptc' },
        { id: 'minimal' },
        { id: 'cordis', broken: 'plugin dsh-plugin-missing is missing' },
        { id: 'custom', name: '我的模式' },
      ],
    }
    host.port.modeSettings = { developerTools: false }
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }))
    expect(screen.queryByRole('menuitemradio', { name: /PTC 模式/ })).toBeNull()
    expect(screen.queryByRole('menuitemradio', { name: /极简模式/ })).toBeNull()
    expect(screen.queryByRole('menuitemradio', { name: /创造模式/ })).toBeNull()
    expect(screen.getByRole('menuitemradio', { name: /聊天模式/ })).toBeTruthy()
    expect(screen.getByRole('menuitemradio', { name: /我的模式/ }).textContent).toContain('暂无描述。')
  })

  it('名册里没有可选预设时模式 chip 退场（不画一个选不动的模式）', async () => {
    const { host } = setupLaunchHost()
    host.launch.presetRoster = {
      presets: [{ id: 'standard', isDefault: true, broken: 'composition failed' }],
    }
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox')).toBeTruthy())
    expect(screen.queryByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeNull()
  })

  it('缺省预设 broken 而其余可选时，chip 回退到第一个可选行（不显示选不动的缺省）', async () => {
    const { host } = setupLaunchHost()
    host.launch.presetRoster = {
      presets: [{ id: 'standard', isDefault: true, broken: 'composition failed' }, { id: 'chat' }],
    }
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())
    expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('聊天模式')
  })

  it('选中 PTC 后开发者工具关闭：chip 回退缺省，发射不再送达 PTC', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /PTC 模式/ }))
    expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('PTC 模式')

    host.port.modeSettings = { developerTools: false }
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '跑一趟' } })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }).textContent).toContain('标准模式'),
    )

    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() =>
      expect(host.conversation.submits).toEqual([
        { sessionId: 's-1', draft: '跑一趟', mode: 'queue', source: 'enter' },
      ]),
    )
    expect(host.launch.presetSelectCalls).toEqual([])
  })

  it('选中 PTC 后开发者工具关闭：切工作区绑定不再送达 PTC', async () => {
    const { host } = setupLaunchHost()
    host.workspaces.setItems([
      { workspaceId: 'w-1', title: '工作区一' },
      { workspaceId: 'w-2', title: '工作区二' },
    ])
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /PTC 模式/ }))
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))

    host.port.modeSettings = { developerTools: false }
    fireEvent.click(screen.getByRole('button', { name: '工作区一' }))
    fireEvent.click(screen.getByRole('menuitem', { name: '选择目标工作区「工作区二」' }))
    await waitFor(() => expect(host.connectCalls).toHaveLength(2))
    expect(host.connectCalls[1]).toMatchObject({ workspaceId: 'w-2' })
    expect(host.connectCalls[1]?.agentPreset).toBeUndefined()
  })

  it('宿主 /model popup 成功后清除旧 chip 覆盖，发送前不再覆盖宿主选择', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: /^当前模型：DeepSeek V4/ })).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /^当前模型：DeepSeek V4/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'DeepSeek V4 Flash' }))
    expect(screen.getByRole('button', { name: '当前模型：DeepSeek V4 Flash' })).toBeTruthy()

    host.commandUi.seedPopup({
      open: true,
      command: 'model',
      status: 'ready',
      options: [{ id: 'host-model', label: 'Host Model' }],
      search: '',
      searchLabels: null,
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    fireEvent.click(await screen.findByRole('button', { name: /Host Model/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })).toBeTruthy())
  })

  it('宿主命令 popup：输入框 ↑↓ 走本地显示行，回车把 baseIndex 交给宿主', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))
    host.commandUi.seedPopup({
      open: true,
      command: 'model',
      status: 'ready',
      options: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta' },
      ],
      search: '',
      searchLabels: null,
      active: 0,
      submitting: false,
      confirming: null,
      acknowledged: false,
      error: null,
    })
    // 等 popup 真正渲染并跑完复位/播种 effect，再按键盘（否则第一次按键会被迟到的复位吞掉）。
    expect(await screen.findByRole('dialog', { name: '添加' })).toBeTruthy()
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    box.focus()
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.commandUi.selectCalls).toEqual([1]))
  })

  it('模型菜单带推理等级：二层下钻选「低」后 chip 显示强度，发射带 reasoningEffort', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: /^当前模型：DeepSeek V4/ })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /^当前模型：DeepSeek V4/ }))
    fireEvent.click(screen.getByRole('menuitem', { name: /推理等级/ }))
    // 声明了缺省档的模型不再列 Default；「高」是当前生效档
    expect(screen.getByRole('menuitemradio', { name: '高' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('menuitemradio', { name: 'Default' })).toBeNull()
    fireEvent.click(screen.getByRole('menuitemradio', { name: '低' }))
    const updatedBtn = screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 低' })
    expect(updatedBtn.textContent).toContain('DeepSeek V4')
    expect(updatedBtn.textContent).toContain('低')

    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '换个强度跑' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() =>
      expect(host.launch.modelSelectCalls).toEqual([
        { sessionId: 's-1', provider: 'deepseek', model: 'v4', reasoningEffort: 'low' },
      ]),
    )
  })

  it.each(['custom', 'external'])('访问模式 %s 无法在插件内开启时仍可切换为只读', async (current) => {
    const { host } = setupLaunchHost()
    host.launch.permissionCatalog = {
      options: [
        { value: 'read-only', name: 'read-only' },
        { value: 'external', name: 'external', requiresConfirmation: true },
      ],
      defaultPreset: 'read-only',
    }
    host.sessions.setPermissionProjection('s-1', current)
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    const picker = await screen.findByRole('button', { name: /访问模式，当前/ })
    expect(picker.textContent).not.toContain('仅可查看')
    fireEvent.click(picker)
    expect(screen.getByRole<HTMLButtonElement>('menuitemradio', { name: /external/i }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /仅可查看/ }))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '只读' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() =>
      expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission read-only' }]),
    )
  })

  it('只读目录退场时拒绝沿用原有完全权限，恢复后能用原稿重试', async () => {
    const { host } = setupLaunchHost()
    host.sessions.setPermissionProjection('s-1', 'danger-full-access')
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    fireEvent.click(await screen.findByRole('button', { name: /访问模式，当前/ }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /仅可查看/ }))
    await act(async () => patchMoyuHostPort({ permissionPresets: undefined }))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '保留原稿' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(screen.getByRole('status').textContent).toContain('访问模式暂不可用')
    expect(host.conversation.submits).toHaveLength(0)
    await act(async () => patchMoyuHostPort({ permissionPresets: host.port.permissionPresets }))
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.conversation.submits[0]?.draft).toBe('保留原稿'))
    expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission read-only' }])
  })

  it('新版自动模式须确认风险，取消不改变访问模式，确认后只提交 auto', async () => {
    const { host } = setupLaunchHost()
    host.launch.permissionCatalog = {
      options: [
        { value: 'workspace-write', name: 'workspace-write' },
        { value: 'auto', name: 'auto', requiresConfirmation: true },
        { value: 'unrecognized', name: 'external', requiresConfirmation: true },
      ],
      defaultPreset: 'workspace-write',
    }
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    const picker = await screen.findByRole('button', { name: '访问模式，当前：工作区内修改' })
    fireEvent.click(picker)
    expect(screen.getByRole<HTMLButtonElement>('menuitemradio', { name: /external/i }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /自动/ }))
    const dialog = within(screen.getByRole('dialog', { name: /自动模式/ }))
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: '启用自动模式' }).disabled).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: '取消' }))
    expect(host.sessions.commandCalls).toEqual([])
    fireEvent.click(picker)
    fireEvent.click(screen.getByRole('menuitemradio', { name: /自动/ }))
    fireEvent.click(within(screen.getByRole('dialog', { name: /自动模式/ })).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '启用自动模式' }))
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: '试用自动模式' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission auto' }]))
  })

  it('危险访问模式先弹确认并要求勾选风险知悉：取消不落选择，勾选确认后才随发射送达', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /完全权限/ }))
    expect(screen.getByRole('dialog', { name: '确认启用完全权限？' })).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '启用完全权限' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '确认启用完全权限？' })).toBeNull()
    expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: /完全权限/ }))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '启用完全权限' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: '我已了解风险，并愿意继续' }))
    const enableBtn = screen.getByRole<HTMLButtonElement>('button', { name: '启用完全权限' })
    expect(enableBtn.disabled).toBe(false)
    fireEvent.click(enableBtn)
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    fireEvent.change(box, { target: { value: '放开跑' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() =>
      expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/permission danger-full-access' }]),
    )
  })

  it('输入框键盘仲裁转发与焦点保持、计划模式 chip 与激活命令 token 正常工作', async () => {
    const { host } = setupLaunchHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    await waitFor(() => expect(host.connectCalls).toHaveLength(1))

    // 1) 从 + 选模型指令：+ 菜单应关闭但后续弹出的宿主 popup 保持打开
    host.inputTriggers.seedMenu({
      open: false,
      hit: null,
      generation: 1,
      groups: [{ source: 'command', status: 'ready', items: [{ name: 'model', label: '模型', section: '指令' }] }],
      highlight: { source: 'command', index: 0 },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加文件或调用指令' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /模型/ }))
    expect(host.inputTriggers.picks).toEqual([{ source: 'command', index: 0 }])
    expect(screen.queryByRole('menuitem', { name: '文件' })).toBeNull()

    // 2) 输入框按键转发给 commandController（不抢焦点）
    host.inputTriggers.seedMenu({
      open: true,
      hit: null,
      generation: 2,
      groups: [{ source: 'command', status: 'ready', items: [{ name: 'goal', label: '目标' }] }],
      highlight: { source: 'command', index: 0 },
    })
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    box.focus()
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'Tab' })
    fireEvent.keyDown(box, { key: 'Tab', shiftKey: true })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(host.inputTriggers.arbitrateCalls.map((c) => c.key)).toEqual(['down', 'tab', 'tabBack', 'enter', 'escape'])
    expect(document.activeElement).toBe(box)

    // 3) 计划模式 chip 现身并支持点选 /plan off 退出
    host.sessions.setPlanActive('s-1', true)
    const planChip = await screen.findByRole('button', { name: '退出计划模式' })
    expect(planChip.textContent).toContain('计划')
    fireEvent.click(planChip)
    await waitFor(() => expect(host.sessions.commandCalls).toEqual([{ sessionId: 's-1', line: '/plan off' }]))
    expect(screen.queryByRole('button', { name: '退出计划模式' })).toBeNull()

    // 4) 激活命令＝文本里的一枚 token（宿主 CommandChip 口径）：参数空着时带提示、没有 ✕
    host.conversation.setClaim('s-1', { name: 'goal', token: '/goal ', hint: '描述目标', attachments: true }, '/goal ')
    expect(await screen.findByText('描述目标')).toBeTruthy()
    expect(box.value).toBe('/goal ')
    expect(screen.queryByRole('button', { name: '取消指令' })).toBeNull()
    fireEvent.change(box, { target: { value: '/goal 修输入框' } })
    expect(box.value).toBe('/goal 修输入框')
    expect(screen.queryByText('描述目标')).toBeNull()
  })

  it('草稿中的命令与路径独立显示，输入框保留用户的原始文本', async () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    host.conversation.setLexicon(
      new Map([
        ['/', ['plan']],
        ['@', []],
      ]),
    )
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    await waitFor(() => expect(box.disabled).toBe(false))
    fireEvent.change(box, { target: { value: '看 /plan 和 @notes/a.md 这段' } })
    expect(await screen.findByText('/plan')).toBeTruthy()
    expect(screen.getByText('@notes/a.md')).toBeTruthy()
    expect(box.value).toBe('看 /plan 和 @notes/a.md 这段')
  })

  it('三份目录缺席＝三枚 chip 隐藏，工作区行与输入卡照常', () => {
    const { host } = setupHost()
    bindMoyuWorkspace('w-1')
    setup({ prefs: { moyuReveal: 'instant' } })
    expect(screen.getByRole('button', { name: '工作区一' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^访问模式/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^当前模型|^请选择模型/ })).toBeNull()
    expect(host.openSessionCalls).toEqual([])
  })

  it('冷启动 apply 时端口为空：舞台挂载重取端口后，工作区行与三枚 chip 随后出现', async () => {
    const late = makeFakeMoyuHost({ launchFaces: true })
    late.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    const stop = attachMoyuHost({}, () => late.port)
    try {
      setup({ prefs: { moyuReveal: 'instant' } })
      expect(await screen.findByRole('button', { name: '选择工作区' })).toBeTruthy()
      await waitFor(() => expect(screen.getByRole('button', { name: '选择新任务使用的 Agent 预设' })).toBeTruthy())
      expect(screen.getByRole('button', { name: '访问模式，当前：工作区内修改' })).toBeTruthy()
      expect(screen.getByRole('button', { name: '当前模型：DeepSeek V4，推理等级 高' })).toBeTruthy()
    } finally {
      stop()
    }
  })
})
