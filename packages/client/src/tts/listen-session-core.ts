import { TTS_DEFAULTS, TTS_RATE, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type { SynthesisRequest, TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { ReaderRevealTarget } from '../reader/reader-session.js'
import { createStore } from '../app/store.js'
import type { Store } from '../app/store.js'
import type { BranchCapabilities, BranchMode, PlaybackBranch } from './output-contract.js'
import { paragraphRatio } from '../reader/progress.js'
import { readingProbeNow } from '../reader/reading-probe.js'

import type { TtsDefaults } from './tts-defaults.js'

import type { PrefetchHost } from './listen-prefetch.js'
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
  ReceiptKey,
  TtsPlayerState,
  TtsProgressState,
  StartListeningInput,
  StartFromReadingPositionInput,
  Debounced,
  ListenPlatform,
  PlayerRun,
  PendingRelocation,
  InFlightReceipt,
  ReceiptEntry,
  PlanRequest,
  VoiceSaveTicket,
} from './listen-session-types.js'

/** 按架位与朗读源记录最近确认值和仍在界面上生效的乐观修改。 */
interface VoiceSaveTrack {
  pending: { id: number; settled: Promise<void>; finish: () => void } | null
  confirmedId: number
  confirmedVoice: string | null
}

function voiceSaveKeyOf(bookKey: string, engineId: string): string {
  return `${bookKey}\u0000${engineId}`
}

export abstract class ListenSessionCore {
  /** 上屏读数的主 store：视图经 `player.ts` 的 `ttsPlayer` 订阅。 */
  readonly state: Store<TtsPlayerState>
  readonly progress: Store<TtsProgressState>

  protected readonly platform: ListenPlatform
  /** 预取子系统的窄面：状态机只把读数与动作传出去，预取判据住 `listen-prefetch.ts`。 */
  protected readonly prefetchHost: PrefetchHost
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
  /** 旁白保存账：设置卡可以卸载重挂，账不能跟着卡走（`ADR-0072` / `ADR-0183`）。 */
  private readonly voiceSaveTracks = new Map<string, VoiceSaveTrack>()
  private voiceSaveSeq = 0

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
    this.prefetchHost = {
      platform: this.platform,
      state: this.state,
      current: () => this.current,
      chapterLoading: () => this.chapterLoading,
      branchOf: (mode) => this.branchOf(mode),
      paramsKeyOf: (st) => this.paramsKeyOf(st),
      receiptFor: (run, index, text, signal, scope, stillValid) =>
        this.receiptFor(run, index, text, signal, scope, stillValid),
      synthesisRequest: (text, fragment) => this.synthesisRequest(text, fragment),
      cancelNextChapter: (run) => this.cancelNextChapter(run),
    }
  }

  /** 当前模式那条分支的策略实现（唯一一次模式分流：状态机只负责说「现在走哪条」）。 */
  protected branchOf(mode: BranchMode): PlaybackBranch {
    return this.platform.branches.branch(mode)
  }

  protected capabilitiesOf(mode: BranchMode): BranchCapabilities {
    return this.branchOf(mode).capabilities
  }

  protected abstract pauseListening(): void
  protected abstract playCurrent(run: PlayerRun): Promise<void>
  protected abstract playFragments(run: PlayerRun): void
  protected abstract refreshPlanWithFallback(restartOnNull: boolean): Promise<void>
  protected abstract loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
    opts?: { followStateVoice?: boolean },
  ): Promise<TtsChapterPlan | null>
  /** 起播（公开入口）：被更新的起播 / 停止作废时静默返回；接管结果由 `startSessionOutcome` 交给内部调用方。 */
  async startListening(p: StartListeningInput): Promise<void> {
    await this.startSessionOutcome(p)
  }

  /** 起播真正执行：返回本发创建的运行现场（接管成功），被作废 / 未接管时返回 null。 */
  protected abstract startSessionOutcome(p: StartListeningInput, inheritVoice?: boolean): Promise<PlayerRun | null>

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

  setListenVoice(voice: string | null, opts?: { deferPlanRefresh?: boolean }): boolean {
    const prev = this.state.get()
    this.state.set({ voice })
    const run = this.current
    if (run !== null && run.fragments !== null && this.platform.fetchPlan !== undefined) {
      // 分片模式下旁白音色进计划缓存键（排除同音色）：异步重拉本章计划，保留既有容错语义。
      this.cancelInFlight(run)
      this.clearRunCaches(run, prev.mode)
      this.schedulePositionSave()
      if (opts?.deferPlanRefresh !== true) {
        void this.refreshPlanWithFallback(true).catch(() => undefined)
      }
      return true
    }
    this.synthesisParamsChanged()
    return false
  }

  /** 设置面发起旁白保存：领票并记这一笔尝试（基准 = 该键最近已确认值，或会话此刻的旁白）。 */
  beginVoiceSave(bookKey: string, engineId: string): VoiceSaveTicket {
    const key = voiceSaveKeyOf(bookKey, engineId)
    let track = this.voiceSaveTracks.get(key)
    if (track === undefined) {
      const st = this.state.get()
      const base = st.bookKey === bookKey && st.engineId === engineId ? st.voice : null
      // 以本轮之前的序号为下界，停止后重开同一本书也不接纳前一轮的回包。
      track = { pending: null, confirmedId: this.voiceSaveSeq, confirmedVoice: base }
      this.voiceSaveTracks.set(key, track)
    }
    const id = ++this.voiceSaveSeq
    // 连续改旁白时等待同一次结算，较早的回包不能放行新章的计划读取。
    if (track.pending === null) {
      let finish: () => void = () => undefined
      const settled = new Promise<void>((resolve) => {
        finish = resolve
      })
      track.pending = { id, settled, finish }
    } else {
      track.pending.id = id
    }
    return { bookKey, engineId, id }
  }

  /** 保存成功只推进确认值。若更新的尝试已失败，迟到的成功仍可接替回滚值。 */
  confirmVoiceSave(ticket: VoiceSaveTicket, voice: string | null): boolean {
    const track = this.voiceSaveTracks.get(voiceSaveKeyOf(ticket.bookKey, ticket.engineId))
    if (track === undefined || ticket.id <= track.confirmedId) return false
    track.confirmedId = ticket.id
    track.confirmedVoice = voice
    if (track.pending !== null && track.pending.id !== ticket.id) return false
    track.pending?.finish()
    track.pending = null
    return true
  }

  /** 保存失败：只有该键最新一笔、且会话还停在同架位同朗读源时才给回滚值；返回 undefined = 旧失败忽略。 */
  rollbackVoiceSave(ticket: VoiceSaveTicket): string | null | undefined {
    const track = this.voiceSaveTracks.get(voiceSaveKeyOf(ticket.bookKey, ticket.engineId))
    if (track === undefined || track.pending?.id !== ticket.id) return undefined
    track.pending.finish()
    track.pending = null
    const st = this.state.get()
    if (st.bookKey !== ticket.bookKey || st.engineId !== ticket.engineId) return undefined
    return track.confirmedVoice
  }

  protected pendingVoiceSave(bookKey: string, engineId: string): Promise<void> | undefined {
    return this.voiceSaveTracks.get(voiceSaveKeyOf(bookKey, engineId))?.pending?.settled
  }

  /** 会话换书 / 停止时清掉旁白保存账：旧会话的保存回包不再有机会写进新会话。 */
  protected clearVoiceSaves(): void {
    for (const track of this.voiceSaveTracks.values()) track.pending?.finish()
    this.voiceSaveTracks.clear()
  }

  /**
   * 换朗读源。音色 id 不跨引擎互通：换源时清掉本书记住的旧 id，不把上一家的 id 送进新引擎。
   * **换到直出源要先等语音表**（Chromium 首读常是空表，当场拒会把「还在加载」误报成「设备没有语音」）；
   * 等不到才按 `TTS_NO_VOICES` 拒——与 `startSession` 同一条判据、同一个半径。
   * 跨档切换（T0 ↔ T1/T2 或切向直出）先停旧分片图并清空计划读数，再按新引擎重拉本章计划。
   */
  private engineRequest = 0
  async setListenEngine(engineId: string): Promise<void> {
    const request = ++this.engineRequest
    const gen = this.runSeq
    const st = this.state.get()
    const mode = modeOf(engineId)
    const branch = this.branchOf(mode)
    if (engineId !== st.engineId) {
      const gate = branch.ready()
      if (gate !== true) {
        const ready = await gate
        if (request !== this.engineRequest || gen !== this.runSeq) return
        if (!ready) throw new TtsPlayerError('TTS_NO_VOICES')
      }
    }
    const narrator =
      engineId !== st.engineId && st.bookKey !== null
        ? await this.platform.narratorOf(st.bookKey, engineId).catch(() => null)
        : null
    // 等待窗口里会话可能已经变了：按落地时现场收口；换了书或重开了会话则整笔作废（切源是点给这一趟会话的）。
    const latest = this.state.get()
    if (request !== this.engineRequest || gen !== this.runSeq || latest.bookKey !== st.bookKey) return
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

    // 连续切源时前一张计划尚未到达，旧介质和片单都已清空。暂停会清 loading，换章另管起播。
    const shouldPlay = this.shouldRestart(run) || (latest.loading && !this.chapterLoading)
    // 换章载入中：目标章正文 / 计划仍在途，`moveChapter` 的计划重试循环会按最新引擎与旁白重拉目标章计划。
    // 这里只切状态并撤掉旧章片单；**不能** `++run.playSeq`——那会让 moveChapter 完成载入后的
    // `resumeToken` 校验失败，两条路径都不起播（静默停播）。
    if (this.chapterLoading) {
      this.branchOf(prevMode).fragments?.stop()
      this.branchOf(prevMode).pause()
      run.fragmentPaused = false
      run.plan = null
      run.fragments = null
      run.directorRecheck = false
      run.nextPlanPrefetched = null
      run.degradedByFragment.clear()
      run.fragmentIndex = 0
      this.clearRunCaches(run, prevMode)
      this.cancelInFlight(run)
      this.paramsRestart.cancel()
      this.state.set({
        engineId,
        mode,
        segmentProgress: branch.capabilities.segmentProgress,
        voiceTable: branch.capabilities.voiceTable,
        voice: narrator ?? null,
        ...withoutActiveFragment(),
        effectiveTier: null,
        activeMode: null,
        collisionBudgetExceeded: false,
      })
      this.schedulePositionSave()
      return
    }
    this.branchOf(prevMode).fragments?.stop()
    this.branchOf(prevMode).pause()
    run.fragmentPaused = false
    run.plan = null
    run.fragments = null
    run.directorRecheck = false
    run.nextPlanPrefetched = null
    run.degradedByFragment.clear()
    run.fragmentIndex = 0
    this.clearRunCaches(run, prevMode)
    this.cancelInFlight(run)
    this.paramsRestart.cancel()

    this.state.set({
      engineId,
      mode,
      segmentProgress: branch.capabilities.segmentProgress,
      voiceTable: branch.capabilities.voiceTable,
      voice: narrator ?? null,
      ...withoutActiveFragment(),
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
    let plan: TtsChapterPlan | null = null
    while (run.units.length > 0) {
      const pending = this.beginPlanRequest(run, latest.chapterIndex)
      plan = await this.loadChapterPlan(run.sourceId, run.bookKey, pending.chapterIndex, engineId, pending.voice)
      const status = this.planStatus(pending)
      if (status === 'superseded') return
      if (status === 'ready') break
      // 切源已清掉旧片单，改旁白不会自行刷新：同一趟切源里按新旁白重问（是否起播另看 shouldPlay）。
    }
    const nowState = this.state.get()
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

  /** 旧回执与预载一并作废：四个容器同进同出，漏一个就会按旧参数重放（换声线听起来像播放层故障）。 */
  protected clearRunCaches(run: PlayerRun, mode: BranchMode): void {
    run.receipts.clear()
    run.prefetched.clear()
    run.prefetchFailedAt.clear()
    this.branchOf(mode).dropPreload()
  }

  /** 发起一次章计划请求：抬代际并记下为谁而问（会话 / 章 / 引擎 / 旁白），回包据此收编。 */
  protected beginPlanRequest(run: PlayerRun, chapterIndex: number): PlanRequest {
    const st = this.state.get()
    return { run, chapterIndex, engineId: st.engineId, voice: st.voice, token: ++run.planSeq }
  }

  /**
   * 章计划回包接纳判据：同一趟会话仍活跃、引擎没变、没被更新的计划请求取代才可收编；
   * 旁白变了记为 `voice-changed`（切源 / 换章在途可按新旁白重问），其余不匹配一律 `superseded`。
   * 换章载入中的请求由调用方另核 `loadSeq`（目标章尚未写进 state，故 `chapterInFlight` 跳过章比对）。
   */
  protected planStatus(
    request: PlanRequest,
    opts: { chapterInFlight?: boolean } = {},
  ): 'ready' | 'voice-changed' | 'superseded' {
    const st = this.state.get()
    if (this.current !== request.run || !st.active || st.engineId !== request.engineId) return 'superseded'
    if (request.run.planSeq !== request.token) return 'superseded'
    if (opts.chapterInFlight !== true && st.chapterIndex !== request.chapterIndex) return 'superseded'
    return st.voice === request.voice ? 'ready' : 'voice-changed'
  }

  /** 引擎/音色/语速变了：旧回执与预载作废；正在放就按新参数重取当前段（`deferred` 走防抖，别逐档打断）。 */
  protected synthesisParamsChanged(deferred = false): void {
    const run = this.current
    const willRestart = run !== null && this.shouldRestart(run)
    if (run !== null) {
      if (run.fragments !== null && (!deferred || !willRestart)) {
        this.branchOf(this.state.get().mode).fragments?.stop()
        // 图的暂停现场随 stop 一起没了：不把标志复位，续播会去 resume 一个已空的图（第一下无声）。
        run.fragmentPaused = false
      }
      this.clearRunCaches(run, this.state.get().mode)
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
  protected shouldRestart(run: PlayerRun): boolean {
    const st = this.state.get()
    // 直出型在 `onstart` 之前 playing 还是假，但 utterance 已进平台队列，`held()` 补上这一段。
    // 字节型合成在途时 playing 也还是假：`synthToken` 在且 loading 而**不是**章正文在途，同样要重取。
    const synthInFlight = run.synthToken !== null && st.loading && !this.chapterLoading
    const fragmentInFlight = run.fragments !== null && st.loading && !this.chapterLoading
    return st.playing || this.platform.branches.held() || synthInFlight || fragmentInFlight
  }

  /** 按新参数重取当前段：判据与 `playCurrent` 同一份现场，判决已过期（暂停/停止）就不动。 */
  protected restartForParams(): void {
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

  protected clearRunTimer(run: PlayerRun): void {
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
      sourceId: st.sourceId,
      bookKey: st.bookKey,
      title: st.title,
    })
  }

  /** 「从阅读位置起播」的唯一解析链：显式目标 → 实时探针 → 当前章 → 书架 progress；解析结果交给同一条取数管线。 */
  async startFromReadingPosition(p: StartFromReadingPositionInput): Promise<void> {
    const st = this.state.get()
    const activeSame = st.active && st.bookKey === p.bookKey && st.sourceId === p.sourceId
    const timerChoice = p.timerChoice !== undefined ? p.timerChoice : activeSame ? st.timerChoice : null
    const timerEndAt = p.timerChoice !== undefined ? null : activeSame ? st.timerEndAt : null
    let target = p.target ?? null
    if (target === null) {
      const probe = readingProbeNow()
      if (probe !== null) {
        try {
          target = probe()
        } catch {
          target = null
        }
      }
    }
    const base: StartListeningInput = {
      sourceId: p.sourceId,
      bookKey: p.bookKey,
      title: p.title,
      resume: 'position',
      ...(timerChoice === null ? {} : { timer: { choice: timerChoice, endAt: timerEndAt } }),
      ...(activeSame ? { engineId: st.engineId, voice: st.voice, rate: st.rate, volume: st.volume } : {}),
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
              : activeSame
                ? { fallbackChapter: st.chapterIndex }
                : {}),
            fallbackToShelfParagraph: true,
          }),
    }
    await this.startSessionOutcome(base, activeSame && base.engineId === st.engineId && p.voice === undefined)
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

  protected schedulePositionSave(): void {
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

  protected ensurePagehide(): void {
    if (this.unwatchPageHide !== null) return
    this.unwatchPageHide = this.platform.watchPageHide(() => {
      this.positionSave.flush()
    })
  }

  // ── 内部小件 ────────────────────────────────────────────────────────────────

  protected paramsKeyOf(st: TtsPlayerState): string {
    return JSON.stringify([st.engineId, st.voice, st.rate])
  }

  /** 作废本趟在途的合成请求并换新取消位：停止 / 复位、换参数、换章时按。**暂停不在其列**——
   *  续播要接的正是那一发。跳段只走 `cancelCurrentSegment`，预取不受牵连；交接目标章时可保住 `nextChapter`。 */
  protected cancelInFlight(run: PlayerRun, opts?: { keepNextChapter?: boolean }): void {
    run.abort.abort()
    run.abort = new AbortController()
    run.segAbort.abort()
    run.segAbort = new AbortController()
    run.inFlight.clear()
    if (opts?.keepNextChapter !== true) this.cancelNextChapter(run)
  }

  protected cancelNextChapter(run: PlayerRun): void {
    if (run.nextChapter === null) return
    run.nextChapter.abort.abort()
    run.nextChapter = null
  }

  /** 作废当前段那一发（跳段 / 章内滑杆）：没人再听的是这一段，同章预取不能连坐。 */
  protected cancelCurrentSegment(run: PlayerRun): void {
    run.segAbort.abort()
    run.segAbort = new AbortController()
    for (const [index, entry] of run.inFlight) {
      if (entry.scope === 'segment' || entry.signal.aborted) run.inFlight.delete(index)
    }
  }

  protected synthesisRequest(text: string, fragment?: TtsPlanFragment, state?: TtsPlayerState): SynthesisRequest {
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

  /** 取一段的回执（主播放径与预取共用）：同参在途请求复用同一发，各等待方只绑自己的取消位（`ADR-0082`）。
   *  `rateAnchor` 只给分片图的主捷径：合成锚定活图的倍率基准（`run.fragmentRateBase`），
   *  防抖窗内改了语速、重启尚未落地时，新片仍按旧基准合成，由图的相对倍率一次性补到目标档（避免双层相乘）。 */
  protected async receiptFor(
    run: PlayerRun,
    index: ReceiptKey,
    text: string,
    signal: AbortSignal,
    scope: 'run' | 'segment',
    stillValid: () => boolean = () => true,
    fragment?: TtsPlanFragment,
    rateAnchor?: number,
  ): Promise<ReceiptEntry> {
    const live = this.state.get()
    const st =
      rateAnchor !== undefined && rateAnchor > 0 && live.rate !== rateAnchor ? { ...live, rate: rateAnchor } : live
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
    const promise = this.platform.synthesize(this.synthesisRequest(text, fragment, st), { signal }).then(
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
        throw err instanceof Error ? err : new Error(String(err))
      },
    )
    inFlightEntry.promise = promise
    void promise.catch(() => undefined)
    run.inFlight.set(index, inFlightEntry)
    return promise
  }
}

export function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error(String(reason))
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortErrorOf(signal))
    }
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
export function fragmentIndexAtParagraph(fragments: readonly TtsPlanFragment[], paragraphIndex: number): number {
  const found = fragments.findIndex((fragment) => fragment.paragraphIndex >= paragraphIndex)
  return found >= 0 ? found : 0
}

/** 计划里可交给分片图的那一份：T0 计划（引擎只有单声或用户选了单声）没有可播放的分片，
 *  只用来恢复档位 / 模式读数；播放退回整段。 */
export function playableFragmentsOf(plan: TtsChapterPlan | null): readonly TtsPlanFragment[] | null {
  if (plan === null || plan.effectiveTier === 'T0' || plan.fragments.length === 0) return null
  return plan.fragments
}

export function sameUnits(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function clampIndex(value: number, max: number): number {
  if (max < 0) return 0
  const integer = Number.isFinite(value) ? Math.trunc(value) : 0
  return Math.min(Math.max(0, integer), max)
}

export function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}
