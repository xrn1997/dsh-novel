/**
 * 阅读位置探针的槽：阅读器注册「此刻看得见哪一章哪一段」，消费者在需要的那一刻现取——听书播放层的
 * 起播 / 定位，以及阅读会话在模式切换的同步栈里采的段落锚。
 * 挂载与读取跨特性和平共处：阅读器是生产者，消费方是播放层（`tts/listen-session.ts`）与会话的
 * 模式切换锚（`reader-session.ts`）。槽住 reader，听书侧只 import 读口——阅读器不反向依赖听书。**三种阅读方式各写自己的量法、共用一个槽**：
 * 滚动模式 `reader-binding` 量章节块、翻页模式 `BookStage` 交页内首段、摸鱼模式 `MoyuStage` 交舞台
 * 滚动区的段（注册点仍统一在 `ReaderView`）——「此刻在哪一章哪一段」不随模式变，播放层不认模式。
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
