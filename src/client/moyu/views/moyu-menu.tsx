import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { MOYU_MENU_MARGIN, MOYU_MENU_MAX_WIDTH } from '../geometry.js'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export interface MoyuMenuAnchor {
  left: number
  right: number
  top: number
  bottom: number
}

export interface MoyuMenuBox {
  left?: number
  right?: number
  maxWidth?: number
  top?: number
  bottom?: number
}

/** 元素 → 菜单锚盒：`MoyuMenu` 内部在触发钮上就地把锚盒换算出来，调用点只传钮、不自己量。 */
function moyuMenuAnchorOf(element: HTMLElement | null | undefined): MoyuMenuAnchor | null {
  if (element === null || element === undefined) return null
  const rect = element.getBoundingClientRect()
  return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
}

/** 视口读数：只在客户端 effect 里调（SSR 时调用方先判 `typeof window`）。 */
function viewportOf(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight }
}

export function moyuMenuPlacementOf(
  anchor: MoyuMenuAnchor,
  viewport: { width: number; height: number },
  placement: 'below' | 'above',
  align: 'auto' | 'end' = 'auto',
): MoyuMenuBox {
  const vertical = placement === 'below'
    ? { top: Math.round(anchor.bottom + 4) }
    : { bottom: Math.round(viewport.height - anchor.top + 4) }
  if (viewport.width <= 0) return { left: Math.round(anchor.left), ...vertical }
  const roomLeft = viewport.width - anchor.left - MOYU_MENU_MARGIN
  const roomRight = anchor.right - MOYU_MENU_MARGIN
  const alignEnd = align === 'end' || (roomLeft < MOYU_MENU_MAX_WIDTH && roomRight > roomLeft)
  const room = alignEnd ? roomRight : roomLeft
  const maxWidth = Math.min(MOYU_MENU_MAX_WIDTH, Math.max(room, MOYU_MENU_MARGIN))
  return alignEnd
    ? { right: Math.max(MOYU_MENU_MARGIN, Math.round(viewport.width - anchor.right)), maxWidth, ...vertical }
    : { left: Math.round(anchor.left), maxWidth, ...vertical }
}

export function moyuPointMenuPlacementOf(
  point: { x: number; y: number },
  viewport: { width: number; height: number },
  size: { width: number; height: number },
): MoyuMenuBox {
  if (viewport.width <= 0 || viewport.height <= 0) return { left: Math.round(point.x), top: Math.round(point.y) }
  const margin = MOYU_MENU_MARGIN
  const left = Math.max(margin, Math.min(point.x, viewport.width - size.width - margin))
  const top = point.y + size.height + margin <= viewport.height ? point.y : Math.max(margin, point.y - size.height)
  return { left: Math.round(left), top: Math.round(top) }
}

export function MoyuMenu({ open, point, trigger, placement = 'below', align = 'auto', role = 'menu', ariaLabel, onClose, onKeyDown, children }: {
  open: boolean
  point?: { x: number; y: number } | undefined
  /** 打开它的触发钮：外部点按要跳过它，否则 mousedown 先关、紧跟的 click 又按开关逻辑开回来。 */
  trigger?: HTMLElement | null | undefined
  placement?: 'below' | 'above'
  align?: 'auto' | 'end'
  role?: 'menu' | 'listbox' | 'dialog'
  ariaLabel: string
  onClose: () => void
  onKeyDown?: ((event: KeyboardEvent<HTMLDivElement>) => void) | undefined
  children: ReactNode
}): ReactNode {
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const triggerRef = useRef(trigger)
  triggerRef.current = trigger
  const [pointBox, setPointBox] = useState<MoyuMenuBox | null>(null)
  const [anchorBox, setAnchorBox] = useState<MoyuMenuBox | null>(null)
  const pointX = point?.x
  const pointY = point?.y

  useEffect(() => {
    if (!open) return
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target
      if (target instanceof Node && surfaceRef.current?.contains(target) === true) return
      if (target instanceof Node && triggerRef.current?.contains(target) === true) return
      onCloseRef.current()
    }
    document.addEventListener('mousedown', onPointerDown)
    surfaceRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus()
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      returnFocusRef.current?.focus()
    }
  }, [open])

  /**
   * 菜单落位：打开时量一次，窗口 resize 与任何滚动容器滚动后重摆——锚点钮会随宿主侧栏开合、
   * 坞宽拖拽与窗口缩放移动，只渲染期算一次会让菜单留在旧位置。落位一律就地复量触发钮
   * （渲染期量会强制布局，reveal tick 每 70ms 一次）。
   */
  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setAnchorBox(null)
      setPointBox(null)
      return
    }
    const recompute = (): void => {
      const viewport = viewportOf()
      if (pointX !== undefined && pointY !== undefined) {
        const surface = surfaceRef.current
        if (surface === null) return
        setPointBox(moyuPointMenuPlacementOf(
          { x: pointX, y: pointY },
          viewport,
          { width: surface.offsetWidth, height: surface.offsetHeight },
        ))
        return
      }
      const base = moyuMenuAnchorOf(triggerRef.current)
      if (base === null) return
      setAnchorBox(moyuMenuPlacementOf(base, viewport, placement, align))
    }
    recompute()
    window.addEventListener('resize', recompute)
    // 捕获阶段收音：滚动容器（文件树 / 对话流 / 预览）不向 window 冒泡，但捕获阶段过 window。
    window.addEventListener('scroll', recompute, true)
    return () => {
      window.removeEventListener('resize', recompute)
      window.removeEventListener('scroll', recompute, true)
    }
  }, [open, pointX, pointY, placement, align])

  // 锚盒只在 layout effect 里量触发钮；渲染期不量（reveal tick 每 70ms 一次，渲染期量会强制布局）。
  if (!open || (point === undefined && trigger === undefined)) return null
  const style = point !== undefined
    ? (pointBox ?? { left: point.x, top: point.y })
    : (anchorBox ?? {})
  return (
    <div
      ref={surfaceRef}
      className={role === 'dialog' ? 'novel-moyu-menu-surface is-dialog' : 'novel-moyu-menu-surface'}
      role={role}
      aria-label={ariaLabel}
      style={style}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (event.defaultPrevented) return
        const items = [...(surfaceRef.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? [])]
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        if (event.key === 'ArrowDown' && items.length > 0) {
          event.preventDefault()
          items[(index + 1) % items.length]?.focus()
        } else if (event.key === 'ArrowUp' && items.length > 0) {
          event.preventDefault()
          items[(index - 1 + items.length) % items.length]?.focus()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        } else if (event.key === 'Home' && items.length > 0) {
          event.preventDefault()
          items[0]?.focus()
        } else if (event.key === 'End' && items.length > 0) {
          event.preventDefault()
          items.at(-1)?.focus()
        }
      }}
    >
      {children}
    </div>
  )
}
