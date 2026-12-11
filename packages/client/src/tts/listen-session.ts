import { TTS_DEFAULTS, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'

import type { BranchHost, FragmentPlaybackHandlers, OutputHandlers } from './output-contract.js'
import { estimateParagraphIndex } from '../reader/progress.js'

import { resolveListenPrefs } from './listen-prefs.js'
import { prefetchAround, prefetchNextChapterPlan, stillHereGuard } from './listen-prefetch.js'

import {
  ListenSessionCore,
  fragmentIndexAtParagraph,
  playableFragmentsOf,
  sameUnits,
  clampIndex,
  clampNumber,
} from './listen-session-core.js'
export * from './listen-session-types.js'
import {
  TTS_MAX_CONSECUTIVE_FAILURES,
  TtsPlayerError,
  PLAN_FETCH_TIMEOUT_MS,
  modeOf,
  initialState,
} from './listen-session-types.js'
import type { StartListeningInput, PlayerRun, MoveOutcome, ReceiptEntry } from './listen-session-types.js'

/** 段文本的唯一读口：空章返回空串；非空章的越界索引只可能是状态机 bug，先按空段收口，
 *  免得六处调用点各写一遍 `?? ''`（收紧成响亮失败时只改这一处）。 */
function unitTextOf(units: readonly string[], index: number): string {
  return units[index] ?? ''
}

export class ListenSession extends ListenSessionCore {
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
    const shelfParagraph =
      p.fallbackToShelfParagraph === true && entry !== null && entry.progress.chapterIndex === chapterIndex
        ? estimateParagraphIndex(entry.progress.offsetRatio, units.length)
        : 0
    const paragraphIndex =
      units.length === 0
        ? 0
        : clampIndex(archive?.paragraphIndex ?? p.paragraphIndex ?? shelfParagraph, units.length - 1)

    const defaults = this.platform.defaults()
    // 解析链唯一实现：显式入参 > 本书存档 > 生效缺省；音色只跟存档引擎走（与摸鱼待机卡同源）。
    const { engineId, voice, rate, volume } = resolveListenPrefs(p, stored, defaults)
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
    const plan =
      units.length === 0 ? null : await this.loadChapterPlan(p.sourceId, p.bookKey, chapterIndex, engineId, voice)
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
  protected async loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
  ): Promise<TtsChapterPlan | null> {
    if (this.platform.fetchPlan === undefined) return null
    // T0 没有可分片计划：服务端会回一张整段旁白图，客户端拉到也只会丢掉。档位只认清单读数；
    // 未知（清单未取回 / 源无画像）按「可能多声」放行，别把 T1/T2 的入口锁死。
    if (this.platform.engineTierOf?.(engineId) === 'T0') return null
    if (this.branchOf(modeOf(engineId)).fragments === undefined) return null
    const timeout = { cancel: null as (() => void) | null }
    const expired = new Promise<TtsChapterPlan | null>((resolve) => {
      timeout.cancel = this.platform.after(PLAN_FETCH_TIMEOUT_MS, () => {
        resolve(null)
      })
    })
    try {
      const plan = await Promise.race([
        this.platform.fetchPlan({
          sourceId,
          bookKey,
          chapterIndex,
          engineId,
          voice,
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

  protected async refreshPlanWithFallback(restartOnNull: boolean): Promise<void> {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || this.chapterLoading) return
    const shouldPlay = st.playing || st.loading
    const expectedEngine = st.engineId
    const plan = await this.loadChapterPlan(run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice)
    const now = this.state.get()
    if (this.current !== run || !now.active || now.chapterIndex !== st.chapterIndex || now.engineId !== expectedEngine)
      return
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
    const plan = await this.loadChapterPlan(run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice)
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
        paragraphText: unitTextOf(run.units, target),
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
    this.state.set({ paragraphIndex: target, paragraphText: unitTextOf(run.units, target) })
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
    run: PlayerRun,
    target: number,
    cause: 'auto' | 'manual',
    paragraph: 'first' | 'last',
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
      const plan =
        units.length === 0
          ? null
          : await this.loadChapterPlan(run.sourceId, run.bookKey, target, current.engineId, current.voice)
      if (this.current !== run || loadToken !== run.loadSeq) return 'superseded'
      const fragments = playableFragmentsOf(plan)
      const candidate = run.nextChapter
      run.nextChapter = null
      const paramsKey = this.paramsKeyOf(this.state.get())
      const canHandover =
        candidate !== null &&
        candidate.chapterIndex === target &&
        candidate.paramsKey === paramsKey &&
        !candidate.abort.signal.aborted &&
        candidate.units !== null &&
        sameUnits(candidate.units, units)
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
        paragraphText: unitTextOf(units, index),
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
      this.state.set({ paragraphIndex: next, paragraphText: unitTextOf(run.units, next) })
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
  protected playFragments(run: PlayerRun): void {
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
          paragraphText: unitTextOf(run.units, paragraphIndex),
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
        prefetchNextChapterPlan(this.prefetchHost, run)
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
    run: PlayerRun,
    fragment: TtsPlanFragment,
    fragmentIndex: number,
    signal: AbortSignal,
    token: number,
  ): Promise<ReceiptEntry> {
    return this.receiptFor(
      run,
      -1 - fragmentIndex,
      fragment.text,
      signal,
      'segment',
      () => this.current === run && token === run.playSeq,
      fragment,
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

  protected async playCurrent(run: PlayerRun): Promise<void> {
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
          run,
          job.index,
          job.text,
          job.signal,
          'segment',
          stillHereGuard(this.prefetchHost, run, paramsKey),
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
      if (branch.capabilities.prefetch) prefetchAround(this.prefetchHost, run)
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
}
