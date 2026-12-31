import type { LinkRole, NavigationItem } from '@dsh-novel/shared/wire.js'
import {
  PIDX_ANCHOR_PREFIX,
  type ReaderPort,
  type ReaderRevealTarget,
  type VisibleNode,
} from './reader-session-types.js'
import type { ReadingPlan } from './reading-layout.js'

/** 目录高亮和内链返回共用正文的节点坐标。只记访问历史、选择目标，章加载和实际跳转归会话。 */
export class ReaderNavigation {
  private readonly port: Pick<ReaderPort, 'currentNode' | 'targetOffsets'>
  private readonly paragraphAt: () => ReaderRevealTarget | null
  private readonly stack: VisibleNode[] = []

  constructor(port: ReaderPort, paragraphAt: () => ReaderRevealTarget | null) {
    this.port = port
    this.paragraphAt = paragraphAt
  }

  reset(): void {
    this.stack.length = 0
  }

  get depth(): number {
    return this.stack.length
  }

  isTop(entry: VisibleNode | null): boolean {
    return entry !== null && this.stack.at(-1) === entry
  }

  /** 跨屏段落的起点可能在几屏之前，翻页时优先记引用本身。摸鱼和无来源节点时取屏首段。 */
  visit(
    role: LinkRole,
    sourceNode: string | undefined,
    chapter: number,
    plan: ReadingPlan | undefined,
    paged: boolean,
  ): VisibleNode | null {
    if (role === 'backlink') {
      this.stack.pop()
      return null
    }
    if (sourceNode && plan?.mode === 'page') {
      return this.pushReturn({ index: chapter, nodeId: sourceNode, offsetWithinNode: 0 })
    }
    const anchor = paged ? this.paragraphAt() : null
    const here = anchor
      ? { index: anchor.index, nodeId: PIDX_ANCHOR_PREFIX + String(anchor.paragraphIndex), offsetWithinNode: 0 }
      : this.port.currentNode()
    return here && this.pushReturn(here)
  }

  back(): VisibleNode | null {
    return this.stack.pop() ?? null
  }

  /** 异步关闭的旧浮层不能消费新链接。正文仍在同一段时只出栈，避免退到长段的起点。 */
  closeSupplement(entry: VisibleNode | null, plan: ReadingPlan | undefined): VisibleNode | null {
    if (!entry || !this.isTop(entry)) return null
    const here = plan?.mode === 'page' ? this.paragraphAt() : null
    this.stack.pop()
    if (here && entry.index === here.index && entry.nodeId === PIDX_ANCHOR_PREFIX + String(here.paragraphIndex))
      return null
    return entry
  }

  private pushReturn(snapshot: VisibleNode): VisibleNode {
    const top = this.stack[this.stack.length - 1]
    if (
      top !== undefined &&
      top.index === snapshot.index &&
      top.nodeId === snapshot.nodeId &&
      top.offsetWithinNode === snapshot.offsetWithinNode
    ) {
      return top
    }
    this.stack.push(snapshot)
    return snapshot
  }

  activeId(items: NavigationItem[] | null, chapter: number, pdf: boolean, inset: number): string | null {
    if (items === null) return null
    const candidates: Array<{ id: string; anchorId: string | null }> = []
    const walk = (list: NavigationItem[]): void => {
      for (const item of list) {
        const target = item.target
        if (target !== null && target.kind === 'chapter' && target.index === chapter) {
          candidates.push({ id: item.id, anchorId: target.anchorId })
        }
        walk(item.children)
      }
    }
    walk(items)
    if (candidates.length === 0) return null
    if (pdf) return candidates[0]?.id ?? null
    const offsets = this.port.targetOffsets(
      chapter,
      candidates.map((c) => c.anchorId),
    )
    let best: { id: string; off: number } | null = null
    let below: { id: string; off: number } | null = null
    for (const [i, candidate] of candidates.entries()) {
      const off = offsets[i]
      if (off === null || off === undefined) continue
      if (off <= inset) {
        if (best === null || off > best.off) best = { id: candidate.id, off }
      } else if (below === null || off < below.off) {
        below = { id: candidate.id, off }
      }
    }
    return best?.id ?? below?.id ?? null
  }
}
