import { describe, expect, it } from 'vitest'
import {
  contextMeterOf,
  estimateRevealSecondsOf,
  stepsCountOf,
} from '../../../src/client/moyu/metrics.js'

/**
 * 摸鱼统计口径的钉子：这些算式此前散在 `MoyuStage.tsx` 的渲染路径里，视图改一次就会
 * 悄悄漂一次；收进 `metrics.ts` 后由本文件钉住数值（视图只取成品读数）。
 */
describe('摸鱼统计口径（metrics）', () => {
  describe('轮数 → 步数', () => {
    it('一轮三工具步，空轮为零', () => {
      expect(stepsCountOf(0)).toBe(0)
      expect(stepsCountOf(1)).toBe(3)
      expect(stepsCountOf(2)).toBe(6)
    })

    it('负轮数与小数按四舍五入收敛（读数不出负数步）', () => {
      expect(stepsCountOf(-2)).toBe(0)
      // 2.4 与 2.6 分别落在 round 的两侧：2.4 → 2 轮、2.6 → 3 轮（还没到取整口径时才看得出差别）
      expect(stepsCountOf(2.4)).toBe(6)
      expect(stepsCountOf(2.5)).toBe(9)
      expect(stepsCountOf(2.6)).toBe(9)
    })
  })

  describe('揭示秒兜底估算', () => {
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

  describe('ContextMeter 三格 + 分母 / 百分比', () => {
    it('零章空书：分母为零时百分比报 0，不除零', () => {
      const meter = contextMeterOf({ chapterChars: [], currentChapter: 0, visited: new Set(), tocLength: 0 })
      expect(meter).toEqual({ body: 0, toc: 0, history: 0, used: 0, total: 0, percent: 0 })
    })

    it('当前章 + 目录块：已访问只有当前章时历史为零', () => {
      const meter = contextMeterOf({ chapterChars: [1000, 2000, 0], currentChapter: 0, visited: new Set([0]), tocLength: 3 })
      expect(meter.body).toBe(650)
      expect(meter.toc).toBe(60)
      expect(meter.history).toBe(0)
      expect(meter.used).toBe(710)
      expect(meter.total).toBe(2010)
      expect(meter.percent).toBe(35)
    })

    it('部分访问：已读的别的章进历史，未读章只进分母（已载正文字数）', () => {
      const meter = contextMeterOf({ chapterChars: [1000, 2000, 0], currentChapter: 0, visited: new Set([0, 1]), tocLength: 3 })
      expect(meter.history).toBe(1300)
      expect(meter.used).toBe(2010)
      expect(meter.total).toBe(2010)
      expect(meter.percent).toBe(100)
    })

    it('目录块超额：分母封顶按目录折算，百分比夹到 100', () => {
      const meter = contextMeterOf({ chapterChars: [10], currentChapter: 0, visited: new Set([0]), tocLength: 1000 })
      expect(meter.toc).toBe(20_000)
      expect(meter.body).toBe(7)
      expect(meter.used).toBe(20_007)
      expect(meter.total).toBe(20_007)
      expect(meter.percent).toBe(100)
    })

    it('空章恰是当前章：正文格为零，目录块仍占一格（与旧视图数值一致）', () => {
      const meter = contextMeterOf({ chapterChars: [0, 500], currentChapter: 0, visited: new Set([0]), tocLength: 2 })
      expect(meter.body).toBe(0)
      expect(meter.toc).toBe(40)
      expect(meter.used).toBe(40)
      expect(meter.total).toBe(365)
      expect(meter.percent).toBe(11)
    })
  })
})