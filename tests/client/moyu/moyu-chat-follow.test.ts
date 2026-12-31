// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PREFS } from '../../../packages/client/src/app/store.js'
import {
  MoyuChatDomain,
  type MoyuChatDomainInput,
  moyuListenFollowOwns,
} from '../../../packages/client/src/moyu/chat-follow.js'
import { EMPTY_PROJECTION } from '../../../packages/client/src/moyu/views/moyu-stage-projection.js'
import { MoyuStageShell } from '../../../packages/client/src/moyu/views/stage-shell.js'
import { MOYU_TICK_CHARS, MOYU_TICK_MS } from '../../../packages/client/src/moyu/stream.js'
import type { ListenScope } from '../../../packages/client/src/tts/listen-scope.js'

const listen = (over: Partial<ListenScope> = {}): ListenScope => ({
  showing: false,
  active: false,
  busy: false,
  chapterIndex: 0,
  paragraphIndex: 0,
  ...over,
})

function chatInput(): MoyuChatDomainInput {
  const shell = new MoyuStageShell(undefined)
  let yielded = false
  return {
    bookKey: 'k1',
    session: { requestJump: () => {}, waitingForShelf: false, pageTargetPlaced: () => {} },
    pageTarget: null,
    currentChapter: 1,
    toc: null,
    currentContent: null,
    currentLoadError: null,
    currentProjection: EMPTY_PROJECTION,
    turns: [],
    prefs: { ...DEFAULT_PREFS, moyuReveal: 'stream' },
    listen: listen({ showing: true, chapterIndex: 1 }),
    follow: {
      get yielded() {
        return yielded
      },
      takeOver: () => {
        yielded = true
      },
      resume: () => {
        yielded = false
      },
    },
    revealMemory: { chapters: new Set(), seconds: new Map() },
    totalChars: 0,
    treeRef: { current: null },
    listenSettingsBtnRef: { current: null },
    onClose: () => {},
    shell,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('MoyuChatDomain：听书跟段所有权判据', () => {
  it('本书在听 ∧ 舞台就在播放章 ∧ 读者没让位 才跟随', () => {
    expect(moyuListenFollowOwns(listen({ showing: true, chapterIndex: 1 }), 1, false)).toBe(true)
    expect(moyuListenFollowOwns(listen({ showing: false, chapterIndex: 1 }), 1, false)).toBe(false)
    expect(moyuListenFollowOwns(listen({ showing: true, chapterIndex: 2 }), 1, false)).toBe(false)
    expect(moyuListenFollowOwns(listen({ showing: true, chapterIndex: 1 }), 1, true)).toBe(false)
  })

  it('运行时从最新输入 / 让位状态实时求值，不缓存渲染期快照', () => {
    const input = chatInput()
    const domain = new MoyuChatDomain(input)
    expect(domain.listenFollowOwns).toBe(true)
    input.follow.takeOver()
    expect(domain.listenFollowOwns).toBe(false)
    domain.dispose()
  })

  it('跨章定位的下一帧仍看得到正在念的段，不被章首落位覆盖', () => {
    vi.useFakeTimers()
    const input = chatInput()
    input.listen.paragraphIndex = 4
    const domain = new MoyuChatDomain(input)
    const node = document.createElement('div')
    const turn = document.createElement('article')
    turn.dataset.turnIndex = '1'
    const live = document.createElement('p')
    live.dataset.pidx = '4'
    live.setAttribute('aria-current', 'true')
    turn.append(live)
    node.append(turn)
    Object.defineProperties(node, { scrollHeight: { value: 3000 }, clientHeight: { value: 600 } })
    turn.getBoundingClientRect = () => new DOMRect(0, -node.scrollTop, 400, 2600)
    live.getBoundingClientRect = () => new DOMRect(0, 1900 - node.scrollTop, 400, 40)
    domain.conversationRef.current = node
    domain.markPendingScrollTurn(1)
    domain.schedulePendingTurnFrame()
    domain.applyListenFollow()
    expect(live.getBoundingClientRect().bottom).toBeLessThanOrEqual(node.clientHeight)
    vi.advanceTimersByTime(32)
    expect(live.getBoundingClientRect().bottom).toBeLessThanOrEqual(node.clientHeight)
    expect(live.getBoundingClientRect().top).toBeGreaterThanOrEqual(0)
    domain.dispose()
  })

  it('播放跟段时不抢滚动，读者接管后只在贴底时跟随增长的正文', () => {
    const input = chatInput()
    const domain = new MoyuChatDomain(input)
    const node = document.createElement('div')
    let height = 1000
    Object.defineProperties(node, { scrollHeight: { get: () => height }, clientHeight: { value: 300 } })
    domain.conversationRef.current = node
    domain.onBodyGrowth()
    expect(node.scrollTop).toBe(0)
    expect(domain.state.showToBottom).toBe(false)
    input.follow.takeOver()
    node.scrollTop = 200
    domain.onConversationScroll()
    domain.onBodyGrowth()
    expect(node.scrollTop).toBe(200)
    expect(domain.state.showToBottom).toBe(true)
    node.scrollTop = 700
    domain.onConversationScroll()
    height += 100
    domain.onBodyGrowth()
    expect(node.scrollTop).toBeGreaterThan(700)
    expect(domain.state.showToBottom).toBe(false)
    domain.dispose()
  })
})

describe('MoyuChatDomain：揭示进度', () => {
  it('流完一章后记住耗时，回看不再起播', () => {
    vi.useFakeTimers()
    const input = chatInput()
    input.totalChars = 30 * MOYU_TICK_CHARS
    const domain = new MoyuChatDomain(input)
    domain.syncReveal()
    vi.advanceTimersByTime(MOYU_TICK_MS)
    expect(domain.state).toMatchObject({ streaming: true, revealed: MOYU_TICK_CHARS })
    vi.advanceTimersByTime(29 * MOYU_TICK_MS)
    const elapsed = domain.state.elapsed
    expect(elapsed).toBeGreaterThan(0)
    expect(domain.state).toMatchObject({ streaming: false, revealed: input.totalChars })
    domain.dispose()
    const reopened = new MoyuChatDomain(input)
    reopened.syncReveal()
    expect(reopened.state).toMatchObject({ streaming: false, revealed: input.totalChars, elapsed })
    reopened.dispose()
  })

  it.each([
    { ticks: 5, complete: false },
    { ticks: 20, complete: true },
  ])('旧章已揭示 $ticks 拍后切到短章，新章单独从零开始记账', ({ ticks, complete }) => {
    vi.useFakeTimers()
    const input = { ...chatInput(), totalChars: 20 * MOYU_TICK_CHARS }
    const chat = new MoyuChatDomain(input)
    chat.syncReveal()
    vi.advanceTimersByTime(ticks * MOYU_TICK_MS)
    expect(chat.state.revealed).toBeGreaterThan(1)
    expect(input.revealMemory.chapters.has(1)).toBe(complete)
    chat.bind({ ...input, currentChapter: 2, totalChars: 1 })
    chat.syncReveal()
    expect(chat.state).toMatchObject({ streaming: true, revealed: 0 })
    expect(input.revealMemory.chapters.has(2)).toBe(false)
    vi.advanceTimersByTime(MOYU_TICK_MS)
    expect(chat.state).toMatchObject({ streaming: false, revealed: 1 })
    expect(input.revealMemory.chapters.has(2)).toBe(true)
    expect(input.revealMemory.chapters.has(1)).toBe(complete)
    chat.dispose()
  })

  it('空章、切走的半章和卸载时未完成的章均不写成已读', () => {
    vi.useFakeTimers()
    const input = chatInput()
    const domain = new MoyuChatDomain(input)
    domain.syncReveal()
    const loaded = { ...input, totalChars: 3 * MOYU_TICK_CHARS }
    domain.bind(loaded)
    domain.syncReveal()
    vi.advanceTimersByTime(MOYU_TICK_MS)
    expect(domain.state.streaming).toBe(true)
    domain.bind({ ...loaded, currentChapter: 2 })
    domain.syncReveal()
    expect(domain.state.revealed).toBe(0)
    vi.advanceTimersByTime(MOYU_TICK_MS)
    domain.dispose()
    vi.advanceTimersByTime(5000)
    expect(domain.state.revealed).toBe(MOYU_TICK_CHARS)
    expect(input.revealMemory.chapters.size).toBe(0)
  })
})
