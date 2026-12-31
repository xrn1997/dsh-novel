import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import type { ChapterContent, ChapterEntry } from '@dsh-novel/shared/wire.js'
import { skipKey } from '../app/util.js'
import { useIsomorphicLayoutEffect } from '../app/use-isomorphic-layout-effect.js'
import type { Prefs } from '../app/store.js'
import type { ReadingPosition } from '../reader/reading-probe.js'
import type { JumpTarget, ReaderSessionState } from '../reader/reader-session.js'
import type { ListenScope } from '../tts/listen-scope.js'
import type { ReaderFollowSurface } from '../tts/follow-controller.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import {
  isNarrowMoyuStageOf,
  moyuAnchorElement,
  moyuComposerInsetOf,
  moyuFollowScrollTopOf,
  moyuReadingPositionAt,
  narrowBasisWidthOf,
} from './geometry.js'
import { isPinnedToTail, MOYU_TICK_CHARS, MOYU_TICK_MS } from './stream.js'
import { isMoyuRevealed, markMoyuRevealed, moyuRevealSecondsOf } from './reveal.js'
import type { MoyuRevealMemory } from './reveal.js'
import { isAtMoyuChapterTail } from './stage-chrome.js'
import type { MoyuTurnProjection } from './views/MoyuBody.js'
import type { MoyuStageShell } from './views/stage-shell.js'
import type { MoyuStageProps } from './views/MoyuStage.js'

export interface MoyuChatState {
  revealed: number
  streaming: boolean
  elapsed: number
  showToBottom: boolean
  readingPos: ReadingPosition | null
  chapterTail: { chapter: number; tail: boolean }
}

const initialChatState = (): MoyuChatState => ({
  revealed: 0,
  streaming: false,
  elapsed: 0,
  showToBottom: false,
  readingPos: null,
  chapterTail: { chapter: -1, tail: false },
})

export interface MoyuChatDomainInput {
  bookKey: string
  session: MoyuStageProps['session']
  pageTarget: JumpTarget | null
  currentChapter: number
  toc: ChapterEntry[] | null
  currentContent: ChapterContent | null
  currentLoadError: ReaderSessionState['error']
  currentProjection: MoyuTurnProjection
  turns: number[]
  prefs: Prefs
  listen: ListenScope
  follow: ReaderFollowSurface
  revealMemory: MoyuRevealMemory
  totalChars: number
  treeRef: RefObject<HTMLDivElement | null>
  listenSettingsBtnRef: RefObject<HTMLButtonElement | null>
  probePositionRef?: RefObject<(() => ReadingPosition | null) | null>
  onClose: () => void
  shell: MoyuStageShell
}

/** 听书跟段所有权判据（一条）：本书在听 ∧ 舞台就在播放章 ∧ 读者没让位。 */
export function moyuListenFollowOwns(listen: ListenScope, currentChapter: number, yielded: boolean): boolean {
  return listen.showing && listen.chapterIndex === currentChapter && !yielded
}

const LIVE_PARAGRAPH = '[data-pidx][aria-current="true"]'
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'])
const COMPOSER_SEAT = '[data-novel-moyu-seat]'
const KEYBOARD_CONTROL_SELECTOR = 'input, textarea, select, button, a[href], [role="button"], [role="link"]'

function controlOwnsKey(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target.closest('input,textarea,button,select,a[href],[role="separator"],[role="button"]') !== null)
  )
}

function bodyGestureOf(conversation: HTMLElement, target: EventTarget | null, controlSelector: string | null): boolean {
  if (!(target instanceof Node) || !conversation.contains(target)) return false
  const element = target instanceof Element ? target : target.parentElement
  if (element === null) return false
  if (element.closest(COMPOSER_SEAT) !== null) return false
  if (controlSelector !== null && element.closest(controlSelector) !== null) return false
  if (controlSelector !== null && element instanceof HTMLElement && element.isContentEditable) return false
  return true
}

/**
 * 流式对话与跟读模块：吸底滚动、揭示推进、阅读位置采样与听书跟段共用一个运行时。
 * 可变的跟随 / 揭示 / 采样 ref 全部收进实例私有字段，不再跨 Hook 传递。
 */
export class MoyuChatDomain {
  readonly store: Store<MoyuChatState>
  readonly conversationRef: RefObject<HTMLDivElement | null>
  private input: MoyuChatDomainInput
  private followTail: boolean
  private pendingScrollTurn: number | null = null
  private consumedTarget: JumpTarget | null = null
  private readingRaf: number | null = null
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private elapsedTimer: ReturnType<typeof setInterval> | null = null
  private streamStart = Date.now()
  private streamingChapter: number | null = null

  constructor(input: MoyuChatDomainInput) {
    this.input = input
    this.store = createStore<MoyuChatState>(initialChatState())
    this.conversationRef = { current: null }
    this.followTail = input.prefs.moyuReveal === 'stream'
  }

  get state(): MoyuChatState {
    return this.store.get()
  }

  get listenFollowOwns(): boolean {
    const { listen, currentChapter, follow } = this.input
    return moyuListenFollowOwns(listen, currentChapter, follow.yielded)
  }

  bind(input: MoyuChatDomainInput): void {
    this.input = input
  }

  private patch(patch: Partial<MoyuChatState>): void {
    this.store.set(patch)
  }

  private patchReveal(patch: Partial<Pick<MoyuChatState, 'revealed' | 'streaming' | 'elapsed'>>): void {
    const prev = this.store.get()
    const next = { ...prev, ...patch }
    if (prev.revealed === next.revealed && prev.streaming === next.streaming && prev.elapsed === next.elapsed) return
    if (prev.streaming !== next.streaming) this.input.shell.setStreaming(next.streaming)
    this.store.set(next)
  }

  /* ── 揭示推进 ─────────────────────────────────────────────────────────── */

  private stopRevealTimers(): void {
    if (this.tickTimer !== null) clearInterval(this.tickTimer)
    if (this.elapsedTimer !== null) clearInterval(this.elapsedTimer)
    this.tickTimer = null
    this.elapsedTimer = null
  }

  private settleReveal(): void {
    const state = this.store.get()
    const { currentChapter, totalChars, revealMemory } = this.input
    if (state.streaming) return
    if (state.revealed < totalChars) return
    if (totalChars === 0) return
    if (this.streamingChapter !== currentChapter) return
    if (isMoyuRevealed(revealMemory, currentChapter)) return
    const seconds = Math.max(1, Math.round((Date.now() - this.streamStart) / 1000))
    markMoyuRevealed(revealMemory, currentChapter, seconds)
    this.streamingChapter = null
    const elapsed = state.elapsed > 0 ? state.elapsed : seconds
    this.patchReveal({ elapsed })
  }

  private startRevealTimers(totalChars: number, chapter: number): void {
    this.stopRevealTimers()
    this.streamingChapter = chapter
    let shown = 0
    this.tickTimer = setInterval(() => {
      shown = Math.min(totalChars, shown + MOYU_TICK_CHARS)
      const streaming = shown < totalChars
      this.patchReveal({ revealed: shown, streaming })
      if (!streaming) {
        this.stopRevealTimers()
        this.settleReveal()
      }
    }, MOYU_TICK_MS)
    this.elapsedTimer = setInterval(() => {
      const seconds = Math.max(1, Math.floor((Date.now() - this.streamStart) / 1000))
      this.patchReveal({ elapsed: seconds })
    }, 500)
  }

  /** 章切换 / 揭示偏好切换时的揭示同步。 */
  syncReveal(): void {
    const { currentChapter, totalChars, revealMemory, prefs } = this.input
    this.streamStart = Date.now()
    if (this.streamingChapter !== currentChapter) this.streamingChapter = null
    if (isMoyuRevealed(revealMemory, currentChapter) || prefs.moyuReveal === 'instant') {
      this.stopRevealTimers()
      this.patchReveal({
        elapsed: moyuRevealSecondsOf(revealMemory, currentChapter) ?? 0,
        revealed: totalChars,
        streaming: false,
      })
      if (totalChars > 0) {
        this.streamingChapter = currentChapter
        this.settleReveal()
      }
      return
    }
    this.patchReveal({ elapsed: 0, revealed: 0, streaming: totalChars > 0 })
    if (totalChars > 0) this.startRevealTimers(totalChars, currentChapter)
    else this.stopRevealTimers()
  }

  completeReveal = (): void => {
    const { totalChars, currentChapter, revealMemory } = this.input
    const seconds = Math.max(1, Math.round((Date.now() - this.streamStart) / 1000))
    this.stopRevealTimers()
    this.patchReveal({ revealed: totalChars, streaming: false, elapsed: seconds })
    markMoyuRevealed(revealMemory, currentChapter, seconds)
  }

  /* ── 阅读采样 ─────────────────────────────────────────────────────────── */

  measureReadingPosition = (): ReadingPosition | null => {
    const scroller = this.conversationRef.current
    if (scroller === null) return null
    return moyuReadingPositionAt(
      [...scroller.querySelectorAll<HTMLElement>('[data-pidx]')],
      scroller.getBoundingClientRect().top,
      this.input.currentChapter,
    )
  }

  private setReadingPos(next: ReadingPosition | null): void {
    const prev = this.store.get().readingPos
    if (prev?.chapterIndex === next?.chapterIndex && prev?.paragraphIndex === next?.paragraphIndex) return
    this.patch({ readingPos: next })
  }

  private setChapterTail(chapter: number, tail: boolean): void {
    const prev = this.store.get().chapterTail
    if (prev.chapter === chapter && prev.tail === tail) return
    this.patch({ chapterTail: { chapter, tail } })
  }

  sampleReadingPosition = (): void => {
    if (this.readingRaf !== null) return
    this.readingRaf = window.requestAnimationFrame(() => {
      this.readingRaf = null
      const next = this.measureReadingPosition()
      this.setReadingPos(next)
      const scroller = this.conversationRef.current
      const tail = scroller !== null && isAtMoyuChapterTail(scroller)
      this.setChapterTail(this.input.currentChapter, tail)
    })
  }

  syncReadingSampleForChapter = (activeTab: 'chat' | 'trajectory'): void => {
    if (this.readingRaf !== null) {
      window.cancelAnimationFrame(this.readingRaf)
      this.readingRaf = null
    }
    const { currentContent, currentChapter } = this.input
    if (currentContent === null) {
      this.setReadingPos(null)
      this.setChapterTail(currentChapter, false)
      return
    }
    if (activeTab !== 'chat') return
    this.setReadingPos(this.measureReadingPosition())
    const scroller = this.conversationRef.current
    const tail = scroller !== null && isAtMoyuChapterTail(scroller)
    this.setChapterTail(currentChapter, tail)
  }

  /* ── 跟随滚动 / 跳章 ───────────────────────────────────────────────────── */

  private setShowToBottom(value: boolean): void {
    if (this.store.get().showToBottom === value) return
    this.patch({ showToBottom: value })
  }

  onConversationScroll = (): void => {
    const node = this.conversationRef.current
    if (node === null) return
    const pinned = isPinnedToTail(node)
    this.followTail = pinned
    this.setShowToBottom(this.listenFollowOwns ? false : !pinned)
    this.sampleReadingPosition()
  }

  scrollToBottom = (): void => {
    const node = this.conversationRef.current
    if (node === null) return
    this.followTail = true
    node.scrollTop = node.scrollHeight
    this.setShowToBottom(false)
    this.sampleReadingPosition()
  }

  locateLiveParagraph = (): void => {
    this.input.follow.resume()
    const { listen, currentChapter } = this.input
    if (listen.showing && listen.chapterIndex !== currentChapter) {
      this.pendingScrollTurn = listen.chapterIndex
      this.jump(listen.chapterIndex, true, false)
      return
    }
    this.placeLiveParagraph()
  }

  jump = (index: number, allowCurrent = false, userIntent = true): boolean => {
    const { toc, currentChapter, session } = this.input
    if (toc === null || index < 0 || index >= toc.length || (!allowCurrent && index === currentChapter)) return false
    if (userIntent) this.input.follow.takeOver()
    this.pendingScrollTurn = index
    session.requestJump(index)
    this.input.shell.selectViewTab('chat')
    return true
  }

  jumpFromTree = (index: number): void => {
    if (!this.jump(index)) return
    const narrow = isNarrowMoyuStageOf(narrowBasisWidthOf(this.input.shell.state.stageRect?.width ?? null))
    if (narrow) this.input.shell.closeDock()
  }

  openInReader = (index: number): void => {
    if (this.jump(index, true)) this.input.onClose()
  }

  focusListenSettings = (): void => {
    this.input.listenSettingsBtnRef.current?.focus()
  }

  markPendingScrollTurn(index: number): void {
    this.pendingScrollTurn = index
  }

  /* ── 听书跟读 / 跟段 ───────────────────────────────────────────────────── */

  applyListenFollow = (): void => {
    if (this.listenFollowOwns) this.placeLiveParagraph()
  }

  private placeLiveParagraph(): boolean {
    const node = this.conversationRef.current
    if (node === null || node.clientHeight <= 0 || node.scrollHeight <= 0) return false
    const live = node.querySelector<HTMLElement>(LIVE_PARAGRAPH)
    if (live === null) return false
    const rect = live.getBoundingClientRect()
    const top = rect.top - node.getBoundingClientRect().top
    const next = moyuFollowScrollTopOf({
      scrollTop: node.scrollTop,
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
      top,
      height: rect.height,
      bottomInset: moyuComposerInsetOf(node),
    })
    if (next !== null && next !== node.scrollTop) node.scrollTop = next
    return true
  }

  onBodyGrowth = (): void => {
    const node = this.conversationRef.current
    if (node === null) return
    const owns = this.listenFollowOwns
    if (this.followTail && !owns) {
      node.scrollTop = node.scrollHeight
      this.setShowToBottom(false)
      return
    }
    this.setShowToBottom(owns ? false : !isPinnedToTail(node))
  }

  placePageTarget = (activeTab: 'chat' | 'trajectory'): void => {
    const { pageTarget, currentChapter, currentContent, session } = this.input
    if (!pageTarget || pageTarget.index !== currentChapter || !currentContent || this.consumedTarget === pageTarget)
      return
    this.pendingScrollTurn = null
    this.followTail = false
    const state = this.store.get()
    if (state.streaming || state.revealed < this.input.currentProjection.total) {
      this.completeReveal()
      return
    }
    const container = this.conversationRef.current
    if (!container || activeTab !== 'chat') return
    const turn = container.querySelector<HTMLElement>(`[data-turn-index="${currentChapter}"]`)
    if (turn === null) return
    const target = moyuAnchorElement(turn, currentContent, pageTarget.anchorId)
    this.consumedTarget = pageTarget
    container.scrollTop = Math.ceil(
      container.scrollTop + target.getBoundingClientRect().top - container.getBoundingClientRect().top,
    )
    this.setShowToBottom(!isPinnedToTail(container))
    this.sampleReadingPosition()
    session.pageTargetPlaced(pageTarget)
  }

  schedulePendingTurnFrame = (): (() => void) | null => {
    const target = this.pendingScrollTurn
    if (target === null) return null
    let cancelled = false
    const frame = window.requestAnimationFrame(() => {
      if (cancelled || this.pendingScrollTurn !== target) return
      this.pendingScrollTurn = null
      const container = this.conversationRef.current
      const node = container?.querySelector<HTMLElement>(`[data-turn-index="${target}"]`) ?? null
      if (container !== null && node !== null) {
        // 已加载的长章会在此帧前完成跟段，旧的章首落位不能把播放段再滚出屏幕。
        if (target === this.input.currentChapter && this.listenFollowOwns && this.placeLiveParagraph()) {
          this.setShowToBottom(false)
          this.sampleReadingPosition()
          return
        }
        if (this.input.shell.current().streaming) {
          // 流式揭示：这一轮从空开始长，贴底即从章首起跟读（新行出现在底部，不用手拉）
          this.followTail = true
          container.scrollTop = container.scrollHeight
        } else {
          // 即时直出：落在这一轮的开头读起，跟读关闭（离尾就浮出「回到底部」）
          this.followTail = false
          const top = node.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
          container.scrollTop = top
        }
        this.setShowToBottom(!isPinnedToTail(container))
        this.sampleReadingPosition()
      }
    })
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }

  scheduleTreeScrollFrame = (dockOpen: boolean, activeDockTab: string): (() => void) | null => {
    if (!dockOpen || activeDockTab !== 'files') return null
    const frame = window.requestAnimationFrame(() => {
      const tree = this.input.treeRef.current
      const row = tree?.querySelector<HTMLElement>(`[data-chapter-file="${this.input.currentChapter}"]`)
      if (tree !== null && row !== null && row !== undefined) {
        const top = row.getBoundingClientRect().top - tree.getBoundingClientRect().top + tree.scrollTop
        tree.scrollTop = Math.max(0, top - tree.clientHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }

  visitChapter = (): void => {
    const { bookKey, currentChapter, toc, currentContent, currentLoadError } = this.input
    const ready = toc !== null && (currentContent !== null || currentLoadError !== null)
    this.input.shell.visitChapter(bookKey, currentChapter, ready)
  }

  dispose(): void {
    this.stopRevealTimers()
    if (this.readingRaf !== null) window.cancelAnimationFrame(this.readingRaf)
    this.readingRaf = null
  }
}

/** 创建并绑定最新舞台输入的对话运行时（根组件只做实例与揭示同步，不订阅揭示 state）。 */
export function useMoyuChatDomain(input: MoyuChatDomainInput): MoyuChatDomain {
  const domainRef = useRef<MoyuChatDomain | null>(null)
  if (domainRef.current === null) domainRef.current = new MoyuChatDomain(input)
  const domain = domainRef.current
  domain.bind(input)

  useIsomorphicLayoutEffect(() => {
    domain.syncReveal()
  }, [domain, input.currentChapter, input.totalChars, input.revealMemory, input.prefs.moyuReveal])

  useIsomorphicLayoutEffect(() => {
    const ref = input.probePositionRef
    if (ref === undefined) return
    const measure = (): ReadingPosition | null => domain.measureReadingPosition()
    ref.current = measure
    return () => {
      if (ref.current === measure) ref.current = null
    }
  }, [domain, input.probePositionRef, input.currentChapter])

  useEffect(() => {
    domain.visitChapter()
  }, [domain, input.bookKey, input.currentChapter, input.toc, input.currentContent, input.currentLoadError])

  useEffect(() => () => domain.dispose(), [domain])

  return domain
}

export interface MoyuChatReactionSlices {
  revealed: number
  streaming: boolean
  activeTab: 'chat' | 'trajectory'
  menu: ReturnType<MoyuStageShell['current']>['menu']
  dockOpen: boolean
  activeDockTab: string
  listenPanelOpen: boolean
  listenFollowOwns: boolean
  turns: number[]
  totalChars: number
  paragraphCount: number
}

/** 对话域的全部副作用（键盘 / 揭示贴底 / 跟段 / 阅读采样 / 听书同步）挂在这一处。 */
export function useMoyuChatReactions(
  domain: MoyuChatDomain,
  shell: MoyuStageShell,
  props: MoyuStageProps,
  slices: MoyuChatReactionSlices,
): void {
  const { revealed, streaming, activeTab, menu, dockOpen, activeDockTab, listenPanelOpen, listenFollowOwns } = slices
  const { listen, state } = props
  const currentChapter = state.currentChapter
  const currentContent = state.chapters[currentChapter] ?? null

  // 听书开始播放时清空待机草稿。
  useEffect(() => {
    if (listen.showing) shell.resetListenDraft()
  }, [listen.showing, shell])

  // 听书弹层收起后焦点回设置钮（保留原焦点契约）。
  const wasListenPanelOpenRef = useRef(false)
  useIsomorphicLayoutEffect(() => {
    if (menu !== 'listen') {
      wasListenPanelOpenRef.current = false
      return
    }
    if (wasListenPanelOpenRef.current && !listenPanelOpen) {
      wasListenPanelOpenRef.current = false
      domain.focusListenSettings()
      return
    }
    wasListenPanelOpenRef.current = listenPanelOpen
  }, [menu, listenPanelOpen, domain])

  // Space 补完（保留、不上屏）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event)) return
      if (event.key !== ' ' || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.repeat) return
      const ui = shell.current()
      if (!ui.streaming || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
      if (controlOwnsKey(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      domain.completeReveal()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [shell, domain])

  // 键盘左右方向键翻章（非输入控件 / 非分隔条 / 无菜单 / 无阅读浮层时才响应）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event) || (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft')) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const ui = shell.current()
      if (activeTab !== 'chat' || ui.menu !== null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
      if (controlOwnsKey(event.target)) return
      event.preventDefault()
      domain.jump(currentChapter + (event.key === 'ArrowRight' ? 1 : -1))
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [activeTab, currentChapter, shell, domain])

  // 打开内链时目标可能还没揭示。先补齐本轮，再在对话区内定位一次，避免后续贴底覆盖它。
  useIsomorphicLayoutEffect(() => {
    domain.placePageTarget(activeTab)
  }, [
    domain,
    props.state.pageTarget,
    currentChapter,
    currentContent,
    streaming,
    revealed,
    slices.totalChars,
    activeTab,
  ])

  // 听书跟段把当前章推到播放章时，落位与用户跳章共用 pending 机制：
  // 章级播放同步的唯一归属是 reader-lifecycle，这里只在本章真正换过之后补上滚动目标。
  const followedChapterRef = useRef(currentChapter)
  useIsomorphicLayoutEffect(() => {
    const prev = followedChapterRef.current
    followedChapterRef.current = currentChapter
    if (prev === currentChapter) return
    if (listenFollowOwns) domain.markPendingScrollTurn(currentChapter)
  }, [domain, currentChapter, listenFollowOwns])

  useEffect(() => domain.schedulePendingTurnFrame() ?? undefined, [domain, slices.turns, currentChapter, activeTab])

  // 正文增长：跟读中贴底；让位后只维护「回到底部」的浮出条件。
  useEffect(() => {
    domain.onBodyGrowth()
  }, [domain, revealed, slices.turns, currentChapter, activeTab, listenFollowOwns])

  // 读屏：切章后树自动滚到当前行。
  useEffect(
    () => domain.scheduleTreeScrollFrame(dockOpen, activeDockTab) ?? undefined,
    [domain, currentChapter, dockOpen, activeDockTab],
  )

  // 阅读位置采样：滚动停止事件 + 章内容变化时的重采样。
  useEffect(() => {
    if (activeTab !== 'chat') return
    const node = domain.conversationRef.current
    if (node === null) return
    const settle = (): void => {
      domain.sampleReadingPosition()
    }
    node.addEventListener('scrollend', settle)
    return () => {
      node.removeEventListener('scrollend', settle)
    }
  }, [activeTab, domain, currentChapter])

  useIsomorphicLayoutEffect(() => {
    domain.syncReadingSampleForChapter(activeTab)
  }, [domain, activeTab, props.bookKey, currentChapter, currentContent, slices.paragraphCount, revealed > 0, streaming])

  // 听书跟段：读者滚轮 / 触摸 / 滚动键落在正文上才接管；段推进把正在念的段带进安全带。
  useEffect(() => {
    if (!listen.showing) return
    const takeOver = props.follow.takeOver
    const onWheel = (event: WheelEvent): void => {
      const node = domain.conversationRef.current
      if (node !== null && bodyGestureOf(node, event.target, null)) takeOver()
    }
    const onTouch = (event: TouchEvent): void => {
      const node = domain.conversationRef.current
      if (node !== null && bodyGestureOf(node, event.target, null)) takeOver()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (skipKey(event)) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (!SCROLL_KEYS.has(event.key)) return
      const node = domain.conversationRef.current
      if (node !== null && bodyGestureOf(node, event.target, KEYBOARD_CONTROL_SELECTOR)) takeOver()
    }
    document.addEventListener('wheel', onWheel, { capture: true, passive: true })
    document.addEventListener('touchstart', onTouch, { capture: true, passive: true })
    document.addEventListener('touchmove', onTouch, { capture: true, passive: true })
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('wheel', onWheel, { capture: true })
      document.removeEventListener('touchstart', onTouch, { capture: true })
      document.removeEventListener('touchmove', onTouch, { capture: true })
      document.removeEventListener('keydown', onKey)
    }
  }, [listen.showing, domain, props.follow])

  useEffect(() => {
    if (!listenFollowOwns) return
    domain.applyListenFollow()
  }, [domain, listenFollowOwns, listen.chapterIndex, listen.paragraphIndex, revealed])
}
