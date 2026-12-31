import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveConfig, type ResolvedConfig } from '../../config.js'

import { PageCache } from '../cache/cache.js'

import { createFetcher, type FetcherOptions } from '../http/fetcher.js'
import { CookieJar } from '../http/cookies.js'
import { BookContent } from './book-content.js'
import { ReadingDomain } from './reading-domain.js'
import { SearchDomain, requireParallelStep } from './search-domain.js'
import { ReadingLifecycle } from './lifecycle.js'
import { SourcesDomain } from './sources-domain.js'
import { WebViewRuntime } from '../http/webview.js'
import { createFileSourceSession } from '../sources/source-session.js'
import type { Fetcher } from '../http/fetcher.js'
import { log } from '../http/log.js'

import { LocalBooks } from '../local/localbooks.js'

import { LocalLifecycle } from '../local/local-lifecycle.js'
import { OnlineReading } from './online-reading.js'

import { CorruptJsonError, hardenDataDir, writeFileAtomic } from '../cache/storage.js'
import { SecretVault } from '../cache/vault.js'

import { Shelf } from '../local/shelf.js'
import { ShelfOps } from './shelf-ops.js'
import { createSourceRequest } from '../sources/source-request.js'
import { SourceRegistry } from '../sources/sources.js'

import { TtsAudioCache } from '../tts/tts-cache.js'

import { TtsEngineRegistry } from '../tts/tts-engines.js'
import { TtsService } from '../tts/tts.js'
import type { TtsServiceDeps } from '../tts/tts.js'
import { TtsDomain } from '../tts/tts-domain.js'
import type { DirectorLlmClient, DirectorLlmRoute } from '../tts/director/llm-bridge.js'

import type { ValueSource } from '../sources/value-source.js'
import type { DirectorModelCatalog } from '@dsh-novel/shared/wire.js'

/** 生产装配创建部件，直装入口接收现成部件。两边共用具名选项，避免位置参数错位，
 *  也避免一个入口新增了调参项，另一个仍悄悄使用缺省值。缺席的键走装配缺省。 */
export interface ReadingTuning {
  /** 活配置读数面（production 由组合根给）：缺省走 `resolveConfig(undefined)`，直装缝不另造缺省表。 */
  config?: ResolvedConfig
  tocMaxPages?: number // 默认 200
  contentMaxPages?: number // 默认 50
}

export interface ReadingServiceOptions extends ReadingTuning {
  dir: string // novel 根目录（测试注入 mkdtemp）
  /** 创建期取消信号：abort 时中止尚未完成初始化的创建，不留半初始化实例（组合根卸载时触发）。 */
  signal?: AbortSignal
  fetchImpl?: typeof globalThis.fetch
  /** 出站代理（Node 的 fetch 不读系统代理）；null/缺省 = 直连。getter 形态供配置页热改，读值时机归 fetcher。 */
  proxyUrl?: ValueSource<string | null>
  /** 可选语音服务按需读取（宿主 `textToSpeech`）。 */
  tts?: Pick<TtsServiceDeps, 'readService'>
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
  /** 听书服务（`create` 构造；测试可直装）。缺席或 null = 段合成与引擎管理落 503 Unavailable（直装缝的
   *  缺席）；注册表损坏的降级由 `create` 处理，不落到这里（缺席 ≠ 降级）。 */
  tts?: TtsService | null
  /** 章节导演的可选宿主 LLM 活 getter（每次排任务现查；缺席 = 导演不可用）。 */
  directorLlm?: (route: DirectorLlmRoute) => DirectorLlmClient | undefined
  /** 章节导演模型目录（配置页读面）；缺席 = `available: false`。 */
  directorModels?: () => Promise<DirectorModelCatalog>
}

/**
 * 生产快捷方式：数据根经 `enterReadingDir` 取得交接后，从磁盘装配部件再交 from() 总装；
 * 本地书也在装配期持有（联合不变量归 local-lifecycle）。
 */
export async function loadReadingParts(opts: ReadingServiceOptions, storageDir: string): Promise<ReadingServiceParts> {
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
  // 听书域：引擎注册表从数据根加载（`tts-engines.json`，缺文件 = 空表），与合成服务共用同一个出站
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
  const tts = new TtsService({
    cache: new TtsAudioCache(path.join(opts.dir, 'cache', 'tts'), () => live.ttsCacheMaxBytes),
    engines,
    fetcher,
    jsTimeoutMs: () => live.jsTimeoutMs,
    ...opts.tts,
  })
  return {
    fetcher,
    cookieJar,
    registry: await SourceRegistry.load(opts.dir, vault),
    shelf: await Shelf.load(opts.dir),
    cache: new PageCache(opts.dir, () => live.cacheMaxBytes),
    local: await LocalBooks.create(opts.dir, { maxImportBytes: () => live.localImportMaxBytes }),
    storageDir,
    ...tuningOf({ ...opts, config: live }),
    tts,
    ...(opts.directorLlm === undefined ? {} : { directorLlm: opts.directorLlm }),
    ...(opts.directorModels === undefined ? {} : { directorModels: opts.directorModels }),
    ...(opts.proxyUrl === undefined ? {} : { proxyUrl: opts.proxyUrl }),
  }
}

export { ReadingLifecycle } from './lifecycle.js'

/** 装配产物：六个域句柄 + 生命周期闸门 + 需要随运行时收尾的共享资源。 */
export interface ReadingComposition {
  lifecycle: ReadingLifecycle
  sources: SourcesDomain
  shelf: ShelfOps
  local: LocalLifecycle
  reading: ReadingDomain
  search: SearchDomain
  tts: TtsDomain
  fetcher: Fetcher
  webview: WebViewRuntime
  storageDir: string | null
}

/**
 * 组合根注入面：接受已建好的部件直接总装——测试可换内存 registry adapter / 确定性 fetcher。
 * **启动补数不在这里**：本地书 `totalChapters` 补数归 `create` 那一轮（`backfillChapterCounts`）。
 * **只读注入物**：jar 必须是构造方给 fetcher 的同一实例（不一致当场炸）；后台任务面在此接线，
 * 探针与搜索共用同一 fetcher 出口与 timeoutMs。部件总装后即 private，外部只经六个域句柄与生命周期。
 * 配置只有 `config` 一条：给了就每次用时读当前值，没给就按 `resolveConfig(undefined)` 的缺省。
 */
export function assembleReading(parts: ReadingServiceParts): ReadingComposition {
  const live = parts.config ?? resolveConfig(undefined)
  // 装配期先过一遍：组合根直装的非法值要在启动时就炸，不留到第一次搜索才挂起
  requireParallelStep(live.searchParallel)
  // 同一张 jar 要同时服务 HTTP 与脚本面——两处各持一张会让脚本读到的 cookie 与发出去的不是一份。
  if (parts.fetcher.cookieJar !== undefined && parts.fetcher.cookieJar !== parts.cookieJar) {
    throw new Error('fetcher.cookieJar 与 parts.cookieJar 不是同一张表——装配必须显式给同一实例')
  }
  const cookieJar = parts.cookieJar
  const lifecycle = new ReadingLifecycle()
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
  const reading = new ReadingDomain({
    content,
    registry: parts.registry,
    shelf: parts.shelf,
    sourceRequest,
  })
  // 听书派生数据根：直装缝显式给优先，其次配置里的 dataDir；两者都没有 = 纯内存（不写用户目录）。
  const storageDir = parts.storageDir ?? live.dataDir
  const tts = new TtsDomain({
    live,
    shelf: parts.shelf,
    storageDir: storageDir ?? null,
    service: parts.tts ?? null,
    signal: lifecycle.signal,
    getChapterContent: (sourceId, bookKey, chIndex, opts) => reading.chapterContent(sourceId, bookKey, chIndex, opts),
    ...(parts.directorLlm === undefined ? {} : { directorLlm: parts.directorLlm }),
    ...(parts.directorModels === undefined ? {} : { directorModels: parts.directorModels }),
  })
  const sources = new SourcesDomain({
    registry: parts.registry,
    sourceRequest,
    live,
    forgetSourceSession: (key) => parts.fetcher.sourceSession?.forget?.(key),
    signal: lifecycle.signal,
  })
  const local = new LocalLifecycle({
    copies: parts.local ?? null,
    shelf: parts.shelf,
    importMaxBytes: () => live.localImportMaxBytes,
    onBooksRemoved: (removed, remaining) => tts.bookChanges.onBooksRemoved(removed, remaining),
  })
  const shelf = new ShelfOps({
    shelf: parts.shelf,
    registry: parts.registry,
    localBooks: local,
    derived: tts.bookChanges,
  })
  const search = new SearchDomain({
    registry: parts.registry,
    sourceRequest,
    live,
    signal: lifecycle.signal,
  })
  return {
    lifecycle,
    sources,
    shelf,
    local,
    reading,
    search,
    tts,
    fetcher: parts.fetcher,
    webview,
    storageDir: storageDir ?? null,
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

// ── 同目录卸载交接 ───────────────────────────────────────────────────────

/** 模块重载会丢掉模块级 Map。同一 Node 环境只共享在途收尾的 promise，交接结束即删除。 */
const HANDOVERS = Symbol.for('dsh-novel.reading.handovers')
const shared = globalThis as { [HANDOVERS]?: Map<string, Promise<void>> }
const handovers = shared[HANDOVERS] ?? new Map<string, Promise<void>>()
shared[HANDOVERS] = handovers

export function registerDirHandover(key: string | null, done: Promise<void>): void {
  if (key !== null) handovers.set(key, done)
}

export function settleDirHandover(key: string | null, done: Promise<void>): void {
  if (key !== null && handovers.get(key) === done) handovers.delete(key)
}

/** 进入数据根：建目录 → 解析真实路径 → 等同目录上一份交接完成 → 判取消 → 登记本次初始化的占位。
 *  `release` 在初始化彻底收尾（成功 / 失败 / 取消收尾）时调用，同目录后来者才继续读盘。 */
export async function enterReadingDir(
  dir: string,
  signal?: AbortSignal,
): Promise<{ storageDir: string; release: () => void }> {
  // 主动建数据目录：保证存在 + 快速失败（dir 指向文件时 mkdir 抛错——ready 拒绝，入口层零注册）
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  // 目录已存在才能解析真实路径。别名、Windows 大小写变体都用同一把交接键。
  const storageDir = await fs.realpath(dir)
  // 所有等待者会一起醒来。发现空位到登记之间不能再 await，否则会同时接管同一目录。
  for (;;) {
    const pending = handovers.get(storageDir)
    if (pending === undefined) break
    await pending.catch(() => undefined)
  }
  // 尚未碰任何数据文件：此前已取消就直接退出，不读盘也不登记占位。
  signal?.throwIfAborted()
  const init: PromiseWithResolvers<void> = Promise.withResolvers()
  registerDirHandover(storageDir, init.promise)
  let released = false
  return {
    storageDir,
    release: () => {
      if (released) return
      released = true
      init.resolve()
      settleDirHandover(storageDir, init.promise)
    },
  }
}
