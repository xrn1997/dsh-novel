import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
import { MOYU_TICK_CHARS, MOYU_TICK_MS } from '../stream.js'
import { isMoyuRevealed, markMoyuRevealed, moyuRevealSecondsOf } from '../reveal.js'
import type { MoyuRevealMemory } from '../reveal.js'
import type { Prefs } from '../../app/store.js'

export interface MoyuStreaming {
  revealed: number
  streaming: boolean
  elapsed: number
  completeReveal: () => void
}

/**
 * 揭示推进：第一次呈现某章时按 `MOYU_TICK_MS` 逐拍到 `totalChars`；已揭示章 / 即时档直接满篇。
 * 记账护栏指向本次流的起点章，切章帧的旧 `revealed` 不会被误记成新章已揭示。
 */
export function useMoyuStreaming(input: {
  currentChapter: number
  totalChars: number
  revealMemory: MoyuRevealMemory
  prefs: Prefs
}): MoyuStreaming {
  const { currentChapter, totalChars, revealMemory, prefs } = input
  const [revealed, setRevealed] = useState(0)
  const [streaming, setStreaming] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const streamStartRef = useRef(Date.now())
  const streamingChapterRef = useRef<number | null>(null)

  const completeReveal = useCallback(() => {
    setRevealed(totalChars)
    setStreaming(false)
    const seconds = Math.max(1, Math.round((Date.now() - streamStartRef.current) / 1000))
    markMoyuRevealed(revealMemory, currentChapter, seconds)
    setElapsed(seconds)
  }, [totalChars, currentChapter, revealMemory])

  useIsomorphicLayoutEffect(() => {
    streamStartRef.current = Date.now()
    if (streamingChapterRef.current !== currentChapter) streamingChapterRef.current = null
    if (isMoyuRevealed(revealMemory, currentChapter) || prefs.moyuReveal === 'instant') {
      setElapsed(moyuRevealSecondsOf(revealMemory, currentChapter) ?? 0)
      setRevealed(totalChars)
      setStreaming(false)
      if (totalChars > 0) streamingChapterRef.current = currentChapter
      return
    }
    setElapsed(0)
    setRevealed(0)
    setStreaming(totalChars > 0)
  }, [revealMemory, currentChapter, totalChars, prefs.moyuReveal])

  useEffect(() => {
    if (!streaming) return
    streamingChapterRef.current = currentChapter
    let shown = 0
    const timer = window.setInterval(() => {
      shown = Math.min(totalChars, shown + MOYU_TICK_CHARS)
      setRevealed(shown)
      if (shown >= totalChars) setStreaming(false)
    }, MOYU_TICK_MS)
    return () => window.clearInterval(timer)
  }, [streaming, totalChars, currentChapter])

  useEffect(() => {
    if (!streaming) return
    const timer = window.setInterval(() => {
      setElapsed(Math.max(1, Math.floor((Date.now() - streamStartRef.current) / 1000)))
    }, 500)
    return () => window.clearInterval(timer)
  }, [streaming])

  useEffect(() => {
    if (streaming) return
    if (revealed < totalChars) return
    if (totalChars === 0) return
    if (streamingChapterRef.current !== currentChapter) return
    if (isMoyuRevealed(revealMemory, currentChapter)) return
    const seconds = Math.max(1, Math.round((Date.now() - streamStartRef.current) / 1000))
    markMoyuRevealed(revealMemory, currentChapter, seconds)
    streamingChapterRef.current = null
    setElapsed((value) => (value > 0 ? value : seconds))
  }, [streaming, revealed, totalChars, currentChapter, revealMemory])

  return { revealed, streaming, elapsed, completeReveal }
}
