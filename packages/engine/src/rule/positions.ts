import type { Pos } from './ir.js'

/** 行首偏移表：第 1 行的行首是 0，其后每个 `\n` 的下一个偏移是一行行首。 */
export function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** offset → 行列；口径与 lexer 的 `advance` 一致（1 起、`\n` 行 +1 列归 1，其余列 +1）。 */
export function posAtOffset(lineStarts: readonly number[], offset: number): Pos {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const start = lineStarts[mid]
    if (start !== undefined && start <= offset) lo = mid
    else hi = mid - 1
  }
  const lineStart = lineStarts[lo] ?? 0
  return { offset, line: lo + 1, col: offset - lineStart + 1 }
}
