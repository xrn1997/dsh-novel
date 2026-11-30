/**
 * 阅读位置探针的槽：阅读器挂载时注册「此刻看得见哪一章哪一段」，听书播放层在起播 / 定位那一刻现取。
 * 挂载与读取跨特性和平共处：阅读器是生产者（`reader-binding` / `ReaderView`），播放层是消费者
 * （`tts/listen-session.ts`）。槽住 reader，听书侧只 import 读口——阅读器不反向依赖听书。
 */

/** 阅读器提供的实时位置：章号 + 章内段号（0 基）。返 null = 此刻量不到（正文未渲染等）。 */
export type ReadingPosition = { chapterIndex: number; paragraphIndex: number }
export type ReadingProbe = () => ReadingPosition | null

let probe: ReadingProbe | null = null

export function setReadingProbe(next: ReadingProbe | null): void {
  probe = next
}

/** 播放层读当前探针（同模块；不对外承诺稳定的第二份状态）。 */
export function readingProbeNow(): ReadingProbe | null {
  return probe
}