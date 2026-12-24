import { createHash, randomUUID } from 'node:crypto'
import type { ResolvedConfig } from '../../config.js'
import { BookNotOnShelfError, InvalidRequestError, TtsSynthesisError } from '../http/errors.js'
import { log } from '../http/log.js'
import type { Shelf } from '../local/shelf.js'
import { castGenderScoreOf, genderOfCastScore } from '@dsh-novel/shared/cast-gender.js'
import { chapterContentToText, splitParagraphs } from '@dsh-novel/shared/chapter-text.js'
import { NARRATOR_ENTITY_ID, isTtsMode, ttsModesForTier } from '@dsh-novel/shared/wire.js'
import type {
  BookIdentity,
  CancelReceipt,
  ChapterContent,
  TtsBookCastView,
  TtsCastConstraintBody,
  TtsCastConstraintView,
  TtsCastEntityView,
  TtsCastOrganizeBody,
  TtsCastOrganizeResult,
  TtsCastPutBody,
  TtsChapterPlan,
  TtsDramaExportStartBody,
  TtsDramaExportView,
  TtsMode,
  TtsPlanFragment,
  TtsSourceProfile,
  TtsVoice,
} from '@dsh-novel/shared/wire.js'
import { detectBookNarrationTone } from '../tts/planner/emotion.js'
import { planChapter } from '../tts/planner/chapter-planner.js'
import { planFragmentOf } from '../tts/planner/types.js'
import type { EntityConstraint, EntityGender, ResolvedEntity } from '../tts/planner/types.js'
import { SlotCaster } from '../tts/casting/slot-caster.js'
import { DramaExportBusyError, planDramaSegments } from '../tts/drama-export.js'
import type { DramaAudioResource, DramaExportStart, DramaVoiceEntity } from '../tts/drama-export.js'
import { buildPlanKey } from '../tts/plan-store.js'
import type { PlanStore } from '../tts/plan-store.js'
import { BookGraphStore, storageKeyOf } from '../tts/graph/book-graph-store.js'
import type { BookDerivedStateCoordinator } from './book-derived-state.js'
import type { BookGraphRecord } from '../tts/graph/book-graph-store.js'
import { identityOf } from '../tts/book-identity.js'
import { isAdmittedEntity } from '../tts/graph/entity-admission.js'
import { canonicalKey, effectiveEntityOverrideLookup, excludedEntityIds } from '../tts/graph/entity-resolver.js'
import type { ChapterDirectorPlugin, DirectorCatalog } from '../tts/director/director-plugin.js'
import type { DirectorPromptEntity } from '../tts/director/prompt.js'
import type { DirectorLlmRoute } from '../tts/director/llm-bridge.js'
import { requireTtsParts, type TtsParts } from '../tts/tts.js'
import type { DramaExporter } from '../tts/drama-export.js'
function directorRouteOf(live: ResolvedConfig): DirectorLlmRoute | null {
  const provider = live.ttsDirectorProvider?.trim() ?? ''
  const model = live.ttsDirectorModel?.trim() ?? ''
  return provider === '' || model === '' ? null : { provider, model }
}

/** 已锁定任意引擎音色的实体集合：用户主动选过音色的角色受保护，不被导演级 exclude 剔除。 */
function lockedEntityIdsOf(record: BookGraphRecord): Set<string> {
  const locked = new Set<string>()
  for (const entity of Object.values(record.entities)) {
    const locks = entity.lockedVoicesByEngine
    if (locks !== undefined && Object.keys(locks).length > 0) locked.add(entity.entityId)
  }
  return locked
}

/** 视图与导演名册共用的有效性别读数：显式覆盖按单位方向值覆盖，其余沿用图谱累积分。 */
function effectiveGenderScore(rawScore: number, overrideGender?: EntityGender): number {
  return castGenderScoreOf(overrideGender) ?? rawScore
}

/** 用户性别切换的稳定约束 id：同一实体反复切换覆盖同一行，不把纠错账刷成流水。 */
function userGenderConstraintId(entityId: string): string {
  return `user:gender:${canonicalKey(entityId)}`
}

/** 角色图谱 → 导演 prompt 的名册（只四格；高频角色优先，上限与 prompt 层一致）。
 *  `includeUnconfirmed`（显式「AI 整理」）单独给未确认候选留配额：整理要清理的正是这些一次性误抽，
 *  若按「已确认优先」排在 60 名开外，长书上它们会被整批裁掉——整理就只剩主表可看。 */
function directorCatalogOf(graph: BookGraphRecord, opts?: { includeUnconfirmed?: boolean }): DirectorCatalog {
  const protectedEntityIds = lockedEntityIdsOf(graph)
  const excluded = excludedEntityIds(graph.constraints, protectedEntityIds, Object.keys(graph.entities))
  const includeUnconfirmed = opts?.includeUnconfirmed === true
  const byMention = (
    a: { mentionCount: number; entityId: string },
    b: { mentionCount: number; entityId: string },
  ): number => b.mentionCount - a.mentionCount || a.entityId.localeCompare(b.entityId)
  const admittedOf = (entity: { entityId: string; mentionCount: number; dialogueCount: number }): boolean =>
    isAdmittedEntity(
      {
        entityId: entity.entityId,
        mentionCount: entity.mentionCount,
        dialogueCount: entity.dialogueCount,
        hasVoiceLock: protectedEntityIds.has(entity.entityId),
      },
      graph.constraints,
    )
  const visible = Object.values(graph.entities).filter(
    (entity) => entity.entityId !== NARRATOR_ENTITY_ID && !excluded.has(entity.entityId),
  )
  const admitted: typeof visible = []
  const unconfirmed: typeof visible = []
  for (const entity of visible) (admittedOf(entity) ? admitted : unconfirmed).push(entity)
  admitted.sort(byMention)
  unconfirmed.sort(byMention)
  const picked = includeUnconfirmed ? [...unconfirmed.slice(0, ORGANIZE_CANDIDATE_QUOTA), ...admitted] : admitted
  const overrideOf = effectiveEntityOverrideLookup(graph.constraints, Object.keys(graph.entities))
  const candidates = picked.slice(0, 60).map((entity): DirectorPromptEntity => {
    const score = effectiveGenderScore(entity.genderScore, overrideOf(entity.entityId).gender)
    return {
      speakerId: entity.entityId,
      displayName: entity.displayName,
      aliases: [...entity.aliases],
      gender: genderOfCastScore(score),
    }
  })
  return { entities: candidates, constraints: graph.constraints, protectedEntityIds }
}

function clampTtsMode(mode: TtsMode, tier: TtsSourceProfile['tier']): TtsMode {
  const allowed = ttsModesForTier(tier)
  return allowed.includes(mode) ? mode : (allowed[allowed.length - 1] ?? 'single')
}

/**
 * `(profile, mode)` → 这一章真正用于规划的档案：`mode` 已被钳到引擎档位以内，
 * 它必须同时决定**规划档位与指令能力**，不能只当一个展示标签。
 * - `single`：T0 快速旁路，整段单声旁白（不切角色、无指令）；
 * - `multi`：T1 多角色分片（不逐片下发指令）；
 * - `expressive`：保留引擎画像（只有 T2 才可能出指令）。
 * 指纹沿用引擎画像：模式已进计划键，不在这里造第二份能力事实。
 */
function effectiveProfileOf(profile: TtsSourceProfile, mode: TtsMode): TtsSourceProfile {
  if (mode === 'single') return { ...profile, tier: 'T0', instructionKind: 'none' }
  if (mode === 'multi') return { ...profile, tier: 'T1', instructionKind: 'none' }
  return profile
}

/** 指令再按画像收一道（规划器已投影过，这里防计划来源漂移）：none 丢、enum 只留命中 id。 */
function instructionWithinProfile(instruction: string | undefined, profile: TtsSourceProfile): string | undefined {
  if (instruction === undefined || instruction.trim() === '') return undefined
  if (profile.instructionKind === 'free') return instruction
  if (profile.instructionKind === 'enum' && profile.instructionEnumIds?.includes(instruction) === true) {
    return instruction
  }
  return undefined
}

const ORGANIZE_CANDIDATE_QUOTA = 30

export interface TtsPlanDeps {
  live: ResolvedConfig
  shelf: Shelf
  graphStore: BookGraphStore
  planStore: PlanStore
  tts: TtsParts | null
  director: ChapterDirectorPlugin
  dramaExporter: DramaExporter
  assertCanStart(): void
  derived: BookDerivedStateCoordinator
  getChapterContent: (
    sourceId: string,
    bookKey: string,
    chIndex: number,
    opts?: { refresh?: boolean },
  ) => Promise<ChapterContent>
}

/** 章节计划、选角与整章导出：只依赖活配置、书架、图谱/计划存储、导演与正文读口。 */
export class TtsPlan {
  private readonly deps: TtsPlanDeps
  /** 每本书（storageKey + 引擎作用域）一只选角滑窗：A/B 书交替规划互不重置；容量小 LRU，淘汰只丢「近期别声」记忆。 */
  private readonly slotCasters = new Map<string, SlotCaster>()
  constructor(deps: TtsPlanDeps) {
    this.deps = deps
  }

  private requireTts(): TtsParts {
    return requireTtsParts(this.deps.tts)
  }

  /** 服务缺席仍可查看人物和纠错；但这时**没有**可信的音色作用域——不拿裸 engineId 冒充（那头写下的记录
   *  按当前目录永远读不回来）。`scope === null` 的调用方只能读人物与约束，不许落旁白 / 角色锁。 */
  private async castSource(engineId: string): Promise<{
    scope: string | null
    profile: TtsSourceProfile | null
    voices: readonly TtsVoice[]
  }> {
    try {
      if (this.deps.tts) return await this.deps.tts.service.planningSource(engineId)
    } catch (e) {
      if (!(e instanceof TtsSynthesisError) || !['TTS_ENGINE_MISSING', 'TTS_ENGINE_UNAVAILABLE'].includes(e.code))
        throw e
    }
    return { scope: null, profile: null, voices: [] }
  }

  /** 旁白音色的唯一读取口径：显式请求 > 该作用域的存档；目录在场时校验 id 仍在目录里。 */
  private narratorOf(graph: BookGraphRecord, scope: string, explicit: string, voices: readonly TtsVoice[]): string {
    if (explicit !== '') return explicit
    const stored = graph.narratorVoicesByEngine?.[scope]?.trim() ?? ''
    if (stored === '') return ''
    return voices.length === 0 || voices.some((voice) => voice.id === stored) ? stored : ''
  }

  // ── 听书 ─────────────────────────────────────────────────────────────

  /** 按书（storageKey + 引擎作用域）取选角器；超容量淘汰最久未用的那本（只丢滑窗记忆，不影响正确性）。 */
  private castSlotCasterFor(castKey: string): SlotCaster {
    let caster = this.slotCasters.get(castKey)
    if (caster === undefined) {
      caster = new SlotCaster()
      this.slotCasters.set(castKey, caster)
      if (this.slotCasters.size > 4) {
        const oldest = this.slotCasters.keys().next()
        if (oldest.done !== true) this.slotCasters.delete(oldest.value)
      }
      return caster
    }
    // 命中即提升到 LRU 尾。
    this.slotCasters.delete(castKey)
    this.slotCasters.set(castKey, caster)
    return caster
  }

  /**
   * 章计划：正文 → 规划器 → SlotCaster 选角 → PlanStore。
   * 校验与钳位在门面：`mode` 高于引擎档位时按档位钳位（T0→single、T1→multi、T2→expressive），
   * 不把「expressive」这类请求带进 T0 计划。命中缓存直接返回同一份计划（不重算正文与指派）。
   * 图谱在选角前读一次：约束进归因、全局历史 mentionCount 进主角保护、graphRevision 进计划键；
   * 章实录入图后由 `invalidateBook(..., planKey)` 让其它章的旧计划失效。
   */
  async planChapter(params: {
    bookKey: string
    chapterIndex: number
    engineId: string
    voice?: string | null
    mode?: TtsMode
    /** **内部（整章导出）**：独立选角器、不写计划缓存、不排导演、不记章实体——
     *  导出一章不该改在播滑窗、不该让后续 `/tts/plan` 命中一份为导出算的计划。 */
    isolated?: boolean
  }): Promise<TtsChapterPlan> {
    const bookKey = params.bookKey.trim()
    if (bookKey === '') throw new InvalidRequestError('章计划需带非空 bookKey')
    if (!Number.isInteger(params.chapterIndex) || params.chapterIndex < 0) {
      throw new InvalidRequestError('章计划的 chapterIndex 需为非负整数')
    }
    const engineId = params.engineId.trim()
    if (engineId === '') throw new InvalidRequestError('章计划需带非空 engineId')

    const shelfBook = this.deps.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const tts = this.requireTts()
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const identityOrBookKey = identity.key ?? bookKey
    const storageKey = storageKeyOf(identity, bookKey)
    const { profile, voices: sourceVoices, scope } = await tts.service.planningSource(engineId)
    const graph = await this.deps.graphStore.loadCasting(identity, bookKey, engineId, scope, sourceVoices)
    const requestedMode: TtsMode = params.mode ?? graph.preferredMode ?? 'expressive'
    if (!isTtsMode(requestedMode)) throw new InvalidRequestError('章计划的 mode 需为 single / multi / expressive')
    const mode = clampTtsMode(requestedMode, profile.tier)
    // 用户选定的模式就是这一章的实际档位：不能只改 mode 标签、仍拿引擎原始画像规划
    // （T2 引擎选 single 会切多角色并下发指令，选 multi 也会下发指令）。
    const effectiveProfile = effectiveProfileOf(profile, mode)
    const paragraphs = splitParagraphs(
      chapterContentToText(await this.deps.getChapterContent(shelfBook.sourceId, bookKey, params.chapterIndex)),
    )
    const chapterTextHash = createHash('sha256').update(paragraphs.join('\u0000')).digest('hex').slice(0, 16)
    const explicitVoice = params.voice?.trim() ?? ''
    const narratorVoice = this.narratorOf(graph, scope, explicitVoice, sourceVoices)
    const voicePoolHash = createHash('sha256')
      .update(
        JSON.stringify(
          sourceVoices
            .map(({ id, name, language, gender, ageGroup }) => JSON.stringify([id, name, language, gender, ageGroup]))
            .sort(),
        ),
      )
      .digest('hex')
      .slice(0, 12)
    const planKey = buildPlanKey({
      identityOrBookKey,
      chapterIndex: params.chapterIndex,
      chapterTextHash,
      profileFingerprint: profile.profileFingerprint,
      graphRevision: graph.graphRevision,
      mode,
      engineId: scope,
      narratorVoice,
      voicePoolHash,
    })
    // 选角器按书隔离（`castSlotCasterFor` 的容量淘汰与 LRU 次序）：A 书的「近期别声」不会串到 B 书
    const castKey = JSON.stringify([storageKey, scope])
    const caster = params.isolated === true ? new SlotCaster() : this.castSlotCasterFor(castKey)
    const cached = params.isolated === true ? null : await this.deps.planStore.load(planKey, storageKey)
    if (cached !== null) {
      // 命中即同一份计划：选角（含分引擎锁 / 画像拟合 / 滑窗）已经落在这份对象上，
      // 不再用占位哈希重算——那会把用户锁定音色悄悄换掉。旁白改变由 graphRevision
      // 的写入（PUT /tts/cast）换键，不是在这里二次指派。
      // 但这一章的指派必须补记进滑窗：缓存命中不该绕过「近期别声」的避让集。
      if (params.isolated !== true) caster.observe(cached.fragments, params.chapterIndex)
      return cached
    }

    // 跨章 carry：只接相邻章（上一章就是 chapterIndex - 1）；跳章 / 导出隔离一律冷启动
    const previousCarry = params.isolated === true ? undefined : this.deps.derived.carryOf(storageKey)
    const carry =
      previousCarry !== undefined && previousCarry.activeChapterIndex === params.chapterIndex - 1
        ? previousCarry
        : undefined
    const draft = planChapter({
      bookIdentityKey: identity.key,
      chapterIndex: params.chapterIndex,
      paragraphs,
      profile: effectiveProfile,
      constraints: graph.constraints,
      protectedEntityIds: lockedEntityIdsOf(graph),
      ...(carry === undefined ? {} : { carry }),
    })
    if (params.isolated !== true) this.deps.derived.setCarry(storageKey, draft.nextCarry)
    // 导出用一次性选角器：它不碰按书选角器的跨章滑窗（导一章不该重置在播的「近期别声」）。
    const cast = caster.cast({
      engineId: scope,
      narratorVoiceId: narratorVoice,
      availableVoices: sourceVoices,
      entities: draft.entities,
      storedEntities: graph.entities,
      fragments: draft.fragments,
      chapterIndex: params.chapterIndex,
    })
    const fragments: TtsPlanFragment[] = cast.fragments.map((fragment) => {
      const instruction = instructionWithinProfile(fragment.instruction, effectiveProfile)
      const useNarrator = fragment.speakerId === NARRATOR_ENTITY_ID && narratorVoice !== ''
      if (!useNarrator && instruction === fragment.instruction) return fragment
      const copy = { ...fragment, ...(useNarrator ? { voiceId: narratorVoice } : {}) }
      if (instruction === undefined) delete copy.instruction
      else copy.instruction = instruction
      return copy
    })
    const plan: TtsChapterPlan = {
      planKey,
      planVersion: 1,
      bookKey,
      identityKey: identity.key,
      storageKey,
      chapterIndex: params.chapterIndex,
      effectiveTier: effectiveProfile.tier,
      mode,
      profileFingerprint: profile.profileFingerprint,
      fragments,
      castSummary: cast.castSummary,
      ...(cast.collisionBudgetExceeded ? { collisionBudgetExceeded: true } : {}),
      generatedAt: Date.now(),
    }
    if (params.isolated !== true) this.deps.planStore.set(plan)
    // 规则计划先落库再排后台导演，**绝不 await**——首句零阻塞是不变量。`schedule` 只做
    // 同步判定（开关 / 宿主 llm / 候选 / 在途去重）并 fire-and-forget；返回值只决定响应上那句
    // `directorPending`。排程自身异常也只 warn，规则版照常返回。
    let directorPending = false
    if (params.isolated !== true) {
      try {
        directorPending = this.deps.director.schedule(
          plan,
          {
            enabled: this.deps.live.ttsDirectorEnabled,
            route: directorRouteOf(this.deps.live),
            timeoutMs: this.deps.live.ttsDirectorTimeoutMs,
            maxFragments: this.deps.live.ttsDirectorMaxFragments,
          },
          directorCatalogOf(graph),
        )
      } catch (e) {
        log.warn(`章节导演排程失败（本章规则版照常播放）：${planKey}`, e)
      }
      if (directorPending) {
        plan.directorPending = true
        this.deps.planStore.set(plan)
      }
    }
    // 章实体入全局历史：失败只 warn（派生缓存坏了不该把这一次起播变成 500）。
    // 同一份草稿的片段顺带并共现边——PageRank 定档读它，Louvain 聚类由 store 的后台步长触发。
    // 导出（isolated）只读：不把一次导出写进全书积累的提及数 / 共现边。
    if (params.isolated !== true) {
      const outcome = { changed: false }
      try {
        await this.deps.graphStore.recordChapterEntities(storageKey, draft.entities, [], draft.fragments, {
          index: params.chapterIndex,
          textHash: chapterTextHash,
          onRecorded: (changed) => {
            outcome.changed = changed
          },
        })
      } catch (e) {
        log.warn(`章实体写入角色图谱失败（本章照常播放）：${storageKey}`, e)
      }
      // 选角读全局提及数 / 定档：这次入图后，其它章已生成的计划依据的是旧历史。
      // 只保留刚完成的这一份，其余按书失效——复听旧章才会按最新历史重排，而不是拿回
      // 「无历史」时的指派（章实记录刻意不动 graphRevision，计划键看不到这层变化）。
      if (outcome.changed) this.deps.planStore.invalidateBook(storageKey, planKey)
    }
    return plan
  }

  // ── 选角面（/tts/cast）：图谱视图 / 偏好与音色锁 / 用户纠错账 ────────────

  /** 本书 + 当前引擎的选角视图（角色、锁、约束、改名启发）；`lite` 跳过角色与全目录扫描。 */
  async bookCast(p: { bookKey: string; engineId: string; lite?: boolean }): Promise<TtsBookCastView> {
    return this.castViewOf(p.bookKey.trim(), p.engineId.trim(), p.lite === true ? { lite: true } : undefined)
  }

  // ── 整章有声剧导出（VoiceDesign 的唯一解锁通路）─────────────────────

  /** 启动整章导出：先按章计划排好分片（VoiceDesign 引擎用 T1 规划剖面切角色块），再交后台持有者。 */
  async dramaStart(p: TtsDramaExportStartBody): Promise<TtsDramaExportView> {
    this.deps.assertCanStart()
    // 先判在跑：重复提交不该再花一次拉章 + 规划的代价才被告知「已有任务」。
    if (this.deps.dramaExporter.status()?.phase === 'running') {
      throw new InvalidRequestError(new DramaExportBusyError().message)
    }
    const prepared = await this.prepareDrama(p)
    this.deps.assertCanStart() // 拉章和规划期间可能已卸载，不能再占用导出槽
    try {
      return this.deps.dramaExporter.start(prepared)
    } catch (e) {
      // 一次只导一章：运行中重复提交是调用方的时序问题（400），不是服务端故障。
      if (e instanceof DramaExportBusyError) throw new InvalidRequestError(e.message)
      throw e
    }
  }

  /** 最近一次导出的快照；从未导出 → null（读面不造「空任务」）。 */
  dramaStatus(): TtsDramaExportView | null {
    return this.deps.dramaExporter.status()
  }

  /** 取消运行中的导出：带 `jobId` 只取消那一份（旧窗口的迟到取消不落到后来者）；缺席 = 取消当前那份（旧调用方兼容）。
   *  在途合成经 AbortSignal 立即停，完成后不产下载键。 */
  dramaCancel(jobId?: string): CancelReceipt {
    return {
      cancelled: jobId === undefined ? this.deps.dramaExporter.cancel() : this.deps.dramaExporter.cancelJob(jobId),
    }
  }

  /** 完成品下载读口：未知/过期键 → null（路由在发头前落 404，不是空文件）。 */
  async dramaAudio(key: string): Promise<DramaAudioResource | null> {
    const trimmed = key.trim()
    if (trimmed === '') return null
    return this.deps.dramaExporter.read(trimmed)
  }

  /**
   * 把一次导出请求翻成 `DramaExportStart`：复用 `TtsChapterPlan`（音色/指令/停顿都从计划来），
   * 只有 VoiceDesign 纯声线引擎（画像 T0）才改用 T1 规划剖面切角色块——逐片流式仍走 T0 旁路。
   */
  private async prepareDrama(p: TtsDramaExportStartBody): Promise<DramaExportStart> {
    const bookKey = p.bookKey.trim()
    if (bookKey === '') throw new InvalidRequestError('整章导出需带非空 bookKey')
    const engineId = p.engineId.trim()
    if (engineId === '') throw new InvalidRequestError('整章导出需带非空 engineId')
    const shelfBook = this.deps.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const tts = this.requireTts()
    const { profile, scope, voices } = await tts.service.planningSource(engineId)
    const base = await this.planChapter({
      bookKey,
      chapterIndex: p.chapterIndex,
      engineId,
      isolated: true,
      ...(p.voice === undefined ? {} : { voice: p.voice }),
      ...(p.mode === undefined ? {} : { mode: p.mode }),
    })
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const graph = await this.deps.graphStore.loadCasting(identity, bookKey, engineId, scope, voices)
    const explicitVoice = p.voice?.trim() ?? ''
    const narratorVoice = this.narratorOf(graph, scope, explicitVoice, voices)

    let plan = base
    let toneTexts: readonly string[] = base.fragments.map((fragment) => fragment.text)
    let resolvedEntities: readonly ResolvedEntity[] = []
    if (profile.hasVoiceDesign && base.effectiveTier === 'T0') {
      // 纯 VoiceDesign 引擎没有稳定音色 id → 能力画像恒 T0。整章导出要按角色下发提示词，
      // 所以只在这一条后台通路借用「T1 规划剖面」切角色块；逐片即时合成仍按 T0 隔离。
      const paragraphs = splitParagraphs(
        chapterContentToText(await this.deps.getChapterContent(shelfBook.sourceId, bookKey, p.chapterIndex)),
      )
      const dramaticProfile = effectiveProfileOf(profile, 'multi')
      const draft = planChapter({
        bookIdentityKey: identity.key,
        chapterIndex: p.chapterIndex,
        paragraphs,
        profile: dramaticProfile,
        constraints: graph.constraints,
        protectedEntityIds: lockedEntityIdsOf(graph),
      })
      const cast = new SlotCaster().cast({
        engineId: scope,
        narratorVoiceId: narratorVoice,
        availableVoices: [],
        entities: draft.entities,
        storedEntities: graph.entities,
        fragments: draft.fragments,
        chapterIndex: p.chapterIndex,
      })
      plan = { ...base, fragments: cast.fragments, castSummary: cast.castSummary }
      toneTexts = paragraphs
      resolvedEntities = draft.entities
    }

    const entities: Record<string, DramaVoiceEntity> = {}
    for (const entity of Object.values(graph.entities)) {
      entities[entity.entityId] = {
        speakerId: entity.entityId,
        displayName: entity.displayName,
        genderScore: entity.genderScore,
        ageHint: entity.ageHint,
        roleTier: entity.roleTier,
      }
    }
    // 首次导出时图谱可能还没积累：这一章归因出的性别/年龄线索也要进提示词（宁可用本章证据）。
    for (const entity of resolvedEntities) {
      const stored = entities[entity.entityId]
      entities[entity.entityId] = {
        speakerId: entity.entityId,
        displayName: stored?.displayName ?? entity.displayName,
        genderScore:
          entity.genderOverride !== undefined
            ? entity.genderScore
            : entity.genderScore !== 0
              ? entity.genderScore
              : (stored?.genderScore ?? 0),
        ageHint: entity.ageHint !== 'unknown' ? entity.ageHint : (stored?.ageHint ?? 'unknown'),
        roleTier: stored?.roleTier ?? (entity.namespace === 'chapter' ? 'extra' : 'supporting'),
      }
    }
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: profile.hasVoiceDesign,
      entities,
      tone: detectBookNarrationTone(toneTexts),
      ...(narratorVoice === '' ? {} : { narratorVoice }),
    })
    return {
      bookKey,
      chapterIndex: p.chapterIndex,
      engineId,
      segments,
      ...(narratorVoice === '' ? {} : { narratorVoice }),
    }
  }

  /** 写选角偏好：旁白音色 / 模式 / 单引擎音色锁；写后 graphRevision 递增并失效整本计划。 */
  async saveCast(p: TtsCastPutBody): Promise<TtsBookCastView> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('选角写口需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('选角写口需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    const { scope, voices } = await this.castSource(engineId)
    // 宁炸不猜：没有目录就没有可信作用域，写下的旁白 / 角色锁永远读不回来。让用户先把这一源配好。
    // 但 `mode` 是**与引擎无关**的全局偏好：清单没取回、引擎刚被删时也得能存，不能跟着一起拒。
    const needsScope = p.narratorVoiceId !== undefined || p.voiceLock !== undefined
    if (scope === null && needsScope)
      throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', `朗读源未就绪，暂不能保存该源的角色音色：${engineId}`)
    await this.deps.graphStore.loadCasting(identity, bookKey, engineId, scope, voices)
    // 旁白与角色锁共用同一个作用域：`voiceScope` 只跟着旁白一起写，避免存下指向另一目录的音色。
    const narrator =
      scope !== null && p.narratorVoiceId !== undefined ? { narratorVoiceId: p.narratorVoiceId, voiceScope: scope } : {}
    if (p.narratorVoiceId !== undefined || p.mode !== undefined) {
      await this.deps.graphStore.updateCastingPrefs(storageKey, {
        ...narrator,
        ...(p.mode === undefined ? {} : { preferredMode: p.mode }),
      })
    }
    if (p.voiceLock !== undefined && scope !== null)
      await this.deps.graphStore.setEntityVoiceLock(storageKey, p.voiceLock.entityId, scope, p.voiceLock.voiceId)
    this.deps.planStore.invalidateBook(storageKey)
    return this.castViewOf(bookKey, engineId)
  }

  /**
   * 用户纠错账：add 以 `source: 'user'` / `weight: Infinity` 落一条；remove 精确删一条。
   * 写完失效整本计划，下一次 `/tts/plan` 从约束重放（`resolveEntities` 无增量状态，撤销 100% 回到原样）。
   */
  async saveCastConstraint(p: TtsCastConstraintBody): Promise<TtsBookCastView> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('纠错写口需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('纠错写口需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    await this.deps.graphStore.loadOrCreate(identity, bookKey)
    if (p.action === 'remove') {
      await this.deps.graphStore.removeConstraint(storageKey, p.constraintId)
    } else {
      const input = p.constraint
      const constraint: EntityConstraint = {
        id: p.constraintId ?? (input.kind === 'gender' ? userGenderConstraintId(input.a) : randomUUID()),
        ...input,
        source: 'user',
        weight: Number.POSITIVE_INFINITY,
        createdAt: Date.now(),
      }
      await this.deps.graphStore.appendConstraint(storageKey, constraint)
    }
    this.deps.planStore.invalidateBook(storageKey)
    return this.castViewOf(bookKey, engineId)
  }

  /**
   * 显式「AI 整理演员表」：使用设置里显式选定的导演模型路线，结合当前章正文与完整名册
   * （含未确认候选），执行新实体发现、别名合并、非角色软剔除、性别修正与对白复核，之后刷新选角视图。
   */
  async organizeCast(p: TtsCastOrganizeBody, opts?: { signal?: AbortSignal }): Promise<TtsCastOrganizeResult> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('AI 整理需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('AI 整理需带非空 engineId')
    const shelfBook = this.deps.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const route = directorRouteOf(this.deps.live)
    if (route === null) {
      throw new InvalidRequestError('请先在设置 → 听书 → 章节导演里选择服务商与模型')
    }
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const storageKey = storageKeyOf(identity, bookKey)
    const graph = await this.deps.graphStore.loadOrCreate(identity, bookKey)
    const targetChapter = p.chapterIndex ?? shelfBook.listen?.chapterIndex ?? shelfBook.progress.chapterIndex
    if (!Number.isInteger(targetChapter) || targetChapter < 0) {
      throw new InvalidRequestError('AI 整理的 chapterIndex 需为非负整数')
    }

    let paragraphs: string[] = []
    try {
      const content = await this.deps.getChapterContent(shelfBook.sourceId, bookKey, targetChapter)
      paragraphs = splitParagraphs(chapterContentToText(content))
    } catch (e) {
      // 只吞「正文读不出」这一格：规划与写回的失败照常抛，别把别的错说成读正文失败
      if (Object.keys(graph.entities).length === 0) throw e
      log.warn(`AI 整理读取第 ${targetChapter} 章正文失败，仅整理现有名册：`, e)
    }

    let draftFragments: TtsPlanFragment[] = []
    let castSummary: TtsChapterPlan['castSummary'] = []
    if (paragraphs.length > 0) {
      const organizeProfile: TtsSourceProfile = {
        tier: 'T2',
        voiceCountSameLang: 1,
        instructionKind: 'none',
        hasAudioTags: false,
        hasServerRate: false,
        hasVoiceDesign: false,
        profileFingerprint: 'organize',
      }
      const draft = planChapter({
        bookIdentityKey: identity.key,
        chapterIndex: targetChapter,
        paragraphs,
        profile: organizeProfile,
        constraints: graph.constraints,
        protectedEntityIds: lockedEntityIdsOf(graph),
      })
      draftFragments = draft.fragments.map(planFragmentOf)
      castSummary = draft.entities.map((entity) => ({
        speakerId: entity.entityId,
        speakerName: entity.displayName,
        mentionCount: entity.mentionCount,
        dialogueCount: entity.dialogueCount,
      }))
    }

    const catalog = directorCatalogOf(graph, { includeUnconfirmed: true })
    if (paragraphs.length === 0 && catalog.entities.length === 0) {
      throw new InvalidRequestError('当前没有可整理的章节正文或角色')
    }

    const plan: TtsChapterPlan = {
      planKey: `organize:${storageKey}:${targetChapter}:${graph.graphRevision}`,
      planVersion: 1,
      bookKey,
      identityKey: identity.key,
      storageKey,
      chapterIndex: targetChapter,
      effectiveTier: 'T2',
      mode: 'expressive',
      profileFingerprint: 'organize',
      fragments: draftFragments,
      castSummary,
      generatedAt: Date.now(),
    }

    const summary = await this.deps.director.organize({
      plan,
      config: {
        enabled: true,
        route,
        timeoutMs: this.deps.live.ttsDirectorTimeoutMs,
        maxFragments: this.deps.live.ttsDirectorMaxFragments,
      },
      catalog,
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
    })

    this.deps.planStore.invalidateBook(storageKey)
    return {
      view: await this.castViewOf(bookKey, engineId),
      summary,
    }
  }

  /** 选角目标：书必须在架上（身份与 storageKey 都从架位元数据来）。 */
  private castTargetOf(bookKey: string): { identity: BookIdentity; storageKey: string } {
    const shelfBook = this.deps.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    return { identity, storageKey: storageKeyOf(identity, bookKey) }
  }

  /** 把磁盘记录投影成 wire 视图：当前引擎的锁 / 缺锁标记 / 改名候选都在这一处翻；`lite` 只读旁白与模式。 */
  private async castViewOf(bookKey: string, engineId: string, opts?: { lite?: boolean }): Promise<TtsBookCastView> {
    if (bookKey === '') throw new InvalidRequestError('选角视图需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('选角视图需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    const { scope, profile, voices } = await this.castSource(engineId)
    const record = await this.deps.graphStore.loadCasting(identity, bookKey, engineId, scope, voices)
    const mode =
      profile === null
        ? (record.preferredMode ?? 'expressive')
        : clampTtsMode(record.preferredMode ?? 'expressive', profile.tier)
    const narratorVoiceId =
      scope !== null && Object.hasOwn(record.narratorVoicesByEngine ?? {}, scope)
        ? (record.narratorVoicesByEngine?.[scope] ?? null)
        : null
    const base = {
      identity,
      storageKey,
      graphRevision: record.graphRevision,
      mode,
      ...(record.narratorVoicesByEngine ? { narratorScoped: true as const } : {}),
      narratorVoiceId,
      chaptersRecorded: Object.keys(record.recordedChapterHashes ?? {}).length,
    }
    if (opts?.lite === true) {
      return { ...base, entities: [], constraints: [], titleRewriteSuggestions: [] }
    }
    const excluded = excludedEntityIds(record.constraints, lockedEntityIdsOf(record), Object.keys(record.entities))
    const overrideOf = effectiveEntityOverrideLookup(record.constraints, Object.keys(record.entities))
    const rank = { main: 0, supporting: 1, extra: 2 } as const
    const entities: TtsCastEntityView[] = Object.values(record.entities)
      .filter((entity) => !excluded.has(entity.entityId))
      .sort(
        (a, b) =>
          rank[a.roleTier] - rank[b.roleTier] ||
          b.mentionCount - a.mentionCount ||
          a.entityId.localeCompare(b.entityId),
      )
      .map((entity) => {
        const locks = entity.lockedVoicesByEngine
        const lock = scope !== null && locks !== undefined && Object.hasOwn(locks, scope) ? locks[scope] : undefined
        const otherEngineLock = scope !== null && Object.entries(locks ?? {}).some(([engine]) => engine !== scope)
        const override = overrideOf(entity.entityId)
        const genderScore = effectiveGenderScore(entity.genderScore, override.gender)
        const ageHint = override.age ?? entity.ageHint
        return {
          entityId: entity.entityId,
          displayName: entity.displayName,
          aliases: [...entity.aliases],
          mentionCount: entity.mentionCount,
          dialogueCount: entity.dialogueCount,
          genderScore,
          genderOverride: override.gender ?? null,
          ageHint,
          roleTier: entity.roleTier,
          voiceId: lock ?? null,
          locked: lock !== undefined,
          lockMissingOnEngine: lock === undefined && otherEngineLock,
          admitted: isAdmittedEntity(
            {
              entityId: entity.entityId,
              mentionCount: entity.mentionCount,
              dialogueCount: entity.dialogueCount,
              hasVoiceLock: locks !== undefined && Object.keys(locks).length > 0,
            },
            record.constraints,
          ),
        }
      })
    const titleRewriteSuggestions = await this.deps.graphStore.findTitleRewriteCandidates(identity)
    const constraints: TtsCastConstraintView[] = record.constraints.map((constraint) => ({
      id: constraint.id,
      kind: constraint.kind,
      a: constraint.a,
      b: constraint.b ?? null,
      value: constraint.value ?? null,
      chapterIndex: constraint.chapterIndex ?? null,
      fragmentId: constraint.fragmentId ?? null,
      source: constraint.source,
    }))
    return {
      ...base,
      entities,
      constraints,
      titleRewriteSuggestions,
    }
  }
}
