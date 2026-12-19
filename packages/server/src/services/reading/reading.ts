import { type ResolvedConfig } from '../../config.js'
import { detailFieldsOf, detailReadOf, hitsOfContexts } from '../bridge.js'
import { exploreEpoch } from '../cache/cache-epoch.js'
import { chapterContentToText, PLAY_UNIT_MAX } from '@dsh-novel/shared/chapter-text.js'
import { InvalidRequestError, SourceNotFoundError } from '../http/errors.js'
import { BookContent, type ChapterReadOptions } from './book-content.js'
import { WebViewRuntime } from '../http/webview.js'
import type { Fetcher } from '../http/fetcher.js'
import { log } from '../http/log.js'
import { KindCache } from '../sources/explore-cache.js'
import { ExploreJobs } from '../sources/explore-job.js'
import { deriveExploreSources, fetchExploreGroup } from '../sources/explore.js'
import { planExportRange, type ExportOutcome } from './export.js'
import { SourceJobs } from '../local/import-job.js'
import { SearchJobs } from '../sources/search-job.js'
import type { ImportFile, JobState } from '../local/import-job.js'
import type { LocalResource } from '../local/localbooks.js'
import { LocalLifecycle } from '../local/local-lifecycle.js'
import { exploreParticipates } from '../sources/participation.js'
import { SearchRunner } from './search-run.js'
import type { ProbeOutcome } from '../sources/probe.js'
import { fetchSearchPage } from '../sources/search-face.js'
import { failureReceiptOf } from '../sources/failure.js'
import type { SearchFaceResult } from '../sources/search-face.js'
import { Shelf } from '../local/shelf.js'
import { fetchSourceText } from '../sources/source-request.js'
import type { SourceRequest } from '../sources/source-request.js'
import { SourceRegistry } from '../sources/sources.js'
import { withSourceRuntime } from '@dsh-novel/engine/source-runtime.js'
import { SourceAdmin } from './source-admin.js'
import type { ImportOutcome, LoginOutcome } from './source-admin.js'
import { ShelfOps } from './shelf-ops.js'
import { TtsAdmin } from './tts-admin.js'
import type { TtsParts } from './tts-admin.js'
import { TtsPlan } from './tts-plan.js'
import { searchGroupBaseOf, TTS_RATE } from '@dsh-novel/shared/wire.js'
import type { AudioResource } from '../tts/tts-cache.js'
import { PlanStore } from '../tts/plan-store.js'
import { BookGraphStore } from '../tts/graph/book-graph-store.js'
import { ChapterDirectorPlugin } from '../tts/director/director-plugin.js'
import type { ChapterCarryState } from '../tts/planner/types.js'
import { DramaExporter } from '../tts/drama-export.js'
import type { DramaAudioResource } from '../tts/drama-export.js'
import type { NovelSource } from '../types.js'

// ── 公开类型（冻结：HTTP 面 / 工具面 / UI 只准用这套）──────────────────
// 值形状定义在 wire 契约（packages/shared/src/wire.ts）；此处 re-export 保持既有 import 路径，改形状去 shared。
export type {
  SearchHit,
  SearchGroup,
  ChapterEntry,
  BookDetail,
  SearchJobSnapshot,
  ExploreSources,
  ExploreSnapshot,
} from '@dsh-novel/shared/wire.js'
/** 本地资源读口（含流/MIME 的 Node 内部形状）：api 层从本模块取用，不去 localbooks 抄第二处 */
export type { LocalResource } from '../local/localbooks.js'
import type {
  BookDetail,
  BookNavigation,
  ChapterContent,
  ExploreSources,
  ExploreSnapshot,
  TtsEngineImportReceipt,
  RemoveReceipt,
  ListenState,
  LocalImportResponse,
  LocalImportWarning,
  SearchGroup,
  SearchHit,
  SearchPlan,
  SearchJobSnapshot,
  ChapterEntry,
  ShelfBook,
  ShelfEntry,
  ShelfMetaPatch,
  SourcePublic,
  SourceCapabilities,
  SourceCapabilityPatch,
  SynthesisReceipt,
  SynthesisRequest,
  TtsEngineInput,
  TtsEnginePublic,
  TtsSourcesView,
  TtsBookCastView,
  TtsCastConstraintBody,
  TtsCastOrganizeBody,
  TtsCastOrganizeResult,
  TtsCastPutBody,
  TtsChapterPlan,
  TtsMode,
  TtsDramaExportStartBody,
  TtsDramaExportView,
  BatchRemoved,
  CancelReceipt,
  JobStarted,
  LoginActionReceipt,
  DirectorModelCatalog,
} from '@dsh-novel/shared/wire.js'
import {
  loadReadingParts,
  assembleReading,
  requireParallelStep,
  type ReadingServiceInternals,
  type ReadingServiceOptions,
  type ReadingServiceParts,
} from './reading-assembly.js'
export type { ReadingServiceOptions, ReadingServiceParts, ReadingTuning } from './reading-assembly.js'
/** 听书面装配产物与读口/引擎管理同住 `tts-admin.ts`；这里只转出类型保住公开 import 路径。 */
export type { TtsParts } from './tts-admin.js'
/** 导入/登录的 outcome 类型与实现同住 `source-admin.ts`；这里 re-export 保住公开 import 路径。 */
export type { ImportOutcome, LoginOutcome } from './source-admin.js'

export type { ExportOutcome, ExportPlan } from './export.js'
/** 一次点名解析出来的那一**条**分类入口：执行体要的三样（打哪个源、拿什么地址、按哪份代际存快照）。
 *  `pickEntry` 交出它、`runExplorePage` 收下它，两处各写一遍匿名形状就是让这条契约没有名字。 */
interface ExploreEntry {
  source: NovelSource
  kindUrl: string
  epoch: string
}

/**
 * 阅读链路门面：HTTP API / agent 工具 / UI 三个面的**唯一**业务入口。
 * 规则求值全部经引擎；抓取全部经守门 fetcher；缓存/书架/注册表在其上编排。
 * 在线目录与正文的管线归 `OnlineReading`，本地/在线分流与正文文字规约归 `BookContent`（本文件只委托跨面动词）。
 * 搜索/发现/书架/导入/登录/详情仍住这里（边界见 `ADR-0047`）。
 */

export class ReadingService {
  /** 活配置读数面：所有可热改字段在使用时读当前值——装配期抄快照会让配置页的改动等到重启；dataDir 启动期定址。 */
  private readonly live: ResolvedConfig
  private readonly registry: SourceRegistry
  private readonly shelf: Shelf
  /** 基础 fetcher 只留给 dispose / sourceSession；脚本出站与抓取一律走 sourceRequest */
  private readonly fetcher: Fetcher
  /** 一次出站抓取的唯一装配点（动态头 → 限速 → webview/HTTP → loginCheck） */
  private readonly sourceRequest: SourceRequest
  /** 书源写侧动词（启停 / AI / 能力 / 删源 / 登录态落盘）：门面只委托，判据住 `source-admin.ts`。 */
  private readonly admin: SourceAdmin
  /** 书架写读面（字段判别 / 身份迁移 / 进度值域 / 本地书删除）：门面只委托，判据住 `shelf-ops.ts`。 */
  private readonly shelfOps: ShelfOps
  /** 书内容读面：目录 / 导航 / 正文的本地与在线分流与文字规约都在这条缝里 */
  private readonly content: BookContent
  private readonly jobs: SourceJobs
  /** 聚合搜索的后台持有者（读任务，与写的 `jobs` 分槽——见 services/sources/search-job.ts 的理由） */
  private readonly searchJobs: SearchJobs
  /** 分类浏览的后台持有者（与 `searchJobs` 同一档：读任务，与写的 `jobs` 分槽——理由同 services/sources/explore-job.ts） */
  private readonly exploreJobs: ExploreJobs
  /** 逐源分类快照：**一份实例**服务全部轮次与全部调用方，否则「重复进同一分类」永远打站点 */
  private readonly exploreCache: KindCache
  /** 本地书生命周期（副本 ⇄ 架位的联合不变量）：门面构造期持有，外部三面拿不到 */
  private readonly localBooks: LocalLifecycle
  private readonly webview: WebViewRuntime
  /** 听书面部件（合成服务 + 引擎注册表）：`from()` 直装缝可缺席（缺席 = 全部听书动词 503）；`create()` 恒给。
   *  缺席 ≠ 降级，两条半径各有各的闸（见 `from` 的 `tts` 参数）。 */
  private readonly tts: TtsParts | null
  /** 听书读口与引擎管理：门面只委托，判据住 `tts-admin.ts`。 */
  private readonly ttsAdmin: TtsAdmin
  /** 章节计划 / 选角 / 整章导出：门面只委托，判据住 `tts-plan.ts`。 */
  private readonly ttsPlan: TtsPlan
  /** 章计划内存缓存（按书/章/文本/画像/图版本/模式六元祖键）；纠错失效动词会用到它。 */
  private readonly planStore: PlanStore
  /** 角色图谱（`tts-graph/`）：跨章实体历史、用户约束与分引擎音色锁。 */
  private readonly graphStore: BookGraphStore
  /** 可选章节导演：只在 `ttsPlanChapter` 里 fire-and-forget，起播路径不 await 它。 */
  private readonly director: ChapterDirectorPlugin
  /** 整章导出持有者（一次一份；HostTie 取消 + 完成品下载表）。 */
  private readonly dramaExporter: DramaExporter
  /** 跨章连续性（ADR-0132）：按图谱存储键记录上一章的 `nextCarry`，只接相邻章；跳章自然冷启动。 */
  private readonly chapterCarry = new Map<string, ChapterCarryState>()
  /** 书名 / 作者变更触发的图谱迁移：异步进行，`flush` 等齐（测试与卸载收尾也走它）。 */
  private readonly pendingIdentityMigrations = new Set<Promise<void>>()
  /** 聚合搜索的编排缝（参与集 / 收窄 / 批循环）；`searchOne` 仍归门面，runner 只调用。 */
  private readonly searchRunner: SearchRunner

  private constructor(parts: ReadingServiceInternals) {
    this.live = parts.live
    this.registry = parts.registry
    this.shelf = parts.shelf
    this.fetcher = parts.fetcher
    this.sourceRequest = parts.sourceRequest
    this.admin = new SourceAdmin({
      registry: parts.registry,
      sourceRequest: parts.sourceRequest,
      live: parts.live,
      forgetSourceSession: (key) => parts.fetcher.sourceSession?.forget?.(key),
    })
    this.content = parts.content
    this.jobs = parts.jobs
    this.searchJobs = parts.searchJobs
    this.exploreJobs = parts.exploreJobs
    this.exploreCache = parts.exploreCache
    this.localBooks = parts.localBooks
    this.webview = parts.webview
    this.tts = parts.tts
    this.ttsAdmin = new TtsAdmin({
      tts: parts.tts,
      directorModels: parts.directorModelsReader,
      fetcher: parts.fetcher,
    })
    this.ttsPlan = new TtsPlan({
      live: parts.live,
      shelf: parts.shelf,
      graphStore: parts.graphStore,
      planStore: parts.planStore,
      tts: parts.tts,
      director: parts.director,
      dramaExporter: parts.dramaExporter,
      chapterCarry: this.chapterCarry,
      getChapterContent: (sourceId, bookKey, chIndex, opts) => this.getChapterContent(sourceId, bookKey, chIndex, opts),
    })
    this.planStore = parts.planStore
    this.graphStore = parts.graphStore
    this.shelfOps = new ShelfOps({
      shelf: parts.shelf,
      registry: parts.registry,
      localBooks: parts.localBooks,
      planStore: parts.planStore,
      graphStore: parts.graphStore,
      chapterCarry: this.chapterCarry,
      pendingIdentityMigrations: this.pendingIdentityMigrations,
    })
    this.director = parts.director
    this.dramaExporter = parts.dramaExporter
    this.searchRunner = new SearchRunner({
      sources: () => this.registry.list(),
      searchOne: (s, keyword, signal) => this.searchOne(s, keyword, signal),
      parallelStep: () => requireParallelStep(this.live.searchParallel),
    })
  }

  /** 本地书导入上限（传输层流式计数与本地书 domain 上限同一读数口——每次读活配置当前值） */
  get localImportMaxBytes(): number {
    return this.live.localImportMaxBytes
  }

  /** 关掉出站 dispatcher（代理连接池）；卸载时组合根调用，之后再抓取会按当前 proxyUrl 重建。 */
  dispose(): void {
    this.searchJobs.cancel('插件已卸载')
    this.exploreJobs.cancel('插件已卸载')
    // 后台导出先取消再放 fetcher：它自己的在途合成挂在这条出站链上，取消后才会停，
    // 否则插件卸载后任务还在合成 / 写盘，宿主任务条永远停在 running。
    this.dramaExporter.cancel('插件已卸载')
    void this.dramaExporter.flush().catch((e: unknown) => {
      log.warn('卸载时等待导出任务收尾失败（不影响其它落盘）：', e)
    })
    // 导演是默认关闭的可选后台复核：卸载时先封写回闸，再等它收口（最多一个超时窗口）。
    this.director.dispose()
    void this.director.settle().catch((e: unknown) => {
      log.warn('卸载时等待章节导演收尾失败（不影响其它落盘）：', e)
    })
    this.chapterCarry.clear()
    this.fetcher.dispose?.()
    this.fetcher.sourceSession?.flush?.()
    // 图谱的后台社团划分可能还在途：卸载时先封闸，避免旧实例回写覆盖同数据根的新实例
    this.graphStore.dispose()
    // 章计划的磁盘写 / 删同根：卸载后旧实例不该再动重建实例的目录
    this.planStore.dispose()
    void this.webview.dispose()
  }

  static async create(opts: ReadingServiceOptions): Promise<ReadingService> {
    const service = await ReadingService.from(await loadReadingParts(opts))
    await service.localBooks.backfillChapterCounts()
    return service
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- 装配全程同步；async 是契约：构造失败必须以 rejection 交付，不能同步抛。
  static async from(parts: ReadingServiceParts): Promise<ReadingService> {
    return new ReadingService(assembleReading(parts))
  }

  // ── 写侧动词：变更知识归门面，HTTP 面不再手写 edit 配方 ────────────────────

  /** 书源对外投影列表（凭据红线：raw/rules/auth 不出服务层——调用方不必知道 toPublic） */
  listPublicSources(): SourcePublic[] {
    return this.registry.list().map((s) => this.registry.toPublic(s))
  }

  /** 写侧动词的实现在 `source-admin.ts`（启停 / AI / 能力 / 删源 / 登录态落盘）；门面只委托。 */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    return this.admin.setEnabled(id, enabled)
  }

  async setEnabledMany(ids: string[], enabled: boolean): Promise<number> {
    return this.admin.setEnabledMany(ids, enabled)
  }

  async setAiSearch(id: string, aiSearch: boolean): Promise<void> {
    return this.admin.setAiSearch(id, aiSearch)
  }

  async setCapabilities(id: string, patch: SourceCapabilityPatch): Promise<SourceCapabilities> {
    return this.admin.setCapabilities(id, patch)
  }

  async setAiSearchMany(ids: string[], aiSearch: boolean): Promise<number> {
    return this.admin.setAiSearchMany(ids, aiSearch)
  }

  async removeSource(id: string): Promise<boolean> {
    return this.admin.removeSource(id)
  }

  async removeSources(ids: string[]): Promise<number> {
    return this.admin.removeSources(ids)
  }

  async saveAuth(
    id: string,
    cookies: Record<string, string>,
    headers?: Record<string, string>,
    loginInfo?: Record<string, string>,
  ): Promise<void> {
    return this.admin.saveAuth(id, cookies, headers, loginInfo)
  }

  async saveLoginInfo(id: string, loginInfo: Record<string, string>): Promise<void> {
    return this.admin.saveLoginInfo(id, loginInfo)
  }

  // ── 导入 / 探针 / 登录：实现在 source-admin.ts ──────────────────────────

  async importSource(raw: unknown): Promise<ImportOutcome[]> {
    return this.admin.importSource(raw)
  }

  async importOne(raw: unknown): Promise<ImportOutcome> {
    return this.admin.importOne(raw)
  }

  async probe(id: string, opts?: { signal?: AbortSignal }): Promise<ProbeOutcome> {
    return this.admin.probe(id, opts)
  }

  async runLoginAction(id: string, name: string): Promise<LoginActionReceipt> {
    return this.admin.runLoginAction(id, name)
  }

  async login(id: string): Promise<LoginOutcome> {
    return this.admin.login(id)
  }

  // ── 门面动词：部件收 private，dispatch/tools 只经动词 ──────────────────────

  // ── 书架动词：实现在 shelf-ops.ts ──

  shelfList(): ShelfEntry[] {
    return this.shelfOps.list()
  }

  shelfAdd(bookKey: string, meta: ShelfMetaPatch & { title: string }): ShelfBook {
    return this.shelfOps.add(bookKey, meta)
  }

  shelfPatch(bookKey: string, patch: ShelfMetaPatch): ShelfBook {
    return this.shelfOps.patch(bookKey, patch)
  }

  shelfSaveProgress(bookKey: string, chapterIndex: number, offsetRatio: number): ShelfBook {
    return this.shelfOps.saveProgress(bookKey, chapterIndex, offsetRatio)
  }

  shelfSaveListen(bookKey: string, p: ListenState): ShelfBook {
    return this.shelfOps.saveListen(bookKey, p)
  }

  async removeBook(bookKey: string): Promise<RemoveReceipt> {
    return this.shelfOps.removeBook(bookKey)
  }

  async removeBooks(bookKeys: readonly string[]): Promise<BatchRemoved> {
    return this.shelfOps.removeBooks(bookKeys)
  }

  // ── 任务动词 ──

  /** 提交导入任务（运行中互斥由单任务槽裁决——JobRunningError 上抛，路由映射 409） */
  startImportJob(files: ImportFile[]): JobStarted {
    return this.jobs.startImport(files)
  }

  /** 提交批量验证任务 */
  startBatchProbeJob(ids: string[]): JobStarted {
    return this.jobs.startBatchProbe(ids)
  }

  /** 当前/最近任务态（结果保留到下一个任务开始） */
  jobStatus(): JobState | null {
    return this.jobs.status()
  }

  // ── 本地书动词 ──

  /** 本地导入（TXT / EPUB 按**内容**分流）+ 自动上架：导入即落架与入架失败的回收归本地书生命周期，
   *  门面只委托并回显 wire 的 `LocalImportResponse`。 */
  async localImport(bytes: Buffer, name: string): Promise<LocalImportResponse> {
    return this.localBooks.importBook(bytes, name)
  }

  /** 补充文档（脚注/附录）图文正文：本地 EPUB 专有（「文档」这一层只有它有） */
  getLocalSupplement(bookKey: string, documentId: string): Promise<ChapterContent> {
    return this.localBooks.getSupplement(bookKey, documentId)
  }

  /** 本地资源读口（流/MIME/字节数；磁盘路径不出服务层） */
  getLocalResource(bookKey: string, resourceId: string): Promise<LocalResource> {
    return this.localBooks.getResource(bookKey, resourceId)
  }

  /** 本地导入告警（阅读器按需重看导入说明）：非 EPUB 恒空数组 */
  getLocalImportWarnings(bookKey: string): Promise<LocalImportWarning[]> {
    return this.localBooks.getImportWarnings(bookKey)
  }

  /** 删本地书：文件 + 书架条目一并删（任一命中即 removed；与单删同一条「先副本、后架位」顺序） */
  async removeLocalBook(id: string): Promise<RemoveReceipt> {
    return this.localBooks.removeLocalBook(id)
  }

  // ── 章节计划 / 选角 / 整章导出：实现在 tts-plan.ts ─────────────────────

  ttsPlanChapter(params: {
    bookKey: string
    chapterIndex: number
    engineId: string
    voice?: string | null
    mode?: TtsMode
    isolated?: boolean
  }): Promise<TtsChapterPlan> {
    return this.ttsPlan.planChapter(params)
  }

  ttsBookCast(p: { bookKey: string; engineId: string; lite?: boolean }): Promise<TtsBookCastView> {
    return this.ttsPlan.bookCast(p)
  }

  ttsDramaExportStart(p: TtsDramaExportStartBody): Promise<TtsDramaExportView> {
    return this.ttsPlan.dramaStart(p)
  }

  ttsDramaExportStatus(): TtsDramaExportView | null {
    return this.ttsPlan.dramaStatus()
  }

  ttsDramaExportCancel(): CancelReceipt {
    return this.ttsPlan.dramaCancel()
  }

  ttsDramaExportAudio(key: string): Promise<DramaAudioResource | null> {
    return this.ttsPlan.dramaAudio(key)
  }

  ttsSaveCast(p: TtsCastPutBody): Promise<TtsBookCastView> {
    return this.ttsPlan.saveCast(p)
  }

  ttsSaveCastConstraint(p: TtsCastConstraintBody): Promise<TtsBookCastView> {
    return this.ttsPlan.saveCastConstraint(p)
  }

  ttsOrganizeCast(p: TtsCastOrganizeBody, opts?: { signal?: AbortSignal }): Promise<TtsCastOrganizeResult> {
    return this.ttsPlan.organizeCast(p, opts)
  }

  // ── 听书面读口与管理：实现在 tts-admin.ts ──────────────────────────────

  ttsSourcesView(): Promise<TtsSourcesView> {
    return this.ttsAdmin.sourcesView()
  }

  /** 段合成：值域门住门面（一段 = 一个播放单元，语速必须落在播放档内），其余交 TtsAdmin。 */
  async ttsSynthesize(p: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt> {
    if (!Number.isFinite(p.rate) || p.rate < TTS_RATE.min || p.rate > TTS_RATE.max) {
      throw new InvalidRequestError(`朗读语速需为 ${TTS_RATE.min}–${TTS_RATE.max} 之间的有限数`)
    }
    if (p.text.trim() === '') throw new InvalidRequestError('朗读文本不能为空')
    if (Array.from(p.text).length > PLAY_UNIT_MAX) {
      throw new InvalidRequestError(`朗读文本超过单段上限 ${PLAY_UNIT_MAX} 字（播放单元按段切分）`)
    }
    return this.ttsAdmin.synthesize(p, opts)
  }

  ttsOpenAudio(key: string): Promise<AudioResource | null> {
    return this.ttsAdmin.openAudio(key)
  }

  ttsEngineList(): TtsEnginePublic[] {
    return this.ttsAdmin.engineList()
  }

  directorModels(): Promise<DirectorModelCatalog> {
    return this.ttsAdmin.directorModels()
  }

  ttsEngineImport(json: string): Promise<TtsEngineImportReceipt> {
    return this.ttsAdmin.engineImport(json)
  }

  ttsEngineImportFromUrl(url: string): Promise<TtsEngineImportReceipt> {
    return this.ttsAdmin.engineImportFromUrl(url)
  }

  ttsEnginePut(id: string, input: TtsEngineInput): Promise<TtsEnginePublic> {
    return this.ttsAdmin.enginePut(id, input)
  }

  ttsEngineRemove(id: string): Promise<RemoveReceipt> {
    return this.ttsAdmin.engineRemove(id)
  }

  /** 一次性收齐全部命中：编排（参与集 / 空 sourceIds 约定 / 批循环）归 `SearchRunner`。 */
  search(keyword: string, opts?: { sourceIds?: string[]; signal?: AbortSignal }): Promise<SearchGroup[]> {
    return this.searchRunner.run(keyword, opts)
  }

  /** AI 工具面的聚合搜索：只问 `aiParticipates` 的源；空 `sourceIds` = 零请求（`ADR-0097` 决定 3）。 */
  searchForAi(
    keyword: string,
    opts?: { sourceIds?: string[]; signal?: AbortSignal },
  ): Promise<{ eligible: number; groups: SearchGroup[] }> {
    return this.searchRunner.searchForAi(keyword, opts)
  }

  /** 搜索参与计划：参与者 id 清单的投影归 `SearchRunner.plan`。 */
  searchPlan(): SearchPlan {
    return this.searchRunner.plan()
  }

  /** 提交一轮**后台**搜索：参与集判定与 `total` 同源；运行体是 `SearchRunner.run` 的同一份循环。 */
  startSearchJob(keyword: string, opts?: { sourceIds?: string[] }): JobStarted {
    const want = opts?.sourceIds
    const plan = this.searchRunner.plan().sourceIds
    const ids = want === undefined || want.length === 0 ? plan : plan.filter((id) => want.includes(id))
    // 点名了源却一个都不在参与集：与一次性 `search` 同口径（零请求、total 0）。算出来的空数组不能喂回
    // runner 的「空即未限定」约定，否则后台任务会去搜全部参与源，而任务读数写着 0。
    return this.searchJobs.start(
      keyword,
      ids.length,
      ids.length === 0
        ? () => Promise.resolve()
        : (emit, shouldStop) =>
            this.searchRunner.run(keyword, {
              sourceIds: ids,
              onGroup: (g): void => {
                emit(g)
              },
              shouldStop,
            }),
    )
  }

  /** 停止本轮搜索：只停「还要去搜的源」，已搜出的命中留在读面；在途的最多 `searchParallel` 条不撤回，回来照旧计入。
   *  返回 false = 本轮早已收尾（不是错误）。 */
  cancelSearchJob(jobId: string): CancelReceipt {
    return { cancelled: this.searchJobs.cancelRound(jobId, '用户停止了搜索') }
  }

  /** 搜索任务读面：`since` = 客户端已收到的组数（完成序游标）；null = 无任务或已过保留期 */
  searchJobSnapshot(since = 0): SearchJobSnapshot | null {
    return this.searchJobs.snapshot(since)
  }

  /** 搜索任务的「变了」信号口（SSE 路由用它拉增量；信号不带数据，游标归每条连接）。返回退订口。 */
  subscribeSearchJob(listener: () => void): () => void {
    return this.searchJobs.signal.subscribe(listener)
  }

  // ── 分类浏览（书城）──────────────────────────────────────────────────

  /** 发现面的**按源**清单（本地派生，**零网络请求**）：书城左栏两级的同一份材料。
   *  参与集判据与 `searchPlan` 同源（`exploreParticipates` = 启停 invariant + 声明了分类入口）。
   *  派生本身归 `explore.ts` 的 `deriveExploreSources`（纯函数），本方法只套 wire 信封。 */
  exploreSources(): ExploreSources {
    return { sources: deriveExploreSources(this.registry.list()) }
  }

  /** 提交一轮分类浏览：**一个源、一个类、从第 1 页起**。点名不在可选集里的源一律抛错而不是给空轮次
   *  （空轮次会被读成「这一类没有书」）。抛 `InvalidRequestError`：值域判据归门面，HTTP 面经
   *  `errors.classify` 映射成 400。命中进程内快照即零请求。 */
  startExploreJob(sourceId: string, kind: string): JobStarted {
    const entry = this.pickEntry(sourceId, kind)
    if (entry === null) throw new InvalidRequestError(`该源没有可用的分类入口：${sourceId} · ${kind}`)
    return this.exploreJobs.start(sourceId, kind, (emit, _shouldStop, page) => this.runExplorePage(entry, page, emit))
  }

  /** 续下一页（**同一轮**，不换 id）。页码由持有者算（`ExploreJobRun` 的页码位），本层不再按快照页号 +1：
   *  失败的一页没占到，按它 +1 等于把失败页消费掉、永不再打。没得发就如实 null，路由回 409。
   *  判据只有 `hasMore` 一条（在途时它自己就是 false），再判一次就是给同一条读数立第二个主人。
   *  **入口解析不出（源刚被删 / 类改名）也按「没得发」走 null**，不跟 `startExploreJob` 共用抛错：
   *  那是用户点名点不到，这里是轮次仍在界面上的下一页——拿注册表变动算用户操作失误，还会让红错误盖掉已有书单。 */
  loadMoreExploreJob(): JobStarted | null {
    const snap = this.exploreJobs.snapshot()
    if (snap === null || !snap.hasMore) return null
    const entry = this.pickEntry(snap.sourceId, snap.kind)
    if (entry === null) return null
    return this.exploreJobs.advance(snap.kind, (emit, _shouldStop, page) => this.runExplorePage(entry, page, emit))
  }

  /** 源与类都要现查：入口地址与代际在这里一次算好交给执行体。「点不到」的三种情形合成一条判据
   *  （参与判据仍归 `exploreParticipates` 一处）。拿不到就返回 null、**不在此替调用方定后果**：
   *  提交时点不到是用户点名失败（抛，落 400），续页时点不到是没得可加载（null，落 409）。
   *  代际用 `exploreEpoch` 而非 `rulesEpoch`：后者把 ruleExplore* 一族全归 'none'，作者改了发现规则
   *  而入口地址不动时，陈旧书目会一直撑到 TTL 结束。 */
  private pickEntry(sourceId: string, kind: string): ExploreEntry | null {
    const s = this.registry.list().find((x) => x.id === sourceId)
    const hit = s?.rules.ruleExploreKinds.find((k) => k.title === kind)
    if (s === undefined || hit === undefined || !exploreParticipates(s)) return null
    return { source: s, kindUrl: hit.url, epoch: exploreEpoch(s.rules, s.baseUrl) }
  }

  /** 一轮里的一页：交给执行体的东西全部现成；运行器契约的 `shouldStop` 在这里用不上——取消归持有者。 */
  private async runExplorePage(entry: ExploreEntry, page: number, emit: (g: SearchGroup) => void): Promise<void> {
    emit(
      await withSourceRuntime(() =>
        fetchExploreGroup(entry.source, entry.kindUrl, this.sourceRequest, {
          timeoutMs: this.live.searchTimeoutMs,
          jsTimeoutMs: this.live.jsTimeoutMs,
          page,
          cache: this.exploreCache,
          epoch: entry.epoch,
        }),
      ),
    )
  }

  /** 分类轮次读面：**全量**快照（跨页累积住服务端持有者）；null = 从未提交过或已过保留期。 */
  exploreJobSnapshot(): ExploreSnapshot | null {
    return this.exploreJobs.snapshot()
  }

  /** 分类轮次的「变了」信号口（SSE 路由用它拉全量帧；信号不带数据）。返回退订口。 */
  subscribeExploreJob(listener: () => void): () => void {
    return this.exploreJobs.signal.subscribe(listener)
  }

  private searchOne(s: NovelSource, keyword: string, signal?: AbortSignal): Promise<SearchGroup> {
    // 一次单源搜索 = 一个源操作：本次搜索里的所有 `@js` 共用一枚 worker（不再按 eval 起 worker）。
    return withSourceRuntime(async () => {
      // 源状态失败原因按需建键：SearchGroup 是跨半载荷，走 `packages/shared/src/wire.ts` 的「缺席即不建键」口径
      const base = searchGroupBaseOf(s)
      try {
        // 请求语义全走搜索面（search-face.ts，与探针同一实现）：模板解析/组装/超时/解码/列表求值
        const page = await fetchSearchPage(s, keyword, this.sourceRequest, {
          timeoutMs: this.live.searchTimeoutMs,
          jsTimeoutMs: this.live.jsTimeoutMs,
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

  // ── 详情 ─────────────────────────────────────────────────────────────

  async getDetail(sourceId: string, url: string): Promise<BookDetail> {
    const s = this.requireSource(sourceId)
    // `book` 变量：详情面规则常见 `book.bookUrl`/`book.origin` 引用，且跨规则可见——给这次 getDetail
    // 一张共享 vars 表，init 的 `@put` 写进去，随后的字段规则与 tocUrl 模板才读得到（不跨门面共享）。
    return withSourceRuntime(async () => {
      const shelfBook = this.shelf.get(url)
      const subEval = this.sourceRequest.evalFor(s).subEval({
        vars: {},
        book: { bookUrl: url, origin: s.baseUrl, ...(shelfBook === undefined ? {} : { shelfBook }) },
      })
      const html = await fetchSourceText(this.sourceRequest, s, url)
      // 七字段与 tocUrl 共用**一次** init 求值：字段段是 bridge.detailFieldsFromContext，整次读取的单点是
      // bridge.detailReadOf；搜索面 info 形态与探针仍走 detailFieldsOf——那条路不付 tocUrl 求值。
      const read = await detailReadOf(s, subEval, html, url)
      return { ...read.fields, tocUrl: read.tocUrl }
    })
  }

  // ── 目录 ─────────────────────────────────────────────────────────────

  /** 目录：本地与在线的分流归 `BookContent`（缓存优先、在途去重、翻页闸与错误语义都在那条缝里）。 */
  async getToc(sourceId: string, bookUrl: string, opts?: ChapterReadOptions): Promise<ChapterEntry[]> {
    return withSourceRuntime(() => this.content.toc(sourceId, bookUrl, opts))
  }

  /** 目录导航：`chapters` 是线性阅读序列（与 getToc 同一份），`items` 是展示用树。
   *  本地书读持久化导航，其他书按目录派生平面导航——派生单点是 wire 的 `planarNavigation`，门面只委托。 */
  async getNavigation(sourceId: string, bookUrl: string, signal?: AbortSignal): Promise<BookNavigation> {
    return withSourceRuntime(() => this.content.navigation(sourceId, bookUrl, signal))
  }

  // ── 正文 ─────────────────────────────────────────────────────────────

  /** 章节正文（**文字面**）：经**唯一**投影 `chapterContentToText`（TXT 与在线文本同过一条行规约，幂等）。 */
  async getChapter(sourceId: string, bookKey: string, chIndex: number, opts?: ChapterReadOptions): Promise<string> {
    return chapterContentToText(await this.getChapterContent(sourceId, bookKey, chIndex, opts))
  }

  /**
   * 章节正文（**图文面**）：本地 EPUB 返回规范化图文树（按需读该章文档 JSON），本地 TXT 与在线书返回文字章。
   * 本地/在线分流与文字规约归 `BookContent`，门面只委托；文字面仍经唯一投影 `chapterContentToText`。
   */
  getChapterContent(
    sourceId: string,
    bookKey: string,
    chIndex: number,
    opts?: ChapterReadOptions,
  ): Promise<ChapterContent> {
    return withSourceRuntime(() => this.content.chapterContent(sourceId, bookKey, chIndex, opts))
  }

  /** 一章的**文字面读**（`dshnovel_read` 的深动词）：目录取一次，章名与正文成对交回。
   *  「目录 → 正文 → 章名」的编排归 `BookContent.readChapter`；门面只委托（`ADR-0047`）。 */
  async readChapter(sourceId: string, bookKey: string, chapterIndex: number): Promise<{ name: string; text: string }> {
    // 目录 + 正文一次操作：两段求值共用一枚 worker（嵌套的 getToc 会复用本帧）。
    return withSourceRuntime(() => this.content.readChapter(sourceId, bookKey, chapterIndex))
  }

  // ── 导出 ─────────────────────────────────────────────────────────────

  async exportRange(
    sourceId: string,
    bookUrl: string,
    from: number | null,
    to: number | null,
    opts: { title: string; delayMs: number; signal: AbortSignal },
  ): Promise<ExportOutcome> {
    const book = await this.content.textSnapshot(sourceId, bookUrl, opts.signal)
    opts.signal.throwIfAborted()
    // 流在本次调用返回后才消费，每章单独持有求值环境；章间节流时不占用 worker。
    return planExportRange(
      {
        chapters: book.chapters,
        read: (index, signal) => withSourceRuntime(() => book.read(index, signal)),
      },
      from,
      to,
      opts,
    )
  }

  /** 收尾落盘：书架（防抖进度）+ 注册表（合并写）+ 听书引擎注册表（防抖合并写）+ 源状态
   *  （求值边界外的脏标记）一并等齐 */
  async flush(): Promise<void> {
    this.fetcher.sourceSession?.flush?.()
    await Promise.all([...this.pendingIdentityMigrations])
    await Promise.all([
      this.shelf.flush(),
      this.registry.flush(),
      this.planStore.flush(),
      this.graphStore.flushCommunityJobs(),
      this.dramaExporter.flush(),
      ...(this.tts === null ? [] : [this.tts.engines.flush()]),
    ])
  }

  // ── 内部 ─────────────────────────────────────────────────────────────

  private requireSource(id: string): NovelSource {
    const s = this.registry.get(id)
    if (s === undefined) throw new SourceNotFoundError(id)
    return s
  }
}
