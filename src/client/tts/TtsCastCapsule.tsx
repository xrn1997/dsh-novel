import type { ReactNode } from 'react'
import { NARRATOR_DISPLAY_NAME, NARRATOR_ENTITY_ID } from '../../shared/wire.js'
import { useCopy } from '../copy/index.js'
import type { TtsCastActiveFragment } from './TtsCastDrawer.js'
import type { CastCapsuleReadout } from './listen-readout.js'
import type { TtsPlayerState } from './player.js'

/**
 * 从当前会话提取演员表「当前分片」目标（四表面共用，绝不各写抄本）：
 * 优先取 `activeFragmentText`（真实单句台词），缺席时回退 `paragraphText`；旁白片虽不标
 * 具体角色名，但只要有 `activeFragmentId` 也能一键改派给正确说话人。
 */
export function activeFragmentOf(st: TtsPlayerState): TtsCastActiveFragment | null {
  if (st.activeFragmentId === null) return null
  const text = st.activeFragmentText ?? st.paragraphText
  if (text === '') return null
  return {
    fragmentId: st.activeFragmentId,
    chapterIndex: st.chapterIndex,
    speakerId: st.activeSpeakerId ?? NARRATOR_ENTITY_ID,
    speakerName: st.activeSpeakerName ?? NARRATOR_DISPLAY_NAME,
    text,
    ...(st.activeDegradedReason === null ? {} : { degradedReason: st.activeDegradedReason }),
  }
}

export interface TtsCastCapsuleProps {
  capsule: CastCapsuleReadout
  /** 收起态迷你条等窄容器用：只显示说话人短名，完整情绪与提示留给 title / aria-label。 */
  compact?: boolean
  onClick: () => void
}

/**
 * 说话人 / 情绪胶囊（阅读器条 / 迷你胶囊 / 迷你边栏 / 摸鱼控制器共用）：
 * 点击直达演员表；降级为旁白时旁侧亮黄标 `!` 并配完整无障碍提示。
 */
export function TtsCastCapsule({ capsule, compact = false, onClick }: TtsCastCapsuleProps): ReactNode {
  const t = useCopy()
  const label = compact ? capsule.shortText : capsule.text
  return (
    <button
      type="button"
      className={compact ? 'novel-tts-cast-capsule sm' : 'novel-tts-cast-capsule'}
      aria-label={capsule.ariaLabel}
      title={capsule.ariaLabel}
      onClick={onClick}
    >
      <span className="novel-tts-cast-capsule-text">{label}</span>
      {capsule.degraded
        ? (
          <span
            className="novel-tts-cast-warn"
            title={t('tts.cast.degradedWarning')}
            aria-label={t('tts.cast.degradedWarning')}
          >
            !
          </span>
        )
        : null}
    </button>
  )
}
