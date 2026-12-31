import type { TtsChapterPlan } from '@dsh-novel/shared/wire.js'
import type { ActiveRun, ListenRuntime } from './active-run.js'
import type { ChapterPlanner } from './chapter-plan-state.js'
import type { MoveOutcome } from './listen-session-types.js'
import { TTS_MAX_CONSECUTIVE_FAILURES, TtsPlayerError, withoutActiveFragment } from './listen-session-types.js'
import {
  branchOf,
  clampIndex,
  paramsKeyOf,
  playableFragmentsOf,
  sameUnits,
  unitTextOf,
} from './listen-session-utils.js'

/** 已知的扫描页没有播放位置。沿方向跳过它们，越界时仍由原来的章首、书尾判据收口。 */
function adjacentChapter(run: ActiveRun, index: number, direction: 1 | -1): number {
  let target = index + direction
  while (run.chapters[target]?.pdfHasText === false) target += direction
  return target
}

/**
 * 章节导航与段间推进：段内滑杆、前后跳章、跨章载入（正文 + 计划 + 预取交接）、章尾收口与段失败径。
 * 会话只暴露命令并转发，不再与播放执行器共改一套散字段。
 */
export class ChapterNavigator {
  private readonly runtime: ListenRuntime
  private readonly planner: ChapterPlanner

  constructor(runtime: ListenRuntime, planner: ChapterPlanner) {
    this.runtime = runtime
    this.planner = planner
  }

  /** 同章内前后跳一段；边界上跨章（空章没有可跳的段，也按跳章处理）。 */
  async skipParagraph(delta: 1 | -1): Promise<void> {
    const run = this.runtime.currentRun()
    const st = this.runtime.state.get()
    if (run === null || !st.active || run.isChapterLoading()) return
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
    const run = this.runtime.currentRun()
    const st = this.runtime.state.get()
    if (run === null || !st.active || run.isChapterLoading() || st.paragraphCount === 0) return
    const target = clampIndex(index, st.paragraphCount - 1)
    if (target === st.paragraphIndex) return
    if (run.planState.fragments !== null) {
      // 分片模式：段落落点换成分片游标，整图从该片重排（旧节点与在途合成一并作废）。
      run.stopFragmentGraph(st.mode)
      run.cancelPlay()
      run.clearFragmentPaused()
      run.alignFragment(target)
      this.runtime.state.set({
        paragraphIndex: target,
        paragraphText: unitTextOf(run.units, target),
        activeFragmentId: null,
        activeFragmentText: null,
        activeSpeakerId: null,
        activeSpeakerName: null,
        activeEmotionTag: null,
        activeDegradedReason: null,
      })
      this.runtime.schedulePositionSave()
      this.runtime.playFragments(run)
      return
    }
    // 跳走之后没人再听的那一发要停在上游（`ADR-0082`）：只掐当前段那一发，同章预取仍归整趟 run。
    run.prefetch.cancelCurrentSegment()
    run.cancelPlay()
    this.runtime.state.set({ paragraphIndex: target, paragraphText: unitTextOf(run.units, target) })
    this.runtime.schedulePositionSave()
    void this.runtime.playCurrent(run)
  }

  /** 起播章选择面的落点：换到指定章并从首段起播；选中当前章时回到本章首段。 */
  async jumpToChapter(index: number): Promise<void> {
    const run = this.runtime.currentRun()
    const st = this.runtime.state.get()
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
    const run = this.runtime.currentRun()
    if (run === null || !this.runtime.state.get().active) return
    const target = adjacentChapter(run, this.runtime.state.get().chapterIndex, delta)
    await this.moveChapter(run, target, 'manual', 'first')
  }

  /** 段播完（出声层的 ended / onend）→ 下一段；章尾按定时与下一章是否可载收口。 */
  advance(run: ActiveRun): void {
    const st = this.runtime.state.get()
    if (st.paragraphIndex + 1 < st.paragraphCount) {
      const next = st.paragraphIndex + 1
      this.runtime.state.set({ paragraphIndex: next, paragraphText: unitTextOf(run.units, next) })
      this.runtime.schedulePositionSave()
      void this.runtime.playCurrent(run)
      return
    }
    void this.finishChapter(run)
  }

  /** 章播完 → 下一章；空章没有「播完」事件，自动推进时连续跨过直到可读章或书末。 */
  async finishChapter(run: ActiveRun): Promise<void> {
    if (run.hasChapterTimer()) {
      run.clearTimer()
      this.runtime.pauseListening()
      return
    }
    let target = adjacentChapter(run, this.runtime.state.get().chapterIndex, 1)
    while (target < run.chapters.length) {
      const loadBefore = run.loadSeq
      const outcome = await this.moveChapter(run, target, 'auto', 'first')
      if (outcome !== 'moved') {
        if (outcome !== 'superseded' && run.isCurrent() && run.loadSeq === loadBefore + 1) {
          this.runtime.pauseListening()
        }
        return
      }
      if (this.runtime.state.get().paragraphCount > 0) return
      target = adjacentChapter(run, this.runtime.state.get().chapterIndex, 1)
    }
    if (run.isCurrent()) this.runtime.pauseListening()
  }

  /** 单段失败：连败计数，未到线跳过继续，到线暂停并公布停因（`halt`）——阈值判据只此一处。 */
  segmentFailed(run: ActiveRun): void {
    const st = this.runtime.state.get()
    const consecutive = st.consecutiveFailures + 1
    const stopped = consecutive >= TTS_MAX_CONSECUTIVE_FAILURES
    // 先抬 playSeq 再收口（与暂停、换章同一手法）。
    run.cancelPlay()
    this.runtime.platform.branches.pauseAll()
    this.runtime.state.set({
      consecutiveFailures: consecutive,
      playing: false,
      loading: false,
      ...(stopped ? { halt: { reason: 'consecutive-failures' as const, failures: consecutive } } : {}),
    })
    if (stopped) {
      this.runtime.pauseListening()
      return
    }
    if (run.planState.fragments !== null) {
      // 单片失败只剪这一片：停图后从下一片续排；没有下一片就把本章收口（不退回 T0 念整段）。
      run.stopFragmentGraph(st.mode)
      if (run.advanceFragment()) {
        this.runtime.playFragments(run)
      } else {
        void this.finishChapter(run)
      }
      return
    }
    this.advance(run)
  }

  private async moveChapter(
    run: ActiveRun,
    target: number,
    cause: 'auto' | 'manual',
    paragraph: 'first' | 'last',
  ): Promise<MoveOutcome> {
    const runtime = this.runtime
    if (target < 0 || target >= run.chapters.length) return 'out-of-range'
    // 手跳章 = 用户主动离开「本章」：本章定时随之作废（自动推到章尾才是它该响的时刻）
    if (cause === 'manual' && run.hasChapterTimer()) run.clearTimer()
    const resumeToken = run.beginChapterMove(target)
    const loadToken = run.loadSeq
    runtime.state.set({ loading: true, playing: false })
    try {
      const units = await runtime.platform.fetchUnits(run.sourceId, run.bookKey, target)
      if (!run.isCurrent() || loadToken !== run.loadSeq) return 'superseded'
      let plan: TtsChapterPlan | null = null
      if (units.length > 0) {
        for (;;) {
          const request = this.planner.beginRequest(run, target)
          plan = await this.planner.loadChapterPlan(run.sourceId, run.bookKey, target, request.engineId, request.voice)
          if (!run.isCurrent() || loadToken !== run.loadSeq) return 'superseded'
          if (this.planner.status(request, { chapterInFlight: true }) === 'ready') break
          // 载入在途里切了引擎 / 旁白（或更新的一发计划请求已发出）：旧回包丢弃，按最新参数再问一次。
        }
      }
      if (!run.isCurrent() || loadToken !== run.loadSeq) return 'superseded'
      const fragments = playableFragmentsOf(plan)
      const candidate = run.prefetch.nextChapter
      run.prefetch.nextChapter = null
      const paramsKey = paramsKeyOf(runtime.state.get())
      const canHandover =
        candidate !== null &&
        candidate.chapterIndex === target &&
        candidate.paramsKey === paramsKey &&
        !candidate.abort.signal.aborted &&
        candidate.units !== null &&
        sameUnits(candidate.units, units)
      const index = paragraph === 'last' && units.length > 0 ? units.length - 1 : 0
      const mode = runtime.state.get().mode
      if (canHandover) {
        // 交接（取消位 / 回执 / 在途槽 / 预载槽）全归预取控制器一处收口。
        run.prefetch.handover(candidate, index, paramsKey, mode)
      } else {
        candidate?.abort.abort()
        run.prefetch.resetForChapter(mode)
      }
      run.applyChapter(units, plan, fragments, index)
      // 逐段失败留痕随章归零，连败计数不动：死引擎必须跨章累计到阈值才暂停，否则会空走到书末。
      run.setChapterLoading(false)
      runtime.state.set({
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
      runtime.schedulePositionSave()
      // 载入期间用户按了暂停 / 跳段（playSeq 被抬过）就不再自动起播——新章停在段首等 resume。
      const stillCurrent = run.isPlayAlive(resumeToken)
      if (units.length > 0) {
        if (stillCurrent) {
          if (run.planState.fragments !== null) runtime.playFragments(run)
          else await runtime.playCurrent(run)
        }
        return 'moved'
      }
      // 空章没有「播完」事件，自动推进会连续跨过；但载入期间被暂停 / 跳段就必须停住。
      return stillCurrent ? 'moved' : 'superseded'
    } catch {
      // 在途那一发已被更新的导航作废就别翻掉新章的 loading，也别把陈旧失败当成「自动推进到头」。
      if (!run.isCurrent() || loadToken !== run.loadSeq) return 'superseded'
      run.prefetch.cancelNextChapter()
      // 旧音频必须当场闭嘴：`playSeq` 已抬，旧槽事件全部作废；直出型已在入口让位过。
      branchOf(runtime.platform, runtime.state.get().mode).pause()
      run.setChapterLoading(false)
      runtime.state.set({ loading: false, playing: false })
      // 手动导航的失败交回调用方（界面翻人话）；自动推进由 finishChapter 收口成暂停。
      if (cause === 'manual') throw new TtsPlayerError('TTS_CHAPTER_LOAD')
      return 'failed'
    }
  }
}
