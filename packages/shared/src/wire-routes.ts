/** 路由、段字面量、参数操作与 query 构造器：写路由的 body 形状住 `wire-bodies.ts`。 */
import type { TtsMode } from './wire-values.js'

// ── 路由（单一字面量来源）───────────────────────────────────────────────

/** /novel-api 前缀（双半代码级契约，一字不差） */
export const NOVEL_API_PREFIX = '/novel-api'

/** 路由段字面量：dispatch 的段匹配只准从这里取（client 不消费） */
export const SEG = {
  sources: 'sources',
  import: 'import',
  jobStatus: 'job-status',
  batchProbe: 'batch-probe',
  batchEnabled: 'batch-enabled',
  /** AI 搜索属主的批量写口（与启停批量分开：两件事各有自己的 body 字段与回执） */
  batchAiSearch: 'batch-ai-search',
  batchDelete: 'batch-delete',
  probe: 'probe',
  auth: 'auth',
  /** 能力授权的独立写口（不混进编辑/导入：一次导入不该把私网/WebView 权限一起覆写） */
  capabilities: 'capabilities',
  enabled: 'enabled',
  aiSearch: 'ai-search',
  search: 'search',
  plan: 'plan',
  cast: 'cast',
  constraint: 'constraint',
  organize: 'organize',
  job: 'job',
  jobCancel: 'job-cancel',
  jobStream: 'job-stream',
  /** 发现面（各源声明的分类入口，两方言都认）：按源的入口清单 / 分类书单 / 分类轮次的任务读面 */
  explore: 'explore',
  kinds: 'kinds',
  list: 'list',
  /** 续页端：`explore/list` 已是「提交新一轮」的写口，续页要有自己的一段，同形即歧义。 */
  more: 'more',
  book: 'book',
  toc: 'toc',
  chapter: 'chapter',
  /** 目录导航读面（`chapters` 线性 + `items` 展示树）——与 toc 分开：toc 的响应形状原地不动、不受这一端影响 */
  navigation: 'navigation',
  shelf: 'shelf',
  export: 'export',
  local: 'local',
  /** 本地书读口都带 `id=bookKey`。原件与阅读器可内嵌的资源分开。 */
  original: 'original',
  document: 'document',
  resource: 'resource',
  warnings: 'warnings',
  /** 听书面：源清单 / 段合成 / 引擎订阅（导入与按 id 的写口）/ 音频读口 */
  tts: 'tts',
  synthesize: 'synthesize',
  engines: 'engines',
  /** 章节导演的模型目录读面（配置页下拉用）：只读宿主 llm 的可选服务商与模型。 */
  director: 'director',
  models: 'models',
  audio: 'audio',
  /** 整章有声剧导出：启动 / 状态 / 取消 / 下载四段；取消与下载是 `drama-export` 的子段。 */
  dramaExport: 'drama-export',
  cancel: 'cancel',
} as const

/** HTTP 方法：路由身份的第二条腿。与 path 同源，别再散到 dispatch 与客户端调用点两处。 */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'
/** 写方法：写口只接受这三种；GET 只能走 apiGet / SSE，类型面直接挡住。 */
export type WriteMethod = Exclude<HttpMethod, 'GET'>

/** 路由身份：方法与路径绑成一个目标；写口只收这一份，不再让调用方分别传 method 与 path。路径/参数匹配归
 *  `routes.ts`，405 归 `dispatch.ts`。 */
export interface RouteTarget<M extends HttpMethod = HttpMethod> {
  method: M
  path: string
}
/** 双形态路由：`path` 是 `segs` 的 join 投影，api 匹配器收请求切出的段后拿 `path` 等值比对；表里的 `segs` 不进匹配
 *  （只做结构自洽校验）。method 用字面量泛型保留，tsc 能挡住「把 GET 交给 apiSend」。 */
export interface Route<M extends HttpMethod = HttpMethod> extends RouteTarget<M> {
  segs: string[]
}
export function route<M extends HttpMethod>(method: M, ...segs: string[]): Route<M> {
  return { method, path: segs.join('/'), segs }
}

/** 静态路由表（无参数部分；参数操作见 paramOps）；路由总数由 `tests/shared/wire-builders.test.ts` 钉死，别手写会腐烂的
 *  计数。方法随行，客户端与匹配器取同一份。 */
export const ROUTES = {
  health: route('GET'),
  sources: route('GET', SEG.sources),
  sourcesImport: route('POST', SEG.sources, SEG.import),
  sourcesJobStatus: route('GET', SEG.sources, SEG.jobStatus),
  /** 停止当前导入 / 批量验证任务：body `{jobId}`，只停止指定任务，已入库 / 已验证的结果保留。 */
  sourcesJobCancel: route('POST', SEG.sources, SEG.jobCancel),
  sourcesBatchProbe: route('POST', SEG.sources, SEG.batchProbe),
  sourcesBatchEnabled: route('POST', SEG.sources, SEG.batchEnabled),
  /** AI 搜索属主的批量写口：`{ ids, aiSearch }` */
  sourcesBatchAiSearch: route('POST', SEG.sources, SEG.batchAiSearch),
  sourcesBatchDelete: route('POST', SEG.sources, SEG.batchDelete),
  search: route('GET', SEG.search),
  /** 搜索参与计划：本次真实参与者 ids——参与集唯一主人在服务端，客户端不为进度条重推导。 */
  searchPlan: route('GET', SEG.search, SEG.plan),
  /** 聚合搜索后台任务：提交即由 Node 半跑完并持有结果；读用 searchJobStatus，要即时就用 searchJobStream
   *  （同一份快照的 SSE，首帧 baseline）。 */
  searchJob: route('POST', SEG.search, SEG.job),
  searchJobStatus: route('GET', SEG.search, SEG.jobStatus),
  searchJobStream: route('GET', SEG.search, SEG.jobStream),
  /** 只停止用户看到的 jobId，已搜出的命中保留；换轮或已结束返回 cancelled=false。 */
  searchJobCancel: route('POST', SEG.search, SEG.jobCancel),
  /** 按源列出的分类入口清单（本地派生，零网络请求，只出标题） */
  exploreKinds: route('GET', SEG.explore, SEG.kinds),
  /** 提交一轮分类抓取 */
  exploreList: route('POST', SEG.explore, SEG.list),
  /** 续页：把指定的那一轮再打一页（同一轮 id；body 可带 `{jobId}` 指明续哪一轮，缺席 = 续当前轮）；没有源还能再要时回 409，「加载更多」钮据此收掉。 */
  exploreListMore: route('POST', SEG.explore, SEG.list, SEG.more),
  /** 分类轮次的全量快照（无游标——快照形状见 ExploreSnapshot 的注释） */
  exploreListStatus: route('GET', SEG.explore, SEG.list, SEG.jobStatus),
  /** 分类轮次的状态信号流（SSE，每帧一份全量快照） */
  exploreListStream: route('GET', SEG.explore, SEG.list, SEG.jobStream),
  /** 停止分类轮次指定的那一批：body `{jobId, batch}`（batch = 快照里的批次号），已抓到的书单保留，同时经 AbortSignal 中止在途那一页。 */
  exploreListCancel: route('POST', SEG.explore, SEG.list, SEG.jobCancel),
  book: route('GET', SEG.book),
  toc: route('GET', SEG.toc),
  chapter: route('GET', SEG.chapter),
  /** 目录导航：`chapters` 线性（与 toc 同形），`items` 展示树含 EPUB 原生导航或文档的章内标题。入参沿用 toc 的 sourceId+url。 */
  navigation: route('GET', SEG.navigation),
  shelf: route('GET', SEG.shelf),
  /** 书架批量删除：body `{ keys }`（bookKey 走 JSON body，无需编码）；一趟删一批，本地书连带删副本 invariant 同单删。 */
  shelfBatchDelete: route('POST', SEG.shelf, SEG.batchDelete),
  exportBook: route('GET', SEG.export),
  localImport: route('POST', SEG.local, SEG.import),
  local: route('DELETE', SEG.local),
  localOriginal: route('GET', SEG.local, SEG.original),
  /** 补充文档（脚注/附录）的图文正文：`id=bookKey` + `documentId` */
  localDocument: route('GET', SEG.local, SEG.document),
  /** 本地资源（插图/封面）：`id=bookKey` + `resourceId`；只认不透明 ID，不接收路径 */
  localResource: route('GET', SEG.local, SEG.resource),
  /** 导入说明（告警）：`id=bookKey`——按需查看，不随每次取章重复携带 */
  localWarnings: route('GET', SEG.local, SEG.warnings),
  // ── 听书面 ──────────────────────────────────────────────────────────
  /** 引擎源清单：播放器的引擎选择面；行形状是 `TtsSourceInfo`，不是引擎实体投影。 */
  ttsSources: route('GET', SEG.tts, SEG.sources),
  /** 段合成：回执带缓存键（`SynthesisReceipt`），字节另走 ttsAudio 读口 */
  ttsSynthesize: route('POST', SEG.tts, SEG.synthesize),
  /** 章计划：按书/章/引擎能力出一份可分片播放的清单（选角与导演补丁在同一读口上扩展） */
  ttsPlan: route('GET', SEG.tts, SEG.plan),
  /** 选角视图（读）：query `bookKey` + `engine`；写完也回同一份视图。 */
  ttsCastGet: route('GET', SEG.tts, SEG.cast),
  /** 选角写口（旁白音色 / 模式 / 分引擎音色锁）：体形状见 `bodies.ttsCastPut`。 */
  ttsCastPut: route('PUT', SEG.tts, SEG.cast),
  /** 用户纠错账的写口：追加/精确撤销一条约束，写后递增 graphRevision 并失效整本计划。 */
  ttsCastConstraint: route('POST', SEG.tts, SEG.cast, SEG.constraint),
  /** 手动 AI 整理演员表：用用户显式选定的导演模型剔除误抽词、合并别名并复核当章对白。 */
  ttsCastOrganize: route('POST', SEG.tts, SEG.cast, SEG.organize),
  /** 引擎订阅清单（管理面）：公共投影已剥凭据；导出 JSON 由 client 自组，不设后端导出路由（导出是呈现动作）。 */
  ttsEngines: route('GET', SEG.tts, SEG.engines),
  /** 引擎订阅导入：body 恰带 `json` 或 `url` 之一（url 支经组合根同一 fetcher 拉取） */
  ttsEnginesImport: route('POST', SEG.tts, SEG.engines, SEG.import),
  /** 章节导演的模型目录（读）：宿主 `llm` 的服务商 × 模型，配置页据此出下拉；服务缺席也是合法响应。 */
  ttsDirectorModels: route('GET', SEG.tts, SEG.director, SEG.models),
  /** 音频读口：query 键 `key`（32 位 hex，不走路径段）；未知/过期 key 在发头前 404，不是空音频。 */
  ttsAudio: route('GET', SEG.tts, SEG.audio),
  // ── 整章有声剧导出（后台任务；VoiceDesign 的唯一解锁通路）──────────
  /** 启动导出：body `TtsDramaExportStartBody`（书/章/引擎 + 可选旁白音色与模式）。 */
  ttsDramaExport: route('POST', SEG.tts, SEG.dramaExport),
  /** 导出任务快照（`TtsDramaExportView | null`，任务信封） */
  ttsDramaExportStatus: route('GET', SEG.tts, SEG.dramaExport),
  /** 取消运行中的导出：在途合成经 AbortSignal 立即停，取消后不产下载键。body 可带 `{jobId}` 只取消那一份；缺席 = 取消当前那份。 */
  ttsDramaExportCancel: route('POST', SEG.tts, SEG.dramaExport, SEG.cancel),
  /** 完成品下载：query 键 `key`（= 任务 id）；未知/过期 key 在发头前 404。 */
  ttsDramaExportAudio: route('GET', SEG.tts, SEG.dramaExport, SEG.audio),
} as const

/** 参数操作：方法、匹配模板与路径构造同住一行；id 是注册表 uuid（无需编码），bookKey 是 URL / local:<uuid>，必须编码。
 *  `pattern` 是匹配器唯一认的形状（`api/routes.ts` 的 `PARAM_PATTERN_PATHS` 从它派生）——模板与构造器分住两处
 *  曾经在一次改名后让匹配与生成各说各的。 */
export interface ParamOperation<A extends unknown[], M extends WriteMethod = WriteMethod> {
  readonly method: M
  /** `:id` / `:key` 段模板（不含 `/novel-api` 前缀） */
  readonly pattern: string
  path(...args: A): string
  at(...args: A): RouteTarget<M>
}

function paramOp<M extends WriteMethod, A extends unknown[]>(
  method: M,
  pattern: string,
  path: (...args: A) => string,
): ParamOperation<A, M> {
  // `at()` 只回传输目标（method + 实路径）：模板是匹配面的元数据，不进调用方手里的 RouteTarget
  return { method, pattern, path, at: (...args) => ({ method, path: path(...args) }) }
}

const shelfKeyPath = (bookKey: string): string => `${ROUTES.shelf.path}/${encodeURIComponent(bookKey)}`

/** 引擎 id 含 `:`（`http:<uuid>`），进路径段必须编码（同 `shelfKeyPath`）；静态 `tts/engines/import` 先于本模式匹配。 */
const ttsEnginePath = (id: string): string => `${ROUTES.ttsEngines.path}/${encodeURIComponent(id)}`

export const paramOps = {
  sourceProbe: paramOp(
    'POST',
    `${SEG.sources}/:id/${SEG.probe}`,
    (id: string) => `${ROUTES.sources.path}/${id}/${SEG.probe}`,
  ),
  sourceEnabled: paramOp(
    'POST',
    `${SEG.sources}/:id/${SEG.enabled}`,
    (id: string) => `${ROUTES.sources.path}/${id}/${SEG.enabled}`,
  ),
  sourceAiSearch: paramOp(
    'POST',
    `${SEG.sources}/:id/${SEG.aiSearch}`,
    (id: string) => `${ROUTES.sources.path}/${id}/${SEG.aiSearch}`,
  ),
  sourceAuth: paramOp(
    'POST',
    `${SEG.sources}/:id/${SEG.auth}`,
    (id: string) => `${ROUTES.sources.path}/${id}/${SEG.auth}`,
  ),
  /** 能力授权：只改 body 里在场的授权位；回执是改完的整表（客户端据此热更） */
  sourceCapabilities: paramOp(
    'POST',
    `${SEG.sources}/:id/${SEG.capabilities}`,
    (id: string) => `${ROUTES.sources.path}/${id}/${SEG.capabilities}`,
  ),
  sourceDelete: paramOp('DELETE', `${SEG.sources}/:id`, (id: string) => `${ROUTES.sources.path}/${id}`),
  shelfPut: paramOp('PUT', `${SEG.shelf}/:key`, shelfKeyPath),
  shelfDelete: paramOp('DELETE', `${SEG.shelf}/:key`, shelfKeyPath),
  /** 朗读引擎的新增/更新（PUT，id 是身份）与删除（未知 id 静默 removed:false） */
  ttsEnginePut: paramOp('PUT', `${SEG.tts}/${SEG.engines}/:id`, ttsEnginePath),
  ttsEngineDelete: paramOp('DELETE', `${SEG.tts}/${SEG.engines}/:id`, ttsEnginePath),
} as const

// ── query 参数名与构造器 ───────────────────────────────────────────────
// 参数名散在 dispatch 与 client 各写一份，改名无处编译报错；不要手拼 `shelf/${...}` 绕过 paramOps。构造器把
// 「参数名 + 字段取舍」收进契约；client inline 本文件，故保持零运行时依赖。

/** query 参数名的唯一字面量来源：dispatch 的读取与构造器的写入同源 */
export const PARAMS = {
  sourceId: 'sourceId',
  url: 'url',
  index: 'index',
  keyword: 'keyword',
  sourceIds: 'sourceIds',
  name: 'name',
  id: 'id',
  title: 'title',
  refresh: 'refresh',
  /** 导出范围（1 基含端章号）：缺席 = 全本（向后兼容零参数旧链接） */
  from: 'from',
  to: 'to',
  /** 搜索任务快照的增量游标：只回 `groups[since..]`（完成序累积，见 SearchJobState） */
  since: 'since',
  /** 本地补充文档与资源的第二个 query 参数——`id` 一律是 bookKey（与 `DELETE local?id=` 同名；
   *  本地读口不用路径段，bookKey 的 `:`/`/` 不必编码）。 */
  documentId: 'documentId',
  resourceId: 'resourceId',
  /** 分类名（发现面：左栏选中项，精确同名匹配） */
  kind: 'kind',
  /** 合成音频读口的缓存键（合成回执的 `key`；32 位 hex，照本地读口用 query 不走路径段） */
  key: 'key',
  /** 听书章计划的入参：书身份（bookKey）、章号、引擎、旁白音色与请求模式；参数名只住这里。 */
  bookKey: 'bookKey',
  chapter: 'chapter',
  engine: 'engine',
  voice: 'voice',
  mode: 'mode',
  /** 选角视图轻量模式：只读旁白 / 模式 / 作用域标记，跳过角色投影与全目录改名扫描。 */
  lite: 'lite',
} as const

/** query 序列化：编码 + 去 undefined/null（null = 键缺席，与 wire 可空口径一致） */
export function encodeQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  }
  return parts.join('&')
}

/** book/toc/chapter/export 的共用入参（bookKey 在 wire 上叫 `url`——对外契约键名，别为对齐本地叫法改名）。 */
export interface SourceUrlParams {
  sourceId: string
  url: string
}

/** `?since=` 的拼接单点（快照查询与 SSE 流共用同一游标口径） */
function withSince(path: string, since?: number): string {
  return `${path}${since === undefined ? '' : `?${encodeQuery({ [PARAMS.since]: since })}`}`
}

/** 带 query 的路径构造器（`path?query`，不含 /novel-api 前缀——前缀归 api.ts 单点） */
export const queries = {
  search: (p: { keyword: string; sourceIds?: string[] }): string =>
    `${ROUTES.search.path}?${encodeQuery({ [PARAMS.keyword]: p.keyword, [PARAMS.sourceIds]: p.sourceIds?.join(',') })}`,
  /** 搜索任务快照：`since` = 已收到的组数，服务端只回 `groups[since..]`；缺省 = 全量（首帧/重连的显式 query 兜底）。 */
  searchJobStatus: (since?: number): string => withSince(ROUTES.searchJobStatus.path, since),
  /** 搜索任务 SSE 流：`since` 是首帧游标（首帧即 baseline），断线重连带回它补增量（notification 不 replay）。 */
  searchJobStream: (since?: number): string => withSince(ROUTES.searchJobStream.path, since),
  book: (p: SourceUrlParams): string =>
    `${ROUTES.book.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url })}`,
  toc: (p: SourceUrlParams & { refresh?: boolean }): string =>
    `${ROUTES.toc.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url, [PARAMS.refresh]: p.refresh === true ? '1' : undefined })}`,
  chapter: (p: SourceUrlParams & { index: number; refresh?: boolean }): string =>
    `${ROUTES.chapter.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url, [PARAMS.index]: p.index, [PARAMS.refresh]: p.refresh === true ? '1' : undefined })}`,
  /** 目录导航树：与 toc 同一入参（sourceId+url）——本地书与在线书同一构造器 */
  navigation: (p: SourceUrlParams & { refresh?: boolean }): string =>
    `${ROUTES.navigation.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url, [PARAMS.refresh]: p.refresh === true ? '1' : undefined })}`,
  exportBook: (p: SourceUrlParams & { title?: string; from?: number; to?: number }): string =>
    `${ROUTES.exportBook.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url, [PARAMS.title]: p.title, [PARAMS.from]: p.from, [PARAMS.to]: p.to })}`,
  localImport: (p: { name: string }): string => `${ROUTES.localImport.path}?${encodeQuery({ [PARAMS.name]: p.name })}`,
  localDelete: (p: { id: string }): string => `${ROUTES.local.path}?${encodeQuery({ [PARAMS.id]: p.id })}`,
  localOriginal: (p: { id: string }): string => `${ROUTES.localOriginal.path}?${encodeQuery({ [PARAMS.id]: p.id })}`,
  /** 本地三条读口：`id` 一律是 bookKey（本地书身份），第二个参数各自归 PARAMS 单点 */
  localDocument: (p: { id: string; documentId: string }): string =>
    `${ROUTES.localDocument.path}?${encodeQuery({ [PARAMS.id]: p.id, [PARAMS.documentId]: p.documentId })}`,
  localResource: (p: { id: string; resourceId: string }): string =>
    `${ROUTES.localResource.path}?${encodeQuery({ [PARAMS.id]: p.id, [PARAMS.resourceId]: p.resourceId })}`,
  localWarnings: (p: { id: string }): string => `${ROUTES.localWarnings.path}?${encodeQuery({ [PARAMS.id]: p.id })}`,
  /** 合成音频读口：`key` 是合成回执里那枚缓存键（不透明串，编码后当查询参数） */
  ttsAudio: (p: { key: string }): string => `${ROUTES.ttsAudio.path}?${encodeQuery({ [PARAMS.key]: p.key })}`,
  /** 整章导出完成品的下载读口：`key` = 导出任务 id（不透明串，与 ttsAudio 同一套编码口径）。 */
  ttsDramaExportAudio: (p: { key: string }): string =>
    `${ROUTES.ttsDramaExportAudio.path}?${encodeQuery({ [PARAMS.key]: p.key })}`,
  /** 章计划读口：书身份走 `bookKey`（URL / local:<uuid>）；可选位缺席即不出现。 */
  ttsPlan: (p: {
    bookKey: string
    chapterIndex: number
    engineId: string
    voice?: string | null
    mode?: TtsMode
  }): string =>
    `${ROUTES.ttsPlan.path}?${encodeQuery({
      [PARAMS.bookKey]: p.bookKey,
      [PARAMS.chapter]: p.chapterIndex,
      [PARAMS.engine]: p.engineId,
      [PARAMS.voice]: p.voice,
      [PARAMS.mode]: p.mode,
    })}`,
  /** 选角视图读口：书身份 + 引擎（音色锁定按引擎分账）；`lite` 跳过人物表与改名扫描。 */
  ttsCast: (p: { bookKey: string; engineId: string; lite?: boolean }): string =>
    `${ROUTES.ttsCastGet.path}?${encodeQuery({
      [PARAMS.bookKey]: p.bookKey,
      [PARAMS.engine]: p.engineId,
      [PARAMS.lite]: p.lite === true ? '1' : undefined,
    })}`,
} as const

/**
 * 本地资源（插图 / 封面）的唯一 URL 构造器：前缀 + 读口路径与 query，服务端与客户端都必须走这里，各拼一份会分叉。
 * `resourceId` 是不透明 ID，经 `encodeQuery` 编码——书内字符串拼不出第二个参数、也换不来协议。
 */
export function resourceUrl(bookKey: string, resourceId: string): string {
  return `${NOVEL_API_PREFIX}/${queries.localResource({ id: bookKey, resourceId })}`
}

/**
 * 合成音频的唯一 URL 构造器（与 `resourceUrl` 同形，一个给 `<img>`、一个给 `audio.src`）：`key` 经 `encodeQuery`
 * 编码，拼不出第二个参数、也换不来协议（同一安全面）。
 */
export function ttsAudioUrl(key: string): string {
  return `${NOVEL_API_PREFIX}/${queries.ttsAudio({ key })}`
}

/** 整章导出完成品的下载 URL（`<a download>` 直接用）：key 经 `encodeQuery`，拼不出第二个参数。 */
export function ttsDramaExportAudioUrl(key: string): string {
  return `${NOVEL_API_PREFIX}/${queries.ttsDramaExportAudio({ key })}`
}
