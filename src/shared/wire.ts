/**
 * 跨半 wire 契约：`/novel-api` 规范 JSON 的值形状、路由名与错误信封——Node 半与浏览器半的唯一真相。
 *
 * 两条硬约束：① 禁引任何运行时依赖（client 半把整个文件 inline 进 bundle，纯度门拦平台模块表外的值 import）；
 * ② type-only 依赖可引（构建期擦除）。
 *
 * 可空口径：wire 上空值字段一律 `| null`，不写 `?:`（JSON 里 null 是在场的值）；「可能整键缺席」的字段保持
 * `?:`，构造侧按需建键（`exactOptionalPropertyTypes` 不收 undefined 占位，理由见 `ADR-0053`）。
 * 工具面的缺键投影是其自身职责，与此口径不冲突。
 */

import type { TtsCastGender } from './cast-gender.js'

// ── 身份与状态枚举（sources.json 持久化与 wire 共用；services/types.ts 反向 re-export）────

/** 书源状态五态（顺序即展示序，`SOURCE_STATUSES` 不是全局优先级判据）：未验证 → 探针中 → 待复核 → 可用 → 坏源。
 *  **值集单点**：`SourceStatus` 由它派生；持久化形状、wire 投影与客户端过滤维都读这一份。
 *  `probing` 是持久化的瞬态（加载期归一为 `review`）；`review` = 复核退避中（`probeReview` 记排期）。 */
export const SOURCE_STATUSES = ['unverified', 'probing', 'review', 'verified', 'broken'] as const
export type SourceStatus = (typeof SOURCE_STATUSES)[number]

/** 书源内容形态（bookSourceType：0/-1/缺省=文本，1=音频，2=图片，3=文件）。`unknown` = 编码读不懂，不是第五种
 *  媒介：读不懂不等于文本，一律不进参与集（判定单点 `services/reading/participation.ts` 的 `participates`），也不写 `status`
 *  （探针按搜索面重判，用状态承载会被洗白）。当前只支持文本源；存量误标由注册表 load 按 raw 收敛。 */
export type SourceContentKind = 'text' | 'image' | 'audio' | 'file' | 'unknown'

/** 探针失败原因：引擎三类 + 抓取两类 + 规则缺失；'Error' 为兜底（出现即分类漏了） */
export type ProbeErrorCode =
  | 'UnsupportedRuleError' | 'RuleEvalError' | 'JsSandboxError'
  | 'FetchError' | 'DecodeError' | 'RuleMissing' | 'Error'

/** 探针失败归因两档：规则/站点类才判源坏；网络类（含未知 `Error` 兜底）进待复核——
 *  网络抖动不许把源写成永久坏源，这是「分类兜底只许更保守」的落点。 */
export type ProbeErrorKind = 'rule' | 'network'

/** 失败码 → 归因的**唯一投影**：`Record<ProbeErrorCode, …>` 逼全表可枚举（缺一码 tsc 红，加一码要表态）。
 *  状态分档（`services/sources/probe.ts` 的迁移表）只读这一份，别处不许再推一次 verdict→status。 */
export const PROBE_ERROR_KINDS: Record<ProbeErrorCode, ProbeErrorKind> = {
  UnsupportedRuleError: 'rule',
  RuleEvalError: 'rule',
  JsSandboxError: 'rule',
  RuleMissing: 'rule',
  FetchError: 'network',
  DecodeError: 'network',
  Error: 'network',
}

/** 本地书（TXT/EPUB）的保留源 id——跨半契约常量的唯一主人：client 与测试直接 import，服务半 re-export；改名只改这一行。 */
export const LOCAL_SOURCE_ID = '__local__'

// ── 书源面 ──────────────────────────────────────────────────────────────

/** 书源对外投影（`SourceRegistry.toPublic`）：绝不含 raw / rules / auth——凭据与原文只落盘。 */
export interface SourcePublic {
  id: string
  name: string
  baseUrl: string
  enabled: boolean
  /** 是否参与 AI 搜索工具的聚合搜索；与 `enabled` 正交（停用 ⇔ 两种搜索都不参与） */
  aiSearch: boolean
  groups: string[]
  /** 内容形态（legado bookSourceType）：非文本源在本插件属异常 */
  type: SourceContentKind
  status: SourceStatus
  statusDetail?: string
  importedAt: number
  lastProbedAt?: number
  hasHeader: boolean
  hasAuth: boolean
  authExpired: boolean
  /** 源是否声明 loginUrl（派生自 `rules.loginUrl` 非空，与门面 `loginPlan` 同一判据）；UI 据此分支，不靠错误文案猜。 */
  hasLoginUrl: boolean
  /** loginUi 里可渲染的行（text/password/button；@js: 与 webView 形态不投影，UI 回退 cookie 录入）。 */
  loginUi?: LoginUiField[]
}

export interface LoginUiText {
  /** 同时是 loginInfo 的键与界面标签（书源格式里 `loginUi` 每一行的 `name` 字段） */
  name: string
  type: 'text' | 'password'
  default?: string
}

export interface LoginUiButton {
  /** 按钮标签；动作由服务端按 `loginUi` 里同名的那一行查，客户端只回传名字、不持脚本 */
  name: string
  type: 'button'
}

export type LoginUiField = LoginUiText | LoginUiButton

/** 探针结论（search 面）：verified/broken 口径 + 段级原因透出 */
export interface ProbeResult {
  ok: boolean
  itemCount: number
  firstTitle: string | null
  error?: { code: ProbeErrorCode; message: string }
  probedAt: number
}

/** 单源探针回执：verdict + 服务端落定状态；`status: null` = 探针在途源被替换，结论不适用。 */
export interface SourceProbeReply extends ProbeResult {
  status: SourceStatus | null
}

/** 后台任务明细条目（failed/warning/dup/replaced） */
export interface JobIssue {
  name: string
  kind: 'failed' | 'warning' | 'dup' | 'replaced'
  detail: string
}

/** 后台任务状态（单任务槽：运行中互斥、结果保留到下一任务开始；任务态只在内存） */
export interface JobState {
  id: string
  kind: 'import' | 'batch-probe'
  phase: 'running' | 'done' | 'failed'
  total: number
  done: number
  /** 本轮处置读数（wire 单点，客户端直接读、不从明细数）：`review` 只由「落定状态 = review」与
   *  「复核退避未到/已停排期而跳过」两格累加；`verified` 沿用结论与源不存在不进 `review`，留在
   *  `done − ok − failed − review` 的未归类余量里；探针抛错（abort 回退）按既有口径计 `failed`。 */
  counts: { ok: number; failed: number; dupSkipped: number; replaced: number; review: number }
  /** 明细截断 200 条（计数字段不受影响） */
  issues: JobIssue[]
  fileErrors: Array<{ file: string; error: string }>
  startedAt: number
  finishedAt?: number
  error?: string
}

// ── 阅读面 ──────────────────────────────────────────────────────────────

/** 一条命中与本轮关键词的关系（唯一实现 `shared/relevance.ts`）。`suspect` = 不进默认视野、不删；空关键词时这一维不生效（裁决住 `ADR-0032`）。 */
export type Relevance = 'exact' | 'contains' | 'suspect'

/** 搜索命中条目：可空即 `null`，不是缺键 */
export interface SearchHit {
  title: string
  author: string | null
  url: string | null
  coverUrl: string | null
  intro: string | null
  lastChapterName: string | null
  /** 分类（书源格式的 `ruleSearch.kind`）：原样字符串，不猜成数组 */
  kind: string | null
  /** 字数（`ruleSearch.wordCount`）：原样字符串，格式化属 App 展示轴（矩阵 `e-word-count-format` 不适用）。 */
  wordCount: string | null
}

/** 逐源搜索分组：单源失败只写 error，不拖垮整批 */
export interface SearchGroup {
  sourceId: string
  sourceName: string
  status: SourceStatus
  statusDetail?: string
  hits: SearchHit[]
  error?: { code: string; message: string }
}

/** 一条源在本轮的起始组：空命中；失败原因按「缺席即不建键」落（跨半载荷同一口径）。 */
export function searchGroupBaseOf(
  source: { id: string; name: string; status: SourceStatus; statusDetail?: string | undefined },
): SearchGroup {
  return {
    sourceId: source.id, sourceName: source.name, status: source.status,
    ...(source.statusDetail === undefined ? {} : { statusDetail: source.statusDetail }),
    hits: [],
  }
}

/** 一本书在一个源上的那条：字段取这一家的原样，不归一、不投票；归并只收成一行，不改写。 */
export interface MergedSource {
  sourceId: string
  sourceName: string
  title: string
  author: string | null
  url: string | null
}

/** 按书视图的一行：同一 `(书名, 作者)` 规范化键下的若干命中。呈现层派生，不落盘、不进 `SHELF_META`；
 *  「多源搬进度」另待 ADR，别提前焊进类型面。 */
export interface MergedBook {
  title: string
  author: string | null
  /** 只会是 `exact`/`contains`：suspect 不进归并（裁决见 `ADR-0033`） */
  relevance: 'exact' | 'contains'
  sources: MergedSource[]
  sourceCount: number
}

/** 按书默认视图的本数上限（超限那一行如实报总数——与每源命中截断同一族读数） */
export const SEARCH_BOOKS_CAP = 200

/** 聚合搜索后台任务的读面快照：服务端持有 + 显式快照查询（浏览器自持会切走即丢结果）；`phase` 与 `JobState`
 *  同一套词汇。`added` / `next` 是游标，首帧 = 带 since 的 baseline。 */
export interface SearchJobSnapshot {
  id: string
  keyword: string
  phase: 'running' | 'done' | 'failed'
  /** 用户主动停止（`phase='failed'` 而非失败）：UI 不报红条，已搜出的命中保留；不让 UI 语义寄在 error 文案上。 */
  cancelled: boolean
  /** 本轮真实参搜源数（searchPlan 说了算，与「批数」无关） */
  total: number
  /** 已完成的源数（= 服务端已累积的组数，完成序） */
  done: number
  /** `since` 之后的增量分组（谁先搜完谁先可见）；客户端把 `next` 当作下次的 `since` */
  added: SearchGroup[]
  next: number
  startedAt: number
  finishedAt?: number
  error?: string
}

/** 发现面的按源清单：每个有分类入口的源 + 它自己声明的分类标题。只给标题、不给入口地址——两方言的地址语义不同，
 *  差异只住服务端，不外泄到跨半契约。路由名仍是 `explore/kinds`（按源分组了）。
 *  不做跨源同名并集（会把左栏撑成各站自造词长表，且多数词只挂一个源，`ADR-0028`）。
 *  源行上的 `groups` / `status` 只是展示标签与状态角标，不是浏览轴——别让它们被读成分组轴。
 */
export interface ExploreSources {
  sources: Array<{ id: string; name: string; groups: string[]; status: SourceStatus; kinds: string[] }>
}

/** 一本书：某个源的某个分类下的一条。浏览面不跨源——跨源字段在单源形状下恒为「1 条 / 1 源」，是谎言字段。
 *  `author` 为空的条目照旧合法（类型面与落盘从不按书名合并；搜索面的归并是呈现层投影，见 `MergedBook` / `ADR-0033`）。
 *  与 `SearchHit` 同字段集而三处异名（`name`/`bookUrl`/`lastChapter`）是刻意两份语义：一张是浏览轴的一条，
 *  一张是聚合搜索的撞车命中；合成一张会让「一条命中=一本书」与「同一本在几个源上」重新长在一起。
 *  转换各管一面：浏览器半是详情浮层映射器，Node 半是 `services/sources/explore-job.ts` 的 `booksOf`。
 */
export interface ExploreBook {
  name: string
  author: string | null
  /** 该源上的书地址；`null` = 这个源没给入口，读与架两个动作都不给按钮 */
  bookUrl: string | null
  coverUrl: string | null
  kind: string | null
  lastChapter: string | null
  intro: string | null
  wordCount: string | null
}

/** 单源分类轮次的读面快照。仍是全量快照、整帧替换：跨页累积住服务端，客户端不持翻页对齐状态。
 *  不带 `total`/`done`/`failures`：单源下 total 恒 1，done/failures 是「一轮多源」的读数。单源失败只有一条泳道，
 *  由 `error` 承载——它不是 `phase` 的替身；抓取失败以带 `error` 的组交回（写主 `explore-job.ts` 的 `absorb`）。
 */
export interface ExploreSnapshot {
  id: string
  sourceId: string
  sourceName: string
  kind: string
  phase: 'running' | 'done' | 'failed'
  /** 这一轮被取消（`phase='failed'` 而非失败）：UI 据此不报红条。发现面只有宿主侧取消可达 */
  cancelled: boolean
  /** 本轮占到的页号：第 1 页由提交带来，此后只有成功并入的那页才占号；失败/停止不算（写主 `Held.page`）。 */
  page: number
  /** 此刻能不能再点「加载更多」：有批在途时为 false（客户端显加载态用自己的 `round.running`）。它不是 `phase`
   *  的另一半：一页跑完就是 done，这里只说现在能不能点。 */
  hasMore: boolean
  books: ExploreBook[]
  startedAt: number
  finishedAt?: number
  error?: string
}

/** 每源命中上限（后台搜索任务的持有截断；站点侧搜索面本就只取首页） */
export const SEARCH_HITS_CAP_PER_SOURCE = 50

/** 一轮搜索结果的保留期（结束后过此时点读作「无任务」，不伪装成「搜了没命中」） */
export const SEARCH_JOB_RETENTION_MS = 30 * 60 * 1000

export interface ChapterEntry {
  name: string; url: string
  isVip?: boolean; isVolume?: boolean; isPay?: boolean; updateTime?: string
}

/** 搜索参与计划：本次聚合搜索的真实参与者——参与集唯一主人在服务端，客户端按此走。 */
export interface SearchPlan { sourceIds: string[] }

/** 书籍详情：字段缺失是 `null`（「源没这条信息」≠「没解出来」），不是缺键 */
export interface BookDetail {
  title: string | null
  author: string | null
  coverUrl: string | null
  intro: string | null
  lastChapterName: string | null
  tocUrl: string | null
  /** 与 SearchHit 同源的两个字段（详情规则缺席时回退搜索规则，与 name/author/coverUrl 同一条回落链） */
  kind: string | null
  wordCount: string | null
}

// ── 书架面 ──────────────────────────────────────────────────────────────

/** type 别名而非 interface：工具输出 schema 会把它推断进 Record<string, JsonValue>，interface 无隐式 index signature 会炸。 */
export type ShelfProgress = { chapterIndex: number; offsetRatio: number; updatedAt: number }

/** 按书听书位置（`ShelfBook.listen`）：段号 + 播放参数，只服务精确续听与按书记住的参数；章+比例的共用位置住
 *  `progress`。`engineId` / `voice` 为 null = 没显式选过、回退全局缺省。type 别名理由同上。 */
export type ListenState = {
  chapterIndex: number
  paragraphIndex: number
  engineId: string | null
  voice: string | null
  rate: number
  volume: number
}

/** 书架条目：元数据 + 阅读进度 + 按书听书位置 */
export interface ShelfBook {
  sourceId: string
  bookKey: string
  title: string
  author?: string
  coverUrl?: string
  intro?: string
  lastChapterName?: string
  kind?: string
  wordCount?: string
  /** 全书章数（可选——旧数据无此字段；首页进度条用） */
  totalChapters?: number
  progress: ShelfProgress
  /** 听书位置（可选——从未听过这本书）。系统状态字段，不是书目元数据：不进 `SHELF_META`。 */
  listen?: ListenState
  addedAt: number
}

/** 书目元数据字段集（唯一主人）：9 个元数据字段的「名称 × wire 类型判别」只活在这张表 + `pickShelfMeta`。
 *  数值落盘归一化归 `services/local/shelf.ts` 的 `Shelf.applyPatch`（客户端 body 只交形状）。消费面：applyPatch、
 *  `bodies.shelfAdd` / `shelfPatch`、`dispatch.shelfPut`。加书目字段 = 改这张表；bookKey / progress / addedAt
 *  与来源投影 sourceName 不属于元数据写口，不进表。
 */
export const SHELF_META = {
  sourceId: 'string',
  title: 'string',
  author: 'string',
  coverUrl: 'string',
  intro: 'string',
  lastChapterName: 'string',
  kind: 'string',
  wordCount: 'string',
  totalChapters: 'number',
} as const

export type ShelfMetaField = keyof typeof SHELF_META

/** 书架读取面条目：落盘 `ShelfBook` + 来源投影 `sourceName`（list 时按 sourceId join；源已删 → null，本地书恒 null）。
 *  不可 patch、不进 shelf.json，故不进 `SHELF_META`；加书那刻快照源名会让改名后陈旧，已否决。 */
export type ShelfEntry = ShelfBook & { sourceName: string | null }

/** 书目元数据 patch：null/undefined 键 = 保值（Shelf.update 的 interface 语义，见 shelf.ts） */
export type ShelfMetaPatch = { [K in ShelfMetaField]?: ShelfBook[K] | null }

/** 任意 JSON → 合法元数据字段（类型判别单点）：类型不符 / null / undefined / 未知键缺席；数值只过
 *  `Number.isFinite`，不夹紧（归一化归 `Shelf`）。空串保留——「title 非空才加书」归 dispatch。 */
export function pickShelfMeta(raw: Record<string, unknown>): ShelfMetaPatch {
  const out: Record<string, string | number> = {}
  for (const [k, kind] of Object.entries(SHELF_META)) {
    const v = raw[k]
    if (v === undefined || v === null) continue
    if (kind === 'string' && typeof v === 'string') out[k] = v
    else if (kind === 'number' && typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}

// ── 听书面（朗读引擎订阅注册表；落盘 tts-engines.json）──────────────────────

/** 音色表一行：`id` 是跨引擎不通用的身份，`name` 是上屏显示名；界面只认这条形状。 */
export interface TtsVoice {
  id: string
  name: string
}

/** 朗读引擎对外投影（`TtsEngineRegistry.list`）：绝不含 auth，只给 hasAuth 布尔位；与书源相反，`header` / `jsLib`
 *  等文本位原样外发（订阅本体内容，编辑与导出要回读——把密钥写在 header 里的订阅也会带出，本机读口）。
 *  实体 `HttpTtsEngine` 住 `services/types.ts`，两向相等由 `services/tts/tts-engines.ts` 的编译期断言钉住。
 */
export interface TtsEnginePublic {
  id: string
  name: string
  url: string
  contentType?: string
  /** 静态请求头（legado HttpTTS 的 `header` 字段）：订阅内容的一部分，随投影外发 */
  header?: string
  jsLib?: string
  /** 源声明的音色表：在场 = 有可选列表，缺席 = 界面不渲染音色行。 */
  voices?: TtsVoice[]
  /** 最近一次变更时刻：由注册表在 put / 导入时盖章，不来自 wire */
  lastUpdateTime?: number
  hasAuth: boolean
}

/** 朗读引擎写入口：id 不在其中（身份/路径参数，导入条自带那格由注册表收口）。`auth` 是只写凭据槽，投影永远读不回来。
 *  三态：缺席 = 保留盘上凭据；非空 = 覆盖；显式空凭据 = 删掉 auth。落位判据住 `authOf`。 */
export interface TtsEngineInput {
  name: string
  url: string
  contentType?: string
  header?: string
  jsLib?: string
  auth?: { cookies: Record<string, string>; headers?: Record<string, string>; loginInfo?: Record<string, string> }
  /** 音色表是订阅数据：导入条携带、put 可整组替换。缺席 = 保留盘上那份；显式数组（含空）= 整组替换/清掉——与 `auth` 同族。 */
  voices?: TtsVoice[]
}

/** 朗读引擎可编辑的纯文本位：只收合成链真的会读的三格（contentType 参与响应判定，header/jsLib 参与请求求值）。
 *  legado 的其余字段本仓没有对应能力，不导入、不摆假开关。 */
export const TTS_ENGINE_TEXT_FIELDS = [
  'contentType',
  'header',
  'jsLib',
] as const
export type TtsEngineTextField = (typeof TTS_ENGINE_TEXT_FIELDS)[number]

/** 引擎导入回执：added/updated 按 id 是否已在表分；failed 逐条剪除——`index` 是导入 JSON 数组下标（单对象即 0），
 *  坏条只剪自己。 */
export interface TtsEngineImportReceipt {
  added: number
  updated: number
  failed: { index: number; message: string }[]
}

/** 章节导演可选模型的一条（配置页下拉的读面）：`id` 是路由身份，`name` 只是显示名。 */
export interface DirectorModelOption {
  id: string
  name?: string
}

/** 宿主 llm 服务的服务商与其模型：按 `listProviders()` 的注册序列出，不另排序。 */
export interface DirectorModelProvider {
  id: string
  name?: string
  models: DirectorModelOption[]
}

/** 章节导演模型目录。
 *  `available` 区分「宿主没有可认的 llm 服务」与「服务在但没有模型」：两者在设置页是两种文案，
 *  也对应「章节导演整条不可用」与「可选模型为空」两种后果。`failedProviders` 只报模型清单读取失败的家数——
 *  失败半径按服务商剪，成功的那几家照常列出。 */
export interface DirectorModelCatalog {
  available: boolean
  providers: DirectorModelProvider[]
  failedProviders: number
}

// ── 听书面（段合成与引擎源清单）──────────────────────────────────────────
// 一段正文 → 音频字节的合成请求/回执与引擎源清单行形状：路由面与浏览器播放层共用；全部是类型（零运行时依赖）。

/** 听书全局缺省的唯一字面量主人：Node 配置表与 served 读数、浏览器播放层回退链都引这里；两半各写一份字面量，
 *  改缺省只会改到一边。缓存容量缺省不在此列（主人是 Node 半 `tts-cache.ts`）。 */
export const TTS_DEFAULTS = {
  engineId: 'builtin:baidu',
  rate: 1,
  volume: 0.8,
  prefetchParagraphs: 10,
} as const

/** 语速 / 音量的值域：配置 schema、门面值域闸、播放层夹取与界面滑杆共读。`step` 只服务界面滑杆；配置页按
 *  「一位小数」档校验，两档别混。 */
export const TTS_RATE = { min: 0.5, max: 3, step: 0.1 } as const
export const TTS_VOLUME = { min: 0, max: 1, step: 0.05 } as const

/** 旁白不是角色：实体 ID 与显示名各只有一个拼写。Node 半、浏览器半与导演回执都从这里认。 */
export const NARRATOR_ENTITY_ID = '__narrator__'
export const NARRATOR_DISPLAY_NAME = 'narrator'

/** 第一人称主角的稳定占位键：书级实体图谱建立前，叙述里的「我」都用它。 */
export const PROTAGONIST_I_ENTITY_ID = '__protagonist_i__'
/** 主角占位的缺省显示串；界面按语言换词，不直接上屏。 */
export const PROTAGONIST_DISPLAY_NAME = '我'

/** 旁白判据：实体键或显示名任一命中。两半共用，别在各自模块再抄一份 Set。 */
export function isNarratorSpeaker(idOrName: string | null | undefined): boolean {
  return idOrName === NARRATOR_ENTITY_ID || idOrName === NARRATOR_DISPLAY_NAME
}

/** 主角占位判据：实体键或显示名任一命中。 */
export function isProtagonistSpeaker(idOrName: string | null | undefined): boolean {
  return idOrName === PROTAGONIST_I_ENTITY_ID || idOrName === PROTAGONIST_DISPLAY_NAME
}

/** 浏览器直出源的身份字面量主人（跨半共享）：不产字节、不经合成服务；浏览器半据它切分支。 */
export const BROWSER_TTS_ENGINE_ID = 'browser:local'

/** 宿主语音服务源的**身份字面量主人**（跨半共享）：它不是注册表引擎，id 由合成面钉死。 */
export const CORDIS_TTS_ENGINE_ID = 'cordis:speechSynthesis'

/** 朗读源的保留 id：`builtin:` 前缀 + 上面两枚。收下同名注册表 id 会在源清单多出一行必 `TTS_ENGINE_MISSING`
 *  的幽灵源；判据只住这一处（写入口、导入逐条剪除、落盘读口共用）。 */
export const TTS_RESERVED_ID_PREFIX = 'builtin:'

export function isReservedTtsEngineId(id: string): boolean {
  return id.startsWith(TTS_RESERVED_ID_PREFIX)
    || id === CORDIS_TTS_ENGINE_ID
    || id === BROWSER_TTS_ENGINE_ID
}

/** 一段合成的请求：`text` 是一个播放单元；`rate` 是播放语速倍率；`voice` 缺省 = 该源不用音色（缺省音色由源决定，wire 不编 id）。
 *  分片合成追加的三格：`instruction` 是语气指令（是否真发给上游由适配器按能力画像裁决），
 *  `fallbackVoice` 是单片降级时切回的旁白音色，`speakerId` 只用于日志 / 审计（不参与缓存键的源身份）。
 *  整章导出追加 `voiceDesignPrompt`：**只由整章有声剧导出（`services/tts/drama-export.ts`）填**，逐片流式合成
 *  的 body 读口刻意不认这一格——T0 隔离红线不在 HTTP 面开口子。 */
export interface SynthesisRequest {
  engineId: string
  text: string
  rate: number
  voice?: string
  instruction?: string
  fallbackVoice?: string
  speakerId?: string
  voiceDesignPrompt?: string
  /** **仅整章导出内部使用**：要求宿主返回的容器格式。导出要按片插真实静音并重算头，
   *  MP3 做不到可移植的静音帧，故导出固定请求 WAV；逐片合成不填（HTTP body 读口也不认这一格）。 */
  format?: 'wav' | 'mp3'
}

/** 单片降级回执：上游拒收角色音色 / 指令后，服务内剥离参数并按旁白音色重试成功才会出现。
 *  客户端拿它正常出声、记非致命黄标，**不**计入连续失败（不变量 7）。 */
export interface TtsDegradedReceipt {
  reason: string
  fellBackToNarrator: boolean
  usedVoice?: string
}

/** 合成回执：音频已落缓存，浏览器拿 `key` 去音频读口取字节；响应类型由读口按缓存侧车报出。
 *  `playbackRate` = 拿到字节后播放端还要乘的倍率（1 = 引擎已按用户语速念过）：服务端念不到的那截由播放端补。
 *  值随字节进缓存侧车，命中时不许按「此刻引擎能力」重算。
 *  `degraded` 在场 = 这一份字节是服务内降级重试的产物（仍可正常播放）。
 */
export interface SynthesisReceipt {
  key: string
  playbackRate: number
  degraded?: TtsDegradedReceipt
}

/** 宿主朗读服务此刻的健康读数：专为「这一行为什么不在清单里」而设；`reason` 是服务方稳定原因码，原样带过。 */
export type HostSpeechHealth =
  | { state: 'absent' }
  | { state: 'not-ready'; reason?: string }
  | { state: 'ready' }

/** 源清单路由的完整值：清单 + 宿主服务健康——同一份能力读数算出来，避免两次快照各说一套。 */
export interface TtsSourcesView {
  sources: TtsSourceInfo[]
  hostSpeech: HostSpeechHealth
}

/** 引擎源清单的一行（`TtsService.sources`）。清单只列此刻可用的源；不可用/缺席不出现，不灰着造禁用态
 *  （客户端给「宿主服务未安装」补的行是本地展示，不属本契约）。`name` 只属于订阅数据（`kind:'http'` 带订阅自己的
 *  名字）；内置/cordis/浏览器源不投展示名，浏览器按 kind / id 从客户端文案单点取词。
 *  `voices` 缺席 = 没有音色列表；生产侧没有「有能力但零音色」的来路，空数组不是第二档。
 *  源的能力限制由客户端按 kind 取词，服务端不投自由文本。
 */
export interface TtsSourceInfo {
  id: string
  name?: string
  kind: 'builtin' | 'http' | 'cordis' | 'browser'
  voices?: TtsVoice[]
  /** 引擎能力分档（`services/tts/profile.ts` 的 `profileOf` 唯一产出）；缺席 = 未知 → 消费方按 T0 处理。 */
  profile?: TtsSourceProfile
}

/**
 * 引擎能力分档：T0 单声 / T1 多声 / T2 指令。判据是**可读能力位**的纯函数（Node 半 `profileOf`），
 * 浏览器半只消费、不重算。分档是闸门：T0 不许出角色块，T2 才允许逐片指令。
 */
export type TtsEngineTier = 'T0' | 'T1' | 'T2'

/** 语气指令形态：`none` 不收指令；`free` 收自由文本；`enum` 只收 `instructionEnumIds` 里的枚举 id
 *  （外部适配器传枚举外文本会 400，故必须与自由文本分开）。 */
export type TtsInstructionKind = 'none' | 'free' | 'enum'

/** 静态画像的来源标记：预置表 / 用户纠错 / 未知（未知不等于中性，选角面按未知处理）。 */
export type TtsFeatureSource = 'builtin-preset' | 'user' | 'unknown'

/** 一个朗读源此刻的能力画像（`profileOf` 的唯一产出形状）。 */
export interface TtsSourceProfile {
  tier: TtsEngineTier
  /** 同语种音色数（`V_zh`）：如小米 8 个音色里中文 4 个。未知语种按保守保留计入（不误杀自定义音色）。 */
  voiceCountSameLang: number
  instructionKind: TtsInstructionKind
  /** `instructionKind === 'enum'` 时合法枚举清单（进指纹时排序拷贝：集合相同 → 指纹相同）。 */
  instructionEnumIds?: string[]
  hasAudioTags: boolean
  hasServerRate: boolean
  /** 音色设计（VoiceDesign）：无稳定音色 id，只进整章导出，不进逐片合成。 */
  hasVoiceDesign: boolean
  /** 进章计划缓存键的确定性指纹（能力位变 → 指纹变）。 */
  profileFingerprint: string
}

// ── 有声剧章计划（分片播放的跨半契约）──────────────────────────────────

/** 有声剧播放模式：单声整段 / 多声分片 / 逐片指令；引擎档位低于请求档位时由服务端钳位。 */
export type TtsMode = 'single' | 'multi' | 'expressive'

/** 模式的完整值集合：query / body 校验与界面枚举都从这里取，别各写一份字面量。 */
export const TTS_MODES: readonly TtsMode[] = ['single', 'multi', 'expressive']

/** 认不出的模式值不是「猜一档」，是非法输入。 */
export function isTtsMode(value: unknown): value is TtsMode {
  return value === 'single' || value === 'multi' || value === 'expressive'
}

/** 档位对模式的硬上限：T0 只有单声，T1 到多声，T2 全开。 */
export function ttsModesForTier(tier: TtsEngineTier): readonly TtsMode[] {
  if (tier === 'T0') return ['single']
  if (tier === 'T1') return ['single', 'multi']
  return TTS_MODES
}

/** 新书的缺省模式：T0 单声、T1 多声、T2 逐片指令。 */
export function defaultTtsModeForTier(tier: TtsEngineTier): TtsMode {
  if (tier === 'T0') return 'single'
  return tier === 'T1' ? 'multi' : 'expressive'
}

/** 十种固定情绪标签：与规划器 `EmotionTag` 同一张表，线上值不得临时造词。 */
export type TtsEmotionTag =
  | 'neutral' | 'happy' | 'sad' | 'angry' | 'fear'
  | 'whisper' | 'serious' | 'sarcastic' | 'excited' | 'tender'

/** 情绪标签的完整值集合：磁盘计划校验与界面字典查键都从这里认，别各写一份字面量。 */
export const TTS_EMOTION_TAGS: readonly TtsEmotionTag[] = [
  'neutral', 'happy', 'sad', 'angry', 'fear', 'whisper', 'serious', 'sarcastic', 'excited', 'tender',
]

/** 认不出的情绪标签不是「按中性显示」：磁盘计划按坏形状处理，界面按缺省键取词。 */
export function isTtsEmotionTag(value: unknown): value is TtsEmotionTag {
  return typeof value === 'string' && (TTS_EMOTION_TAGS as readonly string[]).includes(value)
}

/** 一章里的一个播放分片：`paragraphIndex` 是正文段号（高亮与持久化只认它），`fragmentIndex` 是**段内**片序（与 `RawFragment` 同义）。 */
export interface TtsPlanFragment {
  id: string
  paragraphIndex: number
  fragmentIndex: number
  charStart: number
  charEnd: number
  text: string
  kind: 'narration' | 'dialogue' | 'inner-monologue'
  speakerId: string
  speakerName: string
  voiceId?: string
  emotionTag: TtsEmotionTag
  instruction?: string
  pauseBeforeMs: number
  pauseAfterMs: number
  confidence: number
  isLowConfidence?: boolean
}

/** 章计划里的角色摘要：`voiceId` 是本次确定性占位指派的结果（选角会替换整份指派）。 */
export interface TtsChapterCastItem {
  speakerId: string
  speakerName: string
  mentionCount: number
  dialogueCount: number
  voiceId?: string
  locked?: boolean
  /** 当前引擎没有命中已存的分引擎锁定（临时按画像规则分配）；旧引擎的锁仍在。 */
  lockMissingOnEngine?: boolean
}

/** `GET /tts/plan` 的完整值：一章的分片清单 + 选角摘要 + 缓存身份。 */
export interface TtsChapterPlan {
  planKey: string
  planVersion: number
  bookKey: string
  identityKey: string | null
  /** 角色图谱的存储键（强身份 = identityKey；弱身份 = `book-<hash>`）。计划磁盘缓存与删书清理
   *  以它为根，和 `tts-graph/<storageKey>.json` 同键；缺席 = 旧调用方（按 identityKey/bookKey 回退）。 */
  storageKey?: string
  chapterIndex: number
  effectiveTier: TtsEngineTier
  mode: TtsMode
  profileFingerprint: string
  fragments: TtsPlanFragment[]
  castSummary: TtsChapterCastItem[]
  collisionBudgetExceeded?: boolean
  directorPending?: boolean
  generatedAt: number
}

/** 音色特征向量：选角面按语种池内的性别/年龄/温度/能量拟合（`featureSource` 标记来源）。 */
export interface TtsVoiceFeatureVector {
  gender: number
  age: number
  warmth: number
  energy: number
  featureSource: TtsFeatureSource
}

// ── 有声剧选角面（/tts/cast 与用户纠错账）──────────────────────────────

/** 图谱里的角色层级（选角保护 MAIN、章内临时角色恒 EXTRA）。 */
export type TtsCastRoleTier = 'main' | 'supporting' | 'extra'

/** 年龄线索（与 Node 半规划器 `EntityAgeHint` 同一张表；wire 独立声明，浏览器半不 import 服务层）。 */
export type TtsCastAgeHint = 'child' | 'teen' | 'adult' | 'elder' | 'unknown'

/** 一条可持久化的用户约束种类（`age` 只由规则 / 导演产生，不给用户写口）。 */
export type TtsCastWritableConstraintKind = 'speaker-override' | 'alias' | 'not-same' | 'gender' | 'exclude-entity'
/** 图谱里可能出现的约束种类（读面比写口宽：规则 / 导演产生的 age 也要如实投影）。 */
export type TtsCastConstraintKind = TtsCastWritableConstraintKind | 'age'

/** 选角视图里的一个角色（book 级图谱投影 + 当前引擎的音色/锁定状态）。 */
export interface TtsCastEntityView {
  entityId: string
  displayName: string
  aliases: string[]
  mentionCount: number
  dialogueCount: number
  genderScore: number
  /** 显式性别覆盖（user / director）；null = 当前只有规则推断。切换性别时据此区分循环起点。 */
  genderOverride: TtsCastGender | null
  ageHint: TtsCastAgeHint
  roleTier: TtsCastRoleTier
  /** 当前引擎上的锁定音色；null = 没有锁。 */
  voiceId: string | null
  locked: boolean
  /** 本书在别的引擎上锁过，但当前引擎没命中（切回旧引擎原锁仍在）。 */
  lockMissingOnEngine: boolean
  /**
   * 是否够格进演员表主表（视图层判据，见 `services/tts/graph/entity-admission.ts`）：
   * 说过话 / 被提过两次 / 用户锁过音色或用约束引用过。false = 未确认，界面另置。
   */
  admitted: boolean
}

/** 用户纠错账的一行（weight 不投：JSON 装不下 Infinity，且界面按 source 说话）。 */
export interface TtsCastConstraintView {
  id: string
  kind: TtsCastConstraintKind
  a: string
  b: string | null
  value: string | null
  chapterIndex: number | null
  fragmentId: string | null
  source: 'rule' | 'user' | 'director'
}

/** 一本疑似「同一本书改了书名」的只读候选：只提示，不合并，不参与身份键。 */
export interface TtsTitleRewriteSuggestion {
  storageKey: string
  title: string
  author: string
}

/** `POST /tts/cast/organize` 的请求体：用已选导演模型整理本书演员表与当前章对白。 */
export interface TtsCastOrganizeBody {
  bookKey: string
  engine: string
  chapterIndex?: number
}

/** 一次 AI 整理演员表的五类调整计数。 */
export interface TtsCastOrganizeSummary {
  addedEntities: number
  mergedAliases: number
  excludedEntities: number
  updatedGenders: number
  patchedFragments: number
}

/** `POST /tts/cast/organize` 的回执：最新选角视图 + 本次整理计数。 */
export interface TtsCastOrganizeResult {
  view: TtsBookCastView
  summary: TtsCastOrganizeSummary
}

/** `GET/PUT /tts/cast` 与 `POST /tts/cast/constraint` 的完整值（写完返回最新视图）。 */
export interface TtsBookCastView {
  identity: BookIdentity
  storageKey: string
  graphRevision: number
  mode: TtsMode
  narratorVoiceId: string | null
  entities: TtsCastEntityView[]
  constraints: TtsCastConstraintView[]
  /**
   * 已录入角色图谱的章数（`recordedChapterHashes` 条目数）：按已生成过章计划并解析入图的章计
   * （含章尾预解析的下一章），不是全书人物表。读它才知道「这张演员表基于多少内容」。
   */
  chaptersRecorded: number
  /** 同作者下书名存在前缀 / 包含关系的其它图谱；只供改名提示，绝不静默合并。 */
  titleRewriteSuggestions: TtsTitleRewriteSuggestion[]
}

// ── 整章有声剧导出（后台任务读面）──────────────────────────────────────

/** 一次整章导出的快照：进度、告警、结构化失败码与下载键都在这一份里。`dl` 不另开第二个读口。 */
export interface TtsDramaExportView {
  id: string
  bookKey: string
  chapterIndex: number
  engineId: string
  phase: 'running' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  /** 导出告警（单片旁白兜底、MP3 静音省略等）：失败半径 = 那一片，不阻断整章。 */
  warnings: string[]
  /** `phase === 'failed'` 时的可行动原因与稳定错误码（混编 / 格式不一致 / 空章等）。 */
  error?: string
  errorCode?: string
  /** 完成后的下载键（= 任务 id）与文件名；失败 / 取消缺席。 */
  downloadKey?: string
  fileName?: string
  mediaType?: string
  byteLength?: number
  startedAt: number
  finishedAt?: number
}

/** `POST /tts/drama-export` 的请求体：整章定位 + 可选旁白音色 / 模式。 */
export interface TtsDramaExportStartBody {
  bookKey: string
  chapterIndex: number
  engineId: string
  voice?: string
  mode?: TtsMode
}

/** 跨源书身份：规范化书名 + 作者。弱身份（占位作者/空书名）`key = null`，退回条目身份、不跨源合并。 */
export interface BookIdentity {
  key: string | null
  title: string
  author: string
  schemaVersion: number
}

// ── 本地图文面（EPUB 导入；身份锚在保留源 id LOCAL_SOURCE_ID）──────────────────────
// 图文正文、目录导航与导入回执的唯一跨半形状：Node 半导入/读取与浏览器半阅读器/书架消费同一份。

/** 图文树元素白名单（唯一字面量来源）：原书 b/i 与结构容器在导入期已规范为 strong/em/div；认不出的标签在导入期拒或降级，这里不兜底。 */
export type ContentTag =
  | 'p' | 'div' | 'span' | 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  | 'strong' | 'em' | 'ul' | 'ol' | 'li' | 'blockquote' | 'pre' | 'code'
  | 'sup' | 'sub' | 'table' | 'caption' | 'thead' | 'tbody' | 'tfoot'
  | 'tr' | 'th' | 'td'

/** 阅读目标：主序列章（章号 + 可空锚点）或补充文档（文档 ID + 可空锚点）。分两支而非「章号文档 ID 都可空」——
 *  补充文档不在阅读流、不计章数，合成一支会让「书里第几章」到处可空。锚点 null = 整个目标。 */
export type ReadingTarget =
  | { kind: 'chapter'; index: number; anchorId: string | null }
  | { kind: 'supplement'; documentId: string; anchorId: string | null }

/** 补充文档目标（supplement 分支）：注释面板与阅读场景共用；主序列目标在类型上进不来。 */
export type SupplementTarget = Extract<ReadingTarget, { kind: 'supplement' }>

/** 图文节点：六类，带稳定节点 ID 的是白名单元素、图片、链接、换行与分隔线。不携带任意属性字典——只按种类保留
 *  明确字段（start 只对 ol、value 只对 li、rowSpan/colSpan 只对单元格，其余 null）。不设通用 attributes 袋是安全
 *  边界：原书未净化属性上 wire 就有被展开进 DOM 的机会。`id` 是导入期生成的 opaque 稳定串，不是原书 ID。
 */
/** 内部链接角色（normal / noteref / backlink）。刻意具名而不埋字面量：铸造方按 `epub:type` 判、消费方阅读会话与
 *  视图都要引；两处各抄一份，加角色就只改到一边。 */
export type LinkRole = 'normal' | 'noteref' | 'backlink'

export type ContentNode =
  | { kind: 'text'; text: string }
  | {
      kind: 'element'; id: string; tag: ContentTag; children: ContentNode[]
      rowSpan: number | null; colSpan: number | null; start: number | null; value: number | null
    }
  | { kind: 'image'; id: string; resourceId: string; alt: string; width: number; height: number }
  | {
      kind: 'link'; id: string; target: ReadingTarget
      role: LinkRole; children: ContentNode[]
    }
  | { kind: 'break'; id: string }
  | { kind: 'rule'; id: string }

/** 章节正文：文字面是纯文本章（TXT/在线/存量缓存），图文面是导入期规范化后的树；不做自动猜测，客户端按 kind 分支。
 *  rich 不另存文字——第二份文本会与树分叉（导出/AI/阅读器读到不同正文）。 */
export type ChapterContent =
  | { kind: 'text'; text: string }
  | { kind: 'rich'; documentId: string; nodes: ContentNode[] }

/** 目录条目：`target` 为 null 只用于有子节点的分组标题（如只有卷名）。叶条目指向「阅读单元 + 文档内锚点」；
 *  同一 XHTML 的多个锚点是各自跳转的条目，不复制成多章。 */
export interface NavigationItem {
  id: string
  label: string
  target: ReadingTarget | null
  children: NavigationItem[]
}

/** 目录读面两列表：`chapters` 是线性阅读序列（进度/逐章 API/导出范围按它），`items` 是展示树；两者不一一对应——
 *  界面与导入说明都不得宣称叶条数 = 章数。 */
export interface BookNavigation {
  chapters: ChapterEntry[]
  items: NavigationItem[]
}

/** 线性目录 → 平面导航树（唯一实现）：无原生目录的书（本地 TXT、在线源）逐章一叶、无分组；`id` 是稳定 opaque 串
 *  （`t<章号>`），客户端只当列表 key。EPUB 不走这里（树在导入期建好并持久化）。 */
export function planarNavigation(chapters: ChapterEntry[]): NavigationItem[] {
  return chapters.map((c, i) => ({
    id: `t${i}`,
    label: c.name,
    target: { kind: 'chapter', index: i, anchorId: null },
    children: [],
  }))
}

/** 导入告警：`resource` 是书内逻辑名（离书即无意义），不含主机绝对路径与磁盘布局 */
export interface LocalImportWarning {
  code: string
  message: string
  resource: string | null
}

/** 本地导入回执：`ShelfBook` + 章数/格式/编码/告警；`encoding=null` = 不适用（EPUB 各文档可能各自编码）。 */
export type LocalImportResponse = ShelfBook & {
  chapterCount: number
  format: 'txt' | 'epub'
  encoding: string | null
  warnings: LocalImportWarning[]
}

// ── 回执与读面信封（跨面的响应 value）──────────────────────────────────
// 这里只收**跨面**的响应形状，命名族 = `Job*` / `*Receipt` / `*Envelope` / `*Report`：起任务回执
// （`JobStarted`）、任务 / 搜索 / 发现状态读面与 health 读面（`JobEnvelope` / `HealthReport`）、
// 写回执（`BatchUpdated` / `BatchRemoved` / `RemoveReceipt` / `CancelReceipt` / `EnabledReceipt` /
// `AiSearchReceipt`）、登录面结局投影（`AuthSavedReceipt` / `RunLoginReceipt` / `LoginActionReceipt`）。
// 两半与服务层只准消费这里的定义，谁手抄一份谁就是第二主人（改名两半编译全绿、回执悄悄变哑的事故
// 就出在这层）。边界：具名实体值与**随面走的面内回执**不进这里——`SourcePublic[]` / `ProbeResult` /
// `ShelfEntry` 等实体各住自己那一面，`TtsEngineImportReceipt` / `SynthesisReceipt` 这类面内回执也随面住。

/** 起任务回执：五条起任务路由（sources/import、sources/batch-probe、search/job、explore/list、
 *  explore/list/more）同一个形状——回执只带任务号，读面另走状态读口。 */
export interface JobStarted { jobId: string }

/** 状态读面信封：三条状态读口与两条 SSE 流的帧体同形（`{ job }` 信封）。`job: null` = 服务端说
 *  「此刻没有这一轮」，与「读失败」不是一件事。 */
export interface JobEnvelope<T> { job: T | null }

/** 批写回执：这次批写落到几行（sources/batch-enabled、sources/batch-ai-search；未知 id 不计）。 */
export interface BatchUpdated { updated: number }

/** 批删回执：这趟删掉几行（sources/batch-delete 与 shelf 批删同形）。 */
export interface BatchRemoved { removed: number }

/** 单删回执：删到一行才 `true`（删源 / 删书 / 删本地书 / 删引擎同形同口径：未知 id 静默 `false`）。 */
export interface RemoveReceipt { removed: boolean }

/** 停止回执：这次停止有没有落到运行中的搜索任务上（没任务可停 = `false`，不是故障）。 */
export interface CancelReceipt { cancelled: boolean }

/** 单源启停写回执：原样回显写入的目标状态。 */
export interface EnabledReceipt { enabled: boolean }

/** 单源 AI 标记写回执：原样回显写入的目标状态。 */
export interface AiSearchReceipt { aiSearch: boolean }

/** health 读面：`name` 是客户端认插件的身份（固定 `dsh-novel`，改名是破坏性契约变更）；
 *  `apiVersion` 是响应形状的代数，形状不兼容变化才 +1。 */
export interface HealthReport { name: 'dsh-novel'; apiVersion: number }

/** 登录态已落盘回执（run-login 的 JS 形态、loginInfo 录入、cookie 录入三处同值）。 */
export interface AuthSavedReceipt { auth: true }

/** run-login 结局投影（服务层 `LoginOutcome` 翻上 wire 的那一面）：URL 形态回传地址给 UI 开新页，
 *  JS 形态已落盘。`no-login-url` / `empty-output` 不是值——路由翻 400 / 422。 */
export type RunLoginReceipt = { mode: 'manual'; loginUrl: string } | AuthSavedReceipt

/** login-action 结局投影：外链动作回传地址（UI 开新页），脚本动作已执行完。 */
export type LoginActionReceipt = { mode: 'external'; url: string } | { mode: 'script' }

// ── 信封与错误 ──────────────────────────────────────────────────────────

/** 统一失败信封的 error 载荷（引擎错误带段级定位 segment） */
export interface ApiErrorBody {
  code: string
  message: string
  segment?: { facet: string; segmentIndex: number; segmentRaw: string }
}

/** 统一信封：成功 `{ ok: true, value }`；失败 `{ ok: false, error }` */
export interface ApiEnvelope<T> {
  ok: boolean
  value?: T
  error?: ApiErrorBody
}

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
  /** 本地 EPUB 的三条读口（都带 `id=bookKey`）：补充文档 / 资源流 / 导入说明 */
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
export interface RouteTarget<M extends HttpMethod = HttpMethod> { method: M; path: string }
/** 双形态路由：`path` 是 `segs` 的 join 投影，api 匹配器收请求切出的段后拿 `path` 等值比对；表里的 `segs` 不进匹配
 *  （只做结构自洽校验）。method 用字面量泛型保留，tsc 能挡住「把 GET 交给 apiSend」。 */
export interface Route<M extends HttpMethod = HttpMethod> extends RouteTarget<M> { segs: string[] }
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
  /** 停止本轮聚合搜索：只停「还要去搜的源」，已搜出的命中一律保留（读面照旧可读） */
  searchJobCancel: route('POST', SEG.search, SEG.jobCancel),
  /** 按源列出的分类入口清单（本地派生，零网络请求，只出标题） */
  exploreKinds: route('GET', SEG.explore, SEG.kinds),
  /** 提交一轮分类抓取 */
  exploreList: route('POST', SEG.explore, SEG.list),
  /** 续页：把当前这一轮再打一页（同一轮 id）；没有源还能再要时回 409，「加载更多」钮据此收掉。 */
  exploreListMore: route('POST', SEG.explore, SEG.list, SEG.more),
  /** 分类轮次的全量快照（无游标——快照形状见 ExploreSnapshot 的注释） */
  exploreListStatus: route('GET', SEG.explore, SEG.list, SEG.jobStatus),
  /** 分类轮次的状态信号流（SSE，每帧一份全量快照） */
  exploreListStream: route('GET', SEG.explore, SEG.list, SEG.jobStream),
  book: route('GET', SEG.book),
  toc: route('GET', SEG.toc),
  chapter: route('GET', SEG.chapter),
  /** 目录导航：`chapters` 线性（与 toc 同形）+ `items` 展示树（EPUB 原生 nav/NCX，其他书由 toc 派生）；入参沿用 toc 的 sourceId+url。 */
  navigation: route('GET', SEG.navigation),
  shelf: route('GET', SEG.shelf),
  /** 书架批量删除：body `{ keys }`（bookKey 走 JSON body，无需编码）；一趟删一批，本地书连带删副本 invariant 同单删。 */
  shelfBatchDelete: route('POST', SEG.shelf, SEG.batchDelete),
  exportBook: route('GET', SEG.export),
  localImport: route('POST', SEG.local, SEG.import),
  local: route('DELETE', SEG.local),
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
  /** 取消运行中的导出：在途合成经 AbortSignal 立即停，取消后不产下载键。 */
  ttsDramaExportCancel: route('POST', SEG.tts, SEG.dramaExport, SEG.cancel),
  /** 完成品下载：query 键 `key`（= 任务 id）；未知/过期 key 在发头前 404。 */
  ttsDramaExportAudio: route('GET', SEG.tts, SEG.dramaExport, SEG.audio),
} as const

/** 参数操作：方法与路径构造同住一行；id 是注册表 uuid（无需编码），bookKey 是 URL / local:<uuid>，必须编码。 */
export interface ParamOperation<A extends unknown[], M extends WriteMethod = WriteMethod> {
  readonly method: M
  path(...args: A): string
  at(...args: A): RouteTarget<M>
}

function paramOp<M extends WriteMethod, A extends unknown[]>(
  method: M, path: (...args: A) => string,
): ParamOperation<A, M> {
  return { method, path, at: (...args) => ({ method, path: path(...args) }) }
}

const shelfKeyPath = (bookKey: string): string => `${ROUTES.shelf.path}/${encodeURIComponent(bookKey)}`

/** 引擎 id 含 `:`（`http:<uuid>`），进路径段必须编码（同 `shelfKeyPath`）；静态 `tts/engines/import` 先于本模式匹配。 */
const ttsEnginePath = (id: string): string =>
  `${ROUTES.ttsEngines.path}/${encodeURIComponent(id)}`

export const paramOps = {
  sourceProbe: paramOp('POST', (id: string) => `${ROUTES.sources.path}/${id}/${SEG.probe}`),
  sourceEnabled: paramOp('POST', (id: string) => `${ROUTES.sources.path}/${id}/${SEG.enabled}`),
  sourceAiSearch: paramOp('POST', (id: string) => `${ROUTES.sources.path}/${id}/${SEG.aiSearch}`),
  sourceAuth: paramOp('POST', (id: string) => `${ROUTES.sources.path}/${id}/${SEG.auth}`),
  sourceDelete: paramOp('DELETE', (id: string) => `${ROUTES.sources.path}/${id}`),
  shelfPut: paramOp('PUT', shelfKeyPath),
  shelfDelete: paramOp('DELETE', shelfKeyPath),
  /** 朗读引擎的新增/更新（PUT，id 是身份）与删除（未知 id 静默 removed:false） */
  ttsEnginePut: paramOp('PUT', ttsEnginePath),
  ttsEngineDelete: paramOp('DELETE', ttsEnginePath),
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
  /** 本地三种读口（document/resource/warnings）的第二个 query 参数——`id` 一律是 bookKey（与 `DELETE local?id=` 同名；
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
export interface SourceUrlParams { sourceId: string; url: string }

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
  navigation: (p: SourceUrlParams): string =>
    `${ROUTES.navigation.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url })}`,
  exportBook: (p: SourceUrlParams & { title?: string; from?: number; to?: number }): string =>
    `${ROUTES.exportBook.path}?${encodeQuery({ [PARAMS.sourceId]: p.sourceId, [PARAMS.url]: p.url, [PARAMS.title]: p.title, [PARAMS.from]: p.from, [PARAMS.to]: p.to })}`,
  localImport: (p: { name: string }): string =>
    `${ROUTES.localImport.path}?${encodeQuery({ [PARAMS.name]: p.name })}`,
  localDelete: (p: { id: string }): string =>
    `${ROUTES.local.path}?${encodeQuery({ [PARAMS.id]: p.id })}`,
  /** 本地三条读口：`id` 一律是 bookKey（本地书身份），第二个参数各自归 PARAMS 单点 */
  localDocument: (p: { id: string; documentId: string }): string =>
    `${ROUTES.localDocument.path}?${encodeQuery({ [PARAMS.id]: p.id, [PARAMS.documentId]: p.documentId })}`,
  localResource: (p: { id: string; resourceId: string }): string =>
    `${ROUTES.localResource.path}?${encodeQuery({ [PARAMS.id]: p.id, [PARAMS.resourceId]: p.resourceId })}`,
  localWarnings: (p: { id: string }): string =>
    `${ROUTES.localWarnings.path}?${encodeQuery({ [PARAMS.id]: p.id })}`,
  /** 合成音频读口：`key` 是合成回执里那枚缓存键（不透明串，编码后当查询参数） */
  ttsAudio: (p: { key: string }): string =>
    `${ROUTES.ttsAudio.path}?${encodeQuery({ [PARAMS.key]: p.key })}`,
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
  /** 选角视图读口：书身份 + 引擎（音色锁定按引擎分账）。 */
  ttsCast: (p: { bookKey: string; engineId: string }): string =>
    `${ROUTES.ttsCastGet.path}?${encodeQuery({
      [PARAMS.bookKey]: p.bookKey,
      [PARAMS.engine]: p.engineId,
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

// ── 写路由的 body：字段名、构造器、读口同源 ────────────────────────────
// 所有写路由的键名都必须有主人：wire 单点承诺 body 构造器与读口成对，两者同住这里（答的是同一件事
// 「这个 body 长什么样」），分家就生成两份抄本。本文件 inline 进 client bundle，以下全部零运行时依赖。

/** 引擎文本位的 body 键名（值 = 键名本身）：与 `TTS_ENGINE_TEXT_FIELDS` 同源，不另抄七行。 */
const TTS_ENGINE_TEXT_BODY = Object.fromEntries(
  TTS_ENGINE_TEXT_FIELDS.map((field) => [field, field] as const),
) as { readonly [K in TtsEngineTextField]: K }

/** body 字段名（只列 query 那侧没有的词）。与 `PARAMS` 撞上的业务名词沿用 `PARAMS`，不造第二个字面量——
 *  body 与 query 是两条轴，同名是语义一致。 */
export const BODY = {
  ...TTS_ENGINE_TEXT_BODY,
  files: 'files',
  text: 'text',
  ids: 'ids',
  keys: 'keys',
  enabled: 'enabled',
  aiSearch: 'aiSearch',
  patch: 'patch',
  progress: 'progress',
  chapterIndex: 'chapterIndex',
  offsetRatio: 'offsetRatio',
  /** 听书细节轨（`ShelfBook.listen` 的写口）：段号 + 播放参数；章 + 比例的共用位置不在这里 */
  listen: 'listen',
  paragraphIndex: 'paragraphIndex',
  engineId: 'engineId',
  voice: 'voice',
  rate: 'rate',
  volume: 'volume',
  /** 分片合成的可选三格：语气指令 / 旁白兜底音色 / 说话人审计身份（都不进缓存键的源身份） */
  instruction: 'instruction',
  fallbackVoice: 'fallbackVoice',
  speakerId: 'speakerId',
  /** 选角写口：旁白音色 / 模式沿用 `PARAMS.mode`；音色锁是 `{ entityId, voiceId }` 单条。 */
  narratorVoiceId: 'narratorVoiceId',
  voiceLock: 'voiceLock',
  entityId: 'entityId',
  voiceId: 'voiceId',
  /** 纠错账写口：动作 + 可选 constraintId / constraint 体。 */
  action: 'action',
  constraintId: 'constraintId',
  constraint: 'constraint',
  a: 'a',
  b: 'b',
  value: 'value',
  fragmentId: 'fragmentId',
  runLogin: 'runLogin',
  loginAction: 'loginAction',
  cookies: 'cookies',
  headers: 'headers',
  loginInfo: 'loginInfo',
  /** 引擎订阅导入的两条来路（恰一）：粘贴 JSON / 拉取 URL；URL 位沿用 `PARAMS.url`。 */
  json: 'json',
  /** 引擎音色表（订阅数据）：put 可整组替换，缺席 = 保留盘上那份 */
  voices: 'voices',
  /** 只写凭据槽（`TtsEngineInput.auth` = cookies/headers/loginInfo 三键）：投影永远读不回来 */
  auth: 'auth',
} as const

/** body 形状不符（缺字段、类型错、空数组）。消息文本就是给终端用户的 400 说明：判据住这里，状态码归传输层（`ADR-0016`）。 */
export class BodyShapeError extends Error {}

function bodyBad(message: string): never {
  throw new BodyShapeError(message)
}

/** 非空 string[] 的读法（批路由共用一条尺；字段名只进消息不进判据） */
function readIdList(body: Record<string, unknown> | null, field: string): string[] {
  const v = body?.[field]
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string')) {
    bodyBad(`body 需为非空 { ${field}: string[] }`)
  }
  return v
}

/** 必填串位（去空白后非空才算在场）：缺席/非串/全空白同值 → 点名缺哪个字段 */
function readRequiredText(body: Record<string, unknown> | null, field: string): string {
  const v = body?.[field]
  const t = typeof v === 'string' ? v.trim() : ''
  if (t === '') bodyBad(`缺 body 字段 ${field}`)
  return t
}

/** 可选串位：缺席原样缺席（不补空串）；在场但不是串 → 400 点名。返回原值不 trim（规整归消费方）。 */
function readOptionalText(body: Record<string, unknown> | null, field: string): string | undefined {
  const v = body?.[field]
  if (v === undefined) return undefined
  if (typeof v !== 'string') bodyBad(`body.${field} 需为 string`)
  return v
}

/** 一条导入文件：`name` 是上传文件名（粘贴那路给标签），坏文件由导入任务在 `fileErrors` 点名；`text` 是原文，解析归服务端。 */
export interface ImportFileBody { name: string; text: string }

/** `PUT /tts/cast` 的形状：书 + 引擎定位，可选旁白音色 / 模式 / 单条音色锁。 */
export interface TtsCastPutBody {
  bookKey: string
  engine: string
  narratorVoiceId?: string
  mode?: TtsMode
  voiceLock?: { entityId: string; voiceId: string | null }
}

/** 纠错账写口的一条约束（只收用户可写的四种；`age` 不给写口）。 */
export interface TtsCastConstraintInput {
  kind: TtsCastWritableConstraintKind
  a: string
  b?: string
  value?: string
  chapterIndex?: number
  fragmentId?: string
}

/** `POST /tts/cast/constraint` 的形状：`add` 带 constraint（可选固定 id），`remove` 带 constraintId。 */
export interface TtsCastConstraintBody {
  bookKey: string
  engine: string
  action: 'add' | 'remove'
  constraintId?: string
  constraint?: TtsCastConstraintInput
}

/** 写路由 body 的构造器（浏览器半唯一出口）与读口（Node 半唯一入口），成对读：`readBodies.x(bodies.x(v))` 必须原样回 v
 *  （wire-builders 测试逐条钉）。 */
export const bodies = {
  import: (files: ImportFileBody[]): Record<string, unknown> => ({ [BODY.files]: files }),
  ids: (ids: string[]): Record<string, unknown> => ({ [BODY.ids]: ids }),
  keys: (keys: string[]): Record<string, unknown> => ({ [BODY.keys]: keys }),
  enabled: (enabled: boolean): Record<string, unknown> => ({ [BODY.enabled]: enabled }),
  aiSearch: (aiSearch: boolean): Record<string, unknown> => ({ [BODY.aiSearch]: aiSearch }),
  batchEnabled: (ids: string[], enabled: boolean): Record<string, unknown> =>
    ({ [BODY.ids]: ids, [BODY.enabled]: enabled }),
  batchAiSearch: (ids: string[], aiSearch: boolean): Record<string, unknown> =>
    ({ [BODY.ids]: ids, [BODY.aiSearch]: aiSearch }),
  searchJob: (keyword: string, sourceIds?: string[]): Record<string, unknown> =>
    ({ [PARAMS.keyword]: keyword, ...(sourceIds === undefined ? {} : { [PARAMS.sourceIds]: sourceIds }) }),
  exploreList: (sourceId: string, kind: string): Record<string, unknown> =>
    ({ [PARAMS.sourceId]: sourceId, [PARAMS.kind]: kind }),
  runLogin: (): Record<string, unknown> => ({ [BODY.runLogin]: true }),
  loginAction: (name: string): Record<string, unknown> => ({ [BODY.loginAction]: name }),
  authCookies: (
    cookies: Record<string, string>,
    headers?: Record<string, string>,
    loginInfo?: Record<string, string>,
  ): Record<string, unknown> => ({
    [BODY.cookies]: cookies,
    ...(headers === undefined ? {} : { [BODY.headers]: headers }),
    ...(loginInfo === undefined ? {} : { [BODY.loginInfo]: loginInfo }),
  }),
  authLoginInfo: (loginInfo: Record<string, string>): Record<string, unknown> =>
    ({ [BODY.loginInfo]: loginInfo }),
  /** ① title 形态=加书。字段集只由 `SHELF_META` 决定（调用方交命中 + sourceId，认不出的键由 `pickShelfMeta` 整键丢）；
   *  入参与门面 `shelfAdd` 同一张表的两端。null/undefined 一律缺键（`{...existing, ...input}` 下 `: undefined` 会抹掉
   *  已有元数据）；sourceId/title 必填后写，断言只剥类型面的可空。
   */
  shelfAdd: (sourceId: string, meta: ShelfMetaPatch & { title: string }):
    { sourceId: string; title: string } & Record<string, string | number> => {
    const picked = pickShelfMeta({ ...meta, sourceId }) as Record<string, string | number>
    return { ...picked, sourceId, title: meta.title }
  },
  /** ② progress 形态=更新进度（值域门与缺席抛 `BookNotOnShelfError` 归门面；400 与文案归 dispatch 的 `shelfUpdate`）。 */
  shelfProgress: (chapterIndex: number, offsetRatio: number): Record<string, unknown> =>
    ({ [BODY.progress]: { [BODY.chapterIndex]: chapterIndex, [BODY.offsetRatio]: offsetRatio } }),
  /** ③ listen 形态=存听书位置（单对象入参：六个字段同属一条记录）。值域门与缺席归门面 `shelfSaveListen`；
   *  400 与文案归 `shelfUpdate`。 */
  shelfListen: (p: ListenState): Record<string, unknown> =>
    ({ [BODY.listen]: {
      [BODY.chapterIndex]: p.chapterIndex,
      [BODY.paragraphIndex]: p.paragraphIndex,
      [BODY.engineId]: p.engineId,
      [BODY.voice]: p.voice,
      [BODY.rate]: p.rate,
      [BODY.volume]: p.volume,
    } }),
  /** ④ patch 形态=对在架书打补丁：字段缺省/null 一律不出现在 body（缺席键保值——回写 totalChapters 只发一个字段）。取舍同走 `pickShelfMeta`。 */
  shelfPatch: (p: ShelfMetaPatch): Record<string, unknown> =>
    ({ [BODY.patch]: pickShelfMeta(p) }),
  /** ⑤ 段合成：一段正文 + 引擎/音色/语速；`voice` 缺席 = 该源不用音色（不编「默认音色」替身）。
   *  三格只在调用方真给了时才落键（缺席即缺席，旧调用方与旧缓存键不受影响）。 */
  ttsSynthesize: (p: SynthesisRequest): Record<string, unknown> => ({
    [BODY.engineId]: p.engineId,
    [BODY.text]: p.text,
    [BODY.rate]: p.rate,
    ...(p.voice === undefined ? {} : { [BODY.voice]: p.voice }),
    ...(p.instruction === undefined ? {} : { [BODY.instruction]: p.instruction }),
    ...(p.fallbackVoice === undefined ? {} : { [BODY.fallbackVoice]: p.fallbackVoice }),
    ...(p.speakerId === undefined ? {} : { [BODY.speakerId]: p.speakerId }),
  }),
  /** ⑥ 引擎订阅导入：两条来路恰写一位；「恰一」的裁决归读口，构造器只落位在场的那位。 */
  ttsEnginesImport: (p: { json?: string; url?: string }): Record<string, unknown> => ({
    ...(p.json === undefined ? {} : { [BODY.json]: p.json }),
    ...(p.url === undefined ? {} : { [PARAMS.url]: p.url }),
  }),
  /** ⑦ 引擎新增/更新 body：可编辑字段原样落位。id 不在 body（身份/路径参数）；注册表盖章的位也不进写口；`auth` 只写，
   *  投影读不回来；三个文本位按 `TTS_ENGINE_TEXT_FIELDS` 派生；`voices` 在场才带。 */
  ttsEnginePut: (p: TtsEngineInput): Record<string, unknown> => ({
    [PARAMS.name]: p.name,
    [PARAMS.url]: p.url,
    ...Object.fromEntries(
      TTS_ENGINE_TEXT_FIELDS
        .filter((field) => p[field] !== undefined)
        .map((field) => [BODY[field], p[field]] as const),
    ),
    ...(p.voices === undefined ? {} : { [BODY.voices]: p.voices }),
    ...(p.auth === undefined ? {} : { [BODY.auth]: {
      [BODY.cookies]: p.auth.cookies,
      ...(p.auth.headers === undefined ? {} : { [BODY.headers]: p.auth.headers }),
      ...(p.auth.loginInfo === undefined ? {} : { [BODY.loginInfo]: p.auth.loginInfo }),
    } }),
  }),
  /** ⑧ 选角写口：书/引擎必填；其余可空位缺席即不落键（PUT 只改给了的字段）。 */
  ttsCastPut: (p: TtsCastPutBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    ...(p.narratorVoiceId === undefined ? {} : { [BODY.narratorVoiceId]: p.narratorVoiceId }),
    ...(p.mode === undefined ? {} : { [PARAMS.mode]: p.mode }),
    ...(p.voiceLock === undefined ? {} : { [BODY.voiceLock]: {
      [BODY.entityId]: p.voiceLock.entityId,
      [BODY.voiceId]: p.voiceLock.voiceId,
    } }),
  }),
  /** ⑨ 纠错账写口：add / remove 各落各的键；`constraint` 内部的键名只住 `BODY`。 */
  ttsCastConstraint: (p: TtsCastConstraintBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    [BODY.action]: p.action,
    ...(p.constraintId === undefined ? {} : { [BODY.constraintId]: p.constraintId }),
    ...(p.constraint === undefined ? {} : { [BODY.constraint]: {
      [PARAMS.kind]: p.constraint.kind,
      [BODY.a]: p.constraint.a,
      ...(p.constraint.b === undefined ? {} : { [BODY.b]: p.constraint.b }),
      ...(p.constraint.value === undefined ? {} : { [BODY.value]: p.constraint.value }),
      ...(p.constraint.chapterIndex === undefined ? {} : { [BODY.chapterIndex]: p.constraint.chapterIndex }),
      ...(p.constraint.fragmentId === undefined ? {} : { [BODY.fragmentId]: p.constraint.fragmentId }),
    } }),
  }),
  /** ⑩ 整章有声剧导出：书/章/引擎必填；旁白音色与模式缺席即不落键（由门面取书级偏好/缺省）。 */
  ttsDramaExport: (p: TtsDramaExportStartBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.chapter]: p.chapterIndex,
    [PARAMS.engine]: p.engineId,
    ...(p.voice === undefined ? {} : { [PARAMS.voice]: p.voice }),
    ...(p.mode === undefined ? {} : { [PARAMS.mode]: p.mode }),
  }),
  /** ⑪ AI 整理演员表：书与引擎必填；可选指定参考章号。 */
  ttsCastOrganize: (p: TtsCastOrganizeBody): Record<string, unknown> => ({
    [PARAMS.bookKey]: p.bookKey,
    [PARAMS.engine]: p.engine,
    ...(p.chapterIndex === undefined ? {} : { [BODY.chapterIndex]: p.chapterIndex }),
  }),
} as const

/** 编译期绑定：表里每位都必须是 `TtsEngineInput` 的键——加表而写入口没接 = tsc 红。 */
type Assert<T extends true> = T
export type _PutTextFieldsBindInput = Assert<TtsEngineTextField extends keyof TtsEngineInput ? true : false>

/** 反向：可编辑位只有表里这三格；给写入口加非文本可编辑位而构造器/读口没接，编译期无声——这一向堵住。 */
export type _PutTextFieldsCoverInput = Assert<
  Exclude<keyof TtsEngineInput, 'name' | 'url' | 'auth' | 'voices'> extends TtsEngineTextField ? true : false
>

/** 对象位（cookie/header 表）：非对象、null、数组不算在场；值必须是字符串——混进对象/数字会原样进 SourceAuth，
 *  被 fetch 强转成垃圾出站头。形状错在边界处报。 */
function readRecordField(body: Record<string, unknown>, field: string): Record<string, string> | undefined {
  const v = body[field]
  if (v === undefined) return undefined
  if (typeof v !== 'object' || v === null || Array.isArray(v)
    || !Object.values(v).every((x) => typeof x === 'string')) bodyBad(`body 需为 { ${BODY.cookies}: Record<string,string>, ${BODY.headers}?: Record<string,string> }`)
  return v as Record<string, string>
}

/** 音色表形状判据（单点：引擎写口与订阅导入共用）：数组且逐项 `{ id, name }` 两格非空串才在场；形状不符 = 该键缺席
 *  （坏表整键不带）；空数组合法 = 整组清掉。在场时只投影 id/name（订阅可能带 lang 等额外键，落盘会让持久化形状长出
 *  本仓不消费的字段）。PUT 写口另加一道：在场但形状不符落 400（用户刚提交的数据不能静默丢）。
 */
export function readTtsVoices(value: unknown): TtsVoice[] | undefined {
  if (value === undefined) return undefined
  const itemOk = (x: unknown): boolean =>
    typeof x === 'object' && x !== null && !Array.isArray(x)
    && typeof (x as { id?: unknown }).id === 'string' && (x as { id: string }).id.trim() !== ''
    && typeof (x as { name?: unknown }).name === 'string' && (x as { name: string }).name.trim() !== ''
  if (!Array.isArray(value) || !value.every(itemOk)) return undefined
  return (value as TtsVoice[]).map((voice) => ({ id: voice.id, name: voice.name }))
}

/** `PUT shelf/:key` body 的字段事实（不裁决形态）：meta = 顶层认得出的书目元数据（空 title 是事实，不是缺席）；
 *  patch = body.patch 是对象才非 null；progress = 两键都是 number 才非 null；listen = 六键类型对才非 null
 *  （可空位必须是在场的 `string | null`）。四形态优先级与「皆无 → 400」是派发，归 dispatch 的 shelfPut 臂。
 */
export interface ShelfPutFields {
  meta: ShelfMetaPatch
  patch: ShelfMetaPatch | null
  progress: { chapterIndex: number; offsetRatio: number } | null
  listen: ListenState | null
}

export const readBodies = {
  /** 导入任务：`{ files: [{ name, text }] }`（全本多源导出是大包，上限归路由的读体） */
  import: (body: Record<string, unknown> | null): { files: ImportFileBody[] } => {
    const files = body?.[BODY.files]
    if (!Array.isArray(files) || files.length === 0
      || !files.every((f) => f !== null && typeof f === 'object'
        && typeof (f as Record<string, unknown>)[PARAMS.name] === 'string'
        && typeof (f as Record<string, unknown>)[BODY.text] === 'string')) {
      bodyBad(`body 需为非空 { ${BODY.files}: [{ ${PARAMS.name}, ${BODY.text} }] }`)
    }
    return { files: files as ImportFileBody[] }
  },
  /** 书源批路由的键集（id） */
  ids: (body: Record<string, unknown> | null): string[] => readIdList(body, BODY.ids),
  /** 书架批路由的键集（bookKey，与源 id 不同名，故字段名也不同） */
  keys: (body: Record<string, unknown> | null): string[] => readIdList(body, BODY.keys),
  /** 单源启停 */
  enabled: (body: Record<string, unknown> | null): boolean => {
    const v = body?.[BODY.enabled]
    if (typeof v !== 'boolean') bodyBad(`body 需为 { ${BODY.enabled}: boolean }`)
    return v
  },
  /** 单源 AI 搜索标记 */
  aiSearch: (body: Record<string, unknown> | null): boolean => {
    const v = body?.[BODY.aiSearch]
    if (typeof v !== 'boolean') bodyBad(`body 需为 { ${BODY.aiSearch}: boolean }`)
    return v
  },
  /** 批量启停：键集 + 目标状态 */
  batchEnabled: (body: Record<string, unknown> | null): { ids: string[]; enabled: boolean } => {
    const ids = readIdList(body, BODY.ids)
    const enabled = body?.[BODY.enabled]
    if (typeof enabled !== 'boolean') bodyBad(`body 需为非空 { ${BODY.ids}: string[], ${BODY.enabled}: boolean }`)
    return { ids, enabled }
  },
  /** 批量 AI 搜索标记：键集 + 目标状态 */
  batchAiSearch: (body: Record<string, unknown> | null): { ids: string[]; aiSearch: boolean } => {
    const ids = readIdList(body, BODY.ids)
    const aiSearch = body?.[BODY.aiSearch]
    if (typeof aiSearch !== 'boolean') bodyBad(`body 需为非空 { ${BODY.ids}: string[], ${BODY.aiSearch}: boolean }`)
    return { ids, aiSearch }
  },
  /** 聚合搜索提交：关键词必填，点名源可选（空数组按「没点名」走全参与集，不是「搜零家」） */
  searchJob: (body: Record<string, unknown> | null): { keyword: string; sourceIds?: string[] } => {
    const keyword = readRequiredText(body, PARAMS.keyword)
    const raw = body?.[PARAMS.sourceIds]
    if (raw !== undefined && (!Array.isArray(raw) || !raw.every((x) => typeof x === 'string'))) {
      bodyBad(`body.${PARAMS.sourceIds} 需为 string[]`)
    }
    return { keyword, ...(raw === undefined ? {} : { sourceIds: raw }) }
  },
  /** 分类轮次提交：两个点名都在 body 里（浏览轴是「先点名一个源、逛它自己的分类」，`ADR-0028`） */
  exploreList: (body: Record<string, unknown> | null): { sourceId: string; kind: string } => ({
    sourceId: readRequiredText(body, PARAMS.sourceId),
    kind: readRequiredText(body, PARAMS.kind),
  }),
  /** 登录面形态：`runLogin: true` 走源声明的登录规则；`loginAction: 行名` 跑按钮动作；否则 cookie / loginInfo 录入。判别只到形状层。 */
  auth: (body: Record<string, unknown> | null):
    | { mode: 'run-login' }
    | { mode: 'login-action'; name: string }
    | { mode: 'cookies'; cookies: Record<string, string>; headers?: Record<string, string>; loginInfo?: Record<string, string> }
    | { mode: 'login-info'; loginInfo: Record<string, string> } => {
    if (body?.[BODY.runLogin] === true) return { mode: 'run-login' }
    const b = body ?? {}
    const loginAction = b[BODY.loginAction]
    if (loginAction !== undefined) {
      if (typeof loginAction !== 'string' || loginAction.trim() === '') bodyBad(`body.${BODY.loginAction} 需为非空 string`)
      return { mode: 'login-action', name: loginAction }
    }
    const cookies = readRecordField(b, BODY.cookies)
    const loginInfo = readRecordField(b, BODY.loginInfo)
    if (cookies === undefined && loginInfo !== undefined) return { mode: 'login-info', loginInfo }
    if (cookies === undefined) bodyBad(`body 需为 { ${BODY.runLogin}: true } | { ${BODY.loginAction}: string } | { ${BODY.loginInfo}: Record<string,string> } | { ${BODY.cookies}: Record<string,string>, ${BODY.headers}?: Record<string,string>, ${BODY.loginInfo}?: Record<string,string> }`)
    const headers = readRecordField(b, BODY.headers)
    return {
      mode: 'cookies', cookies,
      ...(headers === undefined ? {} : { headers }),
      ...(loginInfo === undefined ? {} : { loginInfo }),
    }
  },
  /** 书架 PUT 的字段事实读口：只做字段集类型判别，不裁决形态（非空 title 才算加书、四形态皆无 → 400 归 dispatch）。
   *  全空 body 回空事实，由传输层决定报什么。 */
  shelfPut: (body: Record<string, unknown> | null): ShelfPutFields => {
    const b = body ?? {}
    const patch = b[BODY.patch]
    const progress = b[BODY.progress]
    const p = progress !== null && typeof progress === 'object' ? progress as Record<string, unknown> : null
    const listen = b[BODY.listen]
    const l = listen !== null && typeof listen === 'object' ? listen as Record<string, unknown> : null
    // 可空位（引擎/音色）必须是在场的 `string | null`；缺键不是 null——形状不完整回 null 事实，由 dispatch 落 400。
    const nullableText = (v: unknown): v is string | null => v === null || typeof v === 'string'
    return {
      meta: pickShelfMeta(b),
      patch: patch !== null && typeof patch === 'object' ? pickShelfMeta(patch as Record<string, unknown>) : null,
      progress: p !== null && typeof p[BODY.chapterIndex] === 'number' && typeof p[BODY.offsetRatio] === 'number'
        ? { chapterIndex: p[BODY.chapterIndex] as number, offsetRatio: p[BODY.offsetRatio] as number }
        : null,
      listen: l !== null
        && typeof l[BODY.chapterIndex] === 'number'
        && typeof l[BODY.paragraphIndex] === 'number'
        && typeof l[BODY.rate] === 'number'
        && typeof l[BODY.volume] === 'number'
        && nullableText(l[BODY.engineId])
        && nullableText(l[BODY.voice])
        ? {
            chapterIndex: l[BODY.chapterIndex] as number,
            paragraphIndex: l[BODY.paragraphIndex] as number,
            engineId: l[BODY.engineId] as string | null,
            voice: l[BODY.voice] as string | null,
            rate: l[BODY.rate] as number,
            volume: l[BODY.volume] as number,
          }
        : null,
    }
  },
  /** 段合成：三必填位（engineId/text/rate）+ 可选音色与三格。`rate` 只过有限数——范围是播放侧与引擎的事；
   *  可选串位限长 500（参数错误在契约边界报 400，不把超长指令带进上游请求）。 */
  ttsSynthesize: (body: Record<string, unknown> | null): SynthesisRequest => {
    const engineId = readRequiredText(body, BODY.engineId)
    const text = readRequiredText(body, BODY.text)
    const rate = body?.[BODY.rate]
    if (typeof rate !== 'number' || !Number.isFinite(rate)) bodyBad(`body.${BODY.rate} 需为有限 number`)
    const optional = (field: string): string | undefined => {
      const value = readOptionalText(body, field)
      if (value !== undefined && value.length > 500) bodyBad(`body.${field} 超过 500 字符上限`)
      return value
    }
    const voice = optional(BODY.voice)
    const instruction = optional(BODY.instruction)
    const fallbackVoice = optional(BODY.fallbackVoice)
    const speakerId = optional(BODY.speakerId)
    return {
      engineId, text, rate,
      ...(voice === undefined ? {} : { voice }),
      ...(instruction === undefined ? {} : { instruction }),
      ...(fallbackVoice === undefined ? {} : { fallbackVoice }),
      ...(speakerId === undefined ? {} : { speakerId }),
    }
  },
  /** 引擎订阅导入：恰带一条来路；两条都给或都没有都不替调用方挑（URL 支必须是 http(s)，file:/data: 不是订阅）。 */
  ttsEnginesImport: (body: Record<string, unknown> | null): { json: string } | { url: string } => {
    const json = readOptionalText(body, BODY.json)
    const url = readOptionalText(body, PARAMS.url)
    if ((json === undefined) === (url === undefined)) bodyBad(`body 需恰带 ${BODY.json} 或 ${PARAMS.url} 之一`)
    if (json !== undefined) {
      if (json.trim() === '') bodyBad(`body.${BODY.json} 需为非空 string`)
      return { json }
    }
    if (url === undefined || !/^https?:\/\//i.test(url.trim())) bodyBad(`body.${PARAMS.url} 需为 http(s) 地址`)
    return { url }
  },
  /** 引擎新增/更新 body：name/url 必填非空（注册表还会再判一次——它护工具面直装）；其余可编辑位只判类型；`auth` 三键
   *  同登录面；`voices` 形状不符 = 该键缺席。 */
  ttsEnginePut: (body: Record<string, unknown> | null): TtsEngineInput => {
    const b = body ?? {}
    const name = readOptionalText(b, PARAMS.name)
    if (name === undefined || name.trim() === '') bodyBad(`缺 body 字段 ${PARAMS.name}`)
    const url = readOptionalText(b, PARAMS.url)
    if (url === undefined || url.trim() === '') bodyBad(`缺 body 字段 ${PARAMS.url}`)
    const authRaw = b[BODY.auth]
    let auth: TtsEngineInput['auth']
    if (authRaw !== undefined) {
      if (typeof authRaw !== 'object' || authRaw === null || Array.isArray(authRaw)) {
        bodyBad(`body.${BODY.auth} 需为 { ${BODY.cookies}: Record<string,string> }`)
      }
      const a = authRaw as Record<string, unknown>
      const cookies = readRecordField(a, BODY.cookies)
      if (cookies === undefined) bodyBad(`body.${BODY.auth}.${BODY.cookies} 需为 Record<string,string>`)
      const headers = readRecordField(a, BODY.headers)
      const loginInfo = readRecordField(a, BODY.loginInfo)
      auth = { cookies, ...(headers === undefined ? {} : { headers }), ...(loginInfo === undefined ? {} : { loginInfo }) }
    }
    const textFields: Partial<Record<TtsEngineTextField, string>> = {}
    for (const field of TTS_ENGINE_TEXT_FIELDS) {
      const value = readOptionalText(b, BODY[field])
      if (value !== undefined) textFields[field] = value
    }
    const voicesRaw = b[BODY.voices]
    const voices = readTtsVoices(voicesRaw)
    // 在场但认不出 = 用户这次提交的表是坏的：写口不许静默丢（导入面才按「坏表整键不带」剪）。
    if (voicesRaw !== undefined && voices === undefined) {
      bodyBad(`body.${BODY.voices} 需为 [{ id: string, name: string }]（两格都非空）`)
    }
    return {
      name, url,
      ...textFields,
      ...(voices === undefined ? {} : { voices }),
      ...(auth === undefined ? {} : { auth }),
    }
  },
  /** 选角写口：书与引擎必填；`mode` 三档；音色锁的 `voiceId` 必须显式在场（null = 删锁），不许缺键冒充。
   *  空串旁白 = 清掉书级偏好（读口保留空串，清空判据归门面）。 */
  ttsCastPut: (body: Record<string, unknown> | null): TtsCastPutBody => {
    const bookKey = readRequiredText(body, PARAMS.bookKey)
    const engine = readRequiredText(body, PARAMS.engine)
    const narratorVoiceId = readOptionalText(body, BODY.narratorVoiceId)
    const modeRaw = readOptionalText(body, PARAMS.mode)
    if (modeRaw !== undefined && modeRaw !== '' && !isTtsMode(modeRaw)) {
      bodyBad(`body.${PARAMS.mode} 需为 single / multi / expressive`)
    }
    const lockRaw = body?.[BODY.voiceLock]
    let voiceLock: TtsCastPutBody['voiceLock']
    if (lockRaw !== undefined) {
      if (typeof lockRaw !== 'object' || lockRaw === null || Array.isArray(lockRaw)) {
        bodyBad(`body.${BODY.voiceLock} 需为 { ${BODY.entityId}: string, ${BODY.voiceId}: string|null }`)
      }
      const lock = lockRaw as Record<string, unknown>
      const entityId = lock[BODY.entityId]
      if (typeof entityId !== 'string' || entityId.trim() === ''
        || entityId === '__proto__' || entityId === 'constructor' || entityId === 'prototype') {
        bodyBad(`body.${BODY.voiceLock}.${BODY.entityId} 需为非空合法 string`)
      }
      const voiceId = lock[BODY.voiceId]
      if (voiceId !== null && typeof voiceId !== 'string') {
        bodyBad(`body.${BODY.voiceLock}.${BODY.voiceId} 需为 string|null`)
      }
      voiceLock = { entityId, voiceId }
    }
    const mode = modeRaw === undefined || modeRaw === '' ? undefined : modeRaw
    return {
      bookKey, engine,
      ...(narratorVoiceId === undefined ? {} : { narratorVoiceId }),
      ...(mode === undefined ? {} : { mode }),
      ...(voiceLock === undefined ? {} : { voiceLock }),
    }
  },
  /** 纠错账写口：add 必须带一条五类内的约束，remove 必须点名 constraintId；两种动作都不替调用方猜。 */
  ttsCastConstraint: (body: Record<string, unknown> | null): TtsCastConstraintBody => {
    const bookKey = readRequiredText(body, PARAMS.bookKey)
    const engine = readRequiredText(body, PARAMS.engine)
    const action = body?.[BODY.action]
    if (action !== 'add' && action !== 'remove') {
      bodyBad(`body.${BODY.action} 需为 add / remove`)
    }
    if (action === 'remove') {
      const constraintId = readRequiredText(body, BODY.constraintId)
      return { bookKey, engine, action, constraintId }
    }
    const raw = body?.[BODY.constraint]
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      bodyBad(`body.${BODY.constraint} 需为 { ${PARAMS.kind}, ${BODY.a}, … }`)
    }
    const constraint = raw as Record<string, unknown>
    const kind = constraint[PARAMS.kind]
    if (kind !== 'speaker-override' && kind !== 'alias' && kind !== 'not-same'
      && kind !== 'gender' && kind !== 'exclude-entity') {
      bodyBad(`body.${BODY.constraint}.${PARAMS.kind} 需为 speaker-override / alias / not-same / gender / exclude-entity`)
    }
    const a = readRequiredText(constraint, BODY.a)
    const b = readOptionalText(constraint, BODY.b)
    const value = readOptionalText(constraint, BODY.value)
    for (const [field, val] of [[BODY.a, a], [BODY.b, b], [BODY.value, value]] as const) {
      if (val === '__proto__' || val === 'constructor' || val === 'prototype') {
        bodyBad(`body.${BODY.constraint}.${field} 含非法键名`)
      }
    }
    if (kind === 'gender' && value !== 'male' && value !== 'female' && value !== 'unknown') {
      bodyBad(`body.${BODY.constraint}.${BODY.value} 需为 male / female / unknown`)
    }
    const fragmentId = readOptionalText(constraint, BODY.fragmentId)
    const chapterRaw = constraint[BODY.chapterIndex]
    if (chapterRaw !== undefined && (typeof chapterRaw !== 'number' || !Number.isInteger(chapterRaw) || chapterRaw < 0)) {
      bodyBad(`body.${BODY.constraint}.${BODY.chapterIndex} 需为非负整数`)
    }
    const constraintId = readOptionalText(body, BODY.constraintId)
    return {
      bookKey, engine, action,
      ...(constraintId === undefined || constraintId.trim() === '' ? {} : { constraintId }),
      constraint: {
        kind, a,
        ...(b === undefined ? {} : { b }),
        ...(value === undefined ? {} : { value }),
        ...(chapterRaw === undefined ? {} : { chapterIndex: chapterRaw }),
        ...(fragmentId === undefined ? {} : { fragmentId }),
      },
    }
  },
  /** 整章有声剧导出：书/章/引擎必填；章号非负整数、模式三档（与 `GET /tts/plan` 同一张表）。 */
  ttsDramaExport: (body: Record<string, unknown> | null): TtsDramaExportStartBody => {
    const bookKey = readRequiredText(body, PARAMS.bookKey)
    const chapterRaw = body?.[PARAMS.chapter]
    if (typeof chapterRaw !== 'number' || !Number.isInteger(chapterRaw) || chapterRaw < 0) {
      bodyBad(`body.${PARAMS.chapter} 需为非负整数`)
    }
    const engineId = readRequiredText(body, PARAMS.engine)
    const voice = readOptionalText(body, PARAMS.voice)
    const modeRaw = readOptionalText(body, PARAMS.mode)
    if (modeRaw !== undefined && modeRaw !== '' && !isTtsMode(modeRaw)) {
      bodyBad(`body.${PARAMS.mode} 需为 single / multi / expressive`)
    }
    const mode = modeRaw === undefined || modeRaw === '' ? undefined : modeRaw
    return {
      bookKey,
      chapterIndex: chapterRaw,
      engineId,
      ...(voice === undefined ? {} : { voice }),
      ...(mode === undefined ? {} : { mode }),
    }
  },
  /** AI 整理演员表：书与引擎必填，章号可选（非负整数）。 */
  ttsCastOrganize: (body: Record<string, unknown> | null): TtsCastOrganizeBody => {
    const bookKey = readRequiredText(body, PARAMS.bookKey)
    const engine = readRequiredText(body, PARAMS.engine)
    const chapterRaw = body?.[BODY.chapterIndex]
    if (chapterRaw !== undefined && (typeof chapterRaw !== 'number' || !Number.isInteger(chapterRaw) || chapterRaw < 0)) {
      bodyBad(`body.${BODY.chapterIndex} 需为非负整数`)
    }
    return {
      bookKey,
      engine,
      ...(chapterRaw === undefined ? {} : { chapterIndex: chapterRaw }),
    }
  },
} as const
