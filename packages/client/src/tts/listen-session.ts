import { TTS_DEFAULTS, TTS_RATE, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type {
  SynthesisRequest,
  TtsBookCastView,
  TtsChapterPlan,
  TtsMode,
  TtsPlanFragment,
} from '@dsh-novel/shared/wire.js'
import { ListenPlayback } from './listen-playback.js'
import { ChapterPlanState, ChapterPlanner } from './chapter-plan-state.js'
import { ChapterNavigator } from './listen-navigation.js'
import { CastSaveController } from './listen-cast.js'
import { PrefetchController } from './listen-prefetch.js'
import { estimateParagraphIndex } from '../reader/progress.js'
import { applyIdleDefaults, playFromReadingPosition, startFromReadingPosition } from './listen-start.js'
import { resolveListenPrefs } from './listen-prefs.js'
export * from './listen-session-types.js'
import {
  TtsPlayerError,
  POSITION_SAVE_DEBOUNCE_MS,
  PARAMS_RESTART_DEBOUNCE_MS,
  modeOf,
  initialState,
  withoutActiveFragment,
} from './listen-session-types.js'
import type {
  TtsPlayerState,
  TtsProgressState,
  StartListeningInput,
  StartFromReadingPositionInput,
  Debounced,
  ListenPlatform,
  PlayerRun,
  PendingRelocation,
  CastSaveOutcome,
  CastSaveState,
} from './listen-session-types.js'
import type { BranchCapabilities, BranchMode, PlaybackBranch } from './output-contract.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import { paragraphRatio } from '../reader/progress.js'
import type { TtsDefaults } from './tts-defaults.js'
import type { ReaderRevealTarget } from '../reader/reader-session.js'
import {
  fragmentIndexAtParagraph,
  playableFragmentsOf,
  clampIndex,
  clampNumber,
  unitTextOf,
} from './listen-session-utils.js'

export class ListenSession {
  /** 上屏读数的主 store：视图经 `player.ts` 的 `ttsPlayer` 订阅。 */
  readonly state: Store<TtsPlayerState>
  readonly progress: Store<TtsProgressState>
  /** 选角保存读面（按架位 + 朗读源）：乐观值、最近确认回执与模式忙碌位都住它。 */
  readonly cast: Store<CastSaveState>
  /** 选角保存协调器：旁白 / 模式的乐观态、票据队列、回滚与章计划刷新。 */
  private readonly castSave: CastSaveController

  readonly platform: ListenPlatform
  /** 预取控制器借用的会话读面（构造时交一次）。 */
  private readonly planner: ChapterPlanner
  private readonly navigator: ChapterNavigator
  private readonly playback: ListenPlayback
  protected current: PlayerRun | null = null
  /** 起始代际：并发 `startListening` 只有最后起飞的那一趟算数 */
  protected runSeq = 0
  protected unwatchPageHide: (() => void) | null = null
  protected readonly positionSave: Debounced<[]>
  /** 按新参数重取当前段的防抖（语速滑杆逐档触发时只发最后一发；暂停/停止/跳转都取消） */
  protected readonly paramsRestart: Debounced<[]>
  protected pendingRelocation: PendingRelocation | null = null
  /** 章正文（段域）载入在途：`paragraphIndex` / `paragraphCount` 还是上一章的读数，跳段与滑杆照它走会念错章。
   *  它是协调事实（不是渲染读数），不进 store；与 `loading` 分开：本段合成在途时跳段是安全的。 */
  protected chapterLoading = false

  constructor(platform: ListenPlatform) {
    this.platform = platform
    const branch = platform.branches.branch(modeOf(TTS_DEFAULTS.engineId))
    this.state = createStore<TtsPlayerState>(initialState(branch.capabilities))
    this.progress = createStore<TtsProgressState>({ position: 0, duration: 0 })
    this.positionSave = platform.debounce(() => {
      void this.writePosition()
    }, POSITION_SAVE_DEBOUNCE_MS)
    this.paramsRestart = platform.debounce(() => {
      this.restartForParams()
    }, PARAMS_RESTART_DEBOUNCE_MS)
    this.planner = new ChapterPlanner(this)
    this.navigator = new ChapterNavigator(this, this.planner)
    this.playback = new ListenPlayback(this)
    this.castSave = new CastSaveController({
      platform,
      state: this.state,
      setListenVoice: (voice, opts) => this.setListenVoice(voice, opts),
      refreshPlan: (restartOnNull) => this.planner.refreshPlanWithFallback(restartOnNull),
    })
    this.cast = this.castSave.store
  }

  // ── 内部协作面（供 PrefetchController / ChapterPlanner / ChapterNavigator / ListenPlayback 借用）──

  currentRun(): PlayerRun | null {
    return this.current
  }

  generation(): number {
    return this.runSeq
  }

  isChapterLoading(): boolean {
    return this.chapterLoading
  }

  setChapterLoading(loading: boolean): void {
    this.chapterLoading = loading
  }

  cancelParamsRestart(): void {
    this.paramsRestart.cancel()
  }

  /** 当前模式那条分支的策略实现（唯一一次模式分流：状态机只负责说「现在走哪条」）。 */
  branchOf(mode: BranchMode): PlaybackBranch {
    return this.platform.branches.branch(mode)
  }

  capabilitiesOf(mode: BranchMode): BranchCapabilities {
    return this.branchOf(mode).capabilities
  }

  /** 起播（公开入口）：被更新的起播 / 停止作废时静默返回；接管结果由 `startSessionOutcome` 交给内部调用方。 */
  async startListening(p: StartListeningInput): Promise<void> {
    await this.startSessionOutcome(p)
  }

  setListenRate(rate: number): void {
    const st = this.state.get()
    const next = clampNumber(rate, TTS_RATE.min, TTS_RATE.max, st.rate)
    this.state.set({ rate: next })
    // 分片模式的活节点即时按比例缩放倍率；回执缓存仍按参数键作废（重合成只在手停后）。
    const run = this.current
    if (run !== null && run.planState.fragments !== null) {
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
    // 音量落到当前分支的活介质（分片图归字节分支一起调）；直出型没有可调的活介质（改动从下一段起生效）。
    this.branchOf(st.mode).setVolume(next)
    this.schedulePositionSave()
  }

  setListenVoice(voice: string | null, opts?: { deferPlanRefresh?: boolean }): boolean {
    const prev = this.state.get()
    this.state.set({ voice })
    const run = this.current
    if (run !== null && run.planState.fragments !== null && this.platform.fetchPlan !== undefined) {
      // 分片模式下旁白音色进计划缓存键（排除同音色）：异步重拉本章计划，保留既有容错语义。
      run.prefetch.cancelInFlight()
      run.prefetch.clearCaches(prev.mode)
      this.schedulePositionSave()
      if (opts?.deferPlanRefresh !== true) {
        void this.planner.refreshPlanWithFallback(true).catch(() => undefined)
      }
      return true
    }
    this.synthesisParamsChanged()
    return false
  }

  /** 采纳一次选角读数（设置面的 GET /tts/cast 回包）。 */
  adoptCastView(
    bookKey: string,
    engineId: string,
    view: Pick<TtsBookCastView, 'mode' | 'narratorVoiceId' | 'narratorScoped'>,
  ): void {
    this.castSave.adoptCastView(bookKey, engineId, view)
  }

  /** 保存旁白音色：乐观态 · 串行化 · 回滚 · 章计划刷新全归常驻会话。 */
  saveNarratorVoice(bookKey: string, engineId: string, voice: string | null): Promise<CastSaveOutcome> {
    return this.castSave.saveNarratorVoice(bookKey, engineId, voice)
  }

  /** 保存选角模式（实时 / 待机同一条路）。 */
  saveCastMode(bookKey: string, engineId: string, mode: TtsMode): Promise<CastSaveOutcome> {
    return this.castSave.saveCastMode(bookKey, engineId, mode)
  }

  pendingVoiceSave(bookKey: string, engineId: string): Promise<void> | undefined {
    return this.castSave.pendingVoiceSave(bookKey, engineId)
  }

  /** 会话换书 / 停止时清掉旁白保存账：旧会话的保存回包不再有机会写进新会话。 */
  protected clearVoiceSaves(): void {
    this.castSave.clearVoiceSaves()
  }

  /** 测试复位：选角读面回到空表。 */
  protected resetCastSaveState(): void {
    this.castSave.reset()
  }

  /**
   * 换朗读源。音色 id 不跨引擎互通：换源时清掉本书记住的旧 id，不把上一家的 id 送进新引擎。
   * **换到直出源要先等语音表**（Chromium 首读常是空表，当场拒会把「还在加载」误报成「设备没有语音」）；
   * 等不到才按 `TTS_NO_VOICES` 拒——与 `startSession` 同一条判据、同一个半径。
   * 跨档切换（T0 ↔ T1/T2 或切向直出）先停旧分片图并清空计划读数，再按新引擎重拉本章计划。
   */
  async setListenEngine(engineId: string): Promise<void> {
    await this.planner.setEngine(engineId)
  }

  /** 引擎/音色/语速变了：旧回执与预载作废；正在放就按新参数重取当前段（`deferred` 走防抖，别逐档打断）。 */
  synthesisParamsChanged(deferred = false): void {
    const run = this.current
    const willRestart = run !== null && this.shouldRestart(run)
    if (run !== null) {
      if (run.planState.fragments !== null && (!deferred || !willRestart)) {
        this.branchOf(this.state.get().mode).fragments?.stop()
        // 图的暂停现场随 stop 一起没了：不把标志复位，续播会去 resume 一个已空的图（第一下无声）。
        run.fragmentPaused = false
      }
      run.prefetch.clearCaches(this.state.get().mode)
      // 旧参数的那几发（含预取与下一章预取）再也不会被这一趟用上：掐掉，别让它继续花上游的合成
      run.planState.nextPlanPrefetched = null
      run.prefetch.cancelInFlight()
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
  shouldRestart(run: PlayerRun): boolean {
    const st = this.state.get()
    // 直出型在 `onstart` 之前 playing 还是假，但 utterance 已进平台队列，`held()` 补上这一段。
    // 字节型合成在途时 playing 也还是假：`synthToken` 在且 loading 而**不是**章正文在途，同样要重取。
    const synthInFlight = run.synthToken !== null && st.loading && !this.chapterLoading
    const fragmentInFlight = run.planState.fragments !== null && st.loading && !this.chapterLoading
    return st.playing || this.platform.branches.held() || synthInFlight || fragmentInFlight
  }

  /** 按新参数重取当前段：判据与 `playCurrent` 同一份现场，判决已过期（暂停/停止）就不动。 */
  protected restartForParams(): void {
    const run = this.current
    if (run === null || !this.state.get().active || !this.shouldRestart(run)) return
    if (run.planState.fragments !== null) {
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
    if (!this.armTimer(run, minutes, this.platform.now() + minutes * 60_000)) this.pauseListening()
  }

  /** 按原到点时刻挂定时。已过期返回 false，由调用方暂停或跳过尚未发起的播放。 */
  protected armTimer(run: PlayerRun, choice: number, at: number): boolean {
    this.clearRunTimer(run)
    const remaining = at - this.platform.now()
    if (remaining <= 0) return false
    const cancel = this.platform.after(remaining, () => {
      this.expireTimer(run)
    })
    run.timer = { kind: 'at', at, cancel }
    this.state.set({ timerEndAt: at, timerChoice: choice })
    return true
  }

  protected expireTimer(run: PlayerRun): void {
    if (this.current !== run) return
    this.clearRunTimer(run)
    this.pauseListening()
  }

  clearRunTimer(run: PlayerRun): void {
    if (run.timer?.kind === 'at') run.timer.cancel()
    run.timer = null
    if (this.current === run) this.state.set({ timerEndAt: null, timerChoice: null })
  }

  applyIdleDefaults(d: TtsDefaults): void {
    applyIdleDefaults(this, d)
  }

  // ── 从阅读位置起播（解析链委托 listen-start）─────────────────────────────────

  async playFromReadingPosition(): Promise<void> {
    await playFromReadingPosition(this)
  }

  async startFromReadingPosition(p: StartFromReadingPositionInput): Promise<void> {
    await startFromReadingPosition(this, p)
  }

  // ── 回阅读器（一次性重定位现场）────────────────────────────────────────────

  /**
   * 「回阅读器」的交接现场：迷你条记下当前听书位置并切到阅读器；阅读器**开书时**取走它，
   * 当 ReaderSession 的恢复目标（`open` 的第三参）。
   *
   * 为什么不是跳章：`requestJump`/`settleJump` 会把「读到第 N 章」立即写进存档，把定位动作记成
   * 一次阅读；恢复路径（cause `restore`）只站定不写。现场一次性、**按书键**：取走即空。
   * target 直接是章 + 段号：阅读器按 `[data-pidx]` 找块，段高不等时比例换算不是视觉落点。
   * 两键不匹配既**不消费也不应用**——现场留给它真正的主人，别的书照常回自己的存档 progress。
   */
  requestReaderRelocation(sourceId: string, bookKey: string, chapterIndex: number, paragraphIndex: number): void {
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

  schedulePositionSave(): void {
    if (!this.state.get().active) return
    this.positionSave()
  }

  /** 位置落盘的唯一出口：同一节拍写 listen 与 progress 两笔；两笔各自尽力而为，一笔失败不拖住另一笔。 */
  protected async writePosition(): Promise<void> {
    const st = this.state.get()
    if (!st.active || st.bookKey === null) return
    const offsetRatio = paragraphRatio(st.paragraphIndex, st.paragraphCount)
    const listenSave = this.platform
      .saveListen(st.bookKey, {
        chapterIndex: st.chapterIndex,
        paragraphIndex: st.paragraphIndex,
        engineId: st.engineId,
        voice: st.voice,
        rate: st.rate,
        volume: st.volume,
      })
      .catch(() => undefined)
    // 阅读器子树在场 → progress 归阅读会话（按真实视口 / 精确段写）；播放层再写只会与它抢字段（ADR-0093）。
    let readerOwns = false
    try {
      readerOwns = this.platform.readerPresent?.(st.bookKey) === true
    } catch {
      /* 在场读数失败按不在场处理：宁可多写一笔 progress，也不让听书落盘整条断掉 */
    }
    if (readerOwns) {
      await listenSave
      return
    }
    await Promise.all([
      listenSave,
      this.platform.saveProgress(st.bookKey, st.chapterIndex, offsetRatio).catch(() => undefined),
    ])
  }

  ensurePagehide(): void {
    if (this.unwatchPageHide !== null) return
    this.unwatchPageHide = this.platform.watchPageHide(() => {
      this.positionSave.flush()
    })
  }

  // ── 内部小件 ────────────────────────────────────────────────────────────────

  paramsKeyOf(st: TtsPlayerState): string {
    return JSON.stringify([st.engineId, st.voice, st.rate])
  }

  synthesisRequest(text: string, fragment?: TtsPlanFragment, state?: TtsPlayerState): SynthesisRequest {
    const st = state ?? this.state.get()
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
  // ── 起播 / 换书 ─────────────────────────────────────────────────────────────

  /**
   * 开始听一本书：拉目录 → clamp 存档 → 拉正文切段 → 起播指定段。已在放另一本时**取到数据之后**
   * 才停旧会话（flush 旧书位置）；失败会 reject，单段合成失败不会（走跳过径）。
   */
  async startSessionOutcome(p: StartListeningInput, inheritVoice = false): Promise<PlayerRun | null> {
    // 取数在停旧会话**之前**：旧会话继续放着，一次网络抖动不该放大成「声音全没」。
    const gen = ++this.runSeq
    this.ensurePagehide()

    const [chapters, entry] = await Promise.all([
      this.platform.fetchChapters(p.sourceId, p.bookKey),
      this.platform.shelfEntryOf(p.bookKey),
    ])
    if (gen !== this.runSeq) return null
    if (chapters.length === 0) throw new TtsPlayerError('TTS_CHAPTERS_EMPTY')
    const stored = entry?.listen ?? null
    const archive = p.resume === 'archive' ? stored : null
    const chapterIndex = clampIndex(
      archive?.chapterIndex ?? p.chapterIndex ?? p.fallbackChapter ?? entry?.progress.chapterIndex ?? 0,
      chapters.length - 1,
    )
    const defaults = this.platform.defaults()
    // 解析链唯一实现：显式入参 > 本书存档 > 生效缺省；音色只跟存档引擎走（与摸鱼待机卡同源）。
    const { engineId, voice: storedVoice, rate, volume } = resolveListenPrefs(p, stored, defaults)
    const [units, narrator] = await Promise.all([
      this.platform.fetchUnits(p.sourceId, p.bookKey, chapterIndex, 'start'),
      p.voice === undefined
        ? this.platform.narratorOf(p.bookKey, engineId).catch(() => undefined)
        : Promise.resolve(undefined),
    ])
    if (gen !== this.runSeq) return null
    const shelfParagraph =
      p.fallbackToShelfParagraph === true && entry !== null && entry.progress.chapterIndex === chapterIndex
        ? estimateParagraphIndex(entry.progress.offsetRatio, units.length)
        : 0
    const paragraphIndex =
      units.length === 0
        ? 0
        : clampIndex(archive?.paragraphIndex ?? p.paragraphIndex ?? shelfParagraph, units.length - 1)
    let voice = narrator === undefined ? storedVoice : narrator
    const mode = modeOf(engineId)
    const branch = this.branchOf(mode)
    // 源级闸门（直出型等语音表，字节型同步可过）：等不到才报「设备没有语音」；在停旧会话之前。
    const gate = branch.ready()
    if (gate !== true) {
      const voicesReady = await gate
      // 等待窗口里有更新的起播 / 停止：这一发已作废，不许拿设备事实抛假错误，也不许停新会话。
      if (gen !== this.runSeq) return null
      if (!voicesReady) throw new TtsPlayerError('TTS_NO_VOICES')
    }
    // 章计划失败不阻塞起播：null 直接回落逐段。计划必须在停旧会话之前取（同一条「取数先于停」）。
    let plan: TtsChapterPlan | null = null
    for (;;) {
      // 换起点继承的旁白可能在取数期间被确认或回滚。显式选择的音色不随旧会话改变。
      const current = this.state.get()
      if (inheritVoice && current.engineId === engineId) voice = current.voice
      if (units.length === 0) break
      plan = await this.loadChapterPlan(p.sourceId, p.bookKey, chapterIndex, engineId, voice, {
        followStateVoice: inheritVoice,
      })
      if (gen !== this.runSeq) return null
      const latest = this.state.get()
      if (!inheritVoice || latest.engineId !== engineId || latest.voice === voice) break
    }
    const fragments = playableFragmentsOf(plan)
    // 数据到手才停旧会话：stop 会 flush 旧书位置并抬 `runSeq`，此后没有可被打断的 await。
    if (this.state.get().active) this.stopListening()
    this.clearVoiceSaves()
    this.paramsRestart.cancel()

    const planState = new ChapterPlanState()
    planState.plan = plan
    planState.fragments = fragments
    planState.directorRecheck = plan?.directorPending === true
    const run: PlayerRun = {
      sourceId: p.sourceId,
      bookKey: p.bookKey,
      title: p.title,
      chapters,
      units,
      prefetch: new PrefetchController(this),
      planState,
      retried: new Set(),
      fragmentIndex: fragments === null ? 0 : fragmentIndexAtParagraph(fragments, paragraphIndex),
      degradedByFragment: new Map<number, string>(),
      fragmentPaused: false,
      fragmentRateBase: rate,
      loadSeq: 0,
      playSeq: 0,
      timer: null,
      synthToken: null,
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
      paragraphText: unitTextOf(units, paragraphIndex),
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
      ...withoutActiveFragment(),
      effectiveTier: plan?.effectiveTier ?? null,
      activeMode: plan?.mode ?? null,
      collisionBudgetExceeded: plan?.collisionBudgetExceeded === true,
    })
    this.schedulePositionSave()
    // 定时随本次接管一起落位：并发起播在接管后的等待窗口里也能读到它，不丢原到点时刻。
    if (p.timer !== undefined) {
      if (p.timer.choice === 'chapter' || p.timer.endAt === null) this.setListenTimer(p.timer.choice)
      else if (!this.armTimer(run, p.timer.choice, p.timer.endAt)) {
        // 等正文或章计划时已到点，保留新位置供手动继续，两个播放分支都不能开声。
        this.state.set({ loading: false })
        return run
      }
    }
    if (units.length === 0) {
      this.state.set({ loading: false })
      return run
    }
    if (run.planState.fragments !== null) {
      this.playFragments(run)
      return run
    }
    await this.playCurrent(run)
    return this.current === run ? run : null
  }

  /**
   * 用户纠错 / 换模式后重取本章计划，并从**当前段**重排后续分片（同书同章，不换位置）。
   * 播放中会重念当前这一句（旧图已排期，不能半路换片单）；暂停时只换计划，继续时自然按新片单起。
   * 单声 → 多声与多声 → 单声两个方向都认：T0 计划代表「本章按整段出声」，不是「取不到计划」。
   */
  async refreshPlan(opts?: { restartOnNull?: boolean }): Promise<void> {
    await this.planner.refreshPlan(opts)
  }

  /** 章计划取数（Playback / CastSave 共用）：委托计划控制器。 */
  loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
    opts?: { followStateVoice?: boolean },
  ): Promise<TtsChapterPlan | null> {
    return this.planner.loadChapterPlan(sourceId, bookKey, chapterIndex, engineId, voice, opts)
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
      run.prefetch.cancelInFlight()
      if (run.planState.fragments !== null) this.branchOf(modeOf(st.engineId)).fragments?.stop()
    }
    this.current = null
    this.chapterLoading = false
    this.clearVoiceSaves()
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
      } else if (run.planState.fragments !== null && branch.fragments !== undefined) {
        // 分片模式：图自己记 (fragmentIndex, offsetSec)，暂停不抬播放代际（续播要接同一份现场）。
        // 语速改成新档、防抖重启还没落地时暂停：活图仍挂着相对旧基准 `fragmentRateBase` 的倍率，
        // 而新回执已按新档合成——保留现场续播会把两层倍率相乘（2x × 2x = 4x）。
        // 此时收图并把 `fragmentPaused` 落回 false，续播改走干净的 `playFragments`（重设基准与倍率）。
        if (Math.abs(st.rate - run.fragmentRateBase) > 1e-6) {
          branch.fragments.stop()
          run.fragmentPaused = false
        } else {
          run.fragmentPaused = branch.fragments.pause()
        }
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
    const fromHalt = st.halt !== null
    if (fromHalt) {
      // 连败停机后手动续播 = 全新尝试：清停因与连败计数，作废坏槽和当前段/片旧回执，
      // 避免网络恢复后对着已报错的音频元素续播或偶发一次波动即二次停机。
      run.retried.clear()
      run.prefetch.receipts.delete(st.paragraphIndex)
      run.prefetch.receipts.delete(`fragment:${run.fragmentIndex}`)
      run.prefetch.prefetched.delete(st.paragraphIndex)
      run.prefetch.prefetchFailedAt.delete(st.paragraphIndex)
      branch.invalidate()
      this.state.set({ consecutiveFailures: 0, halt: null })
    }
    if (run.planState.fragments !== null && branch.fragments !== undefined) {
      // 分片模式：有暂停游标就原地续，否则从当前片重排（例如首片还没开口就暂停，或从连败停机恢复）。
      // `playFragments` 自己会把 `loading` 置真（起播回执由 `onFragmentActive` 收口），这里不得把它覆回 false：
      // 那会放开重入守卫，并让 `onError` 的「已暂停」判据把合成失败直接吞掉（分片卡死）。
      if (!fromHalt && run.fragmentPaused) branch.fragments.resume()
      else this.playFragments(run)
      run.fragmentPaused = false
      return
    }
    if (!fromHalt && branch.capabilities.receiptResume) {
      const cached = run.prefetch.receipts.get(st.paragraphIndex)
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
            this.playback.segmentHandlers(run, run.playSeq),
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

  // ── 段间推进 / 跳段 / 跳章（委托 ChapterNavigator）─────────────────────────

  async skipParagraph(delta: 1 | -1): Promise<void> {
    await this.navigator.skipParagraph(delta)
  }

  seekParagraph(index: number): void {
    this.navigator.seekParagraph(index)
  }

  async jumpToChapter(index: number): Promise<void> {
    await this.navigator.jumpToChapter(index)
  }

  async skipChapter(delta: 1 | -1): Promise<void> {
    await this.navigator.skipChapter(delta)
  }

  playFragments(run: PlayerRun): void {
    this.playback.playFragments(run)
  }

  playCurrent(run: PlayerRun): Promise<void> {
    return this.playback.playCurrent(run)
  }

  advance(run: PlayerRun): void {
    this.navigator.advance(run)
  }

  finishChapter(run: PlayerRun): Promise<void> {
    return this.navigator.finishChapter(run)
  }

  segmentFailed(run: PlayerRun): void {
    this.navigator.segmentFailed(run)
  }

  resetForTests(): void {
    this.runSeq += 1
    this.pendingRelocation = null
    const run = this.current
    if (run !== null) {
      run.playSeq += 1
      this.clearRunTimer(run)
      run.prefetch.cancelInFlight()
      if (run.planState.fragments !== null) this.branchOf(modeOf(this.state.get().engineId)).fragments?.stop()
    }
    this.current = null
    this.chapterLoading = false
    this.clearVoiceSaves()
    this.resetCastSaveState()
    this.teardownOutputs()
    this.progress.set({ position: 0, duration: 0 })
    this.state.set(initialState(this.capabilitiesOf(modeOf(TTS_DEFAULTS.engineId))))
  }
}
