import { BROWSER_TTS_ENGINE_ID, TTS_DEFAULTS } from '@dsh-novel/shared/wire.js'
import type {
  ChapterEntry,
  ListenState,
  ShelfEntry,
  SynthesisReceipt,
  SynthesisRequest,
  TtsChapterPlan,
  TtsDegradedReceipt,
  TtsEmotionTag,
  TtsEngineTier,
  TtsMode,
  TtsBookCastView,
} from '@dsh-novel/shared/wire.js'
import type { BranchCapabilities, ListenBranches } from './output-contract.js'
import type { ReaderRevealTarget } from '../reader/reader-session.js'
import { capabilitiesOfMode } from './playback-branches.js'
import type { TtsDefaults } from './tts-defaults.js'
import type { ChapterPlanState } from './chapter-plan-state.js'
import type { PrefetchController } from './listen-prefetch.js'

/**
 * 听书会话的公开形状、平台注入缝与初始状态：只放类型 / 常量 / 纯换算，不放实例行为。
 * 状态机与播放推进在 `listen-session.ts`（`ADR-0093` / `ADR-0102`）。
 */
export type { TtsDefaults } from './tts-defaults.js'

/**
 * 听书播放会话（字节型 + 浏览器直出型）：状态机与可变现场全在这里，外界只经 `ListenPlatform`
 * 平台缝进来（网络、书架、落盘、合成、时钟、宿主事件、出声输出都是注入的）。生产外观住
 * `client/tts/player.ts`；两支适配器住 `bytes-output.ts` / `direct-output.ts`，与会话之间只有
 * `output-contract.ts` 的输出契约。
 *
 * 位置单轨：`ShelfProgress`（章 + 章内比例）是阅读与听书共用的消费位置，同一落盘节拍里
 * `saveProgress` 写章 + 比例、`saveListen` 写听书细节（段号 + 播放参数）。listen 不替代
 * progress：书架、最近阅读排序与阅读器恢复点都读 progress。「回阅读器」走 restore（只站定不写）。
 *
 * 播放单元 = 章正文投影切出的段，与导出 / AI 读数同一份投影；两种模式共用状态机、位置落盘
 * 与失败径，「这一段怎么出声」的策略住 `playback-branches.ts` 的两条分支。
 *
 * 失败半径 = 那一段：单段失败只跳过，连续 `TTS_MAX_CONSECUTIVE_FAILURES` 段失败才暂停并公布
 * 停因（`halt`）；任何真开口的段清零连败。连败是整个会话的读数，换章不清零。
 *
 * 本会话不持可见文案：错误经 `TtsPlayerError` 的 `code` 交给调用方取词典（文案归 `client/copy`）。
 */

/** 连续失败到这条线就暂停：留给用户一个「引擎/网络坏了」的可见停顿，而不是静默跳过整章。 */
export const TTS_MAX_CONSECUTIVE_FAILURES = 5

/** 起播失败码：码是契约，译文由调用方按 code 映射。
 *  `TTS_NO_VOICES` = 直出源等过语音表仍无可用音色；`TTS_CHAPTER_LOAD` = 手动跳章 / 跳段跨章时
 *  章正文拉不到（自动推进的同种失败由 `finishChapter` 收口成暂停）。 */
export type TtsPlayerErrorCode = 'TTS_CHAPTERS_EMPTY' | 'TTS_NO_VOICES' | 'TTS_CHAPTER_LOAD' | 'TTS_PDF_NO_TEXT'

/** 跳章载入结局：`moved` 也含空章；失败与「被更新的导航作废」不许折成同一个值。 */
export type MoveOutcome = 'moved' | 'out-of-range' | 'superseded' | 'failed'

/** 起播的正常数据面失败（目录为空等）：`message` 只放码本身，绝不承载界面人话。 */
export class TtsPlayerError extends Error {
  readonly code: TtsPlayerErrorCode

  constructor(code: TtsPlayerErrorCode) {
    super(code)
    this.name = new.target.name
    this.code = code
  }
}

/** 位置落盘防抖窗口（与阅读进度同一档）；pause/stop/pagehide 立即 flush。 */
export const POSITION_SAVE_DEBOUNCE_MS = 2000

/** 语速滑杆「按新参数重取当前段」的防抖窗口：状态与回执清理即时，重取等手停下再发——
 *  原生 range 逐档 change，逐档重合成会把一次拖动打成十几次上游请求。导出给测试引。 */
export const PARAMS_RESTART_DEBOUNCE_MS = 250

/** 章计划取数的耐心：失败 / 超时都回落逐段，起播不被一次计划请求吊住。 */
export const PLAN_FETCH_TIMEOUT_MS = 2_000

/** 同章预取窗口基线：常规段落只预取后 2 段，兼顾省流与连贯。 */
export const PREFETCH_MIN_AHEAD = 2

/** 短句对话连发时的同章预取硬上限。 */
export const PREFETCH_MAX_AHEAD = 4

/** 同章自适应窗口的字数下限（按 code point 计）：前瞻攒够这么多字即止，避免长段多预合成。 */
export const PREFETCH_MIN_CHARS = 80

/** 同章后台预取并发上限：按升序优先保住紧邻下一段，避免并发打满限流。 */
export const PREFETCH_CONCURRENCY = 2

/** 距章尾不足这么多段 = 「进入末 3 段」，开始预取下一章开头。 */
export const PREFETCH_LAST_PARAGRAPHS = 3

/** 会话停在上屏的原因（播放层独知的成品事实）：表面读它，不拿计数与阈值对比；
 *  阈值判据只在 `segmentFailed` 一处。 */
export interface ListenHalt {
  reason: 'consecutive-failures'
  failures: number
}

export interface TtsPlayerState {
  active: boolean
  bookKey: string | null
  sourceId: string | null
  title: string
  chapterIndex: number
  paragraphCount: number
  paragraphIndex: number
  /** 当前播放单元的原文：视图的「段读数 + 预览」直接读它，界面不在第二处重算切分。 */
  paragraphText: string
  playing: boolean
  engineId: string
  voice: string | null
  rate: number
  volume: number
  timerEndAt: number | null
  /** 定时的档位：`timerEndAt` 只答「什么时候到」；界面重挂载要摆回原档位（会话跨面板卸载存活，`ADR-0072`）。 */
  timerChoice: number | 'chapter' | null
  mode: 'bytes' | 'direct'
  /** 这段出声在准备中（合成在途 / 等平台开口）：与 `playing` 分开，让「按下去是暂停」在加载窗口也成立。
   *  字节型到「已交给介质」为止，直出型到平台真开口为止——差别住各自分支。 */
  loading: boolean
  /** 会话为什么停在上屏：null = 没因失败停。控制面据此给那行读数；真开口后清零。 */
  halt: ListenHalt | null
  consecutiveFailures: number
  segmentProgress: boolean
  voiceTable: 'platform' | 'engine'
  chapterNames: string[]
  /** 最近一次单片降级（非致命黄标）：供界面显示，**不**参与连败计数。 */
  degraded?: TtsDegradedReceipt | null
  /** 分片模式的章内字数加权进度原料：只喂现有唯一章内进度条。 */
  totalChars?: number
  completedChars?: number
  activeFragmentChars?: number
  // ── 活分片读数（只读投影；说话人胶囊与一键纠错的目标）──────────────────
  /** 当前活片 id（用户约束的精确目标；非分片模式恒 null）。 */
  activeFragmentId: string | null
  /** 当前活片文本（演员表「当前分片」引用块直接读它，绝不拿整段替代单句）。 */
  activeFragmentText: string | null
  /** 当前说话人（旁白片为 null，胶囊据此不渲染）。 */
  activeSpeakerId: string | null
  activeSpeakerName: string | null
  activeEmotionTag: TtsEmotionTag | null
  /** 这一片降级成旁白音色的原因码（黄标）；真开口后/换片即清。 */
  activeDegradedReason: string | null
  /** 当前章计划的引擎档位（null = 没有分片计划 / T0）。 */
  effectiveTier: TtsEngineTier | null
  /** 当前章计划实际采用的模式。 */
  activeMode: TtsMode | null
  /** 本章活跃角色超过音色数（显式碰撞预算，来自计划）。 */
  collisionBudgetExceeded: boolean
}

/** 当前播放单元的出声进度（秒）：字节型由活槽推进，直出型恒 `{0, 0}`。
 *  **独立于主状态一只 store**：timeupdate 约每秒四发，不能让整棵阅读器跟着每帧重渲。 */
export interface TtsProgressState {
  position: number
  duration: number
}

/** 引擎标识 → 出声模式：直出型只有浏览器本地语音一条，其余都归字节型。 */
export function modeOf(engineId: string): 'bytes' | 'direct' {
  return engineId === BROWSER_TTS_ENGINE_ID ? 'direct' : 'bytes'
}

/**
 * 引擎标识 → 音色表归属：直出型读平台语音表，字节型读引擎源自己的声明。
 * 播放层按分支能力摆这一档；「起播前设置面」（摸鱼待机卡）也要同一个答案——判据只有这一份，
 * 视图不自己再比一次引擎 id。
 */
export function voiceTableOf(engineId: string): 'platform' | 'engine' {
  return capabilitiesOfMode(modeOf(engineId)).voiceTable
}

/** 活片读数清空：换引擎 / 换分支 / 换章时把上一片的现场（黄标、字数原料、活片与说话人）一并落下。
 *  起播、换引擎、换回单声、换章与初始态五处共用这一份字段清单；漏掉一格就会把旧片读数带到下一段。
 *  返回类型用 `Required` 收紧：组内四个字段在 `TtsPlayerState` 里可选，不收紧则漏格也能过类型检查。 */
export function withoutActiveFragment(): Required<
  Pick<
    TtsPlayerState,
    | 'degraded'
    | 'totalChars'
    | 'completedChars'
    | 'activeFragmentChars'
    | 'activeFragmentId'
    | 'activeFragmentText'
    | 'activeSpeakerId'
    | 'activeSpeakerName'
    | 'activeEmotionTag'
    | 'activeDegradedReason'
  >
> {
  return {
    degraded: null,
    totalChars: 0,
    completedChars: 0,
    activeFragmentChars: 0,
    activeFragmentId: null,
    activeFragmentText: null,
    activeSpeakerId: null,
    activeSpeakerName: null,
    activeEmotionTag: null,
    activeDegradedReason: null,
  }
}

export function initialState(capabilities: BranchCapabilities): TtsPlayerState {
  return {
    active: false,
    bookKey: null,
    sourceId: null,
    title: '',
    chapterIndex: 0,
    paragraphCount: 0,
    paragraphIndex: 0,
    paragraphText: '',
    playing: false,
    engineId: TTS_DEFAULTS.engineId,
    voice: null,
    rate: TTS_DEFAULTS.rate,
    volume: TTS_DEFAULTS.volume,
    timerEndAt: null,
    timerChoice: null,
    mode: modeOf(TTS_DEFAULTS.engineId),
    loading: false,
    halt: null,
    consecutiveFailures: 0,
    segmentProgress: capabilities.segmentProgress,
    voiceTable: capabilities.voiceTable,
    chapterNames: [],
    ...withoutActiveFragment(),
    effectiveTier: null,
    activeMode: null,
    collisionBudgetExceeded: false,
  }
}

export interface StartListeningInput {
  sourceId: string
  bookKey: string
  title: string
  /** 显式起播章段（选区 / 调用方已解析的探针）；`resume: 'archive'` 时只是存档缺席的兜底。 */
  chapterIndex?: number
  paragraphIndex?: number
  /** 没有显式章段 / 探针时的章兜底（阅读器当前章）；排在书架 progress 之前。 */
  fallbackChapter?: number
  /** 没有显式段号时，允许用本书书架 progress 的比例估算段号（只认同一章）。 */
  fallbackToShelfParagraph?: boolean
  /**
   * 位置来源：`'archive'` = 有服务端 listen 存档就从存档章段续听（缺席才用传入位置）；
   * `'position'`（缺省）= 用传入位置——阅读器 pill 跟随眼前位置，旧存档不把进度拽回去。
   */
  resume?: 'archive' | 'position'
  /** 同书换起播点时接管原定时（缺省 = 新会话不带定时）。 */
  timer?: { choice: number | 'chapter'; endAt: number | null }
  engineId?: string
  voice?: string | null
  rate?: number
  volume?: number
}

/** 起播前的可选预设：播放参数 + 显式起点。摸鱼待机控制卡把它整份交给起播；
 *  起播层按「显式给定 > 服务端 listen 存档 > 全局缺省」取值——这个形状只住这里，
 *  视图不各写一份抄本。 */
export interface ListenStartOptions {
  /** 显式目标（选区 / 起播前预选起点）：给了就不再读探针。 */
  target?: { chapterIndex: number; paragraphIndex: number }
  engineId?: string
  voice?: string | null
  rate?: number
  volume?: number
  timerChoice?: number | 'chapter' | null
}

/** 「从阅读位置起播」的输入：位置来源链归会话，调用方交书身份、可选兜底与起播前预设参数。 */
export interface StartFromReadingPositionInput extends ListenStartOptions {
  sourceId: string
  bookKey: string
  title: string
  fallbackChapter?: number
}

/** 选角保存的输入（`PUT /tts/cast`）：旁白与模式都可缺席（只改在场的那一格）。 */
export interface CastSaveInput {
  bookKey: string
  engineId: string
  mode?: TtsMode
  /** 显式旁白：`null` = 清回默认；缺席 = 不动旁白。 */
  narratorVoiceId?: string | null
}

/** 最近一次已知的选角读数摘要（待机卡与实时设置共用；只留界面要的格）。 */
export interface CastSaveSummary {
  mode: TtsMode
  narratorScoped: boolean
  narratorVoiceId: string | null
}

/** 选角保存读面（住会话，跨设置卡卸载存活）：界面读它显示乐观值与最近确认回执。 */
export interface CastSaveState {
  /** 在途乐观值（按 key）：旁白 / 模式在途即置；结算即清。 */
  pending: Record<string, { voice?: string | null; mode?: TtsMode }>
  /** 最近确认的选角读数（GET 采纳与保存成功回执共写这一格）。 */
  confirmed: Record<string, CastSaveSummary>
}

/** 一次选角保存的结算结果（会话不持文案；错误由调用方翻译）。 */
export interface CastSaveOutcome {
  /** 本次落盘是这一键的最新一笔并已确认（false = 被更新尝试取代 / 已回滚）。 */
  saved: boolean
  /** 落盘成功时的服务端视图。 */
  view?: TtsBookCastView
  /** 失败原因（含被取代的旧失败；界面按需提示）。 */
  error?: unknown
  /** 最新一笔失败时应回滚显示 / 草稿到的旁白（会话知道基准时给出）。 */
  rollbackVoice?: string | null
  /** 模式保存成功但实时会话重拉章计划失败：模式已落库，提示用户下次起播生效。 */
  refreshError?: unknown
}

/** 选角保存读面的分组键：架位 + 朗读源（两格都算身份）。 */
export function castSaveKeyOf(bookKey: string, engineId: string): string {
  return `${bookKey}\u0000${engineId}`
}

// ── 平台缝（构造注入；会话代码不自建任何环境）────────────────────────────────

/** 防抖件的形状（与 `client/app/util.ts` 的 `debounce` 一致）：生产平台直接用它，测试平台用
 *  注入的时钟自己搭一盘——落盘窗口因此不等墙钟。 */
export type Debounced<A extends unknown[]> = ((...args: A) => void) & { flush(): void; cancel(): void }

/** 会话的全部外界接触面：内容、书架、落盘、合成、出声输出、直出能力读数、时钟与宿主面。 */
export interface ListenPlatform {
  fetchChapters(sourceId: string, bookKey: string): Promise<ChapterEntry[]>
  fetchUnits(sourceId: string, bookKey: string, index: number, purpose?: 'start'): Promise<string[]>
  shelfEntryOf(bookKey: string): Promise<ShelfEntry | null>
  /** 本书在该引擎作用域下的旁白音色：`undefined` = 该源没有分作用域记录，沿用存档的通用音色。 */
  narratorOf(bookKey: string, engineId: string): Promise<string | null | undefined>
  /** 听书细节轨（段号 + 播放参数）：只写 `ShelfBook.listen`。 */
  saveListen(bookKey: string, listen: ListenState): Promise<void>
  /** 共用的消费位置（章 + 章内比例，写 `ShelfBook.progress`）：与 `saveListen` 同一节拍，各自尽力而为。 */
  saveProgress(bookKey: string, chapterIndex: number, offsetRatio: number): Promise<void>
  /** 选角写口：`PUT /tts/cast`（旁白 / 模式）。会话不拼 body，适配器只做传输与错误透传。 */
  saveCast(input: CastSaveInput): Promise<TtsBookCastView>
  /** 本书阅读器子树是否在场：在场时 progress 归阅读会话（`ADR-0093`），播放层只写 listen。 */
  readerPresent?(bookKey: string): boolean
  /** opts.signal = 这一发合成所属的取消位：跳段只落当前段那一只（同章预取照跑），
   *  停止 / 换书 / 换参数落整趟。 */
  synthesize(req: SynthesisRequest, opts?: { signal?: AbortSignal }): Promise<SynthesisReceipt>
  /** 引擎能力档读面（可选）：T0 不拉章计划；null = 未知（按可能多声保守处理）。 */
  engineTierOf?(engineId: string): TtsEngineTier | null
  /** 章计划（T1/T2 才有）：失败 / 缺席一律回 null，会话回落逐段，不阻塞起播。 */
  fetchPlan?(p: {
    sourceId: string
    bookKey: string
    chapterIndex: number
    engineId: string
    voice: string | null
    /** 缺席 = 服务端按本书保存的模式（`preferredMode`）决定；客户端不硬塞一档把用户选择盖掉。 */
    mode?: 'expressive' | 'multi'
  }): Promise<TtsChapterPlan | null>
  /** 两条出声分支（策略面）：会话只问分支怎么起这一段 / 能提供什么 / 谁该闭嘴。 */
  branches: ListenBranches
  now(): number
  /** 排一个延时，返回取消。定时、开口兜底都走它——会话里不出现裸 `setTimeout`。 */
  after(ms: number, cb: () => void): () => void
  /** 关页前 flush 位置，返回解除。没有宿主面时给一个空解除。 */
  watchPageHide(cb: () => void): () => void
  debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): Debounced<A>
  /** 听书缺省生效值读口（读时求值）：链子住 `tts-defaults.ts`，会话只读不订阅——
   *  谁赢由链子的来源顺序声明，会话不参与裁决。 */
  defaults(): TtsDefaults
}

// ── 会话状态机 ───────────────────────────────────────────────────────────────

export interface ReceiptEntry {
  paramsKey: string
  key: string
  playbackRate: number
  /** 单片降级回执：正常出声 + 非致命黄标，不是失败。 */
  degraded?: TtsDegradedReceipt
}

export interface InFlightReceipt {
  paramsKey: string
  scope: 'run' | 'segment'
  signal: AbortSignal
  promise: Promise<ReceiptEntry>
}

export type ReceiptKey = number | `fragment:${number}`

export interface NextChapterPrefetch {
  chapterIndex: number
  paramsKey: string
  abort: AbortController
  units: string[] | null
  receipts: Map<ReceiptKey, ReceiptEntry>
  inFlight: Map<ReceiptKey, InFlightReceipt>
  prefetched: Set<number>
  handedOver: boolean
}

export type TimerState = { kind: 'at'; at: number; cancel: () => void } | { kind: 'chapter' }

/** 一次听书会话的瞬时现场：换书/停止即整体作废（store 里的读数是另一份，互不回写）。 */
export interface PlayerRun {
  sourceId: string
  bookKey: string
  title: string
  chapters: ChapterEntry[]
  units: string[]
  /** 回执缓存 / 在途槽 / 下一章预取交接 / 取消位全归它。 */
  prefetch: PrefetchController
  /** 章计划 / 片单 / 请求代际 / 导演复查位全归它。 */
  planState: ChapterPlanState
  /** 已因「回执在、字节读不出」重合成过一次的段号（每段一次） */
  retried: Set<number>
  /** 分片模式下当前活片序号（段落高亮由 fragment.paragraphIndex 驱动）。 */
  fragmentIndex: number
  /** 每片最近一次降级原因（片号 → reason）：合成是预取式的，黄标必须等该片真开口才上屏。 */
  degradedByFragment: Map<number, string>
  /** 分片模式暂停过：resume 走图的原地续播，否则重起当前片。 */
  fragmentPaused: boolean
  /** 分片起播时用户的目标语速倍率：拖动语速滑杆防抖期间，对活图按 `next / fragmentRateBase` 做相对缩放。 */
  fragmentRateBase: number
  /** 章节载入代际：迟到的正文只服务它出发时的那一趟 */
  loadSeq: number
  /** 播放代际：pause/参数变更/跳段都会抬它，迟到的合成结果据此丢弃 */
  playSeq: number
  timer: TimerState | null
  /** 字节型：当前段合成请求的 playSeq 身份（无在途 = null）；只认 `loading` 会把章正文加载误当成合成在途。 */
  synthToken: number | null
}

/** 一次章计划请求的出身票：回包必须与它（会话 / 章 / 引擎 / 旁白 / 代际）对得上才允许写片单与读数。 */
export interface PlanRequest {
  run: PlayerRun
  chapterIndex: number
  engineId: string
  voice: string | null
  token: number
}

/** 「回阅读器」的交接现场（一次性、按书键）：取走即空，两键不匹配既不消费也不应用。 */
export interface PendingRelocation {
  sourceId: string
  bookKey: string
  target: ReaderRevealTarget
}

/** 听书会话：`ListenPlatform` 构造注入，全部可变现场都是实例字段——多实例互不串场，
 *  测试造一副假平台就能整只驱动。 */
