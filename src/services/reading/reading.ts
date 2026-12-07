import { promises as fs } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveConfig, type ResolvedConfig } from '../../config.js'
import { detailFieldsOf, detailReadOf, firstValue, hitsOfContexts } from '../bridge.js'
import { PageCache } from '../cache/cache.js'
import { exploreEpoch } from '../cache/cache-epoch.js'
import { chapterContentToText, PLAY_UNIT_MAX, splitParagraphs } from '../../shared/chapter-text.js'
import { castGenderScoreOf, genderOfCastScore } from '../../shared/cast-gender.js'
import { BookNotOnShelfError, InvalidRequestError, SourceNotFoundError, TtsEnginesDegradedError, TtsNotMountedError, TtsSynthesisError, redactOutboundError } from '../http/errors.js'
import { createFetcher, decodeBody, type FetcherOptions } from '../http/fetcher.js'
import { CookieJar } from '../http/cookies.js'
import { BookContent } from './book-content.js'
import { WebViewRuntime } from '../http/webview.js'
import { createFileSourceSession } from '../sources/source-session.js'
import type { FetchedPage, Fetcher } from '../http/fetcher.js'
import { log } from '../http/log.js'
import { KindCache } from '../sources/explore-cache.js'
import { ExploreJobs } from '../sources/explore-job.js'
import { deriveExploreSources, fetchExploreGroup } from '../sources/explore.js'
import { exportBook } from '../local/export.js'
import { SourceJobs } from '../local/import-job.js'
import { SearchJobs } from '../sources/search-job.js'
import type { JobHost } from '../jobs/job-holder.js'
import type { ImportFile, JobState } from '../local/import-job.js'
import { SourceIntake } from '../local/intake.js'
import { LOCAL_SOURCE_ID, LocalBooks } from '../local/localbooks.js'
import type { LocalResource } from '../local/localbooks.js'
import { LocalLifecycle } from '../local/local-lifecycle.js'
import type { NormalizeIssue } from '../sources/normalize.js'
import { OnlineReading } from './online-reading.js'
import { exploreParticipates } from './participation.js'
import { SearchRunner } from './search-run.js'
import { CorruptJsonError, writeFileAtomic } from '../cache/storage.js'
import { abortProbe, applyProbeResult, beginProbe, probeSource } from '../sources/probe.js'
import type { ProbeOutcome, ProbeResult } from '../sources/probe.js'
import { fetchSearchPage } from '../sources/search-face.js'
import { failureReceiptOf } from '../sources/failure.js'
import type { SearchFaceResult } from '../sources/search-face.js'
import { Shelf } from '../local/shelf.js'
import { createSourceRequest, fetchSourceText } from '../sources/source-request.js'
import type { SourceRequest } from '../sources/source-request.js'
import { loginUiOf, SourceRegistry } from '../sources/sources.js'
import { NARRATOR_ENTITY_ID, searchGroupBaseOf, TTS_RATE, TTS_VOLUME } from '../../shared/wire.js'
import { TtsAudioCache } from '../tts/tts-cache.js'
import type { AudioResource } from '../tts/tts-cache.js'
import { TtsEngineRegistry } from '../tts/tts-engines.js'
import { TtsService } from '../tts/tts.js'
import type { NormalizedSpeechSynthesis } from '../tts/tts.js'
import { PlanStore, buildPlanKey, DEFAULT_PLAN_STORE_CAPACITY } from '../tts/plan-store.js'
import { BookGraphStore, storageKeyOf } from '../tts/graph/book-graph-store.js'
import { isAdmittedEntity } from '../tts/graph/entity-admission.js'
import { canonicalKey, effectiveEntityOverrideLookup, excludedEntityIds } from '../tts/graph/entity-resolver.js'
import type { BookGraphRecord } from '../tts/graph/book-graph-store.js'
import { ChapterDirectorPlugin } from '../tts/director/director-plugin.js'
import type { DirectorCatalog } from '../tts/director/director-plugin.js'
import type { DirectorPromptEntity } from '../tts/director/prompt.js'
import type { DirectorLlmClient, DirectorLlmRoute } from '../tts/director/llm-bridge.js'
import { planChapter } from '../tts/planner/chapter-planner.js'
import type { ChapterCarryState, EntityConstraint, EntityGender, ResolvedEntity } from '../tts/planner/types.js'
import { SlotCaster } from '../tts/casting/slot-caster.js'
import { DramaExporter, DramaExportBusyError, planDramaSegments } from '../tts/drama-export.js'
import type { DramaAudioResource, DramaExportStart, DramaVoiceEntity } from '../tts/drama-export.js'
import { detectBookNarrationTone } from '../tts/planner/emotion.js'
import { identityOf } from '../tts/book-identity.js'
import type { NovelSource, SourceAuth } from '../types.js'
import type { ValueSource } from '../sources/value-source.js'

// ── 公开类型（冻结：HTTP 面 / 工具面 / UI 只准用这套）──────────────────
// 值形状定义在 wire 契约（src/shared/wire.ts）；此处 re-export 保持既有 import 路径，改形状去 shared。
export type { SearchHit, SearchGroup, ChapterEntry, BookDetail, SearchJobSnapshot, ExploreSources, ExploreSnapshot } from '../../shared/wire.js'
/** 本地资源读口（含流/MIME 的 Node 内部形状）：api 层从本模块取用，不去 localbooks 抄第二处 */
export type { LocalResource } from '../local/localbooks.js'
import { parseCookieString } from '../../shared/cookies.js'
import type {
  BookDetail, BookIdentity, BookNavigation, ChapterContent, ExploreSources, ExploreSnapshot, TtsEngineImportReceipt, RemoveReceipt, ListenState, LocalImportResponse, LocalImportWarning,
  SearchGroup, SearchHit, SearchPlan, SearchJobSnapshot, ChapterEntry, ShelfBook, ShelfEntry, ShelfMetaPatch, SourcePublic,
  SynthesisReceipt, SynthesisRequest, TtsEngineInput, TtsEnginePublic, TtsSourcesView,
  TtsBookCastView, TtsCastConstraintBody, TtsCastConstraintView, TtsCastEntityView,
  TtsCastOrganizeBody, TtsCastOrganizeResult, TtsCastPutBody,
  TtsChapterPlan, TtsMode, TtsPlanFragment, TtsSourceProfile,
  TtsDramaExportStartBody, TtsDramaExportView,
  BatchRemoved, CancelReceipt, JobStarted, LoginActionReceipt,
  DirectorModelCatalog,
} from '../../shared/wire.js'
import { isTtsMode, ttsModesForTier } from '../../shared/wire.js'

/** 生产入口与直装入口共用的调参袋：可选键缺席 = 取装配缺省；可选键显式 undefined 不落回（`exactOptionalPropertyTypes`）。 */
export interface ReadingTuning {
  /** 活配置读数面（production 由组合根给）：缺省走 `resolveConfig(undefined)`，直装缝不另造缺省表。 */
  config?: ResolvedConfig
  tocMaxPages?: number              // 默认 200
  contentMaxPages?: number          // 默认 50
  /** 宿主 `ctx.jobs` 窄面：任务身份与生命周期交它（见 job-holder.ts 的 JobHost），缺省不登记 */
  jobHost?: JobHost
}

export interface ReadingServiceOptions extends ReadingTuning {
  dir: string                       // novel 根目录（测试注入 mkdtemp）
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

/** 订阅文本的大小上限（5 MiB）：订阅是「应当很小」的读口，超大响应按失败处理而不是吃满内存。 */
const TTS_SUBSCRIPTION_MAX_BYTES = 5 * 1024 * 1024

/** 显式「AI 整理」给未确认候选留的名额：整理的主对象就是这些一次性误抽，剩下名额留给已确认角色。 */
const ORGANIZE_CANDIDATE_QUOTA = 30

/** 降级原因的上屏版：错误信封里带数据根绝对路径，503 文案只留文件名与「损坏」；备份与日志各自留痕。 */
function degradedTtsEnginesReason(e: unknown): string {
  if (e instanceof CorruptJsonError) {
    return `朗读引擎注册表损坏（${path.basename(e.file)}），已拒绝按空结果继续并备份原文件`
  }
  return e instanceof Error ? e.message : String(e)
}

/** 听书面的装配产物：合成服务与引擎注册表成对交付（注册表的 flush/CRUD 归门面，合成服务只读）。
 *  `create` 用同一个出站 fetcher 构造两者——proxyUrl / UA / cookie jar 缝只此一条。
 *  注册表读不出时仍是这对部件，只是注册表带 `degradedReason`（空表 + 原因），只降订阅那一格。 */
export interface TtsParts {
  service: TtsService
  engines: TtsEngineRegistry
}
export interface ImportOutcome {
  sourceId: string | null; name: string; ok: boolean
  missing: NormalizeIssue[]; warnings: NormalizeIssue[]
  probe: ProbeResult | null
  /** 按址去重命中（intake 入库规则，矩阵行 `k-import-dedup`）：同 baseUrl 已有可用源则保留已有条目、
   *  未新增，sourceId 给可用的那条（同步与任务两条路都必须去重，否则可重复入库）。 */
  dupSkipped?: boolean
}

/** run-login 的 outcome 判别联合：两条失败结局是**值**不是异常——路由翻成 400 / 422，文案主人在路由层。 */
export type LoginOutcome =
  | { kind: 'manual'; loginUrl: string }   // URL 形态：不执行沙箱，回传 UI 开新 tab + cookie 录入
  | { kind: 'authed' }                     // JS 形态且产出登录态（已落盘 setAuth + persist）
  | { kind: 'no-login-url' }               // 未声明 loginUrl（路由翻 400「该源未声明 loginUrl」）
  | { kind: 'empty-output' }               // 脚本未 return 或为空产出（路由翻 422 LoginFailed）

/** runLogin 两条自卫 Error 的私有类型（未声明 loginUrl / URL 形态进沙箱）：前置判别已吸收，正常路径到不了。
 *  用类型而不是消息串认领——`login()` 精确包成 `no-login-url`，沙箱自身的超时/脚本抛错不在此列。 */
class LoginScriptAbsentError extends Error {}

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
/** 活配置里的两个模型字段 → 一条显式路由：任一为空 = 未选（导演不跑，设置页也不许保存这一档）。 */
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

/** 用户性别切换的稳定约束 id：同一实体反复切换覆盖同一行，不把纠错账刷成流水。 */
function userGenderConstraintId(entityId: string): string {
  return `user:gender:${canonicalKey(entityId)}`
}

/** 角色图谱 → 导演 prompt 的名册（只四格；高频角色优先，上限与 prompt 层一致）。
 *  `includeUnconfirmed`（显式「AI 整理」）单独给未确认候选留配额：整理要清理的正是这些一次性误抽，
 *  若按「已确认优先」排在 60 名开外，长书上它们会被整批裁掉——整理就只剩主表可看。 */
function directorCatalogOf(
  graph: BookGraphRecord,
  opts?: { includeUnconfirmed?: boolean },
): DirectorCatalog {
  const protectedEntityIds = lockedEntityIdsOf(graph)
  const excluded = excludedEntityIds(graph.constraints, protectedEntityIds, Object.keys(graph.entities))
  const includeUnconfirmed = opts?.includeUnconfirmed === true
  const byMention = (
    a: { mentionCount: number; entityId: string },
    b: { mentionCount: number; entityId: string },
  ): number => b.mentionCount - a.mentionCount || a.entityId.localeCompare(b.entityId)
  const admittedOf = (
    entity: { entityId: string; mentionCount: number; dialogueCount: number },
  ): boolean => isAdmittedEntity({
    entityId: entity.entityId,
    mentionCount: entity.mentionCount,
    dialogueCount: entity.dialogueCount,
    hasVoiceLock: protectedEntityIds.has(entity.entityId),
  }, graph.constraints)
  const visible = Object.values(graph.entities)
    .filter((entity) => entity.entityId !== NARRATOR_ENTITY_ID && !excluded.has(entity.entityId))
  const admitted = visible.filter(admittedOf).sort(byMention)
  const unconfirmed = visible.filter((entity) => !admittedOf(entity)).sort(byMention)
  const picked = includeUnconfirmed
    ? [...unconfirmed.slice(0, ORGANIZE_CANDIDATE_QUOTA), ...admitted]
    : admitted
  const overrideOf = effectiveEntityOverrideLookup(graph.constraints, Object.keys(graph.entities))
  const candidates = picked
    .slice(0, 60)
    .map((entity): DirectorPromptEntity => {
      const score = effectiveGenderScore(entity.genderScore, overrideOf(entity.entityId).gender)
      return {
        speakerId: entity.entityId,
        displayName: entity.displayName,
        aliases: [...entity.aliases],
        gender: genderOfCastScore(score),
      }
    })
  return { entities: candidates, constraints: graph.constraints, protectedEntityIds }
}

export class ReadingService {
  /** 活配置读数面：所有可热改字段在使用时读当前值——装配期抄快照会让配置页的改动等到重启；dataDir 启动期定址。 */
  private readonly live: ResolvedConfig
  private readonly registry: SourceRegistry
  private readonly shelf: Shelf
  /** 基础 fetcher 只留给 dispose / sourceSession；脚本出站与抓取一律走 sourceRequest */
  private readonly fetcher: Fetcher
  /** 一次出站抓取的唯一装配点（动态头 → 限速 → webview/HTTP → loginCheck） */
  private readonly sourceRequest: SourceRequest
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
  /** 章计划内存缓存（按书/章/文本/画像/图版本/模式六元祖键）；纠错失效动词会用到它。 */
  private readonly planStore: PlanStore
  /** 角色图谱（`tts-graph/`）：跨章实体历史、用户约束与分引擎音色锁。 */
  private readonly graphStore: BookGraphStore
  /** 可选章节导演：只在 `ttsPlanChapter` 里 fire-and-forget，起播路径不 await 它。 */
  private readonly director: ChapterDirectorPlugin
  /** 配置页的模型目录读面（宿主 llm 缺席时缺席）。 */
  private readonly directorModelsReader: (() => Promise<DirectorModelCatalog>) | undefined
  /** 整章导出持有者（一次一份；HostTie 取消 + 完成品下载表）。 */
  private readonly dramaExporter: DramaExporter
  /** 选角引擎：滑窗与 LRU 跨章存活（同一本书连续听下去不换声）。 */
  private readonly slotCaster = new SlotCaster()
  /** 跨章连续性（ADR-0132）：按图谱存储键记录上一章的 `nextCarry`，只接相邻章；跳章自然冷启动。 */
  private readonly chapterCarry = new Map<string, ChapterCarryState>()
  /** 书名 / 作者变更触发的图谱迁移：异步进行，`flush` 等齐（测试与卸载收尾也走它）。 */
  private readonly pendingIdentityMigrations = new Set<Promise<void>>()
  /** 上一次选角属于哪本书：换书必须清滑窗，否则 A 书的「近期别声」会被 B 书误当成同台角色。 */
  private castBookKey: string | null = null
  /** 聚合搜索的编排缝（参与集 / 收窄 / 批循环）；`searchOne` 仍归门面，runner 只调用。 */
  private readonly searchRunner: SearchRunner

  private constructor(parts: ReadingServiceInternals) {
    this.live = parts.live
    this.registry = parts.registry
    this.shelf = parts.shelf
    this.fetcher = parts.fetcher
    this.sourceRequest = parts.sourceRequest
    this.content = parts.content
    this.jobs = parts.jobs
    this.searchJobs = parts.searchJobs
    this.exploreJobs = parts.exploreJobs
    this.exploreCache = parts.exploreCache
    this.localBooks = parts.localBooks
    this.webview = parts.webview
    this.tts = parts.tts
    this.planStore = parts.planStore
    this.graphStore = parts.graphStore
    this.director = parts.director
    this.directorModelsReader = parts.directorModelsReader
    this.dramaExporter = parts.dramaExporter
    this.searchRunner = new SearchRunner({
      sources: () => this.registry.list(),
      searchOne: (s, keyword, signal) => this.searchOne(s, keyword, signal),
      parallelStep: () => requireParallelStep(this.live.searchParallel),
    })
  }

  /** 本地书导入上限（传输层流式计数与本地书 domain 上限同一读数口——每次读活配置当前值） */
  get localImportMaxBytes(): number { return this.live.localImportMaxBytes }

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
      fetcher: parts.fetcher, webview, cookieJar, jsTimeoutMs: () => live.jsTimeoutMs,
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
      loadAudio: (key) => ttsParts === null ? Promise.resolve(null) : ttsParts.service.readAudio(key),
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

  // ── 导入与探针 ───────────────────────────────────────────────────────

  /** 对象或数组 → 逐条导入（数组项独立 try/catch，单条炸不拖垮整批）。
   *  一批一个 SourceIntake 实例——批内留首条与后台任务同口径（入库规则唯一实现归 intake）。 */
  async importSource(raw: unknown): Promise<ImportOutcome[]> {
    const items = Array.isArray(raw) ? raw : [raw]
    const intake = new SourceIntake(this.registry)
    const out: ImportOutcome[] = []
    for (const item of items) {
      try {
        out.push(await this.projectIntake(intake, item))
      } catch (e) {
        out.push({
          sourceId: null, name: '(未命名)', ok: false,
          missing: [{ field: '(异常)', message: String(e) }], warnings: [], probe: null,
        })
      }
    }
    return out
  }

  /** 单对象：交 SourceIntake 入库（normalize → 按址去重 → add/replace；与任务路径同一实现）。
   *  **不探针**——验证归 jobs 批量验证任务或 probe 路由/工具；status 恒 unverified，probe 恒 null。 */
  async importOne(raw: unknown): Promise<ImportOutcome> {
    return this.projectIntake(new SourceIntake(this.registry), raw)
  }

  /** IntakeDecision → ImportOutcome 投影（呈现映射，不再各自判去重） */
  private async projectIntake(intake: SourceIntake, raw: unknown): Promise<ImportOutcome> {
    const d = await intake.intake(raw)
    switch (d.kind) {
      case 'failed':
        return { sourceId: null, name: d.name, ok: false, missing: d.missing, warnings: d.warnings, probe: null }
      case 'skipped':
        return {
          sourceId: d.existing?.id ?? null, name: d.name, ok: true, dupSkipped: true,
          missing: [], warnings: d.warnings, probe: null,
        }
      case 'added':
      case 'replaced':
        return { sourceId: d.source.id, name: d.source.name, ok: true, missing: [], warnings: d.warnings, probe: null }
    }
  }

  /** 探针已有源（API/tools 的 probe 路由/工具用）：与 importOne 的探针段同口径。
   *  超时与 js 预算必须与搜索同源（`searchTimeoutMs`/`jsTimeoutMs`），否则同一源两处探针拿回两个 verdict。
   *  交 `ProbeOutcome`：verdict→status 的判定在门内只算一次，HTTP 面只写 `result`、工具面只投影 `status`。 */
  async probe(id: string, opts?: { signal?: AbortSignal }): Promise<ProbeOutcome> {
    const s = this.requireSource(id)
    // 显式单源探针**不**受复核退避门约束（手动重试是人工裁决）；只把 surface 瞬态先落成 probing。
    const prev = await beginProbe(this.registry, id)
    let r: ProbeResult
    try {
      r = await probeSource(s, this.sourceRequest, {
        timeoutMs: this.live.searchTimeoutMs, jsTimeoutMs: this.live.jsTimeoutMs, ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
      })
      // 取消不该把「跑了一半的探针」写成源的终态：那一半是被我们掐掉的，不是站点给的结论。
      // probeSource 的 catch 已先查取消并抛出；这里再查一次，保证写终态前信号仍然有效。
      opts?.signal?.throwIfAborted()
    } catch (e) {
      // 取消是例外路径：先把源退回启动前那次结论（不留 probing），再原样抛；回退写失败只移交 flush。
      await abortProbe(this.registry, id, prev)
      throw e
    }
    // 分档读的是启动快照（此时注册表里只剩 probing）：不传 prev 会把每次都当首次失败，verified 保留分支消失。
    return await applyProbeResult(this.registry, id, r, prev)
  }

  // ── 写侧动词：变更知识归门面，HTTP 面不再手写 edit 配方 ────────────────────

  /** 书源对外投影列表（凭据红线：raw/rules/auth 不出服务层——调用方不必知道 toPublic） */
  listPublicSources(): SourcePublic[] {
    return this.registry.list().map((s) => this.registry.toPublic(s))
  }

  /** 单源启停：未知 id → 抛 SourceNotFoundError（路由面经 classify 拿 404，工具面不再预检）。 */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const found = await this.registry.edit((tx) => tx.setEnabled(id, enabled))
    if (!found) throw new SourceNotFoundError(id)
  }

  /** 启停批量：未知 id 静默跳过、重复 id 幂等；返回找到并写入的条数（含已在目标态的幂等重写——
   *  不是「实际变更数」）；一次 edit 一次合并落盘。 */
  async setEnabledMany(ids: string[], enabled: boolean): Promise<number> {
    return this.registry.edit((tx) => {
      let n = 0
      for (const id of new Set(ids)) if (tx.setEnabled(id, enabled)) n++
      return n
    })
  }

  /** 单源 AI 搜索标记：与启停同一条存在性语义（未知 id 抛 SourceNotFoundError） */
  async setAiSearch(id: string, aiSearch: boolean): Promise<void> {
    const found = await this.registry.edit((tx) => tx.setAiSearch(id, aiSearch))
    if (!found) throw new SourceNotFoundError(id)
  }

  /** 批量 AI 搜索标记：未知 id 静默跳过、重复 id 幂等；返回找到并写入的条数（同一口径见 setEnabledMany）。 */
  async setAiSearchMany(ids: string[], aiSearch: boolean): Promise<number> {
    return this.registry.edit((tx) => {
      let n = 0
      for (const id of new Set(ids)) if (tx.setAiSearch(id, aiSearch)) n++
      return n
    })
  }

  /** 删单源；不存在 → false。**缺席在本动词是幂等成功**（与更新路径把缺席翻成错误相对）。
   *  源级状态按脚本侧键（baseUrl）清理，不是 registry id。 */
  async removeSource(id: string): Promise<boolean> {
    const key = this.registry.get(id)?.baseUrl
    const removed = await this.registry.edit((tx) => tx.remove(id))
    if (removed && key !== undefined) this.fetcher.sourceSession?.forget?.(key)
    return removed
  }

  /** 批量删源；返回实际删除数 */
  async removeSources(ids: string[]): Promise<number> {
    const keys = new Set(ids.map((id) => this.registry.get(id)?.baseUrl).filter((k): k is string => k !== undefined))
    const n = await this.registry.edit((tx) => tx.removeAll(ids))
    for (const key of keys) this.fetcher.sourceSession?.forget?.(key)
    return n
  }

  /** cookie 录入（auth 路由的录入形态）：acquiredAt 由门面盖章——调用方不再手拼 SourceAuth */
  async saveAuth(
    id: string,
    cookies: Record<string, string>,
    headers?: Record<string, string>,
    loginInfo?: Record<string, string>,
  ): Promise<void> {
    this.requireSource(id)
    const auth: SourceAuth = {
      cookies, acquiredAt: Date.now(),
      ...(headers === undefined ? {} : { headers }),
      ...(loginInfo === undefined ? {} : { loginInfo }),
    }
    await this.registry.edit((tx) => tx.setAuth(id, auth))
  }

  /** loginUi 表单录入：只更新 loginInfo，保留既有 cookie/header（不拿空 cookie 覆盖登录态）。 */
  async saveLoginInfo(id: string, loginInfo: Record<string, string>): Promise<void> {
    const s = this.requireSource(id)
    const prev = s.auth
    const auth: SourceAuth = {
      cookies: prev?.cookies ?? {},
      ...(prev?.headers === undefined ? {} : { headers: prev.headers }),
      loginInfo,
      acquiredAt: Date.now(),
    }
    await this.registry.edit((tx) => tx.setAuth(id, auth))
  }

  /** loginUrl JS 形态：沙箱执行取 cookie 串 → 解析 k=v; → setAuth + persist。
   *  空产出（脚本没 return，或只写 `cookie.setCookie` 垫片又不读回）**不算登录**：返回 null 且不写 auth
   *  （落空 auth 会把 hasAuth 点亮成「已登录」而零凭据）。URL 形态由调用侧分流。
   *  两条自卫 Error 走 `LoginScriptAbsentError`，`login()` 把它包成 `no-login-url`。 */
  private async runLogin(id: string): Promise<SourceAuth | null> {
    const s = this.requireSource(id)
    const loginUrl = s.rules.loginUrl
    if (loginUrl === null) throw new LoginScriptAbsentError(`源「${s.name}」未声明 loginUrl`)
    if (/^https?:\/\//i.test(loginUrl)) throw new LoginScriptAbsentError(`源「${s.name}」的登录地址是 URL，不是 JS 登录脚本`)
    // 与按钮动作共用同一条前缀剥离：`<js>…</js>` 不能再套一个 `@js:`（会变成语法错）
    const v = await this.sourceRequest.evalFor(s)
      .evaluate('@js:' + stripLoginPrefix(loginUrl), { baseUrl: s.baseUrl })
    // 宽松 `k=v;` 串的解析规则跨半只有一份（`shared/cookies.ts`），登录脚本与手工粘贴走同一语法。
    const cookies = parseCookieString(firstValue(v, 'rule') ?? '')
    if (Object.keys(cookies).length === 0) return null   // 空产出：不写登录态（如实 → UI 仍显示未登录）
    // loginInfo / headers 是表单与手工录入的伴生态：JS 登录只产出 cookie，不能把刚存的那两格抹掉
    const prev = s.auth
    const auth: SourceAuth = {
      cookies,
      ...(prev?.headers === undefined ? {} : { headers: prev.headers }),
      ...(prev?.loginInfo === undefined ? {} : { loginInfo: prev.loginInfo }),
      acquiredAt: Date.now(),
    }
    await this.registry.edit((tx) => tx.setAuth(id, auth))
    return auth
  }

  /** `loginUi` 行的按钮动作：绝对 URL 回传给 UI 打开；其余把 loginUrl 脚本拼在 action 前执行，
   *  `result` 绑定当前 loginInfo 的 Map。按钮按名字查服务端源数据，客户端不持脚本。 */
  async runLoginAction(id: string, name: string): Promise<LoginActionReceipt> {
    const s = this.requireSource(id)
    const row = (loginUiOf(s.raw) ?? []).find((r) => r.type === 'button' && r.name === name)
    if (row === undefined || row.type !== 'button') {
      throw new InvalidRequestError(`源「${s.name}」没有名为「${name}」的登录按钮`)
    }
    const action = row.action.trim()
    if (/^https?:\/\//i.test(action)) return { mode: 'external', url: action }
    const loginUrl = s.rules.loginUrl
    const loginJs = loginUrl === null || /^https?:\/\//i.test(loginUrl) ? '' : stripLoginPrefix(loginUrl)
    const code = loginJs === '' ? action : `${loginJs}\n${action}`
    await this.sourceRequest.evalFor(s)
      .runScript(code, {
        baseUrl: s.baseUrl,
        facet: 'rule',
        resultMap: s.auth?.loginInfo ?? {},
        loc: { segmentIndex: 0, segmentRaw: action },
        scriptForm: true,
      })
    return { mode: 'script' }
  }

  /** 登录计划（`login()` 的判别构件）：URL 形态 → manual（回传 UI 开新 tab），JS 形态 → js，未声明 → null。
   *  dispatch 不读 rules、不直调本构件（只认 login() 的 outcome）。 */
  private loginPlan(id: string): { mode: 'manual'; loginUrl: string } | { mode: 'js' } | null {
    const s = this.requireSource(id)
    const loginUrl = s.rules.loginUrl
    if (loginUrl === null) return null
    return /^https?:\/\//i.test(loginUrl) ? { mode: 'manual', loginUrl } : { mode: 'js' }
  }

  /** run-login 深动词（auth 路由只做它的 outcome→HTTP 翻译）：requireSource → loginPlan 判别 → JS 形态才
   *  执行 runLogin。两条失败结局是值不是异常：未声明 → no-login-url（400）、空产出 → empty-output（422）。
   *  manual 形态不碰沙箱。 */
  async login(id: string): Promise<LoginOutcome> {
    const plan = this.loginPlan(id)
    if (plan === null) return { kind: 'no-login-url' }
    if (plan.mode === 'manual') return { kind: 'manual', loginUrl: plan.loginUrl }
    let auth: SourceAuth | null
    try {
      auth = await this.runLogin(id)
    } catch (e) {
      if (e instanceof LoginScriptAbsentError) return { kind: 'no-login-url' }
      throw e                              // 沙箱自身的失败（超时/脚本抛错/FetchError）照旧走 classify
    }
    return auth === null ? { kind: 'empty-output' } : { kind: 'authed' }
  }

  // ── 门面动词：部件收 private，dispatch/tools 只经动词 ──────────────────────

  // ── 书架动词 ──

  /** 书架读取面：落盘条目 + **来源投影**（sourceName），按**最近阅读**排序。
   *  排序键是进度自己的 `updatedAt`（每次存进度刷新；新书 = 加入时刻），同刻按加入时间、再按 bookKey。
   *  源名在这里实时 join 注册表——落盘快照会在源改名 / 同址替换复用 id 后陈旧；join 不到 = 源已删 → null。 */
  shelfList(): ShelfEntry[] {
    return this.shelf.list()
      .map((b) => ({ ...b, sourceName: this.sourceNameOf(b.sourceId) }))
      .sort((a, b) =>
        b.progress.updatedAt - a.progress.updatedAt
        || b.addedAt - a.addedAt
        || (a.bookKey < b.bookKey ? -1 : a.bookKey > b.bookKey ? 1 : 0))
  }

  /** 来源投影的唯一算式：本地书恒 null（本地身份归 LOCAL_SOURCE_ID 判别，不查注册表）；
   *  注册表里没有该 id（源被删/从未存在）→ null。 */
  private sourceNameOf(sourceId: string): string | null {
    if (sourceId === LOCAL_SOURCE_ID) return null
    return this.registry.get(sourceId)?.name ?? null
  }

  /** 加书（title 形态）：字段判别归 pickShelfMeta，此处只管「入架」语义。
   *  title / sourceId 必填非空；值域门在这里而不是路由——HTTP 面与工具面共用本动词，门长在路由只护一半。 */
  shelfAdd(bookKey: string, meta: ShelfMetaPatch & { title: string }): ShelfBook {
    const sourceId = meta.sourceId
    if (typeof sourceId !== 'string' || sourceId === '') {
      throw new InvalidRequestError('加书需带非空 sourceId')
    }
    if (meta.title === '') throw new InvalidRequestError('加书需带非空 title')
    const before = this.shelf.get(bookKey)
    // 书架就地改同一个对象：身份必须在写之前快照，写后再读已经是新值
    const oldIdentity = before === undefined ? null : identityOf(before.title, before.author ?? null)
    const added = this.shelf.add({ ...meta, bookKey, sourceId, title: meta.title })
    this.migrateTtsIdentity(oldIdentity, added)
    return added
  }

  /** 打补丁（patch 形态）：返回更新后的条目；书架里没有这本书 → 抛 `BookNotOnShelfError`（不含静默造书）。 */
  shelfPatch(bookKey: string, patch: ShelfMetaPatch): ShelfBook {
    const before = this.shelf.get(bookKey)
    const oldIdentity = before === undefined ? null : identityOf(before.title, before.author ?? null)
    const patched = this.shelf.update(bookKey, patch)
    if (patched === null) throw new BookNotOnShelfError(bookKey)
    this.migrateTtsIdentity(oldIdentity, patched)
    return patched
  }

  /**
   * 书名 / 作者变化 → 图谱存储键换轨时的数据搬迁。旧身份的图谱承载用户的人工纠错与音色锁，
   * 直接换键会把它们变成孤儿；这里把图谱并到新键、失效旧计划、并把跨章 carry 挪过去。
   * 旧键仍被其它架位引用时只合并不删除（共享图谱不能连根拔）。失败只 warn：元数据已改成功。
   */
  private migrateTtsIdentity(oldIdentity: BookIdentity | null, after: ShelfBook): void {
    if (oldIdentity === null) return
    const newIdentity = identityOf(after.title, after.author ?? null)
    const oldStorageKey = storageKeyOf(oldIdentity, after.bookKey)
    const newStorageKey = storageKeyOf(newIdentity, after.bookKey)
    if (oldStorageKey === newStorageKey) return

    const carry = this.chapterCarry.get(oldStorageKey)
    this.chapterCarry.delete(oldStorageKey)
    if (carry !== undefined) this.chapterCarry.set(newStorageKey, carry)
    // 计划键含身份串，换轨后旧计划不可复用；新键上若已赶在迁移前生成过计划，迁移完成后也要重来
    this.planStore.invalidateBook(oldStorageKey)
    this.planStore.invalidateBook(newStorageKey)

    const stillReferenced = this.shelf.list().some((book) => book.bookKey !== after.bookKey
      && storageKeyOf(identityOf(book.title, book.author ?? null), book.bookKey) === oldStorageKey)
    const job = this.graphStore.migrateIdentity({
      fromStorageKey: oldStorageKey,
      toStorageKey: newStorageKey,
      targetIdentity: newIdentity,
      dropSource: !stillReferenced,
    }).catch((e: unknown) => {
      log.warn(`书名 / 作者变更后的图谱迁移失败（${oldStorageKey} → ${newStorageKey}，旧数据保留）：`, e)
    })
    this.pendingIdentityMigrations.add(job)
    void job.finally(() => {
      this.pendingIdentityMigrations.delete(job)
      this.planStore.invalidateBook(newStorageKey)
    })
  }

  /** 存进度（progress 形态）：返回更新后的条目；书架里没有这本书 → 抛 `BookNotOnShelfError`
   *  （HTTP 面翻成 400 与可行动文案，工具面原样上抛）。值域门在这里：Infinity 会被 `JSON.stringify`
   *  落盘成 null 静默损坏。存在性判断只住 `Shelf.updateProgress` 的返回值，不预检、不在写后重读。 */
  shelfSaveProgress(bookKey: string, chapterIndex: number, offsetRatio: number): ShelfBook {
    if (!Number.isInteger(chapterIndex) || chapterIndex < 0
      || !Number.isFinite(offsetRatio) || offsetRatio < 0 || offsetRatio > 1) {
      throw new InvalidRequestError('progress.chapterIndex 需为非负整数、offsetRatio 需为 [0,1] 有限数')
    }
    const saved = this.shelf.updateProgress(bookKey, chapterIndex, offsetRatio)
    if (saved === null) throw new BookNotOnShelfError(bookKey)
    return saved
  }

  /** 存听书位置（listen 形态）：缺席同 `shelfSaveProgress` 是错误。
   *  值域门在这里：Infinity / 越界档位一旦落盘，下一次起播会照单全收。
   *  **本动词只写 listen 细节轨**：共用的消费位置由播放层在同一落盘节拍里经 `shelfSaveProgress` 另写一笔。 */
  shelfSaveListen(bookKey: string, p: ListenState): ShelfBook {
    if (!Number.isInteger(p.chapterIndex) || p.chapterIndex < 0
      || !Number.isInteger(p.paragraphIndex) || p.paragraphIndex < 0
      || !Number.isFinite(p.rate) || p.rate < TTS_RATE.min || p.rate > TTS_RATE.max
      || !Number.isFinite(p.volume) || p.volume < TTS_VOLUME.min || p.volume > TTS_VOLUME.max
      || (p.engineId !== null && (typeof p.engineId !== 'string' || p.engineId.trim() === ''))
      || (p.voice !== null && typeof p.voice !== 'string')) {
      throw new InvalidRequestError(
        'listen.chapterIndex/paragraphIndex 需为非负整数、rate 需在语速档内、volume 需在音量档内（有限数）、engineId 需为非空白 string|null、voice 需为 string|null',
      )
    }
    const saved = this.shelf.updateListen(bookKey, p)
    if (saved === null) throw new BookNotOnShelfError(bookKey)
    return saved
  }

  /** 删书：副本连删与「先副本、后架位」的顺序归本地书生命周期，门面只委托——三条删入口共用同一条顺序。 */
  async removeBook(bookKey: string): Promise<RemoveReceipt> {
    return this.localBooks.removeBook(bookKey)
  }

  /** 批量删书：与单删同一条顺序（副本先删、失败则整批架位保留可重试），未知键静默跳过、返回实际删除数。 */
  async removeBooks(bookKeys: readonly string[]): Promise<BatchRemoved> {
    return this.localBooks.removeBooks(bookKeys)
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

  // ── 听书 ─────────────────────────────────────────────────────────────

  /** 引擎源清单 + 宿主朗读服务健康（播放器的引擎选择面与管理面同读这一份）：
   *  行形状是 `TtsSourceInfo`——插件自有源不投展示名（标签归客户端文案单点）。 */
  ttsSourcesView(): TtsSourcesView {
    return this.requireTts().service.sourcesView()
  }

  /**
   * 章计划：正文 → 规划器 → SlotCaster 选角 → PlanStore。
   * 校验与钳位在门面：`mode` 高于引擎档位时按档位钳位（T0→single、T1→multi、T2→expressive），
   * 不把「expressive」这类请求带进 T0 计划。命中缓存直接返回同一份计划（不重算正文与指派）。
   * 图谱在选角前读一次：约束进归因、全局历史 mentionCount 进主角保护、graphRevision 进计划键；
   * 章实录入图后由 `invalidateBook(..., planKey)` 让其它章的旧计划失效。
   */
  async ttsPlanChapter(params: {
    bookKey: string
    chapterIndex: number
    engineId: string
    voice?: string | null
    mode?: TtsMode
    /** **内部（整章导出）**：独立选角器、不写计划缓存、不排导演、不记章实体——
     *  导出一章不该改在播滑窗、不该让后续 `/tts/plan` 命中一份为导出算的计划。 */
    isolated?: boolean
  }): Promise<TtsChapterPlan> {
    const bookKey = params.bookKey.trim()
    if (bookKey === '') throw new InvalidRequestError('章计划需带非空 bookKey')
    if (!Number.isInteger(params.chapterIndex) || params.chapterIndex < 0) {
      throw new InvalidRequestError('章计划的 chapterIndex 需为非负整数')
    }
    const engineId = params.engineId.trim()
    if (engineId === '') throw new InvalidRequestError('章计划需带非空 engineId')

    const shelfBook = this.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const tts = this.requireTts()
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const identityOrBookKey = identity.key ?? bookKey
    const storageKey = storageKeyOf(identity, bookKey)
    const graph = await this.graphStore.loadOrCreate(identity, bookKey)
    const requestedMode: TtsMode = params.mode ?? graph.preferredMode ?? 'expressive'
    if (!isTtsMode(requestedMode)) throw new InvalidRequestError('章计划的 mode 需为 single / multi / expressive')
    const profile = await tts.service.sourceProfileOf(engineId)
    const mode = clampTtsMode(requestedMode, profile.tier)
    // 用户选定的模式就是这一章的实际档位：不能只改 mode 标签、仍拿引擎原始画像规划
    // （T2 引擎选 single 会切多角色并下发指令，选 multi 也会下发指令）。
    const effectiveProfile = effectiveProfileOf(profile, mode)
    const paragraphs = splitParagraphs(chapterContentToText(
      await this.getChapterContent(shelfBook.sourceId, bookKey, params.chapterIndex),
    ))
    const chapterTextHash = createHash('sha256').update(paragraphs.join('\u0000')).digest('hex').slice(0, 16)
    const explicitVoice = params.voice?.trim() ?? ''
    const narratorVoice = explicitVoice !== ''
      ? explicitVoice
      : (graph.narratorVoiceId?.trim() ?? '')
    const sourceVoices = tts.service.sources().find((source) => source.id === engineId)?.voices ?? []
    const voicePoolHash = createHash('sha256')
      .update(JSON.stringify(sourceVoices.map((voice) => voice.id).sort()))
      .digest('hex')
      .slice(0, 12)
    const planKey = buildPlanKey({
      identityOrBookKey,
      chapterIndex: params.chapterIndex,
      chapterTextHash,
      profileFingerprint: profile.profileFingerprint,
      graphRevision: graph.graphRevision,
      mode,
      engineId,
      narratorVoice,
      voicePoolHash,
    })
    // 换书先清滑窗：命中缓存也要走这一步，否则 A 书的「近期别声」会串到 B 书
    const caster = params.isolated === true ? new SlotCaster() : this.slotCaster
    if (params.isolated !== true && this.castBookKey !== storageKey) {
      caster.window.reset()
      this.castBookKey = storageKey
    }
    const cached = params.isolated === true ? null : await this.planStore.load(planKey, storageKey)
    if (cached !== null) {
      // 命中即同一份计划：选角（含分引擎锁 / 画像拟合 / 滑窗）已经落在这份对象上，
      // 不再用占位哈希重算——那会把用户锁定音色悄悄换掉。旁白改变由 graphRevision
      // 的写入（PUT /tts/cast）换键，不是在这里二次指派。
      // 但这一章的指派必须补记进滑窗：缓存命中不该绕过「近期别声」的避让集。
      if (params.isolated !== true) caster.observe(cached.fragments, params.chapterIndex)
      return cached
    }

    // 跨章 carry：只接相邻章（上一章就是 chapterIndex - 1）；跳章 / 导出隔离一律冷启动
    const previousCarry = params.isolated === true ? undefined : this.chapterCarry.get(storageKey)
    const carry = previousCarry !== undefined && previousCarry.activeChapterIndex === params.chapterIndex - 1
      ? previousCarry
      : undefined
    const draft = planChapter({
      bookIdentityKey: identity.key,
      chapterIndex: params.chapterIndex,
      paragraphs,
      profile: effectiveProfile,
      constraints: graph.constraints,
      protectedEntityIds: lockedEntityIdsOf(graph),
      ...(carry === undefined ? {} : { carry }),
    })
    if (params.isolated !== true) this.chapterCarry.set(storageKey, draft.nextCarry)
    // 导出用一次性选角器：它不碰 `this.slotCaster` 的跨章滑窗（导一章不该重置在播的「近期别声」）。
    const cast = caster.cast({
      engineId,
      narratorVoiceId: narratorVoice,
      availableVoices: sourceVoices,
      entities: draft.entities,
      storedEntities: graph.entities,
      fragments: draft.fragments,
      chapterIndex: params.chapterIndex,
    })
    const fragments: TtsPlanFragment[] = cast.fragments.map((fragment) => {
      const instruction = instructionWithinProfile(fragment.instruction, effectiveProfile)
      if (instruction === fragment.instruction) return fragment
      const copy = { ...fragment }
      if (instruction === undefined) delete copy.instruction
      else copy.instruction = instruction
      return copy
    })
    const plan: TtsChapterPlan = {
      planKey,
      planVersion: 1,
      bookKey,
      identityKey: identity.key,
      storageKey,
      chapterIndex: params.chapterIndex,
      effectiveTier: effectiveProfile.tier,
      mode,
      profileFingerprint: profile.profileFingerprint,
      fragments,
      castSummary: cast.castSummary,
      ...(cast.collisionBudgetExceeded ? { collisionBudgetExceeded: true } : {}),
      generatedAt: Date.now(),
    }
    if (params.isolated !== true) this.planStore.set(plan)
    // 规则计划先落库再排后台导演，**绝不 await**——首句零阻塞是不变量。`schedule` 只做
    // 同步判定（开关 / 宿主 llm / 候选 / 在途去重）并 fire-and-forget；返回值只决定响应上那句
    // `directorPending`。排程自身异常也只 warn，规则版照常返回。
    let directorPending = false
    if (params.isolated !== true) {
      try {
        directorPending = this.director.schedule(plan, {
          enabled: this.live.ttsDirectorEnabled,
          route: directorRouteOf(this.live),
          timeoutMs: this.live.ttsDirectorTimeoutMs,
          maxFragments: this.live.ttsDirectorMaxFragments,
        }, directorCatalogOf(graph))
      } catch (e) {
        log.warn(`章节导演排程失败（本章规则版照常播放）：${planKey}`, e)
      }
      if (directorPending) {
        plan.directorPending = true
        this.planStore.set(plan)
      }
    }
    // 章实体入全局历史：失败只 warn（派生缓存坏了不该把这一次起播变成 500）。
    // 同一份草稿的片段顺带并共现边——PageRank 定档读它，Louvain 聚类由 store 的后台步长触发。
    // 导出（isolated）只读：不把一次导出写进全书积累的提及数 / 共现边。
    if (params.isolated !== true) {
      try {
        await this.graphStore.recordChapterEntities(
          storageKey,
          draft.entities,
          [],
          draft.fragments,
          { index: params.chapterIndex, textHash: chapterTextHash },
        )
      } catch (e) {
        log.warn(`章实体写入角色图谱失败（本章照常播放）：${storageKey}`, e)
      }
      // 选角读全局提及数 / 定档：这次入图后，其它章已生成的计划依据的是旧历史。
      // 只保留刚完成的这一份，其余按书失效——复听旧章才会按最新历史重排，而不是拿回
      // 「无历史」时的指派（章实记录刻意不动 graphRevision，计划键看不到这层变化）。
      this.planStore.invalidateBook(storageKey, planKey)
    }
    return plan
  }

  // ── 选角面（/tts/cast）：图谱视图 / 偏好与音色锁 / 用户纠错账 ────────────

  /** 本书 + 当前引擎的选角视图（角色、锁、约束、改名启发）。 */
  async ttsBookCast(p: { bookKey: string; engineId: string }): Promise<TtsBookCastView> {
    return this.castViewOf(p.bookKey.trim(), p.engineId.trim())
  }

  // ── 整章有声剧导出（VoiceDesign 的唯一解锁通路）─────────────────────

  /** 启动整章导出：先按章计划排好分片（VoiceDesign 引擎用 T1 规划剖面切角色块），再交后台持有者。 */
  async ttsDramaExportStart(p: TtsDramaExportStartBody): Promise<TtsDramaExportView> {
    // 先判在跑：重复提交不该再花一次拉章 + 规划的代价才被告知「已有任务」。
    if (this.dramaExporter.status()?.phase === 'running') {
      throw new InvalidRequestError(new DramaExportBusyError().message)
    }
    const prepared = await this.prepareDramaExport(p)
    try {
      return this.dramaExporter.start(prepared)
    } catch (e) {
      // 一次只导一章：运行中重复提交是调用方的时序问题（400），不是服务端故障。
      if (e instanceof DramaExportBusyError) throw new InvalidRequestError(e.message)
      throw e
    }
  }

  /** 最近一次导出的快照；从未导出 → null（读面不造「空任务」）。 */
  ttsDramaExportStatus(): TtsDramaExportView | null {
    return this.dramaExporter.status()
  }

  /** 取消运行中的导出：在途合成经 AbortSignal 立即停，完成后不产下载键。 */
  ttsDramaExportCancel(): CancelReceipt {
    return { cancelled: this.dramaExporter.cancel() }
  }

  /** 完成品下载读口：未知/过期键 → null（路由在发头前落 404，不是空文件）。 */
  async ttsDramaExportAudio(key: string): Promise<DramaAudioResource | null> {
    const trimmed = key.trim()
    if (trimmed === '') return null
    return this.dramaExporter.read(trimmed)
  }

  /**
   * 把一次导出请求翻成 `DramaExportStart`：复用 `TtsChapterPlan`（音色/指令/停顿都从计划来），
   * 只有 VoiceDesign 纯声线引擎（画像 T0）才改用 T1 规划剖面切角色块——逐片流式仍走 T0 旁路。
   */
  private async prepareDramaExport(p: TtsDramaExportStartBody): Promise<DramaExportStart> {
    const bookKey = p.bookKey.trim()
    if (bookKey === '') throw new InvalidRequestError('整章导出需带非空 bookKey')
    const engineId = p.engineId.trim()
    if (engineId === '') throw new InvalidRequestError('整章导出需带非空 engineId')
    const shelfBook = this.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const tts = this.requireTts()
    const profile = await tts.service.sourceProfileOf(engineId)
    const base = await this.ttsPlanChapter({
      bookKey,
      chapterIndex: p.chapterIndex,
      engineId,
      isolated: true,
      ...(p.voice === undefined ? {} : { voice: p.voice }),
      ...(p.mode === undefined ? {} : { mode: p.mode }),
    })
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const graph = await this.graphStore.loadOrCreate(identity, bookKey)
    const explicitVoice = p.voice?.trim() ?? ''
    const narratorVoice = explicitVoice !== '' ? explicitVoice : (graph.narratorVoiceId?.trim() ?? '')

    let plan = base
    let toneTexts: readonly string[] = base.fragments.map((fragment) => fragment.text)
    let resolvedEntities: readonly ResolvedEntity[] = []
    if (profile.hasVoiceDesign && base.effectiveTier === 'T0') {
      // 纯 VoiceDesign 引擎没有稳定音色 id → 能力画像恒 T0。整章导出要按角色下发提示词，
      // 所以只在这一条后台通路借用「T1 规划剖面」切角色块；逐片即时合成仍按 T0 隔离。
      const paragraphs = splitParagraphs(chapterContentToText(
        await this.getChapterContent(shelfBook.sourceId, bookKey, p.chapterIndex),
      ))
      const dramaticProfile: TtsSourceProfile = { ...profile, tier: 'T1', instructionKind: 'none' }
      const draft = planChapter({
        bookIdentityKey: identity.key,
        chapterIndex: p.chapterIndex,
        paragraphs,
        profile: dramaticProfile,
        constraints: graph.constraints,
        protectedEntityIds: lockedEntityIdsOf(graph),
      })
      const cast = new SlotCaster().cast({
        engineId,
        narratorVoiceId: narratorVoice,
        availableVoices: [],
        entities: draft.entities,
        storedEntities: graph.entities,
        fragments: draft.fragments,
        chapterIndex: p.chapterIndex,
      })
      plan = { ...base, fragments: cast.fragments, castSummary: cast.castSummary }
      toneTexts = paragraphs
      resolvedEntities = draft.entities
    }

    const entities: Record<string, DramaVoiceEntity> = {}
    for (const entity of Object.values(graph.entities)) {
      entities[entity.entityId] = {
        speakerId: entity.entityId,
        displayName: entity.displayName,
        genderScore: entity.genderScore,
        ageHint: entity.ageHint,
        roleTier: entity.roleTier,
      }
    }
    // 首次导出时图谱可能还没积累：这一章归因出的性别/年龄线索也要进提示词（宁可用本章证据）。
    for (const entity of resolvedEntities) {
      const stored = entities[entity.entityId]
      entities[entity.entityId] = {
        speakerId: entity.entityId,
        displayName: stored?.displayName ?? entity.displayName,
        genderScore: entity.genderOverride !== undefined
          ? entity.genderScore
          : entity.genderScore !== 0 ? entity.genderScore : stored?.genderScore ?? 0,
        ageHint: entity.ageHint !== 'unknown' ? entity.ageHint : stored?.ageHint ?? 'unknown',
        roleTier: stored?.roleTier ?? (entity.namespace === 'chapter' ? 'extra' : 'supporting'),
      }
    }
    const segments = planDramaSegments(plan, {
      hasVoiceDesign: profile.hasVoiceDesign,
      entities,
      tone: detectBookNarrationTone(toneTexts),
      ...(narratorVoice === '' ? {} : { narratorVoice }),
    })
    return {
      bookKey,
      chapterIndex: p.chapterIndex,
      engineId,
      segments,
      ...(narratorVoice === '' ? {} : { narratorVoice }),
    }
  }

  /** 写选角偏好：旁白音色 / 模式 / 单引擎音色锁；写后 graphRevision 递增并失效整本计划。 */
  async ttsSaveCast(p: TtsCastPutBody): Promise<TtsBookCastView> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('选角写口需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('选角写口需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    await this.graphStore.loadOrCreate(identity, bookKey)
    if (p.narratorVoiceId !== undefined || p.mode !== undefined) {
      await this.graphStore.updateCastingPrefs(storageKey, {
        ...(p.narratorVoiceId === undefined ? {} : { narratorVoiceId: p.narratorVoiceId }),
        ...(p.mode === undefined ? {} : { preferredMode: p.mode }),
      })
    }
    if (p.voiceLock !== undefined) {
      await this.graphStore.setEntityVoiceLock(
        storageKey, p.voiceLock.entityId, engineId, p.voiceLock.voiceId,
      )
    }
    this.planStore.invalidateBook(storageKey)
    return this.castViewOf(bookKey, engineId)
  }

  /**
   * 用户纠错账：add 以 `source: 'user'` / `weight: Infinity` 落一条；remove 精确删一条。
   * 写完失效整本计划，下一次 `/tts/plan` 从约束重放（`resolveEntities` 无增量状态，撤销 100% 回到原样）。
   */
  async ttsSaveCastConstraint(p: TtsCastConstraintBody): Promise<TtsBookCastView> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('纠错写口需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('纠错写口需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    await this.graphStore.loadOrCreate(identity, bookKey)
    if (p.action === 'remove') {
      if (p.constraintId === undefined) throw new InvalidRequestError('撤销约束需带 constraintId')
      await this.graphStore.removeConstraint(storageKey, p.constraintId)
    } else {
      const input = p.constraint
      if (input === undefined) throw new InvalidRequestError('追加约束需带 constraint')
      const constraint: EntityConstraint = {
        id: p.constraintId ?? (input.kind === 'gender' ? userGenderConstraintId(input.a) : randomUUID()),
        kind: input.kind,
        a: input.a,
        ...(input.b === undefined ? {} : { b: input.b }),
        ...(input.value === undefined ? {} : { value: input.value }),
        source: 'user',
        weight: Number.POSITIVE_INFINITY,
        ...(input.chapterIndex === undefined ? {} : { chapterIndex: input.chapterIndex }),
        ...(input.fragmentId === undefined ? {} : { fragmentId: input.fragmentId }),
        createdAt: Date.now(),
      }
      await this.graphStore.appendConstraint(storageKey, constraint)
    }
    this.planStore.invalidateBook(storageKey)
    return this.castViewOf(bookKey, engineId)
  }

  /**
   * 显式「AI 整理演员表」：使用设置里显式选定的导演模型路线，结合当前章正文与完整名册
   * （含未确认候选），执行新实体发现、别名合并、非角色软剔除、性别修正与对白复核，之后刷新选角视图。
   */
  async ttsOrganizeCast(
    p: TtsCastOrganizeBody,
    opts?: { signal?: AbortSignal },
  ): Promise<TtsCastOrganizeResult> {
    const bookKey = p.bookKey.trim()
    const engineId = p.engine.trim()
    if (bookKey === '') throw new InvalidRequestError('AI 整理需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('AI 整理需带非空 engineId')
    const shelfBook = this.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const route = directorRouteOf(this.live)
    if (route === null) {
      throw new InvalidRequestError('请先在设置 → 听书 → 章节导演里选择服务商与模型')
    }
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    const storageKey = storageKeyOf(identity, bookKey)
    const graph = await this.graphStore.loadOrCreate(identity, bookKey)
    const targetChapter = p.chapterIndex ?? shelfBook.listen?.chapterIndex ?? shelfBook.progress.chapterIndex
    if (!Number.isInteger(targetChapter) || targetChapter < 0) {
      throw new InvalidRequestError('AI 整理的 chapterIndex 需为非负整数')
    }

    let paragraphs: string[] = []
    try {
      const content = await this.getChapterContent(shelfBook.sourceId, bookKey, targetChapter)
      paragraphs = splitParagraphs(chapterContentToText(content))
    } catch (e) {
      // 只吞「正文读不出」这一格：规划与写回的失败照常抛，别把别的错说成读正文失败
      if (Object.keys(graph.entities).length === 0) throw e
      log.warn(`AI 整理读取第 ${targetChapter} 章正文失败，仅整理现有名册：`, e)
    }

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
        bookIdentityKey: identity.key,
        chapterIndex: targetChapter,
        paragraphs,
        profile: organizeProfile,
        constraints: graph.constraints,
        protectedEntityIds: lockedEntityIdsOf(graph),
      })
      draftFragments = draft.fragments.map((fragment) => {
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
          emotionTag: fragment.emotionTag,
          pauseBeforeMs: fragment.pauseBeforeMs,
          pauseAfterMs: fragment.pauseAfterMs,
          confidence: fragment.confidence,
          ...(fragment.isLowConfidence ? { isLowConfidence: true } : {}),
        }
      })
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
      planKey: `organize:${storageKey}:${targetChapter}:${graph.graphRevision}`,
      planVersion: 1,
      bookKey,
      identityKey: identity.key,
      storageKey,
      chapterIndex: targetChapter,
      effectiveTier: 'T2',
      mode: 'expressive',
      profileFingerprint: 'organize',
      fragments: draftFragments,
      castSummary,
      generatedAt: Date.now(),
    }

    const summary = await this.director.organize({
      plan,
      config: {
        enabled: true,
        route,
        timeoutMs: this.live.ttsDirectorTimeoutMs,
        maxFragments: this.live.ttsDirectorMaxFragments,
      },
      catalog,
      ...(opts?.signal === undefined ? {} : { signal: opts.signal }),
    })

    this.planStore.invalidateBook(storageKey)
    return {
      view: await this.castViewOf(bookKey, engineId),
      summary,
    }
  }

  /** 选角目标：书必须在架上（身份与 storageKey 都从架位元数据来）。 */
  private castTargetOf(bookKey: string): { identity: BookIdentity; storageKey: string } {
    const shelfBook = this.shelf.get(bookKey)
    if (shelfBook === undefined) throw new BookNotOnShelfError(bookKey)
    const identity = identityOf(shelfBook.title, shelfBook.author ?? null)
    return { identity, storageKey: storageKeyOf(identity, bookKey) }
  }

  /** 把磁盘记录投影成 wire 视图：当前引擎的锁 / 缺锁标记 / 改名候选都在这一处翻。 */
  private async castViewOf(bookKey: string, engineId: string): Promise<TtsBookCastView> {
    if (bookKey === '') throw new InvalidRequestError('选角视图需带非空 bookKey')
    if (engineId === '') throw new InvalidRequestError('选角视图需带非空 engineId')
    const { identity, storageKey } = this.castTargetOf(bookKey)
    const record = await this.graphStore.loadOrCreate(identity, bookKey)
    const excluded = excludedEntityIds(record.constraints, lockedEntityIdsOf(record), Object.keys(record.entities))
    const overrideOf = effectiveEntityOverrideLookup(record.constraints, Object.keys(record.entities))
    const rank = { main: 0, supporting: 1, extra: 2 } as const
    const entities: TtsCastEntityView[] = Object.values(record.entities)
      .filter((entity) => !excluded.has(entity.entityId))
      .sort((a, b) => rank[a.roleTier] - rank[b.roleTier]
        || b.mentionCount - a.mentionCount
        || a.entityId.localeCompare(b.entityId))
      .map((entity) => {
        const locks = entity.lockedVoicesByEngine
        const lock = locks !== undefined && Object.hasOwn(locks, engineId) ? locks[engineId] : undefined
        const otherEngineLock = Object.entries(locks ?? {})
          .some(([engine]) => engine !== engineId)
        const override = overrideOf(entity.entityId)
        const genderScore = effectiveGenderScore(entity.genderScore, override.gender)
        const ageHint = override.age ?? entity.ageHint
        return {
          entityId: entity.entityId,
          displayName: entity.displayName,
          aliases: [...entity.aliases],
          mentionCount: entity.mentionCount,
          dialogueCount: entity.dialogueCount,
          genderScore,
          genderOverride: override.gender ?? null,
          ageHint,
          roleTier: entity.roleTier,
          voiceId: lock ?? null,
          locked: lock !== undefined,
          lockMissingOnEngine: lock === undefined && otherEngineLock,
          admitted: isAdmittedEntity({
            entityId: entity.entityId,
            mentionCount: entity.mentionCount,
            dialogueCount: entity.dialogueCount,
            hasVoiceLock: locks !== undefined && Object.keys(locks).length > 0,
          }, record.constraints),
        }
      })
    let profile: TtsSourceProfile | null = null
    if (this.tts !== null) {
      try {
        profile = await this.tts.service.sourceProfileOf(engineId)
      } catch (err: unknown) {
        if (!(err instanceof TtsSynthesisError) || (err.code !== 'TTS_ENGINE_MISSING' && err.code !== 'TTS_ENGINE_UNAVAILABLE')) {
          throw err
        }
      }
    }
    const mode = profile === null
      ? (record.preferredMode ?? 'expressive')
      : clampTtsMode(record.preferredMode ?? 'expressive', profile.tier)
    const titleRewriteSuggestions = await this.graphStore.findTitleRewriteCandidates(identity)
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
      identity,
      storageKey,
      graphRevision: record.graphRevision,
      mode,
      narratorVoiceId: record.narratorVoiceId ?? null,
      entities,
      constraints,
      chaptersRecorded: Object.keys(record.recordedChapterHashes ?? {}).length,
      titleRewriteSuggestions,
    }
  }

  /** 段合成：缓存命中即回执；未命中按引擎分流，单段失败只抛给调用方（不吞、不给空音频）。
   *  `opts.signal` = 调用方的取消位，原样下传。值域门住门面：这里判的是业务事实——一段 = 一个播放
   *  单元（`PLAY_UNIT_MAX`，按 code point），语速必须落在播放层实际可选的档里。 */
  async ttsSynthesize(p: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt> {
    if (!Number.isFinite(p.rate) || p.rate < TTS_RATE.min || p.rate > TTS_RATE.max) {
      throw new InvalidRequestError(`朗读语速需为 ${TTS_RATE.min}–${TTS_RATE.max} 之间的有限数`)
    }
    if (p.text.trim() === '') throw new InvalidRequestError('朗读文本不能为空')
    // 与切分侧同一把尺（`shared/chapter-text.ts` 的 `PLAY_UNIT_MAX` 按 code point 计），否则边界上一边过一边不过。
    if (Array.from(p.text).length > PLAY_UNIT_MAX) {
      throw new InvalidRequestError(`朗读文本超过单段上限 ${PLAY_UNIT_MAX} 字（播放单元按段切分）`)
    }
    return this.requireTts().service.synthesize(p, opts)
  }

  /** 音频读口：未知/非法 key → null（路由在发头前落 404，不是空音频） */
  async ttsOpenAudio(key: string): Promise<AudioResource | null> {
    return this.requireTts().service.openAudio(key)
  }

  /** 引擎订阅清单（管理面）：公共投影已剥凭据——导出 JSON 由 client 用这份数据自组 */
  ttsEngineList(): TtsEnginePublic[] {
    return this.requireEngines().list()
  }

  /** 章节导演的模型目录（配置页下拉）：宿主 llm 缺席时报 `available: false`，与「服务在但没配模型」分开。 */
  async directorModels(): Promise<DirectorModelCatalog> {
    const read = this.directorModelsReader
    return read === undefined
      ? { available: false, providers: [], failedProviders: 0 }
      : read()
  }

  /** 引擎订阅导入（粘贴的 JSON 文本）：坏条逐条剪除、回执留痕（失败半径 = 该条） */
  ttsEngineImport(json: string): TtsEngineImportReceipt {
    return this.requireEngines().importJson(json)
  }

  /** 引擎订阅导入（URL 支）：经**同一个出站 fetcher** 拉订阅文本再走同一份解析。
   *  解码走 `decodeBody`，不硬解 UTF-8（GBK 订阅会带着乱码引擎名与 URL「导入成功」，比报错更难发现）。
   *  先过闸再发请求；请求失败是 FetchError（502），响应不是 JSON 由 importJson 落 400。
   *  失败原话里的订阅地址经 `redactOutboundError` 摘掉——签名 token 不该进错误信封与日志。 */
  async ttsEngineImportFromUrl(url: string): Promise<TtsEngineImportReceipt> {
    const engines = this.requireEngines()
    let page: FetchedPage
    try {
      page = await this.fetcher.fetchPage(url, { maxBytes: TTS_SUBSCRIPTION_MAX_BYTES })
    } catch (e) {
      throw redactOutboundError(e, url)
    }
    let text: string
    try {
      text = decodeBody(page)
    } catch (e) {
      // 解码失败原话嵌的是**落地地址**（重定向后的那一跳），同样可能带订阅 token
      throw redactOutboundError(e, page.finalUrl)
    }
    return engines.importJson(text)
  }

  /** 引擎新增/更新（PUT tts/engines/:id）：id 是身份；值域（非空 name/url）由注册表再判一次 */
  ttsEnginePut(id: string, input: TtsEngineInput): TtsEnginePublic {
    return this.requireEngines().put(id, input)
  }

  /** 删引擎：未知 id 静默 `removed:false`（与删源同口径，不把「没有这条」报成错误） */
  ttsEngineRemove(id: string): RemoveReceipt {
    return { removed: this.requireEngines().remove(id) }
  }

  /** 听书面**缺席**（直装缝 `from` 不带部件）的落点与本地书同档：503 Unavailable，不影响阅读面。
   *  缺席 ≠ 降级：部件在场而注册表坏是另一条半径，由 `requireEngines` 按降级态判，这里不认那件事。 */
  private requireTts(): TtsParts {
    if (this.tts === null) throw new TtsNotMountedError()
    return this.tts
  }

  /** 订阅动词的闸：判据只有注册表的 `degradedReason` 一处。降级时五个订阅动词抛具名错误（classify → 503）；
   *  源清单 / 段合成 / 音频读口不过这道闸——它们不读订阅数据。 */
  private requireEngines(): TtsEngineRegistry {
    const { engines } = this.requireTts()
    const reason = engines.degradedReason
    if (reason !== undefined) throw new TtsEnginesDegradedError(reason)
    return engines
  }

  // ── 搜索 ─────────────────────────────────────────────────────────────

  /** 一次性收齐全部命中：编排（参与集 / 空 sourceIds 约定 / 批循环）归 `SearchRunner`。 */
  search(keyword: string, opts?: { sourceIds?: string[]; signal?: AbortSignal }): Promise<SearchGroup[]> {
    return this.searchRunner.run(keyword, opts)
  }

  /** AI 工具面的聚合搜索：只问 `aiParticipates` 的源；空 `sourceIds` = 零请求（`ADR-0097` 决定 3）。 */
  searchForAi(
    keyword: string, opts?: { sourceIds?: string[]; signal?: AbortSignal },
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
    return this.searchJobs.start(keyword, ids.length,
      want !== undefined && want.length > 0 && ids.length === 0
        ? () => Promise.resolve()
        : (emit, shouldStop) => this.searchRunner.run(keyword, {
          sourceIds: ids,
          onGroup: (g): void => { emit(g) },
          shouldStop,
        }))
  }

  /** 停止本轮搜索：只停「还要去搜的源」，已搜出的命中留在读面；在途的最多 `searchParallel` 条不撤回，回来照旧计入。
   *  返回 false = 本轮早已收尾（不是错误）。 */
  cancelSearchJob(): CancelReceipt { return { cancelled: this.searchJobs.cancel('用户停止了搜索') } }

  /** 搜索任务读面：`since` = 客户端已收到的组数（完成序游标）；null = 无任务或已过保留期 */
  searchJobSnapshot(since = 0): SearchJobSnapshot | null { return this.searchJobs.snapshot(since) }

  /** 搜索任务的「变了」信号口（SSE 路由用它拉增量；信号不带数据，游标归每条连接）。返回退订口。 */
  subscribeSearchJob(listener: () => void): () => void { return this.searchJobs.signal.subscribe(listener) }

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
  private async runExplorePage(
    entry: ExploreEntry, page: number, emit: (g: SearchGroup) => void,
  ): Promise<void> {
    emit(await fetchExploreGroup(entry.source, entry.kindUrl, this.sourceRequest, {
      timeoutMs: this.live.searchTimeoutMs, jsTimeoutMs: this.live.jsTimeoutMs, page,
      cache: this.exploreCache, epoch: entry.epoch,
    }))
  }

  /** 分类轮次读面：**全量**快照（跨页累积住服务端持有者）；null = 从未提交过或已过保留期。 */
  exploreJobSnapshot(): ExploreSnapshot | null { return this.exploreJobs.snapshot() }

  /** 分类轮次的「变了」信号口（SSE 路由用它拉全量帧；信号不带数据）。返回退订口。 */
  subscribeExploreJob(listener: () => void): () => void { return this.exploreJobs.signal.subscribe(listener) }

  private async searchOne(s: NovelSource, keyword: string, signal?: AbortSignal): Promise<SearchGroup> {
    // 源状态失败原因按需建键：SearchGroup 是跨半载荷，走 `src/shared/wire.ts` 的「缺席即不建键」口径
    const base = searchGroupBaseOf(s)
    try {
      // 请求语义全走搜索面（search-face.ts，与探针同一实现）：模板解析/组装/超时/解码/列表求值
      const page = await fetchSearchPage(s, keyword, this.sourceRequest, {
        timeoutMs: this.live.searchTimeoutMs, jsTimeoutMs: this.live.jsTimeoutMs,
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
  }

  /** 搜索面 info 形态的一条书目：字段走 bridge.detailFieldsOf，求值基准是落地地址，书地址用面算好的 bookUrl。
   *  书名为空 → null：只有书名非空才收这一条，「0 命中」是**结果**不是失败。 */
  private async infoHitOf(
    s: NovelSource, page: Extract<SearchFaceResult, { ok: true; shape: 'info' }>,
  ): Promise<SearchHit | null> {
    const f = await detailFieldsOf(s, page.subEval, page.body, page.landedUrl, { onEmptyInit: 'no-book' })
    if (f === null || f.title === null || f.title.trim() === '') return null
    return {
      title: f.title, author: f.author, url: page.bookUrl,
      coverUrl: f.coverUrl, intro: f.intro, lastChapterName: f.lastChapterName,
      kind: f.kind, wordCount: f.wordCount,
    }
  }

  // ── 详情 ─────────────────────────────────────────────────────────────

  async getDetail(sourceId: string, url: string): Promise<BookDetail> {
    const s = this.requireSource(sourceId)
    // `book` 变量：详情面规则常见 `book.bookUrl`/`book.origin` 引用，且跨规则可见——给这次 getDetail
    // 一张共享 vars 表，init 的 `@put` 写进去，随后的字段规则与 tocUrl 模板才读得到（不跨门面共享）。
    const shelfBook = this.shelf.get(url)
    const subEval = this.sourceRequest.evalFor(s)
      .subEval({
        vars: {},
        book: { bookUrl: url, origin: s.baseUrl, ...(shelfBook === undefined ? {} : { shelfBook }) },
      })
    const html = await fetchSourceText(this.sourceRequest, s, url)
    // 七字段与 tocUrl 共用**一次** init 求值：字段段是 bridge.detailFieldsFromContext，整次读取的单点是
    // bridge.detailReadOf；搜索面 info 形态与探针仍走 detailFieldsOf——那条路不付 tocUrl 求值。
    const read = await detailReadOf(s, subEval, html, url)
    return { ...read.fields, tocUrl: read.tocUrl }
  }

  // ── 目录 ─────────────────────────────────────────────────────────────

  /** 目录：本地与在线的分流归 `BookContent`（缓存优先、在途去重、翻页闸与错误语义都在那条缝里）。 */
  async getToc(sourceId: string, bookUrl: string, opts?: { refresh?: boolean }): Promise<ChapterEntry[]> {
    return this.content.toc(sourceId, bookUrl, opts)
  }

  /** 目录导航：`chapters` 是线性阅读序列（与 getToc 同一份），`items` 是展示用树。
   *  本地书读持久化导航，其他书按目录派生平面导航——派生单点是 wire 的 `planarNavigation`，门面只委托。 */
  async getNavigation(sourceId: string, bookUrl: string): Promise<BookNavigation> {
    return this.content.navigation(sourceId, bookUrl)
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
  getChapterContent(sourceId: string, bookKey: string, chIndex: number, opts?: { refresh?: boolean }): Promise<ChapterContent> {
    return this.content.chapterContent(sourceId, bookKey, chIndex, opts)
  }

  /** 一章的**文字面读**（`dshnovel_read` 的深动词）：目录取一次，章名与正文成对交回。
   *  「目录 → 正文 → 章名」的编排归 `BookContent.readChapter`；门面只委托（`ADR-0047`）。 */
  async readChapter(sourceId: string, bookKey: string, chapterIndex: number): Promise<{ name: string; text: string }> {
    return this.content.readChapter(sourceId, bookKey, chapterIndex)
  }

  // ── 导出 ─────────────────────────────────────────────────────────────

  /** 范围导出的**深动词**：一次目录读数定案——空目录、裁剪后的区间、以及由 `exportBook` 组装的实际流。
   *  缺省全本、越界裁剪与裁剪后倒置是同一判据（`ADR-0052`；`ADR-0036` 的导出条款随此窄翻案）。
   *  两条失败结局交回值，路由翻成 422；门内不写头、不碰状态码、不读配置。
   *  `exportBook` 自己的越界即抛仍是前置校验。`ExportPlan` / `ExportOutcome` 同住本文件：只由本动词产出。 */
  async exportRange(sourceId: string, bookUrl: string, from: number | null, to: number | null,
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
          sourceId, bookUrl,
          { title: opts.title, delayMs: opts.delayMs, from: start, to: end, signal: opts.signal },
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

// ── 模块级助手 ─────────────────────────────────────────────────────────

/** 请求模式高于引擎档位时向下钳位；请求更低档时保留用户选择（T2 也能只听单声）。 */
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
function instructionWithinProfile(
  instruction: string | undefined, profile: TtsSourceProfile,
): string | undefined {
  if (instruction === undefined || instruction.trim() === '') return undefined
  if (profile.instructionKind === 'free') return instruction
  if (profile.instructionKind === 'enum' && profile.instructionEnumIds?.includes(instruction) === true) {
    return instruction
  }
  return undefined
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

/** 登录按钮动作前拼的 loginUrl 脚本：剥离规则前缀；URL 形态不拼（那是给浏览器打开的地址，不是脚本体）。 */
function stripLoginPrefix(raw: string): string {
  const t = raw.trim()
  if (/^@js:/i.test(t)) return t.slice(4)
  const m = /^<js>([\s\S]*)<\/js>$/i.exec(t)
  const body = m === null ? undefined : m[1]
  // 切不出块体与「本来就不是块形态」同路：原文交给沙箱，不补一个空脚本
  return body === undefined ? t : body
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
