import { beforeEach, describe, expect, it } from 'vitest'
import {
  isMoyuRevealed,
  markMoyuRevealed,
  moyuRevealMemoryOf,
  moyuRevealSecondsOf,
  resetMoyuRevealForTests,
} from '../../../src/client/moyu/reveal.js'

describe('摸鱼揭示台账', () => {
  beforeEach(() => { resetMoyuRevealForTests() })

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
})