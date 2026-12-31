import { createHash } from 'node:crypto'
import type { ResolvedConfig } from '../../config.js'
import { InvalidRequestError, TtsNotMountedError, TtsSynthesisError } from '../http/errors.js'
import { assertCanStart } from '../reading/lifecycle.js'
import { log } from '../http/log.js'
import { castGenderScoreOf, genderOfCastScore } from '@dsh-novel/shared/cast-gender.js'
import { chapterContentToText, splitParagraphs } from '@dsh-novel/shared/chapter-text.js'
import { NARRATOR_ENTITY_ID, isTtsMode, ttsModesForTier } from '@dsh-novel/shared/wire.js'
import type {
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
import { planChapter } from './planner/chapter-planner.js'
import { planFragmentOf } from './planner/types.js'
import type { ChapterCarryState, EntityGender } from './planner/types.js'
import { SlotCaster } from './casting/slot-caster.js'
import { DramaExportBusyError, planDramaSegments } from './drama-export.js'
import type { DramaExportStart, DramaVoiceEntity } from './drama-export.js'
import { buildPlanKey } from './plan-store.js'
import type { PlanStore } from './plan-store.js'
import type { BookGraphStore, BookGraphRecord } from './graph/book-graph-store.js'
import type { BookTtsState } from './book-tts-state.js'
import { isAdmittedEntity } from './graph/entity-admission.js'
import { effectiveEntityOverrideLookup, excludedEntityIds } from './graph/entity-resolver.js'
import type { ChapterDirectorPlugin, DirectorCatalog } from './director/director-plugin.js'
import type { DirectorPromptEntity } from './director/prompt.js'
import type { DirectorLlmRoute } from './director/llm-bridge.js'
import type { TtsService } from './tts.js'
import type { DramaExporter } from './drama-export.js'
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

type StoredEntity = BookGraphRecord['entities'][string]

/** 演员表行的统一投影：排除、显式覆盖后的性别 / 年龄、音色锁与准入判定只算一次。
 *  导演名册与选角视图都从这张表派生，不再各写一份重复的实体过滤与覆盖计算。 */
interface CastRosterRow {
  readonly entity: StoredEntity
  readonly genderScore: number
  readonly genderOverride: EntityGender | undefined
  readonly ageHint: StoredEntity['ageHint']
  readonly locked: boolean
  readonly admitted: boolean
}

function castRosterOf(record: BookGraphRecord): CastRosterRow[] {
  const lockedEntities = lockedEntityIdsOf(record)
  const excluded = excludedEntityIds(record.constraints, lockedEntities, Object.keys(record.entities))
  const overrideOf = effectiveEntityOverrideLookup(record.constraints, Object.keys(record.entities))
  const rows: CastRosterRow[] = []
  for (const entity of Object.values(record.entities)) {
    if (excluded.has(entity.entityId)) continue
    const override = overrideOf(entity.entityId)
    const locks = entity.lockedVoicesByEngine
    const locked = locks !== undefined && Object.keys(locks).length > 0
    rows.push({
      entity,
      genderScore: effectiveGenderScore(entity.genderScore, override.gender),
      genderOverride: override.gender,
      ageHint: override.age ?? entity.ageHint,
      locked,
      admitted: isAdmittedEntity(
        {
          entityId: entity.entityId,
          mentionCount: entity.mentionCount,
          dialogueCount: entity.dialogueCount,
          hasVoiceLock: locked,
        },
        record.constraints,
      ),
    })
  }
  return rows
}

function mentionOrder(a: CastRosterRow, b: CastRosterRow): number {
  return b.entity.mentionCount - a.entity.mentionCount || a.entity.entityId.localeCompare(b.entity.entityId)
}

/** 角色图谱 → 导演 prompt 的名册（只四格；高频角色优先，上限与 prompt 层一致）。
 *  `includeUnconfirmed`（显式「AI 整理」）单独给未确认候选留配额：整理要清理的正是这些一次性误抽，
 *  若按「已确认优先」排在 60 名开外，长书上它们会被整批裁掉——整理就只剩主表可看。 */
function directorCatalogOf(graph: BookGraphRecord, opts?: { includeUnconfirmed?: boolean }): DirectorCatalog {
  const protectedEntityIds = lockedEntityIdsOf(graph)
  const includeUnconfirmed = opts?.includeUnconfirmed === true
  const visible = castRosterOf(graph).filter((row) => row.entity.entityId !== NARRATOR_ENTITY_ID)
  const admitted = visible.filter((row) => row.admitted).sort(mentionOrder)
  const unconfirmed = visible.filter((row) => !row.admitted).sort(mentionOrder)
  const picked = includeUnconfirmed ? [...unconfirmed.slice(0, ORGANIZE_CANDIDATE_QUOTA), ...admitted] : admitted
  const candidates = picked.slice(0, 60).map(
    (row): DirectorPromptEntity => ({
      speakerId: row.entity.entityId,
      displayName: row.entity.displayName,
      aliases: [...row.entity.aliases],
      gender: genderOfCastScore(row.genderScore),
    }),
  )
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

export interface ChapterPlanRequest {
  bookKey: string
  chapterIndex: number
  engineId: string
  voice?: string | null
  mode?: TtsMode
}

export interface TtsPlanDeps {
  live: ResolvedConfig
  state: BookTtsState
  graphStore: Pick<BookGraphStore, 'loadCasting' | 'loadOrCreate' | 'findTitleRewriteCandidates'>
  planStore: Pick<PlanStore, 'load' | 'get' | 'set'>
  tts: TtsService | null
  director: ChapterDirectorPlugin
  dramaExporter: DramaExporter
  /** 共享卸载信号：准备导出期间卸载后不再占用导出槽。 */
  signal: AbortSignal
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

  private requireTts(): TtsService {
    if (this.deps.tts === null) throw new TtsNotMountedError()
    return this.deps.tts
  }

  /** 服务缺席仍可查看人物和纠错；但这时**没有**可信的音色作用域——不拿裸 engineId 冒充（那头写下的记录
   *  按当前目录永远读不回来）。`scope === null` 的调用方只能读人物与约束，不许落旁白 / 角色锁。 */
  private async castSource(engineId: string): Promise<{
    scope: string | null
    profile: TtsSourceProfile | null
    voices: readonly TtsVoice[]
  }> {
    try {
      if (this.deps.tts) return await this.deps.tts.planningSource(engineId)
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

  /** 一次准备只读一份目录、图谱与正文。选角延后到播放缓存未命中或导出时，始终使用本次材料。 */
  private async prepareChapter(params: ChapterPlanRequest, purpose: 'playback' | 'export') {
    const label = purpose === 'playback' ? '章计划' : '整章导出'
    const bookKey = params.bookKey.trim()
    if (bookKey === '') throw new InvalidRequestError(`${label}需带非空 bookKey`)
    const { chapterIndex } = params
    if (!Number.isInteger(chapterIndex) || chapterIndex < 0) {
      throw new InvalidRequestError(`${label}的 chapterIndex 需为非负整数`)
    }
    const engineId = params.engineId.trim()
    if (engineId === '') throw new InvalidRequestError(`${label}需带非空 engineId`)

    const book = this.deps.state.bookOf(bookKey)
    const tts = this.requireTts()
    const source = book.checked(await tts.planningSource(engineId))
    const { profile, voices, scope: voiceScope } = source
    const graph = book.checked(
      await this.deps.graphStore.loadCasting(book.identity, bookKey, engineId, voiceScope, voices),
    )
    const requestedMode: TtsMode = params.mode ?? graph.preferredMode ?? 'expressive'
    if (!isTtsMode(requestedMode)) throw new InvalidRequestError('章计划的 mode 需为 single / multi / expressive')
    const mode = clampTtsMode(requestedMode, profile.tier)
    // 纯 VoiceDesign 的即时播放仍为 T0，只有整章导出借 T1 切角色块、按角色下发提示词。
    const designOnly = purpose === 'export' && profile.hasVoiceDesign && mode === 'single'
    const effectiveProfile = effectiveProfileOf(profile, designOnly ? 'multi' : mode)
    const content = book.checked(await this.deps.getChapterContent(book.shelfBook.sourceId, bookKey, chapterIndex))
    const paragraphs = splitParagraphs(chapterContentToText(content))
    const narratorVoice = this.narratorOf(graph, voiceScope, params.voice?.trim() ?? '', voices)
    const castChapter = (caster: SlotCaster, carry?: ChapterCarryState) => {
      const draft = planChapter({
        bookIdentityKey: book.identity.key,
        chapterIndex,
        paragraphs,
        profile: effectiveProfile,
        constraints: graph.constraints,
        protectedEntityIds: lockedEntityIdsOf(graph),
        ...(carry === undefined ? {} : { carry }),
      })
      const cast = caster.cast({
        engineId: voiceScope,
        narratorVoiceId: narratorVoice,
        availableVoices: designOnly ? [] : voices,
        entities: draft.entities,
        storedEntities: graph.entities,
        fragments: draft.fragments,
        chapterIndex,
      })
      const fragments = cast.fragments.map((fragment) => {
        const instruction = instructionWithinProfile(fragment.instruction, effectiveProfile)
        const useNarrator = fragment.speakerId === NARRATOR_ENTITY_ID && narratorVoice !== ''
        if (!useNarrator && instruction === fragment.instruction) return fragment
        const copy = { ...fragment, ...(useNarrator ? { voiceId: narratorVoice } : {}) }
        if (instruction === undefined) delete copy.instruction
        else copy.instruction = instruction
        return copy
      })
      return { draft, ...cast, fragments }
    }
    return {
      bookKey,
      chapterIndex,
      engineId,
      identityKey: book.identity.key,
      source,
      graph,
      mode,
      paragraphs,
      narratorVoice,
      designOnly,
      castChapter,
      book,
    }
  }

  /** 播放独占计划缓存、跨章滑窗、导演与章实体记账。命中计划时只补记滑窗，不重新选角。 */
  async planChapter(params: ChapterPlanRequest): Promise<TtsChapterPlan> {
    const { bookKey, chapterIndex, identityKey, source, graph, mode, paragraphs, narratorVoice, castChapter, book } =
      await this.prepareChapter(params, 'playback')
    book.check()
    const { scope, voices, profile } = source
    const { storageKey } = graph
    const chapterTextHash = createHash('sha256').update(paragraphs.join('\u0000')).digest('hex').slice(0, 16)
    const voicePoolHash = createHash('sha256')
      .update(
        JSON.stringify(
          voices
            .map(({ id, name, language, gender, ageGroup }) => JSON.stringify([id, name, language, gender, ageGroup]))
            .sort(),
        ),
      )
      .digest('hex')
      .slice(0, 12)
    const planKey = buildPlanKey({
      identityOrBookKey: identityKey ?? bookKey,
      chapterIndex,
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
    const caster = this.castSlotCasterFor(castKey)
    // 并发首播可能同时读到磁盘缺席。生成前同步复查，避免替换已经交给后台导演的计划对象。
    const loaded = book.checked(await this.deps.planStore.load(planKey, storageKey))
    const cached = loaded ?? this.deps.planStore.get(planKey)
    if (cached !== null) {
      // 指派和历史按作品共享，播放位置仍属于本次请求的架位。
      caster.observe(cached.fragments, chapterIndex)
      return cached.bookKey === bookKey ? cached : { ...cached, bookKey }
    }

    // 跨章 carry：只接相邻章（上一章就是 chapterIndex - 1）；跳章 / 导出隔离一律冷启动
    const previousCarry = this.deps.state.carryOf(storageKey)
    const carry =
      previousCarry !== undefined && previousCarry.activeChapterIndex === chapterIndex - 1 ? previousCarry : undefined
    const cast = castChapter(caster, carry)
    const { draft } = cast
    this.deps.state.setCarry(storageKey, draft.nextCarry)
    const plan: TtsChapterPlan = {
      planKey,
      planVersion: 1,
      bookKey,
      identityKey,
      storageKey,
      chapterIndex,
      effectiveTier: draft.tier,
      mode,
      profileFingerprint: profile.profileFingerprint,
      fragments: cast.fragments,
      castSummary: cast.castSummary,
      ...(cast.collisionBudgetExceeded ? { collisionBudgetExceeded: true } : {}),
      generatedAt: Date.now(),
    }
    this.deps.planStore.set(plan)
    // 规则计划先落库再排后台导演，**绝不 await**——首句零阻塞是不变量。`schedule` 只做
    // 同步判定（开关 / 宿主 llm / 候选 / 在途去重）并 fire-and-forget；返回值只决定响应上那句
    // `directorPending`。排程自身异常也只 warn，规则版照常返回。
    try {
      const directorPending = this.deps.director.schedule(
        plan,
        {
          enabled: this.deps.live.ttsDirectorEnabled,
          route: directorRouteOf(this.deps.live),
          timeoutMs: this.deps.live.ttsDirectorTimeoutMs,
          maxFragments: this.deps.live.ttsDirectorMaxFragments,
        },
        directorCatalogOf(graph),
      )
      if (directorPending) {
        plan.directorPending = true
        this.deps.planStore.set(plan)
      }
    } catch (e) {
      log.warn(`章节导演排程失败（本章规则版照常播放）：${planKey}`, e)
    }
    await this.deps.state.recordChapter(book, {
      index: chapterIndex,
      textHash: chapterTextHash,
      planKey,
      entities: draft.entities,
      fragments: draft.fragments,
    })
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
    assertCanStart(this.deps.signal)
    // 先判在跑：重复提交不该再花一次拉章 + 规划的代价才被告知「已有任务」。
    if (this.deps.dramaExporter.status()?.phase === 'running') {
      throw new InvalidRequestError(new DramaExportBusyError().message)
    }
    const prepared = await this.prepareDrama(p)
    assertCanStart(this.deps.signal) // 拉章和规划期间可能已卸载，不能再占用导出槽
    try {
      return this.deps.dramaExporter.start(prepared)
    } catch (e) {
      // 一次只导一章：运行中重复提交是调用方的时序问题（400），不是服务端故障。
      if (e instanceof DramaExportBusyError) throw new InvalidRequestError(e.message)
      throw e
    }
  }

  /** 导出独立选角，不读写播放滑窗、计划缓存或章节历史。 */
  private async prepareDrama(p: TtsDramaExportStartBody): Promise<DramaExportStart> {
    const { bookKey, chapterIndex, engineId, graph, source, narratorVoice, designOnly, castChapter, book } =
      await this.prepareChapter(p, 'export')
    book.check()
    const { hasVoiceDesign } = source.profile
    const cast = castChapter(new SlotCaster())
    const entities: Record<string, DramaVoiceEntity> = {}
    for (const entity of hasVoiceDesign ? Object.values(graph.entities) : []) {
      entities[entity.entityId] = {
        speakerId: entity.entityId,
        displayName: entity.displayName,
        genderScore: entity.genderScore,
        ageHint: entity.ageHint,
        roleTier: entity.roleTier,
      }
    }
    // 首次导出时图谱可能还没积累：这一章归因出的性别/年龄线索也要进提示词（宁可用本章证据）。
    for (const entity of designOnly ? cast.draft.entities : []) {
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
    const segments = planDramaSegments(cast, {
      hasVoiceDesign,
      entities,
      tone: cast.draft.narrationTone,
      ...(narratorVoice === '' ? {} : { narratorVoice }),
    })
    return {
      bookKey,
      chapterIndex,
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
    const book = this.deps.state.bookOf(bookKey)
    const { scope, voices } = book.checked(await this.castSource(engineId))
    // 宁炸不猜：没有目录就没有可信作用域，写下的旁白 / 角色锁永远读不回来。让用户先把这一源配好。
    // 但 `mode` 是**与引擎无关**的全局偏好：清单没取回、引擎刚被删时也得能存，不能跟着一起拒。
    const needsScope = p.narratorVoiceId !== undefined || p.voiceLock !== undefined
    if (scope === null && needsScope)
      throw new TtsSynthesisError('TTS_ENGINE_UNAVAILABLE', `朗读源未就绪，暂不能保存该源的角色音色：${engineId}`)
    book.checked(await this.deps.graphStore.loadCasting(book.identity, bookKey, engineId, scope, voices))
    await this.deps.state.saveCast(book, scope, p)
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
    const book = this.deps.state.bookOf(bookKey)
    book.checked(await this.deps.graphStore.loadOrCreate(book.identity, bookKey))
    await this.deps.state.saveConstraint(book, p)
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
    const book = this.deps.state.bookOf(bookKey)
    const route = directorRouteOf(this.deps.live)
    if (route === null) {
      throw new InvalidRequestError('请先在设置 → 听书 → 章节导演里选择服务商与模型')
    }
    const graph = book.checked(await this.deps.graphStore.loadOrCreate(book.identity, bookKey))
    const targetChapter = p.chapterIndex ?? book.shelfBook.listen?.chapterIndex ?? book.shelfBook.progress.chapterIndex
    if (!Number.isInteger(targetChapter) || targetChapter < 0) {
      throw new InvalidRequestError('AI 整理的 chapterIndex 需为非负整数')
    }

    let paragraphs: string[] = []
    try {
      const content = book.checked(await this.deps.getChapterContent(book.shelfBook.sourceId, bookKey, targetChapter))
      paragraphs = splitParagraphs(chapterContentToText(content))
    } catch (e) {
      // 只吞「正文读不出」这一格：规划与写回的失败照常抛，别把别的错说成读正文失败
      if (Object.keys(graph.entities).length === 0) throw e
      log.warn(`AI 整理读取第 ${targetChapter} 章正文失败，仅整理现有名册：`, e)
    }

    book.check()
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
        bookIdentityKey: book.identity.key,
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
      planKey: `organize:${book.storageKey}:${targetChapter}:${graph.graphRevision}`,
      planVersion: 1,
      bookKey,
      identityKey: book.identity.key,
      storageKey: book.storageKey,
      chapterIndex: targetChapter,
      effectiveTier: 'T2',
      mode: 'expressive',
      profileFingerprint: 'organize',
      fragments: draftFragments,
      castSummary,
      generatedAt: Date.now(),
    }

    const summary = await this.deps.state.commitCastWrite(book, () =>
      this.deps.director.organize({
        check: book.check,
        plan,
        config: {
          enabled: true,
          route,
          timeoutMs: this.deps.live.ttsDirectorTimeoutMs,
          maxFragments: this.deps.live.ttsDirectorMaxFragments,
        },
        catalog,
        ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
      }),
    )
    return {
      view: await this.castViewOf(bookKey, engineId),
      summary,
    }
  }

  /** 把磁盘记录投影成 wire 视图：当前引擎的锁 / 缺锁标记 / 改名候选都在这一处翻；`lite` 只读旁白与模式。 */
  private async castViewOf(bookKey: string, engineId: string, opts?: { lite?: boolean }): Promise<TtsBookCastView> {
    if (bookKey === '') throw new InvalidRequestError('选角视图需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('选角视图需带非空 engineId')
    const book = this.deps.state.bookOf(bookKey)
    const { scope, profile, voices } = book.checked(await this.castSource(engineId))
    const record = book.checked(await this.deps.graphStore.loadCasting(book.identity, bookKey, engineId, scope, voices))
    const mode =
      profile === null
        ? (record.preferredMode ?? 'expressive')
        : clampTtsMode(record.preferredMode ?? 'expressive', profile.tier)
    const narratorVoiceId =
      scope !== null && Object.hasOwn(record.narratorVoicesByEngine ?? {}, scope)
        ? (record.narratorVoicesByEngine?.[scope] ?? null)
        : null
    const base = {
      identity: book.identity,
      storageKey: book.storageKey,
      graphRevision: record.graphRevision,
      mode,
      ...(record.narratorVoicesByEngine ? { narratorScoped: true as const } : {}),
      narratorVoiceId,
      chaptersRecorded: Object.keys(record.recordedChapterHashes ?? {}).length,
    }
    if (opts?.lite === true) {
      return { ...base, entities: [], constraints: [], titleRewriteSuggestions: [] }
    }
    const rank = { main: 0, supporting: 1, extra: 2 } as const
    const entities: TtsCastEntityView[] = castRosterOf(record)
      .sort(
        (a, b) =>
          rank[a.entity.roleTier] - rank[b.entity.roleTier] ||
          b.entity.mentionCount - a.entity.mentionCount ||
          a.entity.entityId.localeCompare(b.entity.entityId),
      )
      .map((row) => {
        const { entity } = row
        const locks = entity.lockedVoicesByEngine
        const lock = scope !== null && locks !== undefined && Object.hasOwn(locks, scope) ? locks[scope] : undefined
        const otherEngineLock = scope !== null && Object.entries(locks ?? {}).some(([engine]) => engine !== scope)
        return {
          entityId: entity.entityId,
          displayName: entity.displayName,
          aliases: [...entity.aliases],
          mentionCount: entity.mentionCount,
          dialogueCount: entity.dialogueCount,
          genderScore: row.genderScore,
          genderOverride: row.genderOverride ?? null,
          ageHint: row.ageHint,
          roleTier: entity.roleTier,
          voiceId: lock ?? null,
          locked: lock !== undefined,
          lockMissingOnEngine: lock === undefined && otherEngineLock,
          admitted: row.admitted,
        }
      })
    const titleRewriteSuggestions = book.checked(await this.deps.graphStore.findTitleRewriteCandidates(book.identity))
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
