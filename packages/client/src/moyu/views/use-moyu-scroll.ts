import { useCallback } from 'react'
import type { RefObject } from 'react'
import { isPinnedToTail } from '../stream.js'
import { moyuComposerInsetOf, moyuFollowScrollTopOf } from '../geometry.js'
import type { ListenScope } from '../../tts/listen-scope.js'

export interface MoyuScroll {
  onConversationScroll: () => void
  scrollToBottom: () => void
  locateLiveParagraph: () => void
  updateStripScroll: () => void
}

/** 对话流的跟读/让位与定位：贴底继续跟、离开尾端让位、滚回底部自动接上。 */
export function useMoyuScroll(input: {
  conversationRef: RefObject<HTMLDivElement | null>
  followTailRef: RefObject<boolean>
  stripTabsRef: RefObject<HTMLDivElement | null>
  pendingScrollTurnRef: RefObject<number | null>
  setShowToBottom: (value: boolean) => void
  setStripScrollSides: (value: string) => void
  sampleReadingPosition: () => void
  resumeFollow: () => void
  /** 听书跟段中：视口归播放推进，不浮「回到底部」（读者让位后才浮）。 */
  listenFollowOwns: boolean
  listen: ListenScope
  currentChapter: number
  jump: (index: number, allowCurrent?: boolean, userIntent?: boolean) => boolean
}): MoyuScroll {
  const {
    conversationRef,
    followTailRef,
    stripTabsRef,
    pendingScrollTurnRef,
    setShowToBottom,
    setStripScrollSides,
    sampleReadingPosition,
    resumeFollow,
    listenFollowOwns,
    listen,
    currentChapter,
    jump,
  } = input

  const onConversationScroll = (): void => {
    const node = conversationRef.current
    if (node === null) return
    const pinned = isPinnedToTail(node)
    followTailRef.current = pinned
    setShowToBottom(listenFollowOwns ? false : !pinned)
    sampleReadingPosition()
  }

  const scrollToBottom = (): void => {
    const node = conversationRef.current
    if (node === null) return
    followTailRef.current = true
    node.scrollTop = node.scrollHeight
    setShowToBottom(false)
    sampleReadingPosition()
  }

  const locateLiveParagraph = (): void => {
    resumeFollow()
    if (listen.showing && listen.chapterIndex !== currentChapter) {
      pendingScrollTurnRef.current = listen.chapterIndex
      jump(listen.chapterIndex, true, false)
      return
    }
    const scroller = conversationRef.current
    const live = scroller?.querySelector<HTMLElement>('[data-pidx][aria-current="true"]') ?? null
    if (scroller === null || live === null) return
    // 落点与自动跟段同一个算式：扣掉吸底输入座，页内居中——`scrollIntoView` 不认 sticky
    // 遮挡，实机上会把正在念的段居中到输入卡后面。
    const rect = live.getBoundingClientRect()
    const next = moyuFollowScrollTopOf({
      scrollTop: scroller.scrollTop,
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      top: rect.top - scroller.getBoundingClientRect().top,
      height: rect.height,
      bottomInset: moyuComposerInsetOf(scroller),
    })
    if (next !== null) scroller.scrollTop = next
  }

  const updateStripScroll = useCallback((): void => {
    const el = stripTabsRef.current
    if (el === null) return
    const start = el.scrollLeft > 1
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setStripScrollSides([start ? 'start' : '', end ? 'end' : ''].filter(Boolean).join(' '))
  }, [setStripScrollSides, stripTabsRef])

  return { onConversationScroll, scrollToBottom, locateLiveParagraph, updateStripScroll }
}
