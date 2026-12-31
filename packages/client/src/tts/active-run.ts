import type { ChapterEntry, TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { Store } from '../app/store.js'
import { ChapterPlanState } from './chapter-plan-state.js'
import type { PrefetchController } from './listen-prefetch.js'
import type { BranchMode } from './output-contract.js'
import { modeOf } from './listen-session-types.js'
import type { ListenPlatform, TimerState, TtsPlayerState, TtsProgressState } from './listen-session-types.js'
import { branchOf, fragmentIndexAtParagraph } from './listen-session-utils.js'

/** 一次听书会话的内部协作面：常驻会话把共享的读写口交给私有协作者，不对外暴露。 */
export interface ListenRuntime {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  readonly progress: Store<TtsProgressState>
  currentRun(): ActiveRun | null
  generation(): number
  schedulePositionSave(): void
  cancelParamsRestart(): void
  synthesisParamsChanged(deferred?: boolean): void
  pauseListening(): void
  playFragments(run: ActiveRun): void
  playCurrent(run: ActiveRun): Promise<void>
  pendingVoiceSave(bookKey: string, engineId: string): Promise<void> | undefined
  setListenVoice(voice: string | null, opts?: { deferPlanRefresh?: boolean }): boolean
  refreshPlan(restartOnNull: boolean): Promise<void>
}

export interface ActiveRunInit {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  readonly sourceId: string
  readonly bookKey: string
  readonly title: string
  readonly chapters: readonly ChapterEntry[]
  readonly units: string[]
  readonly prefetch: PrefetchController
  readonly plan: TtsChapterPlan | null
  readonly fragments: readonly TtsPlanFragment[] | null
  readonly paragraphIndex: number
  readonly rate: number
}

/**
 * 一次听书运行的独占现场：正文 / 目录 / 计划 / 预取归属之外，唯一管理播放与载入代际、
 * 片段现场、定时与切章 / 切引擎清理。协作者只经它改这些可变格，不再各自直写散字段。
 */
export class ActiveRun {
  readonly sourceId: string
  readonly bookKey: string
  readonly title: string
  readonly chapters: readonly ChapterEntry[]
  readonly prefetch: PrefetchController
  readonly planState = new ChapterPlanState()
  private readonly platform: ListenPlatform
  private readonly state: Store<TtsPlayerState>
  private unitsValue: string[]
  private readonly retried = new Set<number>()
  private fragmentIndexValue: number
  private readonly degradedByFragment = new Map<number, string>()
  private fragmentPausedValue = false
  private fragmentRateBaseValue: number
  private loadSeqValue = 0
  private playSeqValue = 0
  private synthTokenValue: number | null = null
  private timerState: TimerState | null = null
  private chapterLoadingValue = false
  private currentValue = false

  constructor(init: ActiveRunInit) {
    this.platform = init.platform
    this.state = init.state
    this.sourceId = init.sourceId
    this.bookKey = init.bookKey
    this.title = init.title
    this.chapters = init.chapters
    this.unitsValue = init.units
    this.prefetch = init.prefetch
    this.fragmentRateBaseValue = init.rate
    this.adoptPlan(init.plan, init.fragments)
    this.fragmentIndexValue =
      init.fragments === null ? 0 : fragmentIndexAtParagraph(init.fragments, init.paragraphIndex)
  }

  get units(): readonly string[] {
    return this.unitsValue
  }

  get fragmentIndex(): number {
    return this.fragmentIndexValue
  }

  get fragmentRateBase(): number {
    return this.fragmentRateBaseValue
  }

  get loadSeq(): number {
    return this.loadSeqValue
  }

  get playToken(): number {
    return this.playSeqValue
  }

  activate(): void {
    this.currentValue = true
  }

  deactivate(): void {
    this.currentValue = false
  }

  isCurrent(): boolean {
    return this.currentValue
  }

  isChapterLoading(): boolean {
    return this.chapterLoadingValue
  }

  setChapterLoading(loading: boolean): void {
    this.chapterLoadingValue = loading
  }

  beginPlay(): number {
    this.playSeqValue += 1
    return this.playSeqValue
  }

  cancelPlay(): void {
    this.playSeqValue += 1
  }

  isPlayAlive(token: number): boolean {
    return this.currentValue && token === this.playSeqValue
  }

  beginFragments(rate: number): number {
    this.playSeqValue += 1
    this.fragmentPausedValue = false
    this.fragmentRateBaseValue = rate
    return this.playSeqValue
  }

  isFragmentPaused(): boolean {
    return this.fragmentPausedValue
  }

  markFragmentPaused(paused: boolean): void {
    this.fragmentPausedValue = paused
  }

  clearFragmentPaused(): void {
    this.fragmentPausedValue = false
  }

  isSynthInFlight(): boolean {
    return this.synthTokenValue !== null
  }

  markSynth(token: number): void {
    this.synthTokenValue = token
  }

  clearSynth(token: number): void {
    if (this.synthTokenValue === token) this.synthTokenValue = null
  }

  shouldRestart(st: TtsPlayerState, held: boolean): boolean {
    const synthInFlight = this.synthTokenValue !== null && st.loading && !this.chapterLoadingValue
    const fragmentInFlight = this.planState.fragments !== null && st.loading && !this.chapterLoadingValue
    return st.playing || held || synthInFlight || fragmentInFlight
  }

  hasChapterTimer(): boolean {
    return this.timerState?.kind === 'chapter'
  }

  setChapterTimer(): void {
    this.timerState = { kind: 'chapter' }
    this.state.set({ timerEndAt: null, timerChoice: 'chapter' })
  }

  armTimer(choice: number, at: number, onExpire: () => void): boolean {
    this.clearTimer()
    const remaining = at - this.platform.now()
    if (remaining <= 0) return false
    const cancel = this.platform.after(remaining, onExpire)
    this.timerState = { kind: 'at', at, cancel }
    this.state.set({ timerEndAt: at, timerChoice: choice })
    return true
  }

  clearTimer(): void {
    if (this.timerState?.kind === 'at') this.timerState.cancel()
    this.timerState = null
    if (this.currentValue) this.state.set({ timerEndAt: null, timerChoice: null })
  }

  adoptPlan(plan: TtsChapterPlan | null, fragments: readonly TtsPlanFragment[] | null): void {
    this.planState.plan = plan
    this.planState.fragments = fragments
    this.planState.directorRecheck = plan?.directorPending === true
    this.planState.nextPlanPrefetched = null
  }

  selectFragment(index: number): void {
    this.fragmentIndexValue = index
  }

  alignFragment(paragraphIndex: number): void {
    const fragments = this.planState.fragments
    this.fragmentIndexValue = fragments === null ? 0 : fragmentIndexAtParagraph(fragments, paragraphIndex)
  }

  advanceFragment(): boolean {
    const fragments = this.planState.fragments
    if (fragments === null) return false
    const next = this.fragmentIndexValue + 1
    if (next >= fragments.length) return false
    this.fragmentIndexValue = next
    return true
  }

  degradedReasonOf(fragmentIndex: number): string | null {
    return this.degradedByFragment.get(fragmentIndex) ?? null
  }

  markFragmentDegraded(fragmentIndex: number, reason: string): void {
    this.degradedByFragment.set(fragmentIndex, reason)
  }

  clearDegraded(): void {
    this.degradedByFragment.clear()
  }

  wasRetried(index: number): boolean {
    return this.retried.has(index)
  }

  markRetried(index: number): void {
    this.retried.add(index)
  }

  clearRetried(): void {
    this.retried.clear()
  }

  stopFragmentGraph(mode: BranchMode = this.state.get().mode): void {
    branchOf(this.platform, mode).fragments?.stop()
  }

  discardFragments(): void {
    if (this.planState.fragments !== null) this.stopFragmentGraph()
    this.fragmentPausedValue = false
  }

  resetForEngineSwitch(previousMode: BranchMode): void {
    this.stopFragmentGraph(previousMode)
    branchOf(this.platform, previousMode).pause()
    this.fragmentPausedValue = false
    this.planState.clear()
    this.degradedByFragment.clear()
    this.fragmentIndexValue = 0
    this.prefetch.clearCaches(previousMode)
    this.prefetch.cancelInFlight()
  }

  beginChapterMove(targetChapter: number): number {
    this.loadSeqValue += 1
    this.playSeqValue += 1
    this.planState.planSeq += 1
    const keepNext = this.prefetch.nextChapter !== null && this.prefetch.nextChapter.chapterIndex === targetChapter
    this.prefetch.cancelInFlight({ keepNextChapter: keepNext })
    const mode = this.state.get().mode
    if (this.planState.fragments !== null) this.stopFragmentGraph(mode)
    branchOf(this.platform, mode).yieldForLoad()
    this.chapterLoadingValue = true
    return this.playSeqValue
  }

  applyChapter(
    units: string[],
    plan: TtsChapterPlan | null,
    fragments: readonly TtsPlanFragment[] | null,
    paragraphIndex: number,
  ): void {
    this.unitsValue = units
    this.retried.clear()
    this.adoptPlan(plan, fragments)
    this.degradedByFragment.clear()
    this.alignFragment(paragraphIndex)
    this.fragmentPausedValue = false
    if (fragments !== null) {
      this.prefetch.receipts.clear()
      this.prefetch.inFlight.clear()
    }
  }

  retire(): void {
    this.playSeqValue += 1
    this.clearTimer()
    this.prefetch.cancelInFlight()
    if (this.planState.fragments !== null) {
      this.stopFragmentGraph(modeOf(this.state.get().engineId))
    }
    this.currentValue = false
  }
}
