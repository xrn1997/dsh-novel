import { BROWSER_TTS_ENGINE_ID, TTS_DEFAULTS, TTS_RATE, TTS_VOLUME } from '../../shared/wire.js'
import type {
  ChapterEntry, ListenState, ShelfEntry, SynthesisReceipt, SynthesisRequest, TtsChapterPlan,
  TtsDegradedReceipt, TtsEmotionTag, TtsEngineTier, TtsMode, TtsPlanFragment,
} from '../../shared/wire.js'
import type { ReaderRevealTarget } from '../reader/reader-session.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import type {
  BranchCapabilities, BranchHost, BranchMode, FragmentPlaybackHandlers,
  ListenBranches, OutputHandlers, PlaybackBranch,
} from './output-contract.js'
import { estimateParagraphIndex, paragraphRatio } from '../reader/progress.js'
import { readingProbeNow } from '../reader/reading-probe.js'
import { capabilitiesOfMode } from './playback-branches.js'
import type { TtsDefaults } from './tts-defaults.js'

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
export type TtsPlayerErrorCode =
  | 'TTS_CHAPTERS_EMPTY'
  | 'TTS_NO_VOICES'
  | 'TTS_CHAPTER_LOAD'

/** 跳章载入结局：`moved` 也含空章；失败与「被更新的导航作废」不许折成同一个值。 */
type MoveOutcome = 'moved' | 'out-of-range' | 'superseded' | 'failed'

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
const POSITION_SAVE_DEBOUNCE_MS = 2000

/** 语速滑杆「按新参数重取当前段」的防抖窗口：状态与回执清理即时，重取等手停下再发——
 *  原生 range 逐档 change，逐档重合成会把一次拖动打成十几次上游请求。导出给测试引。 */
export const PARAMS_RESTART_DEBOUNCE_MS = 250

/** 章计划取数的耐心：失败 / 超时都回落逐段，起播不被一次计划请求吊住。 */
const PLAN_FETCH_TIMEOUT_MS = 2_000

/** 同章预取窗口基线：常规段落只预取后 2 段，兼顾省流与连贯。 */
const PREFETCH_MIN_AHEAD = 2

/** 短句对话连发时的同章预取硬上限。 */
const PREFETCH_MAX_AHEAD = 4

/** 同章自适应窗口的字数下限（按 code point 计）：前瞻攒够这么多字即止，避免长段多预合成。 */
const PREFETCH_MIN_CHARS = 80

/** 同章后台预取并发上限：按升序优先保住紧邻下一段，避免并发打满限流。 */
const PREFETCH_CONCURRENCY = 2

/** 距章尾不足这么多段 = 「进入末 3 段」，开始预取下一章开头。 */
const PREFETCH_LAST_PARAGRAPHS = 3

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
  /** 分片模式的章内字数加权进度原料：只喂现有唯一章内进度条（ADR-0075）。 */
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
export interface TtsProgressState { position: number; duration: number }

/** 引擎标识 → 出声模式：直出型只有浏览器本地语音一条，其余都归字节型。 */
function modeOf(engineId: string): 'bytes' | 'direct' {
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

function initialState(capabilities: BranchCapabilities): TtsPlayerState {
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

// ── 平台缝（构造注入；会话代码不自建任何环境）────────────────────────────────

/** 防抖件的形状（与 `client/app/util.ts` 的 `debounce` 一致）：生产平台直接用它，测试平台用
 *  注入的时钟自己搭一盘——落盘窗口因此不等墙钟。 */
export type Debounced<A extends unknown[]> = ((...args: A) => void) & { flush(): void; cancel(): void }



/** 会话的全部外界接触面：内容、书架、落盘、合成、出声输出、直出能力读数、时钟与宿主面。 */
export interface ListenPlatform {
  fetchChapters(sourceId: string, bookKey: string): Promise<ChapterEntry[]>
  fetchUnits(sourceId: string, bookKey: string, index: number): Promise<string[]>
  shelfEntryOf(bookKey: string): Promise<ShelfEntry | null>
  /** 听书细节轨（段号 + 播放参数）：只写 `ShelfBook.listen`。 */
  saveListen(bookKey: string, listen: ListenState): Promise<void>
  /** 共用的消费位置（章 + 章内比例，写 `ShelfBook.progress`）：与 `saveListen` 同一节拍，各自尽力而为。 */
  saveProgress(bookKey: string, chapterIndex: number, offsetRatio: number): Promise<void>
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

interface ReceiptEntry {
  paramsKey: string
  key: string
  playbackRate: number
  /** 单片降级回执：正常出声 + 非致命黄标，不是失败。 */
  degraded?: TtsDegradedReceipt
}

interface InFlightReceipt {
  paramsKey: string
  scope: 'run' | 'segment'
  signal: AbortSignal
  promise: Promise<ReceiptEntry>
}

interface NextChapterPrefetch {
  chapterIndex: number
  paramsKey: string
  abort: AbortController
  units: string[] | null
  receipts: Map<number, ReceiptEntry>
  inFlight: Map<number, InFlightReceipt>
  prefetched: Set<number>
  handedOver: boolean
}

type TimerState = { kind: 'at'; at: number; cancel: () => void } | { kind: 'chapter' }

/** 一次听书会话的瞬时现场：换书/停止即整体作废（store 里的读数是另一份，互不回写）。 */
interface PlayerRun {
  sourceId: string
  bookKey: string
  title: string
  chapters: ChapterEntry[]
  units: string[]
  receipts: Map<number, ReceiptEntry>
  inFlight: Map<number, InFlightReceipt>
  prefetched: Set<number>
  /** 预取失败时的所在段号：停在同段期间不死循环重试，推进后才允许补一次。 */
  prefetchFailedAt: Map<number, number>
  /** 已因「回执在、字节读不出」重合成过一次的段号（每段一次） */
  retried: Set<number>
  /** 章计划（T1/T2）：null = 本章走逐段整段出声。 */
  plan: TtsChapterPlan | null
  fragments: readonly TtsPlanFragment[] | null
  /** 初版计划带 `directorPending` 时，等播放推进到第 3 片后复查一次并只换未合成尾部。 */
  directorRecheck: boolean
  /** 分片模式下已触发 N+1 预解析的目标章号（同一章不重复拉 /tts/plan）。 */
  nextPlanPrefetched: number | null
  /** 分片模式下当前活片序号（段落高亮由 fragment.paragraphIndex 驱动）。 */
  fragmentIndex: number
  /** 每片最近一次降级原因（片号 → reason）：合成是预取式的，黄标必须等该片真开口才上屏。 */
  degradedByFragment: Map<number, string>
  /** 分片模式暂停过：resume 走图的原地续播，否则重起当前片。 */
  fragmentPaused: boolean
  /** 分片起播时用户的目标语速倍率：拖动语速滑杆防抖期间，对活图按 `next / fragmentRateBase` 做相对缩放。 */
  fragmentRateBase: number
  nextChapter: NextChapterPrefetch | null
  /** 章节载入代际：迟到的正文只服务它出发时的那一趟 */
  loadSeq: number
  /** 播放代际：pause/参数变更/跳段都会抬它，迟到的合成结果据此丢弃 */
  playSeq: number
  timer: TimerState | null
  /** 本趟在途请求共用的取消位：作废时整只换掉。同章预取挂在这只上；下一章预取另持 `nextChapter.abort`
   *  ——进目标章时可整份交接，换章 / 换参数 / 停止仍经 `cancelInFlight` 把它一并作废（`ADR-0102`）。 */
  abort: AbortController
  /** 当前段自己的取消位：跳段 / 章内滑杆只作废「没人再听的那一发」，同章预取不受牵连。 */
  segAbort: AbortController
  /** 字节型：当前段合成请求的 playSeq 身份（无在途 = null）；只认 `loading` 会把章正文加载误当成合成在途。 */
  synthToken: number | null
}

/** 「回阅读器」的交接现场（一次性、按书键）：取走即空，两键不匹配既不消费也不应用。 */
interface PendingRelocation {
  sourceId: string
  bookKey: string
  target: ReaderRevealTarget
}

/** 听书会话：`ListenPlatform` 构造注入，全部可变现场都是实例字段——多实例互不串场，
 *  测试造一副假平台就能整只驱动。 */
export class ListenSession {
  /** 上屏读数的主 store：视图经 `player.ts` 的 `ttsPlayer` 订阅。 */
  readonly state: Store<TtsPlayerState>
  readonly progress: Store<TtsProgressState>

  private readonly platform: ListenPlatform
  private current: PlayerRun | null = null
  /** 起始代际：并发 `startListening` 只有最后起飞的那一趟算数 */
  private runSeq = 0
  private unwatchPageHide: (() => void) | null = null
  private readonly positionSave: Debounced<[]>
  /** 按新参数重取当前段的防抖（语速滑杆逐档触发时只发最后一发；暂停/停止/跳转都取消） */
  private readonly paramsRestart: Debounced<[]>
  private pendingRelocation: PendingRelocation | null = null
  /** 章正文（段域）载入在途：`paragraphIndex` / `paragraphCount` 还是上一章的读数，跳段与滑杆照它走会念错章。
   *  它是协调事实（不是渲染读数），不进 store；与 `loading` 分开：本段合成在途时跳段是安全的。 */
  private chapterLoading = false

  constructor(platform: ListenPlatform) {
    this.platform = platform
    const branch = platform.branches.branch(modeOf(TTS_DEFAULTS.engineId))
    this.state = createStore<TtsPlayerState>(initialState(branch.capabilities))
    this.progress = createStore<TtsProgressState>({ position: 0, duration: 0 })
    this.positionSave = platform.debounce(() => { void this.writePosition() }, POSITION_SAVE_DEBOUNCE_MS)
    this.paramsRestart = platform.debounce(() => { this.restartForParams() }, PARAMS_RESTART_DEBOUNCE_MS)
  }

  /** 当前模式那条分支的策略实现（唯一一次模式分流：状态机只负责说「现在走哪条」）。 */
  private branchOf(mode: BranchMode): PlaybackBranch {
    return this.platform.branches.branch(mode)
  }

  private capabilitiesOf(mode: BranchMode): BranchCapabilities {
    return this.branchOf(mode).capabilities
  }

  // ── 起播 / 换书 ─────────────────────────────────────────────────────────────

/**
 * 开始听一本书：拉目录 → clamp 存档 → 拉正文切段 → 起播指定段。已在放另一本时**取到数据之后**
 * 才停旧会话（flush 旧书位置）；失败会 reject，单段合成失败不会（走跳过径）。
 */
  async startListening(p: StartListeningInput): Promise<void> {
    await this.startSession(p)
  }

  private async startSession(p: StartListeningInput): Promise<void> {
    // 取数在停旧会话**之前**：旧会话继续放着，一次网络抖动不该放大成「声音全没」。
    const gen = ++this.runSeq
    this.ensurePagehide()

    const [chapters, entry] = await Promise.all([
      this.platform.fetchChapters(p.sourceId, p.bookKey),
      this.platform.shelfEntryOf(p.bookKey),
    ])
    if (gen !== this.runSeq) return
    if (chapters.length === 0) throw new TtsPlayerError('TTS_CHAPTERS_EMPTY')
    const stored = entry?.listen ?? null
    const archive = p.resume === 'archive' ? stored : null
    const chapterIndex = clampIndex(
      archive?.chapterIndex ?? p.chapterIndex ?? p.fallbackChapter ?? entry?.progress.chapterIndex ?? 0,
      chapters.length - 1,
    )
    const units = await this.platform.fetchUnits(p.sourceId, p.bookKey, chapterIndex)
    if (gen !== this.runSeq) return
    const shelfParagraph = p.fallbackToShelfParagraph === true
      && entry !== null && entry.progress.chapterIndex === chapterIndex
      ? estimateParagraphIndex(entry.progress.offsetRatio, units.length)
      : 0
    const paragraphIndex = units.length === 0
      ? 0
      : clampIndex(archive?.paragraphIndex ?? p.paragraphIndex ?? shelfParagraph, units.length - 1)

    const defaults = this.platform.defaults()
    const engineId = p.engineId ?? stored?.engineId ?? defaults.engineId
    // 音色 id 只对存它的那个引擎有效：显式换了引擎又没给音色时，不把存档里的旧 id 带过去。
    const voice = p.voice !== undefined
      ? p.voice
      : (stored !== null && (p.engineId === undefined || p.engineId === stored.engineId)
          ? stored.voice ?? null
          : null)
    const rate = p.rate ?? stored?.rate ?? defaults.rate
    const volume = p.volume ?? stored?.volume ?? defaults.volume
    const mode = modeOf(engineId)
    const branch = this.branchOf(mode)
    // 源级闸门（直出型等语音表，字节型同步可过）：等不到才报「设备没有语音」；在停旧会话之前。
    const gate = branch.ready()
    if (gate !== true) {
      const voicesReady = await gate
      // 等待窗口里有更新的起播 / 停止：这一发已作废，不许拿设备事实抛假错误，也不许停新会话。
      if (gen !== this.runSeq) return
      if (!voicesReady) throw new TtsPlayerError('TTS_NO_VOICES')
    }
    // 章计划失败不阻塞起播：null 直接回落逐段。计划必须在停旧会话之前取（同一条「取数先于停」）。
    const plan = units.length === 0
      ? null
      : await this.loadChapterPlan(p.sourceId, p.bookKey, chapterIndex, engineId, voice)
    if (gen !== this.runSeq) return
    const fragments = playableFragmentsOf(plan)
    // 数据到手才停旧会话：stop 会 flush 旧书位置并抬 `runSeq`，此后没有可被打断的 await。
    if (this.state.get().active) this.stopListening()
    this.paramsRestart.cancel()

    const run: PlayerRun = {
      sourceId: p.sourceId,
      bookKey: p.bookKey,
      title: p.title,
      chapters,
      units,
      receipts: new Map(),
      inFlight: new Map(),
      retried: new Set(),
      prefetched: new Set(),
      prefetchFailedAt: new Map(),
      plan,
      fragments,
      directorRecheck: plan?.directorPending === true,
      nextPlanPrefetched: null,
      fragmentIndex: fragments === null ? 0 : fragmentIndexAtParagraph(fragments, paragraphIndex),
      degradedByFragment: new Map<number, string>(),
      fragmentPaused: false,
      fragmentRateBase: rate,
      nextChapter: null,
      loadSeq: 0,
      playSeq: 0,
      timer: null,
      synthToken: null,
      abort: new AbortController(),
      segAbort: new AbortController(),
    }
    this.current = run
    this.chapterLoading = false
    this.state.set({
      active: true,
      bookKey: p.bookKey,
      sourceId: p.sourceId,
      title: p.title,
      chapterIndex,
      paragraphCount: units.length,
      paragraphIndex,
      paragraphText: units[paragraphIndex] ?? '',
      playing: false,
      engineId,
      voice,
      rate,
      volume,
      timerEndAt: null,
      timerChoice: null,
      mode,
      loading: units.length > 0,
      halt: null,
      consecutiveFailures: 0,
      segmentProgress: branch.capabilities.segmentProgress,
      voiceTable: branch.capabilities.voiceTable,
      chapterNames: chapters.map((chapter_) => chapter_.name),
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
      effectiveTier: plan?.effectiveTier ?? null,
      activeMode: plan?.mode ?? null,
      collisionBudgetExceeded: plan?.collisionBudgetExceeded === true,
    })
    this.schedulePositionSave()
    if (units.length === 0) {
      this.state.set({ loading: false })
      return
    }
    if (run.fragments !== null) this.playFragments(run)
    else await this.playCurrent(run)
  }

  /** 拉章计划：只有字节分支带分片图、且引擎不是浏览器直出时才问；失败一律 null（不阻塞起播）。 */
  private async loadChapterPlan(
    sourceId: string, bookKey: string, chapterIndex: number, engineId: string, voice: string | null,
  ): Promise<TtsChapterPlan | null> {
    if (this.platform.fetchPlan === undefined) return null
    // T0 没有可分片计划：服务端会回一张整段旁白图，客户端拉到也只会丢掉。档位只认清单读数；
    // 未知（清单未取回 / 源无画像）按「可能多声」放行，别把 T1/T2 的入口锁死。
    if (this.platform.engineTierOf?.(engineId) === 'T0') return null
    if (this.branchOf(modeOf(engineId)).fragments === undefined) return null
    const timeout = { cancel: null as (() => void) | null }
    const expired = new Promise<TtsChapterPlan | null>((resolve) => {
      timeout.cancel = this.platform.after(PLAN_FETCH_TIMEOUT_MS, () => { resolve(null) })
    })
    try {
      const plan = await Promise.race([
        this.platform.fetchPlan({
          sourceId, bookKey, chapterIndex, engineId, voice,
        }),
        expired,
      ])
      // T0 计划也留下来：档位与模式是上屏读数与「切回多声」的现场，只是没有可播放的分片。
      return plan
    } catch {
      return null
    } finally {
      timeout.cancel?.()
    }
  }

  /**
   * 用户纠错 / 换模式后重取本章计划，并从**当前段**重排后续分片（同书同章，不换位置）。
   * 播放中会重念当前这一句（旧图已排期，不能半路换片单）；暂停时只换计划，继续时自然按新片单起。
   * 单声 → 多声与多声 → 单声两个方向都认：T0 计划代表「本章按整段出声」，不是「取不到计划」。
   */
  async refreshPlan(): Promise<void> {
    await this.refreshPlanWithFallback(false)
  }

  private async refreshPlanWithFallback(restartOnNull: boolean): Promise<void> {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || this.chapterLoading) return
    const shouldPlay = st.playing || st.loading
    const expectedEngine = st.engineId
    const plan = await this.loadChapterPlan(run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice)
    const now = this.state.get()
    if (
      this.current !== run
      || !now.active
      || now.chapterIndex !== st.chapterIndex
      || now.engineId !== expectedEngine
    ) return
    // 取不到新计划（网络失败 / 引擎不提供计划）就保持当前现场不动：停掉正在响的图只会制造静音；
    // 若本次刷新由切旁白音色触发，仍按新旁白音色重排既有片单。
    if (plan === null || plan.fragments.length === 0) {
      if (restartOnNull && shouldPlay && (now.playing || now.loading)) {
        this.branchOf(now.mode).fragments?.stop()
        run.fragmentPaused = false
        this.playFragments(run)
      }
      return
    }
    // 等待期间用户可能已暂停（如点试听触发 pauseListening）：只更新计划不拉起主播放，避免叠音。
    const wantPlay = shouldPlay && (now.playing || now.loading)
    const fragments = playableFragmentsOf(plan)
    const hadFragments = run.fragments !== null
    run.plan = plan
    run.fragments = fragments
    run.directorRecheck = plan.directorPending === true
    run.nextPlanPrefetched = null
    run.degradedByFragment.clear()
    run.fragmentPaused = false
    this.branchOf(now.mode).fragments?.stop()
    // 旧计划的回执是按片号缓存的：片单换了（文本 / 音色 / 指令 / 说话人）就必须整份作废，
    // 否则同号的新片会复用旧计划的音频（改派后仍念旧声线）。
    this.cancelInFlight(run)
    run.receipts.clear()
    run.prefetched.clear()
    run.prefetchFailedAt.clear()
    this.branchOf(now.mode).dropPreload()
    this.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
      // 换回单声：分片现场（活片 / 黄标 / 字数原料）一并落下，不把旧片读数留在逐段路径上。
      ...(fragments === null
        ? {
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
        : {}),
    })
    if (fragments === null) {
      run.fragmentIndex = 0
      // 本来就是单声（例如 T0 引擎改旁白偏好）：现场没换，不重念当前句。
      if (hadFragments && wantPlay) void this.playCurrent(run)
      return
    }
    run.fragmentIndex = fragmentIndexAtParagraph(fragments, now.paragraphIndex)
    // 切到分片前把整条分支收口：单声模式正在响的是 `<audio>` 槽，只停分片图会让旧槽继续念（双声）。
    this.branchOf(now.mode).stop()
    if (wantPlay) this.playFragments(run)
  }

  /**
   * 导演渐进吸纳：只在**未发起合成的队列尾部**换新片单。已合成、在途合成、已排期的片
   * 一律不动（不重复合成、不重排时间轴）；`replacePending` 返回 false（长度/身份不兼容）就
   * 保持原计划，等用户下一次显式刷新。失败 / 超时 / 旧 planKey 都只是「这次没换成」。
   */
  private async refreshDirectorTail(run: PlayerRun): Promise<void> {
    const before = run.plan
    const beforeFragments = run.fragments
    const st = this.state.get()
    if (before === null || beforeFragments === null || before.directorPending !== true) return
    if (this.current !== run || !st.active) return
    const plan = await this.loadChapterPlan(
      run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice,
    )
    const now = this.state.get()
    if (this.current !== run || !now.active) return
    if (now.chapterIndex !== st.chapterIndex || now.engineId !== st.engineId) return
    if (plan === null || plan.planKey !== before.planKey) return
    if (plan.planVersion <= before.planVersion) return
    if (plan.fragments.length !== beforeFragments.length) return
    const player = this.branchOf(now.mode).fragments
    if (player?.replacePending === undefined) return
    if (!player.replacePending(plan.fragments)) return
    run.plan = plan
    run.fragments = plan.fragments
    this.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
    })
  }

  /** 停止听书：flush 当前位置、清定时、复位播放面（用户选的引擎/音色/语速/音量留着）。 */
  stopListening(): void {
    const st = this.state.get()
    if (!st.active && this.current === null) return
    this.runSeq += 1
    this.paramsRestart.cancel()
    this.positionSave.flush()
    const run = this.current
    if (run !== null) {
      run.playSeq += 1
      this.clearRunTimer(run)
      this.cancelInFlight(run)
      if (run.fragments !== null) this.branchOf(modeOf(st.engineId)).fragments?.stop()
    }
    this.current = null
    this.chapterLoading = false
    this.platform.branches.stopAll()
    this.progress.set({ position: 0, duration: 0 })
    const mode = modeOf(st.engineId)
    this.state.set({
      ...initialState(this.capabilitiesOf(mode)),
      engineId: st.engineId,
      voice: st.voice,
      rate: st.rate,
      volume: st.volume,
      mode,
    })
  }

  /**
   * 插件生命周期终点（热替换 / 停用 / 升级）：位置先落盘再停声，介质一起放掉。
   * 与 `stopListening` 的分别：那条是用户的停止，会话与模块都还在；本方法之后模块本身作废。
   * 常驻播放层跨**面板**卸载存活（`ADR-0072`），不跨**插件**卸载：旧会话还响着就是两路叠音。
   */
  dispose(): void {
    // `stopListening` 在「还没有活会话」时早退、不抬代际；先自己抬一次，迟到的 `startSession`
    // 才会在每道 `gen !== runSeq` 上退场，否则卸载终点之后长出一路没人能停的声音（`ADR-0092`）。
    this.runSeq += 1
    // 停止里已 flush 位置并停声；先把这一笔冲出去，别让最后两秒的进度跟着模块一起作废
    this.stopListening()
    // 读数不是「介质已停」的证明：卸载是终点，两条分支的介质一律放掉
    this.teardownOutputs()
  }

  /** 介质与宿主挂钩的整份收尾：两条分支连槽放掉、摘 `pagehide`、清两份防抖（dispose 与测试复位共用）。 */
  private teardownOutputs(): void {
    this.platform.branches.releaseAll()
    this.unwatchPageHide?.()
    this.unwatchPageHide = null
    this.positionSave.cancel()
    this.paramsRestart.cancel()
  }

  /** 暂停：立即 flush 位置（不等防抖窗口），保留当前段现场供 resume 续上。 */
  pauseListening(): void {
    const st = this.state.get()
    if (!st.active) return
    const run = this.current
    if (run !== null) {
      const branch = this.branchOf(st.mode)
      if (this.chapterLoading) {
        // 章正文在途：暂停必须抬播放代际，否则新章载入完成后会按 resumeToken 自动起播。
        // 旧图已被换章入口 stop，这里不必再 pause 它。
        run.playSeq += 1
      } else if (run.fragments !== null && branch.fragments !== undefined) {
        // 分片模式：图自己记 (fragmentIndex, offsetSec)，暂停不抬播放代际（续播要接同一份现场）。
        run.fragmentPaused = branch.fragments.pause()
      } else {
        run.playSeq += 1
        // 暂停住分支：字节型停元素保留现场，直出型撤平台队列（本层播放单位是整段，半句续播与段号对不上）。
        // 收口到**两条**分支：切引擎窗口里旧介质可能还在响。
        this.platform.branches.pauseAll()
      }
    }
    // 立刻让「暂停」可见（`loading` 一并落下）；章正文在途时 `resume` 由 `chapterLoading` 挡住。
    this.state.set({ playing: false, loading: false })
    this.paramsRestart.cancel()
    this.positionSave.flush()
  }

  /** 继续：有回执续播能力的分支先试原地续上同一段字节，其余重新起播当前段。
   *  `loading` 与 `chapterLoading` 期间不接：准备期 / 章正文在途时段域与介质现场还没定。 */
  resumeListening(): void {
    const st = this.state.get()
    const run = this.current
    if (!st.active || run === null || st.playing || st.loading || this.chapterLoading) return
    this.ensurePagehide()
    const branch = this.branchOf(st.mode)
    if (run.fragments !== null && branch.fragments !== undefined) {
      // 分片模式：有暂停游标就原地续，否则从当前片重排（例如首片还没开口就暂停）。
      if (run.fragmentPaused) branch.fragments.resume()
      else this.playFragments(run)
      run.fragmentPaused = false
      this.state.set({ loading: false })
      return
    }
    if (branch.capabilities.receiptResume) {
      const cached = run.receipts.get(st.paragraphIndex)
      const entry = cached !== undefined && cached.paramsKey === this.paramsKeyOf(st) ? cached : null
      if (entry !== null) {
        try {
          const resumed = branch.resume(
            {
              key: entry.key,
              volume: clampNumber(st.volume, TTS_VOLUME.min, TTS_VOLUME.max, TTS_DEFAULTS.volume),
              // 续播的是同一段字节：补速取回执那一格，不取此刻的语速滑杆（引擎换了口径也照旧）
              playbackRate: entry.playbackRate,
            },
            this.segmentHandlers(run, run.playSeq),
          )
          if (resumed) {
            this.state.set({ loading: false })
            return
          }
        } catch {
          this.segmentFailed(run)
          return
        }
      }
    }
    void this.playCurrent(run)
  }

  // ── 段间推进 / 跳段 / 跳章 ──────────────────────────────────────────────────

  /** 同章内前后跳一段；边界上跨章（空章没有可跳的段，也按跳章处理）。
   *  **章正文载入在途**不接（段域还是上一章）；本段合成在途可以跳（`playSeq` 抬升会作废那一发）。
   *  返回的 Promise 只在跨章载入失败时拒绝（`TTS_CHAPTER_LOAD`）。 */
  async skipParagraph(delta: 1 | -1): Promise<void> {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || this.chapterLoading) return
    if (st.paragraphCount === 0) {
      await this.skipChapter(delta)
      return
    }
    const target = st.paragraphIndex + delta
    if (target >= 0 && target < st.paragraphCount) {
      this.seekParagraph(target)
      return
    }
    if (delta === 1) await this.skipChapter(1)
    else await this.moveChapter(run, st.chapterIndex - 1, 'manual', 'last')
  }

  /** 章内滑杆的落点：夹紧到本章段域并起播，与跳段同一条径（落盘、代际抬升、重取当前段）。
   *  **章正文载入在途**不接；本段合成在途可以接。 */
  seekParagraph(index: number): void {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || this.chapterLoading || st.paragraphCount === 0) return
    const target = clampIndex(index, st.paragraphCount - 1)
    if (target === st.paragraphIndex) return
    if (run.fragments !== null) {
      // 分片模式：段落落点换成分片游标，整图从该片重排（旧节点与在途合成一并作废）。
      this.branchOf(st.mode).fragments?.stop()
      run.playSeq += 1
      run.fragmentPaused = false
      run.fragmentIndex = fragmentIndexAtParagraph(run.fragments, target)
      this.state.set({
        paragraphIndex: target,
        paragraphText: run.units[target] ?? '',
        activeFragmentId: null,
        activeFragmentText: null,
        activeSpeakerId: null,
        activeSpeakerName: null,
        activeEmotionTag: null,
        activeDegradedReason: null,
      })
      this.schedulePositionSave()
      this.playFragments(run)
      return
    }
    // 跳走之后没人再听的那一发要停在上游（`ADR-0082`）：只掐当前段那一发，同章预取仍归整趟 run。
    this.cancelCurrentSegment(run)
    run.playSeq += 1
    this.state.set({ paragraphIndex: target, paragraphText: run.units[target] ?? '' })
    this.schedulePositionSave()
    void this.playCurrent(run)
  }

  /** 起播章选择面的落点：换到指定章并从首段起播；选中当前章时回到本章首段。载入失败上抛 `TTS_CHAPTER_LOAD`。 */
  async jumpToChapter(index: number): Promise<void> {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || run.chapters.length === 0) return
    const target = clampIndex(index, run.chapters.length - 1)
    if (target === st.chapterIndex) {
      this.seekParagraph(0)
      return
    }
    await this.moveChapter(run, target, 'manual', 'first')
  }

  /** 前后跳一章（越界什么都不做）；载入失败按手动导航上抛 `TTS_CHAPTER_LOAD`，由界面翻人话。 */
  async skipChapter(delta: 1 | -1): Promise<void> {
    const run = this.current
    if (run === null || !this.state.get().active) return
    await this.moveChapter(run, this.state.get().chapterIndex + delta, 'manual', 'first')
  }

  private async moveChapter(
    run: PlayerRun, target: number, cause: 'auto' | 'manual', paragraph: 'first' | 'last',
  ): Promise<MoveOutcome> {
    if (target < 0 || target >= run.chapters.length) return 'out-of-range'
    // 手跳章 = 用户主动离开「本章」：本章定时随之作废（自动推到章尾才是它该响的时刻）
    if (cause === 'manual' && run.timer?.kind === 'chapter') this.clearRunTimer(run)
    const loadToken = ++run.loadSeq
    run.playSeq += 1
    const resumeToken = run.playSeq
    // 换章决定落下，在途合成（本章预取）当场掐掉；目标正好是已在预取的下一章时先保住它，等正文对上再交接。
    const keepNext = run.nextChapter !== null && run.nextChapter.chapterIndex === target
    this.cancelInFlight(run, { keepNextChapter: keepNext })
    // 分片模式：旧图的节点 / 在途合成当场作废（换章不该让上一章的片继续响）。
    if (run.fragments !== null) this.branchOf(this.state.get().mode).fragments?.stop()
    // 旧声音让不让位归分支：直出型当场撤队，字节型载入期间继续放（用户不会在等待里听见静音）。
    this.branchOf(this.state.get().mode).yieldForLoad()
    this.chapterLoading = true
    this.state.set({ loading: true, playing: false })
    try {
      const units = await this.platform.fetchUnits(run.sourceId, run.bookKey, target)
      if (this.current !== run || loadToken !== run.loadSeq) return 'superseded'
      const current = this.state.get()
      const plan = units.length === 0
        ? null
        : await this.loadChapterPlan(run.sourceId, run.bookKey, target, current.engineId, current.voice)
      if (this.current !== run || loadToken !== run.loadSeq) return 'superseded'
      const fragments = playableFragmentsOf(plan)
      const candidate = run.nextChapter
      run.nextChapter = null
      const paramsKey = this.paramsKeyOf(this.state.get())
      const canHandover = candidate !== null
        && candidate.chapterIndex === target
        && candidate.paramsKey === paramsKey
        && !candidate.abort.signal.aborted
        && candidate.units !== null
        && sameUnits(candidate.units, units)
      const index = paragraph === 'last' && units.length > 0 ? units.length - 1 : 0
      if (canHandover) {
        candidate.handedOver = true
        run.abort = candidate.abort
        run.units = units
        run.receipts = candidate.receipts
        run.inFlight = candidate.inFlight
        run.prefetched = candidate.prefetched
        run.prefetchFailedAt = new Map()
        run.retried.clear()
        const kept = run.receipts.get(index)
        // 若章末已把目标段挂进预载槽就留着直接换槽；目标不是已就绪那一段时才作废预载槽。
        if (kept === undefined || kept.paramsKey !== paramsKey) {
          this.branchOf(this.state.get().mode).dropPreload()
        }
      } else {
        candidate?.abort.abort()
        run.units = units
        run.receipts.clear()
        run.inFlight.clear()
        run.retried.clear()
        run.prefetched.clear()
        run.prefetchFailedAt.clear()
        this.branchOf(this.state.get().mode).dropPreload()
      }
      run.plan = plan
      run.fragments = fragments
      run.directorRecheck = plan?.directorPending === true
      run.nextPlanPrefetched = null
      // 片号在新章从 0 重排：旧的降级账必须清掉，否则同号的另一片会继承黄标。
      run.degradedByFragment.clear()
      run.fragmentIndex = fragments === null ? 0 : fragmentIndexAtParagraph(fragments, index)
      run.fragmentPaused = false
      if (fragments !== null) {
        // 分片模式的回执按片号另存；上一章 / 下一章交过来的逐段回执照旧不用（负键不会撞）。
        run.receipts.clear()
        run.inFlight.clear()
      }
      // 逐段失败留痕随章归零，连败计数不动：死引擎必须跨章累计到阈值才暂停，否则会空走到书末。
      this.chapterLoading = false
      this.state.set({
        chapterIndex: target,
        paragraphCount: units.length,
        paragraphIndex: index,
        paragraphText: units[index] ?? '',
        loading: false,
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
        effectiveTier: plan?.effectiveTier ?? null,
        activeMode: plan?.mode ?? null,
        collisionBudgetExceeded: plan?.collisionBudgetExceeded === true,
      })
      this.schedulePositionSave()
      // 载入期间用户按了暂停 / 跳段（playSeq 被抬过）就不再自动起播——新章停在段首等 resume。
      const stillCurrent = this.current === run && run.playSeq === resumeToken
      if (units.length > 0) {
        if (stillCurrent) {
          if (run.fragments !== null) this.playFragments(run)
          else await this.playCurrent(run)
        }
        return 'moved'
      }
      // 空章没有「播完」事件，自动推进会连续跨过；但载入期间被暂停 / 跳段就必须停住，回 superseded 交 finishChapter 收口。
      return stillCurrent ? 'moved' : 'superseded'
    } catch {
      // 在途那一发已被更新的导航作废就别翻掉新章的 loading，也别把陈旧失败当成「自动推进到头」。
      if (this.current !== run || loadToken !== run.loadSeq) return 'superseded'
      this.cancelNextChapter(run)
      // 旧音频必须当场闭嘴：`playSeq` 已抬，旧槽事件全部作废；直出型已在入口让位过。
      this.branchOf(this.state.get().mode).pause()
      this.chapterLoading = false
      this.state.set({ loading: false, playing: false })
      // 手动导航的失败交回调用方（界面翻人话）；自动推进由 finishChapter 收口成暂停。
      if (cause === 'manual') throw new TtsPlayerError('TTS_CHAPTER_LOAD')
      return 'failed'
    }
  }

  /** 段播完（出声层的 ended / onend）→ 下一段；章尾按定时与下一章是否可载收口。 */
  private advance(run: PlayerRun): void {
    const st = this.state.get()
    if (st.paragraphIndex + 1 < st.paragraphCount) {
      const next = st.paragraphIndex + 1
      this.state.set({ paragraphIndex: next, paragraphText: run.units[next] ?? '' })
      this.schedulePositionSave()
      void this.playCurrent(run)
      return
    }
    void this.finishChapter(run)
  }

  /** 章播完 → 下一章；空章没有「播完」事件，自动推进时连续跨过直到可读章或书末（手动跳章不受影响）。 */
  private async finishChapter(run: PlayerRun): Promise<void> {
    if (run.timer?.kind === 'chapter') {
      this.clearRunTimer(run)
      this.pauseListening()
      return
    }
    let target = this.state.get().chapterIndex + 1
    while (target < run.chapters.length) {
      const loadBefore = run.loadSeq
      const outcome = await this.moveChapter(run, target, 'auto', 'first')
      if (outcome !== 'moved') {
        // 被更新的手动导航作废时不替用户暂停；其余结局只有本轮 moveChapter 仍是最新一发才收口。
        if (outcome !== 'superseded' && this.current === run && run.loadSeq === loadBefore + 1) {
          this.pauseListening()
        }
        return
      }
      if (this.state.get().paragraphCount > 0) return
      target = this.state.get().chapterIndex + 1
    }
    if (this.current === run) this.pauseListening()
  }

  // ── 播放一段（准备与出声都经分支：合成 → 缓存键 / utterance 直出）──────────────

  /** 分片模式：把整章片单交给 WebAudio 图，图按低水位自行合成与排期；回调只推进段落读数。 */
  private playFragments(run: PlayerRun): void {
    const fragments = run.fragments
    const st = this.state.get()
    if (fragments === null) {
      void this.playCurrent(run)
      return
    }
    const player = this.branchOf(st.mode).fragments
    if (player === undefined) {
      void this.playCurrent(run)
      return
    }
    this.paramsRestart.cancel()
    const token = ++run.playSeq
    run.fragmentPaused = false
    run.fragmentRateBase = st.rate
    this.state.set({ loading: true })
    this.progress.set({ position: 0, duration: 0 })
    this.updateFragmentChars(run, run.fragmentIndex)
    const alive = (): boolean => this.current === run && token === run.playSeq
    const handlers: FragmentPlaybackHandlers = {
      onFragmentActive: (fragmentIndex, paragraphIndex) => {
        if (!alive()) return
        run.fragmentIndex = fragmentIndex
        // 高亮与播放解耦：只推进现有 paragraphIndex，正文的 [data-pidx] 跟读自动生效。
        // 真开口同时收口 loading / 清零连败（与直出 / 字节分支同一语义）。
        const fragment = run.fragments?.[fragmentIndex]
        const dialogueFragment = fragment !== undefined && fragment.kind !== 'narration' ? fragment : null
        this.state.set({
          paragraphIndex,
          paragraphText: run.units[paragraphIndex] ?? '',
          playing: true,
          loading: false,
          consecutiveFailures: 0,
          halt: null,
          activeFragmentId: fragment?.id ?? null,
          activeFragmentText: fragment?.text ?? null,
          activeSpeakerId: dialogueFragment?.speakerId ?? null,
          activeSpeakerName: dialogueFragment?.speakerName ?? null,
          activeEmotionTag: dialogueFragment?.emotionTag ?? null,
          activeDegradedReason: run.degradedByFragment.get(fragmentIndex) ?? null,
          effectiveTier: run.plan?.effectiveTier ?? null,
          activeMode: run.plan?.mode ?? null,
          collisionBudgetExceeded: run.plan?.collisionBudgetExceeded === true,
        })
        this.updateFragmentChars(run, fragmentIndex)
        this.schedulePositionSave()
        // 导演回执是一发后台请求，等播放推进到第 3 片才复查——此时后面通常还有没发起
        // 合成的尾部可换；已经排期 / 在途 / 已合成的片一行不动（`replacePending` 只换尾部）。
        if (run.directorRecheck && fragmentIndex >= 2) {
          run.directorRecheck = false
          void this.refreshDirectorTail(run)
        }
        this.prefetchNextChapterPlan(run)
      },
      onProgress: (position, duration) => {
        if (!alive()) return
        this.progress.set({ position, duration })
      },
      onDegraded: (fragmentIndex, degraded) => {
        if (!alive()) return
        // 非致命黄标：正常出声，绝不递增 consecutiveFailures（不变量 7）。
        // 预取合成可能先于该片开口：原因按片号记账，只有它真是当前活片时才上屏。
        run.degradedByFragment.set(fragmentIndex, degraded.reason)
        this.state.set({
          degraded,
          ...(fragmentIndex === run.fragmentIndex ? { activeDegradedReason: degraded.reason } : {}),
        })
      },
      onEnded: () => {
        if (!alive()) return
        void this.finishChapter(run)
      },
      onError: (fragmentIndex) => {
        if (!alive()) return
        // 预取片失败只剪那一片（图内 `failed` 集合已跳过它并继续排后续），不为它停掉正在响的码流、
        // 也不把预取失败算进连败；只有当前活片失败才走段失败径（计数 + 从下一片重排）。
        if (fragmentIndex !== run.fragmentIndex) return
        // 暂停 / 收口中迟到的失败不许替用户把播放拉起来（分片暂停不抬 playSeq，`alive` 仍为真）。
        const paused = this.state.get()
        if (!paused.playing && !paused.loading) return
        this.segmentFailed(run)
      },
    }
    try {
      player.play(
        fragments,
        run.fragmentIndex,
        (fragment, fragmentIndex, signal) => this.fragmentReceipt(run, fragment, fragmentIndex, signal, token),
        handlers,
        {
          volume: clampNumber(st.volume, TTS_VOLUME.min, TTS_VOLUME.max, TTS_DEFAULTS.volume),
          // 残差补速由每片合成回执的 `playbackRate` 驱动（`ADR-0081`），不再把用户倍率直接压给播放器。
          playbackRate: 1,
        },
      )
    } catch {
      // 分片图起不来（环境缺 WebAudio 且没有兜底元素等）：退回逐段，不留一个假装在放的状态。
      void this.playCurrent(run)
    }
  }

  /** 分片合成：回执按「负片号」另存（不撞 T0 的段号键），请求带 speaker / instruction / fallbackVoice。
 *  片号必须是**计划数组下标**：`fragment.fragmentIndex` 是段内序号，常见计划每段只有一片、全是 0，
 *  拿它当回执键会把整章的合成折成同一份回执（听同一句、换段不换音）。 */
  private fragmentReceipt(
    run: PlayerRun, fragment: TtsPlanFragment, fragmentIndex: number, signal: AbortSignal, token: number,
  ): Promise<ReceiptEntry> {
    return this.receiptFor(
      run, -1 - fragmentIndex, fragment.text, signal, 'segment',
      () => this.current === run && token === run.playSeq, fragment,
    )
  }

  /** 字数加权进度的原料：总字数 / 已完成片字数 / 当前片字数；只喂现有唯一章内进度条（ADR-0075）。 */
  private updateFragmentChars(run: PlayerRun, fragmentIndex: number): void {
    const fragments = run.fragments
    if (fragments === null) return
    let total = 0
    let completed = 0
    let active = 0
    fragments.forEach((fragment, index) => {
      const chars = Array.from(fragment.text).length
      total += chars
      if (index < fragmentIndex) completed += chars
      else if (index === fragmentIndex) active = chars
    })
    this.state.set({ totalChars: total, completedChars: completed, activeFragmentChars: active })
  }

  private async playCurrent(run: PlayerRun): Promise<void> {
    // 这一发本身就是「按当前参数起播」：取消排队的同义重取，免得它两拍后打断新段。
    this.paramsRestart.cancel()
    const token = ++run.playSeq
    const st = this.state.get()
    const index = st.paragraphIndex
    const text = run.units[index]
    if (text === undefined) {
      // 空段：读数写「不在放」之前先把声音收掉，别让旧介质替一个没有的段继续响。
      this.platform.branches.pauseAll()
      this.state.set({ loading: false, playing: false })
      return
    }
    const branch = this.branchOf(st.mode)
    this.state.set({
      loading: true,
      paragraphText: text,
      // 逐段路径没有片身份：把上一章的活片读数收干净，胶囊不拿旧说话人冒充当前。
      activeFragmentId: null,
      activeSpeakerId: null,
      activeSpeakerName: null,
      activeEmotionTag: null,
      activeDegradedReason: null,
    })
    this.schedulePositionSave()
    // 换段即归零（直出 / 字节同口径）：读数只认活槽计时，不等合成落地才清。
    this.progress.set({ position: 0, duration: 0 })
    // 参数变更要按「本段合成在途」判，不能只看 `loading`（章正文载入也写这一格）。
    run.synthToken = token
    const paramsKey = this.paramsKeyOf(st)
    const handlers = this.segmentHandlers(run, token)
    const host: BranchHost = {
      // 回执落盘看仍在同章同参（暂停期间落地也留着续播复用），交回介质才看 playSeq（旧发不得开口）。
      receipt: async (job) => {
        const entry = await this.receiptFor(
          run, job.index, job.text, job.signal, 'segment', this.stillHereGuard(run, paramsKey),
        )
        return this.current === run && token === run.playSeq
          ? {
              key: entry.key,
              playbackRate: entry.playbackRate,
              ...(entry.degraded === undefined ? {} : { degraded: entry.degraded }),
            }
          : null
      },
      // 音量在准备之后活读：合成在途的窗口里音量条还能动，入口快照会把用户刚拖到的值盖回去
      voice: () => {
        const s = this.state.get()
        return {
          voice: s.voice,
          rate: s.rate,
          volume: clampNumber(s.volume, TTS_VOLUME.min, TTS_VOLUME.max, TTS_DEFAULTS.volume),
        }
      },
    }
    try {
      const outcome = await branch.start({ index, text, signal: run.segAbort.signal }, handlers, host)
      if (outcome === 'failed') {
        if (this.current === run && token === run.playSeq) this.segmentFailed(run)
        return
      }
      // `cancelled` = 这一发已被更新的动作作废（跳章 / 换参数 / 停止）：静默收口，不记账。
      if (outcome !== 'started' || this.current !== run || token !== run.playSeq) return
      // 本段已交给介质并完成换槽：先清在途位，再同步下一段的预载槽。
      if (run.synthToken === token) run.synthToken = null
      if (branch.capabilities.prefetch) this.prefetchAround(run)
    } catch {
      if (this.current !== run || token !== run.playSeq) return
      this.segmentFailed(run)
    } finally {
      // 参数变更会另起一发（它已经占了这个位）；只有仍是自己那一发时才清空。
      if (run.synthToken === token) run.synthToken = null
    }
  }

  /** 一段的出声回调：两条分支共用同一套事实语义，token 守卫在这里。
   *  `prepared` = 准备期结束（字节型交给介质时调）；`start` = 真开口（记在放、连败清零、停因消失）；
   *  `done` = 这一段播完就推进（不看 `playing`：平台可能吞掉开口事件直接回 onend）；
   *  `fail` = 介质没成（分支能自愈先自愈一次，否则走段失败）。旧介质的迟到事件按 token 拦下。 */
  private segmentHandlers(run: PlayerRun, token: number): OutputHandlers {
    const alive = (): boolean => this.current === run && token === run.playSeq
    return {
      prepared: () => {
        if (!alive()) return
        this.state.set({ loading: false })
      },
      start: () => {
        if (!alive()) return
        // 真开口才算这一段在放：连败从这一刻清零（起播只是发起加载，不是成功）。
        this.state.set({ playing: true, loading: false, consecutiveFailures: 0, halt: null })
        this.schedulePositionSave()
      },
      done: () => {
        if (!alive()) return
        this.advance(run)
      },
      fail: () => {
        if (!alive()) return
        const branch = this.branchOf(this.state.get().mode)
        // 回执已发、字节未取之间缓存条目被 prune 是可能的（读口回 404）：能自愈的分支每段重来一次
        // （删旧回执、作废介质现场、重新合成）；第二次仍失败才走段失败径，免得坏音频无限重来。
        if (branch.capabilities.selfHeal) {
          const failedAt = this.state.get().paragraphIndex
          if (!run.retried.has(failedAt)) {
            run.retried.add(failedAt)
            run.receipts.delete(failedAt)
            run.prefetched.delete(failedAt)
            run.inFlight.delete(failedAt)
            run.prefetchFailedAt.delete(failedAt)
            branch.invalidate()
            void this.playCurrent(run)
            return
          }
        }
        this.segmentFailed(run)
      },
      progress: (position, duration) => {
        if (!alive()) return
        this.progress.set({ position, duration })
      },
      degraded: (degraded) => {
        if (!alive()) return
        // 单片降级不是失败：黄标只记读数，不碰 consecutiveFailures（不变量 7）。
        this.state.set({ degraded, activeDegradedReason: degraded.reason })
      },
    }
  }

  /** 单段失败：连败计数，未到线跳过继续，到线暂停并公布停因（`halt`）——阈值判据只此一处。 */
  private segmentFailed(run: PlayerRun): void {
    const st = this.state.get()
    const consecutive = st.consecutiveFailures + 1
    const stopped = consecutive >= TTS_MAX_CONSECUTIVE_FAILURES
    // 先抬 playSeq 再收口（与暂停、换章同一手法）：直出介质被 pause 会补发 canceled
    // 事件，抬过之后它落在旧发上作废。切引擎窗口里旧介质可能还在念，两条一起闭嘴再记账。
    run.playSeq += 1
    this.platform.branches.pauseAll()
    this.state.set({
      consecutiveFailures: consecutive,
      playing: false,
      loading: false,
      ...(stopped ? { halt: { reason: 'consecutive-failures' as const, failures: consecutive } } : {}),
    })
    if (stopped) {
      this.pauseListening()
      return
    }
    if (run.fragments !== null) {
      // 单片失败只剪这一片：停图后从下一片续排；没有下一片就把本章收口（不退回 T0 念整段）。
      this.branchOf(st.mode).fragments?.stop()
      const next = run.fragmentIndex + 1
      if (next < run.fragments.length) {
        run.fragmentIndex = next
        this.playFragments(run)
      } else {
        void this.finishChapter(run)
      }
      return
    }
    this.advance(run)
  }

  // ── 预取（fire-and-forget 暖缓存）───────────────────────────────────────────

  /** 每次起播后同步下一段音频槽预载、推进同章自适应预取窗；进末 3 段再预热下一章开头 N 段。 */
  private prefetchAround(run: PlayerRun): void {
    // 分片模式的低水位合成由图自己管（并发 2 / 15s 缓冲），会话不再叠一层逐段预取。
    if (run.fragments !== null) return
    this.syncNextAudioPreload(run)
    this.pumpPrefetch(run)
    const st = this.state.get()
    if (st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS) {
      this.prefetchNextChapter(run)
    }
  }

  /** 分片模式进入章尾窗口时 fire-and-forget 预热下一章计划（含服务端后台导演），换章即刻命中成品。 */
  private prefetchNextChapterPlan(run: PlayerRun): void {
    if (run.fragments === null || this.platform.fetchPlan === undefined) return
    if (this.platform.defaults().prefetchParagraphs <= 0) return
    if (run.directorRecheck) return
    const st = this.state.get()
    if (this.platform.engineTierOf?.(st.engineId) === 'T0') return
    if (this.branchOf(modeOf(st.engineId)).fragments === undefined) return
    const nextChapter = st.chapterIndex + 1
    if (nextChapter >= run.chapters.length || run.nextPlanPrefetched === nextChapter) return
    const nearParagraphTail = st.paragraphCount > 0 && st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS
    const nearFragmentTail = run.fragmentIndex >= Math.max(0, run.fragments.length - 6)
    if (!nearParagraphTail && !nearFragmentTail) return
    run.nextPlanPrefetched = nextChapter
    void this.platform.fetchPlan({
      sourceId: run.sourceId,
      bookKey: run.bookKey,
      chapterIndex: nextChapter,
      engineId: st.engineId,
      voice: st.voice,
    }).catch(() => undefined)
  }

  /** 预取在途守卫：run 换了、loadSeq 作废了、章挪了、参数变了，在途结果一律丢弃。参数位必填——
   *  漏传等于放旧参数的回执进新参数的 `receipts`，那是念错音色的唯一入口。 */
  private stillHereGuard(run: PlayerRun, paramsKey: string): () => boolean {
    const token = run.loadSeq
    const chapter = this.state.get().chapterIndex
    return (): boolean =>
      this.current === run
      && run.loadSeq === token
      && this.state.get().chapterIndex === chapter
      && this.paramsKeyOf(this.state.get()) === paramsKey
  }

  private activePrefetchCount(run: PlayerRun): number {
    let active = 0
    for (const entry of run.inFlight.values()) {
      if (entry.scope === 'run' && !entry.signal.aborted) active += 1
    }
    return active
  }

  /** 把「紧邻下一段」（同章下段，或章末时的下章首段）的已就绪回执挂入出声预载槽。 */
  private syncNextAudioPreload(run: PlayerRun): void {
    // 本段还在等回执换槽或章正文载入中时不碰预载槽，避免把即将启用的待播槽顶掉。
    if (run.synthToken !== null || this.chapterLoading) return
    const st = this.state.get()
    if (st.paragraphCount === 0) return
    const branch = this.branchOf(st.mode)
    if (!branch.capabilities.prefetch) return
    const paramsKey = this.paramsKeyOf(st)
    if (st.paragraphIndex + 1 < st.paragraphCount) {
      const next = run.receipts.get(st.paragraphIndex + 1)
      if (next !== undefined && next.paramsKey === paramsKey) branch.preload(next.key)
      return
    }
    const nextCh = run.nextChapter
    if (
      nextCh !== null
      && nextCh.chapterIndex === st.chapterIndex + 1
      && nextCh.paramsKey === paramsKey
      && !nextCh.abort.signal.aborted
    ) {
      const first = nextCh.receipts.get(0)
      if (first !== undefined && first.paramsKey === paramsKey) branch.preload(first.key)
    }
  }

  /** 按升序填满同章预取并发槽：常规段看后 2 段，短句对话延至最多 4 段且受并发上限节制。 */
  private pumpPrefetch(run: PlayerRun): void {
    if (run.fragments !== null) return
    const st = this.state.get()
    const branch = this.branchOf(st.mode)
    // 分支没有预取面：在途的预取链到此为止（直出不出字节，合成请求会拿浏览器引擎 id 打空）。
    if (!branch.capabilities.prefetch) return
    const paramsKey = this.paramsKeyOf(st)
    for (const index of prefetchTargets(run.units, st.paragraphIndex)) {
      if (this.activePrefetchCount(run) >= PREFETCH_CONCURRENCY) break
      const cached = run.receipts.get(index)
      if (cached !== undefined && cached.paramsKey === paramsKey) continue
      const existing = run.inFlight.get(index)
      if (existing !== undefined && existing.paramsKey === paramsKey && !existing.signal.aborted) {
        if (!run.prefetched.has(index)) {
          run.prefetched.add(index)
          this.watchPrefetch(run, index, existing.promise, this.stillHereGuard(run, paramsKey))
        }
        continue
      }
      if (run.prefetched.has(index)) continue
      if (run.prefetchFailedAt.get(index) === st.paragraphIndex) continue
      const text = run.units[index]
      if (text === undefined) continue
      this.startPrefetchParagraph(run, index, text, paramsKey)
    }
  }

  private startPrefetchParagraph(
    run: PlayerRun, index: number, text: string, paramsKey: string,
  ): void {
    run.prefetched.add(index)
    const stillHere = this.stillHereGuard(run, paramsKey)
    const signal = run.abort.signal
    const promise = this.receiptFor(run, index, text, signal, 'run', stillHere)
    this.watchPrefetch(run, index, promise, stillHere)
  }

  private watchPrefetch(
    run: PlayerRun, index: number, promise: Promise<ReceiptEntry>, stillHere: () => boolean,
  ): void {
    void promise.then(
      () => {
        if (!stillHere() || !this.branchOf(this.state.get().mode).capabilities.prefetch) return
        run.prefetchFailedAt.delete(index)
        this.syncNextAudioPreload(run)
      },
      () => {
        if (!stillHere()) return
        run.prefetched.delete(index)
        run.prefetchFailedAt.set(index, this.state.get().paragraphIndex)
      },
    ).finally(() => {
      if (!stillHere() || !this.branchOf(this.state.get().mode).capabilities.prefetch) return
      this.pumpPrefetch(run)
    }).catch(() => undefined)
  }

  /** 下一章开头 N 段：持独立取消位，跨入该章时把正文、已就绪回执与在途合成原样交接给新章。 */
  private prefetchNextChapter(run: PlayerRun): void {
    // 分片模式的下一章预热归后续章节；播放层只保证本章低水位排期。
    if (run.fragments !== null) return
    // 分支没有预取面：字节预取链到此为止（直出不出字节，合成请求会拿浏览器引擎 id 打空）。
    const st = this.state.get()
    if (!this.branchOf(st.mode).capabilities.prefetch) return
    const count = this.platform.defaults().prefetchParagraphs
    // 0 = 不预取下一章：已经发起的那一份也要当场作废，配置改成 0 不该等下一次换章才生效。
    if (count <= 0) {
      this.cancelNextChapter(run)
      return
    }
    const target = st.chapterIndex + 1
    if (target >= run.chapters.length) return
    const paramsKey = this.paramsKeyOf(st)
    const active = run.nextChapter
    // 旧档发出的预取按那一发走完（调小非 0 档不追回），档位在出发时读到什么就按什么。
    if (
      active !== null
      && active.chapterIndex === target
      && active.paramsKey === paramsKey
      && !active.abort.signal.aborted
    ) {
      return
    }
    this.cancelNextChapter(run)
    const nextCh: NextChapterPrefetch = {
      chapterIndex: target,
      paramsKey,
      abort: new AbortController(),
      units: null,
      receipts: new Map(),
      inFlight: new Map(),
      prefetched: new Set(),
      handedOver: false,
    }
    run.nextChapter = nextCh
    // 交接位由 `moveChapter` 在异步边界外置位：用函数读，避免 TS 按首次守卫把 `handedOver` 窄化成恒假。
    const isHandedOver = (): boolean => nextCh.handedOver
    const stillOwning = (): boolean =>
      this.current === run
      && run.nextChapter === nextCh
      && !isHandedOver()
      && this.state.get().chapterIndex === target - 1
      && this.paramsKeyOf(this.state.get()) === paramsKey
      && !nextCh.abort.signal.aborted
      && this.branchOf(this.state.get().mode).capabilities.prefetch
    const stillHandedOver = (): boolean =>
      this.current === run
      && isHandedOver()
      && this.state.get().chapterIndex === target
      && this.paramsKeyOf(this.state.get()) === paramsKey
      && !nextCh.abort.signal.aborted
      && this.branchOf(this.state.get().mode).capabilities.prefetch
    const stillLive = (): boolean => stillOwning() || stillHandedOver()
    void (async (): Promise<void> => {
      let units: string[]
      try {
        units = await this.platform.fetchUnits(run.sourceId, run.bookKey, target)
      } catch {
        if (run.nextChapter === nextCh) run.nextChapter = null
        return
      }
      if (!stillOwning()) {
        if (run.nextChapter === nextCh) run.nextChapter = null
        return
      }
      nextCh.units = units
      for (const [i, text] of units.slice(0, count).entries()) {
        if (isHandedOver() || !stillOwning()) return
        const signal = nextCh.abort.signal
        nextCh.prefetched.add(i)
        const inFlightEntry: InFlightReceipt = {
          paramsKey,
          scope: 'run',
          signal,
          promise: Promise.resolve({ paramsKey, key: '', playbackRate: 1 }),
        }
        const promise = this.platform.synthesize(this.synthesisRequest(text), { signal }).then(
          (receipt) => {
            if (nextCh.inFlight.get(i) === inFlightEntry) nextCh.inFlight.delete(i)
            const entry: ReceiptEntry = {
              paramsKey,
              key: receipt.key,
              playbackRate: receipt.playbackRate,
              ...(receipt.degraded === undefined ? {} : { degraded: receipt.degraded }),
            }
            if (stillLive()) {
              nextCh.receipts.set(i, entry)
              this.syncNextAudioPreload(run)
            }
            return entry
          },
          (err: unknown) => {
            if (nextCh.inFlight.get(i) === inFlightEntry) nextCh.inFlight.delete(i)
            if (stillLive()) {
              nextCh.prefetched.delete(i)
              if (isHandedOver()) run.prefetchFailedAt.set(i, this.state.get().paragraphIndex)
            }
            throw (err instanceof Error ? err : new Error(String(err)))
          },
        )
        inFlightEntry.promise = promise
        void promise.catch(() => undefined)
        nextCh.inFlight.set(i, inFlightEntry)
        await promise.catch(() => undefined)
        if (isHandedOver()) {
          // 跨入目标章后退出整章 N 段串行暖缓存，把后续按同章窗口节制预取交回 pumpPrefetch。
          if (stillHandedOver()) {
            this.syncNextAudioPreload(run)
            this.pumpPrefetch(run)
          }
          return
        }
      }
    })().catch(() => undefined)
  }

  // ── 播放参数（按书记忆：随下一笔位置落盘写回 listen）──────────────────────────

  setListenRate(rate: number): void {
    const st = this.state.get()
    const next = clampNumber(rate, TTS_RATE.min, TTS_RATE.max, st.rate)
    this.state.set({ rate: next })
    // 分片模式的活节点即时按比例缩放倍率；回执缓存仍按参数键作废（重合成只在手停后）。
    const run = this.current
    if (run !== null && run.fragments !== null) {
      const base = run.fragmentRateBase > 0 ? run.fragmentRateBase : 1
      this.branchOf(st.mode).fragments?.setPlaybackRate(next / base)
    }
    // 滑杆是逐档 change：状态即时、回执即时清，重取当前段等手停下来（见 PARAMS_RESTART_DEBOUNCE_MS）。
    this.synthesisParamsChanged(true)
  }

  setListenVolume(volume: number): void {
    const st = this.state.get()
    const next = clampNumber(volume, TTS_VOLUME.min, TTS_VOLUME.max, st.volume)
    this.state.set({ volume: next })
    // 音量落到当前分支的活介质；直出型没有可调的活介质（改动从下一段起生效，分支自己消化）。
    this.branchOf(st.mode).setVolume(next)
    this.branchOf(st.mode).fragments?.setVolume(next)
    this.schedulePositionSave()
  }

  setListenVoice(voice: string | null): void {
    const prev = this.state.get()
    this.state.set({ voice })
    const run = this.current
    if (run !== null && run.fragments !== null && this.platform.fetchPlan !== undefined) {
      // 分片模式下旁白音色进计划缓存键（排除同音色）：异步重拉本章计划，保留既有容错语义。
      this.cancelInFlight(run)
      run.receipts.clear()
      run.prefetched.clear()
      run.prefetchFailedAt.clear()
      this.branchOf(prev.mode).dropPreload()
      this.schedulePositionSave()
      void this.refreshPlanWithFallback(true).catch(() => undefined)
      return
    }
    this.synthesisParamsChanged()
  }

  /**
   * 换朗读源。音色 id 不跨引擎互通：换源时清掉本书记住的旧 id，不把上一家的 id 送进新引擎。
   * **换到直出源要先等语音表**（Chromium 首读常是空表，当场拒会把「还在加载」误报成「设备没有语音」）；
   * 等不到才按 `TTS_NO_VOICES` 拒——与 `startSession` 同一条判据、同一个半径。
   * 跨档切换（T0 ↔ T1/T2 或切向直出）先停旧分片图并清空计划读数，再按新引擎重拉本章计划。
   */
  async setListenEngine(engineId: string): Promise<void> {
    const st = this.state.get()
    const mode = modeOf(engineId)
    const branch = this.branchOf(mode)
    if (engineId !== st.engineId) {
      const gate = branch.ready()
      if (gate !== true && !(await gate)) throw new TtsPlayerError('TTS_NO_VOICES')
    }
    // 等待窗口里会话可能已经变了：按落地时现场收口；换了书则整笔作废（切源是点给这本书的参数）。
    const latest = this.state.get()
    if (latest.bookKey !== st.bookKey) return
    const prevMode = latest.mode
    const run = this.current
    const engineChanged = latest.engineId !== engineId
    if (!engineChanged || run === null || !latest.active) {
      this.state.set({
        engineId,
        mode,
        segmentProgress: branch.capabilities.segmentProgress,
        voiceTable: branch.capabilities.voiceTable,
      })
      this.synthesisParamsChanged()
      return
    }

    const shouldPlay = this.shouldRestart(run)
    this.branchOf(prevMode).fragments?.stop()
    this.branchOf(prevMode).pause()
    this.branchOf(prevMode).dropPreload()
    run.fragmentPaused = false
    run.plan = null
    run.fragments = null
    run.directorRecheck = false
    run.nextPlanPrefetched = null
    run.degradedByFragment.clear()
    run.fragmentIndex = 0
    run.receipts.clear()
    run.prefetched.clear()
    run.prefetchFailedAt.clear()
    this.cancelInFlight(run)
    this.paramsRestart.cancel()

    this.state.set({
      engineId,
      mode,
      segmentProgress: branch.capabilities.segmentProgress,
      voiceTable: branch.capabilities.voiceTable,
      voice: null,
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
      effectiveTier: null,
      activeMode: null,
      collisionBudgetExceeded: false,
      ...(shouldPlay ? { playing: false, loading: true } : {}),
    })
    this.schedulePositionSave()

    if (mode === 'direct' || this.branchOf(mode).fragments === undefined || this.platform.fetchPlan === undefined) {
      if (shouldPlay) {
        run.playSeq += 1
        void this.playCurrent(run)
      }
      return
    }

    const token = ++run.playSeq
    const targetChapter = latest.chapterIndex
    const plan = run.units.length === 0
      ? null
      : await this.loadChapterPlan(run.sourceId, run.bookKey, targetChapter, engineId, null)
    const nowState = this.state.get()
    if (
      this.current !== run
      || !nowState.active
      || nowState.engineId !== engineId
      || nowState.chapterIndex !== targetChapter
    ) return
    const fragments = playableFragmentsOf(plan)
    run.plan = plan
    run.fragments = fragments
    run.directorRecheck = plan?.directorPending === true
    run.nextPlanPrefetched = null
    run.fragmentIndex = fragments === null ? 0 : fragmentIndexAtParagraph(fragments, nowState.paragraphIndex)
    this.state.set({
      effectiveTier: plan?.effectiveTier ?? null,
      activeMode: plan?.mode ?? null,
      collisionBudgetExceeded: plan?.collisionBudgetExceeded === true,
    })
    // 等待计划期间被暂停（playSeq 已被抬或 loading 已落下）则不自动拉起播放。
    const stillWantPlay = shouldPlay && run.playSeq === token && (nowState.playing || nowState.loading)
    if (!stillWantPlay) return
    if (fragments !== null) this.playFragments(run)
    else void this.playCurrent(run)
  }

  /** 引擎/音色/语速变了：旧回执与预载作废；正在放就按新参数重取当前段（`deferred` 走防抖，别逐档打断）。 */
  private synthesisParamsChanged(deferred = false): void {
    const run = this.current
    const willRestart = run !== null && this.shouldRestart(run)
    if (run !== null) {
      if (run.fragments !== null && (!deferred || !willRestart)) {
        this.branchOf(this.state.get().mode).fragments?.stop()
        // 图的暂停现场随 stop 一起没了：不把标志复位，续播会去 resume 一个已空的图（第一下无声）。
        run.fragmentPaused = false
      }
      run.receipts.clear()
      run.prefetched.clear()
      run.prefetchFailedAt.clear()
      this.branchOf(this.state.get().mode).dropPreload()
      // 旧参数的那几发（含预取与下一章预取）再也不会被这一趟用上：掐掉，别让它继续花上游的合成
      run.nextPlanPrefetched = null
      this.cancelInFlight(run)
    }
    this.schedulePositionSave()
    if (run === null || !willRestart) return
    if (deferred) {
      this.paramsRestart()
      return
    }
    this.paramsRestart.cancel()
    this.restartForParams()
  }

  /** 「现在重取当前段」的判据：在放、当前分支还占着介质，或本段合成在途（章正文在途除外）。 */
  private shouldRestart(run: PlayerRun): boolean {
    const st = this.state.get()
    // 直出型在 `onstart` 之前 playing 还是假，但 utterance 已进平台队列，`held()` 补上这一段。
    // 字节型合成在途时 playing 也还是假：`synthToken` 在且 loading 而**不是**章正文在途，同样要重取。
    const synthInFlight = run.synthToken !== null && st.loading && !this.chapterLoading
    const fragmentInFlight = run.fragments !== null && st.loading && !this.chapterLoading
    return st.playing || this.platform.branches.held() || synthInFlight || fragmentInFlight
  }

  /** 按新参数重取当前段：判据与 `playCurrent` 同一份现场，判决已过期（暂停/停止）就不动。 */
  private restartForParams(): void {
    const run = this.current
    if (run === null || !this.state.get().active || !this.shouldRestart(run)) return
    if (run.fragments !== null) {
      // 延迟防抖结束：此时才把活图停掉并从当前片按新参数重排（拖动滑杆期间声音不中断）。
      this.branchOf(this.state.get().mode).fragments?.stop()
      run.fragmentPaused = false
      this.playFragments(run)
      return
    }
    run.playSeq += 1
    void this.playCurrent(run)
  }

  /** 定时：`minutes` 后暂停；`'chapter'` = 本章末尾暂停；null = 取消。会话级，不落盘。 */
  setListenTimer(minutes: number | 'chapter' | null): void {
    const run = this.current
    if (run === null || !this.state.get().active) return
    // 校验先于清空：非法档位不该顺手取消一个已定好的定时（只有 null 与合法正数是走得到的形状）。
    if (minutes !== null && minutes !== 'chapter' && (!Number.isFinite(minutes) || minutes <= 0)) return
    this.clearRunTimer(run)
    if (minutes === null) return
    if (minutes === 'chapter') {
      run.timer = { kind: 'chapter' }
      this.state.set({ timerEndAt: null, timerChoice: 'chapter' })
      return
    }
    this.armTimer(run, minutes, this.platform.now() + minutes * 60_000)
  }

  /** 按**到点时刻**挂定时（换起播点后复位共用）：已过期当场收口，不从「现在」重新充满——换起播点不是重定一次时。 */
  private armTimer(run: PlayerRun, choice: number, at: number): void {
    this.clearRunTimer(run)
    const remaining = at - this.platform.now()
    if (remaining <= 0) {
      this.pauseListening()
      return
    }
    const cancel = this.platform.after(remaining, () => { this.expireTimer(run) })
    run.timer = { kind: 'at', at, cancel }
    this.state.set({ timerEndAt: at, timerChoice: choice })
  }

  private expireTimer(run: PlayerRun): void {
    if (this.current !== run) return
    this.clearRunTimer(run)
    this.pauseListening()
  }

  private clearRunTimer(run: PlayerRun): void {
    if (run.timer?.kind === 'at') run.timer.cancel()
    run.timer = null
    if (this.current === run) this.state.set({ timerEndAt: null, timerChoice: null })
  }

  /** 听书缺省生效值变化时的空闲投影（活跃时不打断播放）：engineId 变化换 mode 与能力面。
   *  只管派生状态——取值与裁决归 `tts-defaults.ts` 的链子，这里不 merge、不持缺省袋。 */
  applyIdleDefaults(d: TtsDefaults): void {
    if (this.state.get().active) return
    const mode = modeOf(d.engineId)
    const capabilities = this.capabilitiesOf(mode)
    this.state.set({
      engineId: d.engineId,
      rate: d.rate,
      volume: d.volume,
      mode,
      segmentProgress: capabilities.segmentProgress,
      voiceTable: capabilities.voiceTable,
    })
  }

  // ── 从阅读位置起播 ──────────────────────────────────────────────────────────

  /** 在**当前这本书**的会话里换到阅读位置起播：位置解析与起播管线都归 `startFromReadingPosition`。 */
  async playFromReadingPosition(): Promise<void> {
    const st = this.state.get()
    if (st.bookKey === null || st.sourceId === null) return
    await this.startFromReadingPosition({
      sourceId: st.sourceId, bookKey: st.bookKey, title: st.title,
    })
  }

  /** 「从阅读位置起播」的唯一解析链：显式目标 → 实时探针 → 当前章 → 书架 progress；解析结果交给同一条取数管线。 */
  async startFromReadingPosition(p: StartFromReadingPositionInput): Promise<void> {
    const st = this.state.get()
    const activeSame = st.active && st.bookKey === p.bookKey && st.sourceId === p.sourceId
    const timerChoice = p.timerChoice !== undefined ? p.timerChoice : (activeSame ? st.timerChoice : null)
    const timerEndAt = p.timerChoice !== undefined ? null : (activeSame ? st.timerEndAt : null)
    let target = p.target ?? null
    if (target === null) {
      const probe = readingProbeNow()
      if (probe !== null) {
        try { target = probe() } catch { target = null }
      }
    }
    const base: StartListeningInput = {
      sourceId: p.sourceId,
      bookKey: p.bookKey,
      title: p.title,
      resume: 'position',
      ...(activeSame
        ? { engineId: st.engineId, voice: st.voice, rate: st.rate, volume: st.volume }
        : {}),
      ...(p.engineId !== undefined ? { engineId: p.engineId } : {}),
      ...(p.voice !== undefined ? { voice: p.voice } : {}),
      ...(p.rate !== undefined ? { rate: p.rate } : {}),
      ...(p.volume !== undefined ? { volume: p.volume } : {}),
      ...(target !== null
        ? { chapterIndex: target.chapterIndex, paragraphIndex: target.paragraphIndex }
        : {
            // 「当前章」是**阅读器的**当前章（调用方给），不是播放层记着的那一章：探针量不到时
            // （正文未落版、舞台在轨迹页），拿播放层那一章当兜底会把「从阅读位置起播」送回旧章。
            ...(p.fallbackChapter !== undefined
              ? { fallbackChapter: p.fallbackChapter }
              : (activeSame ? { fallbackChapter: st.chapterIndex } : {})),
            fallbackToShelfParagraph: true,
          }),
    }
    await this.startListening(base)
    if (!this.stillOn(p.bookKey)) return
    if (timerChoice !== null) {
      if (timerChoice === 'chapter' || timerEndAt === null) this.setListenTimer(timerChoice)
      else this.restoreTimerAt(timerChoice, timerEndAt)
    }
  }

  /** 会话重建后的定时复位（`startFromReadingPosition` 专用）：只认到点时刻，不重算时长。 */
  private restoreTimerAt(choice: number, endAt: number): void {
    const run = this.current
    if (run === null || !this.state.get().active) return
    this.armTimer(run, choice, endAt)
  }

  private stillOn(bookKey: string): boolean {
    const st = this.state.get()
    return st.active && st.bookKey === bookKey
  }

  // ── 回阅读器（一次性重定位现场）────────────────────────────────────────────

  /**
   * 「回阅读器」的交接现场：迷你条记下当前听书位置并切到阅读器；阅读器**开书时**取走它，
   * 当 ReaderSession 的恢复目标（`open` 的第三参）。
   *
   * 为什么不是跳章：`requestJump`/`settleJump` 会把「读到第 N 章」立即写进存档，把定位动作记成
   * 一次阅读；恢复路径（cause `restore`）只站定不写。现场一次性、**按书键**：取走即空。
   * target 直接是章 + 段号（`ADR-0094`）：阅读器按 `[data-pidx]` 找块，段高不等时比例换算不是视觉落点。
   * 两键不匹配既**不消费也不应用**——现场留给它真正的主人，别的书照常回自己的存档 progress。
   */
  requestReaderRelocation(
    sourceId: string, bookKey: string, chapterIndex: number, paragraphIndex: number,
  ): void {
    this.pendingRelocation = {
      sourceId,
      bookKey,
      target: { index: chapterIndex, paragraphIndex },
    }
  }

  /** 阅读器开书时按书键取走现场：两键都匹配才返回并清空；不匹配/没有现场返回 null（不消费）。 */
  takeReaderRelocation(sourceId: string, bookKey: string): ReaderRevealTarget | null {
    const pending = this.pendingRelocation
    if (pending === null || pending.sourceId !== sourceId || pending.bookKey !== bookKey) return null
    this.pendingRelocation = null
    return pending.target
  }

  // ── 位置落盘（只写 listen 支）───────────────────────────────────────────────

  private schedulePositionSave(): void {
    if (!this.state.get().active) return
    this.positionSave()
  }

  /** 位置落盘的唯一出口：同一节拍写 listen 与 progress 两笔；两笔各自尽力而为，一笔失败不拖住另一笔。 */
  private async writePosition(): Promise<void> {
    const st = this.state.get()
    if (!st.active || st.bookKey === null) return
    const offsetRatio = paragraphRatio(st.paragraphIndex, st.paragraphCount)
    const listenSave = this.platform.saveListen(st.bookKey, {
      chapterIndex: st.chapterIndex,
      paragraphIndex: st.paragraphIndex,
      engineId: st.engineId,
      voice: st.voice,
      rate: st.rate,
      volume: st.volume,
    }).catch(() => undefined)
    // 阅读器子树在场 → progress 归阅读会话（按真实视口 / 精确段写）；播放层再写只会与它抢字段（ADR-0093）。
    let readerOwns = false
    try {
      readerOwns = this.platform.readerPresent?.(st.bookKey) === true
    } catch { /* 在场读数失败按不在场处理：宁可多写一笔 progress，也不让听书落盘整条断掉 */ }
    if (readerOwns) {
      await listenSave
      return
    }
    await Promise.all([
      listenSave,
      this.platform.saveProgress(st.bookKey, st.chapterIndex, offsetRatio).catch(() => undefined),
    ])
  }

  private ensurePagehide(): void {
    if (this.unwatchPageHide !== null) return
    this.unwatchPageHide = this.platform.watchPageHide(() => { this.positionSave.flush() })
  }

  /** 测试用整份复位（生产路径不调：面板卸载不是复位时机，见 `ADR-0072`；插件卸载走 `dispose`）。 */
  resetForTests(): void {
    this.runSeq += 1
    this.pendingRelocation = null
    const run = this.current
    if (run !== null) {
      run.playSeq += 1
      this.clearRunTimer(run)
      this.cancelInFlight(run)
      if (run.fragments !== null) this.branchOf(modeOf(this.state.get().engineId)).fragments?.stop()
    }
    this.current = null
    this.chapterLoading = false
    this.teardownOutputs()
    this.progress.set({ position: 0, duration: 0 })
    this.state.set(initialState(this.capabilitiesOf(modeOf(TTS_DEFAULTS.engineId))))
  }

  // ── 内部小件 ────────────────────────────────────────────────────────────────

  private paramsKeyOf(st: TtsPlayerState): string {
    return JSON.stringify([st.engineId, st.voice, st.rate])
  }

  /** 作废本趟在途的合成请求并换新取消位：停止 / 复位、换参数、换章时按。**暂停不在其列**——
   *  续播要接的正是那一发。跳段只走 `cancelCurrentSegment`，预取不受牵连；交接目标章时可保住 `nextChapter`。 */
  private cancelInFlight(run: PlayerRun, opts?: { keepNextChapter?: boolean }): void {
    run.abort.abort()
    run.abort = new AbortController()
    run.segAbort.abort()
    run.segAbort = new AbortController()
    run.inFlight.clear()
    if (opts?.keepNextChapter !== true) this.cancelNextChapter(run)
  }

  private cancelNextChapter(run: PlayerRun): void {
    if (run.nextChapter === null) return
    run.nextChapter.abort.abort()
    run.nextChapter = null
  }

  /** 作废当前段那一发（跳段 / 章内滑杆）：没人再听的是这一段，同章预取不能连坐。 */
  private cancelCurrentSegment(run: PlayerRun): void {
    run.segAbort.abort()
    run.segAbort = new AbortController()
    for (const [index, entry] of run.inFlight) {
      if (entry.scope === 'segment' || entry.signal.aborted) run.inFlight.delete(index)
    }
  }

  private synthesisRequest(text: string, fragment?: TtsPlanFragment): SynthesisRequest {
    const st = this.state.get()
    const voice = fragment?.voiceId ?? st.voice
    const fallbackVoice = fragment !== undefined && voice !== st.voice ? st.voice : null
    return {
      engineId: st.engineId,
      text,
      rate: st.rate,
      ...(voice === null ? {} : { voice }),
      ...(fragment?.instruction === undefined ? {} : { instruction: fragment.instruction }),
      ...(fallbackVoice === null ? {} : { fallbackVoice }),
      ...(fragment === undefined ? {} : { speakerId: fragment.speakerId }),
    }
  }

  /** 取一段的回执（主播放径与预取共用）：同参在途请求复用同一发，各等待方只绑自己的取消位（`ADR-0082`）。 */
  private async receiptFor(
    run: PlayerRun, index: number, text: string, signal: AbortSignal,
    scope: 'run' | 'segment', stillValid: () => boolean = () => true,
    fragment?: TtsPlanFragment,
  ): Promise<ReceiptEntry> {
    const st = this.state.get()
    const paramsKey = this.paramsKeyOf(st)
    const cached = run.receipts.get(index)
    if (cached !== undefined && cached.paramsKey === paramsKey) return cached
    const existing = run.inFlight.get(index)
    if (existing !== undefined && existing.paramsKey === paramsKey && !existing.signal.aborted) {
      const joined = await (existing.signal === signal ? existing.promise : raceAbort(existing.promise, signal))
      if (stillValid()) run.receipts.set(index, joined)
      return joined
    }
    const inFlightEntry: InFlightReceipt = {
      paramsKey,
      scope,
      signal,
      promise: Promise.resolve({ paramsKey, key: '', playbackRate: 1 }),
    }
    const promise = this.platform.synthesize(this.synthesisRequest(text, fragment), { signal }).then(
      (receipt) => {
        if (run.inFlight.get(index) === inFlightEntry) run.inFlight.delete(index)
        const entry: ReceiptEntry = {
          paramsKey,
          key: receipt.key,
          playbackRate: receipt.playbackRate,
          ...(receipt.degraded === undefined ? {} : { degraded: receipt.degraded }),
        }
        // 预取 fire-and-forget：请求在途时可能已跳章，旧章段号不能写进新章 receipts。
        if (stillValid()) run.receipts.set(index, entry)
        return entry
      },
      (err: unknown) => {
        if (run.inFlight.get(index) === inFlightEntry) run.inFlight.delete(index)
        throw (err instanceof Error ? err : new Error(String(err)))
      },
    )
    inFlightEntry.promise = promise
    void promise.catch(() => undefined)
    run.inFlight.set(index, inFlightEntry)
    return promise
  }
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error(String(reason))
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortErrorOf(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** 从当前阅读段找起播片：取第一个落在该段或之后的片；本章没有更后的片则回第一片。 */
function fragmentIndexAtParagraph(
  fragments: readonly TtsPlanFragment[], paragraphIndex: number,
): number {
  const found = fragments.findIndex((fragment) => fragment.paragraphIndex >= paragraphIndex)
  return found >= 0 ? found : 0
}

/** 计划里可交给分片图的那一份：T0 计划（引擎只有单声或用户选了单声）没有可播放的分片，
 *  只用来恢复档位 / 模式读数；播放退回整段。 */
function playableFragmentsOf(plan: TtsChapterPlan | null): readonly TtsPlanFragment[] | null {
  if (plan === null || plan.effectiveTier === 'T0' || plan.fragments.length === 0) return null
  return plan.fragments
}

function prefetchTargets(units: readonly string[], currentIndex: number): number[] {
  const targets: number[] = []
  let chars = 0
  for (let ahead = 1; ahead <= PREFETCH_MAX_AHEAD; ahead += 1) {
    const index = currentIndex + ahead
    const text = units[index]
    if (text === undefined) break
    if (ahead > PREFETCH_MIN_AHEAD && chars >= PREFETCH_MIN_CHARS) break
    targets.push(index)
    chars += Array.from(text).length
  }
  return targets
}

function sameUnits(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function clampIndex(value: number, max: number): number {
  if (max < 0) return 0
  const integer = Number.isFinite(value) ? Math.trunc(value) : 0
  return Math.min(Math.max(0, integer), max)
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}
