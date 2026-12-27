import type { ChapterAnchor } from './progress.js'
import type { ReadingLayout } from './reading-layout.js'

import type { BookNavigation, ChapterContent, ChapterEntry, NavigationItem, ShelfBook } from '@dsh-novel/shared/wire.js'

/**
 * 阅读会话：「目录 → 存档恢复 → 逐章加载 → 预取 → 进度落盘」的**时序唯一持有者**，经 interface 可测。
 * DOM 测量经 ReaderPort 注入（视图实现，测试给假 port）；锚点数学复用已测的 progress。
 * 图文（EPUB）不新增加载循环：载荷换成 `ChapterContent`、目标换成「章号 + 锚点 + 节点内偏移」，
 * 仍走同一在途槽与 settleJump 落位次序。
 */

/** 依赖束：网络面（测试注入假实现）+ 帧调度（视图 = rAF 双帧，测试 = 同步执行） */
export interface ReaderSessionDeps {
  /** 线性章节用于进度与导出，展示树还可包含 EPUB 导航和文档内的小标题。 */
  fetchNavigation(sourceId: string, bookKey: string, refresh?: boolean): Promise<BookNavigation>
  fetchChapter(sourceId: string, bookKey: string, index: number, signal?: AbortSignal): Promise<ChapterContent>
  fetchShelf(): Promise<ShelfBook[]>
  /** 进度落盘（会话负责防抖/强制策略；此处只管真发一次） */
  saveProgress(chapterIndex: number, offsetRatio: number): void | Promise<void>
  /** 总章数回写（幂等补数据）；仅书在架且缺 totalChapters 时会话才调 */
  saveTotalChapters(total: number): void
  /** 布局落定后的回调调度 */
  afterFrames(cb: () => void): void
  /** 滚动视口顶被**固定遮挡**的高度（阅读器顶条，px）：「阅读位置」按视口顶下方第一行算。
   *  存与取必须用同一值：只给恢复加偏移、不给读数加，每进一次阅读器就多漂一条顶条的高度。 */
  topInset?(): number
  /** 视口喂入的帧调度（缺省 = 立即执行，既有内联 deps 一字不用改）；视图注入 rAF，测试注入手动泵 */
  viewport?: ReaderViewportFeed
  /** 模式切换瞬间读**旧模式**的精确位置：三种阅读方式都经阅读位置探针回答（`setReadingProbe`），
   *  视图不按模式分支。缺席 = 不采段落锚（纯文本测试 / 无 DOM 的挂载）。 */
  paragraphAt?(): ReaderRevealTarget | null
}

/** 视口喂入的帧调度缝：绑定 = rAF + 重取滚动容器（`findScrollport`）；测试 = 手动泵；缺省 = 同步执行。 */
export interface ReaderViewportFeed {
  scheduleFrame(cb: () => void): number
  cancelFrame(handle: number): void
  /** 帧首重取滚动容器（绑定 = findScrollport；测试 = 计数/空实现） */
  refreshPort(): void
}

export const IMMEDIATE_VIEWPORT_FEED: ReaderViewportFeed = {
  scheduleFrame: (cb) => {
    cb()
    return 0
  },
  cancelFrame: () => {},
  refreshPort: () => {},
}

/** 当前位置锚：视口顶所在的正文节点（章 + 节点 + 节点内偏移；判据线落进节点上方空档时归下一节点，
 *  偏移相应为负）。正文链接返回采点与排版复位共用它；只活在窗口内，绝不落盘。 */
export interface VisibleNode {
  index: number
  nodeId: string
  offsetWithinNode: number
}

/** 运行期用的段号锚点，翻页和滚动之间的返回位置共用。 */
export const PIDX_ANCHOR_PREFIX = 'pidx:'

/** 待定位目标：章号 + 可空章内锚点 + 锚点内像素偏移（可为负 = 线在锚点上方的空档里）。章首直达恒 offsetWithinNode: 0，
 *  只有「回到链接来源」带非零偏移（落回采点时的同一相对处，而不是节点顶）。 */
export interface JumpTarget {
  index: number
  anchorId: string | null
  offsetWithinNode: number
}

/** 开书恢复目标：章号 + 章内比例。存档 progress 与「回阅读器」的章级站定共用形状，
 *  两者都只走恢复（站定不写），不记成一次阅读。 */
export interface ReaderRestoreTarget {
  chapterIndex: number
  offsetRatio: number
}

/** 听书段 → 阅读器的精确落点：章号 + 播放单元号（0 基）。不经过比例——阅读器按 DOM 里的
 *  `[data-pidx]` 找块，不拿段数比例猜像素。 */
export interface ReaderRevealTarget {
  index: number
  paragraphIndex: number
}

/** DOM 测量口（`client/reader/reader-geometry.ts` 实现；会话只读不碰 DOM） */
export interface ReaderPort {
  measureAnchors(): ChapterAnchor[]
  scrollTop(): number
  setScrollTop(px: number): void
  viewHeight(): number
  scrollHeight(): number
  /** 哨兵相对视口顶部的偏移；哨兵不在 DOM → null（不预取） */
  sentinelOffset(): number | null
  /** 目标（章 + 可空锚点）相对视口顶的偏移；`anchorId` 为 null = 该章块顶。
   *  目标节点不在 DOM → null（不落位、不清待定位目标，等下一轮）。 */
  targetOffset(index: number, anchorId: string | null): number | null
  /** 目录按阅读方向批量测距，滚动量距视口顶的偏移，翻页量距当前屏的横向偏移。
   *  一次建章内节点索引服务全部导航候选，找不到的一律给 null。 */
  targetOffsets(index: number, anchorIds: ReadonlyArray<string | null>): Array<number | null>
  /** 视口顶所在正文节点；该章没有可定位节点（文字章）或量不到 → null */
  currentNode(): VisibleNode | null
  /** 章内某个播放单元（`[data-pidx]` 块）相对视口顶的偏移与高度；块不在 DOM → null。
   *  仅实际定位传 reveal，测量下一段不展开折叠区。纯文本测试端口可以不给（会话退回章首）。 */
  targetOffsetOfParagraph?(
    index: number,
    paragraphIndex: number,
    mode?: 'reveal',
  ): { top: number; height: number } | null
}

/** 一次精确落位的现场：目标 + 落点策略。`write` 决定这一跳算不算阅读动作（`ADR-0094`）；
 *  `locate` 无条件顶对齐，`follow` 只在目标成为可见最后一段且落在下半部时翻页。 */
export type RevealMode = 'locate' | 'follow'

export interface PendingReveal extends ReaderRevealTarget {
  mode: RevealMode
  write: boolean
  bottomInset: number
}

export interface ReaderSessionState {
  /** 导航与有效版式一起发布，避免按上一本书的几何恢复。 */
  layout: ReadingLayout | null
  /** 内链或目录交给翻页 / 摸鱼视口的一次定位。新对象表示用户再次点击同一锚点。 */
  pageTarget?: JumpTarget | null
  toc: ChapterEntry[] | null
  /** 目录展示树（同一份读面里的另一列表；高亮与跳转按它，章数/进度仍按 toc） */
  navigation: NavigationItem[] | null
  /** null/空洞 = 未载（视图不渲染该章） */
  chapters: Array<ChapterContent | null>
  loadingIdx: number | null
  error: { code?: string; message?: string } | null
  /** DOM 同步版本：会改变布局或需要重新落位的事情各 +1。**视图不解释它**，只比较「这一帧的
   *  版本与上次量过的是否同一个」；新加影响布局的来源时改会话这一处，不是视图的依赖数组。 */
  domRevision: number
  /** 当前视口所在章（0 基）。**只在跨章时写**（同章滚动不唤醒渲染）；消费者是章进度细线与目录高亮。 */
  currentChapter: number
  /** 正文链接的返回栈深度（> 0 = 视图给「返回原处」入口）。窗口内状态，不落盘。 */
  returnDepth: number
}

export type DebouncedSave = ((chapterIndex: number, offsetRatio: number) => void) & { cancel(): void; flush(): void }

/** 连续阅读保留在视口之前的已载章数（向前读按这个窗口裁，否则已载集只增不减）；
 *  向上滚到窗口顶时 `checkBackfill` 补回上一章，回溯阅读不失效。 */
export const KEEP_BEHIND = 6
/** 视口之后最多保留的已载章数：与 `KEEP_BEHIND` 同一套「按章」近似（章节长度差异由裁章只裁
 *  **非可视**章兜住），防快速滚动或短章时已载集一路向前涨；`checkPreload` 用同一上界，避免
 *  「刚载入就被裁掉」的空转。 */
export const KEEP_AHEAD = 12
/** 视口顶距已载窗口顶不足这么多屏 → 补载上一章（与预取的屏数量级相同）。 */
export const BACKFILL_SCREENS = 2
/** 一次「视口 episode」（`open` / 跳章 / 跨章换位）内自动补载的硬上界：距离判据依赖高度测量，
 *  测量失真时不能靠它兜底。 */
export const BACKFILL_MAX_CHAPTERS = 16

export type RequestChapter = (
  index: number,
  ratio?: number,
  opts?: { keepViewport?: boolean; restore?: boolean; prefetch?: boolean },
) => Promise<void>

export function initialReaderState(): ReaderSessionState {
  return {
    layout: null,
    pageTarget: null,
    toc: null,
    navigation: null,
    chapters: [],
    loadingIdx: null,
    error: null,
    domRevision: 0,
    currentChapter: 0,
    returnDepth: 0,
  }
}
