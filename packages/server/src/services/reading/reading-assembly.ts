import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveConfig, type ResolvedConfig } from '../../config.js'

import { PageCache } from '../cache/cache.js'

import { TtsNotMountedError } from '../http/errors.js'
import { createFetcher, type FetcherOptions } from '../http/fetcher.js'
import { CookieJar } from '../http/cookies.js'
import { BookContent } from './book-content.js'
import { WebViewRuntime } from '../http/webview.js'
import { createFileSourceSession } from '../sources/source-session.js'
import type { Fetcher } from '../http/fetcher.js'
import { log } from '../http/log.js'
import { KindCache } from '../sources/explore-cache.js'
import { ExploreJobs } from '../sources/explore-job.js'

import { SourceJobs } from '../local/import-job.js'
import { SearchJobs } from '../sources/search-job.js'
import type { JobHost } from '../jobs/job-holder.js'

import { LocalBooks } from '../local/localbooks.js'

import { LocalLifecycle } from '../local/local-lifecycle.js'
import { OnlineReading } from './online-reading.js'

import { CorruptJsonError, hardenDataDir, writeFileAtomic } from '../cache/storage.js'
import { SecretVault } from '../cache/vault.js'
import { probeSource } from '../sources/probe.js'

import { Shelf } from '../local/shelf.js'
import { createSourceRequest } from '../sources/source-request.js'
import type { SourceRequest } from '../sources/source-request.js'
import { SourceRegistry } from '../sources/sources.js'

import type { TtsParts } from './tts-admin.js'

import { TtsAudioCache } from '../tts/tts-cache.js'

import { TtsEngineRegistry } from '../tts/tts-engines.js'
import { TtsService } from '../tts/tts.js'
import type { TtsServiceDeps } from '../tts/tts.js'
import { PlanStore, DEFAULT_PLAN_STORE_CAPACITY } from '../tts/plan-store.js'
import { BookGraphStore, storageKeyOf } from '../tts/graph/book-graph-store.js'
import { ChapterDirectorPlugin } from '../tts/director/director-plugin.js'
import type { DirectorLlmClient, DirectorLlmRoute } from '../tts/director/llm-bridge.js'

import { DramaExporter } from '../tts/drama-export.js'

import { identityOf } from '../tts/book-identity.js'

import type { ValueSource } from '../sources/value-source.js'
import type { ShelfBook, DirectorModelCatalog } from '@dsh-novel/shared/wire.js'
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
  /** 可选语音服务按需读取（宿主 `textToSpeech`）。 */
  tts?: Pick<TtsServiceDeps, 'readService' | 'speechSynthesis'>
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

/** 降级原因的上屏版：错误信封里带数据根绝对路径，503 文案只留文件名与「损坏」；备份与日志各自留痕。 */
function degradedTtsEnginesReason(e: unknown): string {
  if (e instanceof CorruptJsonError) {
    return `朗读引擎注册表损坏（${path.basename(e.file)}），已拒绝按空结果继续并备份原文件`
  }
  return e instanceof Error ? e.message : String(e)
}

/** `searchParallel` 的值域尺（唯一住址）：非正整数会让批循环 `i += n` 永不终止，一律炸。
 *  ref 快路径整份跳过 schema，故读数口每轮再过这一把；一轮只取一个值，避免 `i += n` 与
 *  `slice(i, i + n)` 用不同步长导致批次重叠或漏行。 */
export function requireParallelStep(n: number): number {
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

/** 总装后的私有部件袋：构造参数不再靠位置记身份，加部件只改这一张表。仅供门面装配：
 *  唯一用点是本类的私有构造，外部三面拿不到；装配形状由 `create` / `from` 两个出口带走。 */
export interface ReadingServiceInternals {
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
 * 生产快捷方式：建目录 + 从磁盘装配部件，再交 from() 总装；本地书也在装配期持有（联合不变量归 local-lifecycle）。
 */
export async function loadReadingParts(opts: ReadingServiceOptions): Promise<ReadingServiceParts> {
  // 主动建数据目录：保证存在 + 快速失败（dir 指向文件时 mkdir 抛错——ready 拒绝，入口层零注册）
  await fs.mkdir(opts.dir, { recursive: true, mode: 0o700 })
  // 权限纠偏必须早于任何读：否则损坏备份会按旧 0644 复制，`.bak` 就成了绕过 0600 的后门。
  await hardenDataDir(opts.dir)
  // 凭据层先于两个注册表加载：迁移要「先确认凭据文件写成，再让业务 JSON 剥 auth」。
  const vault = await SecretVault.load(opts.dir)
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
    engines = await TtsEngineRegistry.load(opts.dir, vault)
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
      ...opts.tts,
    }),
  }
  return {
    fetcher,
    cookieJar,
    registry: await SourceRegistry.load(opts.dir, vault),
    shelf: await Shelf.load(opts.dir),
    cache: new PageCache(opts.dir, () => live.cacheMaxBytes),
    local: await LocalBooks.create(opts.dir, { maxImportBytes: () => live.localImportMaxBytes }),
    storageDir: opts.dir,
    ...tuningOf({ ...opts, config: live }),
    tts,
    ...(opts.directorLlm === undefined ? {} : { directorLlm: opts.directorLlm }),
    ...(opts.directorModels === undefined ? {} : { directorModels: opts.directorModels }),
    ...(opts.proxyUrl === undefined ? {} : { proxyUrl: opts.proxyUrl }),
  }
}
/**
 * 组合根注入面：接受已建好的部件直接总装——测试可换内存 registry adapter / 确定性 fetcher。
 * **启动补数不在这里**：本地书 `totalChapters` 补数归 `create` 那一轮（`backfillChapterCounts`）。
 * **只读注入物**：jar 必须是构造方给 fetcher 的同一实例（不一致当场炸）；后台任务面在此接线，
 * 探针与搜索共用同一 fetcher 出口与 timeoutMs。部件总装后即 private，外部只经门面动词。
 * 配置只有 `config` 一条：给了就每次用时读当前值，没给就按 `resolveConfig(undefined)` 的缺省。
 */
export function assembleReading(parts: ReadingServiceParts): ReadingServiceInternals {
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
  return {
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
      onBooksRemoved: (removed, remaining) => cleanupRemovedBookStorage(removed, remaining, { graphStore, planStore }),
    }),
    webview,
    tts: parts.tts ?? null,
    planStore,
    graphStore,
    director,
    directorModelsReader: parts.directorModels,
    dramaExporter,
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
