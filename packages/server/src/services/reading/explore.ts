import { type ResolvedConfig } from '../../config.js'
import type {
  CancelReceipt,
  ExploreSnapshot,
  ExploreSources,
  JobStarted,
  SearchGroup,
  SearchHit,
} from '@dsh-novel/shared/wire.js'
import { searchGroupBaseOf } from '@dsh-novel/shared/wire.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { exploreEpoch } from '../cache/cache-epoch.js'
import { InvalidRequestError } from '../http/errors.js'
import { hitRuleOf, hitsOfContexts } from '../bridge.js'
import { isNativeSource } from '../sources/normalize.js'
import { readListPage } from '../sources/list-page.js'
import { exploreParticipates } from '../sources/participation.js'
import { failureReceiptOf } from '../sources/failure.js'
import { ExploreJobs } from '../sources/explore-job.js'
import type { SourceRequest } from '../sources/source-request.js'
import type { SourceRegistry } from '../sources/sources.js'
import type { NovelSource } from '../types.js'

/**
 * 发现面（书城）的单一深模块：按源分类派生、单页抓取（含模板/裁页判据）、进程内快照 LRU、
 * 在途轮次持有者与门面动词全收在这里（`ADR-0036`）。`Explore` 是唯一对外门面；纯函数导出仅供
 * 单测与文档取证。
 */

export type KindPageResult = { ok: false; code: 'RuleMissing'; message: string } | { ok: true; hits: SearchHit[] }

/** 发一次分类页请求并取回条目。
 *  **第几页由调用方给**（缺省第 1 页）：一轮里抓哪些页、抓几页是编排方的事——书城先摊开首页，
 *  再翻才是用户点出来的（跨源翻页的代价是「分类数 × 页数」的请求数，所以「翻」不能是默认行为）。
 *  条目装配不在本模块：规则来源档、字段位与一个条目上下文怎么收成一条书目，单点在
 *  `bridge.hitFieldsOf`（档位与理由也住那里）。 */
export async function fetchKindPage(
  source: NovelSource,
  kindUrl: string,
  request: SourceRequest,
  timeoutMs?: number,
  jsTimeoutMs?: number,
  page = 1,
  signal?: AbortSignal,
): Promise<KindPageResult> {
  // 「这次用哪份模板」的判据（本函数是它的主人，裁决与被否决的方案见 `ADR-0027`）：
  // **先问源级模板 `ruleExploreUrl` 在场吗**——在场就用它（它带的就是原生分页语义，`{{kind}}` 填入口
  // 地址、`{{page}}` 走首页裁页）；平铺 raw 顶层写了同名键时非原生方言也走得进这一格，所以**方言
  // 不决定它的有无**。源级缺席才按方言兜底：legado 的分类入口**自带**整条模板（自带 `{{page}}`，
  // 还可能带请求修饰串后缀），拿它当模板且不裁页；原生方言没写就如实 RuleMissing——不许拿 slug 当
  // 模板，拼出「站点根地址 + slug」是替源猜布局（宁炸不猜）。
  // 一句话：**方言只决定兜底，不决定优先。**
  const sourceTemplate = source.rules.ruleExploreUrl
  const template = sourceTemplate ?? (isNativeSource(source.raw) ? null : kindUrl)
  // 书名规则按**规则来源档**取：整套启用时换发现面那一套，闸关照读通用搜索键（整档一刀切，
  // 不逐字段回落——判据与理由住 `bridge.hitRuleOf` / `ADR-0027`）
  const name = hitRuleOf(source, 'explore', 'ruleBookName')
  // 书名规则缺失按**规则缺失**回报，而不是产出一串没有标题的书目：照赋值路径走会静默出 0 本，
  // 本仓的口径是「空结果不得冒充失败」，反过来让「读不出任何东西」冒充成一次正常空分类同样不许。
  if (template === null || name === null) {
    const missing = [
      // 缺模板这一支只有原生方言会走到：legado 的分类入口自带地址，地址为空的条目在导入侧就不进城
      // （判空尺见 `explore-url.parseExploreKinds`），这里拿不到空入口。
      template === null ? 'ruleFind.url' : null,
      name === null ? '书名规则' : null,
    ].filter((x): x is string => x !== null)
    return { ok: false, code: 'RuleMissing', message: `发现规则缺失：缺 ${missing.join('、')}` }
  }
  // 裁页跟着「本次用的是哪份模板」走，不跟着方言走：源级模板带的就是原生分页语义（首页不裁的代价见
  // `request.assembleRequest`）；分类自带地址那一份怎么翻页是源自己写死的，替它裁等于改它的语义。
  // 变量恒给 kind 与 page 两个：模板里没写的占位不参与替换（判据见 `engine/template.isPlaceholder`），
  // 多带一个用不到的变量在黑盒上没有签名，故不为它另立用例。
  // 列表规则缺失（发现面整套覆盖里 list 恒非空，故只可能来自回落那一侧）：空规则求值即空列表，
  // 是「这个分类没条目」不是「规则没了」——与搜索面同一条口径，不折叠成失败。
  const sharedVars: Record<string, string> = { kind: kindUrl, page: String(page) }
  const read = await readListPage(source, request, {
    template,
    vars: { kind: kindUrl, page },
    trimFirstPage: sourceTemplate !== null,
    sharedVars,
    listRule: hitRuleOf(source, 'explore', 'ruleBookList'),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(jsTimeoutMs === undefined ? {} : { jsTimeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  })
  // 求值与相对链接基准 = 落地地址（浏览器语义，与搜索/目录/正文面同口径）
  const hits = await hitsOfContexts(source, 'explore', read.subEval, read.contexts, read.landedUrl)
  return { ok: true, hits }
}

export const EXPLORE_CACHE_TTL_MS = 15 * 60_000

export interface KindCacheKey {
  sourceId: string
  /** 该源上这一类的**入口地址**（`fetchExploreGroup` 收的那个入参）：原生方言下它是填进 `{{kind}}` 的
   *  slug，legado 方言下它是整条模板——键这一侧不解释它是哪一种，两方言同形。
   *  **槽位按地址切、不按分类名切**（裁决主人 `explore.ts` 的 `fetchExploreGroup`：地址跟源一起走，
   *  按源列出的标题清单存不下唯一地址；键也由它自己组装）。后果如实：同一源把两个
   *  分类名声明成同一地址时它们**共用一个槽位**，第二次进入零请求。
   *  地址不另进规则代际（它已是键的一半，见 `cache-epoch.exploreEpoch`）。 */
  kind: string
  /** 该源的规则代际：换规则自然失效——复用 cache-epoch 的算式，不新造时效。
   *  收 `string | number` 是因为本仓的代际生产者 `rulesEpoch` 产出摘要串、而键这一侧无权替它发明
   *  一次摘要→数字的转换（转换会掩盖代际的来源，也让「换规则即失效」取决于转换是否无损）。 */
  epoch: string | number
  /** 第几页。**第 2 页与第 1 页是两份不同的快照**：站点上的页码就是不同的那份书单，共用一个槽位会让
   *  「继续加载」端出首页那一组，用户看到的是同一批书被当成新的一页。 */
  page: number
}

/** 逐源分类结果的内存快照。**只活在进程内**：落盘要连带代际、清理与删源连带，成本远大于收益。
 *  也**不做手动刷新出口**——与既有「没有清缓存出口是设计」同口径。 */
export class KindCache {
  private readonly map = new Map<string, { group: SearchGroup; at: number }>()

  /** 代际值的两种拼法（`7` 与 `'7'`）必须落在不同槽位：键里带上它的类型，否则一个数字代际的
   *  调用方与一个摘要串代际的调用方会静默共用槽位——而它们对「规则变了吗」的答案是两回事。 */
  private static keyOf(k: KindCacheKey): string {
    return `${k.sourceId}\u0000${k.kind}\u0000${typeof k.epoch}\u0000${k.epoch}\u0000${k.page}`
  }

  get(k: KindCacheKey, now: number): SearchGroup | null {
    const hit = this.map.get(KindCache.keyOf(k))
    if (hit === undefined) return null
    if (now - hit.at > EXPLORE_CACHE_TTL_MS) {
      this.map.delete(KindCache.keyOf(k))
      return null
    }
    return hit.group
  }

  put(k: KindCacheKey, group: SearchGroup, now: number): void {
    // 过期条目的清理由 put 一并承担：只在 get 时惰性清理时，换规则/换页留下的旧代际条目
    // 要等「恰好再取同一键」才被回收，长驻进程里会按代际数累积。
    // 这一趟是 O(表大小)/写。这里**没有硬容量闸**：表只由「TTL 内的活跃键」决定，跨窗口的旧条目
    // 每次 put 都会收走，所以不随运行时长无限累积；但同一 TTL 窗口内的键数仍随请求量增长——
    // 这是已知代价，不拿一个拍脑袋的条数上限去换「误删刚拿到的书单」。
    for (const [key, hit] of this.map) {
      if (now - hit.at > EXPLORE_CACHE_TTL_MS) this.map.delete(key)
    }
    this.map.set(KindCache.keyOf(k), { group, at: now })
  }
}

export function deriveExploreSources(sources: NovelSource[]): ExploreSources['sources'] {
  const out: ExploreSources['sources'] = []
  for (const s of sources) {
    if (!exploreParticipates(s)) continue
    const titles: string[] = []
    for (const k of s.rules.ruleExploreKinds) if (!titles.includes(k.title)) titles.push(k.title)
    out.push({ id: s.id, name: s.name, groups: s.groups, status: s.status, kinds: titles })
  }
  return out
}

/** 单源一页：查进程内快照 → 命中即零请求 → 未命中才抓 → 只有成功才写回缓存 → 出一个组。
 *  本函数只处理一个源；「哪些源该打」在提交时就点完名了，不要在这里加批循环或 skip 集合。
 *  缓存键含 `page`：第 2 页与第 1 页是两份不同的快照。代际由**调用方**算好传进来且**必填**
 *  （`exploreEpoch` 的消费者在服务层，这一层不认识规则形状）：给它一个缺省就是给未来的调用方
 *  一个永不变代的槽位——作者改了发现规则而快照键不动，陈旧书目会一直撑到 TTL 结束，
 *  而那正是这份代际存在的理由。必填让「没接代际」在编译期就没有第二种写法。
 *  **抓取失败与规则缺失**以带 `error` 的组交回——`ExploreSnapshot` 的
 *  「这一页没问到」全靠这条 error 落到 `error` 泳道上，别改成抛；**唯一例外是取消**：
 *  `signal` 已中止时原样上抛（批次已被停止 / 替换，不把取消折成站点失败）。
 */
export async function fetchExploreGroup(
  source: NovelSource,
  kindUrl: string,
  request: SourceRequest,
  cfg: {
    timeoutMs: number
    jsTimeoutMs?: number
    page?: number
    cache?: KindCache
    epoch: string | number
    now?: () => number
    signal?: AbortSignal
  },
): Promise<SearchGroup> {
  const now = cfg.now ?? Date.now
  // 源状态失败原因按需建键：SearchGroup 是跨半载荷，走 `packages/shared/src/wire.ts` 的「缺席即不建键」口径
  const base = searchGroupBaseOf(source)
  const page = cfg.page ?? 1
  const key = { sourceId: source.id, kind: kindUrl, epoch: cfg.epoch, page }
  const cached = cfg.cache?.get(key, now())
  if (cached !== undefined && cached !== null) return cached
  try {
    cfg.signal?.throwIfAborted()
    const fetched = await fetchKindPage(source, kindUrl, request, cfg.timeoutMs, cfg.jsTimeoutMs, page, cfg.signal)
    if (!fetched.ok) return { ...base, error: { code: fetched.code, message: fetched.message } }
    const group = { ...base, hits: fetched.hits }
    // 只写成功结果：把失败也缓存住，等于把一次偶发故障钉死到 TTL 结束
    cfg.cache?.put(key, group, now())
    return group
  } catch (e) {
    if (cfg.signal?.aborted === true) throw e
    return { ...base, error: failureReceiptOf(e) }
  }
}

/** 一次点名解析出来的那一**条**分类入口：执行体要的三样（打哪个源、拿什么地址、按哪份代际存快照）。
 *  `pickEntry` 交出它、`runExplorePage` 收下它，两处各写一遍匿名形状就是让这条契约没有名字。 */
interface ExploreEntry {
  source: NovelSource
  kindUrl: string
  epoch: string
}

export interface ExploreDeps {
  registry: SourceRegistry
  sourceRequest: SourceRequest
  live: Pick<ResolvedConfig, 'searchTimeoutMs' | 'jsTimeoutMs'>
}

export class Explore {
  private readonly deps: ExploreDeps
  /** 分类浏览的在途轮次持有者与进程内快照缓存：只住这一处。 */
  private readonly jobs = new ExploreJobs()
  private readonly cache = new KindCache()

  constructor(deps: ExploreDeps) {
    this.deps = deps
  }

  /** 卸载收尾：停下当前在途的一轮（立即落终态，已抓到的书单保留）。 */
  cancelAll(reason: string): void {
    this.jobs.cancel(reason)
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
    return this.jobs.start(sourceId, kind, (emit, page, signal) => this.runExplorePage(entry, page, emit, signal))
  }

  /** 续下一页（**同一轮**，不换 id）。页码由持有者算（`ExploreJobRun` 的页码位），本层不再按快照页号 +1：
   *  失败的一页没占到，按它 +1 等于把失败页消费掉、永不再打。没得发就如实 null，路由回 409。
   *  「还有没有更多」的判据只有 `hasMore` 一条（在途时它自己就是 false），再判一次就是给同一条读数立第二个主人。
   *  **续页归属**：带 `jobId` 时必须续的是读面点名的那一轮——换轮后迟到的续页命令不推进新轮；
   *  旧调用方缺席 = 续当前轮（兼容）。
   *  **入口解析不出（源刚被删 / 类改名）也按「没得发」走 null**，不跟 `start` 共用抛错：
   *  那是用户点名点不到，这里是轮次仍在界面上的下一页——拿注册表变动算用户操作失误，还会让红错误盖掉已有书单。 */
  loadMore(jobId?: string): JobStarted | null {
    const snap = this.jobs.snapshot()
    if (snap === null || !snap.hasMore) return null
    if (jobId !== undefined && snap.id !== jobId) return null
    const entry = this.pickEntry(snap.sourceId, snap.kind)
    if (entry === null) return null
    return this.jobs.advance(snap.kind, (emit, page, signal) => this.runExplorePage(entry, page, emit, signal))
  }

  /** 分类轮次读面：**全量**快照（跨页累积住服务端持有者）；null = 从未提交过或已过保留期。 */
  snapshot(): ExploreSnapshot | null {
    return this.jobs.snapshot()
  }

  /** 停止当前这一轮正在跑的那一批（按 `jobId + batch` 归责）：服务端立即落终态，已抓到的书单保留。 */
  cancel(jobId: string, batch: number): CancelReceipt {
    return { cancelled: this.jobs.cancelRound(jobId, batch, '用户停止了分类浏览') }
  }

  /** 分类轮次的「变了」信号口（SSE 路由用它拉全量帧；信号不带数据）。返回退订口。 */
  subscribe(listener: () => void): () => void {
    return this.jobs.signal.subscribe(listener)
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
          cache: this.cache,
          epoch: entry.epoch,
          signal,
        }),
      ),
    )
  }
}
