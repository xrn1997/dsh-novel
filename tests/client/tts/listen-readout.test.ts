import { describe, expect, it } from 'vitest'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { chapterProgressOf } from '../../../packages/client/src/tts/listen-readout.js'
import type { ListenReadoutState } from '../../../packages/client/src/tts/listen-readout.js'

/**
 * 章内进度的字数加权：唯一那根章内进度条不变（ADR-0075），只把 `pct` 的算法从
 * 「段号均分」换成「已完成片字数 + 当前片字数 × 片内比例」；没有分片原料时退回旧算式。
 */

function state(patch: Partial<ListenReadoutState> = {}): ListenReadoutState {
  return {
    paragraphCount: 10,
    paragraphIndex: 3,
    paragraphText: '',
    rate: 1,
    timerChoice: null,
    timerEndAt: null,
    playing: true,
    loading: false,
    halt: null,
    segmentProgress: true,
    voiceTable: 'engine',
    ...patch,
  }
}

describe('chapterProgressOf：按字数加权平滑', () => {
  it('有分片原料时 pct = (completedChars + activeChars × ratio) / totalChars', () => {
    const got = chapterProgressOf(
      state({ totalChars: 100, completedChars: 40, activeFragmentChars: 20 }),
      { position: 5, duration: 10 },
      zhTranslate,
    )
    expect(got.ratio).toBe(0.5)
    expect(got.pct).toBeCloseTo(0.5) // (40 + 20 × 0.5) / 100
    // 段粒度滑杆的 value 仍是旧的段号 + 比例（同一条 value 的两种控件形态）
    expect(got.value).toBe(3.5)
  })

  it('MP3 未知总时长（duration 0）：pct 至少落在已完成字数上，不跳回 0', () => {
    const got = chapterProgressOf(
      state({ totalChars: 100, completedChars: 40, activeFragmentChars: 20 }),
      { position: 0, duration: 0 },
      zhTranslate,
    )
    expect(got.pct).toBeCloseTo(0.4)
  })

  it('超过总字数时夹到 1；没有分片原料时退回段号均分', () => {
    const over = chapterProgressOf(
      state({ totalChars: 100, completedChars: 90, activeFragmentChars: 40 }),
      { position: 10, duration: 10 },
      zhTranslate,
    )
    expect(over.pct).toBe(1)

    const legacy = chapterProgressOf(state(), { position: 5, duration: 10 }, zhTranslate)
    expect(legacy.pct).toBeCloseTo(3.5 / 10)
  })

  it('空章仍为 0（不是 NaN），即使带着分片原料', () => {
    const got = chapterProgressOf(
      state({ paragraphCount: 0, paragraphIndex: 0, totalChars: 100, completedChars: 40 }),
      { position: 5, duration: 10 },
      zhTranslate,
    )
    expect(got.pct).toBe(0)
  })
})
