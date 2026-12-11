import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
import type { MoyuMenuKey } from '../stage-chrome.js'

export interface MoyuChapterNav {
  chapterActiveSafe: number
  moveChapterActive: (delta: number) => void
  setChapterActive: Dispatch<SetStateAction<number>>
}

/** 目录弹层的上下选：高亮行是唯一游标，焦点在列表里时跟着高亮走（↑↓ 与搜索框同一套）。 */
export function useMoyuChapterNav(input: {
  chapterOptions: Array<{ index: number; name: string }>
  currentChapter: number
  menu: MoyuMenuKey
  chapterListRef: RefObject<HTMLDivElement | null>
}): MoyuChapterNav {
  const { chapterOptions, currentChapter, menu, chapterListRef } = input
  const [chapterActive, setChapterActive] = useState(0)
  const chapterOptionsRef = useRef(chapterOptions)
  chapterOptionsRef.current = chapterOptions
  const currentChapterRef = useRef(currentChapter)
  currentChapterRef.current = currentChapter
  const chapterActiveSafe = Math.min(chapterActive, Math.max(0, chapterOptions.length - 1))

  const moveChapterActive = (delta: number): void => {
    if (chapterOptions.length === 0) return
    const next = Math.min(chapterOptions.length - 1, Math.max(0, chapterActiveSafe + delta))
    setChapterActive(next)
    const row = chapterListRef.current?.children[next]
    if (!(row instanceof HTMLElement)) return
    if (chapterListRef.current?.contains(document.activeElement) === true) row.focus()
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
  }

  useIsomorphicLayoutEffect(() => {
    if (menu !== 'chapterList') return
    const at = chapterOptionsRef.current.findIndex((entry) => entry.index === currentChapterRef.current)
    setChapterActive(at >= 0 ? at : 0)
    const frame = window.requestAnimationFrame(() => {
      const list = chapterListRef.current
      const row = list?.querySelector<HTMLElement>('.novel-moyu-dock-item.is-current') ?? null
      if (list !== null && row !== null) {
        const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
        list.scrollTop = Math.max(0, top - list.clientHeight / 2 + row.offsetHeight / 2)
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [menu, chapterListRef])

  return { chapterActiveSafe, moveChapterActive, setChapterActive }
}
