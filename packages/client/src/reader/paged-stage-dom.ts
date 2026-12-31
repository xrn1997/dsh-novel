import type { PagedStageClock, PagedStageGeometry } from './paged-stage-controller.js'
import {
  captureSpreadAnchor,
  elementLeftForParagraph,
  findAnchorElement,
  findLiveParagraphElement,
  revealTarget,
} from './reader-geometry.js'
import { listenParagraphElement } from './reader-paragraph.js'

/** 翻页舞台的 DOM 几何缝实现：轨道宽度、目标锚点、段块与跟读高亮块都从当前轨道实时量。 */
export function createDomStageGeometry(getTrack: () => HTMLElement | null): PagedStageGeometry {
  const leftForParagraph = (track: HTMLElement, element: Element | null, paragraphIndex: number): number | null => {
    if (element === null) return null
    return elementLeftForParagraph(element, track.getBoundingClientRect().left, paragraphIndex)
  }
  return {
    trackWidth: () => getTrack()?.scrollWidth ?? 0,
    targetLeft: (anchorId) => {
      const track = getTrack()
      if (track === null) return null
      const element = findAnchorElement(track, anchorId)
      if (element === null) return null
      const first = element.getClientRects()[0] ?? element.getBoundingClientRect()
      return first.left - track.getBoundingClientRect().left
    },
    paragraphLeft: (paragraphIndex) => {
      const track = getTrack()
      if (track === null) return null
      return leftForParagraph(track, listenParagraphElement(track, paragraphIndex), paragraphIndex)
    },
    revealParagraphLeft: (paragraphIndex) => {
      const track = getTrack()
      if (track === null) return null
      return leftForParagraph(track, revealTarget(listenParagraphElement(track, paragraphIndex)), paragraphIndex)
    },
    liveParagraphLeft: (paragraphIndex) => {
      const track = getTrack()
      if (track === null) return null
      return leftForParagraph(track, findLiveParagraphElement(track, paragraphIndex), paragraphIndex)
    },
    captureSpreadAnchor: (spread, stride, contentWidth, epoch) => {
      const track = getTrack()
      if (track === null) return null
      return captureSpreadAnchor(track, spread, stride, contentWidth, epoch)
    },
  }
}

export function createBrowserStageClock(): PagedStageClock {
  return {
    scheduleFrame: (cb) => {
      const handle = requestAnimationFrame(cb)
      return () => cancelAnimationFrame(handle)
    },
    scheduleTimer: (cb, ms) => {
      const handle = setTimeout(cb, ms)
      return () => clearTimeout(handle)
    },
    prefersReducedMotion: () => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches
    },
  }
}
