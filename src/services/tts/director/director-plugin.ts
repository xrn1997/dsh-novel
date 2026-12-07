/**
 * 可选异步章节导演的缺省值与插件本体。
 *
 * 配置表 `src/config.ts` 只引这三个常量、不另写字面量——「缺省值只住消费模块」是配置缝的
 * 活规矩：`CONFIG_FIELDS` 给校验，消费方给缺省。导演默认关闭且只读当前章的低置信度片段，
 * 缺席宿主 `llm` 服务时整条路径静默不可用（绝不进 `inject`）。
 */

import { createHash } from 'node:crypto'
import type { TtsCastOrganizeSummary, TtsChapterPlan, TtsPlanFragment } from '../../../shared/wire.js'
import {
  isNarratorSpeaker,
  isProtagonistSpeaker,
  NARRATOR_DISPLAY_NAME,
  NARRATOR_ENTITY_ID,
  PROTAGONIST_DISPLAY_NAME,
  PROTAGONIST_I_ENTITY_ID,
} from '../../../shared/wire.js'
import {
  DirectorUnavailableError,
  DirectorUpstreamError,
  InvalidRequestError,
} from '../../http/errors.js'
import { log } from '../../http/log.js'
import type { BookGraphStore } from '../graph/book-graph-store.js'
import { excludedEntityIds, userGenderLockLookup, userProtectedKeys } from '../graph/entity-resolver.js'
import { normalizeEntityName } from '../planner/mention.js'
import type { EntityConstraint, ResolvedEntity } from '../planner/types.js'
import type { PlanStore } from '../plan-store.js'
import type { DirectorLlmClient, DirectorLlmRoute } from './llm-bridge.js'
import {
  buildDirectorPrompt,
  selectDirectorCandidates,
  type DirectorPromptEntity,
} from './prompt.js'
import {
  parseDirectorResponse,
  type DirectorFragmentPatch,
  type DirectorNewEntity,
  type DirectorParseResult,
} from './schema.js'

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
const MIN_APPLIED_CONFIDENCE = 0.7
/** 应用补丁后的最低置信度：让 `isLowConfidence` 真正落下去，避免下一轮再送同一片。 */
const APPLIED_CONFIDENCE_FLOOR = 0.8

function defaultAfter(ms: number, cb: () => void): () => void {
  const handle = setTimeout(cb, ms)
  return () => { clearTimeout(handle) }
}

function canonicalName(value: string): string {
  return value.trim().replace(/^(?:global:|ch\d+:)/u, '')
}

function sameName(a: string, b: string): boolean {
  return canonicalName(a.trim()) === canonicalName(b.trim())
}

function idHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

function userTouchedPair(constraints: readonly EntityConstraint[], a: string, b: string): boolean {
  return constraints.some((constraint) => {
    if (constraint.source !== 'user') return false
    if (constraint.kind !== 'alias' && constraint.kind !== 'not-same') return false
    const ca = constraint.a
    const cb = constraint.b
    return sameName(ca, a) || sameName(ca, b)
      || (cb !== undefined && (sameName(cb, a) || sameName(cb, b)))
  })
}

function userForbidsSpeakers(
  constraints: readonly EntityConstraint[], current: string, next: string,
): boolean {
  return constraints.some((constraint) => constraint.source === 'user'
    && constraint.kind === 'not-same'
    && ((sameName(constraint.a, current) && constraint.b !== undefined && sameName(constraint.b, next))
      || (sameName(constraint.a, next) && constraint.b !== undefined && sameName(constraint.b, current))))
}

function userLocksFragment(
  constraints: readonly EntityConstraint[], fragmentId: string, chapterIndex: number,
): boolean {
  return constraints.some((constraint) => constraint.source === 'user'
    && constraint.kind === 'speaker-override'
    && constraint.fragmentId === fragmentId
    && (constraint.chapterIndex === undefined || constraint.chapterIndex === chapterIndex))
}

/** 用户已表态的实体键（锁过音色 / 被人工约束引用过）：判据住 `entity-resolver` 的 `userProtectedKeys`，
 *  写侧与重放侧共用同一份——这里只补「旁白与主角恒受保护」这一条。 */
function isUserProtectedEntity(entityId: string, protectedKeys: ReadonlySet<string>): boolean {
  if (isNarratorSpeaker(entityId) || isProtagonistSpeaker(entityId)) return true
  return protectedKeys.has(entityId.trim())
}

interface SpeakerTarget {
  id: string
  name: string
}

interface ScheduledSnapshot {
  text: string
  kind: TtsPlanFragment['kind']
}

interface DirectorChangeSet {
  applicablePatches: DirectorFragmentPatch[]
  newEntities: ResolvedEntity[]
  constraints: EntityConstraint[]
  excludedSet: Set<string>
  summary: DirectorOrganizeSummary
}

/**
 * 零阻塞章节导演：`schedule` 只做「该不该跑」的同步判定与 fire-and-forget 起飞，
 * 规则计划已由门面返回；后台拿到模型回执后才尝试写回 `PlanStore`，任何失败都只 warn。
 * `organize` 提供显式按需整理入口（由用户在演员表点「AI 整理」触发）。
 *
 * 三条写回闸（缺一不可）：
 * ① `planKey` 仍在场且 `planVersion` 未被更新——用户纠错 / 参数变更会让旧计划出局；
 * ② 分片 id / 文本 / 类型与起飞时快照一致——不拿旧回执覆盖已重排的片单；
 * ③ 用户 `speaker-override` / `not-same` / 别名 / 音色锁先于导演——导演只有 `weight: 10` 的顾问权。
 * 时间轴字段（文本、段号、片序、字数偏移、停顿）一律不动，客户端只替换「尚未发起合成」的尾部。
 */
export class ChapterDirectorPlugin {
  private readonly planStore: PlanStore
  private readonly graphStore: BookGraphStore
  private readonly llm: ((route: DirectorLlmRoute) => DirectorLlmClient | undefined) | undefined
  private readonly after: (ms: number, cb: () => void) => () => void
  private readonly now: () => number
  private readonly warn: (...args: unknown[]) => void
  /** 「开着但没选模型」只 warn 一次：这是配置状态，不是每章都要刷的重复错误。 */
  private warnedMissingRoute = false
  /** 在途去重：同 `planKey` 不重复起飞；`finally` 清空。 */
  private readonly inFlight = new Map<string, Promise<void>>()
  /** 在途请求的取消控制器：`dispose()` 立即中止，卸载后不再继续 LLM 流。 */
  private readonly controllers = new Set<AbortController>()
  /** 还在途的计划键：卸载时要把它们的 `directorPending` 落回 false，别让「在跑」跨进程挂着。 */
  private readonly pendingPlanKeys = new Set<string>()
  /** 插件已卸载：晚到的模型回执只许丢弃，不许在卸载后再写图 / 计划。 */
  private disposed = false

  constructor(deps: ChapterDirectorDeps) {
    this.planStore = deps.planStore
    this.graphStore = deps.graphStore
    this.llm = deps.llm
    this.after = deps.after ?? defaultAfter
    this.now = deps.now ?? (() => Date.now())
    this.warn = deps.warn ?? ((...args: unknown[]) => { log.warn(...args) })
  }

  /**
   * 排一次后台导演。返回值 = 本次响应是否应带 `directorPending: true`：
   * false = 关闭 / 未选模型 / 宿主缺席 / 没有可复核片段（规则版就是最终版）；true = 已在途或刚起飞。
   */
  schedule(
    plan: TtsChapterPlan,
    config: DirectorLiveConfig,
    catalog: DirectorCatalog,
  ): boolean {
    if (!config.enabled) return false
    if (config.route === null) {
      if (!this.warnedMissingRoute) {
        this.warnedMissingRoute = true
        this.warn('章节导演已开启但没有选择模型（规则版照常）：请在设置里选择服务商与模型')
      }
      return false
    }
    const llm = this.llm?.(config.route)
    if (llm === undefined) return false
    if (selectDirectorCandidates(plan, config.maxFragments).length === 0) return false
    if (this.inFlight.has(plan.planKey)) return true
    const task: Promise<void> = this.run(plan, config, catalog, llm).catch((error: unknown) => {
      this.warn(`章节导演任务失败（保留规则版）：${plan.planKey}`, error)
    })
    this.inFlight.set(plan.planKey, task)
    this.pendingPlanKeys.add(plan.planKey)
    const settleSlot = (): void => {
      this.pendingPlanKeys.delete(plan.planKey)
      if (this.inFlight.get(plan.planKey) === task) this.inFlight.delete(plan.planKey)
    }
    // 两个分支都收口：warn 自身若抛（注入的日志缝），也不能把这里变成 unhandled rejection。
    void task.then(settleSlot, settleSlot)
    return true
  }

  /** 显式「AI 整理演员表」入口：受用户选定模型路线约束，产出五类图谱调整并递增 graphRevision。 */
  async organize(params: {
    plan: TtsChapterPlan
    config: DirectorLiveConfig
    catalog: DirectorCatalog
    signal?: AbortSignal
  }): Promise<DirectorOrganizeSummary> {
    if (this.isDisposed()) throw new DirectorUnavailableError('插件已卸载，无法执行 AI 整理')
    if (params.config.route === null) {
      throw new InvalidRequestError('请先在设置 → 听书 → 章节导演里选择服务商与模型')
    }
    const llm = this.llm?.(params.config.route)
    if (llm === undefined) {
      throw new DirectorUnavailableError('宿主未提供模型服务，无法执行 AI 整理')
    }

    const controller = new AbortController()
    this.controllers.add(controller)
    const onExternalAbort = (): void => {
      controller.abort(params.signal?.reason)
    }
    if (params.signal !== undefined) {
      if (params.signal.aborted) controller.abort(params.signal.reason)
      else params.signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const baseTimeout = Number.isFinite(params.config.timeoutMs) && params.config.timeoutMs > 0
      ? Math.trunc(params.config.timeoutMs)
      : DEFAULT_TTS_DIRECTOR_TIMEOUT_MS
    const timeoutMs = Math.max(baseTimeout, DEFAULT_ORGANIZE_TIMEOUT_MS)
    const timer: { cancel: (() => void) | null } = { cancel: null }
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer.cancel = this.after(timeoutMs, () => {
        controller.abort()
        reject(new DirectorUpstreamError(`AI 整理超时（${timeoutMs}ms）`))
      })
    })
    void timedOut.catch(() => undefined)

    let raw: string
    try {
      const prompt = buildDirectorPrompt({
        plan: params.plan,
        // 片段上限**照用户那一格**：文案承诺「AI 整理也共用这一格」，悄悄抬到 60 就是替用户放宽外送面
        maxFragments: params.config.maxFragments,
        entities: params.catalog.entities,
        mode: 'organize',
      })
      raw = await Promise.race([llm.complete(prompt.text, { signal: controller.signal }), timedOut])
    } catch (error: unknown) {
      if (params.signal?.aborted === true) throw error
      if (error instanceof DirectorUpstreamError) throw error
      throw new DirectorUpstreamError(error instanceof Error ? error.message : String(error))
    } finally {
      timer.cancel?.()
      this.controllers.delete(controller)
      if (params.signal !== undefined) {
        params.signal.removeEventListener('abort', onExternalAbort)
      }
    }

    if (this.isDisposed()) throw new DirectorUnavailableError('插件已卸载，AI 整理结果已丢弃')

    const validFragmentIds = new Set(params.plan.fragments.map((fragment) => fragment.id))
    const validEntityIds = this.entityIdSet(params.plan, params.catalog)
    // 写盘前的用户锁必须是**现状**而不是请求起飞时的快照：模型往返可达数十秒，
    // 期间用户完全可能刚切换过性别。重读落空（无图 / 读失败）才沿用 catalog 的约束。
    const graphKey = params.plan.storageKey ?? params.plan.identityKey ?? params.plan.bookKey
    const fresh = await this.graphStore.peekRecord(graphKey)
    if (this.isDisposed()) throw new DirectorUnavailableError('插件已卸载，AI 整理结果已丢弃')
    // 回执与取消可能同时到：取消是写盘前的硬闸（调度层只抑制响应，拦不住已落的约束）。
    if (params.signal?.aborted === true || controller.signal.aborted) {
      throw new DirectorUnavailableError('AI 整理已取消，结果未写入图谱')
    }
    // 写盘统一读现状：性别锁、剔除保护、别名与改派闸都不再各看一份请求起飞时的快照。
    const liveCatalog: DirectorCatalog = fresh === null
      ? params.catalog
      : { ...params.catalog, constraints: fresh.constraints }
    const genderLocked = userGenderLockLookup(
      liveCatalog.constraints,
      fresh === null ? validEntityIds : [...validEntityIds, ...Object.keys(fresh.entities)],
    )
    const parsed = parseDirectorResponse(raw, validFragmentIds, validEntityIds)
    if (parsed === null) {
      throw new DirectorUpstreamError('模型返回格式无效，未能整理演员表')
    }
    if (parsed.droppedPatches > 0 || parsed.droppedAliases > 0 || parsed.droppedExcludes > 0
      || parsed.droppedNewEntities > 0 || parsed.droppedGenderUpdates > 0) {
      this.warn(`AI 整理丢弃无效条目（patch:${parsed.droppedPatches}, alias:${parsed.droppedAliases}, exclude:${parsed.droppedExcludes}, new:${parsed.droppedNewEntities}, gender:${parsed.droppedGenderUpdates}）`)
    }

    const changes = this.buildDirectorChanges(params.plan, parsed, liveCatalog, validEntityIds, genderLocked)
    if (changes.newEntities.length > 0 || changes.constraints.length > 0) {
      await this.graphStore.applyDirectorBatch(
        graphKey,
        { entities: changes.newEntities, constraints: changes.constraints },
        { bumpRevision: true },
      )
    }
    return changes.summary
  }

  /** 测试与卸载等待面：等在途任务全部收口（生产不依赖它，`schedule` 已 fire-and-forget）。 */
  async settle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight.values()])
    }
  }

  /** 卸载终点：先封写回闸并立即中止在途 LLM 请求，晚到回执不准再写 `tts-graph/` 与计划缓存。 */
  private isDisposed(): boolean {
    return this.disposed
  }

  dispose(): void {
    this.disposed = true
    for (const controller of this.controllers) {
      controller.abort(new Error('director-disposed'))
    }
    this.controllers.clear()
    // 在途计划的「复核中」旗标随卸载落回 false：否则缓存里的计划会一直带着 true 被复听取走
    for (const planKey of this.pendingPlanKeys) {
      this.planStore.patch(planKey, (live) => live.directorPending === true
        ? { ...live, directorPending: false }
        : live)
    }
    this.pendingPlanKeys.clear()
  }

  /** 在途任务数（测试断言去重；生产不读）。 */
  get inFlightCount(): number {
    return this.inFlight.size
  }

  private async run(
    plan: TtsChapterPlan,
    config: DirectorLiveConfig,
    catalog: DirectorCatalog,
    llm: DirectorLlmClient,
  ): Promise<void> {
    if (this.isDisposed()) return
    const controller = new AbortController()
    this.controllers.add(controller)
    const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.trunc(config.timeoutMs)
      : DEFAULT_TTS_DIRECTOR_TIMEOUT_MS
    const timer: { cancel: (() => void) | null } = { cancel: null }
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer.cancel = this.after(timeoutMs, () => {
        controller.abort()
        reject(new Error(`章节导演超时（${timeoutMs}ms）`))
      })
    })
    // 竞速的两只 promise 都要有观察者：超时若晚于正常回执落地，不能变成 unhandled rejection。
    void timedOut.catch(() => undefined)
    let raw: string
    try {
      const prompt = buildDirectorPrompt({
        plan,
        maxFragments: config.maxFragments,
        entities: catalog.entities,
        mode: 'review',
      })
      raw = await Promise.race([llm.complete(prompt.text, { signal: controller.signal }), timedOut])
    } catch (error: unknown) {
      if (!this.isDisposed()) {
        this.warn(`章节导演没有可用回执（保留规则版）：${plan.planKey}`, error)
        this.clearPending(plan)
      }
      return
    } finally {
      timer.cancel?.()
      this.controllers.delete(controller)
    }

    // 卸载后的迟到回执：一行都不写（图、计划都随插件生命周期作废）。
    if (this.isDisposed()) return
    const latest = this.planStore.get(plan.planKey)
    if (latest === null || latest.planVersion !== plan.planVersion) return
    const validFragmentIds = new Set(plan.fragments.map((fragment) => fragment.id))
    const validEntityIds = this.entityIdSet(plan, catalog)
    const parsed = parseDirectorResponse(raw, validFragmentIds, validEntityIds)
    if (parsed === null) {
      this.warn(`章节导演回执不是合法 JSON 对象（保留规则版）：${plan.planKey}`)
      this.clearPending(plan)
      return
    }
    const droppedTotal = parsed.droppedPatches + parsed.droppedAliases
      + parsed.droppedNewEntities + parsed.droppedExcludes + parsed.droppedGenderUpdates
    if (droppedTotal > 0) {
      this.warn(`章节导演回执丢弃无效条目（其余照常）：patch:${parsed.droppedPatches}, alias:${parsed.droppedAliases}, new:${parsed.droppedNewEntities}, exclude:${parsed.droppedExcludes}, gender:${parsed.droppedGenderUpdates}；${plan.planKey}`)
    }
    const graphKey = plan.storageKey ?? plan.identityKey ?? plan.bookKey
    // 同显式整理：写盘前重读现状；后台路径的请求快照同样可能落后于用户此间的性别切换。
    const fresh = await this.graphStore.peekRecord(graphKey)
    if (this.isDisposed()) return
    const liveCatalog: DirectorCatalog = fresh === null
      ? catalog
      : { ...catalog, constraints: fresh.constraints }
    const genderLocked = userGenderLockLookup(
      liveCatalog.constraints,
      fresh === null ? validEntityIds : [...validEntityIds, ...Object.keys(fresh.entities)],
    )
    const changes = this.buildDirectorChanges(plan, parsed, liveCatalog, validEntityIds, genderLocked)
    if (changes.applicablePatches.length === 0
      && changes.newEntities.length === 0
      && changes.constraints.length === 0) {
      this.clearPending(plan)
      return
    }
    try {
      if (changes.newEntities.length > 0 || changes.constraints.length > 0) {
        await this.graphStore.applyDirectorBatch(
          graphKey,
          { entities: changes.newEntities, constraints: changes.constraints },
          { bumpRevision: false },
        )
      }
    } catch (error: unknown) {
      this.warn(`章节导演约束写入失败（保留规则版）：${plan.planKey}`, error)
      this.clearPending(plan)
      return
    }

    // 写图期间可能发生插件卸载、用户纠错或换参：已卸载/失效计划一律不落回。
    if (this.isDisposed()) return
    const current = this.planStore.get(plan.planKey)
    if (current === null || current.planVersion !== plan.planVersion) {
      // 约束已经写进图谱、计划却已作废：顾问约束不许留下来当长期噪音
      await this.revertDirectorConstraints(graphKey, changes.constraints)
      return
    }
    const snapshots = new Map<string, ScheduledSnapshot>(
      plan.fragments.map((fragment) => [fragment.id, { text: fragment.text, kind: fragment.kind }]),
    )
    const applied = this.applyPatches(
      current, changes.applicablePatches, snapshots, liveCatalog, changes.newEntities, changes.excludedSet,
    )
    if (!applied.changed) {
      this.clearPending(plan)
      return
    }
    this.planStore.patch(plan.planKey, (live) => live.planVersion !== current.planVersion
      ? live
      : {
          ...live,
          planVersion: live.planVersion + 1,
          directorPending: false,
          fragments: applied.fragments,
        })
  }

  private entityIdSet(plan: TtsChapterPlan, catalog: DirectorCatalog): Set<string> {
    const ids = new Set<string>([NARRATOR_ENTITY_ID, PROTAGONIST_I_ENTITY_ID])
    for (const entity of catalog.entities) ids.add(entity.speakerId)
    for (const item of plan.castSummary) ids.add(item.speakerId)
    for (const fragment of plan.fragments) ids.add(fragment.speakerId)
    return ids
  }

  private resolveSpeaker(
    patch: DirectorFragmentPatch,
    catalog: DirectorCatalog,
    fragments: readonly TtsPlanFragment[],
    cast: TtsChapterPlan['castSummary'],
    newEntities: readonly Pick<ResolvedEntity, 'entityId' | 'displayName'>[] = [],
  ): SpeakerTarget | undefined {
    if (isNarratorSpeaker(patch.speakerId) || isNarratorSpeaker(patch.speakerName)) {
      return { id: NARRATOR_ENTITY_ID, name: NARRATOR_DISPLAY_NAME }
    }
    if (patch.speakerId !== undefined) {
      const entity = catalog.entities.find((candidate) => candidate.speakerId === patch.speakerId)
      if (entity !== undefined) return { id: entity.speakerId, name: entity.displayName }
      const added = newEntities.find((candidate) => candidate.entityId === patch.speakerId)
      if (added !== undefined) return { id: added.entityId, name: added.displayName }
      const castItem = cast.find((candidate) => candidate.speakerId === patch.speakerId)
      if (castItem !== undefined) return { id: castItem.speakerId, name: castItem.speakerName }
      const fragmentItem = fragments.find((fragment) => fragment.speakerId === patch.speakerId)
      if (fragmentItem !== undefined) return { id: fragmentItem.speakerId, name: fragmentItem.speakerName }
      if (patch.speakerId === PROTAGONIST_I_ENTITY_ID) {
        return { id: PROTAGONIST_I_ENTITY_ID, name: patch.speakerName ?? PROTAGONIST_DISPLAY_NAME }
      }
    }
    const name = patch.speakerName
    if (name === undefined) return undefined
    const entity = catalog.entities.find((candidate) => candidate.displayName === name
      || candidate.aliases.some((alias) => alias === name))
    if (entity !== undefined) return { id: entity.speakerId, name: entity.displayName }
    const addedByName = newEntities.find((candidate) => candidate.displayName === name)
    if (addedByName !== undefined) return { id: addedByName.entityId, name: addedByName.displayName }
    const item = cast.find((candidate) => candidate.speakerName === name)
    if (item !== undefined) return { id: item.speakerId, name: item.speakerName }
    const known = fragments.find((fragment) => fragment.speakerName === name && !isNarratorSpeaker(fragment.speakerId))
    if (known !== undefined) return { id: known.speakerId, name: known.speakerName }
    return undefined
  }

  private resolveAliasEndpoint(
    raw: string,
    catalog: DirectorCatalog,
    fragments: readonly TtsPlanFragment[],
    cast: TtsChapterPlan['castSummary'],
    newEntities: readonly Pick<ResolvedEntity, 'entityId' | 'displayName'>[],
  ): { id: string; known: boolean } {
    const trimmed = raw.trim()
    const exactEntity = catalog.entities.find((e) => e.speakerId === trimmed || e.displayName === trimmed)
    if (exactEntity !== undefined) return { id: exactEntity.speakerId, known: true }
    const added = newEntities.find((e) => e.entityId === trimmed || e.displayName === trimmed)
    if (added !== undefined) return { id: added.entityId, known: true }
    const castItem = cast.find((c) => c.speakerId === trimmed || c.speakerName === trimmed)
    if (castItem !== undefined) return { id: castItem.speakerId, known: true }
    const frag = fragments.find((f) => !isNarratorSpeaker(f.speakerId)
      && (f.speakerId === trimmed || f.speakerName === trimmed))
    if (frag !== undefined) return { id: frag.speakerId, known: true }
    // 新别名端按原样落约束（重放时 `canonicalKey` 会把它折成 `global:<名>` 并建行），但至少一端必须是
    // 已知实体：两端都认不出来 = 模型凭空编的一对名字，落盘只会在名册里多两行 0 提及的幽灵
    return { id: trimmed, known: false }
  }

  private buildDirectorChanges(
    plan: TtsChapterPlan,
    parsed: DirectorParseResult,
    catalog: DirectorCatalog,
    validEntityIds: ReadonlySet<string>,
    genderLocked: (entityId: string) => boolean,
  ): DirectorChangeSet {
    const applicablePatches = parsed.patches.filter((patch) => patch.confidence >= MIN_APPLIED_CONFIDENCE)
    const alreadyExcluded = excludedEntityIds(catalog.constraints, catalog.protectedEntityIds, validEntityIds)
    const protectedKeys = userProtectedKeys(catalog.constraints, catalog.protectedEntityIds, validEntityIds)

    // ① 软剔除建议（永不压过用户音色锁或用户约束）
    const excludedSet = new Set<string>()
    const excludeConstraints: EntityConstraint[] = []
    for (const candidateId of parsed.excludeEntities) {
      if (isUserProtectedEntity(candidateId, protectedKeys)) continue
      if (alreadyExcluded.has(candidateId) || excludedSet.has(candidateId)) continue
      excludedSet.add(candidateId)
      excludeConstraints.push({
        id: `director:exclude:${idHash(candidateId)}`,
        kind: 'exclude-entity',
        a: candidateId,
        source: 'director',
        weight: 10,
        createdAt: this.now(),
      })
    }

    // ② 新发现实体（已在名册 / 已被剔除的跳过）
    const acceptedNewDrafts: DirectorNewEntity[] = []
    for (const candidate of parsed.newEntities) {
      const entityId = `global:${normalizeEntityName(candidate.name)}`
      if (validEntityIds.has(entityId) || alreadyExcluded.has(entityId) || excludedSet.has(entityId)) continue
      acceptedNewDrafts.push(candidate)
    }

    const newEntityTargets = acceptedNewDrafts.map((item) => ({
      entityId: `global:${normalizeEntityName(item.name)}`,
      displayName: item.name,
      draft: item,
    }))
    const newDialogueCounts = new Map<string, number>()
    for (const patch of applicablePatches) {
      const target = this.resolveSpeaker(patch, catalog, plan.fragments, plan.castSummary, newEntityTargets)
      if (target !== undefined) {
        newDialogueCounts.set(target.id, (newDialogueCounts.get(target.id) ?? 0) + 1)
      }
    }
    const newEntities: ResolvedEntity[] = newEntityTargets.map(({ entityId, displayName, draft }) => {
      const dialogueCount = newDialogueCounts.get(entityId) ?? 0
      return {
        entityId,
        displayName,
        aliases: [displayName],
        namespace: 'global',
        mentionCount: Math.max(1, dialogueCount),
        dialogueCount,
        genderScore: draft.gender === 'female' ? 1 : draft.gender === 'male' ? -1 : 0,
        ageHint: draft.ageHint ?? 'unknown',
      }
    })

    // ③ 别名建议
    const aliasConstraints: EntityConstraint[] = []
    for (const alias of parsed.aliases) {
      const a = this.resolveAliasEndpoint(alias.a, catalog, plan.fragments, plan.castSummary, newEntities)
      const b = this.resolveAliasEndpoint(alias.b, catalog, plan.fragments, plan.castSummary, newEntities)
      if (!a.known && !b.known) continue
      if (a.id === b.id || excludedSet.has(a.id) || excludedSet.has(b.id)) continue
      if (userTouchedPair(catalog.constraints, alias.a, alias.b)
        || userTouchedPair(catalog.constraints, a.id, b.id)) {
        continue
      }
      aliasConstraints.push({
        id: `director:alias:${idHash(a.id, b.id)}`,
        kind: 'alias',
        a: a.id,
        b: b.id,
        source: 'director',
        weight: 10,
        chapterIndex: plan.chapterIndex,
        createdAt: this.now(),
      })
    }

    // ④ 说话人覆盖约束
    const speakerConstraints: EntityConstraint[] = []
    for (const patch of applicablePatches) {
      if (userLocksFragment(catalog.constraints, patch.fragmentId, plan.chapterIndex)) continue
      // 落盘的是**解析后的规范实体键**，不是模型原始字符串：章内角色（`chN:名`）若按裸名存，
      // 下次重放会被 `keyOfConstraintValue` 折成 `global:名`，不相干章节的同名角色就被焊死。
      const target = this.resolveSpeaker(patch, catalog, plan.fragments, plan.castSummary, newEntities)
      if (target === undefined) continue
      if (!isNarratorSpeaker(target.id) && excludedSet.has(target.id)) continue
      speakerConstraints.push({
        id: `director:speaker:${idHash(plan.planKey, patch.fragmentId)}`,
        kind: 'speaker-override',
        a: target.id,
        value: target.id,
        fragmentId: patch.fragmentId,
        chapterIndex: plan.chapterIndex,
        source: 'director',
        weight: 10,
        createdAt: this.now(),
      })
    }

    // ⑤ 性别修正约束（不覆写用户已显式纠过的性别）
    const genderConstraints: EntityConstraint[] = []
    for (const item of parsed.genderUpdates) {
      if (excludedSet.has(item.entityId) || alreadyExcluded.has(item.entityId)) continue
      if (genderLocked(item.entityId)) continue
      genderConstraints.push({
        id: `director:gender:${idHash(item.entityId)}`,
        kind: 'gender',
        a: item.entityId,
        value: item.gender,
        source: 'director',
        weight: 10,
        createdAt: this.now(),
      })
    }

    const constraints = [...excludeConstraints, ...aliasConstraints, ...speakerConstraints, ...genderConstraints]
    return {
      applicablePatches,
      newEntities,
      constraints,
      excludedSet,
      summary: {
        addedEntities: newEntities.length,
        mergedAliases: aliasConstraints.length,
        excludedEntities: excludeConstraints.length,
        updatedGenders: genderConstraints.length,
        patchedFragments: speakerConstraints.length,
      },
    }
  }

  private applyPatches(
    plan: TtsChapterPlan,
    patches: readonly DirectorFragmentPatch[],
    snapshots: ReadonlyMap<string, ScheduledSnapshot>,
    catalog: DirectorCatalog,
    newEntities: readonly ResolvedEntity[],
    excludedSet: ReadonlySet<string>,
  ): { fragments: TtsPlanFragment[]; changed: boolean } {
    const byId = new Map(patches.map((patch) => [patch.fragmentId, patch]))
    let changed = false
    const fragments = plan.fragments.map((fragment) => {
      const patch = byId.get(fragment.id)
      const snapshot = snapshots.get(fragment.id)
      const locked = userLocksFragment(catalog.constraints, fragment.id, plan.chapterIndex)
      if (patch === undefined || snapshot === undefined) {
        if (!locked && excludedSet.has(fragment.speakerId)) {
          changed = true
          const fellBack: TtsPlanFragment = {
            ...fragment,
            speakerId: NARRATOR_ENTITY_ID,
            speakerName: NARRATOR_DISPLAY_NAME,
          }
          delete fellBack.voiceId
          return fellBack
        }
        return fragment
      }
      // 起飞后片单如果被重排 / 改写，旧回执不再对应这一片：不动它。
      if (snapshot.text !== fragment.text || snapshot.kind !== fragment.kind) return fragment
      const next: TtsPlanFragment = { ...fragment }
      let touched = false
      if (!locked) {
        const target = this.resolveSpeaker(patch, catalog, plan.fragments, plan.castSummary, newEntities)
        if (target !== undefined && target.id !== fragment.speakerId
          && !excludedSet.has(target.id)
          && !userForbidsSpeakers(catalog.constraints, fragment.speakerId, target.id)) {
          next.speakerId = target.id
          next.speakerName = target.name
          // 改派说话人 = 换角色音色：`voiceId` 是选角按**原**说话人算出来的占位指派，留着它
          // 会让新说话人继续用旧音色念。目标角色本章有指派就接过来，没有就落回旁白缺省。
          const targetVoice = isNarratorSpeaker(target.id)
            ? undefined
            : plan.castSummary.find((item) => item.speakerId === target.id)?.voiceId
          if (targetVoice === undefined) delete next.voiceId
          else next.voiceId = targetVoice
          touched = true
        } else if (excludedSet.has(next.speakerId)) {
          next.speakerId = NARRATOR_ENTITY_ID
          next.speakerName = NARRATOR_DISPLAY_NAME
          delete next.voiceId
          touched = true
        }
      }
      const emotion = patch.emotionTag
      if (emotion !== undefined && emotion !== fragment.emotionTag) {
        next.emotionTag = emotion
        // 旧指令按旧情绪生成；情绪换了还留着它只会让引擎念出相反的语气。删掉，让引擎回默认。
        delete next.instruction
        touched = true
      }
      if (!touched) return fragment
      next.confidence = Math.max(fragment.confidence, patch.confidence, APPLIED_CONFIDENCE_FLOOR)
      delete next.isLowConfidence
      changed = true
      return next
    })
    return { fragments, changed }
  }

  private clearPending(plan: TtsChapterPlan): void {
    const current = this.planStore.get(plan.planKey)
    if (current === null || current.planVersion !== plan.planVersion) return
    this.planStore.patch(plan.planKey, (live) => live.planVersion === current.planVersion
      ? { ...live, directorPending: false }
      : live)
  }

  /** 回滚本轮写入的导演约束；只删 director 源，用户同 id 约束不受影响。 */
  private async revertDirectorConstraints(
    storageKey: string,
    constraints: readonly EntityConstraint[],
  ): Promise<void> {
    for (const constraint of constraints) {
      try {
        await this.graphStore.removeDirectorConstraint(storageKey, constraint.id)
      } catch (error: unknown) {
        this.warn(`章节导演约束回滚失败（保留该条顾问约束）：${constraint.id}`, error)
      }
    }
  }
}