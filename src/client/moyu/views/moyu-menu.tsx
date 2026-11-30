import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
const MOYU_MENU_MAX_WIDTH = 360
const MOYU_MENU_MARGIN = 8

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

export function MoyuMenu({ open, anchor, point, trigger, placement = 'below', align = 'auto', role = 'menu', ariaLabel, onClose, onKeyDown, children }: {
  open: boolean
  anchor: MoyuMenuAnchor | null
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

  useIsomorphicLayoutEffect(() => {
    if (!open || pointX === undefined || pointY === undefined) {
      setPointBox(null)
      return
    }
    const surface = surfaceRef.current
    if (surface === null) return
    setPointBox(moyuPointMenuPlacementOf(
      { x: pointX, y: pointY },
      { width: window.innerWidth, height: window.innerHeight },
      { width: surface.offsetWidth, height: surface.offsetHeight },
    ))
  }, [open, pointX, pointY])

  if (!open || (anchor === null && point === undefined)) return null
  const style = point !== undefined
    ? (pointBox ?? { left: point.x, top: point.y })
    : anchor === null
      ? {}
      : moyuMenuPlacementOf(anchor, {
        width: typeof window === 'undefined' ? 0 : window.innerWidth,
        height: typeof window === 'undefined' ? 0 : window.innerHeight,
      }, placement, align)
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
