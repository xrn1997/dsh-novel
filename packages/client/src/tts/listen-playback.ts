import { TTS_DEFAULTS, TTS_VOLUME } from '@dsh-novel/shared/wire.js'
import type { TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'

import type {
  BranchHost,
  BranchMode,
  FragmentPlaybackHandlers,
  OutputHandlers,
  PlaybackBranch,
} from './output-contract.js'

import { clampNumber } from './listen-session-utils.js'

import type { ListenPlatform, PlayerRun, ReceiptEntry, TtsPlayerState } from './listen-session-types.js'

import type { Store } from '../app/store.js'
import type { TtsProgressState } from './listen-session-types.js'

export interface PlaybackHost {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  branchOf(mode: BranchMode): PlaybackBranch
  paramsKeyOf(st: TtsPlayerState): string
  currentRun(): PlayerRun | null
  progress: Store<TtsProgressState>
  cancelParamsRestart(): void
  schedulePositionSave(): void
  advance(run: PlayerRun): void
  finishChapter(run: PlayerRun): Promise<void>
  segmentFailed(run: PlayerRun): void
  loadChapterPlan(
    sourceId: string,
    bookKey: string,
    chapterIndex: number,
    engineId: string,
    voice: string | null,
  ): Promise<TtsChapterPlan | null>
}

/** 同一轮播放的两条出声路径。会话保留生命周期和跳转的所有权，执行器只跟随当次令牌。 */
export class ListenPlayback {
  private readonly host: PlaybackHost
  constructor(host: PlaybackHost) {
    this.host = host
  }

  /**
   * 导演渐进吸纳：只在**未发起合成的队列尾部**换新片单。已合成、在途合成、已排期的片
   * 一律不动（不重复合成、不重排时间轴）；`replacePending` 返回 null（长度不兼容）就
   * 保持原计划，等用户下一次显式刷新。失败 / 超时 / 旧 planKey 都只是「这次没换成」。
   */
  private async refreshDirectorTail(run: PlayerRun, alive: () => boolean): Promise<void> {
    const before = run.planState.plan
    const planSeq = run.planState.planSeq
    const st = this.host.state.get()
    if (before?.directorPending !== true || run.planState.fragments === null) return
    if (!alive() || !st.active) return
    const plan = await this.host.loadChapterPlan(run.sourceId, run.bookKey, st.chapterIndex, st.engineId, st.voice)
    const now = this.host.state.get()
    if (!alive() || !now.active) return
    if (now.chapterIndex !== st.chapterIndex || now.engineId !== st.engineId || now.voice !== st.voice) return
    // 等待期间换章或新的计划请求已抬代际：旧计划的尾部不再补进现场。
    if (run.planState.planSeq !== planSeq) return
    // 等待期间整张片单已被换章 / 刷新替换时，不把旧计划的尾部补进新片单。
    if (run.planState.plan !== before) return
    run.planState.directorRecheck = false
    if (plan === null || plan.planKey !== before.planKey) return
    if (plan.planVersion <= before.planVersion) return
    const player = this.host.branchOf(now.mode).fragments
    const playing = player?.replacePending?.(plan.fragments, (index) => run.prefetch.hasFragment(index))
    if (playing === undefined || playing === null) return
    // 版本跟服务端计划走，角色、情绪和文字按播放器实际接管的片单读。
    run.planState.plan = plan
    run.planState.fragments = playing
    this.host.state.set({
      effectiveTier: plan.effectiveTier,
      activeMode: plan.mode,
      collisionBudgetExceeded: plan.collisionBudgetExceeded === true,
    })
  }

  // ── 播放一段（准备与出声都经分支：合成 → 缓存键 / utterance 直出）──────────────

  /** 分片模式：把整章片单交给 WebAudio 图，图按低水位自行合成与排期；回调只推进段落读数。 */
  playFragments(run: PlayerRun): void {
    const fragments = run.planState.fragments
    const st = this.host.state.get()
    if (fragments === null) {
      void this.playCurrent(run)
      return
    }
    const player = this.host.branchOf(st.mode).fragments
    if (player === undefined) {
      void this.playCurrent(run)
      return
    }
    this.host.cancelParamsRestart()
    const token = ++run.playSeq
    run.fragmentPaused = false
    run.fragmentRateBase = st.rate
    this.host.state.set({ loading: true })
    this.host.progress.set({ position: 0, duration: 0 })
    this.updateFragmentChars(run, run.fragmentIndex)
    const alive = (): boolean => this.host.currentRun() === run && token === run.playSeq
    // 同章回跳也会换图。上一张图的复核在途时，新图仍可发起自己的一次复核。
    let recheck = run.planState.directorRecheck
    const handlers: FragmentPlaybackHandlers = {
      onFragmentActive: (fragmentIndex, paragraphIndex) => {
        if (!alive()) return
        run.fragmentIndex = fragmentIndex
        // 高亮与播放解耦：只推进现有 paragraphIndex，正文的 [data-pidx] 跟读自动生效。
        // 真开口同时收口 loading / 清零连败（与直出 / 字节分支同一语义）。
        const fragment = run.planState.fragments?.[fragmentIndex]
        const dialogueFragment = fragment !== undefined && fragment.kind !== 'narration' ? fragment : null
        this.host.state.set({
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
          effectiveTier: run.planState.plan?.effectiveTier ?? null,
          activeMode: run.planState.plan?.mode ?? null,
          collisionBudgetExceeded: run.planState.plan?.collisionBudgetExceeded === true,
        })
        this.updateFragmentChars(run, fragmentIndex)
        this.host.schedulePositionSave()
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
        this.host.progress.set({ position, duration })
      },
      onDegraded: (fragmentIndex, degraded) => {
        if (!alive()) return
        // 非致命黄标：正常出声，绝不递增 consecutiveFailures（不变量 7）。
        // 预取合成可能先于该片开口：原因按片号记账，只有它真是当前活片时才上屏。
        run.degradedByFragment.set(fragmentIndex, degraded.reason)
        this.host.state.set({
          degraded,
          ...(fragmentIndex === run.fragmentIndex ? { activeDegradedReason: degraded.reason } : {}),
        })
      },
      onEnded: () => {
        if (!alive()) return
        void this.host.finishChapter(run)
      },
      onError: (fragmentIndex) => {
        if (!alive()) return
        // 预取片失败只剪那一片（图内 `failed` 集合已跳过它并继续排后续），不为它停掉正在响的码流、
        // 也不把预取失败算进连败；只有当前活片失败才走段失败径（计数 + 从下一片重排）。
        if (fragmentIndex !== run.fragmentIndex) return
        // 暂停 / 收口中迟到的失败不许替用户把播放拉起来（分片暂停不抬 playSeq，`alive` 仍为真）。
        const paused = this.host.state.get()
        if (!paused.playing && !paused.loading) return
        this.host.segmentFailed(run)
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
    run: PlayerRun,
    fragment: TtsPlanFragment,
    fragmentIndex: number,
    signal: AbortSignal,
    token: number,
  ): Promise<ReceiptEntry> {
    return run.prefetch.receiptFor(
      run,
      `fragment:${fragmentIndex}`,
      fragment.text,
      signal,
      'segment',
      () => this.host.currentRun() === run && token === run.playSeq,
      fragment,
      // 合成锚定活图起播时的倍率基准：改语速防抖期间（基准未换）新片仍按旧基准合成，
      // 由 `AudioGraphOutput` 的相对倍率 `next / base` 一次补到目标档，避免合成侧与播放侧各乘一次。
      run.fragmentRateBase,
    )
  }

  /** 字数加权进度的原料：总字数 / 已完成片字数 / 当前片字数；只喂现有唯一章内进度条。 */
  private updateFragmentChars(run: PlayerRun, fragmentIndex: number): void {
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
    this.host.state.set({ totalChars: total, completedChars: completed, activeFragmentChars: active })
  }

  async playCurrent(run: PlayerRun): Promise<void> {
    // 这一发本身就是「按当前参数起播」：取消排队的同义重取，免得它两拍后打断新段。
    this.host.cancelParamsRestart()
    const token = ++run.playSeq
    const st = this.host.state.get()
    const index = st.paragraphIndex
    const text = run.units[index]
    if (text === undefined) {
      // 空段：读数写「不在放」之前先把声音收掉，别让旧介质替一个没有的段继续响。
      this.host.platform.branches.pauseAll()
      this.host.state.set({ loading: false, playing: false })
      return
    }
    const branch = this.host.branchOf(st.mode)
    this.host.state.set({
      loading: true,
      paragraphText: text,
      // 逐段路径没有片身份：把上一章的活片读数收干净，胶囊不拿旧说话人冒充当前。
      activeFragmentId: null,
      activeSpeakerId: null,
      activeSpeakerName: null,
      activeEmotionTag: null,
      activeDegradedReason: null,
    })
    this.host.schedulePositionSave()
    // 换段即归零（直出 / 字节同口径）：读数只认活槽计时，不等合成落地才清。
    this.host.progress.set({ position: 0, duration: 0 })
    // 参数变更要按「本段合成在途」判，不能只看 `loading`（章正文载入也写这一格）。
    run.synthToken = token
    const paramsKey = this.host.paramsKeyOf(st)
    const handlers = this.segmentHandlers(run, token)
    const host: BranchHost = {
      // 回执落盘看仍在同章同参（暂停期间落地也留着续播复用），交回介质才看 playSeq（旧发不得开口）。
      receipt: async (job) => {
        const entry = await run.prefetch.receiptFor(
          run,
          job.index,
          job.text,
          job.signal,
          'segment',
          run.prefetch.stillHereGuard(run, paramsKey),
        )
        return this.host.currentRun() === run && token === run.playSeq
          ? {
              key: entry.key,
              playbackRate: entry.playbackRate,
              ...(entry.degraded === undefined ? {} : { degraded: entry.degraded }),
            }
          : null
      },
      // 音量在准备之后活读：合成在途的窗口里音量条还能动，入口快照会把用户刚拖到的值盖回去
      voice: () => {
        const s = this.host.state.get()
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
        if (this.host.currentRun() === run && token === run.playSeq) this.host.segmentFailed(run)
        return
      }
      // `cancelled` = 这一发已被更新的动作作废（跳章 / 换参数 / 停止）：静默收口，不记账。
      if (outcome !== 'started' || this.host.currentRun() !== run || token !== run.playSeq) return
      // 本段已交给介质并完成换槽：先清在途位，再同步下一段的预载槽。
      if (run.synthToken === token) run.synthToken = null
      if (branch.capabilities.prefetch) run.prefetch.around(run)
    } catch {
      if (this.host.currentRun() !== run || token !== run.playSeq) return
      this.host.segmentFailed(run)
    } finally {
      // 参数变更会另起一发（它已经占了这个位）；只有仍是自己那一发时才清空。
      if (run.synthToken === token) run.synthToken = null
    }
  }

  /** 一段的出声回调：两条分支共用同一套事实语义，token 守卫在这里。
   *  `prepared` = 准备期结束（字节型交给介质时调）；`start` = 真开口（记在放、连败清零、停因消失）；
   *  `done` = 这一段播完就推进（不看 `playing`：平台可能吞掉开口事件直接回 onend）；
   *  `fail` = 介质没成（分支能自愈先自愈一次，否则走段失败）。旧介质的迟到事件按 token 拦下。 */
  segmentHandlers(run: PlayerRun, token: number): OutputHandlers {
    const alive = (): boolean => this.host.currentRun() === run && token === run.playSeq
    return {
      prepared: () => {
        if (!alive()) return
        this.host.state.set({ loading: false })
      },
      start: () => {
        if (!alive()) return
        // 真开口才算这一段在放：连败从这一刻清零（起播只是发起加载，不是成功）。
        this.host.state.set({ playing: true, loading: false, consecutiveFailures: 0, halt: null })
        this.host.schedulePositionSave()
      },
      done: () => {
        if (!alive()) return
        this.host.advance(run)
      },
      fail: () => {
        if (!alive()) return
        const branch = this.host.branchOf(this.host.state.get().mode)
        // 回执已发、字节未取之间缓存条目被 prune 是可能的（读口回 404）：能自愈的分支每段重来一次
        // （删旧回执、作废介质现场、重新合成）；第二次仍失败才走段失败径，免得坏音频无限重来。
        if (branch.capabilities.selfHeal) {
          const failedAt = this.host.state.get().paragraphIndex
          if (!run.retried.has(failedAt)) {
            run.retried.add(failedAt)
            run.prefetch.receipts.delete(failedAt)
            run.prefetch.prefetched.delete(failedAt)
            run.prefetch.inFlight.delete(failedAt)
            run.prefetch.prefetchFailedAt.delete(failedAt)
            branch.invalidate()
            void this.playCurrent(run)
            return
          }
        }
        this.host.segmentFailed(run)
      },
      progress: (position, duration) => {
        if (!alive()) return
        this.host.progress.set({ position, duration })
      },
      degraded: (degraded) => {
        if (!alive()) return
        // 单片降级不是失败：黄标只记读数，不碰 consecutiveFailures（不变量 7）。
        this.host.state.set({ degraded, activeDegradedReason: degraded.reason })
      },
    }
  }
}
