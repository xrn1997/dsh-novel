import { describe, expect, it } from 'vitest'
import {
  MOYU_READ_CHARS_PER_MINUTE,
  averageChapterCharsOf,
  bookCharsOf,
  bookProgressOf,
  chapterFractionForView,
  chapterFractionOf,
  estimateRevealSecondsOf,
  remainingCharsOf,
  remainingMinutesOf,
} from '../../../packages/client/src/moyu/metrics.js'

/**
 * 摸鱼台状态坞读数口径的钉子：四格与三个弹层上屏的数字全部由 `metrics.ts` 换算，
 * 视图只取成品。这些算式改写一次就会让「剩 N 分钟 / 38%」悄悄漂一次，故钉数值与边界。
 */
describe('摸鱼台读数口径（metrics）', () => {
  describe('章内比例', () => {
    it('按段首累计字数算；第 0 段就是 0', () => {
      expect(chapterFractionOf([100, 100, 100, 100], 0)).toBe(0)
      expect(chapterFractionOf([100, 100, 100, 100], 2)).toBe(0.5)
      expect(chapterFractionOf([100, 100, 100, 100], 4)).toBe(1)
    })

    it('量不到位置（null）与空章都报 0，不除零', () => {
      expect(chapterFractionOf([100, 100], null)).toBe(0)
      expect(chapterFractionOf([], 3)).toBe(0)
      expect(chapterFractionOf([0, 0], 1)).toBe(0)
    })

    it('段号越界夹回 1（跳章未落版时的防御）', () => {
      expect(chapterFractionOf([50, 50], 99)).toBe(1)
      expect(chapterFractionOf([50, 50], -2)).toBe(0)
    })
  })

  describe('视图的章内比例（探针段号 + 贴底判据）', () => {
    const input = {
      hasChapterText: true,
      streaming: false,
      atChapterTail: false,
      lengths: [100, 100, 100],
      paragraphIndex: 1,
    }
    it('贴底 = 章尾：探针只给最后一段段首，滚到底也不报 2/3', () => {
      expect(chapterFractionForView({ ...input, atChapterTail: true })).toBe(1)
      // 贴底时连探针都没量到（null）也照样是章尾
      expect(chapterFractionForView({ ...input, atChapterTail: true, paragraphIndex: null })).toBe(1)
    })

    it('没贴底按探针段号；揭示中 / 无正文不认贴底', () => {
      expect(chapterFractionForView(input)).toBeCloseTo(1 / 3, 5)
      expect(chapterFractionForView({ ...input, atChapterTail: true, streaming: true })).toBeCloseTo(1 / 3, 5)
      // 没有正文（投影为空）时既没有段号也没有章尾可认
      expect(
        chapterFractionForView({
          ...input,
          atChapterTail: true,
          hasChapterText: false,
          lengths: [],
          paragraphIndex: null,
        }),
      ).toBe(0)
    })
  })

  describe('本章剩余分钟', () => {
    it('剩余字数除以阅读常数并向上取整', () => {
      expect(MOYU_READ_CHARS_PER_MINUTE).toBe(300)
      // 2340 字、读过 45%：剩 1287 字 → 4.29 分钟 → 5
      expect(remainingMinutesOf(2340, 0.45)).toBe(5)
      expect(remainingMinutesOf(3000, 0)).toBe(10)
    })

    it('读完（比例到 1）与空章都返 null，让调用方显示「已读完」而不是 0 分钟', () => {
      expect(remainingMinutesOf(2340, 1)).toBeNull()
      expect(remainingMinutesOf(0, 0)).toBeNull()
    })

    it('还剩一点字也至少报 1 分钟（不报 0）', () => {
      expect(remainingMinutesOf(3000, 0.99)).toBe(1)
      expect(remainingMinutesOf(1, 0)).toBe(1)
    })
  })

  describe('全书进度', () => {
    it('按当前位置算：章号 + 章内比例，除以总章数', () => {
      // (131 + 0.45) / 345 = 38.1% → 38
      expect(bookProgressOf(131, 0.45, 345)).toBe(38)
      expect(bookProgressOf(0, 0, 345)).toBe(0)
      expect(bookProgressOf(344, 1, 345)).toBe(100)
    })

    it('总章数为零报 0；越界夹到 0..100', () => {
      expect(bookProgressOf(3, 0.5, 0)).toBe(0)
      expect(bookProgressOf(999, 1, 345)).toBe(100)
      expect(bookProgressOf(-2, 0, 345)).toBe(0)
    })

    it('末章没读完不报 100：不然「全书 100%」和「本章还剩几分钟」同屏打架', () => {
      // 345 章书的末章（章号 344）刚开头：344/345 = 99.7% → 收成 99
      expect(bookProgressOf(344, 0, 345)).toBe(99)
      expect(bookProgressOf(344, 0.5, 345)).toBe(99)
      // 真读完（末章比例到 1）才是 100
      expect(bookProgressOf(344, 1, 345)).toBe(100)
    })
  })

  describe('平均章字数', () => {
    it('只数已载（>0）的章，四舍五入', () => {
      expect(averageChapterCharsOf([2000, 3000, 2500])).toBe(2500)
      expect(averageChapterCharsOf([0, 2000, 0, 3000, 0, 2501])).toBe(2500)
    })

    it('样本不足 3 章返 null：不拿一两个样本外推全书', () => {
      expect(averageChapterCharsOf([])).toBeNull()
      expect(averageChapterCharsOf([2000, 0])).toBeNull()
    })
  })

  describe('全书字数（约）', () => {
    it('平均章字数 × 总章数，四舍五入', () => {
      expect(bookCharsOf(2340, 345)).toBe(807300)
      expect(bookCharsOf(0, 345)).toBe(0)
      expect(bookCharsOf(1234.5, 2)).toBe(2469)
    })

    it('章数为 0 / 负数不产读数（目录没取到不等于「全书 0 字」）', () => {
      expect(bookCharsOf(100, 0)).toBeNull()
      expect(bookCharsOf(100, -3)).toBeNull()
    })
  })

  describe('剩余字数（约）与非有限数守卫', () => {
    it('剩余＝平均章字数 × 剩余章数（含章内剩余）', () => {
      // 345 - 131 - 0.45 = 213.55 → 2300 × 213.55
      expect(remainingCharsOf(2300, 131, 0.45, 345)).toBe(Math.round(2300 * 213.55))
      expect(remainingCharsOf(2300, 344, 1, 345)).toBe(0)
    })

    it('越界与 NaN / Infinity 均产安全有限值', () => {
      expect(remainingCharsOf(2300, 400, 0, 345)).toBe(0)
      expect(remainingCharsOf(2300, 0, 0, 0)).toBeNull()
      expect(chapterFractionOf([Number.NaN, 100], 1)).toBe(0)
      expect(chapterFractionOf([100, 100], Number.NaN)).toBe(0)
      expect(remainingMinutesOf(Number.NaN, 0.5)).toBeNull()
      expect(remainingMinutesOf(1200, Number.NaN)).toBe(4)
      expect(bookProgressOf(Number.NaN, Number.POSITIVE_INFINITY, 10)).toBe(0)
      expect(bookProgressOf(1, 0.5, Number.NaN)).toBe(0)
      expect(averageChapterCharsOf([Number.NaN, 100, 200, 300])).toBe(200)
      expect(bookCharsOf(Number.NaN, 10)).toBe(0)
      expect(remainingCharsOf(Number.POSITIVE_INFINITY, 0, 0, 10)).toBe(0)
    })
  })

  describe('揭示秒兜底估算（轨迹与轮读数用）', () => {
    it('空章与零字仍至少 1 秒（分母不置零）', () => {
      expect(estimateRevealSecondsOf(0)).toBe(1)
      expect(estimateRevealSecondsOf(-5)).toBe(1)
      expect(estimateRevealSecondsOf(1)).toBe(1)
    })

    it('按每秒 86 字取整（跨过半个字就进位）', () => {
      expect(estimateRevealSecondsOf(86)).toBe(1)
      expect(estimateRevealSecondsOf(87)).toBe(1)
      expect(estimateRevealSecondsOf(129)).toBe(2)
      expect(estimateRevealSecondsOf(172)).toBe(2)
      expect(estimateRevealSecondsOf(860)).toBe(10)
    })
  })
})
