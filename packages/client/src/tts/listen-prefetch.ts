import type { Store } from '../app/store.js'
import type { SynthesisRequest, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { BranchMode, PlaybackBranch } from './output-contract.js'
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
  TtsPlayerState,
} from './listen-session-types.js'

/** 听书预取需要从会话拿到的全部读数与动作：状态机只经这张窄面与预取协作。 */
export interface PrefetchHost {
  readonly platform: ListenPlatform
  readonly state: Store<TtsPlayerState>
  current(): PlayerRun | null
  chapterLoading(): boolean
  branchOf(mode: BranchMode): PlaybackBranch
  paramsKeyOf(st: TtsPlayerState): string
  receiptFor(
    run: PlayerRun,
    index: number,
    text: string,
    signal: AbortSignal,
    scope: 'run' | 'segment',
    stillValid: () => boolean,
  ): Promise<ReceiptEntry>
  synthesisRequest(text: string, fragment?: TtsPlanFragment): SynthesisRequest
  cancelNextChapter(run: PlayerRun): void
}

export function prefetchAround(host: PrefetchHost, run: PlayerRun): void {
  // 分片模式的低水位合成由图自己管（并发 2 / 15s 缓冲），会话不再叠一层逐段预取。
  if (run.fragments !== null) return
  syncNextAudioPreload(host, run)
  pumpPrefetch(host, run)
  const st = host.state.get()
  if (st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS) {
    prefetchNextChapter(host, run)
  }
}

/** 分片模式进入章尾窗口时 fire-and-forget 预热下一章计划（含服务端后台导演），换章即刻命中成品。 */
export function prefetchNextChapterPlan(host: PrefetchHost, run: PlayerRun): void {
  if (run.fragments === null || host.platform.fetchPlan === undefined) return
  if (host.platform.defaults().prefetchParagraphs <= 0) return
  if (run.directorRecheck) return
  const st = host.state.get()
  if (host.platform.engineTierOf?.(st.engineId) === 'T0') return
  if (host.branchOf(modeOf(st.engineId)).fragments === undefined) return
  const nextChapter = st.chapterIndex + 1
  if (nextChapter >= run.chapters.length || run.nextPlanPrefetched === nextChapter) return
  const nearParagraphTail = st.paragraphCount > 0 && st.paragraphIndex >= st.paragraphCount - PREFETCH_LAST_PARAGRAPHS
  const nearFragmentTail = run.fragmentIndex >= Math.max(0, run.fragments.length - 6)
  if (!nearParagraphTail && !nearFragmentTail) return
  run.nextPlanPrefetched = nextChapter
  void host.platform
    .fetchPlan({
      sourceId: run.sourceId,
      bookKey: run.bookKey,
      chapterIndex: nextChapter,
      engineId: st.engineId,
      voice: st.voice,
    })
    .catch(() => undefined)
}

/** 预取在途守卫：run 换了、loadSeq 作废了、章挪了、参数变了，在途结果一律丢弃。参数位必填——
 *  漏传等于放旧参数的回执进新参数的 `receipts`，那是念错音色的唯一入口。 */
export function stillHereGuard(host: PrefetchHost, run: PlayerRun, paramsKey: string): () => boolean {
  const token = run.loadSeq
  const chapter = host.state.get().chapterIndex
  return (): boolean =>
    host.current() === run &&
    run.loadSeq === token &&
    host.state.get().chapterIndex === chapter &&
    host.paramsKeyOf(host.state.get()) === paramsKey
}

function activePrefetchCount(run: PlayerRun): number {
  let active = 0
  for (const entry of run.inFlight.values()) {
    if (entry.scope === 'run' && !entry.signal.aborted) active += 1
  }
  return active
}

/** 把「紧邻下一段」（同章下段，或章末时的下章首段）的已就绪回执挂入出声预载槽。 */
export function syncNextAudioPreload(host: PrefetchHost, run: PlayerRun): void {
  // 本段还在等回执换槽或章正文载入中时不碰预载槽，避免把即将启用的待播槽顶掉。
  if (run.synthToken !== null || host.chapterLoading()) return
  const st = host.state.get()
  if (st.paragraphCount === 0) return
  const branch = host.branchOf(st.mode)
  if (!branch.capabilities.prefetch) return
  const paramsKey = host.paramsKeyOf(st)
  if (st.paragraphIndex + 1 < st.paragraphCount) {
    const next = run.receipts.get(st.paragraphIndex + 1)
    if (next !== undefined && next.paramsKey === paramsKey) branch.preload(next.key)
    return
  }
  const nextCh = run.nextChapter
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

/** 按升序填满同章预取并发槽：常规段看后 2 段，短句对话延至最多 4 段且受并发上限节制。 */
function pumpPrefetch(host: PrefetchHost, run: PlayerRun): void {
  if (run.fragments !== null) return
  const st = host.state.get()
  const branch = host.branchOf(st.mode)
  // 分支没有预取面：在途的预取链到此为止（直出不出字节，合成请求会拿浏览器引擎 id 打空）。
  if (!branch.capabilities.prefetch) return
  const paramsKey = host.paramsKeyOf(st)
  for (const index of prefetchTargets(run.units, st.paragraphIndex)) {
    if (activePrefetchCount(run) >= PREFETCH_CONCURRENCY) break
    const cached = run.receipts.get(index)
    if (cached !== undefined && cached.paramsKey === paramsKey) continue
    const existing = run.inFlight.get(index)
    if (existing !== undefined && existing.paramsKey === paramsKey && !existing.signal.aborted) {
      if (!run.prefetched.has(index)) {
        run.prefetched.add(index)
        watchPrefetch(host, run, index, existing.promise, stillHereGuard(host, run, paramsKey))
      }
      continue
    }
    if (run.prefetched.has(index)) continue
    if (run.prefetchFailedAt.get(index) === st.paragraphIndex) continue
    const text = run.units[index]
    if (text === undefined) continue
    startPrefetchParagraph(host, run, index, text, paramsKey)
  }
}

function startPrefetchParagraph(
  host: PrefetchHost,
  run: PlayerRun,
  index: number,
  text: string,
  paramsKey: string,
): void {
  run.prefetched.add(index)
  const stillHere = stillHereGuard(host, run, paramsKey)
  const signal = run.abort.signal
  const promise = host.receiptFor(run, index, text, signal, 'run', stillHere)
  watchPrefetch(host, run, index, promise, stillHere)
}

function watchPrefetch(
  host: PrefetchHost,
  run: PlayerRun,
  index: number,
  promise: Promise<ReceiptEntry>,
  stillHere: () => boolean,
): void {
  void promise
    .then(
      () => {
        if (!stillHere() || !host.branchOf(host.state.get().mode).capabilities.prefetch) return
        run.prefetchFailedAt.delete(index)
        syncNextAudioPreload(host, run)
      },
      () => {
        if (!stillHere()) return
        run.prefetched.delete(index)
        run.prefetchFailedAt.set(index, host.state.get().paragraphIndex)
      },
    )
    .finally(() => {
      if (!stillHere() || !host.branchOf(host.state.get().mode).capabilities.prefetch) return
      pumpPrefetch(host, run)
    })
    .catch(() => undefined)
}

/** 下一章开头 N 段：持独立取消位，跨入该章时把正文、已就绪回执与在途合成原样交接给新章。 */
export function prefetchNextChapter(host: PrefetchHost, run: PlayerRun): void {
  // 分片模式的下一章预热归后续章节；播放层只保证本章低水位排期。
  if (run.fragments !== null) return
  // 分支没有预取面：字节预取链到此为止（直出不出字节，合成请求会拿浏览器引擎 id 打空）。
  const st = host.state.get()
  if (!host.branchOf(st.mode).capabilities.prefetch) return
  const count = host.platform.defaults().prefetchParagraphs
  // 0 = 不预取下一章：已经发起的那一份也要当场作废，配置改成 0 不该等下一次换章才生效。
  if (count <= 0) {
    host.cancelNextChapter(run)
    return
  }
  const target = st.chapterIndex + 1
  if (target >= run.chapters.length) return
  const paramsKey = host.paramsKeyOf(st)
  const active = run.nextChapter
  // 旧档发出的预取按那一发走完（调小非 0 档不追回），档位在出发时读到什么就按什么。
  if (
    active !== null &&
    active.chapterIndex === target &&
    active.paramsKey === paramsKey &&
    !active.abort.signal.aborted
  ) {
    return
  }
  host.cancelNextChapter(run)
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
  run.nextChapter = nextCh
  // 交接位由 `moveChapter` 在异步边界外置位：用函数读，避免 TS 按首次守卫把 `handedOver` 窄化成恒假。
  const isHandedOver = (): boolean => nextCh.handedOver
  const stillOwning = (): boolean =>
    host.current() === run &&
    run.nextChapter === nextCh &&
    !isHandedOver() &&
    host.state.get().chapterIndex === target - 1 &&
    host.paramsKeyOf(host.state.get()) === paramsKey &&
    !nextCh.abort.signal.aborted &&
    host.branchOf(host.state.get().mode).capabilities.prefetch
  const stillHandedOver = (): boolean =>
    host.current() === run &&
    isHandedOver() &&
    host.state.get().chapterIndex === target &&
    host.paramsKeyOf(host.state.get()) === paramsKey &&
    !nextCh.abort.signal.aborted &&
    host.branchOf(host.state.get().mode).capabilities.prefetch
  const stillLive = (): boolean => stillOwning() || stillHandedOver()
  void (async (): Promise<void> => {
    let units: string[]
    try {
      units = await host.platform.fetchUnits(run.sourceId, run.bookKey, target)
    } catch {
      if (run.nextChapter === nextCh) run.nextChapter = null
      return
    }
    if (!stillOwning()) {
      if (run.nextChapter === nextCh) run.nextChapter = null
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
      const promise = host.platform.synthesize(host.synthesisRequest(text), { signal }).then(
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
            syncNextAudioPreload(host, run)
          }
          return entry
        },
        (err: unknown) => {
          if (nextCh.inFlight.get(i) === inFlightEntry) nextCh.inFlight.delete(i)
          if (stillLive()) {
            nextCh.prefetched.delete(i)
            if (isHandedOver()) run.prefetchFailedAt.set(i, host.state.get().paragraphIndex)
          }
          throw err instanceof Error ? err : new Error(String(err))
        },
      )
      inFlightEntry.promise = promise
      void promise.catch(() => undefined)
      nextCh.inFlight.set(i, inFlightEntry)
      await promise.catch(() => undefined)
      if (isHandedOver()) {
        // 跨入目标章后退出整章 N 段串行暖缓存，把后续按同章窗口节制预取交回 pumpPrefetch。
        if (stillHandedOver()) {
          syncNextAudioPreload(host, run)
          pumpPrefetch(host, run)
        }
        return
      }
    }
  })().catch(() => undefined)
}

// ── 播放参数（按书记忆：随下一笔位置落盘写回 listen）──────────────────────────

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
