import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '../cache/storage.js'
import { log } from '../http/log.js'
import { isTtsEmotionTag, isTtsMode } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan, TtsMode } from '@dsh-novel/shared/wire.js'

/**
 * 章计划的内存缓存：键由九个字段确定性哈希而成，值是有界的整章计划。
 *
 * 为什么键是九个字段而不是「书 + 章」：计划里的音色、指令与切分粒度同时受章节文本、引擎能力
 * 指纹、实体图版本与播放模式影响。少带任何一位，都会让旧计划在能力变化后继续冒充新计划
 * （例如换引擎后仍按旧档位切角色块）。
 *
 * 实体历史的增长**不**进键（章记录不动 graphRevision，否则同一章第二次读计划永远命中不了缓存）；
 * 复听旧章的陈旧风险改由「章实录入图后按书失效其它计划」覆盖（见 `invalidateBook` 的 `keepPlanKey`）。
 *
 * 有界 LRU 防止长书把整本计划钉在进程里。另有可选磁盘落盘：`<dataDir>/tts-plans/<storageKey>/
 * <planKey>.json`——与 `tts-graph/<storageKey>.json` 同键，删书钩子拿一个 storageKey 就能清两棵树。
 * 磁盘写是尽力而为的派生缓存（失败只 warn，不打断播放）；删除是删书语义的一部分，调用方会 await。
 */

/** 计划键的容量（章数）：64 章约等于「当前书 + 下一本书开头」的内存预算。 */
export const DEFAULT_PLAN_STORE_CAPACITY = 64

/** 磁盘缓存目录名（与 `tts-graph` 同级）。 */
export const TTS_PLANS_DIR = 'tts-plans'

/** 目录名只收安全字符；URL / 任意 bookKey 折成 `book-<16 hex>`，绝不把 `..` 带进路径。 */
const SAFE_DIR_KEY = /^[A-Za-z0-9_-]{1,80}$/u

function dirKeyOf(key: string): string {
  if (SAFE_DIR_KEY.test(key) && key !== '.' && key !== '..') return key
  return `book-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

export interface PlanStoreOptions {
  /** 数据根（`<dataDir>/tts-plans`）；缺席 = 纯内存（直装缝没给数据根）。 */
  dir?: string
}

export interface PlanKeyInput {
  /** 跨源书身份优先；弱身份退回条目身份（bookKey）。 */
  identityOrBookKey: string
  chapterIndex: number
  chapterTextHash: string
  profileFingerprint: string
  /** 实体图版本：接实时版本号，固定 0。 */
  graphRevision: number
  mode: TtsMode
  /** 引擎标识：音色池与分引擎锁归各自引擎，同指纹不同引擎绝不共享同一份计划。 */
  engineId?: string
  /** 实际生效的旁白音色（含 query 临时指定）：改变旁白需重排池中排除项，不与旧计划撞键。 */
  narratorVoice?: string
  /** 当前引擎可用音色 id 列表的排序哈希：同语种音色数不变但换了音色（如切模型）也要换键。 */
  voicePoolHash?: string
}

/** 多元组 → SHA-256 前 24 位 hex（96 bit）：足够区分，又不至于把键长成整段哈希。 */
export function buildPlanKey(input: PlanKeyInput): string {
  const material = JSON.stringify([
    input.identityOrBookKey,
    input.chapterIndex,
    input.chapterTextHash,
    input.profileFingerprint,
    input.graphRevision,
    input.mode,
    input.engineId ?? '',
    input.narratorVoice ?? '',
    input.voicePoolHash ?? '',
  ])
  return createHash('sha256').update(material).digest('hex').slice(0, 24)
}

/** 有界 LRU：`Map` 的插入序即新旧序，get 命中时移到末尾。 */
export class PlanStore {
  private readonly capacity: number
  private readonly plans = new Map<string, TtsChapterPlan>()
  /** `null` = 纯内存。 */
  private readonly dir: string | null
  /** 磁盘操作串行链（写与删同序，避免删目录后又冒出旧文件）。 */
  private disk: Promise<void> = Promise.resolve()
  /** 每本书目录的失效代数：`load` 跨磁盘 await 返回后若代数已变，丢弃读到的旧盘快照。 */
  private readonly dirEpochs = new Map<string, number>()
  /** 卸载闸：插件卸载后旧实例不得再写 / 删同数据根，避免覆盖重建实例的计划。 */
  private disposed = false

  constructor(capacity?: number, opts?: PlanStoreOptions)
  constructor(opts?: PlanStoreOptions)
  constructor(capacityOrOpts: number | PlanStoreOptions = DEFAULT_PLAN_STORE_CAPACITY, opts: PlanStoreOptions = {}) {
    const capacity = typeof capacityOrOpts === 'number' ? capacityOrOpts : DEFAULT_PLAN_STORE_CAPACITY
    const options = typeof capacityOrOpts === 'number' ? opts : capacityOrOpts
    this.capacity = Math.max(1, Math.trunc(capacity))
    this.dir = options.dir === undefined ? null : path.join(options.dir, TTS_PLANS_DIR)
    this.sweepStalePlans()
  }

  get size(): number {
    return this.plans.size
  }

  get rootDir(): string | null {
    return this.dir
  }

  get(planKey: string): TtsChapterPlan | null {
    const plan = this.plans.get(planKey)
    if (plan === undefined) return null
    this.plans.delete(planKey)
    this.plans.set(planKey, plan)
    return plan
  }

  /**
   * 读计划：内存命中即回；未命中才读 `<tts-plans>/<storageKey>/<planKey>.json`。
   * 键里含正文哈希与能力 / 图谱版本，所以磁盘命中等价于「这些输入都没变」，不需要再核一遍。
   * 坏文件按未命中处理（派生缓存读不出来的后果只是重算），顺手删掉。
   */
  async load(planKey: string, storageKey: string): Promise<TtsChapterPlan | null> {
    const cached = this.get(planKey)
    if (cached !== null) return cached
    if (this.dir === null) return null
    const dirKey = dirKeyOf(storageKey)
    const epochBefore = this.dirEpochs.get(dirKey) ?? 0
    // 等挂起的写/删盘操作落定，避免与 invalidateBook / deleteBookPlans 读到删前旧文件。
    await this.disk.catch(() => undefined)
    if ((this.dirEpochs.get(dirKey) ?? 0) !== epochBefore) return null
    const afterWait = this.get(planKey)
    if (afterWait !== null) return afterWait
    const file = path.join(mustDir(this.dir), dirKey, `${planKey}.json`)
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    } catch {
      return null
    }
    if ((this.dirEpochs.get(dirKey) ?? 0) !== epochBefore) return null
    const plan = planFromDisk(parsed, planKey)
    if (plan === null) {
      void this.enqueue(() => fs.rm(file, { force: true }))
      return null
    }
    this.remember(plan)
    return plan
  }

  set(plan: TtsChapterPlan): void {
    this.remember(plan)
    this.persist(plan)
  }

  /** 只进内存 LRU：淘汰最旧项时把它的磁盘文件一并清掉（磁盘是内存的投影，不上第二套容量账）。 */
  private remember(plan: TtsChapterPlan): void {
    this.plans.delete(plan.planKey)
    this.plans.set(plan.planKey, plan)
    while (this.plans.size > this.capacity) {
      const oldest = this.plans.keys().next()
      if (oldest.done === true) break
      const evicted = this.plans.get(oldest.value)
      this.plans.delete(oldest.value)
      if (evicted !== undefined) this.removePlanFile(evicted)
    }
  }

  /** 导演异步补丁：只改在场项；缺席返回 null（不允许凭空造一份计划）。 */
  patch(planKey: string, update: (plan: TtsChapterPlan) => TtsChapterPlan): TtsChapterPlan | null {
    const current = this.get(planKey)
    if (current === null) return null
    const next = update(current)
    this.set(next)
    return next
  }

  /** 按书失效（用户纠错 / 改配置 / 章实录入图）：identityKey / bookKey / storageKey 三条身份都认。
   *  `keepPlanKey` = 刚生成的那一份（章实录入图后保留它，其余章的历史依据已陈旧）。
   *  磁盘同根一并排进删除链（尽力而为；调用方不必等派生缓存的 I/O）；保留项的文件是例外——
   *  目录级 `rm -rf` 会把它一起清掉，所以带 `keepPlanKey` 时按文件删。 */
  invalidateBook(identityOrBookKey: string, keepPlanKey?: string): number {
    const dirKeys = new Set<string>([dirKeyOf(identityOrBookKey)])
    let removed = 0
    for (const [planKey, plan] of this.plans) {
      if (planKey === keepPlanKey) continue
      if (
        plan.identityKey === identityOrBookKey ||
        plan.bookKey === identityOrBookKey ||
        plan.storageKey === identityOrBookKey
      ) {
        this.plans.delete(planKey)
        removed += 1
        dirKeys.add(dirKeyOf(plan.storageKey ?? plan.identityKey ?? plan.bookKey))
      }
    }
    for (const key of dirKeys) {
      this.dirEpochs.set(key, (this.dirEpochs.get(key) ?? 0) + 1)
    }
    if (this.dir !== null) {
      for (const key of dirKeys) {
        if (keepPlanKey === undefined) this.removeDir(key)
        else this.removePlanFilesExcept(key, keepPlanKey)
      }
    }
    return removed
  }

  /** 整本删计划（删书最后引用）：内存 + `tts-plans/<storageKey>/` 目录；返回删掉的内存计划数。 */
  async deleteBookPlans(identityOrBookKey: string): Promise<number> {
    const removed = this.invalidateBook(identityOrBookKey)
    if (this.dir !== null) {
      // invalidateBook 已把目录删排进链；再等同一目录一次，确保调用方拿到「删干净」的语义。
      const dirKey = dirKeyOf(identityOrBookKey)
      this.dirEpochs.set(dirKey, (this.dirEpochs.get(dirKey) ?? 0) + 1)
      await this.enqueue(() => fs.rm(path.join(mustDir(this.dir), dirKey), { recursive: true, force: true }))
    }
    return removed
  }

  /** 等齐磁盘写与目录删除（测试与 `ReadingService.flush` 用）。 */
  async flush(): Promise<void> {
    for (;;) {
      const pending = this.disk
      await pending.catch(() => undefined)
      if (this.disk === pending) return
    }
  }

  /** 卸载闸：排队中的磁盘任务执行时跳过；内存计划随实例一起丢弃。 */
  dispose(): void {
    this.disposed = true
  }

  // ── 磁盘（尽力而为的派生缓存）────────────────────────────────────────────

  /** 启动后台清扫（排进磁盘链）：每本书目录只保留最新 `capacity` 份计划文件，上进程遗留的旧计划不再无限堆积。 */
  private sweepStalePlans(): void {
    if (this.dir === null) return
    void this.enqueue(async () => {
      const root = mustDir(this.dir)
      const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => null)
      if (entries === null) return
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dir = path.join(root, entry.name)
        const names = await fs.readdir(dir).catch(() => null)
        if (names === null) continue
        const files: Array<{ file: string; mtimeMs: number }> = []
        for (const name of names) {
          if (!name.endsWith('.json')) continue
          const abs = path.join(dir, name)
          const stat = await fs.stat(abs).catch(() => null)
          if (stat !== null && stat.isFile()) files.push({ file: abs, mtimeMs: stat.mtimeMs })
        }
        files.sort((a, b) => b.mtimeMs - a.mtimeMs)
        for (const stale of files.slice(this.capacity)) {
          if (this.disposed) return
          await fs.rm(stale.file, { force: true }).catch(() => undefined)
        }
      }
    })
  }

  private persist(plan: TtsChapterPlan): void {
    if (this.dir === null) return
    // T0 计划 = 每段一条整段旁白，字节几乎全是章节正文抄本；它由引擎直读正文即时生成，
    // 落盘没有缓存收益，只会让 `tts-plans/` 多存一份全书。
    if (plan.effectiveTier === 'T0') return
    const dirKey = dirKeyOf(plan.storageKey ?? plan.identityKey ?? plan.bookKey)
    const file = path.join(mustDir(this.dir), dirKey, `${plan.planKey}.json`)
    // 先落内存派生缓存：写入失败只 warn，不把一次起播变成磁盘故障报告。
    void this.enqueue(() => writeJsonAtomic(file, plan))
  }

  /** 淘汰 / 失效时删掉那一份计划文件（尽力而为；目录整体清理由 `deleteBookPlans` 负责）。 */
  private removePlanFile(plan: TtsChapterPlan): void {
    if (this.dir === null || plan.effectiveTier === 'T0') return
    const dirKey = dirKeyOf(plan.storageKey ?? plan.identityKey ?? plan.bookKey)
    const file = path.join(mustDir(this.dir), dirKey, `${plan.planKey}.json`)
    void this.enqueue(() => fs.rm(file, { force: true }))
  }

  private removeDir(dirKey: string): void {
    if (this.dir === null) return
    const target = path.join(mustDir(this.dir), dirKey)
    void this.enqueue(() => fs.rm(target, { recursive: true, force: true }))
  }

  /** 目录级失效但保留刚生成的那一份：只删其它计划文件（含上一进程遗留的）。 */
  private removePlanFilesExcept(dirKey: string, keepPlanKey: string): void {
    if (this.dir === null) return
    const dir = path.join(mustDir(this.dir), dirKey)
    const keep = `${keepPlanKey}.json`
    void this.enqueue(async () => {
      let names: string[]
      try {
        names = await fs.readdir(dir)
      } catch {
        return
      }
      await Promise.all(
        names
          .filter((name) => name !== keep)
          .map((name) => fs.rm(path.join(dir, name), { recursive: true, force: true })),
      )
    })
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.disk
      .catch(() => undefined)
      .then(() => {
        if (this.disposed) return
        return task()
      })
      .catch((e: unknown) => {
        log.warn('章计划磁盘缓存操作失败（只影响派生缓存，播放照常）：', e)
      })
    this.disk = run
    return run
  }
}

/** `dir` 在调用点已判非空；这个具名出口只是让 `noUncheckedIndexedAccess` 之外的编译器跟上。 */
function mustDir(dir: string | null): string {
  if (dir === null) throw new Error('PlanStore 未挂磁盘')
  return dir
}

/** 磁盘读回的形状门：键必须自洽，其余字段是可播放所需的最小集合；坏形状按未命中处理。 */
function nonnegativeIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function planFromDisk(value: unknown, planKey: string): TtsChapterPlan | null {
  if (typeof value !== 'object' || value === null) return null
  const plan = value as Partial<TtsChapterPlan>
  if (plan.planKey !== planKey) return null
  if (!nonnegativeIndex(plan.planVersion) || !nonnegativeIndex(plan.chapterIndex)) return null
  if (typeof plan.bookKey !== 'string') return null
  if (!isTier(plan.effectiveTier) || !isTtsMode(plan.mode)) return null
  if (!Array.isArray(plan.fragments) || !Array.isArray(plan.castSummary)) return null
  if (!plan.fragments.every(isFragmentShape)) return null
  // `directorPending` 是「本进程里有一条 LLM 复核在途」的瞬态旗标，不跨进程成立
  delete plan.directorPending
  return plan as TtsChapterPlan
}

function isTier(value: unknown): value is TtsChapterPlan['effectiveTier'] {
  return value === 'T0' || value === 'T1' || value === 'T2'
}

/** 分片是否具备播放层真正要读的字段（其余字段坏了顶多念得糙，字段缺失会让播放层拿 undefined 算数）。 */
function isFragmentShape(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const fragment = value as Partial<TtsChapterPlan['fragments'][number]>
  return (
    typeof fragment.id === 'string' &&
    typeof fragment.text === 'string' &&
    nonnegativeIndex(fragment.paragraphIndex) &&
    nonnegativeIndex(fragment.fragmentIndex) &&
    isTtsEmotionTag(fragment.emotionTag) &&
    nonnegativeIndex(fragment.pauseBeforeMs) &&
    nonnegativeIndex(fragment.pauseAfterMs)
  )
}
