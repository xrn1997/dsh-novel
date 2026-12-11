import { useCallback } from 'react'
import type { RefObject } from 'react'
import { isPinnedToTail } from '../stream.js'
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
    listen,
    currentChapter,
    jump,
  } = input

  const onConversationScroll = (): void => {
    const node = conversationRef.current
    if (node === null) return
    const pinned = isPinnedToTail(node)
    followTailRef.current = pinned
    setShowToBottom(!pinned)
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
    const node = conversationRef.current?.querySelector<HTMLElement>('.novel-moyu-p.is-tts-live')
    if (node === null || node === undefined) return
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    else node.parentElement?.scrollIntoView({ block: 'center' })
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
