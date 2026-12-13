/** 章节导演的缺省值、配置形状与写回闸的纯判据（插件本体只编排）。 */
import { createHash } from 'node:crypto'
import type { TtsCastOrganizeSummary, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import { isNarratorSpeaker, isProtagonistSpeaker } from '@dsh-novel/shared/wire.js'
import type { BookGraphStore } from '../graph/book-graph-store.js'
import type { EntityConstraint, ResolvedEntity } from '../planner/types.js'
import type { PlanStore } from '../plan-store.js'
import type { DirectorLlmClient, DirectorLlmRoute } from './llm-bridge.js'
import type { DirectorPromptEntity } from './prompt.js'
import type { DirectorFragmentPatch } from './schema.js'

/** 导演总开关默认关闭：不把章节文本外送给宿主模型是缺省隐私姿态。 */
export const DEFAULT_TTS_DIRECTOR_ENABLED = false

/** 单次后台导演的硬超时：到点立刻 abort，规则版继续放，播放不被一次模型请求吊住。 */
export const DEFAULT_TTS_DIRECTOR_TIMEOUT_MS = 8000

/** 用户显式点击「AI 整理演员表」的最短等待预算（整批角色整理允许比后台复核更宽裕）。 */
export const DEFAULT_ORGANIZE_TIMEOUT_MS = 90_000

/** 单批送审的剧本对白上限：总字数同时受剧本预算钳制。 */
export const DEFAULT_TTS_DIRECTOR_MAX_FRAGMENTS = 40

/** 每次开章读到的活配置：开关、用户选定的模型路由、超时与单批上限。
 *  `route === null` = 未选服务商或模型：开启也不排任务（设置页在保存前就挡住这一档）。 */
export interface DirectorLiveConfig {
  enabled: boolean
  route: DirectorLlmRoute | null
  timeoutMs: number
  maxFragments: number
}

/** 当前书的角色名册与既有约束：都来自 `BookGraphStore` 的同一张快照。 */
export interface DirectorCatalog {
  entities: readonly DirectorPromptEntity[]
  constraints: readonly EntityConstraint[]
  /** 带有用户音色锁的实体键集合：导演级 exclude 不得剔除用户锁过的角色。 */
  protectedEntityIds?: ReadonlySet<string>
}

/** 整理回执的计数形状只住 wire（`TtsCastOrganizeSummary`）：这里只借一个名字，不另立一份。 */
export type DirectorOrganizeSummary = TtsCastOrganizeSummary

export interface ChapterDirectorDeps {
  planStore: PlanStore
  graphStore: BookGraphStore
  /** 每次排任务现查宿主的可选 `llm`，并把用户选定的路由交给它；缺席 = 不可用，不排任务。 */
  llm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
  /** 计时器缝（测试注入可控时钟）；缺省 `setTimeout`。 */
  after?: (ms: number, cb: () => void) => () => void
  now?: () => number
  warn?: (...args: unknown[]) => void
}

/** 导演最多只接受这一档以上的自信补丁；低于它的回执照样丢弃。 */
export const MIN_APPLIED_CONFIDENCE = 0.7
/** 应用补丁后的最低置信度：让 `isLowConfidence` 真正落下去，避免下一轮再送同一片。 */
export const APPLIED_CONFIDENCE_FLOOR = 0.8

export function defaultAfter(ms: number, cb: () => void): () => void {
  const handle = setTimeout(cb, ms)
  return () => {
    clearTimeout(handle)
  }
}

function canonicalName(value: string): string {
  return value.trim().replace(/^(?:global:|ch\d+:)/u, '')
}

function sameName(a: string, b: string): boolean {
  return canonicalName(a.trim()) === canonicalName(b.trim())
}

export function idHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

export function userTouchedPair(constraints: readonly EntityConstraint[], a: string, b: string): boolean {
  return constraints.some((constraint) => {
    if (constraint.source !== 'user') return false
    if (constraint.kind !== 'alias' && constraint.kind !== 'not-same') return false
    const ca = constraint.a
    const cb = constraint.b
    return sameName(ca, a) || sameName(ca, b) || (cb !== undefined && (sameName(cb, a) || sameName(cb, b)))
  })
}

export function userForbidsSpeakers(constraints: readonly EntityConstraint[], current: string, next: string): boolean {
  return constraints.some(
    (constraint) =>
      constraint.source === 'user' &&
      constraint.kind === 'not-same' &&
      ((sameName(constraint.a, current) && constraint.b !== undefined && sameName(constraint.b, next)) ||
        (sameName(constraint.a, next) && constraint.b !== undefined && sameName(constraint.b, current))),
  )
}

export function userLocksFragment(
  constraints: readonly EntityConstraint[],
  fragmentId: string,
  chapterIndex: number,
): boolean {
  return constraints.some(
    (constraint) =>
      constraint.source === 'user' &&
      constraint.kind === 'speaker-override' &&
      constraint.fragmentId === fragmentId &&
      (constraint.chapterIndex === undefined || constraint.chapterIndex === chapterIndex),
  )
}

/** 用户已表态的实体键（锁过音色 / 被人工约束引用过）：判据住 `entity-resolver` 的 `userProtectedKeys`，
 *  写侧与重放侧共用同一份——这里只补「旁白与主角恒受保护」这一条。 */
export function isUserProtectedEntity(entityId: string, protectedKeys: ReadonlySet<string>): boolean {
  if (isNarratorSpeaker(entityId) || isProtagonistSpeaker(entityId)) return true
  return protectedKeys.has(entityId.trim())
}

export interface SpeakerTarget {
  id: string
  name: string
}

export interface ScheduledSnapshot {
  text: string
  kind: TtsPlanFragment['kind']
}

export interface DirectorChangeSet {
  applicablePatches: DirectorFragmentPatch[]
  newEntities: ResolvedEntity[]
  constraints: EntityConstraint[]
  excludedSet: Set<string>
  summary: DirectorOrganizeSummary
}
