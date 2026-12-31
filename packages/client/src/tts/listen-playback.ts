import { TTS_DEFAULTS, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type { TtsPlanFragment } from '@dsh-novel/shared/wire.js'

import type { BranchHost, FragmentPlaybackHandlers, OutputHandlers } from './output-contract.js'
import type { ActiveRun, ListenRuntime } from './active-run.js'
import type { ChapterPlanner } from './chapter-plan-state.js'
import type { ChapterNavigator } from './listen-navigation.js'
import type { ReceiptEntry } from './listen-session-types.js'
import { branchOf, clampNumber, paramsKeyOf } from './listen-session-utils.js'

/** 同一轮播放的两条出声路径。会话保留生命周期和跳转的所有权，执行器只跟随当次令牌。 */
export class ListenPlayback {
  private readonly runtime: ListenRuntime
  private readonly planner: ChapterPlanner
  private readonly navigator: ChapterNavigator

  constructor(runtime: ListenRuntime, planner: ChapterPlanner, navigator: ChapterNavigator) {
    this.runtime = runtime
    this.planner = planner
    this.navigator = navigator
  }

  /**
   * 导演渐进吸纳：只在**未发起合成的队列尾部**换新片单。已合成、在途合成、已排期的片
   * 一律不动（不重复合成、不重排时间轴）；`replacePending` 返回 null（长度不兼容）就
   * 保持原计划，等用户下一次显式刷新。失败 / 超时 / 旧 planKey 都只是「这次没换成」。
   */
  private async refreshDirectorTail(run: ActiveRun, alive: () => boolean): Promise<void> {
    const before = run.planState.plan
    const planSeq = run.planState.planSeq
    const st = this.runtime.state.get()
    if (before?.directorPending !== true || run.planState.fragments === null) return
    if (!alive() || !st.active) return
    const plan = await this.planner.loadChapterPlan(run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice)
    const now = this.runtime.state.get()
    if (!alive() || !now.active) return
    if (now.chapterIndex !== st.chapterIndex || now.engineId !== st.engineId || now.voice !== st.voice) return
    // 等待期间换章或新的计划请求已抬代际：旧计划的尾部不再补进现场。
    if (run.planState.planSeq !== planSeq) return
    // 等待期间整张片单已被换章 / 刷新替换时，不把旧计划的尾部补进新片单。
    if (run.planState.plan !== before) return
    run.planState.directorRecheck = false
    if (plan === null || plan.planKey !== before.planKey) return
    if (plan.planVersion <= before.planVersion) return
    const player = branchOf(this.runtime.platform, now.mode).fragments
    const playing = player?.replacePending?.(plan.fragments, (index) => run.prefetch.hasFragment(index))
    if (playing === undefined || playing === null) return
    // 版本跟服务端计划走，角色、情绪和文字按播放器实际接管的片单读。
    run.planState.plan = plan
    run.planState.fragments = playing
    this.runtime.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
    })
  }

  // ── 播放一段（准备与出声都经分支：合成 → 缓存键 / utterance 直出）──────────────

  /** 分片模式：把整章片单交给 WebAudio 图，图按低水位自行合成与排期；回调只推进段落读数。 */
  playFragments(run: ActiveRun): void {
    const fragments = run.planState.fragments
    const st = this.runtime.state.get()
    if (fragments === null) {
      void this.playCurrent(run)
      return
    }
    const player = branchOf(this.runtime.platform, st.mode).fragments
    if (player === undefined) {
      void this.playCurrent(run)
      return
    }
    this.runtime.cancelParamsRestart()
    const token = run.beginFragments(st.rate)
    this.runtime.state.set({ loading: true })
    this.runtime.progress.set({ position: 0, duration: 0 })
    this.updateFragmentChars(run, run.fragmentIndex)
    const alive = (): boolean => run.isPlayAlive(token)
    // 同章回跳也会换图。上一张图的复核在途时，新图仍可发起自己的一次复核。
    let recheck = run.planState.directorRecheck
    const handlers: FragmentPlaybackHandlers = {
      onFragmentActive: (fragmentIndex, paragraphIndex) => {
        if (!alive()) return
        run.selectFragment(fragmentIndex)
        // 高亮与播放解耦：只推进现有 paragraphIndex，正文的 [data-pidx] 跟读自动生效。
        // 真开口同时收口 loading / 清零连败（与直出 / 字节分支同一语义）。
        const fragment = run.planState.fragments?.[fragmentIndex]
        const dialogueFragment = fragment !== undefined && fragment.kind !== 'narration' ? fragment : null
        this.runtime.state.set({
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
          activeDegradedReason: run.degradedReasonOf(fragmentIndex),
          effectiveTier: run.planState.plan?.effectiveTier ?? null,
          activeMode: run.planState.plan?.mode ?? null,
          collisionBudgetExceeded: run.planState.plan?.collisionBudgetExceeded === true,
        })
        this.updateFragmentChars(run, fragmentIndex)
        this.runtime.schedulePositionSave()
        // 导演回执是一发后台请求，等播放推进到第 3 片才复查——此时后面通常还有没发起
        // 合成的尾部可换；已经排期 / 在途 / 已合成的片一行不动（`replacePending` 只换尾部）。
        if (recheck) {
          if (fragmentIndex < 2) return
          recheck = false
          void this.refreshDirectorTail(run, alive)
        }
        run.prefetch.nextChapterPlan(run)
      },
      onProgress: (position, duration) => {
        if (!alive()) return
        this.runtime.progress.set({ position, duration })
      },
      onDegraded: (fragmentIndex, degraded) => {
        if (!alive()) return
        // 非致命黄标：正常出声，绝不递增 consecutiveFailures（不变量 7）。
        // 预取合成可能先于该片开口：原因按片号记账，只有它真是当前活片时才上屏。
        run.markFragmentDegraded(fragmentIndex, degraded.reason)
        this.runtime.state.set({
          degraded,
          ...(fragmentIndex === run.fragmentIndex ? { activeDegradedReason: degraded.reason } : {}),
        })
      },
      onEnded: () => {
        if (!alive()) return
        void this.navigator.finishChapter(run)
      },
      onError: (fragmentIndex) => {
        if (!alive()) return
        // 预取片失败只剪那一片（图内 `failed` 集合已跳过它并继续排后续），不为它停掉正在响的码流、
        // 也不把预取失败算进连败；只有当前活片失败才走段失败径（计数 + 从下一片重排）。
        if (fragmentIndex !== run.fragmentIndex) return
        // 暂停 / 收口中迟到的失败不许替用户把播放拉起来（分片暂停不抬 playSeq，`alive` 仍为真）。
        const paused = this.runtime.state.get()
        if (!paused.playing && !paused.loading) return
        this.navigator.segmentFailed(run)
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

  /** 分片合成：回执按「fragment:片号」另存（不撞 T0 的段号键），请求带 speaker / instruction / fallbackVoice。
   *  片号必须是**计划数组下标**：`fragment.fragmentIndex` 是段内序号，常见计划每段只有一片、全是 0，
   *  拿它当回执键会把整章的合成折成同一份回执（听同一句、换段不换音）。 */
  private fragmentReceipt(
    run: ActiveRun,
    fragment: TtsPlanFragment,
    fragmentIndex: number,
    signal: AbortSignal,
    token: number,
  ): Promise<ReceiptEntry> {
    return run.prefetch.receiptFor(
      `fragment:${fragmentIndex}`,
      fragment.text,
      signal,
      'segment',
      () => run.isPlayAlive(token),
      fragment,
      // 合成锚定活图起播时的倍率基准：改语速防抖期间（基准未换）新片仍按旧基准合成，
      // 由 `AudioGraphOutput` 的相对倍率 `next / base` 一次补到目标档，避免合成侧与播放侧各乘一次。
      run.fragmentRateBase,
    )
  }

  /** 字数加权进度的原料：总字数 / 已完成片字数 / 当前片字数；只喂现有唯一章内进度条。 */
  private updateFragmentChars(run: ActiveRun, fragmentIndex: number): void {
    const fragments = run.planState.fragments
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
    this.runtime.state.set({ totalChars: total, completedChars: completed, activeFragmentChars: active })
  }

  async playCurrent(run: ActiveRun): Promise<void> {
    // 这一发本身就是「按当前参数起播」：取消排队的同义重取，免得它两拍后打断新段。
    this.runtime.cancelParamsRestart()
    const token = run.beginPlay()
    const st = this.runtime.state.get()
    const index = st.paragraphIndex
    const text = run.units[index]
    if (text === undefined) {
      // 空段：读数写「不在放」之前先把声音收掉，别让旧介质替一个没有的段继续响。
      this.runtime.platform.branches.pauseAll()
      this.runtime.state.set({ loading: false, playing: false })
      return
    }
    const branch = branchOf(this.runtime.platform, st.mode)
    this.runtime.state.set({
      loading: true,
      paragraphText: text,
      // 逐段路径没有片身份：把上一章的活片读数收干净，胶囊不拿旧说话人冒充当前。
      activeFragmentId: null,
      activeSpeakerId: null,
      activeSpeakerName: null,
      activeEmotionTag: null,
      activeDegradedReason: null,
    })
    this.runtime.schedulePositionSave()
    // 换段即归零（直出 / 字节同口径）：读数只认活槽计时，不等合成落地才清。
    this.runtime.progress.set({ position: 0, duration: 0 })
    // 参数变更要按「本段合成在途」判，不能只看 `loading`（章正文载入也写这一格）。
    run.markSynth(token)
    const paramsKey = paramsKeyOf(st)
    const handlers = this.segmentHandlers(run, token)
    const host: BranchHost = {
      // 回执落盘看仍在同章同参（暂停期间落地也留着续播复用），交回介质才看 playSeq（旧发不得开口）。
      receipt: async (job) => {
        const entry = await run.prefetch.receiptFor(
          job.index,
          job.text,
          job.signal,
          'segment',
          run.prefetch.stillHereGuard(run, paramsKey),
        )
        return run.isPlayAlive(token)
          ? {
              key: entry.key,
              playbackRate: entry.playbackRate,
              ...(entry.degraded === undefined ? {} : { degraded: entry.degraded }),
            }
          : null
      },
      // 音量在准备之后活读：合成在途的窗口里音量条还能动，入口快照会把用户刚拖到的值盖回去
      voice: () => {
        const s = this.runtime.state.get()
        return {
          voice: s.voice,
          rate: s.rate,
          volume: clampNumber(s.volume, TTS_VOLUME.min, TTS_VOLUME.max, TTS_DEFAULTS.volume),
        }
      },
    }
    try {
      const outcome = await branch.start({ index, text, signal: run.prefetch.segAbort.signal }, handlers, host)
      if (outcome === 'failed') {
        if (run.isPlayAlive(token)) this.navigator.segmentFailed(run)
        return
      }
      // `cancelled` = 这一发已被更新的动作作废（跳章 / 换参数 / 停止）：静默收口，不记账。
      if (outcome !== 'started' || !run.isPlayAlive(token)) return
      // 本段已交给介质并完成换槽：先清在途位，再同步下一段的预载槽。
      run.clearSynth(token)
      if (branch.capabilities.prefetch) run.prefetch.around(run)
    } catch {
      if (!run.isPlayAlive(token)) return
      this.navigator.segmentFailed(run)
    } finally {
      // 参数变更会另起一发（它已经占了这个位）；只有仍是自己那一发时才清空。
      run.clearSynth(token)
    }
  }

  /** 一段的出声回调：两条分支共用同一套事实语义，token 守卫在这里。
   *  `prepared` = 准备期结束（字节型交给介质时调）；`start` = 真开口（记在放、连败清零、停因消失）；
   *  `done` = 这一段播完就推进（不看 `playing`：平台可能吞掉开口事件直接回 onend）；
   *  `fail` = 介质没成（分支能自愈先自愈一次，否则走段失败）。旧介质的迟到事件按 token 拦下。 */
  segmentHandlers(run: ActiveRun, token: number): OutputHandlers {
    const alive = (): boolean => run.isPlayAlive(token)
    return {
      prepared: () => {
        if (!alive()) return
        this.runtime.state.set({ loading: false })
      },
      start: () => {
        if (!alive()) return
        // 真开口才算这一段在放：连败从这一刻清零（起播只是发起加载，不是成功）。
        this.runtime.state.set({ playing: true, loading: false, consecutiveFailures: 0, halt: null })
        this.runtime.schedulePositionSave()
      },
      done: () => {
        if (!alive()) return
        this.navigator.advance(run)
      },
      fail: () => {
        if (!alive()) return
        const branch = branchOf(this.runtime.platform, this.runtime.state.get().mode)
        // 回执已发、字节未取之间缓存条目被 prune 是可能的（读口回 404）：能自愈的分支每段重来一次
        // （删旧回执、作废介质现场、重新合成）；第二次仍失败才走段失败径，免得坏音频无限重来。
        if (branch.capabilities.selfHeal) {
          const failedAt = this.runtime.state.get().paragraphIndex
          if (!run.wasRetried(failedAt)) {
            run.markRetried(failedAt)
            run.prefetch.receipts.delete(failedAt)
            run.prefetch.prefetched.delete(failedAt)
            run.prefetch.inFlight.delete(failedAt)
            run.prefetch.prefetchFailedAt.delete(failedAt)
            branch.invalidate()
            void this.playCurrent(run)
            return
          }
        }
        this.navigator.segmentFailed(run)
      },
      progress: (position, duration) => {
        if (!alive()) return
        this.runtime.progress.set({ position, duration })
      },
      degraded: (degraded) => {
        if (!alive()) return
        // 单片降级不是失败：黄标只记读数，不碰 consecutiveFailures（不变量 7）。
        this.runtime.state.set({ degraded, activeDegradedReason: degraded.reason })
      },
    }
  }
}
