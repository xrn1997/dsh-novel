import type { EntityConstraint } from '../planner/types.js'

/**
 * 名册准入：**视图层的纯函数判据，不落存储**。
 *
 * 全书图谱只记计数、从不淘汰；「这个实体够不够格进主表」是投影时的判据，不是磁盘状态。
 * 这样改判据即生效、旧图谱零迁移，且不影响「删除约束 → 重放 100% 回到原样」的语义。
 *
 * 证据顺序就是可信度顺序：
 * ① 说过话（`dialogueCount > 0`）——最强，配音本来就需要它；
 * ② 被至少提过两次——短链是角色识别最难的区间：一次提及的词多半是「姓 + 常用词」误抽；
 * ③ 用户已表态——锁过音色、或人工约束引用过它。
 *
 * 判不准的角色不是被丢弃：视图仍返回它们（`TtsCastEntityView.admitted === false`），
 * 由界面收进「未确认」区。低置信度是显式事实，不是被藏起来的猜测（`ADR-0132` 边界）。
 */

/** 进主表所需的最低全书提及数；只被提一次的名字进「未确认」。 */
export const ADMISSION_MIN_MENTIONS = 2

export interface AdmissionFacts {
  entityId: string
  mentionCount: number
  dialogueCount: number
  /** 任一引擎上有音色锁 = 用户已确认过这个人。 */
  hasVoiceLock: boolean
}

function referencedByUser(constraint: EntityConstraint, entityId: string): boolean {
  if (constraint.source !== 'user') return false
  return constraint.a === entityId
    || constraint.b === entityId
    || constraint.value === entityId
}

export function isAdmittedEntity(
  facts: AdmissionFacts,
  constraints: readonly EntityConstraint[],
): boolean {
  if (facts.dialogueCount > 0) return true
  if (facts.mentionCount >= ADMISSION_MIN_MENTIONS) return true
  if (facts.hasVoiceLock) return true
  return constraints.some((constraint) => referencedByUser(constraint, facts.entityId))
}