import type { ReactNode } from 'react'
import { useCopy } from '../copy/index.js'
import { useStore } from '../app/store.js'
import { chapterProgressOf } from './listen-readout.js'
import { ttsProgress } from './player.js'
import type { TtsPlayerState } from './player.js'

/**
 * 章内进度的**只读呈现**：摸鱼台听书控制组底缘那条 2px 细线。
 *
 * 与 `TtsSeekRow` 的段滑杆吃同一个 `chapterProgressOf` 成品（`pct` / `readout`），这里不重算；
 * 线不响应点击 / 拖动、不进 Tab 圈——可拖的段滑杆只在阅读器听书条上，摸鱼台的段粒度导航仍由
 * 上一段 / 下一段 / 定位承担。位置读数不常显：悬停看 `title`，读屏拿 `aria-valuetext`。
 *
 * 自己订阅 `ttsProgress`：timeupdate 约每秒四发，由外层订阅会让整组控制钮连设置卡一起重渲。
 */
export interface TtsProgressLineProps {
  st: TtsPlayerState
  hasSegments: boolean
  /** 外层容器的样式 class（位置与底色归各自表面）；内部填充仍是这一条 `i`。 */
  className: string
}

export function TtsProgressLine({ st, hasSegments, className }: TtsProgressLineProps): ReactNode {
  const t = useCopy()
  const progress = useStore(ttsProgress)
  // 空章没有可落的段：摆一条 max=0 的假进度线等于假控件。
  if (!hasSegments) return null
  const chapter = chapterProgressOf(st, progress, t)
  const fill = (chapter.pct * 100).toFixed(1)
  return (
    <span
      className={className}
      role="progressbar"
      aria-label={t('tts.seekChapter')}
      aria-valuemin={0}
      aria-valuemax={chapter.count}
      aria-valuenow={Number(chapter.value.toFixed(2))}
      aria-valuetext={chapter.readout}
      title={chapter.readout}
    >
      <i style={{ width: `${fill}%` }} />
    </span>
  )
}