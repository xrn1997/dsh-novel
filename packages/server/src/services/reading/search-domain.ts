import type { ResolvedConfig } from '../../config.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { detailFieldsOf, hitsOfContexts } from '../bridge.js'
import type { SearchFaceResult } from '../sources/search-face.js'
import { fetchSearchPage } from '../sources/search-face.js'
import { failureReceiptOf } from '../sources/failure.js'
import type { SourceRequest } from '../sources/source-request.js'
import type { SourceRegistry } from '../sources/sources.js'
import { SearchJobs } from '../sources/search-job.js'
import type { NovelSource } from '../types.js'
import { searchGroupBaseOf } from '@dsh-novel/shared/wire.js'
import type {
  CancelReceipt,
  ExploreSnapshot,
  ExploreSources,
  JobStarted,
  SearchGroup,
  SearchHit,
  SearchJobSnapshot,
  SearchPlan,
} from '@dsh-novel/shared/wire.js'
import { Explore } from './explore.js'
import { assertCanStart } from './lifecycle.js'
import { SearchRunner } from './search-run.js'

/** `searchParallel` 的值域尺（唯一住址）：非正整数会让批循环 `i += n` 永不终止，一律炸。
 *  ref 快路径整份跳过 schema，故读数口每轮再过这一把；一轮只取一个值，避免 `i += n` 与
 *  `slice(i, i + n)` 用不同步长导致批次重叠或漏行。 */
export function requireParallelStep(n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`searchParallel 必须为正整数，收到 ${String(n)}`)
  return n
}

export interface SearchDomainDeps {
  registry: SourceRegistry
  sourceRequest: SourceRequest
  live: Pick<ResolvedConfig, 'searchParallel' | 'searchTimeoutMs' | 'jsTimeoutMs'>
  /** 共享卸载信号：卸载后拒绝再提交搜索 / 发现任务。 */
  signal: AbortSignal
}

/**
 * 搜索与发现域深模块：参与集 / 批量循环（`SearchRunner`）、后台搜索轮次（`SearchJobs`）、
 * 单源搜索与发现页（`Explore`）收在同一句柄后。HTTP / 工具面只按需取用。
 */
export class SearchDomain {
  private readonly deps: SearchDomainDeps
  private readonly jobs = new SearchJobs()
  private readonly explore: Explore
  private readonly runner: SearchRunner

  constructor(deps: SearchDomainDeps) {
    this.deps = deps
    this.explore = new Explore({
      registry: deps.registry,
      sourceRequest: deps.sourceRequest,
      live: deps.live,
    })
    this.runner = new SearchRunner({
      sources: () => deps.registry.list(),
      searchOne: (s, keyword, signal) => this.searchOne(s, keyword, signal),
      parallelStep: () => requireParallelStep(deps.live.searchParallel),
    })
  }

  /** 一次性收齐全部命中：编排（参与集 / 空 sourceIds 约定 / 批循环）归 `SearchRunner`。 */
  search(keyword: string, opts?: { sourceIds?: string[]; signal?: AbortSignal }): Promise<SearchGroup[]> {
    return this.runner.run(keyword, opts)
  }

  /** AI 工具面的聚合搜索：只问 `aiParticipates` 的源；空 `sourceIds` = 零请求（`ADR-0097` 决定 3）。 */
  searchForAi(
    keyword: string,
    opts?: { sourceIds?: string[]; signal?: AbortSignal },
  ): Promise<{ eligible: number; groups: SearchGroup[] }> {
    return this.runner.searchForAi(keyword, opts)
  }

  /** 搜索参与计划：参与者 id 清单的投影归 `SearchRunner.plan`。 */
  plan(): SearchPlan {
    return this.runner.plan()
  }

  /** 提交后台搜索：参与集和运行体由 SearchRunner 一次确定。 */
  startJob(keyword: string, opts?: { sourceIds?: string[] }): JobStarted {
    assertCanStart(this.deps.signal)
    const job = this.runner.prepareJob(keyword, opts?.sourceIds)
    return this.jobs.start(keyword, job.total, job.run)
  }

  /** 停止本轮搜索：立即落终态并经 AbortSignal 中止在途请求，已搜出的命中留在读面。 */
  cancelJob(jobId: string): CancelReceipt {
    return { cancelled: this.jobs.cancelRound(jobId, '用户停止了搜索') }
  }

  /** 搜索任务读面：`since` = 客户端已收到的组数（完成序游标）；null = 无任务或已过保留期。 */
  snapshot(since = 0): SearchJobSnapshot | null {
    return this.jobs.snapshot(since)
  }

  /** 搜索任务的「变了」信号口（SSE 路由用它拉增量）。返回退订口。 */
  subscribe(listener: () => void): () => void {
    return this.jobs.signal.subscribe(listener)
  }

  // ── 分类浏览（书城）───────────────────────────────────────────────────

  exploreSources(): ExploreSources {
    return this.explore.sources()
  }

  startExplore(sourceId: string, kind: string): JobStarted {
    assertCanStart(this.deps.signal)
    return this.explore.start(sourceId, kind)
  }

  /** 续同一轮的下一页；带 `jobId` 时只续读面点名的那一轮。 */
  loadMoreExplore(jobId?: string): JobStarted | null {
    assertCanStart(this.deps.signal)
    return this.explore.loadMore(jobId)
  }

  exploreSnapshot(): ExploreSnapshot | null {
    return this.explore.snapshot()
  }

  cancelExplore(jobId: string, batch: number): CancelReceipt {
    return this.explore.cancel(jobId, batch)
  }

  subscribeExplore(listener: () => void): () => void {
    return this.explore.subscribe(listener)
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────

  /** 卸载时同步通知全部搜索与发现任务停止。 */
  cancelAll(reason: string): void {
    this.jobs.cancel(reason)
    this.explore.cancelAll(reason)
  }

  private searchOne(s: NovelSource, keyword: string, signal?: AbortSignal): Promise<SearchGroup> {
    // 一次单源搜索 = 一个源操作：本次搜索里的所有 `@js` 共用一枚 worker（不再按 eval 起 worker）。
    return withSourceRuntime(async () => {
      // 源状态失败原因按需建键：SearchGroup 是跨半载荷，走 `packages/shared/src/wire.ts` 的「缺席即不建键」口径
      const base = searchGroupBaseOf(s)
      try {
        // 请求语义全走搜索面（search-face.ts，与探针同一实现）：模板解析/组装/超时/解码/列表求值
        const page = await fetchSearchPage(s, keyword, this.deps.sourceRequest, {
          timeoutMs: this.deps.live.searchTimeoutMs,
          jsTimeoutMs: this.deps.live.jsTimeoutMs,
          ...(signal === undefined ? {} : { signal }),
        })
        if (!page.ok) {
          return { ...base, error: { code: 'RuleMissing', message: page.message } }
        }
        if (page.shape === 'info') {
          // 整段响应就是详情页（搜索结果即详情页的形态）：按详情规则展开成**一条**书目
          const hit = await this.infoHitOf(s, page)
          return { ...base, hits: hit === null ? [] : [hit] }
        }
        const hits = await hitsOfContexts(s, 'search', page.subEval, page.contexts, page.landedUrl)
        return { ...base, hits }
      } catch (e) {
        // 取消不是「这一源搜失败了」：不写进结果集——把被掐掉的一轮当成完整事实，比报错更坏
        if (signal?.aborted === true) throw signal.reason ?? e
        return { ...base, error: failureReceiptOf(e) }
      }
    })
  }

  /** 搜索面 info 形态的一条书目：字段走 bridge.detailFieldsOf，求值基准是落地地址，书地址用面算好的 bookUrl。
   *  书名为空 → null：只有书名非空才收这一条，「0 命中」是**结果**不是失败。 */
  private async infoHitOf(
    s: NovelSource,
    page: Extract<SearchFaceResult, { ok: true; shape: 'info' }>,
  ): Promise<SearchHit | null> {
    const f = await detailFieldsOf(s, page.subEval, page.body, page.landedUrl, { onEmptyInit: 'no-book' })
    if (f === null || f.title === null || f.title.trim() === '') return null
    return {
      title: f.title,
      author: f.author,
      url: page.bookUrl,
      coverUrl: f.coverUrl,
      intro: f.intro,
      lastChapterName: f.lastChapterName,
      kind: f.kind,
      wordCount: f.wordCount,
    }
  }
}
