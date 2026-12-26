import type { ChapterContent, ContentNode } from '@dsh-novel/shared/wire.js'
import { NOVEL_NODE_ATTR, novelNodes } from '../app/util.js'
import { findAnchorElement } from '../reader/reader-geometry.js'
import type { ReadingPosition } from '../reader/reading-probe.js'
import { crossedIndex, spanRelativeTo } from '../reader/viewport-top.js'

/**
 * 摸鱼舞台的几何 / 断点 / 尺寸单点。
 *
 * 为什么单独一枚：同一批像素若在视图（`views/MoyuStage.tsx`、`views/moyu-menu.tsx`）与
 * 样式（`styles.tsx` 的 `MOYU_CSS`）各写一份，窄屏判据就会一边读视口宽、一边读媒体查询，
 * 坞宽上限与窄屏判据也会各看一边，宿主侧栏一展开两栏就能挤穿「正文最小 400」。视图、菜单与
 * 样式模板都从这里取值；CSS 侧用模板插值写进规则，判据只剩舞台宽一条。
 *
 * 量值取自宿主会话界面的真样式表（与 `tests/browser/moyu-stage-layout.test.tsx` 的读数对应）：
 * - 会话头 76px（`ConversationHeader`：10px 顶排 + 30px 标题行 + 标签行余量）、
 * - 文件坞标签条 / 文件头各 38px（宿主 `tabstrip` 档）、
 * - 右侧栏默认 45% / 上限 70% / 最小 300、正文列最小 400（宿主 `AppFrame` 的
 *   `RIGHTBAR_DEFAULT_RATIO` 与 `ContentColumn` 下限）、
 * - 输入卡内滚动区上限 336px（宿主 `InputBar` 的 `composer` 高度闸）、
 * - 菜单面最大宽 360 / 视口边距 8（宿主 `MenuSurface`），窗口内裁切留 24px 视口余量。
 */

/** 窄屏断点（舞台内容宽 < 768px）。视图拿实测舞台宽比它，CSS 侧是 `.novel-moyu-shell` 上的容器查询。 */
export const MOYU_NARROW_MAX_WIDTH = 768

/** 舞台尚未测量时的假定宽（SSR；坞宽界与菜单落位的参考宽，不是窄屏判据的替身）。 */
export const MOYU_STAGE_FALLBACK_WIDTH = 1280

/** 舞台宽是否已落到窄屏档（唯一判据：视图与 CSS 容器查询同源）。 */
export function isNarrowMoyuStageOf(stageWidth: number): boolean {
  return stageWidth < MOYU_NARROW_MAX_WIDTH
}

/** 视图侧窄屏判据的宽度基准：舞台实测宽优先；尚未量到（SSR）时退回视口宽——
 *  CSS 容器查询此时看的是舞台实际内容宽，客户端能拿到的最接近近似就是视口宽。 */
export function narrowBasisWidthOf(measured: number | null): number {
  if (measured !== null) return measured
  return typeof window === 'undefined' ? MOYU_STAGE_FALLBACK_WIDTH : window.innerWidth
}

/** 正文列宽（宿主 ContentColumn 口径：`clamp(680px, 64%, 880px)`；输入卡与它同轴）。 */
export const MOYU_COLUMN_WIDTH_CSS = 'clamp(680px, 64%, 880px)'
/** 输入卡比正文列多出的宽（宿主 composer max-width ＝列宽 + 32px）。 */
export const MOYU_COMPOSER_OVERHANG = 32

/* ── 文件坞 ─────────────────────────────────────────────────────────────── */

/** 坞宽下限（宿主 AppFrame 右侧栏 min-width）。 */
export const MOYU_DOCK_WIDTH_MIN = 300
/** 键盘调坞宽的一档步长。 */
export const MOYU_DOCK_WIDTH_STEP = 20
/** 坞宽缺省比例（宿主 RIGHTBAR_DEFAULT_RATIO = 0.45）。 */
export const MOYU_DOCK_DEFAULT_RATIO = 0.45
/** 坞宽上限比例（宿主右侧栏最大占比 0.7）。 */
const MOYU_DOCK_MAX_RATIO = 0.7
/** 正文列最小可用宽：坞再宽也要给正文留 400，不能靠视口宽蒙混。 */
const MOYU_BODY_MIN_WIDTH = 400

interface MoyuDockWidthBounds {
  min: number
  max: number
}

/**
 * 给定舞台宽算坞宽上下界：上限 ＝ min(70% 舞台宽, 舞台宽 − 400)，且不低于下限——
 * 舞台窄到放不下「正文 400 + 坞 300」时窄屏会切成覆盖抽屉，此时钳成同一点即可。
 */
export function moyuDockWidthBoundsOf(stageWidth: number): MoyuDockWidthBounds {
  const min = MOYU_DOCK_WIDTH_MIN
  const max = Math.max(
    min,
    Math.min(Math.round(stageWidth * MOYU_DOCK_MAX_RATIO), Math.round(stageWidth) - MOYU_BODY_MIN_WIDTH),
  )
  return { min, max }
}

/** 坞宽钳进给定舞台宽的界内（拖拽中、落盘读数、键盘步进共用同一把尺）。 */
export function clampMoyuDockWidth(width: number, stageWidth: number): number {
  const bounds = moyuDockWidthBoundsOf(stageWidth)
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(width)))
}

/** 缺省坞宽：舞台宽的 45% 钳进界内（宿主右下栏缺省与「正文最小 400」同时成立）。 */
export function moyuDefaultDockWidthOf(stageWidth: number): number {
  return clampMoyuDockWidth(stageWidth * MOYU_DOCK_DEFAULT_RATIO, stageWidth)
}

/* ── 会话头 / 文件坞标签条 / 快速打开 ─────────────────────────────────── */

/** 会话头高度（宿主 ConversationHeader 两行口径；CSS `--novel-moyu-topbar-h`）。 */
export const MOYU_SESSION_HEADER_HEIGHT = 76
/** 文件坞标签条与文件头高度（宿主 tabstrip 档）。 */
export const MOYU_DOCK_STRIP_HEIGHT = 38
/** 快速打开面板距坞顶偏移＝标签条高 + 6px 呼吸。 */
export const MOYU_QUICK_TOP_OFFSET = MOYU_DOCK_STRIP_HEIGHT + 6
/** 快速打开面板宽：贴坞宽（左右各让 8px），并夹在 240–560 之间。 */
export const MOYU_QUICK_MIN_WIDTH = 240
export const MOYU_QUICK_MAX_WIDTH = 560
/** 快速打开面板相对坞宽的横向内收（左右各 8px）。 */
export const MOYU_QUICK_DOCK_INSET = 16

/* ── 输入卡 ───────────────────────────────────────────────────────────── */

/** 输入卡内滚动区高度上限（宿主 InputBar composer 的高度闸；视图同步写 textarea 高度）。 */
export const MOYU_COMPOSER_MAX_HEIGHT = 336

/* ── 菜单面 ───────────────────────────────────────────────────────────── */

/** 菜单面最大宽（宿主 MenuSurface 口径，视图落位与 CSS 上限共用）。 */
export const MOYU_MENU_MAX_WIDTH = 360
/** 菜单面距视口边的最小余量（`moyuMenuPlacementOf` 的盒夹取口径）。 */
export const MOYU_MENU_MARGIN = 8
/** CSS 里窗口内裁切留的视口余量（左右各 12px；菜单面自身再受最大宽约束）。 */
export const MOYU_MENU_VIEWPORT_GUTTER = 24

/* ── 阅读位置（「从阅读位置起播」的段号来源）──────────────────────────────── */

/**
 * 摸鱼舞台此刻的阅读位置：舞台滚动区视口顶所属段，章号由调用方给（舞台只渲染当前章）。
 *
 * 与阅读器滚动模式**同一条判据**（`client/reader/viewport-top.ts` 的 `crossedIndex` /
 * `spanRelativeTo`：空档归下一项、块尾压线仍占线），差别只在载体——舞台没有章节块，
 * `[data-pidx]` 段块直接摊在同一章里；`data-pidx` 非整数（坏值）的块不参与落点。
 * 没有段块（轨迹页 / 正文未到 / 已卸载）→ null。
 */
export function moyuReadingPositionAt(
  blocks: readonly HTMLElement[],
  viewTop: number,
  chapterIndex: number,
): ReadingPosition | null {
  const marked: Array<{ pid: number } & { start: number; end: number }> = []
  for (const block of blocks) {
    const raw = block.getAttribute('data-pidx')
    const pid = raw === null ? Number.NaN : Number(raw)
    if (!Number.isInteger(pid)) continue
    const rect = block.getBoundingClientRect()
    marked.push({ pid, ...spanRelativeTo(rect.top, rect.bottom, viewTop) })
  }
  const at = crossedIndex(marked, (item) => item)
  if (at === -1) return null
  return { chapterIndex, paragraphIndex: marked[at]?.pid ?? 0 }
}

/** 对话流省略了行内样式、书签和结构容器。只有跳到被省略的节点时才查原树，
 *  行内锚点取所在段，容器取首个可见后代，空锚点跟随下一段。 */
export function moyuAnchorElement(turn: HTMLElement, content: ChapterContent, anchorId: string | null): Element {
  const direct = findAnchorElement(turn, anchorId)
  if (direct || content.kind !== 'rich') return direct ?? turn
  const visible = new Map(novelNodes(turn).map((el) => [el.getAttribute(NOVEL_NODE_ATTR), el]))
  let reached = false
  const seek = (nodes: ContentNode[], owner: Element | null): Element | null => {
    for (const node of nodes) {
      if (node.kind === 'text') continue
      const element = visible.get(node.id)
      if (node.id === anchorId) {
        if (owner) return owner
        reached = true
      }
      if (reached && element) return element
      if ('children' in node) {
        const hit = seek(node.children, element ?? owner)
        if (hit) return hit
      }
    }
    return null
  }
  return seek(content.nodes, null) ?? turn
}

/* ── 听书跟段（把正在念的段带进可视带）────────────────────────────────── */

/** 跟段的视口安全带：正在念的段上下各留这么多像素才算「已看见」，落在带内就不动视口。 */
export const MOYU_FOLLOW_MARGIN = 32

/**
 * 听书跟段的落位算式：正在念的段已完整落在安全带内 → null（不动，避免每段都抖一下）；
 * 否则把它居中——与手动「定位到正在念的段」同一落点，读者按不按那颗钮都看到同一处。
 * 段比可视带还高时对齐段首：居中会把段首推出视口，反而找不到从哪句念起。
 *
 * `bottomInset` = 吸底输入座吃掉的高度：安全带与居中中心都按**剩下的可见带**算，否则贴着
 * 输入座上沿的段会被判成「已看见」，或者居中后正好落在卡后面。
 *
 * 纯算式：几何由调用方从 DOM 量（滚动区与段块），本函数不读 DOM，也不认识 React。
 */
export function moyuFollowScrollTopOf(input: {
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  /** 段顶相对滚动区视口顶的偏移 */
  top: number
  /** 段高 */
  height: number
  /** 视口底部被吸底输入座吃掉的高度（`moyuComposerInsetOf` 的读数） */
  bottomInset?: number
}): number | null {
  const { scrollTop, clientHeight, scrollHeight, top, height } = input
  const margin = MOYU_FOLLOW_MARGIN
  const band = clientHeight - Math.max(0, Math.min(clientHeight, input.bottomInset ?? 0))
  // 输入座把可见带吃到一个段都放不下：跟也无处可落，留给手动定位。
  if (band <= margin * 2) return null
  if (top >= margin && top + height <= band - margin) return null
  const desired = height > band - margin * 2 ? margin : (band - height) / 2
  const max = Math.max(0, scrollHeight - clientHeight)
  return Math.min(max, Math.max(0, Math.round(scrollTop + top - desired)))
}

/**
 * 吸底输入座吃掉的可视高度：舞台的输入卡是 `position: sticky; bottom: 0` 挂在滚动区里的，
 * 滚动区的 `clientHeight` 把它一并算进去——跟段与手动定位不扣掉这一段，目标段落就落在卡后面。
 * 滚动区里没有输入座（轨迹分栏把座放在滚动区外）→ 0。
 *
 * 读数按「滚动区视口底 − 座上沿」量，不读座的 `offsetHeight`：座上有渐变与状态坞，量上沿
 * 才不会漏掉半透明那一段。
 */
export function moyuComposerInsetOf(scroller: HTMLElement): number {
  const seat = scroller.querySelector<HTMLElement>('.novel-moyu-composer-seat')
  if (seat === null) return 0
  const box = scroller.getBoundingClientRect()
  const seatTop = seat.getBoundingClientRect().top - box.top
  const covered = scroller.clientHeight - Math.max(0, seatTop)
  return Math.max(0, Math.min(scroller.clientHeight, Math.round(covered)))
}
