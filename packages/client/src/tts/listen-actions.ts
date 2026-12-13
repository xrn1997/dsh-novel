import type { Translate } from '../copy/index.js'
import { isPlayBusy } from './listen-readout.js'
import { pauseListening, resumeListening, ttsPlayer } from './player.js'
import { ttsErrorMessage } from './tts-error.js'

/**
 * 听书动作面的两个公共件：**异步动作的失败上报**与**播放/暂停的唯一判据**。
 *
 * 四个表面（阅读器条 / 迷你面板 / 迷你条 / 摸鱼停靠卡）各自画自己的皮，但「按下去该发生什么」
 * 必须同源：判据分叉过一次——键盘与指针在 loading 态下各调一半（`isPlayBusy` 的注释记着）。
 * 失败上报也各写各的 `void p.catch(...)`，四处措辞漂移没人看得出来；这里只留一个入口，皮自己
 * 决定报给谁（瞬态层 / 宿主回调 / Toast），措辞仍归 `ttsErrorMessage`。
 */

/** 把「本地化错误文案 + 上报口」装配成一个 `(error) => void`，交给 `runListen`。 */
export function listenErrorReporter(t: Translate, report: (message: string) => void): (error: unknown) => void {
  return (error) => {
    report(ttsErrorMessage(t, error))
  }
}

/** 起一个听书动作并接住失败：调用点不再自己写 `void … .catch(…)`。 */
export function runListen(pending: Promise<void>, report: (error: unknown) => void): void {
  void pending.catch(report)
}

/** 播放/暂停切换：判据只有 `isPlayBusy`（在放 ∨ 准备中），读的是当下状态而不是渲染快照。 */
export function toggleListenPlayback(): void {
  if (isPlayBusy(ttsPlayer.get())) pauseListening()
  else resumeListening()
}
