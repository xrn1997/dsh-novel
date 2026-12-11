import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
import type { ReadingPosition } from '../../reader/reading-probe.js'
import { moyuReadingPositionAt } from '../geometry.js'
import { isAtMoyuChapterTail } from '../stage-chrome.js'

export interface MoyuReadingSample {
  measureReadingPosition: () => ReadingPosition | null
  sampleReadingPosition: () => void
}

/** 阅读位置量法 + rAF 采样（同位去重、贴底读数绑章）：舞台只换载体，判据仍归 reading-probe。 */
export function useMoyuReadingSample(input: {
  conversationRef: RefObject<HTMLDivElement | null>
  currentChapter: number
  activeTab: 'chat' | 'trajectory'
  probePositionRef?: RefObject<(() => ReadingPosition | null) | null> | undefined
  setReadingPos: (update: (prev: ReadingPosition | null) => ReadingPosition | null) => void
  setChapterTail: (update: (prev: { chapter: number; tail: boolean }) => { chapter: number; tail: boolean }) => void
  bookKey: string
  currentContent: unknown
  paragraphCount: number
  hasRevealedContent: boolean
  streaming: boolean
}): MoyuReadingSample {
  const {
    conversationRef,
    currentChapter,
    activeTab,
    probePositionRef,
    setReadingPos,
    setChapterTail,
    bookKey,
    currentContent,
    paragraphCount,
    hasRevealedContent,
    streaming,
  } = input
  const rafRef = useRef<number | null>(null)

  const measureReadingPosition = useCallback((): ReadingPosition | null => {
    const scroller = conversationRef.current
    if (scroller === null) return null
    return moyuReadingPositionAt(
      [...scroller.querySelectorAll<HTMLElement>('[data-pidx]')],
      scroller.getBoundingClientRect().top,
      currentChapter,
    )
  }, [conversationRef, currentChapter])

  useIsomorphicLayoutEffect(() => {
    if (probePositionRef === undefined) return
    probePositionRef.current = measureReadingPosition
    return () => {
      if (probePositionRef.current === measureReadingPosition) probePositionRef.current = null
    }
  }, [probePositionRef, measureReadingPosition])

  const sampleReadingPosition = useCallback((): void => {
    if (rafRef.current !== null) return
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      const next = measureReadingPosition()
      setReadingPos((prev) =>
        prev?.chapterIndex === next?.chapterIndex && prev?.paragraphIndex === next?.paragraphIndex ? prev : next,
      )
      const scroller = conversationRef.current
      const tail = scroller !== null && isAtMoyuChapterTail(scroller)
      setChapterTail((prev) =>
        prev.chapter === currentChapter && prev.tail === tail ? prev : { chapter: currentChapter, tail },
      )
    })
  }, [conversationRef, currentChapter, measureReadingPosition, setChapterTail, setReadingPos])

  useEffect(
    () => () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
    },
    [],
  )

  useEffect(() => {
    if (activeTab !== 'chat') return
    const node = conversationRef.current
    if (node === null) return
    const settle = (): void => {
      sampleReadingPosition()
    }
    node.addEventListener('scrollend', settle)
    return () => {
      node.removeEventListener('scrollend', settle)
    }
  }, [activeTab, conversationRef, sampleReadingPosition])

  useIsomorphicLayoutEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (currentContent === null) {
      setReadingPos(() => null)
      setChapterTail(() => ({ chapter: currentChapter, tail: false }))
      return
    }
    if (activeTab !== 'chat') return
    setReadingPos(() => measureReadingPosition())
    const scroller = conversationRef.current
    const tail = scroller !== null && isAtMoyuChapterTail(scroller)
    setChapterTail(() => ({ chapter: currentChapter, tail }))
  }, [
    measureReadingPosition,
    activeTab,
    bookKey,
    currentChapter,
    currentContent,
    paragraphCount,
    hasRevealedContent,
    streaming,
    conversationRef,
    setChapterTail,
    setReadingPos,
  ])

  return { measureReadingPosition, sampleReadingPosition }
}
