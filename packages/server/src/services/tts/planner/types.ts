/**
 * 有声剧规划域的内部类型（Node 半纯逻辑层）。
 *
 * 这一层是 `/tts/plan` 路由与播放器之间的**私有契约**：全部是字面量联合与只读形状，
 * 不引 TS `enum`（`erasableSyntaxOnly`）。跨半形状只从 `shared/wire.ts` 取，不在本层再声明一份。
 *
 * 三条贯穿全层的值：
 * - 片段文本**无损**：`charStart`/`charEnd` 是段内偏移，切片拼回去逐字符等于原段；
 * - 实体 ID 带命名空间：`global:<名>` 与 `ch<章号>:<名>` 永不隐式合并；
 * - 低置信度不是失败：`isLowConfidence` 把「拿不准」交给导演复核，而不是硬猜。
 */

import { NARRATOR_ENTITY_ID, PROTAGONIST_DISPLAY_NAME, PROTAGONIST_I_ENTITY_ID } from '@dsh-novel/shared/wire.js'
import type { TtsCastAgeHint, TtsEmotionTag, TtsEngineTier, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { TtsCastGender } from '@dsh-novel/shared/cast-gender.js'

export { NARRATOR_ENTITY_ID, PROTAGONIST_DISPLAY_NAME, PROTAGONIST_I_ENTITY_ID }

/** 低于此置信度的归因标 `isLowConfidence`，供导演复核（不阻断播放）。 */
export const LOW_CONFIDENCE_THRESHOLD = 0.65

/** 角色块种类：旁白 / 出声对白 / 内心独白。 */
export type FragmentKind = 'narration' | 'dialogue' | 'inner-monologue'

/** 说话人归因来源：审计「为什么把这句话判给这个人」的唯一枚举。 */
export type AttributionSource =
  | 'explicit-verb'
  /** 中性动作标签（`摇了摇头：` / 收起玉笛）：结构成立但不是强说话动词，与 explicit-verb 分开审计。 */
  | 'action-tag'
  | 'ping-pong'
  | 'vocative'
  | 'monologue-neighbor'
  | 'carry'
  | 'user-override'
  | 'director-override'
  | 'fallback-narrator'

/** 性别三值：作提及线索时 `unknown` = 缺证；作显式覆盖时 = 中性表态。与浏览器半的 `TtsCastGender` 同一份。 */
export type EntityGender = TtsCastGender

/** 年龄档：只服务选角，不参与实体合并。与 wire 的 `TtsCastAgeHint` 同一份。 */
export type EntityAgeHint = TtsCastAgeHint

/** 年龄档的唯一运行时表（图谱落盘校验、导演回执校验与实体覆盖共用）。 */
export const AGE_HINTS: readonly EntityAgeHint[] = ['child', 'teen', 'adult', 'elder', 'unknown']

export function isAgeHint(value: unknown): value is EntityAgeHint {
  return typeof value === 'string' && (AGE_HINTS as readonly string[]).includes(value)
}

/** 十种固定情绪标签：`enum` 能力位按这张表映射，严禁临时造词。与 wire 的 `TtsEmotionTag` 同一份。 */
export type EmotionTag = TtsEmotionTag

/** 书级旁白基调：只影响停顿/语气，不改变角色归因。 */
export type BookNarrationTone = 'neutral' | 'suspense' | 'comedy' | 'warm' | 'epic'

/** 提及落的命名空间：全局人名 vs 无名章内临时角色。 */
export type MentionNamespace = 'global' | 'chapter'

/** 一次提及：`extractMentions` 的唯一产出，角色归因与实体图谱都从它读。 */
export interface MentionRecord {
  /** 原文表面串（含可能的称谓后缀，如「朱铁长老」）。 */
  surface: string
  /** 归一化后的名字（不含命名空间前缀）。 */
  normalizedKey: string
  namespace: MentionNamespace
  paragraphIndex: number
  /** 段内字符偏移（指向 surface 的首字符）。 */
  charOffset: number
  /** 是否落在成对引号内。 */
  inQuote: boolean
  /** 句法位置提示：主语 / 宾语 / 呼语 / 无。 */
  roleHint: 'subject' | 'object' | 'vocative' | 'none'
  genderHint: EntityGender
  ageHint: EntityAgeHint
  /** 上下文权重：显式归因看强动词，低权重只进备选集。 */
  contextWeight: number
}

/** 切分器的原子片段：`text` 含引号定界符，保证无损。 */
export interface RawFragment {
  /** 章内稳定 ID（同一段/同一序号的切分结果恒等，供用户约束精确重放）。 */
  id: string
  paragraphIndex: number
  /** 段内片段序号（从 0 起）。 */
  fragmentIndex: number
  charStart: number
  charEnd: number
  text: string
  kind: FragmentKind
  hasOpenQuote: boolean
  hasCloseQuote: boolean
}

/** 一条可重放的用户/导演约束。 */
export interface EntityConstraint {
  id: string
  /** `exclude-entity`：用户判定「这不是角色」，重放时整条连通分量从名册剔除、台词退回旁白。 */
  kind: 'alias' | 'not-same' | 'gender' | 'age' | 'speaker-override' | 'exclude-entity'
  a: string
  b?: string
  value?: string
  source: 'rule' | 'user' | 'director'
  weight: number
  chapterIndex?: number
  /** `speaker-override` 的精确目标（与 `RawFragment.id` 对齐）。 */
  fragmentId?: string
  /** 重放排序的稳定键：同权重约束按创建序应用。 */
  createdAt: number
}

/** 一条已生效的性别 / 年龄覆盖（用户或导演约束在重放期折出的有效值）。 */
export interface EntityOverride {
  gender?: EntityGender
  age?: EntityAgeHint
}

/** 并查集合并后的实体投影。 */
export interface ResolvedEntity {
  entityId: string
  displayName: string
  aliases: readonly string[]
  namespace: MentionNamespace
  mentionCount: number
  dialogueCount: number
  /** 投影后的性别分数：正=女性线索，负=男性线索；覆盖存在时是覆盖分，缺省时等于 `ruleGenderScore`。 */
  genderScore: number
  /** 只由本章提及线索累出的性别分；图谱落库只认这一格，覆盖不许写进累积分。 */
  ruleGenderScore?: number
  /** 只由规则提及线索累出的证据条数（男女线索都算）；用来区分「男女抵消」与「本章没线索」。 */
  ruleGenderMentions?: number
  /** 存在显式覆盖时如实记下（含 `unknown`）；`undefined` = 本章无覆盖，选角可按“无证据”回退历史。 */
  genderOverride?: EntityGender
  ageHint: EntityAgeHint
}

/** 归因面的中间结果：切分片段 + 说话人 + 置信度，尚未并入实体图谱。 */
export interface AttributedFragment {
  fragment: RawFragment
  speakerEntityId: string
  speakerDisplayName: string
  confidence: number
  attributionSource: AttributionSource
  isLowConfidence: boolean
}

/** 规划器输出的单个片段（`/tts/plan` 路由投影的源形状）。 */
export interface PlanFragmentDraft extends RawFragment {
  speakerEntityId: string
  speakerDisplayName: string
  confidence: number
  attributionSource: AttributionSource
  emotionTag: EmotionTag
  /** 已按能力位投影过的语气指令；`enum` 源只在命中枚举时出现。 */
  instruction?: string
  pauseBeforeMs: number
  pauseAfterMs: number
  isLowConfidence: boolean
}

/** 规划片段 → wire 投影的共有字段（选角路径再加 voiceId / instruction，其余完全一致）。 */
export function planFragmentOf(fragment: PlanFragmentDraft): TtsPlanFragment {
  return {
    id: fragment.id,
    paragraphIndex: fragment.paragraphIndex,
    fragmentIndex: fragment.fragmentIndex,
    charStart: fragment.charStart,
    charEnd: fragment.charEnd,
    text: fragment.text,
    kind: fragment.kind,
    speakerId: fragment.speakerEntityId,
    speakerName: fragment.speakerDisplayName,
    emotionTag: fragment.emotionTag,
    pauseBeforeMs: fragment.pauseBeforeMs,
    pauseAfterMs: fragment.pauseAfterMs,
    confidence: fragment.confidence,
    ...(fragment.isLowConfidence ? { isLowConfidence: true } : {}),
  }
}

/** 跨章携带：只允许相邻章接续；非相邻章一律冷启动。 */
export interface ChapterCarryState {
  inQuote: boolean
  lastSpeakerId: string | null
  pingPongPair: readonly [string, string] | null
  activeChapterIndex: number
}

/** 一章的完整规划草稿。 */
export interface ChapterPlanDraft {
  bookIdentityKey: string | null
  chapterIndex: number
  tier: TtsEngineTier
  profileFingerprint: string
  narrationTone: BookNarrationTone
  fragments: readonly PlanFragmentDraft[]
  entities: readonly ResolvedEntity[]
  nextCarry: ChapterCarryState
}
