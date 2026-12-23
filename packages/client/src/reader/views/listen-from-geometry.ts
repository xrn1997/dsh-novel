/**
 * 「从本段听」的纯几何：零 DOM、零 React，便于单测钉死多栏跨页与窄屏降级边界。
 * 逐段选择可见片段、纵对齐首行、左缘 gutter / inset 判定与选区胶囊落点都住这里。
 */

const BUTTON_SIZE = 24
const GUTTER_GAP = 6
const EDGE_MARGIN = 6
const PICK_TOLERANCE = 12
export const DEFAULT_LINE_HEIGHT = 24
const CAPSULE_GAP_Y = 8
/** 选区胶囊半宽 / 高度留量（中英文文案不同，取宽裕上界）：中点钳制时必须按整颗胶囊算。 */
const CAPSULE_HALF_WIDTH = 72
const CAPSULE_HEIGHT = 36

export interface RectLike {
  left: number
  top: number
  right: number
  bottom: number
}

export type ListenFromPlacement = 'gutter' | 'inset'

const rectW = (rect: RectLike): number => rect.right - rect.left
const rectH = (rect: RectLike): number => rect.bottom - rect.top

function intersects(a: RectLike, b: RectLike): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function intersectRects(a: RectLike, b: RectLike): RectLike {
  return {
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  }
}

export function isUsableRect(rect: RectLike): boolean {
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.bottom) &&
    rectW(rect) > 0 &&
    rectH(rect) > 0
  )
}

function distanceToRect(point: { x: number; y: number }, rect: RectLike): number {
  const dx = point.x < rect.left ? rect.left - point.x : point.x > rect.right ? point.x - rect.right : 0
  const dy = point.y < rect.top ? rect.top - point.y : point.y > rect.bottom ? point.y - rect.bottom : 0
  return Math.hypot(dx, dy)
}

export interface HoverAnchorPage {
  /** 翻页舞台左缘（视口坐标）：单栏 / 双栏左栏的左缘 gutter 不能越出舞台。 */
  stageLeft: number
  /** 双栏摊开：右栏的 gutter 落在中缝里，天然可用。 */
  spread: boolean
  /** 左翻页提示区域（`.novel-book-zone-hint.left`）；与按钮相交时 gutter 降级 inset。 */
  avoid: RectLike | null
}

export interface ResolveHoverAnchorInput {
  /** 段落的 `getClientRects()` 片段（视口坐标）。 */
  fragments: readonly RectLike[]
  pointer: { x: number; y: number }
  /** 可见裁剪盒（已与视口相交并扣掉吸顶条）。 */
  clip: RectLike
  viewport: { width: number; height: number }
  /** 滚动 / 摸鱼模式的滚动容器左缘（视口坐标）；缺省用 clip.left。 */
  containerLeft?: number
  /** 列表 / 引用等装饰块给段落内容加的左缩进；gutter 锚到装饰块外缘，避免盖住列表标记或引用竖线。 */
  gutterInset?: number
  /** 翻页模式的舞台几何；缺省 = 滚动 / 摸鱼口径。 */
  page?: HoverAnchorPage | null
  lineHeight?: number
}

export interface HoverAnchor {
  x: number
  y: number
  placement: ListenFromPlacement
}

/**
 * 悬停落点的纯几何：选指针所在（或最近）的可见片段，纵对齐首可见行中线，
 * 左缘优先放外侧 gutter（列表 / 引用退到装饰块外缘），空间不足 / 与翻页提示冲突时降级段内 inset。
 */
export function resolveHoverAnchor(input: ResolveHoverAnchorInput): HoverAnchor | null {
  const { fragments, pointer, clip, viewport, page = null } = input
  const visible = fragments.filter((fragment) => isUsableRect(fragment) && intersects(fragment, clip))
  if (visible.length === 0) return null

  const inColumn = visible.filter(
    (fragment) => pointer.x >= fragment.left - PICK_TOLERANCE && pointer.x <= fragment.right + PICK_TOLERANCE,
  )
  const pool = inColumn.length > 0 ? inColumn : visible
  let best = pool[0]
  if (best === undefined) return null
  let bestDistance = distanceToRect(pointer, best)
  for (const candidate of pool.slice(1)) {
    const distance = distanceToRect(pointer, candidate)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }

  const rawLineHeight = input.lineHeight ?? DEFAULT_LINE_HEIGHT
  const lineHeight =
    Number.isFinite(rawLineHeight) && rawLineHeight > 0
      ? Math.min(Math.max(rawLineHeight, 12), 72)
      : DEFAULT_LINE_HEIGHT
  const visibleTop = Math.max(best.top, clip.top)
  const rawY = visibleTop + lineHeight / 2 - BUTTON_SIZE / 2
  const minY = clip.top + 2
  const maxY = Math.max(minY, clip.bottom - BUTTON_SIZE - 2)
  const y = Math.min(Math.max(rawY, minY), maxY)

  const leftEdge = page !== null ? page.stageLeft : (input.containerLeft ?? clip.left)
  const minX = Math.max(EDGE_MARGIN, leftEdge + 4)
  const maxX = Math.max(minX, Math.min(clip.right, viewport.width) - EDGE_MARGIN - BUTTON_SIZE)
  const clampX = (value: number): number => Math.min(Math.max(value, minX), maxX)

  const rawGutterInset = input.gutterInset ?? 0
  const gutterInset = Number.isFinite(rawGutterInset) ? Math.max(0, rawGutterInset) : 0
  const outerLeft = best.left - gutterInset - BUTTON_SIZE - GUTTER_GAP
  let canGutter: boolean
  if (page !== null) {
    const rightColumn = page.spread && best.left >= clip.left + rectW(clip) / 2 - 1
    const button = { left: outerLeft, top: y, right: outerLeft + BUTTON_SIZE, bottom: y + BUTTON_SIZE }
    canGutter = outerLeft >= minX && (rightColumn || page.avoid === null || !intersects(button, page.avoid))
  } else {
    canGutter = outerLeft >= minX
  }
  if (canGutter && outerLeft <= maxX) {
    return { x: clampX(outerLeft), y, placement: 'gutter' }
  }

  let x = clampX(Math.max(EDGE_MARGIN, best.left))
  const above = visibleTop - BUTTON_SIZE - 2
  let insetY = above >= minY ? Math.min(above, maxY) : Math.min(Math.max(visibleTop, minY), maxY)

  const avoid = page?.avoid ?? null
  if (
    avoid !== null &&
    intersects({ left: x, top: insetY, right: x + BUTTON_SIZE, bottom: insetY + BUTTON_SIZE }, avoid)
  ) {
    const attempts: Array<{ x: number; y: number }> = []
    const aboveY = avoid.top - 2 - BUTTON_SIZE
    if (aboveY >= minY && aboveY <= maxY) attempts.push({ x, y: aboveY })
    const belowY = avoid.bottom + 2
    if (belowY >= minY && belowY <= maxY) attempts.push({ x, y: belowY })
    const rightX = avoid.right + 4
    if (rightX <= maxX) attempts.push({ x: Math.max(minX, rightX), y: insetY })
    const leftX = avoid.left - 4 - BUTTON_SIZE
    if (leftX >= minX && leftX <= maxX) attempts.push({ x: leftX, y: insetY })
    const clear = attempts.find(
      (attempt) =>
        !intersects(
          { left: attempt.x, top: attempt.y, right: attempt.x + BUTTON_SIZE, bottom: attempt.y + BUTTON_SIZE },
          avoid,
        ),
    )
    if (clear !== undefined) {
      x = clear.x
      insetY = clear.y
    }
  }
  return { x, y: insetY, placement: 'inset' }
}

export interface SelectionAnchorInput {
  selectionRect: RectLike | null
  fallbackRect: RectLike
  /** 可见正文裁剪盒（视口坐标，已扣吸顶条与吸底遮挡）：胶囊按它而非整个视口钳制，
   *  换局部坐标并 translateX(-50%) 后才不越出挂载根 / 被舞台 overflow 裁掉。 */
  bounds: RectLike
}

/** 选区备用胶囊的落点（视口坐标）：选区中点下沿，量不到选区时退回段落盒子，并钳在可见盒 `bounds` 内。 */
export function resolveSelectionAnchor(input: SelectionAnchorInput): { x: number; y: number } {
  const { selectionRect, fallbackRect, bounds } = input
  const rect = selectionRect !== null && isUsableRect(selectionRect) ? selectionRect : fallbackRect
  const midX = rect.left + rectW(rect) / 2
  const halfWidth = Math.min(CAPSULE_HALF_WIDTH, Math.max(0, rectW(bounds) / 2 - EDGE_MARGIN))
  const minX = bounds.left + EDGE_MARGIN + halfWidth
  const maxX = Math.max(minX, bounds.right - EDGE_MARGIN - halfWidth)
  const minY = bounds.top + EDGE_MARGIN
  const maxY = Math.max(minY, bounds.bottom - EDGE_MARGIN - CAPSULE_HEIGHT)
  return {
    x: Math.min(Math.max(midX, minX), maxX),
    y: Math.min(Math.max(rect.bottom + CAPSULE_GAP_Y, minY), maxY),
  }
}
