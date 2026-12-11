import type { CSSProperties, ReactNode } from 'react'
import { useCopy } from '../copy/index.js'
import { useStore } from '../app/store.js'
import { rangePercent } from '../app/util.js'
import { chapterProgressOf } from './listen-readout.js'
import { seekParagraph, ttsProgress } from './player.js'
import type { TtsPlayerState } from './player.js'

/**
 * 章内段滑杆的**唯一呈现**：只在阅读器内条上用（摸鱼台没有可拖滑杆，播放控制收在状态坞
 * 第四格的弹层里，`ADR-0129`）。
 * 只让这一小块订阅 `ttsProgress`——timeupdate 约每秒四发，由表面订阅会让整条连同设置卡重渲。
 * `chapterProgressOf` 的算式仍只住 `listen-readout.ts`，这里只取成品。
 */
export interface TtsSeekRowProps {
  st: TtsPlayerState
  hasSegments: boolean
  /** 外层容器的样式 class（条自己的位置与底色）；内部输入框仍用 `.novel-tts-range`。 */
  className: string
}

export function TtsSeekRow({ st, hasSegments, className }: TtsSeekRowProps): ReactNode {
  const t = useCopy()
  const progress = useStore(ttsProgress)
  if (!hasSegments) return null
  const chapter = chapterProgressOf(st, progress, t)
  // 连续 value 在末段念到段尾时会到 `count`，而滑杆 domain 是 0..count-1：不夹这一下受控值就超出 max。
  const value = Math.min(chapter.count - 1, Math.max(0, Math.floor(chapter.value)))
  return (
    <div className={className}>
      <input
        className="novel-tts-range"
        type="range"
        min={0}
        max={Math.max(0, chapter.count - 1)}
        step={1}
        aria-label={t('tts.seekChapter')}
        value={value}
        aria-valuetext={chapter.readout}
        title={chapter.readout}
        style={
          {
            '--novel-range-fill': chapter.count <= 1 ? '100%' : rangePercent(value, 0, chapter.count - 1),
          } as CSSProperties
        }
        onChange={(event) => {
          seekParagraph(Number(event.target.value))
        }}
      />
    </div>
  )
}
