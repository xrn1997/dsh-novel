import { describe, expect, it } from 'vitest'
import { ADMISSION_MIN_MENTIONS, isAdmittedEntity } from '@dsh-novel/server/services/tts/graph/entity-admission.js'
import type { EntityConstraint } from '@dsh-novel/server/services/tts/planner/types.js'

/**
 * 准入是投影判据：说过话、被提过两次或用户已表态的实体进主表（`ADR-0134`）。
 * 用户表态的判据含「任一条 user 约束引用了它」——性别切换也走同一条，不另设第二份口径。
 */

function constraint(patch: Partial<EntityConstraint> = {}): EntityConstraint {
  return {
    id: 'user:gender:global:林三',
    kind: 'gender',
    a: 'global:林三',
    value: 'male',
    source: 'user',
    weight: Number.POSITIVE_INFINITY,
    createdAt: 1,
    ...patch,
  }
}

describe('名册准入：用户约束即表态', () => {
  const facts = {
    entityId: 'global:林三',
    mentionCount: ADMISSION_MIN_MENTIONS - 1,
    dialogueCount: 0,
    hasVoiceLock: false,
  }

  it('一次提及、没有对白：裸词不入选；用户性别约束引用后入选', () => {
    expect(isAdmittedEntity(facts, [])).toBe(false)
    expect(isAdmittedEntity(facts, [constraint()])).toBe(true)
  })

  it('导演来源或引用别的实体不算用户表态', () => {
    expect(isAdmittedEntity(facts, [constraint({ source: 'director' })])).toBe(false)
    expect(isAdmittedEntity(facts, [constraint({ a: 'global:苏晴' })])).toBe(false)
  })
})
