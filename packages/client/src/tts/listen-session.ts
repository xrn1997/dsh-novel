import { ListenPlayback } from './listen-playback.js'
import { TTS_DEFAULTS, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan } from '@dsh-novel/shared/wire.js'

import { estimateParagraphIndex } from '../reader/progress.js'

import { resolveListenPrefs } from './listen-prefs.js'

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
  withoutActiveFragment,
} from './listen-session-types.js'
import type { StartListeningInput, PlayerRun, MoveOutcome } from './listen-session-types.js'

/** 段文本的唯一读口：空章返回空串；非空章的越界索引只可能是状态机 bug，先按空段收口，
 *  免得六处调用点各写一遍 `?? ''`（收紧成响亮失败时只改这一处）。 */
function unitTextOf(units: readonly string[], index: number): string {
  return units[index] ?? ''
}

export class ListenSession extends ListenSessionCore {
  private readonly playback = new ListenPlayback({
    ...this.prefetchHost,
    progress: this.progress,
    cancelRestart: () => this.paramsRestart.cancel(),
    schedulePositionSave: () => this.schedulePositionSave(),
    advance: (run) => this.advance(run),
    finishChapter: (run) => this.finishChapter(run),
    segmentFailed: (run) => this.segmentFailed(run),
    loadChapterPlan: (...args) => this.loadChapterPlan(...args),
    receiptFor: (...args) => this.receiptFor(...args),
  })

  // ── 起播 / 换书 ─────────────────────────────────────────────────────────────

  /**
   * 开始听一本书：拉目录 → clamp 存档 → 拉正文切段 → 起播指定段。已在放另一本时**取到数据之后**
   * 才停旧会话（flush 旧书位置）；失败会 reject，单段合成失败不会（走跳过径）。
   */
  protected async startSessionOutcome(p: StartListeningInput, inheritVoice = false): Promise<PlayerRun | null> {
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
      this.platform.fetchUnits(p.sourceId, p.bookKey, chapterIndex),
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
      planSeq: 0,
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
    if (run.fragments !== null) {
      this.playFragments(run)
      return run
    }
    await this.playCurrent(run)
    return this.current === run ? run : null
  }

  /** 拉章计划：只有字节分支带分片图、且引擎不是浏览器直出时才问；失败一律 null（不阻塞起播）。 */
  protected async loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
    opts?: { followStateVoice?: boolean },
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
      // 空音色会让服务端读存档。换章、切源也必须等选角落盘，等待计入原有的计划超时。
      // 显式音色且不跟随旧会话时，请求不依赖存档、也不受旧保存结果影响，无需等待。
      const followStateVoice = opts?.followStateVoice !== false
      const saving = this.pendingVoiceSave(bookKey, engineId)
      if (saving !== undefined && (followStateVoice || voice === null)) {
        if ((await Promise.race([saving, expired])) === null) return null
        if (followStateVoice) {
          const now = this.state.get()
          if (!now.active || now.bookKey !== bookKey || now.engineId !== engineId || now.voice !== voice) return null
        }
      }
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
  async refreshPlan(opts?: { restartOnNull?: boolean }): Promise<void> {
    await this.refreshPlanWithFallback(opts?.restartOnNull === true)
  }

  protected async refreshPlanWithFallback(restartOnNull: boolean): Promise<void> {
    const run = this.current
    const st = this.state.get()
    if (run === null || !st.active || this.chapterLoading) return
    const shouldPlay = st.playing || st.loading
    const request = this.beginPlanRequest(run, st.chapterIndex)
    const plan = await this.loadChapterPlan(
      run.sourceId,
      run.bookKey,
      request.chapterIndex,
      request.engineId,
      request.voice,
    )
    if (this.planStatus(request) !== 'ready') return
    const now = this.state.get()
    // 取不到新计划（网络失败 / 引擎不提供计划）就保持当前现场不动：停掉正在响的图只会制造静音；
    // 若本次刷新由切旁白音色触发，仍按新旁白音色重排既有片单。
    if (plan === null || plan.fragments.length === 0) {
      if (restartOnNull && shouldPlay && (now.playing || now.loading) && run.fragments !== null) {
        this.branchOf(now.mode).fragments?.stop()
        run.fragmentPaused = false
        this.playFragments(run)
      }
      return
    }
    // 同计划键的旧版本回包不覆盖导演尾单已经吸纳的更新片单（模式 / 旁白变更通常换 planKey，照常放行）。
    if (run.plan !== null && plan.planKey === run.plan.planKey && plan.planVersion < run.plan.planVersion) return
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
    this.clearRunCaches(run, now.mode)
    this.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
      // 换回单声：分片现场（活片 / 黄标 / 字数原料）一并落下，不把旧片读数留在逐段路径上。
      ...(fragments === null ? withoutActiveFragment() : {}),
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
      } else if (run.fragments !== null && branch.fragments !== undefined) {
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
    if (run.fragments !== null && branch.fragments !== undefined) {
      // 分片模式：有暂停游标就原地续，否则从当前片重排（例如首片还没开口就暂停）。
      // `playFragments` 自己会把 `loading` 置真（起播回执由 `onFragmentActive` 收口），这里不得把它覆回 false：
      // 那会放开重入守卫，并让 `onError` 的「已暂停」判据把合成失败直接吞掉（分片卡死）。
      if (run.fragmentPaused) branch.fragments.resume()
      else this.playFragments(run)
      run.fragmentPaused = false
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
    // 换章决定落下，在途的计划请求当场作废（正文拉取窗口里也不能让旧章的回包落进片单）。
    run.planSeq += 1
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
      let plan: TtsChapterPlan | null = null
      if (units.length > 0) {
        for (;;) {
          const request = this.beginPlanRequest(run, target)
          plan = await this.loadChapterPlan(run.sourceId, run.bookKey, target, request.engineId, request.voice)
          if (this.current !== run || loadToken !== run.loadSeq) return 'superseded'
          if (this.planStatus(request, { chapterInFlight: true }) === 'ready') break
          // 载入在途里切了引擎 / 旁白（或更新的一发计划请求已发出）：旧回包丢弃，按最新参数再问一次，
          // 不把旧引擎的片单带进新引擎。
        }
      }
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
        ...withoutActiveFragment(),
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

  protected playFragments(run: PlayerRun): void {
    this.playback.playFragments(run)
  }

  protected playCurrent(run: PlayerRun): Promise<void> {
    return this.playback.playCurrent(run)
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
    this.clearVoiceSaves()
    this.teardownOutputs()
    this.progress.set({ position: 0, duration: 0 })
    this.state.set(initialState(this.capabilitiesOf(modeOf(TTS_DEFAULTS.engineId))))
  }
}
