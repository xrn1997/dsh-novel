import type { TtsChapterCastItem, TtsPlanFragment, TtsVoice } from '../../../shared/wire.js'
import type { StoredEntityRecord } from '../graph/book-graph-store.js'
import { inferVoiceLanguage, lookupVoicePreset } from '../voice-presets.js'
import { canUseKmMatching, matchVoicesKm } from './km-matcher.js'
import type { KmPairableEntity } from './km-matcher.js'
import {
  NARRATOR_ENTITY_ID,
  type EntityAgeHint,
  type PlanFragmentDraft,
  type ResolvedEntity,
} from '../planner/types.js'

/**
 * 选角引擎：把「本章谁在说话」落到「这一章用哪些音色」。
 *
 * 五条红线：
 * ① **同语种池**：`zh` + `unknown` 才有资格给中文本配音（`V_zh` 同源判据）；池全空才降级全表。
 *    池里至少两枚音色时把旁白移出角色候选，防止主角与旁白同音。
 * ② **静态画像拟合**：预置音色的性别方向与实体线索明显相反 → +100 重罚；年龄档差异 → 中小罚。
 *    没有入表的自定义音色保持中性基线（不编一份假画像）。
 * ③ **mentionCount 主角保护**：排序读全局历史 `storedEntities[id].mentionCount` 优先，
 *    单章对白少但被全书反复提及的主角仍先拿音色槽。章内临时角色永不进 MAIN。
 * ④ **6 轮滑窗 + 显式碰撞预算**：`ConflictWindowState` 只活在内存，按最近 6 条对白避让别人的音色；
 *    非连续跳章清空。活跃说话人数 `Δ >= 池大小` 时计划显式带 `collisionBudgetExceeded`，
 *    EXTRA 角色只在「非 MAIN 槽」里按 LRU 复用，绝不抢主角的音色。
 * ⑤ **分引擎锁定**：`lockedVoicesByEngine[engineId]` 有效则直接采用；当前引擎没有这把锁（或锁的音色
 *    在这个引擎里不存在）时正常适配并标 `lockMissingOnEngine`，但**绝不删**其它引擎的旧锁。
 */

/** 滑窗深度：最近 6 条对白。 */
export const CAST_WINDOW_SIZE = 6

/** 滑窗的一条：谁在什么章拿了哪支音色。`communityId` 是后台社团划分的派生读数；缺席 = 尚未划分。 */
export interface ConflictWindowEntry {
  speakerId: string
  voiceId: string
  communityId?: number
}

/**
 * 内存态防冲突窗口：只回答「别的声音最近被谁用过」和「这支音色多久没出场」。
 * 不落盘、不进计划键；非连续跳章（非 +1 的前进 / 后退 / 同章重排之后的新章）清空窗口。
 */
export class ConflictWindowState {
  private readonly limit: number
  private queue: ConflictWindowEntry[] = []
  private lastChapterIndex: number | null = null
  /** 单调递增的发放序号：越大越新（LRU 排序只比大小，不读墙钟）。 */
  private ticket = 0
  private readonly lastUse = new Map<string, number>()

  constructor(limit: number = CAST_WINDOW_SIZE) {
    this.limit = Math.max(1, Math.trunc(limit))
  }

  get size(): number {
    return this.queue.length
  }

  /** 窗口最近一次记录的章号（null = 从未记录）。 */
  get chapterIndex(): number | null {
    return this.lastChapterIndex
  }

  /** 进章：与上一章不相邻（且不是同一章）就清空窗口；连续下一章与同章重排保留。 */
  enterChapter(chapterIndex: number | undefined): void {
    if (chapterIndex === undefined) return
    if (this.lastChapterIndex !== null
      && chapterIndex !== this.lastChapterIndex
      && chapterIndex !== this.lastChapterIndex + 1) {
      this.queue = []
      // 跳章 = 换了一段上下文：LRU 的「多久没用过」也一起作废，别让上一段/上一本书的账影响新章
      this.lastUse.clear()
    }
    this.lastChapterIndex = chapterIndex
  }

  /** 记一条对白分配（旁白不调这里）；超深即挤掉最老一条。`communityId` 用于跨阵营音色复用偏好。 */
  record(speakerId: string, voiceId: string, chapterIndex?: number, communityId?: number): void {
    this.enterChapter(chapterIndex)
    this.queue.push({
      speakerId,
      voiceId,
      ...(communityId === undefined ? {} : { communityId }),
    })
    while (this.queue.length > this.limit) this.queue.shift()
    this.ticket += 1
    this.lastUse.set(voiceId, this.ticket)
  }

  /** 最近窗口（新→旧按记录序；测试与审计只读拷贝）。 */
  recent(): readonly ConflictWindowEntry[] {
    return this.queue.map((entry) => ({ ...entry }))
  }

  /** 别的角色最近用过的音色：自己用过的音色不算「冲突」（同一主角跨章保持同声）。 */
  voicesUsedByOthers(speakerId: string): Set<string> {
    const used = new Set<string>()
    for (const entry of this.queue) {
      if (entry.speakerId !== speakerId) used.add(entry.voiceId)
    }
    return used
  }

  /**
   * 按社团分账的近期音色：`same` = 同社区别人用过（尽量避让），`other` = 别的社区用过
   * （V_zh 紧张时优先跨阵营复用——久未同台的两派共用一支声不会当场穿帮）。
   * 自己用过的、或任一侧没有 communityId 的条目不进这两张表。
   */
  communityVoicesOf(speakerId: string, communityId: number | undefined): { same: Set<string>; other: Set<string> } {
    const same = new Set<string>()
    const other = new Set<string>()
    if (communityId === undefined) return { same, other }
    for (const entry of this.queue) {
      if (entry.speakerId === speakerId || entry.communityId === undefined) continue
      if (entry.communityId === communityId) same.add(entry.voiceId)
      else other.add(entry.voiceId)
    }
    return { same, other }
  }

  /** 该角色最近一次用过的音色（没有 = undefined）；给「主角别每章换声」的粘性用。 */
  lastVoiceOf(speakerId: string): string | undefined {
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const entry = this.queue[index]
      if (entry !== undefined && entry.speakerId === speakerId) return entry.voiceId
    }
    return undefined
  }

  /** 音色最后一次出场序号（0 = 从未出场，LRU 里排最前）。 */
  lastUsedAt(voiceId: string): number {
    return this.lastUse.get(voiceId) ?? 0
  }

  reset(): void {
    this.queue = []
    this.lastChapterIndex = null
    this.lastUse.clear()
  }
}

/** 选角输入：章规划草稿 + 候选音色 + 全局图谱历史。 */
export interface CastInput {
  engineId: string
  /** 旁白音色；空串 = 调用方没显式选（不移出候选池）。 */
  narratorVoiceId: string
  availableVoices: readonly TtsVoice[]
  entities: readonly ResolvedEntity[]
  storedEntities: Readonly<Record<string, StoredEntityRecord>>
  fragments: readonly PlanFragmentDraft[]
  targetLang?: 'zh' | 'en'
  /** 章号：驱动滑窗的跳章清空；缺席 = 不清（测试 / 单章直调）。 */
  chapterIndex?: number
}

export interface CastResult {
  fragments: TtsPlanFragment[]
  castSummary: TtsChapterCastItem[]
  collisionBudgetExceeded: boolean
  /** 这一章的音色指派走了 KM 全局匹配还是静态贪心（审计读数，不上 wire）。 */
  strategy: 'km' | 'greedy'
}

type RoleTier = 'main' | 'supporting' | 'extra'

interface CastEntityRow {
  entity: ResolvedEntity
  stored: StoredEntityRecord | undefined
  roleTier: RoleTier
  /** 主角保护排序用的全局历史提及数（stored 优先）。 */
  effectiveMentionCount: number
}

interface Slot {
  voiceId: string
  locked: boolean
}

const AGE_TARGET: Readonly<Record<EntityAgeHint, number | null>> = {
  child: 0.15,
  teen: 0.3,
  adult: 0.55,
  elder: 0.8,
  unknown: null,
}

function clampGender(score: number): number {
  if (!Number.isFinite(score)) return 0
  return Math.max(-1, Math.min(1, score))
}

/** 有效性别线索：显式覆盖（含 `unknown`）原样生效；无覆盖时单章没证据才回退全局历史。
 *  「这一章没写性别」不是「中性」，但用户 / 导演显式判定的「未知」就是中性——两者不许折叠。 */
function effectiveGenderScoreOf(
  entity: Pick<ResolvedEntity, 'genderScore' | 'genderOverride'>,
  stored: Pick<StoredEntityRecord, 'genderScore'> | undefined,
): number {
  if (entity.genderOverride !== undefined) return clampGender(entity.genderScore)
  return clampGender(entity.genderScore !== 0 ? entity.genderScore : stored?.genderScore ?? 0)
}

/** 静态画像距离：越低越贴合。自定义音色（未入预置表）给中性基线 0。 */
function fitCost(entity: ResolvedEntity, stored: StoredEntityRecord | undefined, voice: TtsVoice): number {
  const preset = lookupVoicePreset(voice.id)
  if (preset === undefined) return 0
  const gender = effectiveGenderScoreOf(entity, stored)
  const ageHint = entity.ageHint !== 'unknown' ? entity.ageHint : stored?.ageHint ?? 'unknown'
  const features = preset.features
  // 方向一致给奖励、相反给重罚：`gender * features.gender < -0.25` 是「明显相反」的判据。
  let cost = -(gender * features.gender) * 2
  if (gender * features.gender < -0.25) cost += 100
  const ageTarget = AGE_TARGET[ageHint]
  if (ageTarget !== null) cost += Math.abs(features.age - ageTarget) * 4
  return cost
}

/** 有效性别线索：显式覆盖原样生效，否则单章没证据回退全局历史。 */
function effectiveGenderOf(row: CastEntityRow): number {
  return effectiveGenderScoreOf(row.entity, row.stored)
}

/** 有效年龄档：同性别线索的回退口径。 */
function effectiveAgeOf(row: CastEntityRow): EntityAgeHint {
  return row.entity.ageHint !== 'unknown' ? row.entity.ageHint : row.stored?.ageHint ?? 'unknown'
}

/** KM 的可配对投影：只带匹配需要的最小面。 */
function pairableOf(row: CastEntityRow): KmPairableEntity {
  return { entityId: row.entity.entityId, genderScore: effectiveGenderOf(row), ageHint: effectiveAgeOf(row) }
}

/** 主角/支持/章内临时角色的划分：池只够这么几个独立槽，章内临时角色永远是 EXTRA。 */
function rankEntities(input: CastInput, poolSize: number): CastEntityRow[] {
  const rows = input.entities
    .filter((entity) => entity.entityId !== NARRATOR_ENTITY_ID)
    .map((entity): CastEntityRow => {
      const stored = Object.hasOwn(input.storedEntities, entity.entityId)
        ? input.storedEntities[entity.entityId]
        : undefined
      return {
        entity,
        stored,
        roleTier: 'supporting',
        effectiveMentionCount: stored?.mentionCount ?? entity.mentionCount,
      }
    })
  const chapterScoped = (row: CastEntityRow): boolean => /^ch\d+:/u.test(row.entity.entityId)
  const mainLimit = Math.min(3, Math.max(0, poolSize))
  const ordered = [...rows].sort((a, b) =>
    b.effectiveMentionCount - a.effectiveMentionCount
    || b.entity.dialogueCount - a.entity.dialogueCount
    || a.entity.entityId.localeCompare(b.entity.entityId))
  let mainCount = 0
  for (const row of ordered) {
    if (chapterScoped(row)) {
      row.roleTier = 'extra'
      continue
    }
    if (row.stored?.roleTier === 'main' && mainCount < mainLimit) {
      row.roleTier = 'main'
      mainCount += 1
    } else if (row.stored?.roleTier === 'extra') {
      row.roleTier = 'extra'
    }
  }
  // 图谱尚无主档（首章 / 纯新实体）时，才按历史提及数补足 MAIN 槽；已有图谱排位时配角不顶替主角槽。
  const hasStoredMain = Object.values(input.storedEntities).some((item) => item.roleTier === 'main')
  if (!hasStoredMain) {
    for (const row of ordered) {
      if (row.roleTier !== 'supporting') continue
      if (mainCount >= mainLimit) break
      row.roleTier = 'main'
      mainCount += 1
    }
  }
  return [...ordered].sort((a, b) => {
    const rank = (tier: RoleTier): number => tier === 'main' ? 0 : tier === 'supporting' ? 1 : 2
    return rank(a.roleTier) - rank(b.roleTier)
      || b.effectiveMentionCount - a.effectiveMentionCount
      || a.entity.entityId.localeCompare(b.entity.entityId)
  })
}

function voicePoolOf(input: CastInput): TtsVoice[] {
  const targetLang = input.targetLang ?? 'zh'
  const sameLang = input.availableVoices.filter((voice) => {
    const language = inferVoiceLanguage(voice)
    return language === targetLang || language === 'unknown'
  })
  let pool = sameLang.length > 0 ? sameLang : [...input.availableVoices]
  // 旁白占着同一支音色时主角会和旁白同声；只在池里还有别的选择时才剔
  if (pool.length >= 2 && input.narratorVoiceId !== '') {
    const withoutNarrator = pool.filter((voice) => voice.id !== input.narratorVoiceId)
    if (withoutNarrator.length > 0) pool = withoutNarrator
  }
  return pool
}

/** 从片 id（`ch<章号>:…`）推断章号：调用方没显式给 `chapterIndex` 时也能识别跳章。 */
function inferChapterOf(fragments: readonly PlanFragmentDraft[]): number | undefined {
  for (const fragment of fragments) {
    const match = /^ch(\d+):/u.exec(fragment.id)
    if (match?.[1] !== undefined) return Number(match[1])
  }
  return undefined
}

export class SlotCaster {
  /** 防冲突滑窗跨章存活：同一本书连续听下去才不会每章给主角换声。 */
  readonly window: ConflictWindowState

  constructor(opts: { windowSize?: number } = {}) {
    this.window = new ConflictWindowState(opts.windowSize ?? CAST_WINDOW_SIZE)
  }

  /** 计划命中缓存时把这一章的指派补记进滑窗：缓存不该绕过「近期别声」的避让集。
   *  同章重复命中不重复记账（窗口的 chapterIndex 已是本章时直接返回）。 */
  observe(fragments: readonly TtsPlanFragment[], chapterIndex: number | undefined): void {
    if (chapterIndex === undefined || this.window.chapterIndex === chapterIndex) return
    this.window.enterChapter(chapterIndex)
    for (const fragment of fragments) {
      if (fragment.kind === 'narration' || fragment.speakerId === NARRATOR_ENTITY_ID) continue
      if (fragment.voiceId === undefined) continue
      this.window.record(fragment.speakerId, fragment.voiceId, chapterIndex)
    }
  }

  cast(input: CastInput): CastResult {
    const chapterIndex = input.chapterIndex ?? inferChapterOf(input.fragments)
    this.window.enterChapter(chapterIndex)
    const pool = voicePoolOf(input)
    const rows = rankEntities(input, pool.length)
    const dialogueSpeakers = new Set<string>()
    for (const fragment of input.fragments) {
      if (fragment.kind !== 'narration' && fragment.speakerEntityId !== NARRATOR_ENTITY_ID) {
        dialogueSpeakers.add(fragment.speakerEntityId)
      }
    }
    const collisionBudgetExceeded = dialogueSpeakers.size > 0
      && (pool.length === 0 || dialogueSpeakers.size >= pool.length)

    const assignments = new Map<string, Slot>()
    const mainVoices = new Set<string>()
    const assignedVoices = new Set<string>()
    const rowsById = new Map(rows.map((row) => [row.entity.entityId, row]))
    // 第一刀永远是用户锁定：锁定音色不进 KM 的候选池，也不被重排。
    const pending: CastEntityRow[] = []
    for (const row of rows) {
      const locks = row.stored?.lockedVoicesByEngine
      const lockedId = locks !== undefined && Object.hasOwn(locks, input.engineId)
        ? locks[input.engineId]
        : undefined
      const lockedVoice = lockedId === undefined
        ? undefined
        : input.availableVoices.find((voice) => voice.id === lockedId)
      if (lockedVoice !== undefined) {
        assignments.set(row.entity.entityId, { voiceId: lockedVoice.id, locked: true })
        assignedVoices.add(lockedVoice.id)
        if (row.roleTier === 'main') mainVoices.add(lockedVoice.id)
        continue
      }
      pending.push(row)
    }

    const freeVoices = (): TtsVoice[] => pool.filter((voice) => !assignedVoices.has(voice.id))
    const assign = (row: CastEntityRow, voiceId: string): void => {
      assignments.set(row.entity.entityId, { voiceId, locked: false })
      assignedVoices.add(voiceId)
      if (row.roleTier === 'main') mainVoices.add(voiceId)
    }
    let usedKm = false
    // 门槛判定只在「未锁定实体 + 剩余音色」上做：锁定的那一刀不该替 KM 凑数。
    if (canUseKmMatching(freeVoices(), pending.map(pairableOf))) {
      // 分档匹配：MAIN 先拿最优解，SUPPORTING 再在剩余池上做全局最优，EXTRA 最后兜底。
      // 单档内仍是一次完整 KM；分档只保证主角保护不被「全局最优」拿去换配角。
      for (const tier of ['main', 'supporting', 'extra'] as const) {
        const tierRows = pending.filter((row) => row.roleTier === tier && !assignments.has(row.entity.entityId))
        if (tierRows.length === 0) continue
        const voices = freeVoices()
        if (voices.length === 0) break
        if (tierRows.length >= 2 && canUseKmMatching(voices, tierRows.map(pairableOf))) {
          const rowsForKm = tierRows.slice(0, voices.length)
          const matrix = rowsForKm.map((row) => voices.map((voice) => this.costOf(row, voice)))
          const entitiesForKm = rowsForKm.map((row) => ({ entityId: row.entity.entityId }))
          for (const match of matchVoicesKm(entitiesForKm, voices, matrix)) {
            const row = rowsById.get(match.entityId)
            if (row !== undefined) assign(row, match.voiceId)
          }
          usedKm = true
        }
        for (const row of tierRows) {
          if (assignments.has(row.entity.entityId)) continue
          const chosen = this.chooseVoice(row, pool, mainVoices, assignedVoices)
          if (chosen !== undefined) assign(row, chosen)
        }
      }
    } else {
      for (const row of pending) {
        const chosen = this.chooseVoice(row, pool, mainVoices, assignedVoices)
        if (chosen !== undefined) assign(row, chosen)
      }
    }

    // 滑窗按对白实际播放序记录；旁白不占槽（它读默认/旁白音色，不是角色槽）。
    for (const fragment of input.fragments) {
      if (fragment.kind === 'narration' || fragment.speakerEntityId === NARRATOR_ENTITY_ID) continue
      const slot = assignments.get(fragment.speakerEntityId)
      if (slot === undefined) continue
      const communityId = rowsById.get(fragment.speakerEntityId)?.stored?.communityId
      this.window.record(
        fragment.speakerEntityId,
        slot.voiceId,
        chapterIndex,
        communityId,
      )
    }

    const fragments: TtsPlanFragment[] = input.fragments.map((fragment) => {
      const slot = assignments.get(fragment.speakerEntityId)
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
        ...(slot === undefined ? {} : { voiceId: slot.voiceId }),
        emotionTag: fragment.emotionTag,
        ...(fragment.instruction === undefined ? {} : { instruction: fragment.instruction }),
        pauseBeforeMs: fragment.pauseBeforeMs,
        pauseAfterMs: fragment.pauseAfterMs,
        confidence: fragment.confidence,
        ...(fragment.isLowConfidence ? { isLowConfidence: true } : {}),
      }
    })

    const castSummary: TtsChapterCastItem[] = rows.map((row) => {
      const slot = assignments.get(row.entity.entityId)
      const lockApplied = slot?.locked === true
      const locks = row.stored?.lockedVoicesByEngine
      const lockMissingOnEngine = !lockApplied && locks !== undefined && Object.keys(locks).length > 0
      return {
        speakerId: row.entity.entityId,
        speakerName: row.entity.displayName,
        mentionCount: row.effectiveMentionCount,
        dialogueCount: row.entity.dialogueCount,
        ...(slot === undefined ? {} : { voiceId: slot.voiceId }),
        ...(lockApplied ? { locked: true } : {}),
        ...(lockMissingOnEngine ? { lockMissingOnEngine: true } : {}),
      }
    })

    return { fragments, castSummary, collisionBudgetExceeded, strategy: usedKm ? 'km' : 'greedy' }
  }

  /**
   * KM 的标量代价：画像拟合 + 主角粘性 + 近期别声 + 社团偏好。
   * 同社区别人用过的音色 +15（尽量避开），别的社区用过的 -10（V_zh 紧张时优先跨阵营复用）。
   */
  private costOf(row: CastEntityRow, voice: TtsVoice): number {
    const ownRecent = this.window.lastVoiceOf(row.entity.entityId)
    const othersRecent = this.window.voicesUsedByOthers(row.entity.entityId)
    const communities = this.window.communityVoicesOf(row.entity.entityId, row.stored?.communityId)
    return fitCost(row.entity, row.stored, voice)
      + (ownRecent === voice.id ? -50 : 0)
      + (othersRecent.has(voice.id) ? 25 : 0)
      + (communities.same.has(voice.id) ? 15 : 0)
      + (communities.other.has(voice.id) ? -10 : 0)
  }

  /** 给一个角色挑音色：先保证不抢 MAIN 槽，再按「画像拟合 + 近期别声 + LRU」排序。 */
  private chooseVoice(
    row: CastEntityRow,
    pool: readonly TtsVoice[],
    mainVoices: ReadonlySet<string>,
    assignedVoices: ReadonlySet<string>,
  ): string | undefined {
    if (pool.length === 0) return undefined
    const ownRecent = this.window.lastVoiceOf(row.entity.entityId)
    const othersRecent = this.window.voicesUsedByOthers(row.entity.entityId)
    const mainTaken = (voice: TtsVoice): boolean =>
      row.roleTier !== 'main' && mainVoices.has(voice.id)
    const available = pool.filter((voice) => !mainTaken(voice))
    if (available.length === 0) {
      // 池里所有音色都被 MAIN 占着：EXTRA 不许抢主角的音色，宁可这一章没有独立声。
      return row.roleTier === 'main' ? pool[0]?.id : undefined
    }
    const notAssigned = available.filter((voice) => !assignedVoices.has(voice.id))
    const notRecentOthers = available.filter((voice) => !othersRecent.has(voice.id))
    // 候选优先级：未分配且不在近期别声里 > 未分配 > 任意非 MAIN；同级再比画像与 LRU。
    const tiers: TtsVoice[][] = []
    const first = notAssigned.filter((voice) => !othersRecent.has(voice.id))
    if (first.length > 0) tiers.push(first)
    if (notAssigned.length > 0) tiers.push(notAssigned)
    if (notRecentOthers.length > 0) tiers.push(notRecentOthers)
    tiers.push(available)
    const candidates = tiers[0] ?? available
    const scored = candidates.map((voice) => {
      const stickiness = ownRecent === voice.id ? -50 : 0
      const otherPenalty = othersRecent.has(voice.id) ? 25 : 0
      const communities = this.window.communityVoicesOf(row.entity.entityId, row.stored?.communityId)
      const communityPenalty = communities.same.has(voice.id) ? 15 : 0
      const communityBonus = communities.other.has(voice.id) ? -10 : 0
      return {
        voice,
        score: fitCost(row.entity, row.stored, voice) + stickiness + otherPenalty + communityPenalty + communityBonus,
        usedAt: this.window.lastUsedAt(voice.id),
      }
    })
    scored.sort((a, b) => a.score - b.score || a.usedAt - b.usedAt || a.voice.id.localeCompare(b.voice.id))
    return scored[0]?.voice.id
  }
}