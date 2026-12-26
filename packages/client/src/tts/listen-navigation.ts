import type { TtsChapterPlan } from '@dsh-novel/shared/wire.js'
import type { Store } from '../app/store.js'
import type { BranchMode, PlaybackBranch } from './output-contract.js'
import type { ChapterPlanner } from './chapter-plan-state.js'
import type { ListenPlatform, MoveOutcome, PlayerRun, TtsPlayerState } from './listen-session-types.js'
import { TTS_MAX_CONSECUTIVE_FAILURES, TtsPlayerError, withoutActiveFragment } from './listen-session-types.js'
import {
  clampIndex,
  fragmentIndexAtParagraph,
  playableFragmentsOf,
  sameUnits,
  unitTextOf,
} from './listen-session-utils.js'

/** 章节导航从会话借到的读面与动作：跳段 / 跳章 / 自动推进都只经这一面。 */
export interface NavigationPeer {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  currentRun(): PlayerRun | null
  isChapterLoading(): boolean
  branchOf(mode: BranchMode): PlaybackBranch
  playFragments(run: PlayerRun): void
  playCurrent(run: PlayerRun): Promise<void>
  clearRunTimer(run: PlayerRun): void
  pauseListening(): void
  schedulePositionSave(): void
  paramsKeyOf(st: TtsPlayerState): string
  setChapterLoading(loading: boolean): void
}

/** 已知的扫描页没有播放位置。沿方向跳过它们，越界时仍由原来的章首、书尾判据收口。 */
function adjacentChapter(run: PlayerRun, index: number, direction: 1 | -1): number {
  let target = index + direction
  while (run.chapters[target]?.pdfHasText === false) target += direction
  return target
}

/**
 * 章节导航与段间推进：段内滑杆、前后跳章、跨章载入（正文 + 计划 + 预取交接）、章尾收口与段失败径。
 * 会话只暴露命令并转发，不再与播放执行器共改一套散字段。
 */
export class ChapterNavigator {
  private readonly peer: NavigationPeer
  private readonly planner: ChapterPlanner

  constructor(peer: NavigationPeer, planner: ChapterPlanner) {
    this.peer = peer
    this.planner = planner
  }

  /** 同章内前后跳一段；边界上跨章（空章没有可跳的段，也按跳章处理）。 */
  async skipParagraph(delta: 1 | -1): Promise<void> {
    const run = this.peer.currentRun()
    const st = this.peer.state.get()
    if (run === null || !st.active || this.peer.isChapterLoading()) return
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
    else await this.moveChapter(run, adjacentChapter(run, st.chapterIndex, -1), 'manual', 'last')
  }

  /** 章内滑杆的落点：夹紧到本章段域并起播，与跳段同一条径（落盘、代际抬升、重取当前段）。 */
  seekParagraph(index: number): void {
    const run = this.peer.currentRun()
    const st = this.peer.state.get()
    if (run === null || !st.active || this.peer.isChapterLoading() || st.paragraphCount === 0) return
    const target = clampIndex(index, st.paragraphCount - 1)
    if (target === st.paragraphIndex) return
    if (run.planState.fragments !== null) {
      // 分片模式：段落落点换成分片游标，整图从该片重排（旧节点与在途合成一并作废）。
      this.peer.branchOf(st.mode).fragments?.stop()
      run.playSeq += 1
      run.fragmentPaused = false
      run.fragmentIndex = fragmentIndexAtParagraph(run.planState.fragments, target)
      this.peer.state.set({
        paragraphIndex: target,
        paragraphText: unitTextOf(run.units, target),
        activeFragmentId: null,
        activeFragmentText: null,
        activeSpeakerId: null,
        activeSpeakerName: null,
        activeEmotionTag: null,
        activeDegradedReason: null,
      })
      this.peer.schedulePositionSave()
      this.peer.playFragments(run)
      return
    }
    // 跳走之后没人再听的那一发要停在上游（`ADR-0082`）：只掐当前段那一发，同章预取仍归整趟 run。
    run.prefetch.cancelCurrentSegment()
    run.playSeq += 1
    this.peer.state.set({ paragraphIndex: target, paragraphText: unitTextOf(run.units, target) })
    this.peer.schedulePositionSave()
    void this.peer.playCurrent(run)
  }

  /** 起播章选择面的落点：换到指定章并从首段起播；选中当前章时回到本章首段。 */
  async jumpToChapter(index: number): Promise<void> {
    const run = this.peer.currentRun()
    const st = this.peer.state.get()
    if (run === null || !st.active || run.chapters.length === 0) return
    const target = clampIndex(index, run.chapters.length - 1)
    // 明确选页时先拒绝扫描页，不清除现有声音、定时器或存档。
    if (run.chapters[target]?.pdfHasText === false) throw new TtsPlayerError('TTS_PDF_NO_TEXT')
    if (target === st.chapterIndex) {
      this.seekParagraph(0)
      return
    }
    await this.moveChapter(run, target, 'manual', 'first')
  }

  /** 前后跳一章（越界什么都不做）；载入失败按手动导航上抛 `TTS_CHAPTER_LOAD`。 */
  async skipChapter(delta: 1 | -1): Promise<void> {
    const run = this.peer.currentRun()
    if (run === null || !this.peer.state.get().active) return
    const target = adjacentChapter(run, this.peer.state.get().chapterIndex, delta)
    await this.moveChapter(run, target, 'manual', 'first')
  }

  /** 段播完（出声层的 ended / onend）→ 下一段；章尾按定时与下一章是否可载收口。 */
  advance(run: PlayerRun): void {
    const st = this.peer.state.get()
    if (st.paragraphIndex + 1 < st.paragraphCount) {
      const next = st.paragraphIndex + 1
      this.peer.state.set({ paragraphIndex: next, paragraphText: unitTextOf(run.units, next) })
      this.peer.schedulePositionSave()
      void this.peer.playCurrent(run)
      return
    }
    void this.finishChapter(run)
  }

  /** 章播完 → 下一章；空章没有「播完」事件，自动推进时连续跨过直到可读章或书末。 */
  async finishChapter(run: PlayerRun): Promise<void> {
    if (run.timer?.kind === 'chapter') {
      this.peer.clearRunTimer(run)
      this.peer.pauseListening()
      return
    }
    let target = adjacentChapter(run, this.peer.state.get().chapterIndex, 1)
    while (target < run.chapters.length) {
      const loadBefore = run.loadSeq
      const outcome = await this.moveChapter(run, target, 'auto', 'first')
      if (outcome !== 'moved') {
        if (outcome !== 'superseded' && this.peer.currentRun() === run && run.loadSeq === loadBefore + 1) {
          this.peer.pauseListening()
        }
        return
      }
      if (this.peer.state.get().paragraphCount > 0) return
      target = adjacentChapter(run, this.peer.state.get().chapterIndex, 1)
    }
    if (this.peer.currentRun() === run) this.peer.pauseListening()
  }

  /** 单段失败：连败计数，未到线跳过继续，到线暂停并公布停因（`halt`）——阈值判据只此一处。 */
  segmentFailed(run: PlayerRun): void {
    const st = this.peer.state.get()
    const consecutive = st.consecutiveFailures + 1
    const stopped = consecutive >= TTS_MAX_CONSECUTIVE_FAILURES
    // 先抬 playSeq 再收口（与暂停、换章同一手法）。
    run.playSeq += 1
    this.peer.platform.branches.pauseAll()
    this.peer.state.set({
      consecutiveFailures: consecutive,
      playing: false,
      loading: false,
      ...(stopped ? { halt: { reason: 'consecutive-failures' as const, failures: consecutive } } : {}),
    })
    if (stopped) {
      this.peer.pauseListening()
      return
    }
    if (run.planState.fragments !== null) {
      // 单片失败只剪这一片：停图后从下一片续排；没有下一片就把本章收口（不退回 T0 念整段）。
      this.peer.branchOf(st.mode).fragments?.stop()
      const next = run.fragmentIndex + 1
      if (next < run.planState.fragments.length) {
        run.fragmentIndex = next
        this.peer.playFragments(run)
      } else {
        void this.finishChapter(run)
      }
      return
    }
    this.advance(run)
  }

  private async moveChapter(
    run: PlayerRun,
    target: number,
    cause: 'auto' | 'manual',
    paragraph: 'first' | 'last',
  ): Promise<MoveOutcome> {
    const peer = this.peer
    if (target < 0 || target >= run.chapters.length) return 'out-of-range'
    // 手跳章 = 用户主动离开「本章」：本章定时随之作废（自动推到章尾才是它该响的时刻）
    if (cause === 'manual' && run.timer?.kind === 'chapter') peer.clearRunTimer(run)
    const loadToken = ++run.loadSeq
    run.playSeq += 1
    // 换章决定落下，在途的计划请求当场作废（正文拉取窗口里也不能让旧章的回包落进片单）。
    run.planState.planSeq += 1
    const resumeToken = run.playSeq
    // 换章决定落下，在途合成（本章预取）当场掐掉；目标正好是已在预取的下一章时先保住它，等正文对上再交接。
    const keepNext = run.prefetch.nextChapter !== null && run.prefetch.nextChapter.chapterIndex === target
    run.prefetch.cancelInFlight({ keepNextChapter: keepNext })
    // 分片模式：旧图的节点 / 在途合成当场作废（换章不该让上一章的片继续响）。
    if (run.planState.fragments !== null) peer.branchOf(peer.state.get().mode).fragments?.stop()
    // 旧声音让不让位归分支：直出型当场撤队，字节型载入期间继续放（用户不会在等待里听见静音）。
    peer.branchOf(peer.state.get().mode).yieldForLoad()
    peer.setChapterLoading(true)
    peer.state.set({ loading: true, playing: false })
    try {
      const units = await peer.platform.fetchUnits(run.sourceId, run.bookKey, target)
      if (peer.currentRun() !== run || loadToken !== run.loadSeq) return 'superseded'
      let plan: TtsChapterPlan | null = null
      if (units.length > 0) {
        for (;;) {
          const request = this.planner.beginRequest(run, target)
          plan = await this.planner.loadChapterPlan(run.sourceId, run.bookKey, target, request.engineId, request.voice)
          if (peer.currentRun() !== run || loadToken !== run.loadSeq) return 'superseded'
          if (this.planner.status(request, { chapterInFlight: true }) === 'ready') break
          // 载入在途里切了引擎 / 旁白（或更新的一发计划请求已发出）：旧回包丢弃，按最新参数再问一次。
        }
      }
      if (peer.currentRun() !== run || loadToken !== run.loadSeq) return 'superseded'
      const fragments = playableFragmentsOf(plan)
      const candidate = run.prefetch.nextChapter
      run.prefetch.nextChapter = null
      const paramsKey = peer.paramsKeyOf(peer.state.get())
      const canHandover =
        candidate !== null &&
        candidate.chapterIndex === target &&
        candidate.paramsKey === paramsKey &&
        !candidate.abort.signal.aborted &&
        candidate.units !== null &&
        sameUnits(candidate.units, units)
      const index = paragraph === 'last' && units.length > 0 ? units.length - 1 : 0
      const mode = peer.state.get().mode
      if (canHandover) {
        // 交接（取消位 / 回执 / 在途槽 / 预载槽）全归预取控制器一处收口。
        run.prefetch.handover(candidate, index, paramsKey, mode)
        run.units = units
        run.retried.clear()
      } else {
        candidate?.abort.abort()
        run.units = units
        run.retried.clear()
        run.prefetch.resetForChapter(mode)
      }
      run.planState.plan = plan
      run.planState.fragments = fragments
      run.planState.directorRecheck = plan?.directorPending === true
      run.planState.nextPlanPrefetched = null
      // 片号在新章从 0 重排：旧的降级账必须清掉，否则同号的另一片会继承黄标。
      run.degradedByFragment.clear()
      run.fragmentIndex = fragments === null ? 0 : fragmentIndexAtParagraph(fragments, index)
      run.fragmentPaused = false
      if (fragments !== null) {
        // 分片模式的回执按片号另存；上一章 / 下一章交过来的逐段回执照旧不用（负键不会撞）。
        run.prefetch.receipts.clear()
        run.prefetch.inFlight.clear()
      }
      // 逐段失败留痕随章归零，连败计数不动：死引擎必须跨章累计到阈值才暂停，否则会空走到书末。
      peer.setChapterLoading(false)
      peer.state.set({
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
      peer.schedulePositionSave()
      // 载入期间用户按了暂停 / 跳段（playSeq 被抬过）就不再自动起播——新章停在段首等 resume。
      const stillCurrent = peer.currentRun() === run && run.playSeq === resumeToken
      if (units.length > 0) {
        if (stillCurrent) {
          if (run.planState.fragments !== null) peer.playFragments(run)
          else await peer.playCurrent(run)
        }
        return 'moved'
      }
      // 空章没有「播完」事件，自动推进会连续跨过；但载入期间被暂停 / 跳段就必须停住。
      return stillCurrent ? 'moved' : 'superseded'
    } catch {
      // 在途那一发已被更新的导航作废就别翻掉新章的 loading，也别把陈旧失败当成「自动推进到头」。
      if (peer.currentRun() !== run || loadToken !== run.loadSeq) return 'superseded'
      run.prefetch.cancelNextChapter()
      // 旧音频必须当场闭嘴：`playSeq` 已抬，旧槽事件全部作废；直出型已在入口让位过。
      peer.branchOf(peer.state.get().mode).pause()
      peer.setChapterLoading(false)
      peer.state.set({ loading: false, playing: false })
      // 手动导航的失败交回调用方（界面翻人话）；自动推进由 finishChapter 收口成暂停。
      if (cause === 'manual') throw new TtsPlayerError('TTS_CHAPTER_LOAD')
      return 'failed'
    }
  }
}
