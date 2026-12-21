/** 实体键与展示名的唯一实现：归因约束（planner）与实体图谱（graph）共用，避免两份键规则漂移。 */
import { isProtagonistSpeaker, NARRATOR_DISPLAY_NAME, PROTAGONIST_DISPLAY_NAME } from '@dsh-novel/shared/wire.js'
import { NARRATOR_ENTITY_ID, PROTAGONIST_I_ENTITY_ID } from './types.js'
import type { MentionRecord } from './types.js'
import { normalizeEntityName } from './mention.js'

/** 提及记录 → 命名空间键（`global:<名>` / `ch<章>:<名>`，主角「我」固定为占位键）。 */
export function keyOfMention(mention: MentionRecord, chapterIndex: number): string {
  if (isProtagonistSpeaker(mention.normalizedKey)) return PROTAGONIST_I_ENTITY_ID
  const normalized = normalizeEntityName(mention.normalizedKey)
  return mention.namespace === 'global' ? `global:${normalized}` : `ch${chapterIndex}:${normalized}`
}

/** 命名空间键 → 人类可读展示名（去命名空间前缀；旁白 / 主角用固定显示名）。 */
export function displayOfKey(key: string): string {
  if (key === NARRATOR_ENTITY_ID) return NARRATOR_DISPLAY_NAME
  if (key === PROTAGONIST_I_ENTITY_ID) return PROTAGONIST_DISPLAY_NAME
  if (key.startsWith('global:')) return key.slice('global:'.length)
  const match = /^ch\d+:(.*)$/u.exec(key)
  return match?.[1] ?? key
}
