import type { SearchGroup, SearchPlan } from '@dsh-novel/shared/wire.js'
import type { NovelSource } from '../types.js'
import { aiParticipates, participates } from '../sources/participation.js'

/**
 * 聚合搜索的编排缝：参与集 / 收窄约定 / 分批循环都在这里，门面只持有 `SearchRunner` 并把
 * `registry.list()`、`searchOne` 与活 `searchParallel` 交给它。做成类而不是函数，是因为
 * `startSearchJob` 要拿同一份循环当后台任务体；循环只此一处（`ADR-0122`）。
 */
export interface SearchRunnerParts {
  /** 全量源清单（registry.list()）；参与集过滤在 runner 内一次完成。 */
  sources: () => readonly NovelSource[]
  /** 单源搜索：错误已由门面归成 SearchGroup，取消仍抛。 */
  searchOne: (source: NovelSource, keyword: string, signal?: AbortSignal) => Promise<SearchGroup>
  /** 当前每批并行数（已由门面按当前配置校验；runner 不再造第二份校验）。 */
  parallelStep: () => number
}

export interface SearchRunOptions {
  /** UI 面约定：缺省或空数组 = 未限定，搜全部参与源。 */
  sourceIds?: string[]
  onGroup?: (group: SearchGroup, index: number) => void
  /** 协作式停止：置位后不再开新的源；不负责中止在途（取消请传 `signal`）。 */
  shouldStop?: () => boolean
  /** 调用方取消：在途请求也随之中止；收尾时抛。 */
  signal?: AbortSignal
}

export class SearchRunner {
  private readonly parts: SearchRunnerParts

  constructor(parts: SearchRunnerParts) {
    this.parts = parts
  }

  /** 搜索参与计划：参与者 id 清单只在这里投影一次（客户端分批 / 进度 / 后台任务同源）。 */
  plan(): SearchPlan {
    return {
      sourceIds: this.parts
        .sources()
        .filter((s) => participates(s))
        .map((s) => s.id),
    }
  }

  /**
   * AI 工具面的收窄：只问 aiParticipates 的源；`sourceIds` 缺省 = 全部 AI 候选，
   * 显式空数组 = 零请求（不能落回 UI 的「空即全部」约定，`ADR-0097` 决定 3）。
   */
  async searchForAi(
    keyword: string,
    opts?: { sourceIds?: string[]; signal?: AbortSignal },
  ): Promise<{ eligible: number; groups: SearchGroup[] }> {
    opts?.signal?.throwIfAborted()
    const plan = this.parts
      .sources()
      .filter((s) => aiParticipates(s))
      .map((s) => s.id)
    const want = opts?.sourceIds
    // 空数组不折「没点名」：want 传了就是一次收窄请求，收窄到空就是零请求（eligible 0）
    const ids = want === undefined ? plan : plan.filter((id) => want.includes(id))
    if (ids.length === 0) return { eligible: 0, groups: [] }
    const groups = await this.run(keyword, {
      sourceIds: ids,
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
    })
    return { eligible: ids.length, groups }
  }

  /**
   * 聚合搜索的**唯一循环**：按参与集与 `sourceIds` 过滤，按 `parallelStep` 分批；
   * `onGroup` 按完成序增量交付，返回值仍按参搜源序。UI 面的空 `sourceIds` 读作「未限定」。
   */
  async run(keyword: string, opts?: SearchRunOptions): Promise<SearchGroup[]> {
    const want = opts?.sourceIds
    const signal = opts?.signal
    signal?.throwIfAborted() // 已取消的调用一条源都不问
    const wantSet = want === undefined || want.length === 0 ? null : new Set(want)
    const sources = this.parts.sources().filter((s) => participates(s) && (wantSet === null || wantSet.has(s.id)))
    // new Array 是**稀疏**的：按完成序回填，中途停止会留洞——类型照实写，收尾 filter 才是洞的唯一出口
    const groups = new Array<SearchGroup | undefined>(sources.length)
    const step = this.parts.parallelStep()
    // 游标式有界 worker 池：批内一个超时慢源不会再让其余槽位空等整批（按批 Promise.all 的队头阻塞）。
    let cursor = 0
    const stopped = (): boolean => opts?.shouldStop?.() === true || signal?.aborted === true
    const worker = async (): Promise<void> => {
      for (;;) {
        if (stopped()) return
        const index = cursor
        cursor += 1
        const s = sources[index]
        if (s === undefined) return
        const group = await this.parts.searchOne(s, keyword, signal)
        groups[index] = group
        opts?.onGroup?.(group, index)
      }
    }
    const workers = Math.max(1, Math.min(step, sources.length))
    if (sources.length > 0) await Promise.all(Array.from({ length: workers }, worker))
    // 取消（signal）与「用户停 UI 搜索」（shouldStop）不同：后者保留已搜到的命中，前者在工具面必须**抛**。
    signal?.throwIfAborted()
    return groups.filter((g): g is SearchGroup => g !== undefined)
  }
}
