import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveConfig, type ResolvedConfig } from '../../config.js'
import { detailFieldsOf, detailReadOf, hitsOfContexts } from '../bridge.js'
import { PageCache } from '../cache/cache.js'
import { exploreEpoch } from '../cache/cache-epoch.js'
import { chapterContentToText, PLAY_UNIT_MAX } from '@dsh-novel/shared/chapter-text.js'
import { InvalidRequestError, SourceNotFoundError, TtsNotMountedError } from '../http/errors.js'
import { createFetcher, type FetcherOptions } from '../http/fetcher.js'
import { CookieJar } from '../http/cookies.js'
import { BookContent } from './book-content.js'
import { WebViewRuntime } from '../http/webview.js'
import { createFileSourceSession } from '../sources/source-session.js'
import type { Fetcher } from '../http/fetcher.js'
import { log } from '../http/log.js'
import { KindCache } from '../sources/explore-cache.js'
import { ExploreJobs } from '../sources/explore-job.js'
import { deriveExploreSources, fetchExploreGroup } from '../sources/explore.js'
import { exportBook } from './export.js'
import { SourceJobs } from '../local/import-job.js'
import { SearchJobs } from '../sources/search-job.js'
import type { JobHost } from '../jobs/job-holder.js'
import type { ImportFile, JobState } from '../local/import-job.js'
import { LocalBooks } from '../local/localbooks.js'
import type { LocalResource } from '../local/localbooks.js'
import { LocalLifecycle } from '../local/local-lifecycle.js'
import { OnlineReading } from './online-reading.js'
import { exploreParticipates } from '../sources/participation.js'
import { SearchRunner } from './search-run.js'
import { CorruptJsonError, writeFileAtomic } from '../cache/storage.js'
import { probeSource } from '../sources/probe.js'
import type { ProbeOutcome } from '../sources/probe.js'
import { fetchSearchPage } from '../sources/search-face.js'
import { failureReceiptOf } from '../sources/failure.js'
import type { SearchFaceResult } from '../sources/search-face.js'
import { Shelf } from '../local/shelf.js'
import { createSourceRequest, fetchSourceText } from '../sources/source-request.js'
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
import { TtsAudioCache } from '../tts/tts-cache.js'
import type { AudioResource } from '../tts/tts-cache.js'
import { TtsEngineRegistry } from '../tts/tts-engines.js'
import { TtsService } from '../tts/tts.js'
import type { NormalizedSpeechSynthesis } from '../tts/tts.js'
import { PlanStore, DEFAULT_PLAN_STORE_CAPACITY } from '../tts/plan-store.js'
import { BookGraphStore, storageKeyOf } from '../tts/graph/book-graph-store.js'

import { ChapterDirectorPlugin } from '../tts/director/director-plugin.js'

import type { DirectorLlmClient, DirectorLlmRoute } from '../tts/director/llm-bridge.js'

import type { ChapterCarryState } from '../tts/planner/types.js'

import { DramaExporter } from '../tts/drama-export.js'
import type { DramaAudioResource } from '../tts/drama-export.js'

import { identityOf } from '../tts/book-identity.js'
import type { NovelSource } from '../types.js'
import type { ValueSource } from '../sources/value-source.js'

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

/** 生产入口与直装入口共用的调参袋：可选键缺席 = 取装配缺省；可选键显式 undefined 不落回（`exactOptionalPropertyTypes`）。 */
export interface ReadingTuning {
  /** 活配置读数面（production 由组合根给）：缺省走 `resolveConfig(undefined)`，直装缝不另造缺省表。 */
  config?: ResolvedConfig
  tocMaxPages?: number // 默认 200
  contentMaxPages?: number // 默认 50
  /** 宿主 `ctx.jobs` 窄面：任务身份与生命周期交它（见 job-holder.ts 的 JobHost），缺省不登记 */
  jobHost?: JobHost
}

export interface ReadingServiceOptions extends ReadingTuning {
  dir: string // novel 根目录（测试注入 mkdtemp）
  fetchImpl?: typeof globalThis.fetch
  /** 出站代理（Node 的 fetch 不读系统代理）；null/缺省 = 直连。getter 形态供配置页热改，读值时机归 fetcher。 */
  proxyUrl?: ValueSource<string | null>
  /** 听书面的外部读数：cordis `speechSynthesis` 的活 getter（每次用到时重查——服务可能动态卸装）。缺省 = 恒缺席。 */
  tts?: { speechSynthesis?: () => NormalizedSpeechSynthesis | undefined }
  /** 可选章节导演的宿主 LLM 面：每次排任务时现查；缺席 = 导演不可用（规则版照常）。
   *  **不放进 cordis inject**——宿主没装 LLM 插件时插件仍必须能挂载。路由由用户显式选择后传入。 */
  directorLlm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
  /** 配置页的模型目录读面：宿主 llm 的服务商 × 模型；缺席 = 报 `available: false`。 */
  directorModels?: () => Promise<DirectorModelCatalog>
}

/** 可选的调参键按需建键：显式 `undefined` 与「没有这个键」在装配面上是两件事。 */
function tuningOf(opts: ReadingTuning): ReadingTuning {
  return {
    ...(opts.config === undefined ? {} : { config: opts.config }),
    ...(opts.jobHost === undefined ? {} : { jobHost: opts.jobHost }),
    ...(opts.tocMaxPages === undefined ? {} : { tocMaxPages: opts.tocMaxPages }),
    ...(opts.contentMaxPages === undefined ? {} : { contentMaxPages: opts.contentMaxPages }),
  }
}

/** 显式「AI 整理」给未确认候选留的名额：整理的主对象就是这些一次性误抽，剩下名额留给已确认角色。 */

/** 降级原因的上屏版：错误信封里带数据根绝对路径，503 文案只留文件名与「损坏」；备份与日志各自留痕。 */
function degradedTtsEnginesReason(e: unknown): string {
  if (e instanceof CorruptJsonError) {
    return `朗读引擎注册表损坏（${path.basename(e.file)}），已拒绝按空结果继续并备份原文件`
  }
  return e instanceof Error ? e.message : String(e)
}

/** 听书面装配产物与读口/引擎管理同住 `tts-admin.ts`；这里只转出类型保住公开 import 路径。 */
export type { TtsParts } from './tts-admin.js'
/** 导入/登录的 outcome 类型与实现同住 `source-admin.ts`；这里 re-export 保住公开 import 路径。 */
export type { ImportOutcome, LoginOutcome } from './source-admin.js'

/** 一次导出的执行计划：区间两端（1 基含端）与段内章数由门面裁好，`stream` 是 `exportBook` 组装的实际流。
 *  路由拿这三个数写响应头、再逐块搬流——头必须仍先于**首块**写出，故区间在拿到流之前就得定案。 */
export type ExportPlan = {
  from: number
  to: number
  totalInRange: number
  stream: AsyncGenerator<string>
}

/** 范围导出的 outcome 判别联合：两条失败结局是**值**不是异常——路由翻成 422 EmptyToc / BadRange。
 *  `bad-range` 带**裁剪后**的两个数：路由文案模板原样用它们，裁剪只在门内发生一次。 */
export type ExportOutcome =
  | { kind: 'empty-toc' }
  | { kind: 'bad-range'; from: number; to: number }
  | { kind: 'plan'; plan: ExportPlan }

/** 一次点名解析出来的那一**条**分类入口：执行体要的三样（打哪个源、拿什么地址、按哪份代际存快照）。
 *  `pickEntry` 交出它、`runExplorePage` 收下它，两处各写一遍匿名形状就是让这条契约没有名字。 */
interface ExploreEntry {
  source: NovelSource
  kindUrl: string
  epoch: string
}

// ── 服务实现 ────────────────────────────────────────────────────────────

/** `searchParallel` 的值域尺（唯一住址）：非正整数会让批循环 `i += n` 永不终止，一律炸。
 *  ref 快路径整份跳过 schema，故读数口每轮再过这一把；一轮只取一个值，避免 `i += n` 与
 *  `slice(i, i + n)` 用不同步长导致批次重叠或漏行。 */
function requireParallelStep(n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`searchParallel 必须为正整数，收到 ${String(n)}`)
  return n
}

/** 直装入口的部件袋：调参键与生产入口共用 `ReadingTuning`，只额外收已建好的部件。 */
export interface ReadingServiceParts extends ReadingTuning {
  registry: SourceRegistry
  shelf: Shelf
  cache: PageCache
  fetcher: Fetcher
  local?: LocalBooks
  /** 数据根（听书图谱 / 章计划磁盘缓存按它落盘）。缺席时退到 `config.dataDir`；两者都没有 = 纯内存。 */
  storageDir?: string
  /** 真浏览器 WebView 的出站代理值源（与 fetcher 同口径） */
  proxyUrl?: ValueSource<string | null>
  /** HTTP/浏览器共享 cookie jar（必填；fetcher 带 jar 时必须是同一实例） */
  cookieJar: CookieJar
  /** 听书面部件（`create` 构造；测试可直装）。缺席或 null = 听书相关动词落 503 Unavailable（直装缝的
   *  缺席）；注册表损坏的降级由 `create` 处理，不落到这里（缺席 ≠ 降级）。 */
  tts?: TtsParts | null
  /** 章节导演的可选宿主 LLM 活 getter（每次排任务现查；缺席 = 导演不可用）。 */
  directorLlm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
  /** 章节导演模型目录（配置页读面）；缺席 = `available: false`。 */
  directorModels?: () => Promise<DirectorModelCatalog>
}

/** 总装后的私有部件袋：构造参数不再靠位置记身份，加部件只改这一张表。不导出：
 *  唯一用点是本类的私有构造，外部三面拿不到；装配形状由 `create` / `from` 两个出口带走。 */
interface ReadingServiceInternals {
  live: ResolvedConfig
  registry: SourceRegistry
  shelf: Shelf
  fetcher: Fetcher
  sourceRequest: SourceRequest
  content: BookContent
  jobs: SourceJobs
  searchJobs: SearchJobs
  exploreJobs: ExploreJobs
  exploreCache: KindCache
  localBooks: LocalLifecycle
  webview: WebViewRuntime
  tts: TtsParts | null
  /** 章计划缓存（内存 LRU + 可选磁盘 `tts-plans/`）。 */
  planStore: PlanStore
  /** 角色图谱（`tts-graph/`）：选角、用户纠错与删书连带清的唯一入口。 */
  graphStore: BookGraphStore
  /** 可选章节导演：宿主 llm 缺席 / 开关关闭时 `schedule` 恒 false。 */
  director: ChapterDirectorPlugin
  /** 模型目录读面（配置页下拉）；缺席 = `available: false`。 */
  directorModelsReader: (() => Promise<DirectorModelCatalog>) | undefined
  /** 整章有声剧导出：唯一允许对 VoiceDesign 引擎下发 `voiceDesignPrompt` 的后台通路。 */
  dramaExporter: DramaExporter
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
    this.fetcher.dispose?.()
    this.fetcher.sourceSession?.flush?.()
    // 图谱的后台社团划分可能还在途：卸载时先封闸，避免旧实例回写覆盖同数据根的新实例
    this.graphStore.dispose()
    // 章计划的磁盘写 / 删同根：卸载后旧实例不该再动重建实例的目录
    this.planStore.dispose()
    void this.webview.dispose()
  }

  /**
   * 生产快捷方式：建目录 + 从磁盘装配部件，再交 from() 总装；本地书也在装配期持有（联合不变量归 local-lifecycle）。
   */
  static async create(opts: ReadingServiceOptions): Promise<ReadingService> {
    // 主动建数据目录：保证存在 + 快速失败（dir 指向文件时 mkdir 抛错——ready 拒绝，入口层零注册）
    await fs.mkdir(opts.dir, { recursive: true })
    const live = opts.config ?? resolveConfig(undefined)
    const cookieJar = new CookieJar()
    const deviceId = await readDeviceId(opts.dir)
    const sourceSession = createFileSourceSession(opts.dir)
    // HTTP cookie 按域/路径共享一张表；脚本侧 source cookie 仍按源隔离。运行期字段随构造进 fetcher。
    const fetcher = createFetcherWith(opts.fetchImpl, opts.proxyUrl, cookieJar, { deviceId, sourceSession })
    // 听书面：引擎注册表从数据根加载（`tts-engines.json`，缺文件 = 空表），与合成服务共用同一个出站
    // fetcher。段音频缓存上限读活配置（`ttsCacheMaxBytes`）；js 预算与搜索/探针同一耐心源。
    // 注册表读不出时换**降级注册表**（空表 + 原因），只关订阅那一格：内置引擎 / 浏览器直出 / 已缓存
    // 音频都不读它（失败半径 = 判据的主语，`ADR-0077`）。readJson 已备份 `.bak` 并留过 error，这里记后果。
    let engines: TtsEngineRegistry
    try {
      engines = await TtsEngineRegistry.load(opts.dir)
    } catch (e) {
      log.error('朗读引擎注册表加载失败（只降订阅那一格：订阅动词 503 带原因，内置 / 直出 / 缓存照常）：', e)
      engines = TtsEngineRegistry.degraded(opts.dir, degradedTtsEnginesReason(e))
    }
    const tts: TtsParts = {
      engines,
      service: new TtsService({
        cache: new TtsAudioCache(path.join(opts.dir, 'cache', 'tts'), () => live.ttsCacheMaxBytes),
        engines,
        fetcher,
        jsTimeoutMs: () => live.jsTimeoutMs,
        speechSynthesis: opts.tts?.speechSynthesis ?? (() => undefined),
      }),
    }
    const service = await ReadingService.from({
      fetcher,
      cookieJar,
      registry: await SourceRegistry.load(opts.dir),
      shelf: await Shelf.load(opts.dir),
      cache: new PageCache(opts.dir, () => live.cacheMaxBytes),
      local: await LocalBooks.create(opts.dir, { maxImportBytes: () => live.localImportMaxBytes }),
      storageDir: opts.dir,
      ...tuningOf({ ...opts, config: live }),
      tts,
      ...(opts.directorLlm === undefined ? {} : { directorLlm: opts.directorLlm }),
      ...(opts.directorModels === undefined ? {} : { directorModels: opts.directorModels }),
      ...(opts.proxyUrl === undefined ? {} : { proxyUrl: opts.proxyUrl }),
    })
    await service.localBooks.backfillChapterCounts()
    return service
  }

  /**
   * 组合根注入面：接受已建好的部件直接总装——测试可换内存 registry adapter / 确定性 fetcher。
   * **启动补数不在这里**：本地书 `totalChapters` 补数归 `create` 那一轮（`backfillChapterCounts`）。
   * **只读注入物**：jar 必须是构造方给 fetcher 的同一实例（不一致当场炸）；后台任务面在此接线，
   * 探针与搜索共用同一 fetcher 出口与 timeoutMs。部件总装后即 private，外部只经门面动词。
   * 配置只有 `config` 一条：给了就每次用时读当前值，没给就按 `resolveConfig(undefined)` 的缺省。
   */
  // eslint-disable-next-line @typescript-eslint/require-await -- 装配全程同步；async 是契约：构造失败必须以 rejection 交付，不能同步抛。
  static async from(parts: ReadingServiceParts): Promise<ReadingService> {
    const live = parts.config ?? resolveConfig(undefined)
    // 装配期先过一遍：组合根直装的非法值要在启动时就炸，不留到第一次搜索才挂起
    requireParallelStep(live.searchParallel)
    // 同一张 jar 要同时服务 HTTP 与脚本面——两处各持一张会让脚本读到的 cookie 与发出去的不是一份。
    if (parts.fetcher.cookieJar !== undefined && parts.fetcher.cookieJar !== parts.cookieJar) {
      throw new Error('fetcher.cookieJar 与 parts.cookieJar 不是同一张表——装配必须显式给同一实例')
    }
    const cookieJar = parts.cookieJar
    const webview = new WebViewRuntime(parts.proxyUrl === undefined ? {} : { proxyUrl: parts.proxyUrl })
    // 与基础 fetcher 同一张 jar（见上）
    const sourceRequest = createSourceRequest({
      fetcher: parts.fetcher,
      webview,
      cookieJar,
      jsTimeoutMs: () => live.jsTimeoutMs,
    })
    // 在线目录/正文管线：源查找、书架镜像、文件缓存与源求值都从注入部件现取；页数上限是装配期读数，
    // js 预算则每建一次求值面从 `live` 现读，热改对下一次求值即生效。
    const online = new OnlineReading({
      sourceOf: (id) => parts.registry.get(id),
      shelf: parts.shelf,
      cache: parts.cache,
      request: sourceRequest,
      sourceEvalFor: (s) => sourceRequest.evalFor(s),
      tocMaxPages: parts.tocMaxPages ?? 200,
      contentMaxPages: parts.contentMaxPages ?? 50,
    })
    const content = new BookContent({ local: parts.local ?? null, online })
    // 听书派生数据根：直装缝显式给优先，其次配置里的 dataDir；两者都没有 = 纯内存（不写用户目录）。
    const storageDir = parts.storageDir ?? live.dataDir
    const planStore = new PlanStore(DEFAULT_PLAN_STORE_CAPACITY, storageDir === undefined ? {} : { dir: storageDir })
    const graphStore = new BookGraphStore(storageDir ?? null)
    const director = new ChapterDirectorPlugin({
      planStore,
      graphStore,
      ...(parts.directorLlm === undefined ? {} : { llm: parts.directorLlm }),
    })
    // 整章导出：合成与字节读口都接在同一份听书服务上（不另造合成链）；取消走宿主任务，
    // 完成品落 `<dataDir>/drama-export/`（无数据根时只在内存保留最近两份）。
    const ttsParts = parts.tts ?? null
    const dramaExporter = new DramaExporter({
      dir: storageDir === undefined ? null : path.join(storageDir, 'drama-export'),
      synthesize: (request, opts) => {
        if (ttsParts === null) throw new TtsNotMountedError()
        return ttsParts.service.synthesize(request, opts)
      },
      loadAudio: (key) => (ttsParts === null ? Promise.resolve(null) : ttsParts.service.readAudio(key)),
      ...(parts.jobHost === undefined ? {} : { host: parts.jobHost }),
    })
    return new ReadingService({
      live,
      registry: parts.registry,
      shelf: parts.shelf,
      fetcher: parts.fetcher,
      sourceRequest,
      content,
      jobs: new SourceJobs({
        registry: parts.registry,
        probe: (s) => probeSource(s, sourceRequest, { timeoutMs: live.searchTimeoutMs, jsTimeoutMs: live.jsTimeoutMs }),
        ...(parts.jobHost === undefined ? {} : { host: parts.jobHost }),
      }),
      searchJobs: new SearchJobs(parts.jobHost === undefined ? {} : { host: parts.jobHost }),
      exploreJobs: new ExploreJobs(parts.jobHost === undefined ? {} : { host: parts.jobHost }),
      exploreCache: new KindCache(),
      localBooks: new LocalLifecycle({
        copies: parts.local ?? null,
        shelf: parts.shelf,
        onBooksRemoved: (removed, remaining) =>
          cleanupRemovedBookStorage(removed, remaining, { graphStore, planStore }),
      }),
      webview,
      tts: parts.tts ?? null,
      planStore,
      graphStore,
      director,
      directorModelsReader: parts.directorModels,
      dramaExporter,
    })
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

  ttsBookCast(p: { bookKey: string; engineId: string }): Promise<TtsBookCastView> {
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

  ttsSourcesView(): TtsSourcesView {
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

  ttsEngineImport(json: string): TtsEngineImportReceipt {
    return this.ttsAdmin.engineImport(json)
  }

  ttsEngineImportFromUrl(url: string): Promise<TtsEngineImportReceipt> {
    return this.ttsAdmin.engineImportFromUrl(url)
  }

  ttsEnginePut(id: string, input: TtsEngineInput): TtsEnginePublic {
    return this.ttsAdmin.enginePut(id, input)
  }

  ttsEngineRemove(id: string): RemoveReceipt {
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
      want !== undefined && want.length > 0 && ids.length === 0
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
  cancelSearchJob(): CancelReceipt {
    return { cancelled: this.searchJobs.cancel('用户停止了搜索') }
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
  async getToc(sourceId: string, bookUrl: string, opts?: { refresh?: boolean }): Promise<ChapterEntry[]> {
    return withSourceRuntime(() => this.content.toc(sourceId, bookUrl, opts))
  }

  /** 目录导航：`chapters` 是线性阅读序列（与 getToc 同一份），`items` 是展示用树。
   *  本地书读持久化导航，其他书按目录派生平面导航——派生单点是 wire 的 `planarNavigation`，门面只委托。 */
  async getNavigation(sourceId: string, bookUrl: string): Promise<BookNavigation> {
    return withSourceRuntime(() => this.content.navigation(sourceId, bookUrl))
  }

  // ── 正文 ─────────────────────────────────────────────────────────────

  /** 章节正文（**文字面**）：经**唯一**投影 `chapterContentToText`（TXT 与在线文本同过一条行规约，幂等）。 */
  async getChapter(sourceId: string, bookKey: string, chIndex: number, opts?: { refresh?: boolean }): Promise<string> {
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
    opts?: { refresh?: boolean },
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

  /** 范围导出的**深动词**：一次目录读数定案——空目录、裁剪后的区间、以及由 `exportBook` 组装的实际流。
   *  缺省全本、越界裁剪与裁剪后倒置是同一判据（`ADR-0052`；`ADR-0036` 的导出条款随此窄翻案）。
   *  两条失败结局交回值，路由翻成 422；门内不写头、不碰状态码、不读配置。
   *  `exportBook` 自己的越界即抛仍是前置校验。`ExportPlan` / `ExportOutcome` 同住本文件：只由本动词产出。 */
  async exportRange(
    sourceId: string,
    bookUrl: string,
    from: number | null,
    to: number | null,
    opts: { title: string; delayMs: number; signal: AbortSignal },
  ): Promise<ExportOutcome> {
    const toc = await this.getToc(sourceId, bookUrl)
    if (toc.length === 0) return { kind: 'empty-toc' }
    const clip = (n: number): number => Math.min(Math.max(n, 1), toc.length)
    const start = clip(from ?? 1)
    const end = clip(to ?? toc.length)
    if (start > end) return { kind: 'bad-range', from: start, to: end }
    return {
      kind: 'plan',
      plan: {
        from: start,
        to: end,
        totalInRange: end - start + 1,
        stream: exportBook(
          { getToc: (s, b) => this.getToc(s, b), getChapter: (s, b, i) => this.getChapter(s, b, i) },
          sourceId,
          bookUrl,
          {
            title: opts.title,
            delayMs: opts.delayMs,
            from: start,
            to: end,
            signal: opts.signal,
          },
        ),
      },
    }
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

/**
 * 删书后的连带清理：对每条被删条目算 storageKey，只有当**剩余书架**没有任何一条
 * 引用同一个 storageKey 时才删 `tts-graph/<key>.json` 与 `tts-plans/<key>/`。多源同书删 1 条时
 * 另一条还在架上 → 原地保留共享图谱。弱身份（`book-<hash>`）只看自己那一把，永不跨源误删。
 *
 * 失败半径 = 这本书的派生缓存：清理失败只 warn，删书本身的回执早已完成，不把用户卡在删不掉的书上。
 */
async function cleanupRemovedBookStorage(
  removed: readonly ShelfBook[],
  remaining: readonly ShelfBook[],
  deps: { graphStore: BookGraphStore; planStore: PlanStore },
): Promise<void> {
  const storageKeyOfBook = (book: ShelfBook): string =>
    storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey)
  const stillReferenced = new Set(remaining.map(storageKeyOfBook))
  const handled = new Set<string>()
  for (const book of removed) {
    const storageKey = storageKeyOfBook(book)
    if (stillReferenced.has(storageKey) || handled.has(storageKey)) continue
    handled.add(storageKey)
    try {
      await deps.graphStore.deleteGraph(storageKey)
    } catch (e) {
      log.warn(`删书连带清理角色图谱失败（删书本身已完成）：${storageKey}`, e)
    }
    try {
      await deps.planStore.deleteBookPlans(storageKey)
    } catch (e) {
      log.warn(`删书连带清理章计划缓存失败（删书本身已完成）：${storageKey}`, e)
    }
  }
}

/** 数据根级设备 ID：首次生成、此后稳定复用（androidId 的替代，不用随机值每轮冒充设备） */
async function readDeviceId(dir: string): Promise<string> {
  const file = path.join(dir, 'device-id')
  try {
    const v = (await fs.readFile(file, 'utf8')).trim()
    if (v !== '') return v
  } catch (e) {
    // 只有「缺文件」是首次；权限/IO 错误不许当成首次并覆盖原设备 ID（身份会悄悄换掉）
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const id = randomUUID()
  await writeFileAtomic(file, id)
  return id
}

function createFetcherWith(
  fetchImpl?: typeof globalThis.fetch,
  proxyUrl?: ValueSource<string | null>,
  cookieJar?: CookieJar,
  runtime?: Pick<FetcherOptions, 'deviceId' | 'sourceSession'>,
): Fetcher {
  return createFetcher({
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    ...(proxyUrl === undefined ? {} : { proxyUrl }),
    ...(cookieJar === undefined ? {} : { cookieJar }),
    ...runtime,
  })
}
