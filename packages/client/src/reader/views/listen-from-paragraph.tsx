import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { useCopy } from '../../copy/index.js'
import { Icon } from '../../ui/icons.js'
import {
  DEFAULT_LINE_HEIGHT,
  intersectRects,
  isUsableRect,
  resolveHoverAnchor,
  resolveSelectionAnchor,
} from './listen-from-geometry.js'
import type { HoverAnchorPage, ListenFromPlacement, RectLike } from './listen-from-geometry.js'
import { findScrollport } from '../scrollport.js'

/**
 * 「从本段听」：连续滚动 / 翻页 / 摸鱼三模式共用的落点判定与入口。
 *
 * 主入口是悬停段落左缘的 24×24 微按钮（鼠标、120ms 防抖）；键盘划选与触屏选区仍弹轻量胶囊
 * 作为无 hover 环境与键盘等价入口。鼠标按下 / 拖选立即收起且不弹选区钮，原生右键菜单不拦截。
 * 落点一律按「当前可见段落片段」算：多栏跨页长段在右栏悬停时锚定右栏片段，左缘空间不足时
 * 降级到段内（inset）。可见裁剪盒扣除吸顶条、底部听书条与摸鱼吸底输入座；按钮与胶囊都钳在该盒内。
 * 按钮挂在阅读器根 / 摸鱼舞台的直接子层，脱离书页点击冒泡链与滚动裁剪。
 * 纯几何归 `resolveHoverAnchor` / `resolveSelectionAnchor`；事件、计时器与归属归本 hook。
 */

const HOVER_SHOW_MS = 120
const HOVER_HIDE_MS = 200
const LIVE_SELECTOR = '.novel-tts-live, .is-tts-live'

export type ListenFromMode = 'hover' | 'selection'

export interface ListenFromAt {
  chapterIndex: number
  paragraphIndex: number
  /** 按钮落点（相对挂载根的局部坐标；选择模式为胶囊中心横坐标，由 CSS translateX(-50%) 居中）。 */
  x: number
  y: number
  placement: ListenFromPlacement
  mode: ListenFromMode
}

function parseIndex(raw: string | null): number {
  if (raw === null || raw.trim() === '') return Number.NaN
  const value = Number(raw)
  return Number.isInteger(value) ? value : Number.NaN
}

interface ParagraphOwner {
  element: HTMLElement
  chapterIndex: number
  paragraphIndex: number
}

function paragraphOwnerOf(start: Element | null, root: HTMLElement): ParagraphOwner | null {
  const element = start?.closest<HTMLElement>('[data-pidx]') ?? null
  if (element === null || !root.contains(element)) return null
  const chapterEl = element.closest('[data-chapter], [data-turn-index]')
  if (chapterEl === null || !root.contains(chapterEl)) return null
  const chapterIndex = parseIndex(chapterEl.getAttribute('data-chapter') ?? chapterEl.getAttribute('data-turn-index'))
  const paragraphIndex = parseIndex(element.getAttribute('data-pidx'))
  if (!Number.isInteger(chapterIndex) || !Number.isInteger(paragraphIndex)) return null
  return { element, chapterIndex, paragraphIndex }
}

function isLiveBlock(element: Element): boolean {
  return element.matches(LIVE_SELECTOR) || element.querySelector(LIVE_SELECTOR) !== null
}

function isListenButtonTarget(target: Element | null): boolean {
  return target?.closest('[data-novel-listen-from]') != null
}

function clientRectsOf(element: HTMLElement): RectLike[] {
  const raw = typeof element.getClientRects === 'function' ? Array.from(element.getClientRects()) : []
  const valid = raw.filter((rect) => isUsableRect(rect))
  return valid.length > 0 ? valid : [element.getBoundingClientRect()]
}

/** 列表 / 引用的 padding 与左边框把正文推离装饰块外缘；gutter 要退到那之外才不压住标记与竖线。 */
function gutterInsetOf(paragraph: HTMLElement, root: HTMLElement): number {
  let inset = 0
  for (let node = paragraph.parentElement; node !== null && node !== root; node = node.parentElement) {
    if (!node.matches('blockquote, ul, ol')) continue
    const style = getComputedStyle(node)
    const padding = Number.parseFloat(style.paddingLeft)
    const border = Number.parseFloat(style.borderLeftWidth)
    if (Number.isFinite(padding)) inset += padding
    if (Number.isFinite(border)) inset += border
  }
  return inset
}

function lineHeightOf(element: HTMLElement): number {
  const style = typeof getComputedStyle === 'function' ? getComputedStyle(element) : null
  const lineHeight = style === null ? Number.NaN : Number.parseFloat(style.lineHeight)
  if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight
  const fontSize = style === null ? Number.NaN : Number.parseFloat(style.fontSize)
  if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * 1.6
  return DEFAULT_LINE_HEIGHT
}

function readViewport(): { width: number; height: number } {
  const width = window.innerWidth || document.documentElement.clientWidth || 1024
  const height = window.innerHeight || document.documentElement.clientHeight || 768
  return { width, height }
}

function selectionBounds(selection: Selection): RectLike | null {
  const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null
  if (range === null || typeof range.getBoundingClientRect !== 'function') return null
  const bounds = range.getBoundingClientRect()
  return isUsableRect(bounds) ? bounds : null
}

export type ListenFromKind = 'scroll' | 'page' | 'moyu'

interface HoverMeasureOptions {
  kind: ListenFromKind
  clipSelector?: string
  stageSelector?: string
  topInset?: (() => number) | undefined
  bottomInset?: (() => number) | undefined
}

interface HoverContext {
  clip: RectLike
  viewport: { width: number; height: number }
  containerLeft: number
  page: HoverAnchorPage | null
}

function safeInset(read: (() => number) | undefined): number {
  if (read === undefined) return 0
  try {
    const value = read()
    return Number.isFinite(value) ? Math.max(0, value) : 0
  } catch {
    // 量不到遮挡高度按 0：别让一次布局异常打断悬停按钮
    return 0
  }
}

function measureHoverContext(root: HTMLElement, options: HoverMeasureOptions): HoverContext {
  const viewport = readViewport()
  const viewportRect: RectLike = { left: 0, top: 0, right: viewport.width, bottom: viewport.height }
  if (options.kind === 'page') {
    const clipEl = (options.clipSelector !== undefined ? root.closest<HTMLElement>(options.clipSelector) : null) ?? root
    const rawClip = clipEl.getBoundingClientRect()
    const intersected = intersectRects(rawClip, viewportRect)
    const clip = isUsableRect(intersected) ? intersected : viewportRect
    const stageEl = options.stageSelector !== undefined ? root.closest<HTMLElement>(options.stageSelector) : null
    const stageRect = stageEl?.getBoundingClientRect() ?? null
    const hint = stageEl?.querySelector<HTMLElement>('.novel-book-zone-hint.left') ?? null
    const hintBox = hint?.getBoundingClientRect() ?? null
    const avoid = hintBox !== null && isUsableRect(hintBox) ? hintBox : null
    return {
      clip,
      viewport,
      containerLeft: clip.left,
      page: {
        stageLeft: stageRect?.left ?? clip.left,
        spread: stageEl?.getAttribute('data-page-layout') === 'spread',
        avoid,
      },
    }
  }
  const scroller =
    options.kind === 'moyu' ? root : (findScrollport(root) ?? root.closest<HTMLElement>('.novel-main') ?? root)
  const scrollerRect = scroller.getBoundingClientRect()
  const intersected = intersectRects(scrollerRect, viewportRect)
  let clip = isUsableRect(intersected) ? intersected : viewportRect
  if (options.kind === 'scroll') {
    const top = safeInset(options.topInset)
    const bottom = safeInset(options.bottomInset)
    if (top > 0) clip = { ...clip, top: Math.min(clip.bottom, clip.top + top) }
    if (bottom > 0) clip = { ...clip, bottom: Math.max(clip.top, clip.bottom - bottom) }
  } else {
    // 摸鱼吸底输入座（sticky bottom:0，z 9）盖在滚动视口底部：可见盒底收在座顶，按钮不躲到它后面。
    const seat = root.querySelector<HTMLElement>('.novel-moyu-composer-seat')
    const seatRect = seat?.getBoundingClientRect() ?? null
    if (seatRect !== null && isUsableRect(seatRect) && seatRect.top < clip.bottom && seatRect.bottom > clip.top) {
      clip = { ...clip, bottom: Math.max(clip.top, seatRect.top) }
    }
  }
  return { clip, viewport, containerLeft: scrollerRect.left, page: null }
}

function measureContextOf(options: HoverOptions, root: HTMLElement): HoverContext {
  return measureHoverContext(root, {
    kind: options.kind,
    ...(options.clipSelector === undefined ? {} : { clipSelector: options.clipSelector }),
    ...(options.stageSelector === undefined ? {} : { stageSelector: options.stageSelector }),
    ...(options.topInset === undefined ? {} : { topInset: options.topInset }),
    ...(options.bottomInset === undefined ? {} : { bottomInset: options.bottomInset }),
  })
}

export interface ListenFromButtonHandlers {
  onPointerEnter: () => void
  onPointerLeave: () => void
}

export interface UseListenFromParagraphOptions {
  /** 正文容器（滚动正文层 / 翻页轨道 / 摸鱼滚动列）：[data-pidx] 与章身份都在它里面。 */
  containerRef: RefObject<HTMLElement | null>
  /** 按钮挂载根：视口坐标 → 挂载根局部坐标（绝对定位）。缺省按视口坐标。 */
  mountRef?: RefObject<HTMLElement | null> | undefined
  /** 阅读形态：翻页用 clipSelector / stageSelector 取裁剪盒与舞台；摸鱼直接以容器为滚动视口。 */
  kind?: ListenFromKind
  clipSelector?: string
  stageSelector?: string
  topInset?: (() => number) | undefined
  /** 滚动模式视口底的吸底遮挡高度（听书条）：可见裁剪盒底上收这么多，按钮不压听书条。 */
  bottomInset?: (() => number) | undefined
  /** 正在朗读本书（showing ∧ busy）：命中高亮段时不出按钮；暂停态仍出。 */
  liveActive: boolean
  /** 浮层 / 菜单 / 模态在场：立即收起并停用。 */
  suppressed: boolean
  /** false = 本视图不启用（如摸鱼模式下阅读器侧的那一份）。 */
  enabled?: boolean
  /** 布局 / 模式 / 书切换代际：变化即收起。 */
  resetKey?: string
}

export interface ListenFromParagraphResult {
  at: ListenFromAt | null
  clear: () => void
  buttonHandlers: ListenFromButtonHandlers
}

interface HoverControl {
  enter: () => void
  leave: () => void
}

interface HoverOptions {
  containerRef: RefObject<HTMLElement | null>
  mountRef?: RefObject<HTMLElement | null> | undefined
  kind: ListenFromKind
  clipSelector?: string | undefined
  stageSelector?: string | undefined
  topInset?: (() => number) | undefined
  bottomInset?: (() => number) | undefined
}

function sameAt(a: ListenFromAt, b: ListenFromAt): boolean {
  return (
    a.chapterIndex === b.chapterIndex &&
    a.paragraphIndex === b.paragraphIndex &&
    a.x === b.x &&
    a.y === b.y &&
    a.placement === b.placement &&
    a.mode === b.mode
  )
}

function modKeyOf(event: KeyboardEvent): boolean {
  return event.ctrlKey || event.metaKey
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  )
}

function isKeyboardSelectionKey(event: KeyboardEvent): boolean {
  if (event.shiftKey) {
    return (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'PageUp' ||
      event.key === 'PageDown'
    )
  }
  return modKeyOf(event) && !event.altKey && event.key.toLowerCase() === 'a'
}

/** 在三模式正文上装一份「从本段听」监听：悬停微按钮 + 键盘 / 触屏选区兜底。 */
export function useListenFromParagraph(options: UseListenFromParagraphOptions): ListenFromParagraphResult {
  const {
    containerRef,
    mountRef,
    kind = 'scroll',
    clipSelector,
    stageSelector,
    topInset,
    bottomInset,
    liveActive,
    suppressed,
    enabled = true,
    resetKey,
  } = options
  const [at, setAt] = useState<ListenFromAt | null>(null)
  const atRef = useRef<ListenFromAt | null>(null)
  const targetElRef = useRef<Element | null>(null)
  const clearRef = useRef<(() => void) | null>(null)
  const hoverCtlRef = useRef<HoverControl | null>(null)
  const liveActiveRef = useRef(liveActive)
  const suppressedRef = useRef(suppressed)
  const optionsRef = useRef<HoverOptions>({
    containerRef,
    mountRef,
    kind,
    clipSelector,
    stageSelector,
    topInset,
    bottomInset,
  })
  liveActiveRef.current = liveActive
  suppressedRef.current = suppressed
  optionsRef.current = { containerRef, mountRef, kind, clipSelector, stageSelector, topInset, bottomInset }

  const updateAt = useCallback((next: ListenFromAt | null): void => {
    const prev = atRef.current
    if (prev === next) return
    if (prev !== null && next !== null && sameAt(prev, next)) return
    atRef.current = next
    setAt(next)
  }, [])

  const clear = useCallback((): void => {
    clearRef.current?.()
  }, [])

  useEffect(() => {
    if (!enabled) return
    const containerRefNow = optionsRef
    let showTimer: number | null = null
    let hideTimer: number | null = null
    let modality: 'mouse' | 'keyboard' | 'touch' | null = null
    let activeEl: HTMLElement | null = null
    /** 当前悬停段是否含多个可见片段（如多栏跨页长段）：单片段落段内移动落点恒定，无需每次 pointermove 重测布局。 */
    let activeMultiFragment = false
    let pendingEl: HTMLElement | null = null
    let overButton = false
    let pointer = { x: 0, y: 0 }

    const cancelShow = (): void => {
      if (showTimer !== null) {
        window.clearTimeout(showTimer)
        showTimer = null
      }
      pendingEl = null
    }
    const cancelHide = (): void => {
      if (hideTimer !== null) {
        window.clearTimeout(hideTimer)
        hideTimer = null
      }
    }
    const clearAll = (): void => {
      cancelShow()
      cancelHide()
      modality = null
      activeEl = null
      activeMultiFragment = false
      overButton = false
      targetElRef.current = null
      updateAt(null)
    }
    const toLocal = (point: { x: number; y: number }): { x: number; y: number } => {
      const mount = containerRefNow.current.mountRef?.current?.getBoundingClientRect() ?? null
      return { x: point.x - (mount?.left ?? 0), y: point.y - (mount?.top ?? 0) }
    }
    const computeHoverAt = (
      paragraph: HTMLElement,
      point: { x: number; y: number },
    ): { at: ListenFromAt; multiFragment: boolean } | null => {
      const current = containerRefNow.current
      const root = current.containerRef.current
      if (root === null || !paragraph.isConnected) return null
      const owner = paragraphOwnerOf(paragraph, root)
      if (owner === null) return null
      const context = measureContextOf(current, root)
      const fragments = clientRectsOf(paragraph)
      const anchor = resolveHoverAnchor({
        fragments,
        pointer: point,
        clip: context.clip,
        viewport: context.viewport,
        containerLeft: context.containerLeft,
        gutterInset: gutterInsetOf(paragraph, root),
        page: context.page,
        lineHeight: lineHeightOf(paragraph),
      })
      if (anchor === null) return null
      const local = toLocal({ x: anchor.x, y: anchor.y })
      return {
        at: {
          chapterIndex: owner.chapterIndex,
          paragraphIndex: owner.paragraphIndex,
          x: local.x,
          y: local.y,
          placement: anchor.placement,
          mode: 'hover',
        },
        multiFragment: fragments.length > 1,
      }
    }
    const scheduleHide = (): void => {
      if (hideTimer !== null) return
      if (activeEl === null || atRef.current?.mode !== 'hover') return
      hideTimer = window.setTimeout(() => {
        hideTimer = null
        if (overButton) return
        activeEl = null
        targetElRef.current = null
        if (atRef.current?.mode === 'hover') updateAt(null)
      }, HOVER_HIDE_MS)
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (suppressedRef.current) return
      if (event.pointerType !== 'mouse') return
      if (event.buttons !== 0) {
        cancelShow()
        cancelHide()
        activeEl = null
        overButton = false
        targetElRef.current = null
        if (atRef.current?.mode === 'hover') updateAt(null)
        return
      }
      pointer = { x: event.clientX, y: event.clientY }
      const target = event.target instanceof Element ? event.target : null
      if (isListenButtonTarget(target)) {
        cancelShow()
        overButton = true
        cancelHide()
        return
      }
      overButton = false
      const root = containerRefNow.current.containerRef.current
      if (root === null) return
      const paragraph = paragraphOwnerOf(target, root)?.element ?? null
      if (paragraph === null) {
        cancelShow()
        scheduleHide()
        return
      }
      if (paragraph === activeEl) {
        cancelShow()
        cancelHide()
        const current = atRef.current
        // 仅多片段段落（如多栏跨页长段）需要随指针移动重算所在片段；单片段落段内落点恒定，跳过每次 pointermove 的布局测量。
        if (current !== null && current.mode === 'hover' && activeMultiFragment) {
          const next = computeHoverAt(paragraph, pointer)
          if (next !== null) {
            activeMultiFragment = next.multiFragment
            updateAt(next.at)
          }
        }
        return
      }
      if (paragraph === pendingEl) return
      cancelShow()
      if (atRef.current?.mode === 'hover') scheduleHide()
      pendingEl = paragraph
      const pending = paragraph
      showTimer = window.setTimeout(() => {
        showTimer = null
        if (pendingEl !== pending) return
        pendingEl = null
        if (suppressedRef.current) return
        if (!pending.isConnected || containerRefNow.current.containerRef.current?.contains(pending) !== true) return
        if (liveActiveRef.current && isLiveBlock(pending)) return
        const next = computeHoverAt(pending, pointer)
        if (next === null) return
        cancelHide()
        activeEl = pending
        activeMultiFragment = next.multiFragment
        targetElRef.current = pending
        updateAt(next.at)
      }, HOVER_SHOW_MS)
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target instanceof Element ? event.target : null
      if (isListenButtonTarget(target)) return
      const pointerType = event.pointerType || 'mouse'
      if (pointerType === 'mouse') {
        // clearAll 把 modality 归零（非 keyboard/touch 一律不认选区），鼠标拖选不会弹胶囊
        clearAll()
        return
      }
      modality = 'touch'
      if (atRef.current?.mode === 'hover') {
        cancelShow()
        cancelHide()
        activeEl = null
        overButton = false
        targetElRef.current = null
        updateAt(null)
      }
    }

    const onSelectionChange = (): void => {
      if (suppressedRef.current) return
      const selection = window.getSelection()
      const root = containerRefNow.current.containerRef.current
      if (selection === null || selection.isCollapsed || root === null) {
        if (atRef.current?.mode === 'selection') {
          targetElRef.current = null
          updateAt(null)
        }
        return
      }
      if (modality !== 'keyboard' && modality !== 'touch') {
        if (atRef.current?.mode === 'selection') {
          targetElRef.current = null
          updateAt(null)
        }
        return
      }
      const anchor = selection.anchorNode
      const anchorEl = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null)
      const owner = paragraphOwnerOf(anchorEl, root)
      if (owner === null) {
        if (atRef.current?.mode === 'selection') {
          targetElRef.current = null
          updateAt(null)
        }
        return
      }
      if (selection.toString().trim() === '') {
        if (atRef.current?.mode === 'selection') {
          targetElRef.current = null
          updateAt(null)
        }
        return
      }
      if (liveActiveRef.current && isLiveBlock(owner.element)) {
        if (atRef.current?.mode === 'selection') {
          targetElRef.current = null
          updateAt(null)
        }
        return
      }
      const fallback = owner.element.getBoundingClientRect()
      const context = measureContextOf(containerRefNow.current, root)
      const point = resolveSelectionAnchor({
        selectionRect: selectionBounds(selection),
        fallbackRect: fallback,
        bounds: context.clip,
      })
      const local = toLocal(point)
      cancelShow()
      cancelHide()
      activeEl = null
      overButton = false
      targetElRef.current = owner.element
      updateAt({
        chapterIndex: owner.chapterIndex,
        paragraphIndex: owner.paragraphIndex,
        x: local.x,
        y: local.y,
        placement: 'gutter',
        mode: 'selection',
      })
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (!event.isComposing) clearAll()
        return
      }
      if (event.isComposing || isEditableTarget(event.target)) return
      if (!isKeyboardSelectionKey(event)) return
      modality = 'keyboard'
      if (activeEl !== null || atRef.current?.mode === 'hover') {
        cancelShow()
        cancelHide()
        activeEl = null
        overButton = false
        targetElRef.current = null
        if (atRef.current?.mode === 'hover') updateAt(null)
      }
    }

    const onPointerLeaveWindow = (event: PointerEvent): void => {
      if (event.relatedTarget !== null || event.pointerType !== 'mouse') return
      overButton = false
      cancelShow()
      scheduleHide()
    }
    const onScroll = (): void => {
      clearAll()
    }
    const onResize = (): void => {
      clearAll()
    }

    clearRef.current = clearAll
    const control: HoverControl = {
      enter: () => {
        overButton = true
        cancelHide()
      },
      leave: () => {
        overButton = false
        scheduleHide()
      },
    }
    hoverCtlRef.current = control

    document.addEventListener('pointermove', onPointerMove, { passive: true })
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })
    document.addEventListener('pointerout', onPointerLeaveWindow, { passive: true })
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('scroll', onScroll, { capture: true, passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointermove', onPointerMove)
      document.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('pointerout', onPointerLeaveWindow)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('scroll', onScroll, { capture: true })
      window.removeEventListener('resize', onResize)
      cancelShow()
      cancelHide()
      if (clearRef.current === clearAll) clearRef.current = null
      if (hoverCtlRef.current === control) hoverCtlRef.current = null
    }
  }, [enabled, updateAt])

  useEffect(() => {
    if (suppressed) clearRef.current?.()
  }, [suppressed])

  useEffect(() => {
    clearRef.current?.()
  }, [resetKey])

  useEffect(() => {
    if (enabled) return
    clearRef.current?.()
    targetElRef.current = null
    updateAt(null)
  }, [enabled, updateAt])

  useEffect(() => {
    if (!liveActive || atRef.current === null) return
    const target = targetElRef.current
    if (target !== null && isLiveBlock(target)) {
      clearRef.current?.()
      targetElRef.current = null
    }
  })

  const buttonHandlers = useMemo<ListenFromButtonHandlers>(
    () => ({
      onPointerEnter: () => hoverCtlRef.current?.enter(),
      onPointerLeave: () => hoverCtlRef.current?.leave(),
    }),
    [],
  )

  return { at: suppressed ? null : at, clear, buttonHandlers }
}

export interface ListenFromButtonProps {
  at: ListenFromAt | null
  variant: 'paper' | 'moyu'
  onListen: (at: ListenFromAt) => void
  onClear: () => void
  buttonHandlers?: ListenFromButtonHandlers
}

/** 统一渲染悬停微按钮（24×24 耳机图标）与选区备用胶囊（图标 + 文案）。 */
export function ListenFromButton({ at, variant, onListen, onClear, buttonHandlers }: ListenFromButtonProps): ReactNode {
  const t = useCopy()
  if (at === null) return null
  const label = t('tts.startAt')
  const hover = at.mode === 'hover'
  const className = ['novel-tts-from-here', hover ? 'is-hover' : 'is-selection', variant === 'moyu' ? 'is-moyu' : '']
    .filter(Boolean)
    .join(' ')
  return (
    <button
      type="button"
      className={className}
      style={{ left: at.x, top: at.y }}
      data-novel-listen-from=""
      data-placement={at.placement}
      aria-label={label}
      title={label}
      onMouseDown={(event) => {
        event.preventDefault()
      }}
      onPointerEnter={buttonHandlers?.onPointerEnter}
      onPointerLeave={buttonHandlers?.onPointerLeave}
      onClick={() => {
        onClear()
        onListen(at)
      }}
    >
      <Icon name="listen" size={15} />
      {!hover && <span>{label}</span>}
    </button>
  )
}
