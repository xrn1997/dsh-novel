/** 搜索 / 发现 / 阅读入口的值形状。 */
import type { JobProgress, SourceStatus } from './wire-values-source.js'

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
export function searchGroupBaseOf(source: {
  id: string
  name: string
  status: SourceStatus
  statusDetail?: string | undefined
}): SearchGroup {
  return {
    sourceId: source.id,
    sourceName: source.name,
    status: source.status,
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
export type SearchJobSnapshot = JobProgress & {
  id: string
  keyword: string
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
}

/** 发现面的按源清单：每个有分类入口的源 + 它自己声明的分类标题。只给标题、不给入口地址——两方言的地址语义不同，
 *  差异只住服务端，不外泄到跨半契约。路由名仍是 `explore/kinds`（按源分组了）。
 *  不做跨源同名并集（会把左栏撑成各站自造词长表，且多数词只挂一个源）。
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
export type ExploreSnapshot = JobProgress & {
  id: string
  /** 当前批次号：每批起跑 +1、终态再收一代。停止动作只认这一批——重试沿用同一轮 id，批次号才分得开新旧批。 */
  batch: number
  sourceId: string
  sourceName: string
  kind: string
  /** 这一轮被取消（`phase='failed'` 而非失败）：UI 据此不报红条。服务端取消入口见 `explore/list/job-cancel`。 */
  cancelled: boolean
  /** 本轮占到的页号：第 1 页由提交带来，此后只有成功并入的那页才占号；失败/停止不算（写主 `Held.page`）。 */
  page: number
  /** 此刻能不能再点「加载更多」：有批在途时为 false（客户端显加载态用自己的 `round.running`）。它不是 `phase`
   *  的另一半：一页跑完就是 done，这里只说现在能不能点。 */
  hasMore: boolean
  books: ExploreBook[]
  startedAt: number
}

/** 每源命中上限（后台搜索任务的持有截断；站点侧搜索面本就只取首页） */
export const SEARCH_HITS_CAP_PER_SOURCE = 50

/** 一轮搜索结果的保留期（结束后过此时点读作「无任务」，不伪装成「搜了没命中」） */
export const SEARCH_JOB_RETENTION_MS = 30 * 60 * 1000

export interface ChapterEntry {
  name: string
  url: string
  /** 仅供导航的自动分段名或截短标题，导出时不另加章头。 */
  generatedName?: true
  /** 仅 PDF 有此项，标明这一页是否有文字。 */
  pdfHasText?: boolean
  isVip?: boolean
  isVolume?: boolean
  isPay?: boolean
  updateTime?: string
}

/** 搜索参与计划：本次聚合搜索的真实参与者——参与集唯一主人在服务端，客户端按此走。 */
export interface SearchPlan {
  sourceIds: string[]
}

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
