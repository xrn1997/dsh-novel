import { beforeEach, describe, expect, it } from 'vitest'
import {
  isMoyuRevealed,
  markMoyuRevealed,
  moyuRevealMemoryOf,
  moyuRevealSecondsOf,
  resetMoyuRevealForTests,
} from '../../../packages/client/src/moyu/reveal.js'

describe('摸鱼揭示台账', () => {
  beforeEach(() => {
    resetMoyuRevealForTests()
  })

  it('记过的章就是已揭示：重进不再要求流一遍，耗时原样取回', () => {
    const memory = moyuRevealMemoryOf('book-a')
    expect(isMoyuRevealed(memory, 3)).toBe(false)
    markMoyuRevealed(memory, 3, 7)
    expect(isMoyuRevealed(memory, 3)).toBe(true)
    expect(moyuRevealSecondsOf(memory, 3)).toBe(7)
    expect(moyuRevealSecondsOf(memory, 4)).toBeUndefined()
  })

  it('按书分开：另一本书的同一章序不共享', () => {
    markMoyuRevealed(moyuRevealMemoryOf('book-a'), 0, 2)
    expect(isMoyuRevealed(moyuRevealMemoryOf('book-b'), 0)).toBe(false)
  })

  it('耗时至少 1 秒并取整（与假时钟读数同口径）', () => {
    const memory = moyuRevealMemoryOf('book-a')
    markMoyuRevealed(memory, 0, 0.2)
    expect(moyuRevealSecondsOf(memory, 0)).toBe(1)
    markMoyuRevealed(memory, 0, 12.6)
    expect(moyuRevealSecondsOf(memory, 0)).toBe(13)
  })

  it('同一本书每次拿到同一份台账（写一处、读到处）', () => {
    expect(moyuRevealMemoryOf('book-a')).toBe(moyuRevealMemoryOf('book-a'))
  })

  it('台账有界：按访问顺序只留最近 16 本，最久未访问的被淘汰（已揭示记录随之重来）', () => {
    const first = moyuRevealMemoryOf('book-0')
    markMoyuRevealed(first, 0, 3)
    // 再访问 16 本：加上 book-0 共 17 本，上限 16，最早那本被挤掉。
    for (let index = 1; index <= 16; index += 1) moyuRevealMemoryOf(`book-${index}`)
    const reloaded = moyuRevealMemoryOf('book-0')
    expect(reloaded).not.toBe(first)
    expect(isMoyuRevealed(reloaded, 0)).toBe(false)
  })

  it('台账命中即刷新访问顺序：近期读过的书不会被后进的书挤掉', () => {
    const pinned = moyuRevealMemoryOf('book-pinned')
    markMoyuRevealed(pinned, 2, 5)
    for (let index = 1; index <= 15; index += 1) moyuRevealMemoryOf(`book-${index}`)
    // 第 16 本新书到来前再访问一次 pinned：它是最远一端之前被摸过，淘汰的不是它。
    expect(moyuRevealMemoryOf('book-pinned')).toBe(pinned)
    moyuRevealMemoryOf('book-late')
    expect(moyuRevealMemoryOf('book-pinned')).toBe(pinned)
    expect(isMoyuRevealed(moyuRevealMemoryOf('book-pinned'), 2)).toBe(true)
  })
})
