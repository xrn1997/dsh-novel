/**
 * 阅读器懒加载决策（纯函数，可单测）。触发口径用「未载边界哨兵相对视口的 top」，不用容器
 * scrollTop/scrollHeight：那个口径在阅读器自己的容器 `clientHeight == scrollHeight` 时两向都失效，
 * 且占位块会把 scrollHeight 撑成整本书高。判据由此与「谁在滚」解耦。渲染只出已载章节。
 */

import type { ChapterAnchor } from './progress.js'

/** 预取余量（屏数）：边界进入「视口底 + N 屏」以内即加载下一章 */
const PRELOAD_SCREENS = 2

/**
 * 下一个要加载的章下标（前向窗口：**视口所在章之后**第一个未载章）。不用「最大已载下标 + 1」：
 * 跳 50 再回 10，用户读到第 11 章末尾接上的是第 51 章（`tests/client/reader/reader-load.test.ts` 钉住）。
 * 视口章自己未载 → 就是它；读尽/空表 → -1。
 */
export function nextChapterIndex(chapters: ReadonlyArray<unknown>, from: number): number {
  if (chapters.length === 0) return -1
  const start = Math.min(Math.max(0, from), chapters.length - 1)
  if (chapters[start] === null || chapters[start] === undefined) return start
  for (let i = start + 1; i < chapters.length; i++) {
    const text = chapters[i]
    if (text === null || text === undefined) return i
  }
  return -1
}

/**
 * 应发起加载的章下标；不该加载 → null（无未载章 / 已有在途章 / 边界还没进预取区）。`chapters` 的元素
 * 类型是 `unknown`：**懒加载只问「在不在」**，收窄成 `ChapterContent` 等于让加载算法认识载荷形态。
 */
export function nextLoadTarget(
  sentinelTop: number,
  viewportHeight: number,
  opts: { chapters: ReadonlyArray<unknown>; loading: number | null; from: number },
): number | null {
  if (opts.loading !== null) return null // 单在途：滚动风暴去重
  const next = nextChapterIndex(opts.chapters, opts.from)
  if (next === -1) return null
  return sentinelTop < viewportHeight * (1 + PRELOAD_SCREENS) ? next : null
}

/**
 * 应裁掉的已载章：只保留视口章所属连续区间里 `[at - behind, at + ahead]` 内的章。
 * **前向上界**只裁非可视章——极短章 + 高视口时同一屏可能出现超过 `ahead` 个章，按上界裁会把
 * 用户正在看的内容从 DOM 里抽走。**后向**裁章不看可视：跳章后旧视口仍在屏上，锚点会把它报成
 * 「可视」，而它本就该跟着裁章补偿一起移出窗口。参数全显式，便于单测窗口边界。
 */
export function prunableChapters(
  mounted: ReadonlySet<number>,
  chapterCount: number,
  at: number,
  keep: { behind: number; ahead: number },
  isVisible: (index: number) => boolean,
): number[] {
  if (!mounted.has(at)) return []
  let lo = at
  while (lo > 0 && mounted.has(lo - 1)) lo--
  let hi = at
  while (hi + 1 < chapterCount && mounted.has(hi + 1)) hi++
  const keepLo = Math.max(lo, at - keep.behind)
  hi = Math.min(hi, at + keep.ahead)
  const out: number[] = []
  for (const i of mounted) {
    if (i < keepLo) out.push(i)
    else if (i > hi && !isVisible(i)) out.push(i)
  }
  return out
}

/** 当前视口覆盖的章下标（锚点与视口有交叠即算；高度未量到时按起点落在视口内算）。 */
export function visibleChapters(anchors: readonly ChapterAnchor[], top: number, height: number): Set<number> {
  const bottom = top + height
  const out = new Set<number>()
  for (const a of anchors) {
    const intersects = a.height > 0 ? a.start < bottom && a.start + a.height > top : a.start >= top && a.start <= bottom
    if (intersects) out.add(a.index)
  }
  return out
}
