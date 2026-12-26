import type { SearchGroup, SearchPlan } from '@dsh-novel/shared/wire.js'
import type { NovelSource } from '../types.js'
import { aiParticipates, participates } from '../sources/participation.js'
import type { SearchJobRun } from '../sources/search-job.js'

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

  /** 仅在入口解释筛选：缺省不限，界面空数组也不限，AI 显式空数组为零家。
   *  按注册表顺序取交集，重复点名不会增加请求，复杂度为源数与点名数之和。 */
  private select(caller: 'ui' | 'ai', ids?: readonly string[], signal?: AbortSignal): NovelSource[] {
    signal?.throwIfAborted()
    const eligible = caller === 'ai' ? aiParticipates : participates
    const want = ids === undefined || (caller === 'ui' && ids.length === 0) ? null : new Set(ids)
    return this.parts.sources().filter((source) => (want === null || want.has(source.id)) && eligible(source))
  }

  /** 搜索参与计划只对外投影 id，执行循环直接使用选中的书源。 */
  plan(): SearchPlan {
    return { sourceIds: this.select('ui').map((source) => source.id) }
  }

  /** 计数与执行绑定到同一批源；任务槽、终态与取消仍由 SearchJobs 持有。 */
  prepareJob(keyword: string, sourceIds?: readonly string[]): { total: number; run: SearchJobRun } {
    const sources = this.select('ui', sourceIds)
    return {
      total: sources.length,
      run: (onGroup, shouldStop, signal) => this.execute(keyword, sources, { onGroup, shouldStop, signal }),
    }
  }

  async searchForAi(
    keyword: string,
    opts?: { sourceIds?: string[]; signal?: AbortSignal },
  ): Promise<{ eligible: number; groups: SearchGroup[] }> {
    const { sourceIds, ...run } = opts ?? {}
    const sources = this.select('ai', sourceIds, run.signal)
    const groups = await this.execute(keyword, sources, run)
    return { eligible: sources.length, groups }
  }

  async run(keyword: string, opts?: SearchRunOptions): Promise<SearchGroup[]> {
    const { sourceIds, ...run } = opts ?? {}
    return this.execute(keyword, this.select('ui', sourceIds, run.signal), run)
  }

  /**
   * 唯一执行循环：参与集已经确定，空集始终零请求。按完成序增量交付，返回值仍按参搜源序。
   */
  private async execute(
    keyword: string,
    sources: readonly NovelSource[],
    opts: Omit<SearchRunOptions, 'sourceIds'>,
  ): Promise<SearchGroup[]> {
    const { signal, shouldStop, onGroup } = opts
    signal?.throwIfAborted() // 已取消的调用一条源都不问
    if (sources.length === 0) return []
    // new Array 是**稀疏**的：按完成序回填，中途停止会留洞——类型照实写，收尾 filter 才是洞的唯一出口
    const groups = new Array<SearchGroup | undefined>(sources.length)
    const step = this.parts.parallelStep()
    // 游标式有界 worker 池：批内一个超时慢源不会再让其余槽位空等整批（按批 Promise.all 的队头阻塞）。
    let cursor = 0
    const stopped = (): boolean => shouldStop?.() === true || signal?.aborted === true
    const worker = async (): Promise<void> => {
      for (;;) {
        if (stopped()) return
        const index = cursor
        cursor += 1
        const s = sources[index]
        if (s === undefined) return
        const group = await this.parts.searchOne(s, keyword, signal)
        groups[index] = group
        onGroup?.(group, index)
      }
    }
    const workers = Math.min(step, sources.length)
    await Promise.all(Array.from({ length: workers }, worker))
    // 取消（signal）与「用户停 UI 搜索」（shouldStop）不同：后者保留已搜到的命中，前者在工具面必须**抛**。
    signal?.throwIfAborted()
    return groups.filter((g): g is SearchGroup => g !== undefined)
  }
}
