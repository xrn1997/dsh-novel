import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { RefObject } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { ls } from '../../app/util.js'
import {
  MOYU_QUICK_DOCK_INSET,
  MOYU_QUICK_MAX_WIDTH,
  MOYU_QUICK_MIN_WIDTH,
  MOYU_QUICK_TOP_OFFSET,
  MOYU_STAGE_FALLBACK_WIDTH,
  clampMoyuDockWidth,
  moyuDefaultDockWidthOf,
  moyuDockWidthBoundsOf,
} from '../geometry.js'
import { measureMoyuStageRect } from '../stage-chrome.js'
import type { MoyuStageRect } from '../stage-chrome.js'
import { DOCK_WIDTH_KEY, readSavedDockWidth } from './moyu-stage-format.js'

/** 集合开关（六个塌缩面板共用）：有就删、没有就加，返回新 Set。 */
export function toggleInSet(setter: Dispatch<SetStateAction<Set<number>>>, index: number): void {
  setter((prev) => {
    const next = new Set(prev)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    return next
  })
}

export interface StageLayout {
  stageRect: MoyuStageRect | null
  stageWidth: number
  setStageNode: (node: HTMLDivElement | null) => void
  quickBox: { left: number; top: number; width: number } | null
  savedDockWidth: number | null
  dragDockWidth: number | null
  setDragDockWidth: Dispatch<SetStateAction<number | null>>
  dragDockWidthRef: RefObject<number | null>
  dockDragRef: RefObject<{ x: number; width: number } | null>
  dockWidth: number
  dockBounds: ReturnType<typeof moyuDockWidthBoundsOf>
  commitDockWidth: (width: number) => void
}

/** 舞台几何：自身尺寸跟随宿主内容区、坞宽拖拽预览与落盘、快速打开面板的贴坞定位。 */
export function useMoyuStageLayout(opts: {
  stageRef: RefObject<HTMLDivElement | null>
  dockRef: RefObject<HTMLElement | null>
  quickOpen: boolean
}): StageLayout {
  const { stageRef, dockRef, quickOpen } = opts
  const [stageRect, setStageRect] = useState<MoyuStageRect | null>(null)
  const [savedDockWidth, setSavedDockWidth] = useState<number | null>(readSavedDockWidth)
  const [dragDockWidth, setDragDockWidth] = useState<number | null>(null)
  const dragDockWidthRef = useRef<number | null>(null)
  /** 坞宽拖拽现场（D9）：起手点 + 起手宽 + 最新预览宽（松手落盘用）。 */
  const dockDragRef = useRef<{ x: number; width: number } | null>(null)
  const [quickBox, setQuickBox] = useState<{ left: number; top: number; width: number } | null>(null)
  const stageWidth = stageRect?.width ?? MOYU_STAGE_FALLBACK_WIDTH

  const setStageNode = useCallback(
    (node: HTMLDivElement | null): void => {
      stageRef.current = node
      setStageRect(node === null ? null : measureMoyuStageRect(node))
    },
    [stageRef],
  )

  useEffect(() => {
    const update = (): void => setStageRect(stageRef.current === null ? null : measureMoyuStageRect(stageRef.current))
    const port = stageRef.current?.closest<HTMLElement>('[data-novel-main]') ?? null
    const observer = typeof ResizeObserver === 'undefined' || port === null ? null : new ResizeObserver(update)
    if (port !== null) observer?.observe(port)
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      observer?.disconnect()
    }
  }, [stageRef])

  const dockBounds = moyuDockWidthBoundsOf(stageWidth)
  const dockWidth =
    dragDockWidth ??
    (savedDockWidth === null ? moyuDefaultDockWidthOf(stageWidth) : clampMoyuDockWidth(savedDockWidth, stageWidth))

  const commitDockWidth = (width: number): void => {
    const next = clampMoyuDockWidth(width, stageWidth)
    setSavedDockWidth(next)
    setDragDockWidth(null)
    dragDockWidthRef.current = null
    ls.setItem(DOCK_WIDTH_KEY, String(next))
  }

  useIsomorphicLayoutEffect(() => {
    if (!quickOpen) {
      setQuickBox(null)
      return
    }
    const measure = (): void => {
      const rect = dockRef.current?.getBoundingClientRect() ?? null
      if (rect === null || rect.width <= 0) {
        setQuickBox(null)
        return
      }
      const width = Math.max(
        MOYU_QUICK_MIN_WIDTH,
        Math.min(MOYU_QUICK_MAX_WIDTH, Math.round(rect.width - MOYU_QUICK_DOCK_INSET)),
      )
      setQuickBox({
        left: Math.round(rect.left + (rect.width - width) / 2),
        top: Math.round(rect.top + MOYU_QUICK_TOP_OFFSET),
        width,
      })
    }
    measure()
    window.addEventListener('resize', measure)
    const dock = dockRef.current
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    if (observer !== null && dock !== null) observer.observe(dock)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [quickOpen, dockRef])

  return {
    stageRect,
    stageWidth,
    setStageNode,
    quickBox,
    savedDockWidth,
    dragDockWidth,
    setDragDockWidth,
    dragDockWidthRef,
    dockDragRef,
    dockWidth,
    dockBounds,
    commitDockWidth,
  }
}
