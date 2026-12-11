import type { ReactNode } from 'react'
import type { TtsBookCastView, TtsEngineTier, TtsVoice } from '@dsh-novel/shared/wire.js'
import type { TtsCastGender } from '@dsh-novel/shared/cast-gender.js'

export interface TtsCastActiveFragment {
  fragmentId: string
  chapterIndex: number
  speakerId: string
  speakerName: string
  text: string
  /** 这一片是否降级成旁白音色（黄标；不弹阻塞框）。 */
  degradedReason?: string
}

export interface TtsCastDrawerProps {
  bookKey: string
  engineId: string
  /** 当前章号（可选）：触发 AI 整理时传入，优先结合本章节奏整理角色表。 */
  chapterIndex?: number
  /** 当前引擎档位：T0 只许单声，T1 到多声，T2 全开。 */
  tier: TtsEngineTier
  /** 当前引擎音色表：音色下拉与试听的候选。 */
  voices: readonly TtsVoice[]
  /** 当前章是否撞了音色预算（计划读数）。 */
  collisionBudgetExceeded?: boolean
  activeFragment: TtsCastActiveFragment | null
  /** 切回设置主视图（不关卡片）。 */
  onBack: () => void
  /** 容器顶栏已提供返回钮时隐藏内部重复返回栏。 */
  hideBackButton?: boolean
  /** 试听前让主播放让位（暂停或降音）：绝不与主播放叠音。 */
  onBeforeAudition?: () => void
  /** 写成功后的最新视图（容器可据此刷新读数）。 */
  onSaved?: (view: TtsBookCastView) => void
}

/** 改派按钮铺开上限：≤ 3 人用一行快选 chip，超出收进下拉，避免撑高固定区。 */
export const INLINE_REASSIGN_LIMIT = 3
/** 角色数达到此阈值时在列表顶部呈现过滤框。 */
export const SEARCH_THRESHOLD = 6

export function nextGenderOf(current: TtsCastGender): TtsCastGender {
  if (current === 'male') return 'female'
  if (current === 'female') return 'unknown'
  return 'male'
}

/** 没有显式覆盖时，第一击写「与规则推断相反」的方向：看到女却想改成男，不该先经过一次未知中性。 */
export function firstGenderOf(inferred: TtsCastGender): TtsCastGender {
  if (inferred === 'female') return 'male'
  if (inferred === 'male') return 'female'
  return 'male'
}

export function SelectChevron(): ReactNode {
  return (
    <svg className="novel-select-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  )
}
