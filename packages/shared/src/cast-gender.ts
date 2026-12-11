/**
 * 选角性别的两半共用判据：视图分（[-1, 1]，正=女）到三值标签的映射与阈值只住这里。
 *
 * 图谱累积分、视图分与导演名册读的都是这一套口径；规划器给覆盖留的 ±100 权重属于重放排序，
 * 不是这套投影分（见 `planner/types.ts` 的 `ResolvedEntity.genderScore`）。
 */

/** 性别三值：作为显式覆盖时 `unknown` 是中性表态；作为提及线索时只表示缺证。 */
export type TtsCastGender = 'male' | 'female' | 'unknown'

/** 视图分到性别标签的阈值：绝对值不超过它按未知算。 */
export const TTS_CAST_GENDER_THRESHOLD = 0.25

/** 视图分（正=女、负=男）→ 三值标签。 */
export function genderOfCastScore(score: number): TtsCastGender {
  if (!Number.isFinite(score)) return 'unknown'
  if (score > TTS_CAST_GENDER_THRESHOLD) return 'female'
  if (score < -TTS_CAST_GENDER_THRESHOLD) return 'male'
  return 'unknown'
}

/** 显式覆盖 → 视图分：女 +1、男 -1、未知 0；没有覆盖时返回 undefined，让调用方保留原始累积分。 */
export function castGenderScoreOf(gender: TtsCastGender | undefined): number | undefined {
  if (gender === 'female') return 1
  if (gender === 'male') return -1
  if (gender === 'unknown') return 0
  return undefined
}

/** 性别投影分的公共钳位：非有限数按中性，其余钳到 [-1, 1]。 */
export function clampGenderScore(score: number): number {
  if (!Number.isFinite(score)) return 0
  return Math.max(-1, Math.min(1, score))
}
