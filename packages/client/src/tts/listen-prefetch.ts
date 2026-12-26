import type { Store } from '../app/store.js'
import type { SynthesisRequest, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { BranchMode, PlaybackBranch } from './output-contract.js'
import { raceAbort } from './listen-session-utils.js'
import {
  PREFETCH_CONCURRENCY,
  PREFETCH_LAST_PARAGRAPHS,
  PREFETCH_MAX_AHEAD,
  PREFETCH_MIN_AHEAD,
  PREFETCH_MIN_CHARS,
  modeOf,
} from './listen-session-types.js'
import type {
  InFlightReceipt,
  ListenPlatform,
  NextChapterPrefetch,
  PlayerRun,
  ReceiptEntry,
  ReceiptKey,
  TtsPlayerState,
} from './listen-session-types.js'

/** 预取控制器需要从会话借到的读数与动作（会话构造时交一次，不每次调用拼包）。 */
export interface PrefetchSession {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  currentRun(): PlayerRun | null
  isChapterLoading(): boolean
  branchOf(mode: BranchMode): PlaybackBranch
  paramsKeyOf(st: TtsPlayerState): string
  synthesisRequest(text: string, fragment?: TtsPlanFragment, state?: TtsPlayerState): SynthesisRequest
}

/**
 * 一次听书运行的预取现场与句柄：回执缓存、在途槽、下一章预取交接、取消位都归它。
 * 判据（同章自适应窗口 / 下一章交接 / 预载槽）只住这里；会话不再散着拿 `PlayerRun` 的六格手改。
 */
export class PrefetchController {
  /** 回执缓存（含分片 `fragment:<i>` 负键）。 */
  receipts = new Map<ReceiptKey, ReceiptEntry>()
  /** 在途合成收编槽。 */
  inFlight = new Map<ReceiptKey, InFlightReceipt>()
  /** 已发起过预取的段号（防重发）。 */
  prefetched = new Set<number>()
  /** 预取失败时的所在段号：停在同段期间不死循环重试，推进后才允许补一次。 */
  prefetchFailedAt = new Map<number, number>()
  /** 下一章开头 N 段的预热现场（跨入目标章时整份交接）。 */
  nextChapter: NextChapterPrefetch | null = null
  /** 本趟在途请求共用的取消位：作废时整只换掉。 */
  abort = new AbortController()
  /** 当前段自己的取消位：跳段 / 章内滑杆只作废没人再听的那一发。 */
  segAbort = new AbortController()
  private readonly session: PrefetchSession

  constructor(session: PrefetchSession) {
    this.session = session
  }

  /** 章内回跳会重排播放图，但片号对应的合成回执仍可跨图复用。 */
  hasFragment(index: number): boolean {
    const key = `fragment:${index}` as const
    return this.receipts.has(key) || this.inFlight.has(key)
  }

  /**
   * 取一段的回执（主播放径与预取共用）：同参在途请求复用同一发，各等待方只绑自己的取消位（`ADR-0082`）。
   * `rateAnchor` 只给分片图的主捷径：合成锚定活图的倍率基准（`run.fragmentRateBase`），
   * 防抖窗内改了语速、重启尚未落地时，新片仍按旧基准合成，由图的相对倍率一次性补到目标档（避免双层相乘）。
   */
  async receiptFor(
    _run: PlayerRun,
    index: ReceiptKey,
    text: string,
    signal: AbortSignal,
    scope: 'run' | 'segment',
    stillValid: () => boolean = () => true,
    fragment?: TtsPlanFragment,
    rateAnchor?: number,
  ): Promise<ReceiptEntry> {
    const live = this.session.state.get()
    const st =
      rateAnchor !== undefined && rateAnchor > 0 && live.rate !== rateAnchor ? { ...live, rate: rateAnchor } : live
    const paramsKey = this.session.paramsKeyOf(st)
    const cached = this.receipts.get(index)
    if (cached !== undefined && cached.paramsKey === paramsKey) return cached
    const existing = this.inFlight.get(index)
    if (existing !== undefined && existing.paramsKey === paramsKey && !existing.signal.aborted) {
      const joined = await (existing.signal === signal ? existing.promise : raceAbort(existing.promise, signal))
      if (stillValid()) this.receipts.set(index, joined)
      return joined
    }
    const inFlightEntry: InFlightReceipt = {
      paramsKey,
      scope,
      signal,
      promise: Promise.resolve({ paramsKey, key: '', playbackRate: 1 }),
    }
    const promise = this.session.platform
      .synthesize(this.session.synthesisRequest(text, fragment, st), { signal })
      .then(
        (receipt) => {
          if (this.inFlight.get(index) === inFlightEntry) this.inFlight.delete(index)
          const entry: ReceiptEntry = {
            paramsKey,
            key: receipt.key,
            playbackRate: receipt.playbackRate,
            ...(receipt.degraded === undefined ? {} : { degraded: receipt.degraded }),
          }
          // 预取 fire-and-forget：请求在途时可能已跳章，旧章段号不能写进新章 receipts。
          if (stillValid()) this.receipts.set(index, entry)
          return entry
        },
        (err: unknown) => {
          if (this.inFlight.get(index) === inFlightEntry) this.inFlight.delete(index)
          throw err instanceof Error ? err : new Error(String(err))
        },
      )
    inFlightEntry.promise = promise
    void promise.catch(() => undefined)
    this.inFlight.set(index, inFlightEntry)
    return promise
  }

  /** 作废本趟在途合成并换新取消位（停止 / 复位 / 换参数 / 换章）。暂停不在其列。 */
  cancelInFlight(opts?: { keepNextChapter?: boolean }): void {
    this.abort.abort()
    this.abort = new AbortController()
    this.segAbort.abort()
    this.segAbort = new AbortController()
    this.inFlight.clear()
    if (opts?.keepNextChapter !== true) this.cancelNextChapter()
  }

  cancelNextChapter(): void {
    if (this.nextChapter === null) return
    this.nextChapter.abort.abort()
    this.nextChapter = null
  }

  /** 作废当前段那一发（跳段 / 章内滑杆）：同章预取不能连坐。 */
  cancelCurrentSegment(): void {
    this.segAbort.abort()
    this.segAbort = new AbortController()
    for (const [index, entry] of this.inFlight) {
      if (entry.scope === 'segment' || entry.signal.aborted) this.inFlight.delete(index)
    }
  }

  /** 旧回执与预载一并作废：四个容器同进同出，漏一个就会按旧参数重放。 */
  clearCaches(mode: BranchMode): void {
    this.receipts.clear()
    this.prefetched.clear()
    this.prefetchFailedAt.clear()
    this.session.branchOf(mode).dropPreload()
  }

  /** 换章：把目标章的正文 / 回执 / 在途槽从预取现场接手过来（单元一致时）。 */
  handover(candidate: NextChapterPrefetch, index: number, paramsKey: string, mode: BranchMode): void {
    candidate.handedOver = true
    this.abort = candidate.abort
    this.receipts = candidate.receipts
    this.inFlight = candidate.inFlight
    this.prefetched = candidate.prefetched
    this.prefetchFailedAt = new Map()
    const kept = this.receipts.get(index)
    // 若章末已把目标段挂进预载槽就留着直接换槽；目标不是已就绪那一段时才作废预载槽。
    if (kept === undefined || kept.paramsKey !== paramsKey) {
      this.session.branchOf(mode).dropPreload()
    }
  }

  /** 未交接：清掉本趟缓存与章节交接槽，作废预载记录。 */
  resetForChapter(mode: BranchMode): void {
    this.receipts.clear()
    this.inFlight.clear()
    this.prefetched.clear()
    this.prefetchFailedAt.clear()
    this.session.branchOf(mode).dropPreload()
  }

  around(run: PlayerRun): void {
    // 分片模式的低水位合成由图自己管（并发 2 / 15s 缓冲），会话不再叠一层逐段预取。
    if (run.planState.fragments !== null) return
    this.syncNextAudioPreload(run)
    this.pump(run)
    const st = this.session.state.get()
    if (st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS) {
      this.prefetchNextChapter(run)
    }
  }

  /** 分片模式进入章尾窗口时 fire-and-forget 预热下一章计划（含服务端后台导演），换章即刻命中成品。 */
  nextChapterPlan(run: PlayerRun): void {
    const fragments = run.planState.fragments
    if (fragments === null || this.session.platform.fetchPlan === undefined) return
    if (this.session.platform.defaults().prefetchParagraphs <= 0) return
    const st = this.session.state.get()
    if (this.session.platform.engineTierOf?.(st.engineId) === 'T0') return
    if (this.session.branchOf(modeOf(st.engineId)).fragments === undefined) return
    const nextChapter = st.chapterIndex + 1
    if (nextChapter >= run.chapters.length || run.planState.nextPlanPrefetched === nextChapter) return
    const nearParagraphTail = st.paragraphCount > 0 && st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS
    const nearFragmentTail = run.fragmentIndex >= Math.max(0, fragments.length - 6)
    if (!nearParagraphTail && !nearFragmentTail) return
    run.planState.nextPlanPrefetched = nextChapter
    void this.session.platform
      .fetchPlan({
        sourceId: run.sourceId,
        bookKey: run.bookKey,
        chapterIndex: nextChapter,
        engineId: st.engineId,
        voice: st.voice,
      })
      .catch(() => undefined)
  }

  /** 预取在途守卫：run 换了、loadSeq 作废了、章挪了、参数变了，在途结果一律丢弃。 */
  stillHereGuard(run: PlayerRun, paramsKey: string): () => boolean {
    const token = run.loadSeq
    const chapter = this.session.state.get().chapterIndex
    return (): boolean =>
      this.session.currentRun() === run &&
      run.loadSeq === token &&
      this.session.state.get().chapterIndex === chapter &&
      this.session.paramsKeyOf(this.session.state.get()) === paramsKey
  }

  /** 把「紧邻下一段」（同章下段，或章末时的下章首段）的已就绪回执挂入出声预载槽。 */
  private syncNextAudioPreload(run: PlayerRun): void {
    // 本段还在等回执换槽或章正文载入中时不碰预载槽，避免把即将启用的待播槽顶掉。
    if (run.synthToken !== null || this.session.isChapterLoading()) return
    const st = this.session.state.get()
    if (st.paragraphCount === 0) return
    const branch = this.session.branchOf(st.mode)
    if (!branch.capabilities.prefetch) return
    const paramsKey = this.session.paramsKeyOf(st)
    if (st.paragraphIndex + 1 < st.paragraphCount) {
      const next = this.receipts.get(st.paragraphIndex + 1)
      if (next !== undefined && next.paramsKey === paramsKey) branch.preload(next.key)
      return
    }
    const nextCh = this.nextChapter
    if (
      nextCh !== null &&
      nextCh.chapterIndex === st.chapterIndex + 1 &&
      nextCh.paramsKey === paramsKey &&
      !nextCh.abort.signal.aborted
    ) {
      const first = nextCh.receipts.get(0)
      if (first !== undefined && first.paramsKey === paramsKey) branch.preload(first.key)
    }
  }

  private activePrefetchCount(): number {
    let active = 0
    for (const entry of this.inFlight.values()) {
      if (entry.scope === 'run' && !entry.signal.aborted) active += 1
    }
    return active
  }

  /** 按升序填满同章预取并发槽：常规段看后 2 段，短句对话延至最多 4 段且受并发上限节制。 */
  private pump(run: PlayerRun): void {
    if (run.planState.fragments !== null) return
    const st = this.session.state.get()
    const branch = this.session.branchOf(st.mode)
    // 分支没有预取面：在途的预取链到此为止（直出不出字节，合成请求会拿浏览器引擎 id 打空）。
    if (!branch.capabilities.prefetch) return
    const paramsKey = this.session.paramsKeyOf(st)
    for (const index of prefetchTargets(run.units, st.paragraphIndex)) {
      if (this.activePrefetchCount() >= PREFETCH_CONCURRENCY) break
      const cached = this.receipts.get(index)
      if (cached !== undefined && cached.paramsKey === paramsKey) continue
      const existing = this.inFlight.get(index)
      if (existing !== undefined && existing.paramsKey === paramsKey && !existing.signal.aborted) {
        if (!this.prefetched.has(index)) {
          this.prefetched.add(index)
          this.watchPrefetch(run, index, existing.promise, this.stillHereGuard(run, paramsKey))
        }
        continue
      }
      if (this.prefetched.has(index)) continue
      if (this.prefetchFailedAt.get(index) === st.paragraphIndex) continue
      const text = run.units[index]
      if (text === undefined) continue
      this.startPrefetchParagraph(run, index, text, paramsKey)
    }
  }

  private startPrefetchParagraph(run: PlayerRun, index: number, text: string, paramsKey: string): void {
    this.prefetched.add(index)
    const stillHere = this.stillHereGuard(run, paramsKey)
    const signal = this.abort.signal
    const promise = this.receiptFor(run, index, text, signal, 'run', stillHere)
    this.watchPrefetch(run, index, promise, stillHere)
  }

  private watchPrefetch(run: PlayerRun, index: number, promise: Promise<ReceiptEntry>, stillHere: () => boolean): void {
    void promise
      .then(
        () => {
          if (!stillHere() || !this.session.branchOf(this.session.state.get().mode).capabilities.prefetch) return
          this.prefetchFailedAt.delete(index)
          this.syncNextAudioPreload(run)
        },
        () => {
          if (!stillHere()) return
          this.prefetched.delete(index)
          this.prefetchFailedAt.set(index, this.session.state.get().paragraphIndex)
        },
      )
      .finally(() => {
        if (!stillHere() || !this.session.branchOf(this.session.state.get().mode).capabilities.prefetch) return
        this.pump(run)
      })
      .catch(() => undefined)
  }

  /** 下一章开头 N 段：持独立取消位，跨入该章时把正文、已就绪回执与在途合成原样交接给新章。 */
  private prefetchNextChapter(run: PlayerRun): void {
    // 分片模式的下一章预热归后续章节；播放层只保证本章低水位排期。
    if (run.planState.fragments !== null) return
    const st = this.session.state.get()
    if (!this.session.branchOf(st.mode).capabilities.prefetch) return
    const count = this.session.platform.defaults().prefetchParagraphs
    // 0 = 不预取下一章：已经发起的那一份也要当场作废，配置改成 0 不该等下一次换章才生效。
    if (count <= 0) {
      this.cancelNextChapter()
      return
    }
    const target = st.chapterIndex + 1
    if (target >= run.chapters.length) return
    const paramsKey = this.session.paramsKeyOf(st)
    const active = this.nextChapter
    // 旧档发出的预取按那一发走完（调小非 0 档不追回），档位在出发时读到什么就按什么。
    if (
      active !== null &&
      active.chapterIndex === target &&
      active.paramsKey === paramsKey &&
      !active.abort.signal.aborted
    ) {
      return
    }
    this.cancelNextChapter()
    const nextCh: NextChapterPrefetch = {
      chapterIndex: target,
      paramsKey,
      abort: new AbortController(),
      units: null,
      receipts: new Map(),
      inFlight: new Map(),
      prefetched: new Set(),
      handedOver: false,
    }
    this.nextChapter = nextCh
    // 交接位由 `moveChapter` 在异步边界外置位：用函数读，避免 TS 按首次守卫把 `handedOver` 窄化成恒假。
    const isHandedOver = (): boolean => nextCh.handedOver
    const stillOwning = (): boolean =>
      this.session.currentRun() === run &&
      this.nextChapter === nextCh &&
      !isHandedOver() &&
      this.session.state.get().chapterIndex === target - 1 &&
      this.session.paramsKeyOf(this.session.state.get()) === paramsKey &&
      !nextCh.abort.signal.aborted &&
      this.session.branchOf(this.session.state.get().mode).capabilities.prefetch
    const stillHandedOver = (): boolean =>
      this.session.currentRun() === run &&
      isHandedOver() &&
      this.session.state.get().chapterIndex === target &&
      this.session.paramsKeyOf(this.session.state.get()) === paramsKey &&
      !nextCh.abort.signal.aborted &&
      this.session.branchOf(this.session.state.get().mode).capabilities.prefetch
    const stillLive = (): boolean => stillOwning() || stillHandedOver()
    void (async (): Promise<void> => {
      let units: string[]
      try {
        units = await this.session.platform.fetchUnits(run.sourceId, run.bookKey, target)
      } catch {
        if (this.nextChapter === nextCh) this.nextChapter = null
        return
      }
      if (!stillOwning()) {
        if (this.nextChapter === nextCh) this.nextChapter = null
        return
      }
      nextCh.units = units
      for (const [i, text] of units.slice(0, count).entries()) {
        if (isHandedOver() || !stillOwning()) return
        const signal = nextCh.abort.signal
        nextCh.prefetched.add(i)
        const inFlightEntry: InFlightReceipt = {
          paramsKey,
          scope: 'run',
          signal,
          promise: Promise.resolve({ paramsKey, key: '', playbackRate: 1 }),
        }
        const promise = this.session.platform.synthesize(this.session.synthesisRequest(text), { signal }).then(
          (receipt) => {
            if (nextCh.inFlight.get(i) === inFlightEntry) nextCh.inFlight.delete(i)
            const entry: ReceiptEntry = {
              paramsKey,
              key: receipt.key,
              playbackRate: receipt.playbackRate,
              ...(receipt.degraded === undefined ? {} : { degraded: receipt.degraded }),
            }
            if (stillLive()) {
              nextCh.receipts.set(i, entry)
              this.syncNextAudioPreload(run)
            }
            return entry
          },
          (err: unknown) => {
            if (nextCh.inFlight.get(i) === inFlightEntry) nextCh.inFlight.delete(i)
            if (stillLive()) {
              nextCh.prefetched.delete(i)
              if (isHandedOver()) this.prefetchFailedAt.set(i, this.session.state.get().paragraphIndex)
            }
            throw err instanceof Error ? err : new Error(String(err))
          },
        )
        inFlightEntry.promise = promise
        void promise.catch(() => undefined)
        nextCh.inFlight.set(i, inFlightEntry)
        await promise.catch(() => undefined)
        if (isHandedOver()) {
          // 跨入目标章后退出整章 N 段串行暖缓存，把后续按同章窗口节制预取交回 pump。
          if (stillHandedOver()) {
            this.syncNextAudioPreload(run)
            this.pump(run)
          }
          return
        }
      }
    })().catch(() => undefined)
  }
}

function prefetchTargets(units: readonly string[], currentIndex: number): number[] {
  const targets: number[] = []
  let chars = 0
  for (let ahead = 1; ahead <= PREFETCH_MAX_AHEAD; ahead += 1) {
    const index = currentIndex + ahead
    const text = units[index]
    if (text === undefined) break
    if (ahead > PREFETCH_MIN_AHEAD && chars >= PREFETCH_MIN_CHARS) break
    targets.push(index)
    // 只数码位，不为每个候选文本分配一个数组（pump 每次预取推进都会走到这里）。
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) i += 1
      }
      chars += 1
    }
  }
  return targets
}
