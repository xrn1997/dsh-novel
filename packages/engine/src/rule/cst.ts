import { pairTailSlices } from '../rule-lexeme.js'
import type { BranchIR, ReplaceIR } from './ir.js'
import type { CstNode } from './parser.js'

/**
 * 前端共享的 CST 读法：叶遍历、节点查找与片级尾配对。
 * semantic / extended / printer 取同一份判据；尾配对仍复用 `rule-lexeme.pairTailSlices` 的唯一实现。
 */

/** 先序遍历取叶（带 `text` 且无子节点者）。 */
export function leavesOf(node: CstNode): CstNode[] {
  if (node.text !== undefined && node.children.length === 0) return [node]
  const out: CstNode[] = []
  for (const child of node.children) out.push(...leavesOf(child))
  return out
}

export function leafTextOf(leaf: CstNode): string {
  if (leaf.text === undefined) {
    throw new Error(`CST 叶 ${leaf.kind} 缺 text（span ${leaf.span.start.offset}..${leaf.span.end.offset}）`)
  }
  return leaf.text
}

/** 节点原文（lossless）：叶 text 顺序拼接；`atLiteral` 也按原文两个 `@` 记。 */
export function textOfCst(node: CstNode): string {
  return leavesOf(node).map(leafTextOf).join('')
}

/** 直接子节点里第一个指定 kind 的节点（片级尾里首片的 chain 是根级兄弟、不是唯一节点）。 */
export function childOfKindIn(children: readonly CstNode[], kind: string): CstNode | null {
  for (const child of children) if (child.kind === kind) return child
  return null
}

export function prefixCharOf(prefix: CstNode): string {
  for (const child of prefix.children) {
    if (child.kind !== 'prefixChar') continue
    return leafTextOf(child)
  }
  throw new Error('prefix 节点缺 prefixChar 叶（parser 合同被破坏）')
}

/** `##` 尾片配对：只认 `tail`/`onlyOne` 叶，配对复用 `rule-lexeme.pairTailSlices`（唯一配对实现）。 */
export function tailsOf(children: readonly CstNode[]): { replaces: ReplaceIR[]; onlyOne: boolean } {
  const tails: string[] = []
  let onlyOne = false
  for (const child of children) {
    if (child.kind === 'tail') tails.push(textOfCst(child))
    else if (child.kind === 'onlyOne') onlyOne = true
  }
  return {
    replaces: pairTailSlices(tails).map(
      (step): ReplaceIR => ({
        pattern: step.pattern,
        flags: step.flags,
        replacement: step.replacement,
      }),
    ),
    onlyOne,
  }
}

/** 该片是否以 `@js:` 段打头（段 raw 已剥前导 `@`，规范串要补回片边界 `@` 才能重读断片，ADR-0156）。 */
export function branchStartsWithAtInlineJs(branch: BranchIR | undefined): boolean {
  if (branch === undefined) return false
  const segment = branch.segments[0]
  if (segment === undefined || segment.kind !== 'js' || segment.form !== 'at-js') return false
  const raw = branch.raws[0]
  return raw !== undefined && !raw.startsWith('@')
}
