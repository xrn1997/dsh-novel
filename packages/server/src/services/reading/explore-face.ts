import { type ResolvedConfig } from '../../config.js'
import type { CancelReceipt, ExploreSnapshot, ExploreSources, JobStarted, SearchGroup } from '@dsh-novel/shared/wire.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { exploreEpoch } from '../cache/cache-epoch.js'
import { InvalidRequestError } from '../http/errors.js'
import { KindCache } from '../sources/explore-cache.js'
import type { ExploreJobs } from '../sources/explore-job.js'
import { deriveExploreSources, fetchExploreGroup } from '../sources/explore.js'
import { exploreParticipates } from '../sources/participation.js'
import type { SourceRequest } from '../sources/source-request.js'
import type { SourceRegistry } from '../sources/sources.js'
import type { NovelSource } from '../types.js'

/**
 * 书城发现面的门面动词（分类浏览）：持有者 `ExploreJobs` 不认识注册表与站点，
 * 源/入口解析（`pickEntry`）与单页抓取（`runExplorePage`）归这一层；`ReadingService` 同名委托。
 */

/** 一次点名解析出来的那一**条**分类入口：执行体要的三样（打哪个源、拿什么地址、按哪份代际存快照）。
 *  `pickEntry` 交出它、`runExplorePage` 收下它，两处各写一遍匿名形状就是让这条契约没有名字。 */
interface ExploreEntry {
  source: NovelSource
  kindUrl: string
  epoch: string
}

export interface ExploreFaceDeps {
  registry: SourceRegistry
  sourceRequest: SourceRequest
  exploreCache: KindCache
  exploreJobs: ExploreJobs
  live: Pick<ResolvedConfig, 'searchTimeoutMs' | 'jsTimeoutMs'>
}

export class ExploreFace {
  private readonly deps: ExploreFaceDeps

  constructor(deps: ExploreFaceDeps) {
    this.deps = deps
  }

  /** 发现面的**按源**清单（本地派生，**零网络请求**）：书城左栏两级的同一份材料。
   *  参与集判据与 `searchPlan` 同源（`exploreParticipates` = 启停 invariant + 声明了分类入口）。
   *  派生本身归 `explore.ts` 的 `deriveExploreSources`（纯函数），本方法只套 wire 信封。 */
  sources(): ExploreSources {
    return { sources: deriveExploreSources(this.deps.registry.list()) }
  }

  /** 提交一轮分类浏览：**一个源、一个类、从第 1 页起**。点名不在可选集里的源一律抛错而不是给空轮次
   *  （空轮次会被读成「这一类没有书」）。抛 `InvalidRequestError`：值域判据归门面，HTTP 面经
   *  `errors.classify` 映射成 400。命中进程内快照即零请求。 */
  start(sourceId: string, kind: string): JobStarted {
    const entry = this.pickEntry(sourceId, kind)
    if (entry === null) throw new InvalidRequestError(`该源没有可用的分类入口：${sourceId} · ${kind}`)
    return this.deps.exploreJobs.start(sourceId, kind, (emit, page, signal) =>
      this.runExplorePage(entry, page, emit, signal),
    )
  }

  /** 续下一页（**同一轮**，不换 id）。页码由持有者算（`ExploreJobRun` 的页码位），本层不再按快照页号 +1：
   *  失败的一页没占到，按它 +1 等于把失败页消费掉、永不再打。没得发就如实 null，路由回 409。
   *  「还有没有更多」的判据只有 `hasMore` 一条（在途时它自己就是 false），再判一次就是给同一条读数立第二个主人。
   *  **续页归属**：带 `jobId` 时必须续的是读面点名的那一轮——换轮后迟到的续页命令不推进新轮；
   *  旧调用方缺席 = 续当前轮（兼容）。
   *  **入口解析不出（源刚被删 / 类改名）也按「没得发」走 null**，不跟 `start` 共用抛错：
   *  那是用户点名点不到，这里是轮次仍在界面上的下一页——拿注册表变动算用户操作失误，还会让红错误盖掉已有书单。 */
  loadMore(jobId?: string): JobStarted | null {
    const snap = this.deps.exploreJobs.snapshot()
    if (snap === null || !snap.hasMore) return null
    if (jobId !== undefined && snap.id !== jobId) return null
    const entry = this.pickEntry(snap.sourceId, snap.kind)
    if (entry === null) return null
    return this.deps.exploreJobs.advance(snap.kind, (emit, page, signal) =>
      this.runExplorePage(entry, page, emit, signal),
    )
  }

  /** 分类轮次读面：**全量**快照（跨页累积住服务端持有者）；null = 从未提交过或已过保留期。 */
  snapshot(): ExploreSnapshot | null {
    return this.deps.exploreJobs.snapshot()
  }

  /** 停止当前这一轮正在跑的那一批（按 `jobId + batch` 归责）：服务端立即落终态，已抓到的书单保留。 */
  cancel(jobId: string, batch: number): CancelReceipt {
    return { cancelled: this.deps.exploreJobs.cancelRound(jobId, batch, '用户停止了分类浏览') }
  }

  /** 分类轮次的「变了」信号口（SSE 路由用它拉全量帧；信号不带数据）。返回退订口。 */
  subscribe(listener: () => void): () => void {
    return this.deps.exploreJobs.signal.subscribe(listener)
  }

  /** 源与类都要现查：入口地址与代际在这里一次算好交给执行体。「点不到」的三种情形合成一条判据
   *  （参与判据仍归 `exploreParticipates` 一处）。拿不到就返回 null、**不在此替调用方定后果**：
   *  提交时点不到是用户点名失败（抛，落 400），续页时点不到是没得可加载（null，落 409）。
   *  代际用 `exploreEpoch` 而非 `rulesEpoch`：后者把 ruleExplore* 一族全归 'none'，作者改了发现规则
   *  而入口地址不动时，陈旧书目会一直撑到 TTL 结束。 */
  private pickEntry(sourceId: string, kind: string): ExploreEntry | null {
    const s = this.deps.registry.list().find((x) => x.id === sourceId)
    const hit = s?.rules.ruleExploreKinds.find((k) => k.title === kind)
    if (s === undefined || hit === undefined || !exploreParticipates(s)) return null
    return { source: s, kindUrl: hit.url, epoch: exploreEpoch(s.rules, s.baseUrl) }
  }

  /** 一轮里的一页：交给执行体的东西全部现成；取消归持有者（代际点穴），运行器不查停止位。 */
  private async runExplorePage(
    entry: ExploreEntry,
    page: number,
    emit: (g: SearchGroup) => void,
    signal: AbortSignal,
  ): Promise<void> {
    emit(
      await withSourceRuntime(() =>
        fetchExploreGroup(entry.source, entry.kindUrl, this.deps.sourceRequest, {
          timeoutMs: this.deps.live.searchTimeoutMs,
          jsTimeoutMs: this.deps.live.jsTimeoutMs,
          page,
          cache: this.deps.exploreCache,
          epoch: entry.epoch,
          signal,
        }),
      ),
    )
  }
}
