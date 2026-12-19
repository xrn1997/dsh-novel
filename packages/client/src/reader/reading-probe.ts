/**
 * 三种阅读模式共用一个位置探针（ADR-0127）。滚动测章节块，翻页取页内首段，摸鱼测舞台滚动区。
 * 起播和模式切换都按需读取当前章段，无需服务或事件总线。若只把几何计算移到 reader，
 * 仍让听书层持有探针或重新导出段落判据，阅读器注册和测量时就得反向依赖播放层。
 */

/** 阅读器提供的实时位置：章号 + 章内段号（0 基）。返 null = 此刻量不到（正文未渲染等）。 */
export type ReadingPosition = { chapterIndex: number; paragraphIndex: number }
export type ReadingProbe = () => ReadingPosition | null

let probe: ReadingProbe | null = null

export function setReadingProbe(next: ReadingProbe | null): void {
  probe = next
}

/** 布局随时可能变化，读取方拿到探针后再测量当前位置。 */
export function readingProbeNow(): ReadingProbe | null {
  return probe
}
