import { describe, expect, it } from 'vitest'
import { nextChapterIndex, nextLoadTarget, prunableChapters } from '../../../packages/client/src/reader/reader-load.js'

describe('nextChapterIndex（前向窗口：视口章之后第一个未载章）', () => {
  it('目录未就绪（空表）→ -1', () => {
    expect(nextChapterIndex([], 0)).toBe(-1)
  })
  it('全未载 → 从头开始（0）', () => {
    expect(nextChapterIndex([null, null, null], 0)).toBe(0)
  })
  it('视口章自己未载 → 就是要它', () => {
    expect(nextChapterIndex([null, null, null], 1)).toBe(1)
  })
  it('已载前缀 → 视口章之后第一个未载章', () => {
    expect(nextChapterIndex(['a', 'b', null, null], 1)).toBe(2)
  })
  it('目录直达跳章 → 从跳到的章继续往下读（不回头补前面的洞）', () => {
    expect(nextChapterIndex([null, null, 'c', null, null], 2)).toBe(3)
  })
  it('倒退跳章后预取跟着视口走，不跟最大已载章（否则读第 11 章末尾会接上第 51 章）', () => {
    const chapters = new Array<string | null>(60).fill(null)
    chapters[0] = 'a'
    chapters[1] = 'b'
    chapters[10] = 'k'
    chapters[50] = 'y'
    expect(nextChapterIndex(chapters, 10)).toBe(11)
  })
  it('读尽 → -1', () => {
    expect(nextChapterIndex(['a', 'b'], 1)).toBe(-1)
  })
  it('已载判据只问「在不在」：图文对象与文字串同等对待（载哪一章与正文形态无关）', () => {
    const rich = { kind: 'rich', documentId: 'd0', nodes: [] }
    const text = { kind: 'text', text: '正文' }
    expect(nextChapterIndex([rich, text, null], 1)).toBe(2)
    expect(nextChapterIndex([rich, text], 1)).toBe(-1)
    expect(nextLoadTarget(0, 500, { chapters: [rich, null], loading: null, from: 0 })).toBe(1)
  })
})

describe('nextLoadTarget（哨兵进预取区才加载，判据不看高度差）', () => {
  // 判据是「未载边界哨兵相对视口的 top」，不是容器 scrollHeight/scrollTop：宿主内容撑高布局下
  // 阅读器容器 clientHeight == scrollHeight 永不滚动，占位块又会把 scrollHeight 撑成整本书高，
  // 按高度差判两个方向都失效。签名里没有高度入参，类型层面就堵住那条回路。
  const chapters = ['a', null, null]

  it('在途有章 → 不加载（单在途槽，滚动风暴去重）', () => {
    expect(nextLoadTarget(0, 500, { chapters, loading: 1, from: 0 })).toBeNull()
  })
  it('读尽 → 不加载', () => {
    expect(nextLoadTarget(0, 500, { chapters: ['a', 'b'], loading: null, from: 1 })).toBeNull()
  })
  it('哨兵进「视口底 +2 屏」→ 加载下一未载章；恰好 2 屏 → 不加载（边界取严格小于）', () => {
    expect(nextLoadTarget(1500, 500, { chapters, loading: null, from: 0 })).toBeNull() // 1500 == 500 * (1+2)
    expect(nextLoadTarget(1499, 500, { chapters, loading: null, from: 0 })).toBe(1)
    expect(nextLoadTarget(0, 500, { chapters, loading: null, from: 0 })).toBe(1) // 哨兵在视口顶：首屏没填满，继续补
  })
  it('已滚过哨兵（top 为负）→ 仍然加载（用户跳过头了，把正文跟上）', () => {
    expect(nextLoadTarget(-2000, 500, { chapters, loading: null, from: 0 })).toBe(1)
  })
})

describe('prunableChapters（保留窗口 + 可视保护）', () => {
  const mounted = new Set(Array.from({ length: 14 }, (_, i) => i)) // 0..13

  it('前向超出 KEEP_AHEAD 且不可视 → 裁掉', () => {
    expect(prunableChapters(mounted, 20, 0, { behind: 6, ahead: 12 }, () => false)).toEqual([13])
  })

  it('前向超出上界但正被视口覆盖 → 不裁（极短章 + 高视口）', () => {
    expect(prunableChapters(mounted, 20, 0, { behind: 6, ahead: 12 }, (i) => i === 13)).toEqual([])
  })

  it('下界之外一律裁：可视保护只作用于前向上界（跳章后旧视口锚点会谎报可视）', () => {
    expect(prunableChapters(mounted, 20, 10, { behind: 2, ahead: 12 }, () => false)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(prunableChapters(mounted, 20, 10, { behind: 2, ahead: 12 }, (i) => i === 5)).toContain(5)
  })

  it('视口章本身未载 → 不裁（没有可裁的窗口）', () => {
    expect(prunableChapters(mounted, 20, 15, { behind: 6, ahead: 12 }, () => false)).toEqual([])
  })
})
