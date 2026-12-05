/**
 * 可选异步章节导演的缺省值与插件本体。
 *
 * 配置表 `src/config.ts` 只引这三个常量、不另写字面量——「缺省值只住消费模块」是配置缝的
 * 活规矩：`CONFIG_FIELDS` 给校验，消费方给缺省。导演默认关闭且只读当前章的低置信度片段，
 * 缺席宿主 `llm` 服务时整条路径静默不可用（绝不进 `inject`）。
 */

import { createHash } from 'node:crypto'
import type { TtsChapterPlan, TtsPlanFragment } from '../../../shared/wire.js'
import {
  isNarratorSpeaker, PROTAGONIST_DISPLAY_NAME, PROTAGONIST_I_ENTITY_ID,
} from '../../../shared/wire.js'
import { log } from '../../http/log.js'
import type { BookGraphStore } from '../graph/book-graph-store.js'
import type { EntityConstraint } from '../planner/types.js'
import type { PlanStore } from '../plan-store.js'
import type { DirectorLlmClient } from './llm-bridge.js'
import {
  buildDirectorPrompt,
  selectDirectorCandidates,
  type DirectorPromptEntity,
} from './prompt.js'
import { parseDirectorResponse, type DirectorFragmentPatch } from './schema.js'

/** 导演总开关默认关闭：不把章节文本外送给宿主模型是缺省隐私姿态。 */
export const DEFAULT_TTS_DIRECTOR_ENABLED = false

/** 单次后台导演的硬超时：到点立刻 abort，规则版继续放，播放不被一次模型请求吊住。 */
export const DEFAULT_TTS_DIRECTOR_TIMEOUT_MS = 8000

/** 单批送审的片段上限：只截低置信度窗口，整章全本不进 prompt。 */
export const DEFAULT_TTS_DIRECTOR_MAX_FRAGMENTS = 40

/** 每次开章读到的活配置三格（`ttsDirectorEnabled` / `-TimeoutMs` / `-MaxFragments`）。 */
export interface DirectorLiveConfig {
  enabled: boolean
  timeoutMs: number
  maxFragments: number
}

/** 当前书的角色名册与既有约束：都来自 `BookGraphStore` 的同一张快照。 */
export interface DirectorCatalog {
  entities: readonly DirectorPromptEntity[]
  constraints: readonly EntityConstraint[]
}

export interface ChapterDirectorDeps {
  planStore: PlanStore
  graphStore: BookGraphStore
  /** 每次排任务现查宿主可选 `llm`；缺席 = 不可用，不排任务。 */
  llm?: () => DirectorLlmClient | undefined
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

interface SpeakerTarget {
  id: string
  name: string
}

interface ScheduledSnapshot {
  text: string
  kind: TtsPlanFragment['kind']
}

/**
 * 零阻塞章节导演：`schedule` 只做「该不该跑」的同步判定与 fire-and-forget 起飞，
 * 规则计划已由门面返回；后台拿到模型回执后才尝试写回 `PlanStore`，任何失败都只 warn。
 *
 * 三条写回闸（缺一不可）：
 * ① `planKey` 仍在场且 `planVersion` 未被更新——用户纠错 / 参数变更会让旧计划出局；
 * ② 分片 id / 文本 / 类型与起飞时快照一致——不拿旧回执覆盖已重排的片单；
 * ③ 用户 `speaker-override` / `not-same` / 别名先于导演——导演只有 `weight: 10` 的顾问权。
 * 时间轴字段（文本、段号、片序、字数偏移、停顿）一律不动，客户端只替换「尚未发起合成」的尾部。
 */
export class ChapterDirectorPlugin {
  private readonly planStore: PlanStore
  private readonly graphStore: BookGraphStore
  private readonly llm: (() => DirectorLlmClient | undefined) | undefined
  private readonly after: (ms: number, cb: () => void) => () => void
  private readonly now: () => number
  private readonly warn: (...args: unknown[]) => void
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
   * false = 关闭 / 宿主缺席 / 没有可复核片段（规则版就是最终版）；true = 已在途或刚起飞。
   */
  schedule(
    plan: TtsChapterPlan,
    paragraphs: readonly string[],
    config: DirectorLiveConfig,
    catalog: DirectorCatalog,
  ): boolean {
    if (!config.enabled) return false
    const llm = this.llm?.()
    if (llm === undefined) return false
    if (selectDirectorCandidates(plan, config.maxFragments).length === 0) return false
    if (this.inFlight.has(plan.planKey)) return true
    const task: Promise<void> = this.run(plan, paragraphs, config, catalog, llm).catch((error: unknown) => {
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
    paragraphs: readonly string[],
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
        paragraphs,
        maxFragments: config.maxFragments,
        entities: catalog.entities,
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
    if (parsed.droppedPatches > 0) {
      this.warn(`章节导演回执丢弃 ${parsed.droppedPatches} 条非法补丁（其余照常）：${plan.planKey}`)
    }
    const applicable = parsed.patches.filter((patch) => patch.confidence >= MIN_APPLIED_CONFIDENCE)
    if (applicable.length === 0 && parsed.aliases.length === 0) {
      this.clearPending(plan)
      return
    }

    const constraints = this.constraintsFor(plan, applicable, parsed.aliases, catalog)
    const graphKey = plan.storageKey ?? plan.identityKey ?? plan.bookKey
    if (constraints.length > 0) {
      try {
        await this.graphStore.appendDirectorConstraints(graphKey, constraints)
      } catch (error: unknown) {
        this.warn(`章节导演约束写入失败（保留规则版）：${plan.planKey}`, error)
        this.clearPending(plan)
        return
      }
    }

    // 写图期间可能发生插件卸载、用户纠错或换参：已卸载/失效计划一律不落回。
    if (this.isDisposed()) return
    const current = this.planStore.get(plan.planKey)
    if (current === null || current.planVersion !== plan.planVersion) {
      // 约束已经写进图谱、计划却已作废：顾问约束不许留下来当长期噪音
      await this.revertDirectorConstraints(graphKey, constraints)
      return
    }
    const snapshots = new Map<string, ScheduledSnapshot>(
      plan.fragments.map((fragment) => [fragment.id, { text: fragment.text, kind: fragment.kind }]),
    )
    const applied = this.applyPatches(current, applicable, snapshots, catalog)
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
    const ids = new Set<string>([PROTAGONIST_I_ENTITY_ID])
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
  ): SpeakerTarget | undefined {
    if (patch.speakerId !== undefined && !isNarratorSpeaker(patch.speakerId)) {
      const entity = catalog.entities.find((candidate) => candidate.speakerId === patch.speakerId)
      if (entity !== undefined) return { id: entity.speakerId, name: entity.displayName }
      const castItem = cast.find((candidate) => candidate.speakerId === patch.speakerId)
      if (castItem !== undefined) return { id: castItem.speakerId, name: castItem.speakerName }
      const fragmentItem = fragments.find((fragment) => fragment.speakerId === patch.speakerId)
      if (fragmentItem !== undefined) return { id: fragmentItem.speakerId, name: fragmentItem.speakerName }
      if (patch.speakerId === PROTAGONIST_I_ENTITY_ID) {
        return { id: PROTAGONIST_I_ENTITY_ID, name: patch.speakerName ?? PROTAGONIST_DISPLAY_NAME }
      }
    }
    const name = patch.speakerName
    if (name === undefined || isNarratorSpeaker(name)) return undefined
    const entity = catalog.entities.find((candidate) => candidate.displayName === name
      || candidate.aliases.some((alias) => alias === name))
    if (entity !== undefined) return { id: entity.speakerId, name: entity.displayName }
    const item = cast.find((candidate) => candidate.speakerName === name)
    if (item !== undefined) return { id: item.speakerId, name: item.speakerName }
    const known = fragments.find((fragment) => fragment.speakerName === name && !isNarratorSpeaker(fragment.speakerId))
    if (known !== undefined) return { id: known.speakerId, name: known.speakerName }
    return undefined
  }

  private applyPatches(
    plan: TtsChapterPlan,
    patches: readonly DirectorFragmentPatch[],
    snapshots: ReadonlyMap<string, ScheduledSnapshot>,
    catalog: DirectorCatalog,
  ): { fragments: TtsPlanFragment[]; changed: boolean } {
    const byId = new Map(patches.map((patch) => [patch.fragmentId, patch]))
    let changed = false
    const fragments = plan.fragments.map((fragment) => {
      const patch = byId.get(fragment.id)
      const snapshot = snapshots.get(fragment.id)
      if (patch === undefined || snapshot === undefined) return fragment
      // 起飞后片单如果被重排 / 改写，旧回执不再对应这一片：不动它。
      if (snapshot.text !== fragment.text || snapshot.kind !== fragment.kind) return fragment
      const next: TtsPlanFragment = { ...fragment }
      let touched = false
      if (!userLocksFragment(catalog.constraints, fragment.id, plan.chapterIndex)) {
        const target = this.resolveSpeaker(patch, catalog, plan.fragments, plan.castSummary)
        if (target !== undefined && target.id !== fragment.speakerId
          && !userForbidsSpeakers(catalog.constraints, fragment.speakerId, target.id)) {
          next.speakerId = target.id
          next.speakerName = target.name
          // 改派说话人 = 换角色音色：`voiceId` 是选角按**原**说话人算出来的占位指派，留着它
          // 会让新说话人继续用旧音色念。目标角色本章有指派就接过来，没有就落回旁白缺省。
          const targetVoice = plan.castSummary.find((item) => item.speakerId === target.id)?.voiceId
          if (targetVoice === undefined) delete next.voiceId
          else next.voiceId = targetVoice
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

  private constraintsFor(
    plan: TtsChapterPlan,
    patches: readonly DirectorFragmentPatch[],
    aliases: readonly { a: string; b: string }[],
    catalog: DirectorCatalog,
  ): EntityConstraint[] {
    const out: EntityConstraint[] = []
    for (const alias of aliases) {
      if (userTouchedPair(catalog.constraints, alias.a, alias.b)) continue
      out.push({
        id: `director:alias:${idHash(alias.a, alias.b)}`,
        kind: 'alias',
        a: alias.a,
        b: alias.b,
        source: 'director',
        weight: 10,
        chapterIndex: plan.chapterIndex,
        createdAt: this.now(),
      })
    }
    for (const patch of patches) {
      if (userLocksFragment(catalog.constraints, patch.fragmentId, plan.chapterIndex)) continue
      // 落盘的是**解析后的规范实体键**，不是模型原始字符串：章内角色（`chN:名`）若按裸名存，
      // 下次重放会被 `keyOfConstraintValue` 折成 `global:名`，不相干章节的同名角色就被焊死。
      const target = this.resolveSpeaker(patch, catalog, plan.fragments, plan.castSummary)
      if (target === undefined) continue
      out.push({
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
    return out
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