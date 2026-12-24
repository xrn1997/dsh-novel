import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { Store } from '../app/store.js'
import type { BranchMode, PlaybackBranch } from './output-contract.js'
import { PLAN_FETCH_TIMEOUT_MS, TtsPlayerError, modeOf, withoutActiveFragment } from './listen-session-types.js'
import type { ListenPlatform, PlanRequest, PlayerRun, TtsPlayerState } from './listen-session-types.js'
import { fragmentIndexAtParagraph, playableFragmentsOf } from './listen-session-utils.js'

/** 一次听书运行的章计划现场：计划、可播放片单、请求代际与导演复查位。 */
export class ChapterPlanState {
  plan: TtsChapterPlan | null = null
  fragments: readonly TtsPlanFragment[] | null = null
  /** 章计划请求代际：每次计划请求出发与换章开始时抬它，只有最后一发回包可被采纳。 */
  planSeq = 0
  /** 初版计划带 `directorPending` 时，等播放推进到第 3 片后复查一次。 */
  directorRecheck = false
  /** 分片模式下已触发 N+1 预解析的目标章号（同一章不重复拉 /tts/plan）。 */
  nextPlanPrefetched: number | null = null

  /** 清回无计划（换引擎 / 换章载入中）。 */
  clear(): void {
    this.plan = null
    this.fragments = null
    this.directorRecheck = false
    this.nextPlanPrefetched = null
  }
}

/** 章节计划控制器从常驻会话借到的读面与动作。 */
export interface PlanPeer {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  currentRun(): PlayerRun | null
  generation(): number
  isChapterLoading(): boolean
  branchOf(mode: BranchMode): PlaybackBranch
  pendingVoiceSave(bookKey: string, engineId: string): Promise<void> | undefined
  playFragments(run: PlayerRun): void
  playCurrent(run: PlayerRun): Promise<void>
  cancelParamsRestart(): void
  schedulePositionSave(): void
  synthesisParamsChanged(deferred?: boolean): void
  shouldRestart(run: PlayerRun): boolean
}

/**
 * 章计划的取数、刷新、换源与回代际裁决：一个 1-subclass 抽象基类和散在视图里的
 * 计划代码收进这一处；片单与代际落 `run.planState`，会话只转发公开命令。
 */
export class ChapterPlanner {
  private readonly peer: PlanPeer
  private engineRequest = 0

  constructor(peer: PlanPeer) {
    this.peer = peer
  }

  /** 用户纠错 / 换模式后重取本章计划，并从当前段重排后续分片（同书同章，不换位置）。 */
  async refreshPlan(opts?: { restartOnNull?: boolean }): Promise<void> {
    await this.refreshPlanWithFallback(opts?.restartOnNull === true)
  }

  async refreshPlanWithFallback(restartOnNull: boolean): Promise<void> {
    const run = this.peer.currentRun()
    const st = this.peer.state.get()
    if (run === null || !st.active || this.peer.isChapterLoading()) return
    const shouldPlay = st.playing || st.loading
    const request = this.beginRequest(run, st.chapterIndex)
    const plan = await this.loadChapterPlan(
      run.sourceId,
      run.bookKey,
      request.chapterIndex,
      request.engineId,
      request.voice,
    )
    if (this.status(request) !== 'ready') return
    const now = this.peer.state.get()
    // 取不到新计划（网络失败 / 引擎不提供计划）就保持当前现场不动：停掉正在响的图只会制造静音；
    // 若本次刷新由切旁白音色触发，仍按新旁白音色重排既有片单。
    if (plan === null || plan.fragments.length === 0) {
      if (restartOnNull && shouldPlay && (now.playing || now.loading) && run.planState.fragments !== null) {
        this.peer.branchOf(now.mode).fragments?.stop()
        run.fragmentPaused = false
        this.peer.playFragments(run)
      }
      return
    }
    // 同计划键的旧版本回包不覆盖导演尾单已经吸纳的更新片单（模式 / 旁白变更通常换 planKey，照常放行）。
    if (
      run.planState.plan !== null &&
      plan.planKey === run.planState.plan.planKey &&
      plan.planVersion < run.planState.plan.planVersion
    ) {
      return
    }
    // 等待期间用户可能已暂停（如点试听触发 pauseListening）：只更新计划不拉起主播放，避免叠音。
    const wantPlay = shouldPlay && (now.playing || now.loading)
    const fragments = playableFragmentsOf(plan)
    const hadFragments = run.planState.fragments !== null
    run.planState.plan = plan
    run.planState.fragments = fragments
    run.planState.directorRecheck = plan.directorPending === true
    run.planState.nextPlanPrefetched = null
    run.degradedByFragment.clear()
    run.fragmentPaused = false
    this.peer.branchOf(now.mode).fragments?.stop()
    // 旧计划的回执是按片号缓存的：片单换了（文本 / 音色 / 指令 / 说话人）就必须整份作废，
    // 否则同号的新片会复用旧计划的音频（改派后仍念旧声线）。
    run.prefetch.cancelInFlight()
    run.prefetch.clearCaches(now.mode)
    this.peer.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
      // 换回单声：分片现场（活片 / 黄标 / 字数原料）一并落下，不把旧片读数留在逐段路径上。
      ...(fragments === null ? withoutActiveFragment() : {}),
    })
    if (fragments === null) {
      run.fragmentIndex = 0
      // 本来就是单声（例如 T0 引擎改旁白偏好）：现场没换，不重念当前句。
      if (hadFragments && wantPlay) void this.peer.playCurrent(run)
      return
    }
    run.fragmentIndex = fragmentIndexAtParagraph(fragments, now.paragraphIndex)
    // 切到分片前把整条分支收口：单声模式正在响的是 `<audio>` 槽，只停分片图会让旧槽继续念（双声）。
    this.peer.branchOf(now.mode).stop()
    if (wantPlay) this.peer.playFragments(run)
  }

  /** 拉章计划：只有字节分支带分片图、且引擎不是浏览器直出时才问；失败一律 null（不阻塞起播）。 */
  async loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
    opts?: { followStateVoice?: boolean },
  ): Promise<TtsChapterPlan | null> {
    const platform = this.peer.platform
    if (platform.fetchPlan === undefined) return null
    // T0 没有可分片计划：服务端会回一张整段旁白图，客户端拉到也只会丢掉。档位只认清单读数；
    // 未知（清单未取回 / 源无画像）按「可能多声」放行，别把 T1/T2 的入口锁死。
    if (platform.engineTierOf?.(engineId) === 'T0') return null
    if (this.peer.branchOf(modeOf(engineId)).fragments === undefined) return null
    const timeout = { cancel: null as (() => void) | null }
    const expired = new Promise<TtsChapterPlan | null>((resolve) => {
      timeout.cancel = platform.after(PLAN_FETCH_TIMEOUT_MS, () => {
        resolve(null)
      })
    })
    try {
      // 空音色会让服务端读存档。换章、切源也必须等选角落盘，等待计入原有的计划超时。
      // 显式音色且不跟随旧会话时，请求不依赖存档、也不受旧保存结果影响，无需等待。
      const followStateVoice = opts?.followStateVoice !== false
      const saving = this.peer.pendingVoiceSave(bookKey, engineId)
      if (saving !== undefined && (followStateVoice || voice === null)) {
        if ((await Promise.race([saving, expired])) === null) return null
        if (followStateVoice) {
          const now = this.peer.state.get()
          if (!now.active || now.bookKey !== bookKey || now.engineId !== engineId || now.voice !== voice) return null
        }
      }
      const plan = await Promise.race([
        platform.fetchPlan({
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
   * 换朗读源。音色 id 不跨引擎互通：换源时清掉本书记住的旧 id，不把上一家的 id 送进新引擎。
   * **换到直出源要先等语音表**（Chromium 首读常是空表，当场拒会把「还在加载」误报成「设备没有语音」）；
   * 等不到才按 `TTS_NO_VOICES` 拒——与 `startSession` 同一条判据、同一个半径。
   * 跨档切换（T0 ↔ T1/T2 或切向直出）先停旧分片图并清空计划读数，再按新引擎重拉本章计划。
   */
  async setEngine(engineId: string): Promise<void> {
    const peer = this.peer
    const request = ++this.engineRequest
    const gen = peer.generation()
    const st = peer.state.get()
    const mode = modeOf(engineId)
    const branch = peer.branchOf(mode)
    if (engineId !== st.engineId) {
      const gate = branch.ready()
      if (gate !== true) {
        const ready = await gate
        if (request !== this.engineRequest || gen !== peer.generation()) return
        if (!ready) throw new TtsPlayerError('TTS_NO_VOICES')
      }
    }
    const narrator =
      engineId !== st.engineId && st.bookKey !== null
        ? await peer.platform.narratorOf(st.bookKey, engineId).catch(() => null)
        : null
    // 等待窗口里会话可能已经变了：按落地时现场收口；换了书或重开了会话则整笔作废（切源是点给这一趟会话的）。
    const latest = peer.state.get()
    if (request !== this.engineRequest || gen !== peer.generation() || latest.bookKey !== st.bookKey) return
    const prevMode = latest.mode
    const run = peer.currentRun()
    const engineChanged = latest.engineId !== engineId
    if (!engineChanged || run === null || !latest.active) {
      peer.state.set({
        engineId,
        mode,
        segmentProgress: branch.capabilities.segmentProgress,
        voiceTable: branch.capabilities.voiceTable,
      })
      peer.synthesisParamsChanged()
      return
    }

    // 连续切源时前一张计划尚未到达，旧介质和片单都已清空。暂停会清 loading，换章另管起播。
    const shouldPlay = peer.shouldRestart(run) || (latest.loading && !peer.isChapterLoading())
    // 换章载入中：目标章正文 / 计划仍在途，`moveChapter` 的计划重试循环会按最新引擎与旁白重拉目标章计划。
    // 这里只切状态并撤掉旧章片单；**不能** `++run.playSeq`——那会让 moveChapter 完成载入后的
    // `resumeToken` 校验失败，两条路径都不起播（静默停播）。
    if (peer.isChapterLoading()) {
      peer.branchOf(prevMode).fragments?.stop()
      peer.branchOf(prevMode).pause()
      run.fragmentPaused = false
      run.planState.clear()
      run.degradedByFragment.clear()
      run.fragmentIndex = 0
      run.prefetch.clearCaches(prevMode)
      run.prefetch.cancelInFlight()
      peer.cancelParamsRestart()
      peer.state.set({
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
      peer.schedulePositionSave()
      return
    }
    peer.branchOf(prevMode).fragments?.stop()
    peer.branchOf(prevMode).pause()
    run.fragmentPaused = false
    run.planState.clear()
    run.degradedByFragment.clear()
    run.fragmentIndex = 0
    run.prefetch.clearCaches(prevMode)
    run.prefetch.cancelInFlight()
    peer.cancelParamsRestart()

    peer.state.set({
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
    peer.schedulePositionSave()

    if (mode === 'direct' || peer.branchOf(mode).fragments === undefined || peer.platform.fetchPlan === undefined) {
      if (shouldPlay) {
        run.playSeq += 1
        void peer.playCurrent(run)
      }
      return
    }

    const token = ++run.playSeq
    let plan: TtsChapterPlan | null = null
    while (run.units.length > 0) {
      const pending = this.beginRequest(run, latest.chapterIndex)
      plan = await this.loadChapterPlan(run.sourceId, run.bookKey, pending.chapterIndex, engineId, pending.voice)
      const status = this.status(pending)
      if (status === 'superseded') return
      if (status === 'ready') break
      // 切源已清掉旧片单，改旁白不会自行刷新：同一趟切源里按新旁白重问（是否起播另看 shouldPlay）。
    }
    const nowState = peer.state.get()
    const fragments = playableFragmentsOf(plan)
    run.planState.plan = plan
    run.planState.fragments = fragments
    run.planState.directorRecheck = plan?.directorPending === true
    run.planState.nextPlanPrefetched = null
    run.fragmentIndex = fragments === null ? 0 : fragmentIndexAtParagraph(fragments, nowState.paragraphIndex)
    peer.state.set({
      effectiveTier: plan?.effectiveTier ?? null,
      activeMode: plan?.mode ?? null,
      collisionBudgetExceeded: plan?.collisionBudgetExceeded === true,
    })
    // 等待计划期间被暂停（playSeq 已被抬或 loading 已落下）则不自动拉起播放。
    const stillWantPlay = shouldPlay && run.playSeq === token && (nowState.playing || nowState.loading)
    if (!stillWantPlay) return
    if (fragments !== null) peer.playFragments(run)
    else void peer.playCurrent(run)
  }

  /** 发起一次章计划请求：抬代际并记下为谁而问（会话 / 章 / 引擎 / 旁白），回包据此收编。 */
  beginRequest(run: PlayerRun, chapterIndex: number): PlanRequest {
    const st = this.peer.state.get()
    return { run, chapterIndex, engineId: st.engineId, voice: st.voice, token: ++run.planState.planSeq }
  }

  /**
   * 章计划回包接纳判据：同一趟会话仍活跃、引擎没变、没被更新的计划请求取代才可收编；
   * 旁白变了记为 `voice-changed`（切源 / 换章在途可按新旁白重问），其余不匹配一律 `superseded`。
   * 换章载入中的请求由调用方另核 `loadSeq`（目标章尚未写进 state，故 `chapterInFlight` 跳过章比对）。
   */
  status(request: PlanRequest, opts?: { chapterInFlight?: boolean }): 'ready' | 'voice-changed' | 'superseded' {
    const st = this.peer.state.get()
    if (this.peer.currentRun() !== request.run || !st.active || st.engineId !== request.engineId) return 'superseded'
    if (request.run.planState.planSeq !== request.token) return 'superseded'
    if (opts?.chapterInFlight !== true && st.chapterIndex !== request.chapterIndex) return 'superseded'
    return st.voice === request.voice ? 'ready' : 'voice-changed'
  }
}
