import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SourcesDomain } from '../services/reading/sources-domain.js'
import type { ShelfOps } from '../services/reading/shelf-ops.js'
import type { LocalLifecycle } from '../services/local/local-lifecycle.js'
import type { ReadingDomain } from '../services/reading/reading-domain.js'
import type { SearchDomain } from '../services/reading/search-domain.js'
import type { TtsDomain } from '../services/tts/tts-domain.js'
import { DEFAULT_EXPORT_DELAY_MS } from '../services/reading/export.js'
import { formatByteLimit } from '../services/cache/size.js'
import { readValue, type ValueSource } from '../services/sources/value-source.js'
import { ApiError, fenceAllowlist, fenceDenialOf, readCappedBody, readJsonBody, writeError, writeOk } from './wire.js'
import type { FenceDenial } from './wire.js'
import { BodyShapeError, NOVEL_API_PREFIX, PARAMS } from '@dsh-novel/shared/wire.js'
import { readBodies } from '@dsh-novel/shared/body-readers.js'
import type {
  AiSearchReceipt,
  BatchRemoved,
  BatchUpdated,
  EnabledReceipt,
  ExploreSnapshot,
  HealthReport,
  JobEnvelope,
  JobState,
  RemoveReceipt,
  SearchJobSnapshot,
  SourceProbeReply,
  TtsDramaExportView,
} from '@dsh-novel/shared/wire.js'
import {
  authRoute,
  decodeSegKey,
  methodMismatchError,
  paramOf,
  pipeBinary,
  requireQuery,
  requireSourceUrl,
  shelfPut,
  ttsModeOf,
  unknownRoute,
} from './handlers-utils.js'
import { matchRoute } from './routes.js'
import type { ParamRouteName, RouteName } from './routes.js'

/** 断连闸（阅读、导出与 TTS 长请求共用）：客户端走了就取消并放弃写响应（否则 `WriteAfterEnd`），
 *  断连那发不算错误——没有读者，错误信封也无处可写。 */
async function withDisconnectAbort<T>(
  res: ServerResponse,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const ctrl = new AbortController()
  const gone = (): void => ctrl.abort()
  res.on('close', gone)
  if (res.destroyed) ctrl.abort()
  try {
    const value = await run(ctrl.signal)
    return ctrl.signal.aborted ? undefined : value
  } catch (e) {
    if (ctrl.signal.aborted) return undefined
    throw e
  } finally {
    res.off('close', gone)
  }
}

/** HTTP 读者和导出可共用同一发目录。断开时每个读者都要让出自己的等待位置。 */
async function writeReading(res: ServerResponse, read: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const result = await withDisconnectAbort(res, read)
  if (result !== undefined) writeOk(res, result)
}

/** SSE 响应头单点（搜索与发现两条流共用）；`x-accel-buffering` 的「攒帧 = 整批迟到」对两条流同等成立。 */
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
}

/** 作业观察流机械（搜索与发现共用）：写头 → 变化补帧 → 终态自动退订关流 → 断连退订。
 *  取哪份快照、到没到终态交给 `frame`（游标等副作用留调用方）；两条纪律各写一遍就会漏改，表现为连接不放。
 */
function openJobStream<Job>(
  res: ServerResponse,
  subscribe: (notify: () => void) => () => void,
  frame: () => JobEnvelope<Job> & { done: boolean },
): void {
  res.writeHead(200, SSE_HEADERS)
  let closed = false
  const isClosed = (): boolean => closed
  let off: (() => void) | null = null
  const cleanup = (): void => {
    if (isClosed()) return
    closed = true
    off?.()
    res.off('close', cleanup)
  }
  const pump = (): void => {
    if (isClosed() || res.writableEnded || res.destroyed) return
    const f = frame()
    res.write(`data: ${JSON.stringify({ job: f.job } satisfies JobEnvelope<Job>)}\n\n`)
    if (f.done) {
      cleanup()
      res.end()
    }
  }
  off = subscribe(pump)
  if (isClosed()) {
    off()
    return
  }
  res.on('close', cleanup) // 关页/断连即退订：不给死连接攒帧，也不让监听器长驻持有者
  pump() // 首帧（可能是 `{job:null}`：还没提交过，流继续等）
}

/** 路由级可调参数。本地书面归门面，此处只剩传输关注点。`exportDelayMs` 收 getter：热改后下一次导出生效，
 *  但一次导出只读一次——中途换节奏会让同一份文件前后快慢不一。 */
export interface ApiHandlerOptions {
  exportDelayMs?: ValueSource<number>
  /** 同源 fence 的本机名单追加项（`apiAllowHosts`）：启动期读一次就定，不做热更——运行中让掉一个名字的口子更危险。 */
  allowHosts?: readonly string[]
}

/** 403 回显 Host 的长度上限：拒绝理由给别人看，不该被一个超长头撑成整屏。 */
const HOST_ECHO_MAX = 120

/** 403 要可行动：说清是网络位置还是 Host 不对（判据住 `api/wire.ts` 的 `fenceDenialOf`，这里只翻措辞）。 */
function fenceDenialMessage(denial: FenceDenial, host: string | undefined): string {
  if (denial === 'remote') return '非受信来源：请求不是从本机 loopback 发来的'
  if (denial === 'host') {
    const shown =
      host === undefined ? '(缺失)' : host.length > HOST_ECHO_MAX ? `${host.slice(0, HOST_ECHO_MAX)}…` : host
    return (
      `非受信来源：Host「${shown}」不在本机名单（localhost / 127.0.0.1 / [::1]）里。` +
      '用自定义域名打开宿主面板时，把那个域名加进配置 apiAllowHosts 并重启插件'
    )
  }
  return '非受信来源：Origin / Referer 与本服务不同源'
}

/** HTTP 面只按需接收所用域模块的窄接口；服务生命周期不归传输层。 */
export interface ApiService {
  sources: Pick<
    SourcesDomain,
    | 'list'
    | 'startImportJob'
    | 'jobStatus'
    | 'cancelJob'
    | 'startBatchProbeJob'
    | 'setEnabledMany'
    | 'setAiSearchMany'
    | 'removeSources'
    | 'probe'
    | 'setEnabled'
    | 'setAiSearch'
    | 'setCapabilities'
    | 'removeSource'
    | 'saveAuth'
    | 'saveLoginInfo'
    | 'runLoginAction'
    | 'login'
    | 'importSource'
  >
  shelf: Pick<ShelfOps, 'list' | 'add' | 'patch' | 'saveProgress' | 'saveListen' | 'removeBooks' | 'removeBook'>
  local: Pick<
    LocalLifecycle,
    | 'localImportMaxBytes'
    | 'importBook'
    | 'removeLocalBook'
    | 'getOriginal'
    | 'getSupplement'
    | 'getResource'
    | 'getImportWarnings'
  >
  reading: Pick<ReadingDomain, 'detail' | 'toc' | 'navigation' | 'chapterContent' | 'exportRange'>
  search: Pick<
    SearchDomain,
    | 'search'
    | 'plan'
    | 'startJob'
    | 'cancelJob'
    | 'snapshot'
    | 'subscribe'
    | 'exploreSources'
    | 'startExplore'
    | 'loadMoreExplore'
    | 'exploreSnapshot'
    | 'cancelExplore'
    | 'subscribeExplore'
  >
  tts: Pick<TtsDomain, 'speech' | 'synthesize' | 'books' | 'drama' | 'dramaCancel' | 'directorModels'>
}

/** `/novel-api` 前缀路由的内部分发；纯构造器，不依赖 Cordis（测试用真 http.Server 承载）。 */
export function createApiHandler(service: ApiService, opts: ApiHandlerOptions = {}) {
  // 名单静态配置：构造期归一一次，逐请求查表（`fenceDenialOf` 仍是唯一判据）
  const allowHosts = fenceAllowlist(opts.allowHosts)
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const denial = fenceDenialOf(req, { allowHosts })
      if (denial !== null) {
        throw new ApiError(fenceDenialMessage(denial, req.headers.host), 403, 'Forbidden')
      }
      const url = new URL(req.url ?? '/', 'http://dsh.internal')
      if (!url.pathname.startsWith(NOVEL_API_PREFIX)) {
        throw new ApiError(url.pathname, 404, 'NotFound')
      }
      const rest = url.pathname.slice(NOVEL_API_PREFIX.length) || '/'
      const segs = rest.split('/').filter(Boolean)
      await route(service, opts, req.method ?? 'GET', segs, url, req, res)
    } catch (e) {
      // body 形状判据住 wire 契约，落状态码是传输关注点——在这里翻一次，不在每个读口写 try/catch
      writeError(res, e instanceof BodyShapeError ? new ApiError(e.message, 400, 'BadRequest') : e)
    }
  }
}

/** handler 入参：`params` 是 `:` 段原值（百分号未解码），解码归各 handler。 */
type HandlerCtx = {
  service: ApiService
  opts: ApiHandlerOptions
  url: URL
  req: IncomingMessage
  res: ServerResponse
  params: readonly string[]
}

/** 静态路由的穷尽分发表：漏接/多接 tsc 红；传输机械已下沉（`pipeBinary` / `openJobStream`），
 *  臂体只留分流与错误落点。臂体可回 Promise，分派点一律 await。 */
const HANDLERS: { [K in RouteName]: (ctx: HandlerCtx) => void | Promise<void> } = {
  health: ({ res }) => {
    writeOk(res, { name: 'dsh-novel', apiVersion: 1 } satisfies HealthReport)
  },
  sources: ({ res, service }) => {
    // 导入只走 sources/import 后台任务，本路由是 GET 列表（错方法由匹配器落 405）
    writeOk(res, service.sources.list())
  },
  sourcesImport: async ({ req, res, service }) => {
    // 全本多源导出是大包：读体上限必须显式放宽，缺省值会把最大的包拒在门外
    const body = await readJsonBody(req, 32 * 1024 * 1024)
    writeOk(res, service.sources.startImportJob(readBodies.import(body).files))
  },
  sourcesJobStatus: ({ res, service }) => {
    // 任务结束后结果保留到下一个任务开始——关设置/刷新页面后重挂载即可恢复展示
    writeOk(res, { job: service.sources.jobStatus() } satisfies JobEnvelope<JobState>)
  },
  sourcesJobCancel: async ({ req, res, service }) =>
    writeOk(res, service.sources.cancelJob(readBodies.jobCancel(await readJsonBody(req)).jobId)),
  sourcesBatchProbe: async ({ req, res, service }) => {
    const body = await readJsonBody(req)
    writeOk(res, service.sources.startBatchProbeJob(readBodies.ids(body)))
  },
  sourcesBatchEnabled: async ({ req, res, service }) => {
    const body = await readJsonBody(req)
    const { ids, enabled } = readBodies.batchEnabled(body)
    // 未知 id 静默跳过、重复 id 幂等；一次 edit 一次合并落盘——配方知识归门面动词
    const updated = await service.sources.setEnabledMany(ids, enabled)
    writeOk(res, { updated } satisfies BatchUpdated)
  },
  sourcesBatchAiSearch: async ({ req, res, service }) => {
    const body = await readJsonBody(req)
    const { ids, aiSearch } = readBodies.batchAiSearch(body)
    const updated = await service.sources.setAiSearchMany(ids, aiSearch)
    writeOk(res, { updated } satisfies BatchUpdated)
  },
  sourcesBatchDelete: async ({ req, res, service }) => {
    // 批量删除：门面动词（一次 edit 合并落盘），替代逐删逐写的 N 次全量重写
    const body = await readJsonBody(req)
    const removed = await service.sources.removeSources(readBodies.ids(body))
    writeOk(res, { removed } satisfies BatchRemoved)
  },
  search: async ({ url, res, service }) => {
    // 「关键词去空白后非空」两条入口同一把尺：body 侧 `readBodies.searchJob`，query 侧 `requireQuery`（措辞唯一家）。
    const keyword = requireQuery(url, PARAMS.keyword)
    const ids = url.searchParams.get(PARAMS.sourceIds)?.split(',').filter(Boolean)
    writeOk(res, await service.search.search(keyword, ids === undefined ? undefined : { sourceIds: ids }))
  },
  // ── reading 面（query 驱动， GET）────────────────────────────────────
  searchPlan: ({ res, service }) => {
    // 搜索参与计划：参与集唯一主人在服务端——客户端分批/进度按此走
    writeOk(res, service.search.plan())
  },
  searchJob: async ({ req, res, service }) => {
    // 提交即由 Node 半跑完并持有整轮结果——浏览器半只负责看，切界面不再作废在途搜索
    const body = await readJsonBody(req)
    const { keyword, sourceIds } = readBodies.searchJob(body)
    writeOk(res, service.search.startJob(keyword, sourceIds === undefined ? undefined : { sourceIds }))
  },
  searchJobCancel: async ({ req, res, service }) =>
    writeOk(res, service.search.cancelJob(readBodies.jobCancel(await readJsonBody(req)).jobId)),
  searchJobStream: ({ url, res, service }) => {
    // SSE 加速器：首帧 = 带 `since` 的基线快照，此后每次状态变化补一帧，终态关流；断线重连带已收到的游标重起。
    // 推送不 replay、显式 query 才是真相（since 语义与兜底由 dispatch-reading 测试钉住），客户端合并代码只有一份。
    const raw = Number(url.searchParams.get(PARAMS.since) ?? '0')
    let cursor = Number.isInteger(raw) && raw > 0 ? raw : 0 // 游标只在这一面推进（frame 闭包私有状态；机械不认识）
    let seenId: string | null = null
    openJobStream<SearchJobSnapshot>(
      res,
      (notify) => service.search.subscribe(notify),
      () => {
        let job = service.search.snapshot(cursor)
        if (job !== null && seenId !== null && job.id !== seenId) {
          cursor = 0
          job = service.search.snapshot(0)
        }
        if (job !== null) {
          seenId = job.id
          cursor = job.next
        }
        return { job, done: job !== null && job.phase !== 'running' }
      },
    )
  },
  searchJobStatus: ({ url, res, service }) => {
    const since = Number(url.searchParams.get(PARAMS.since) ?? '0')
    writeOk(res, {
      job: service.search.snapshot(Number.isInteger(since) && since > 0 ? since : 0),
    } satisfies JobEnvelope<SearchJobSnapshot>)
  },
  // ── 书城发现面（按源列出的分类入口：清单 / 分类书单）──────────────────
  exploreKinds: ({ res, service }) => {
    // 清单本地派生（`deriveExploreSources`），零网络请求；只出标题、不出入口地址（两方言地址语义不同，不外泄到跨半契约）
    writeOk(res, service.search.exploreSources())
  },
  exploreList: async ({ req, res, service }) => {
    // 分类轮次复用搜索的「提交 + 快照 + SSE」读面（先点名一个源、逛它自己的分类）；缺 body 字段 = 400，源不存在由门面抛错
    const body = await readJsonBody(req)
    const { sourceId, kind } = readBodies.exploreList(body)
    writeOk(res, service.search.startExplore(sourceId, kind))
  },
  exploreListMore: async ({ req, res, service }) => {
    // 续页带 `{jobId}` 指明续哪一轮（缺席 = 旧调用方续当前轮）；没得发（含换轮后的迟到续页）回 409
    const r = service.search.loadMoreExplore(readBodies.exploreMore(await readJsonBody(req)).jobId)
    if (r === null) throw new ApiError('没有更多了', 409, 'Conflict')
    writeOk(res, r)
  },
  exploreListStatus: ({ res, service }) => {
    // 全量快照（跨页累积住服务端，整帧替换才读得出「这一轮到此刻」）
    writeOk(res, { job: service.search.exploreSnapshot() } satisfies JobEnvelope<ExploreSnapshot>)
  },
  exploreListStream: ({ res, service }) => {
    // 与 search 流同形：每帧同一份快照，终态关流；但发现面整帧替换、不认帧的 id，search 面才按 id 验身份。
    openJobStream<ExploreSnapshot>(
      res,
      (notify) => service.search.subscribeExplore(notify),
      () => {
        const job = service.search.exploreSnapshot()
        return { job, done: job !== null && job.phase !== 'running' }
      },
    )
  },
  exploreListCancel: async ({ req, res, service }) => {
    const { jobId, batch } = readBodies.exploreCancel(await readJsonBody(req)) // 只停这批：重试沿用同轮 id，旧停止不落到新批
    writeOk(res, service.search.cancelExplore(jobId, batch))
  },
  book: async ({ url, res, service }) => {
    const { sourceId, url: bookUrl } = requireSourceUrl(url)
    writeOk(res, await service.reading.detail(sourceId, bookUrl))
  },
  toc: async ({ url, res, service }) => {
    const { sourceId, url: bookUrl } = requireSourceUrl(url)
    // 本地书分流归书内容读面：__local__ 不查注册表，路由层零 LOCAL 知识
    await writeReading(res, (signal) =>
      service.reading.toc(sourceId, bookUrl, { refresh: url.searchParams.get(PARAMS.refresh) === '1', signal }),
    )
  },
  navigation: async ({ url, res, service }) => {
    const { sourceId, url: bookUrl } = requireSourceUrl(url)
    // 目录树读面：chapters 线性 + items 展示树（EPUB 原生目录；其他书由 toc 派生平面导航）
    await writeReading(res, (signal) =>
      service.reading.navigation(sourceId, bookUrl, { refresh: url.searchParams.get(PARAMS.refresh) === '1', signal }),
    )
  },
  chapter: async ({ url, res, service }) => {
    const { sourceId, url: bookUrl } = requireSourceUrl(url)
    const indexRaw = url.searchParams.get(PARAMS.index)
    if (indexRaw === null || !/^\d+$/.test(indexRaw)) {
      throw new ApiError(`缺或非法 query 参数 ${PARAMS.index}（需非负整数）`, 400, 'BadRequest')
    }
    // 正文一律是 ChapterContent（文字支 / 图文支由来源与服务层决定，单一形态、不设形态协商）
    await writeReading(res, (signal) =>
      service.reading.chapterContent(sourceId, bookUrl, Number(indexRaw), {
        signal,
        refresh: url.searchParams.get(PARAMS.refresh) === '1',
      }),
    )
  },
  // ── shelf 面 ────────────────────────────────────────────────────────
  shelf: ({ res, service }) => {
    writeOk(res, service.shelf.list())
  },
  shelfBatchDelete: async ({ req, res, service }) => {
    // 书架批量删除：一趟删一批；本地书副本 invariant 归门面 `removeBooks`，路由只做 body 校验与信封。
    const body = await readJsonBody(req)
    writeOk(res, await service.shelf.removeBooks(readBodies.keys(body)))
  },
  // ── 章节范围导出（流式，from/to 缺席 = 全本）──────────────────────────
  exportBook: async ({ opts, res, service, url }) => {
    const { sourceId, url: bookUrl } = requireSourceUrl(url)
    const title = url.searchParams.get(PARAMS.title)?.trim() || '未命名'
    // 范围参数（1 基含端）：非整数 = 400（先于目录抓取，快速失败）；缺席原样交门面，由它套「全本」缺省
    const parseEdge = (name: string): number | null => {
      const raw = url.searchParams.get(name)
      if (raw === null || raw.trim() === '') return null
      const n = Number(raw)
      if (!Number.isInteger(n)) throw new ApiError(`缺或非法 query 参数 ${name}（需整数）`, 400, 'BadRequest')
      return n
    }
    // 节流值一次导出只读一次（配置页热改只管下一次）：换节奏会让同一份文件前后快慢不一
    const from = parseEdge(PARAMS.from)
    const to = parseEdge(PARAMS.to)
    const delayMs = opts.exportDelayMs === undefined ? DEFAULT_EXPORT_DELAY_MS : readValue(opts.exportDelayMs)
    await withDisconnectAbort(res, async (signal) => {
      // 区间判据与「目录为空」归门面 `exportRange`；本层只翻 outcome 并做传输机械（toc 失败也在写头前抛，走 502 信封）。
      const out = await service.reading.exportRange(sourceId, bookUrl, from, to, { title, delayMs, signal })
      const resGone = (): boolean => signal.aborted || res.writableEnded || res.destroyed
      if (resGone()) return
      if (out.kind === 'empty-toc') {
        throw new ApiError('目录为空，无内容可导出', 422, 'EmptyToc')
      }
      if (out.kind === 'no-text-layer') {
        throw new ApiError('所选 PDF 页没有文字层，无法导出 TXT', 422, 'NoTextLayer')
      }
      if (out.kind === 'bad-range') {
        throw new ApiError(`导出范围非法：from(${out.from}) > to(${out.to})`, 422, 'BadRange')
      }
      const { plan } = out
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(title)}.txt`,
        'x-novel-total-chapters': String(plan.totalInRange), // 本次范围章数（非全书章数）
        'x-novel-range': `${plan.from}-${plan.to}`,
      })
      try {
        for await (const chunk of plan.stream) {
          if (resGone()) break
          if (!res.write(chunk)) {
            // 背压：等 drain 时同步监听 close / error，避免对端断连时 drain 永不触发导致流挂死
            if (resGone()) break
            await new Promise<void>((r) => {
              const done = (): void => {
                res.off('drain', done)
                res.off('close', done)
                res.off('error', done)
                r()
              }
              res.once('drain', done)
              res.once('close', done)
              res.once('error', done)
              if (resGone()) done()
            })
          }
        }
      } catch (e) {
        // 200 头已发：不能再走 writeError（二次 writeHead → ERR_HTTP_HEADERS_SENT），就地补中断标记
        if (!res.headersSent) throw e
        try {
          if (!resGone()) {
            res.write(`\n[导出中断：${e instanceof Error ? e.message : String(e)}]\n`)
          }
        } catch {
          /* socket 已死，放弃补写 */
        }
      }
      if (!resGone()) res.end()
    })
  },
  // ── 本地书 ──────────────────────────────────────────────────────────
  local: async ({ res, service, url }) => {
    // id 在 query（测试钉死），不是路径段——路径段里出现 'id' 不匹配任何表项
    const id = requireQuery(url, PARAMS.id)
    writeOk(res, await service.local.removeLocalBook(id))
  },
  localImport: async ({ req, res, service, url }) => {
    const name = requireQuery(url, PARAMS.name)
    const max = service.local.localImportMaxBytes
    // 流读与上限归 `readCappedBody`；超限是配置边界，报错要点名可调项。
    const bytes = await readCappedBody(
      req,
      max,
      (m) => `文件超过 ${formatByteLimit(m)} 上限：可在插件设置的「本地文件导入上限」（localImportMaxBytes）调大`,
    )
    // 格式分流、发布与自动上架由门面负责，回执使用 wire 的 LocalImportResponse。
    writeOk(res, await service.local.importBook(bytes, name))
  },
  localOriginal: async ({ res, service, url }) => {
    const id = requireQuery(url, PARAMS.id)
    if (url.searchParams.has(PARAMS.from) || url.searchParams.has(PARAMS.to)) {
      throw new ApiError('原文件仅支持整本下载', 400, 'BadRequest')
    }
    const original = await service.local.getOriginal(id)
    pipeBinary(res, original, '本地书原文件')
  },
  localDocument: async ({ res, service, url }) => {
    const id = requireQuery(url, PARAMS.id)
    const documentId = requireQuery(url, PARAMS.documentId)
    writeOk(res, await service.local.getSupplement(id, documentId))
  },
  localResource: async ({ res, service, url }) => {
    const id = requireQuery(url, PARAMS.id)
    const resourceId = requireQuery(url, PARAMS.resourceId)
    // 资源读口只认不透明 ID（查资源表 → 打开文件）：查不到/文件不在都在**发头之前**抛（404）
    await withDisconnectAbort(res, async (signal) => {
      const resource = await service.local.getResource(id, resourceId, signal)
      if (signal.aborted) resource.stream.destroy()
      else pipeBinary(res, resource, `本地资源（${resourceId}）`)
    })
  },
  localWarnings: async ({ res, service, url }) => {
    // 导入说明按需查看（不随每次取章重复携带）
    const id = requireQuery(url, PARAMS.id)
    writeOk(res, await service.local.getImportWarnings(id))
  },
  // ── 听书面（引擎源 / 段合成 / 音频读口 / 引擎订阅）──────────────────────
  ttsSources: async ({ res, service }) => {
    // 引擎源清单 + 宿主服务健康；展示名只属于订阅数据，「为什么不在」由 hostSpeech 回答。
    writeOk(res, await service.tts.speech.sourcesView())
  },
  ttsPlan: async ({ url, res, service }) => {
    // 章计划：query 形状是本层传输关注点；计划生成与档位钳位归门面 `ttsPlanChapter`。
    const bookKey = requireQuery(url, PARAMS.bookKey)
    const chapterRaw = url.searchParams.get(PARAMS.chapter)
    if (chapterRaw === null || !/^\d+$/.test(chapterRaw)) {
      throw new ApiError(`缺或非法 query 参数 ${PARAMS.chapter}（需非负整数）`, 400, 'BadRequest')
    }
    const engineId = requireQuery(url, PARAMS.engine)
    const voice = url.searchParams.get(PARAMS.voice)?.trim() || undefined
    const mode = ttsModeOf(url.searchParams.get(PARAMS.mode))
    writeOk(
      res,
      await service.tts.books.planChapter({
        bookKey,
        chapterIndex: Number(chapterRaw),
        engineId,
        ...(voice === undefined ? {} : { voice }),
        ...(mode === undefined ? {} : { mode }),
      }),
    )
  },
  ttsCastGet: async ({ url, res, service }) => {
    // 选角视图：bookKey/engine 是 query；图谱读不依赖合成服务（直装缝没挂 tts 也能看）。
    const bookKey = requireQuery(url, PARAMS.bookKey)
    const engineId = requireQuery(url, PARAMS.engine)
    writeOk(
      res,
      await service.tts.books.bookCast({ bookKey, engineId, lite: url.searchParams.get(PARAMS.lite) === '1' }),
    )
  },
  ttsCastPut: async ({ req, res, service }) => {
    // 写口：旁白音色 / 模式 / 单条音色锁；写完回最新视图（graphRevision 已递增）。
    const body = await readJsonBody(req)
    writeOk(res, await service.tts.books.saveCast(readBodies.ttsCastPut(body)))
  },
  ttsCastConstraint: async ({ req, res, service }) => {
    // 纠错账：add / remove 各一条；写后整本计划失效（下一次 /tts/plan 重放约束）。
    const body = await readJsonBody(req)
    writeOk(res, await service.tts.books.saveCastConstraint(readBodies.ttsCastConstraint(body)))
  },
  ttsCastOrganize: async ({ req, res, service }) => {
    const body = await readJsonBody(req)
    const p = readBodies.ttsCastOrganize(body)
    const result = await withDisconnectAbort(res, (signal) => service.tts.books.organizeCast(p, { signal }))
    if (result === undefined) return
    writeOk(res, result)
  },
  ttsSynthesize: async ({ req, res, service }) => {
    // 段合成：回执带缓存键（字节另走 ttsAudio）；失败经 classify 落 400/502/503，不泄漏堆栈
    const body = await readJsonBody(req)
    const p = readBodies.ttsSynthesize(body)
    // 断连即取消（跳段/停止/关页都不该让上游念完计费）；监听挂上后立刻补查已断连——读 body 期间可能已走（同 `pipeBinary`）。
    const receipt = await withDisconnectAbort(res, (signal) => service.tts.synthesize(p, { signal }))
    if (receipt === undefined) return
    writeOk(res, receipt)
  },
  ttsEngines: ({ res, service }) => {
    // 引擎订阅清单（公共投影已剥凭据）——导出 JSON 由 client 用这份数据自组，没有后端导出路由
    writeOk(res, service.tts.speech.listEngines())
  },
  ttsEnginesImport: async ({ req, res, service }) => {
    // 两条来路恰一（形状判据住 readBodies）；URL 支经门面同一个出站 fetcher 拉取
    const want = readBodies.ttsEnginesImport(await readJsonBody(req))
    writeOk(
      res,
      'json' in want
        ? await service.tts.speech.importEngines(want.json)
        : await service.tts.speech.importEnginesFromUrl(want.url),
    )
  },
  ttsDirectorModels: async ({ res, service }) => {
    // 配置页下拉的读面：服务缺席也回合法目录（available:false），不当 404/空数组糊过去
    writeOk(res, await service.tts.directorModels())
  },
  ttsAudio: async ({ res, service, url }) => {
    const key = requireQuery(url, PARAMS.key)
    // 未知/非法 key 在**发头之前**落 404（不是空音频，也不是二进制头）
    const audio = await service.tts.speech.openAudio(key)
    if (audio === null) throw new ApiError('音频不存在或已过期', 404, 'NotFound')
    pipeBinary(res, audio, `合成音频（${key}）`)
  },
  ttsDramaExport: async ({ req, res, service }) => {
    // 整章导出是后台任务：本臂只交启动快照，进度走 ttsDramaExportStatus / 取消走 ttsDramaExportCancel。
    const body = await readJsonBody(req)
    writeOk(res, await service.tts.books.dramaStart(readBodies.ttsDramaExport(body)))
  },
  ttsDramaExportStatus: ({ res, service }) => {
    // 任务信封与搜索/发现同形：`{ job: view | null }`；null = 从未提交过，不是「失败」。
    writeOk(res, { job: service.tts.drama.status() } satisfies JobEnvelope<TtsDramaExportView>)
  },
  ttsDramaExportCancel: async ({ req, res, service }) => {
    const { jobId } = readBodies.dramaExportCancel(await readJsonBody(req)) // 带 jobId 只停那一份；缺席 = 旧调用方停当前那份
    writeOk(res, service.tts.dramaCancel(jobId))
  },
  ttsDramaExportAudio: async ({ res, service, url }) => {
    const key = requireQuery(url, PARAMS.key)
    // 未知/过期键在发头前 404；完成品是附件下载，不套 `<audio>` 的缓存头。
    const audio = await service.tts.drama.read(key)
    if (audio === null) throw new ApiError('导出音频不存在或已过期', 404, 'NotFound')
    pipeBinary(res, audio, `整章导出音频（${key}）`)
  },
}

/** 10 条参数路由的穷尽分发表（键集由 `ParamRouteName` 逼）：`params` 里是 `:` 段的原值。 */
const PARAM_HANDLERS: { [K in ParamRouteName]: (ctx: HandlerCtx) => void | Promise<void> } = {
  sourceProbe: async ({ res, service, params }) => {
    // 门面交 outcome（wire 读数 + 已写回的 status）：HTTP 面把落定状态一并透出，
    // 客户端不再从 verdict 推第二遍（ADR-0146 的状态机唯一写口）。
    const outcome = await service.sources.probe(paramOf(params))
    writeOk(res, { ...outcome.result, status: outcome.status } satisfies SourceProbeReply)
  },
  sourceEnabled: async ({ req, res, service, params }) => {
    // 单源启停：停用 = 不参与聚合搜索，试跑/验证不受影响
    const body = await readJsonBody(req)
    const enabled = readBodies.enabled(body)
    // 未知 id 由门面抛 SourceNotFoundError，经 classify 投影成 404；路由不自带第二份判据。
    await service.sources.setEnabled(paramOf(params), enabled)
    writeOk(res, { enabled } satisfies EnabledReceipt)
  },
  sourceAiSearch: async ({ req, res, service, params }) => {
    // 单源 AI 搜索标记：只影响 AI 工具面的参与集（界面搜索仍看启停）
    const body = await readJsonBody(req)
    const aiSearch = readBodies.aiSearch(body)
    await service.sources.setAiSearch(paramOf(params), aiSearch)
    writeOk(res, { aiSearch } satisfies AiSearchReceipt)
  },
  sourceAuth: async ({ req, res, service, params }) => {
    await authRoute(service.sources, paramOf(params), req, res)
  },
  sourceCapabilities: async ({ req, res, service, params }) => {
    // 授权位只走这一条写口（普通编辑/导入带不动）：body 只收 net/cookie/webview，回执是改完的整表
    const body = await readJsonBody(req)
    writeOk(res, await service.sources.setCapabilities(paramOf(params), readBodies.sourceCapabilities(body)))
  },
  sourceDelete: async ({ res, service, params }) => {
    const removed = await service.sources.removeSource(paramOf(params))
    writeOk(res, { removed } satisfies RemoveReceipt)
  },
  shelfPut: async ({ req, res, service, params }) => {
    await shelfPut(service.shelf, decodeSegKey(paramOf(params)), req, res)
  },
  shelfDelete: async ({ res, service, params }) => {
    // 本地书连带删文件（防孤儿 invariant）归门面 removeBook——路由只剩键解码与信封
    writeOk(res, await service.shelf.removeBook(decodeSegKey(paramOf(params))))
  },
  ttsEnginePut: async ({ req, res, service, params }) => {
    // 引擎 id 含 `:`：构造器编码成段，这里解码（非法百分号 → 400，不归 500）
    const id = decodeSegKey(paramOf(params))
    const input = readBodies.ttsEnginePut(await readJsonBody(req))
    writeOk(res, await service.tts.speech.putEngine(id, input))
  },
  ttsEngineDelete: async ({ res, service, params }) => {
    const id = decodeSegKey(paramOf(params))
    writeOk(res, await service.tts.speech.removeEngine(id))
  },
}

/** 匹配 → 查表：问匹配器（`routes.ts`）、查分发表、调 handler；405/404 信封落点也在这里。 */
async function route(
  service: ApiService,
  opts: ApiHandlerOptions,
  method: string,
  segs: string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const matched = matchRoute(method, segs)
  if (matched === null) throw unknownRoute(method, segs)
  if (matched.kind === 'method-mismatch')
    throw methodMismatchError(method, matched.expectedMethod, matched.pathForMessage)
  const handler = matched.kind === 'hit' ? HANDLERS[matched.route] : PARAM_HANDLERS[matched.route]
  await handler({ service, opts, url, req, res, params: matched.params })
}

/** 错误 → HTTP 投影全在分类表（两分法见 api/wire）：domain 走 classify + STATUS_OF，路由自检走 ApiError；
 *  本文件不 inline writeJson 硬编状态码。 */

/**
 * 三处「像业务判据」的归属是定过的，别当违规清理：
 * ① shelfPut / authRoute 按 body 形状分派动词：分派是传输关注点；值域与存在性全在门面（`ADR-0019` / `ADR-0036`）。
 * ② 导出区间裁剪与 422 判据归门面 `exportRange`（`ADR-0052`）；本层只留参数形态校验与流式机械。
 * ③ 流式面（导出 / 两条观察流）自己写响应头：不套 JSON 信封，是信封的两个有意豁免者。
 */
