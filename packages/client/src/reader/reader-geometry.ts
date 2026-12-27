import { PIDX_ANCHOR_PREFIX } from './reader-session-types.js'
import type { ChapterAnchor } from './progress.js'
import type { ReadingPosition } from './reading-probe.js'
import type { ReaderPort, VisibleNode } from './reader-session.js'
import { firstParagraphInSpread, type ParagraphHorizontalSpan } from './reader-pagination.js'
import { listenParagraphElement } from './reader-paragraph.js'
import {
  contentOriginTop,
  portScrollHeight,
  portScrollTop,
  portViewHeight,
  portViewTop,
  setPortScrollTop,
} from './scrollport.js'
import { PHRASING_TAGS } from '@dsh-novel/shared/content-tags.js'
import { findNovelNode, novelNodes, NOVEL_NODE_ATTR } from '../app/util.js'
import { clampTopInset, crossedIndex, spanRelativeTo } from './viewport-top.js'
import type { ItemSpan } from './viewport-top.js'

/**
 * 阅读器几何：把 DOM 测量实现成一个 `ReaderPort`，视图只提供最小元素源。从视图搬出来是因为这套测量
 * 有两套坐标系与一条读取顺序；放在视图闭包里时唯一能证它的方式是整页渲染并改写原型方法，
 * 而它一旦错，症状是进度静默错位。几何因此可在假元素上直接测，视图只剩 ref 接线。
 */
const HEAD_ANCHOR = 'pidx:head'

function chapterHeadingElement(block: Element): Element | null {
  return block.querySelectorAll('[data-novel-heading]')[0] ?? null
}

function parsePidxAnchor(anchorId: string): { raw: string; pidx: number } | null {
  if (!anchorId.startsWith(PIDX_ANCHOR_PREFIX)) return null
  const raw = anchorId.slice(PIDX_ANCHOR_PREFIX.length)
  const pidx = Number(raw)
  if (raw === '' || !Number.isInteger(pidx)) return null
  return { raw, pidx }
}

function pidxElementsOf(block: Element): Map<string, Element> {
  const byPidx = new Map<string, Element>()
  for (const el of block.querySelectorAll('[data-pidx]')) {
    const raw = el.getAttribute('data-pidx')?.trim()
    if (raw === undefined || raw === '' || !Number.isInteger(Number(raw))) continue
    // 空行/纯标点行与后续正文共享同一 data-pidx：后出现覆盖先出现，与 listenParagraphElement 同口径命中真实正文块。
    byPidx.set(raw, el)
  }
  return byPidx
}

/** 折叠时只有第一个 summary 及其子节点仍可见。只看图文正文的折叠区，不改变宿主容器。 */
function collapsedParent(el: Element): HTMLDetailsElement | null {
  const selector = `details[${NOVEL_NODE_ATTR}]:not([open])`
  let group = el.parentElement?.closest<HTMLDetailsElement>(selector)
  while (group?.querySelector(':scope > summary')?.contains(el)) {
    group = group.parentElement?.closest<HTMLDetailsElement>(selector)
  }
  return group ?? null
}

/** 内链与跟读先逐层打开遮住目标的折叠区，再量位置。读屏探针和批量测距不展开。 */
export function revealTarget(target: Element | null): Element | null {
  if (target) {
    for (let parent = collapsedParent(target); parent; parent = collapsedParent(parent)) parent.open = true
  }
  return target
}

export function findAnchorElement(block: Element, anchorId: string | null): Element | null {
  if (anchorId === null) return block
  if (anchorId === HEAD_ANCHOR) return chapterHeadingElement(block)
  const parsed = parsePidxAnchor(anchorId)
  if (parsed !== null) {
    return revealTarget(pidxElementsOf(block).get(parsed.raw) ?? listenParagraphElement(block, parsed.pidx))
  }
  return revealTarget(findNovelNode(block, anchorId))
}

export interface ReaderGeometrySource {
  /** 真实滚动容器（`findScrollport` 的产物）；null = 文档自身在滚 */
  port(): HTMLElement | null
  /** 未载边界哨兵；不在 DOM → null（不预取） */
  sentinel(): HTMLElement | null
  /** 已渲染章块（按章号；缺席 = 该章还没渲染） */
  chapters(): ReadonlyArray<HTMLElement | null>
  /** 视口顶的固定遮挡高度：`currentNode` 按**看得见的顶**取节点。缺省 0。注意它只影响「视口顶是哪个
   *  节点」：`targetOffset` 给的是相对视口顶的屏幕偏移，让位由会话统一做（两处各减一次就减两次）。 */
  topInset?(): number
}

export function createReaderGeometry(source: ReaderGeometrySource): ReaderPort {
  return {
    measureAnchors: () => {
      // 锚点 = 章块相对「滚动内容原点」的偏移 + 该章渲染高度（跨度唯一来源，两向才互逆）。
      // 不能用 offsetTop：宿主的滚动容器在阅读器之外，两套坐标系混用会让 locateChapter 恒判第 0 章。
      const origin = contentOriginTop(source.port())
      const list: ChapterAnchor[] = []
      const blocks = source.chapters()
      for (let i = 0; i < blocks.length; i++) {
        const el = blocks[i]
        if (el !== null && el !== undefined) {
          const rect = el.getBoundingClientRect()
          list.push({ index: i, start: rect.top - origin, height: rect.height })
        }
      }
      return list
    },
    scrollTop: () => portScrollTop(source.port()),
    setScrollTop: (px) => setPortScrollTop(source.port(), px),
    viewHeight: () => portViewHeight(source.port()),
    scrollHeight: () => portScrollHeight(source.port()),
    sentinelOffset: () => {
      const sentinel = source.sentinel()
      if (sentinel === null) return null
      return sentinel.getBoundingClientRect().top - portViewTop(source.port())
    },
    /** 目标相对**滚动视口顶**；章块/节点不在 DOM → null（会话据此不落位、等下一轮）。 */
    targetOffset: (index, anchorId) => {
      const block = source.chapters()[index]
      if (block === null || block === undefined) return null
      const target = findAnchorElement(block, anchorId)
      if (target === null) return null
      return target.getBoundingClientRect().top - portViewTop(source.port())
    },
    targetOffsets: (index, anchorIds) => {
      const block = source.chapters()[index]
      if (block === null || block === undefined) return anchorIds.map(() => null)
      const spread = block.closest('[data-novel-spread]')?.getBoundingClientRect()
      const viewTop = spread ? 0 : portViewTop(source.port())
      // 翻页轨道横向移动。以首个排版片段判所属页，同屏标题距离为零，前后页分别为负、正。
      const offset = (el: Element | null | undefined): number | null => {
        if (!el || collapsedParent(el)) return null
        if (!spread) return el.getBoundingClientRect().top - viewTop
        const first = el.getClientRects()[0] ?? el.getBoundingClientRect()
        if (first.left >= spread.right) return first.left - spread.left
        return Math.min(0, first.left - spread.left)
      }
      const byId = new Map<string, Element>()
      for (const el of novelNodes(block)) {
        const id = el.getAttribute(NOVEL_NODE_ATTR)
        if (id !== null && !byId.has(id)) byId.set(id, el)
      }
      const needsPidx = anchorIds.some((id) => id !== null && id.startsWith(PIDX_ANCHOR_PREFIX))
      const byPidx = needsPidx ? pidxElementsOf(block) : null
      return anchorIds.map((anchorId) => {
        if (anchorId === null) return offset(block)
        if (anchorId === HEAD_ANCHOR) return offset(chapterHeadingElement(block))
        const parsed = parsePidxAnchor(anchorId)
        if (parsed !== null) return offset(byPidx?.get(parsed.raw) ?? listenParagraphElement(block, parsed.pidx))
        return offset(byId.get(anchorId))
      })
    },
    currentNode: () =>
      currentNodeOf(source.chapters(), portViewTop(source.port()) + clampTopInset(source.topInset?.())),
    /** 听书段 → 屏上块：段号命中判据归 `client/reader/reader-paragraph.ts`，这里只把块几何换成相对视口顶的偏移。 */
    targetOffsetOfParagraph: (index, paragraphIndex, mode) => {
      const block = source.chapters()[index]
      if (block === null || block === undefined) return null
      const target = listenParagraphElement(block, paragraphIndex)
      if (target === null) return null
      if (mode === 'reveal') revealTarget(target)
      else if (collapsedParent(target)) return null
      const rect = target.getBoundingClientRect()
      return { top: rect.top - portViewTop(source.port()), height: rect.height }
    },
  }
}

const PHRASING_DOM_TAGS: ReadonlySet<string> = new Set([...PHRASING_TAGS].map((tag) => tag.toUpperCase()))

/** 短语和并排单元格不单独定位。插图、块级链接和链接内降级的块由渲染器标明实际布局。 */
function isFlowNovelNode(el: Element): boolean {
  if (el.closest('td, th') !== null) return false
  if (el.getAttribute('data-novel-flow') !== null) return true
  const tag = el.tagName.toUpperCase()
  return tag !== 'BR' && tag !== 'BUTTON' && !PHRASING_DOM_TAGS.has(tag)
}

/** 视口顶所在的正文节点：先按章块过 `crossedIndex` 判章，再在同一章内判节点（与进度锚点、听书探针
 *  同口径，含空档归下一项）。独立章标题也参与定位，避免在章首调字号时跟着首段滚动。
 *  图文正文按 `data-novel-node` 并过滤短语与单元格，纯文字按 `data-pidx`。 */
export function currentNodeOf(blocks: ReadonlyArray<HTMLElement | null>, viewTop: number): VisibleNode | null {
  const chapterIndex = crossedIndex(blocks, (block) => {
    const rect = block.getBoundingClientRect()
    return spanRelativeTo(rect.top, rect.bottom, viewTop)
  })
  if (chapterIndex === -1) return null
  const block = blocks[chapterIndex]
  if (block === null || block === undefined) return null

  const nodes: Array<{ nodeId: string } & ItemSpan> = []
  const heading = chapterHeadingElement(block)
  if (heading !== null) {
    const rect = heading.getBoundingClientRect()
    nodes.push({ nodeId: HEAD_ANCHOR, ...spanRelativeTo(rect.top, rect.bottom, viewTop) })
  }
  const richNodes = novelNodes(block)
  if (richNodes.length > 0) {
    const flowNodes = richNodes.filter(isFlowNovelNode)
    // 整章只剩行内节点时保留原候选：宁可把行内节点当锚点，也不让采点整章丢失。
    // 这条兜底只管「丢不丢锚点」，不参与空档归项——别把它读成缝归例外。
    const candidates = flowNodes.length > 0 ? flowNodes : richNodes
    for (const el of candidates) {
      const nodeId = el.getAttribute(NOVEL_NODE_ATTR)
      if (nodeId === null || collapsedParent(el)) continue
      const rect = el.getBoundingClientRect()
      nodes.push({ nodeId, ...spanRelativeTo(rect.top, rect.bottom, viewTop) })
    }
  } else {
    for (const [raw, el] of pidxElementsOf(block)) {
      const rect = el.getBoundingClientRect()
      nodes.push({ nodeId: `${PIDX_ANCHOR_PREFIX}${raw}`, ...spanRelativeTo(rect.top, rect.bottom, viewTop) })
    }
  }
  const at = crossedIndex(nodes, (cand) => cand)
  const hit = at === -1 ? undefined : nodes[at]
  return hit === undefined ? null : { index: chapterIndex, nodeId: hit.nodeId, offsetWithinNode: -hit.start }
}

/**
 * DOM 几何 → 阅读位置：章块按 `chapterRefs` 顺序排（洞 = 该章还没渲染），当前章按 `crossedIndex`
 * 的覆盖项规则判（含块间空档归下一项）；章内取同样的判据在**所有带 `data-pidx`
 * 的起行块**上，视口还在首块之上就落首块。
 * 洞的两种形态（`null` 与**缺席下标**）都按「该章还没渲染」跳过——对 `undefined` 调
 * `getBoundingClientRect` 会抛，抛点又被播放层当「量不到」吞掉，位置就静默退回比例估算。
 * 从元素上量而不是从会话状态读：`currentChapter` 是跨章读数，给不出段级位置（`data-pidx` 口径归 `ChapterBody`）。
 */
export function readingPositionAt(blocks: readonly (Element | null)[], viewTop: number): ReadingPosition | null {
  // 矩形和 data-pidx 只在这里读，让 viewport-top 保持纯区间计算。
  // 章与段都用 crossedIndex，块间空档与进度一样归下一项（ADR-0106）。
  const chapterIndex = crossedIndex(blocks, (block) => {
    const rect = block.getBoundingClientRect()
    return spanRelativeTo(rect.top, rect.bottom, viewTop)
  })
  if (chapterIndex === -1) return null
  const block = blocks[chapterIndex]
  if (block === null || block === undefined) return null // crossedIndex 越过洞后落到的必是元素

  // `data-pidx` 只认整数：坏值混进候选会让起段号比较整体失准，宁可当这块没有落点。
  const marked: Array<{ pid: number; start: number; end: number }> = []
  for (const p of block.querySelectorAll('[data-pidx]')) {
    const raw = p.getAttribute('data-pidx')
    const value = raw === null ? Number.NaN : Number(raw)
    if (!Number.isInteger(value) || collapsedParent(p)) continue
    const rect = p.getBoundingClientRect()
    marked.push({ pid: value, ...spanRelativeTo(rect.top, rect.bottom, viewTop) })
  }
  const at = crossedIndex(marked, (item) => item)
  const paragraphIndex = at === -1 ? 0 : (marked[at]?.pid ?? 0)
  return { chapterIndex, paragraphIndex }
}

/** 横向分栏阅读使用轨道起点作原点，同一代排版的读屏探针和翻页共用测量。 */
export function elementLeftForParagraph(el: Element, trackLeft: number, listenParagraph: number): number {
  const rects = typeof el.getClientRects === 'function' ? Array.from(el.getClientRects()) : []
  const valid = rects.filter((r) => r.width > 0 || r.height > 0)
  if (valid.length === 0) return el.getBoundingClientRect().left - trackLeft
  const first = valid[0]
  const last = valid[valid.length - 1]
  if (first === undefined || last === undefined) return el.getBoundingClientRect().left - trackLeft
  // 超长段落若跨页且被二次切分为多个播放单元，念到后续单元时自动切到后半段所在页
  const raw = el.getAttribute('data-pidx')
  const startPid = raw === null ? Number.NaN : Number(raw)
  if (Number.isInteger(startPid) && listenParagraph > startPid && last.left > first.left + 8) {
    return last.left - trackLeft
  }
  return first.left - trackLeft
}

export function findLiveParagraphElement(track: HTMLElement, listenParagraph: number): Element | null {
  return revealTarget(
    track.querySelector('[data-pidx][aria-current="true"]') ?? listenParagraphElement(track, listenParagraph),
  )
}

const spansCache = new WeakMap<HTMLElement, { epoch: number; spans: ParagraphHorizontalSpan[] }>()

function paragraphSpansInTrack(track: HTMLElement, epoch?: number): ParagraphHorizontalSpan[] {
  if (epoch !== undefined) {
    const cached = spansCache.get(track)
    if (cached !== undefined && cached.epoch === epoch) return cached.spans
  }
  const trackLeft = track.getBoundingClientRect().left
  const spans: ParagraphHorizontalSpan[] = []
  for (const el of track.querySelectorAll('[data-pidx]')) {
    const raw = el.getAttribute('data-pidx')
    const pid = raw === null ? Number.NaN : Number(raw)
    if (!Number.isInteger(pid) || collapsedParent(el)) continue
    const rects = typeof el.getClientRects === 'function' ? el.getClientRects() : null
    if (rects !== null && rects.length > 0) {
      let minLeft = Number.POSITIVE_INFINITY
      let maxRight = Number.NEGATIVE_INFINITY
      for (const r of Array.from(rects)) {
        if (r.width === 0 && r.height === 0) continue
        if (r.left < minLeft) minLeft = r.left
        if (r.right > maxRight) maxRight = r.right
      }
      if (Number.isFinite(minLeft) && Number.isFinite(maxRight)) {
        spans.push({ paragraphIndex: pid, left: minLeft - trackLeft, right: maxRight - trackLeft })
        continue
      }
    }
    const box = el.getBoundingClientRect()
    spans.push({ paragraphIndex: pid, left: box.left - trackLeft, right: box.right - trackLeft })
  }
  if (epoch !== undefined) spansCache.set(track, { epoch, spans })
  return spans
}

export function captureSpreadAnchor(
  track: HTMLElement,
  spread: number,
  stride: number,
  contentWidth: number,
  epoch?: number,
): number | null {
  const spans = paragraphSpansInTrack(track, epoch)
  if (spans.length === 0) return null
  return firstParagraphInSpread(spans, spread, stride, contentWidth)
}
