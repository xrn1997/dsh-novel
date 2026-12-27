import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { MOYU_MENU_MARGIN, MOYU_MENU_MAX_WIDTH } from '../geometry.js'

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
  align: 'auto' | 'end' | 'center' = 'auto',
  surfaceWidth?: number,
): MoyuMenuBox {
  const vertical =
    placement === 'below'
      ? { top: Math.round(anchor.bottom + 4) }
      : { bottom: Math.round(viewport.height - anchor.top + 4) }
  if (viewport.width <= 0) return { left: Math.round(anchor.left), ...vertical }
  if (align === 'center') {
    const maxWidth = Math.min(MOYU_MENU_MAX_WIDTH, Math.max(viewport.width - MOYU_MENU_MARGIN * 2, MOYU_MENU_MARGIN))
    if (surfaceWidth !== undefined && surfaceWidth > 0) {
      const width = Math.min(surfaceWidth, maxWidth)
      const center = (anchor.left + anchor.right) / 2
      const left = Math.max(MOYU_MENU_MARGIN, Math.min(center - width / 2, viewport.width - width - MOYU_MENU_MARGIN))
      return { left: Math.round(left), maxWidth, ...vertical }
    }
    const left = Math.max(
      MOYU_MENU_MARGIN,
      Math.min(anchor.left, Math.max(MOYU_MENU_MARGIN, viewport.width - maxWidth - MOYU_MENU_MARGIN)),
    )
    return { left: Math.round(left), maxWidth, ...vertical }
  }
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

export function MoyuMenu({
  open,
  point,
  trigger,
  placement = 'below',
  align = 'auto',
  role = 'menu',
  ariaLabel,
  onClose,
  onKeyDown,
  children,
}: {
  open: boolean
  point?: { x: number; y: number } | undefined
  /** 打开它的触发钮：外部点按要跳过它，否则 mousedown 先关、紧跟的 click 又按开关逻辑开回来。 */
  trigger?: HTMLElement | null | undefined
  placement?: 'below' | 'above'
  align?: 'auto' | 'end' | 'center'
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
    const isDialog = role === 'dialog'
    let pressedOutside = false
    const isInside = (target: EventTarget | null): boolean =>
      target instanceof Node &&
      (surfaceRef.current?.contains(target) === true || triggerRef.current?.contains(target) === true)

    const onPointerDown = (event: MouseEvent): void => {
      if (isInside(event.target)) {
        pressedOutside = false
        return
      }
      if (!isDialog) {
        onCloseRef.current()
        return
      }
      pressedOutside = true
    }
    const onPointerUp = (event: MouseEvent): void => {
      if (!isDialog || !pressedOutside) return
      pressedOutside = false
      if (isInside(event.target)) return
      onCloseRef.current()
    }
    document.addEventListener('mousedown', onPointerDown)
    if (isDialog) document.addEventListener('mouseup', onPointerUp)

    const surface = surfaceRef.current
    const initialTarget =
      surface?.querySelector<HTMLElement>('[data-dialog-initial]:not([disabled])') ??
      (isDialog
        ? (surface?.querySelector<HTMLElement>(
            'input:not([disabled]), button:not([disabled]), select:not([disabled]), textarea:not([disabled])',
          ) ?? surface)
        : surface?.querySelector<HTMLButtonElement>('button:not([disabled])'))
    initialTarget?.focus()
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      if (isDialog) document.removeEventListener('mouseup', onPointerUp)
      const active = document.activeElement
      // 还焦闸门：焦点已交给他处（或用户已把焦点挪出本层）时不许拽回来——否则「选文件后把焦点
      // 交给坞 tab」这类交接会被一层正在关的浮层覆盖。浮层与菜单同一口径。
      const shouldRestore = active === null || active === document.body || surface?.contains(active) === true
      const back = returnFocusRef.current
      if (shouldRestore && back !== null && back.isConnected) back.focus()
    }
  }, [open, role])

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
      const surface = surfaceRef.current
      if (pointX !== undefined && pointY !== undefined) {
        if (surface === null) return
        setPointBox(
          moyuPointMenuPlacementOf({ x: pointX, y: pointY }, viewport, {
            width: surface.offsetWidth,
            height: surface.offsetHeight,
          }),
        )
        return
      }
      const base = moyuMenuAnchorOf(triggerRef.current)
      if (base === null) return
      setAnchorBox(moyuMenuPlacementOf(base, viewport, placement, align, surface?.offsetWidth))
    }
    recompute()
    window.addEventListener('resize', recompute)
    // 捕获阶段收音：滚动容器（文件树 / 对话流 / 预览）不向 window 冒泡，但捕获阶段过 window。
    window.addEventListener('scroll', recompute, true)
    const surface = surfaceRef.current
    // 主栏会在窗口 resize 之后按宿主剩余空间重新布局；按钮大小不变时，只观察按钮会漏掉这次位移。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(recompute)
    if (surface !== null && (align === 'center' || pointX !== undefined)) observer?.observe(surface)
    const pane = triggerRef.current?.closest('main,aside,[data-novel-moyu]')
    if (pane != null) observer?.observe(pane)
    return () => {
      window.removeEventListener('resize', recompute)
      window.removeEventListener('scroll', recompute, true)
      observer?.disconnect()
    }
  }, [open, pointX, pointY, placement, align])

  // 锚盒只在 layout effect 里量触发钮；渲染期不量（reveal tick 每 70ms 一次，渲染期量会强制布局）。
  if (!open || (point === undefined && trigger === undefined)) return null
  const style = point !== undefined ? (pointBox ?? { left: point.x, top: point.y }) : (anchorBox ?? {})
  return (
    <div
      ref={surfaceRef}
      className={role === 'dialog' ? 'novel-moyu-menu-surface is-dialog' : 'novel-moyu-menu-surface'}
      role={role}
      tabIndex={role === 'dialog' ? -1 : undefined}
      aria-label={ariaLabel}
      style={style}
      onKeyDown={(event) => {
        if (
          role === 'dialog' &&
          event.target instanceof Element &&
          event.target.closest('[role="dialog"]') !== surfaceRef.current
        ) {
          return
        }
        onKeyDown?.(event)
        if (event.defaultPrevented) return
        if (role === 'dialog') {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
          return
        }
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
