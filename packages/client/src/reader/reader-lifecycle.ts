import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { RefObject } from 'react'
import { LOCAL_SOURCE_ID, queries } from '@dsh-novel/shared/wire.js'
import { describeError } from '../app/api.js'
import { useCopy } from '../copy/index.js'
import { readPanelShelf, shelfWrites } from '../shelf/panel-shelf.js'
import type { ReaderDeps } from '../app/deps.js'
import { prefsStore, useStore } from '../app/store.js'
import type { Prefs } from '../app/store.js'
import { ReaderSession } from './reader-session.js'
import { pageActions, type PageActions, typesetKey as readingTypesetKey } from './reading-layout.js'
import type { ReaderRevealTarget } from './reader-session.js'
import type { ReaderSessionState } from './reader-session-types.js'
import { createReaderBinding } from './reader-binding.js'
import { startFromReadingPosition, ttsPlayer, takeReaderRelocation } from '../tts/player.js'
import { toggleListenPlayback } from '../tts/listen-actions.js'
import { enterReader } from '../tts/reader-presence.js'
import { createFollowController } from '../tts/follow-controller.js'
import type { FollowController, MoyuFollowPort } from '../tts/follow-controller.js'
import { readingProbeNow, setReadingProbe } from './reading-probe.js'
import type { ReadingProbe } from './reading-probe.js'
import { useListenScope } from '../tts/use-listen-scope.js'
import type { ListenScope } from '../tts/listen-scope.js'
import { ttsErrorMessage } from '../tts/tts-error.js'
import type { ListenStartOptions } from '../tts/player.js'
import type { BookNavigation, ChapterContent } from '@dsh-novel/shared/wire.js'

export interface ReaderMode {
  isScrollView: boolean
  isPaged: boolean
  isMoyu: boolean
  /** 非滚动（翻页 + 摸鱼）：会话按无滚动视口模式加载。 */
  sessionPaged: boolean
}

/** 视图必须自己挂到 JSX 上的量测点；其余现场 ref 全部藏在 lifecycle 内部。 */
export interface ReaderAnchors {
  bodyRef: RefObject<HTMLDivElement | null>
  sentinelRef: RefObject<HTMLDivElement | null>
  chapterRefs: RefObject<Array<HTMLDivElement | null>>
  barRef: RefObject<HTMLDivElement | null>
  ttsBarRef: RefObject<HTMLDivElement | null>
  stageProbeRef: RefObject<ReadingProbe | null>
}

/** 跟读面：让位状态与动作用同一个窄口暴露，视图不拿整个控制器。 */
export interface ReaderFollowSurface {
  yielded: boolean
  takeOver: () => void
  moyuPort: MoyuFollowPort
}

/** 听书控制面：起播 / 定位 / 面板状态。 */
export interface ReaderTtsControls {
  settingsOpen: boolean
  setSettingsOpen: (open: boolean) => void
  pagedLocateTick: number
  startFromReading: () => void
  fromParagraph: (chapterIndex: number, paragraphIndex: number) => void
  fromMoyuParagraph: (
    chapterIndex: number,
    paragraphIndex: number,
    draftOverrides?: Omit<ListenStartOptions, 'target'>,
  ) => void
  togglePill: () => void
  listenWith: (options?: ListenStartOptions) => void
  locate: () => void
  bottomInset: () => number
}

export interface ReaderLifecycle {
  t: ReturnType<typeof useCopy>
  prefs: Prefs
  mode: ReaderMode
  session: ReaderSession
  state: ReaderSessionState
  actions: PageActions
  listen: ListenScope
  follow: ReaderFollowSurface
  anchors: ReaderAnchors
  tts: ReaderTtsControls
  /** 每次渲染后的拍点：滚动模式交给绑定裁「要不要测量」；`afterBeat` 是视图侧的目录高亮等测量。 */
  afterRender: (afterBeat: () => void) => void
}

/**
 * 阅读器生命周期：会话、绑定、跟读、听书接线与全部内部 ref 的唯一主人。
 * 视图只拿 `mode` / `session` / `state` / `listen` 与语义命令（`follow` / `tts` / `anchors`），
 * 不碰 `typesetKeyRef` / `relocationRef` / `wasPagedRef` / `binding` 这类过程现场。
 */
export function useReaderLifecycle(
  sourceId: string,
  bookKey: string,
  title: string,
  deps: ReaderDeps,
): ReaderLifecycle {
  const t = useCopy()
  const prefs = useStore(prefsStore)
  /** 听书范围按原语窄订阅一次算完（`tts/use-listen-scope`）：整店订阅会让每段推进都重渲顶层。 */
  const listen = useListenScope(bookKey)
  const bodyRef = useRef<HTMLDivElement | null>(null) // 正文层：锚点测量基准
  const sentinelRef = useRef<HTMLDivElement | null>(null) // 未载边界哨兵：进预取区 → 加载下一章
  const chapterRefs = useRef<Array<HTMLDivElement | null>>([])
  /** 「回阅读器」的重定位现场（按书记）：模块级现场一次性，而本 mount 的 effect 可能连跑两趟
   *  （StrictMode），第一趟取走的现场必须留给第二趟，否则双挂载会丢掉听书位置。 */
  const relocationRef = useRef<{ sourceId: string; bookKey: string; target: ReaderRevealTarget | null } | null>(null)
  /** 跟读策略 module（零 React）：跟随开关、relocation 待办与 reveal 决策都住它。 */
  const followControllerRef = useRef<FollowController | null>(null)
  const ttsBarRef = useRef<HTMLDivElement | null>(null)
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState<boolean>(false)
  /** 翻页模式下「定位到正在念的段」脉冲计数：即便当前已在跟随态，点击定位仍触发一次校准。 */
  const [pagedLocateTick, setPagedLocateTick] = useState<number>(0)
  const stageProbeRef = useRef<ReadingProbe | null>(null)
  const wasPagedRef = useRef(false)
  /** 顶条（sticky）：它的高度就是滚动视口顶的固定遮挡，阅读位置一律按「条下方第一行」算。 */
  const barRef = useRef<HTMLDivElement | null>(null)
  const topInset = useCallback((): number => barRef.current?.getBoundingClientRect().height ?? 0, [])

  const takeOverReading = useCallback((): void => {
    followControllerRef.current?.takeOver()
  }, [])

  const binding = useMemo(
    () =>
      createReaderBinding({
        source: {
          body: () => bodyRef.current,
          sentinel: () => sentinelRef.current,
          chapters: () => chapterRefs.current,
        },
        topInset,
        // 正文上的滚轮 / 触摸 / 滚动键 / 滚动条拖动 = 读者接管视口；程序跟随的 scrollTop 不经过这里
        onUserIntent: takeOverReading,
      }),
    [topInset, takeOverReading],
  )

  /** 模式切换的同步 prefs 栈里回调：此刻挂在槽上的探针仍是**旧模式**那一枚（DOM 也是旧的），
   *  所以「此刻在哪」三种阅读方式走同一句话——视图不按模式分支，也不自己再量一遍。 */
  const paragraphAt = useCallback((): ReaderRevealTarget | null => {
    const probe = readingProbeNow()
    if (probe === null) return null
    try {
      const pos = probe()
      return pos === null ? null : { index: pos.chapterIndex, paragraphIndex: pos.paragraphIndex }
    } catch {
      // 同步 prefs 栈里抛错会打断 setPref 的整条通知链：量不到就当没采到锚。
      return null
    }
  }, [])

  const translateRef = useRef(t)
  useEffect(() => {
    translateRef.current = t
  }, [t])
  const session = useMemo(
    () =>
      new ReaderSession(
        {
          fetchNavigation: (s, b, refresh = false) =>
            deps.apiGet<BookNavigation>(queries.navigation({ sourceId: s, url: b, refresh })),
          fetchChapter: (s, b, i, signal) =>
            deps.apiGet<ChapterContent>(queries.chapter({ sourceId: s, url: b, index: i }), signal),
          fetchShelf: () =>
            readPanelShelf(
              {
                apiGet: deps.apiGet,
                describeError: (e: unknown): string => describeError(e, translateRef.current),
              },
              bookKey,
            ),
          saveProgress: (chapterIndex, offsetRatio) =>
            shelfWrites.progress(deps.apiSend, bookKey, chapterIndex, offsetRatio),
          saveTotalChapters: (total) => {
            void shelfWrites.totalChapters(deps.apiSend, bookKey, total).catch(() => undefined)
          },
          afterFrames: (cb) => {
            requestAnimationFrame(() => requestAnimationFrame(cb))
          },
          topInset,
          viewport: binding.viewport,
          paragraphAt,
        },
        binding.port,
        deps.saveDebounceMs,
        (key, params) => translateRef.current(key, params),
      ),
    [binding, deps, bookKey, topInset, paragraphAt],
  )

  /** 跟读策略：落位与撤销都接到当前会话；视图只保留 refs 与呈现。 */
  const follow = useMemo(
    () =>
      createFollowController({
        bookKey,
        reveal: (target, opts) => {
          session.reveal(target, opts)
        },
        cancel: () => {
          session.cancelJump()
        },
      }),
    [bookKey, session],
  )
  useEffect(() => {
    followControllerRef.current = follow
    return () => {
      followControllerRef.current = null
    }
  }, [follow])
  /** 让位状态：三种阅读方式共用 `follow-controller` 的同一枚状态机，视图只订阅它（渲染与 effect 门都读它）。 */
  const followYielded = useSyncExternalStore(follow.subscribe, follow.getSnapshot, () => false)
  const moyuFollow = useMemo<MoyuFollowPort>(
    () => ({
      yielded: followYielded,
      takeOver: follow.takeOver,
      resume: follow.resume,
      syncPlayback: (live) => follow.syncPlayback(live),
    }),
    [followYielded, follow],
  )

  // 第三参 = getServerSnapshot：renderToString（smoke/SSR）必需，缺了直接抛
  const st = useSyncExternalStore(
    session.subscribe,
    () => session.state,
    () => session.state,
  )
  const { toc, chapters, currentChapter, domRevision } = st
  const plan = st.layout?.plan
  // 在线书可在目录响应前建立阅读探针。本地书等副本声明就绪，避免误注册滚动读数。
  const mode = plan?.mode ?? (sourceId === LOCAL_SOURCE_ID ? null : prefs.readingMode)
  const isScrollView = mode === 'scroll'
  const waitingForShelf = session.waitingForShelf
  const isPaged = mode === 'page'
  const isPdf = plan?.view === 'pdf'
  const isMoyu = plan ? plan.view === 'moyu' : prefs.readingMode === 'moyu'
  const currentChapterContent = chapters[currentChapter] ?? null
  const actions = pageActions(st.layout, currentChapterContent, sourceId)
  const sessionPaged = !isScrollView
  const typesetKey = readingTypesetKey(plan, prefs)
  const typesetKeyRef = useRef(typesetKey)
  const prevSessionPagedForTypesetRef = useRef(sessionPaged)

  const followBottomInset = useCallback((): number => ttsBarRef.current?.getBoundingClientRect().height ?? 0, [])

  /** 起播的唯一入口：位置与起播前预设由调用方给，未给时回退链归播放层。 */
  const startListeningAt = useCallback(
    (
      target?: { chapterIndex: number; paragraphIndex: number },
      overrides?: Omit<ListenStartOptions, 'target'>,
    ): void => {
      if (actions.pending) return
      if (actions.imageOnly || ((target?.chapterIndex ?? currentChapter) === currentChapter && !actions.canListen)) {
        if (actions.imageOnly || actions.scan) {
          deps.pushError(t(actions.imageOnly ? 'reader.pdf.noTextBook' : 'reader.pdf.noTextListen'))
        }
        return
      }
      followControllerRef.current?.resume()
      setPagedLocateTick((n) => n + 1)
      void startFromReadingPosition({
        sourceId,
        bookKey,
        title,
        ...(target === undefined ? { fallbackChapter: currentChapter } : { target }),
        ...overrides,
      }).catch((cause: unknown) => {
        deps.pushError(ttsErrorMessage(t, cause))
      })
    },
    [
      sourceId,
      bookKey,
      title,
      currentChapter,
      deps,
      t,
      actions.pending,
      actions.canListen,
      actions.imageOnly,
      actions.scan,
    ],
  )
  const fromParagraph = useCallback(
    (chapterIndex: number, paragraphIndex: number): void => {
      startListeningAt({ chapterIndex, paragraphIndex })
    },
    [startListeningAt],
  )
  const fromMoyuParagraph = useCallback(
    (chapterIndex: number, paragraphIndex: number, draftOverrides?: Omit<ListenStartOptions, 'target'>): void => {
      startListeningAt({ chapterIndex, paragraphIndex }, listen.showing ? undefined : draftOverrides)
    },
    [startListeningAt, listen.showing],
  )
  const startFromReading = useCallback((): void => {
    startListeningAt(isPdf ? { chapterIndex: currentChapter, paragraphIndex: 0 } : undefined)
  }, [startListeningAt, currentChapter, isPdf])
  const onListenPill = (): void => {
    if (listen.showing) {
      toggleListenPlayback()
      return
    }
    startFromReading()
  }
  const onMoyuListen = (options?: ListenStartOptions): void => {
    if (listen.showing) {
      toggleListenPlayback()
      return
    }
    if (options === undefined) {
      startListeningAt()
      return
    }
    const { target, ...overrides } = options
    startListeningAt(target, overrides)
  }

  /** 「定位到正在念的段」：用户按了才滚/翻，并重新接上自动跟随；翻页模式下若已跨章先切回播放章。 */
  const locateListen = useCallback((): void => {
    follow.resume()
    setPagedLocateTick((n) => n + 1)
    const live = ttsPlayer.get()
    if (sessionPaged) {
      if (live.active && live.bookKey === bookKey && live.chapterIndex !== currentChapter) {
        session.requestJump(live.chapterIndex)
      }
      return
    }
    follow.onLocate(
      {
        active: live.active,
        bookKey: live.bookKey,
        chapterIndex: live.chapterIndex,
        paragraphIndex: live.paragraphIndex,
      },
      followBottomInset(),
    )
  }, [sessionPaged, bookKey, currentChapter, session, follow, followBottomInset])

  /** 会话开始 / 结束 / 换书：跟随回到默认开启（控制器自己 resume）；会话不在时清掉残留的重定位待办。 */
  useEffect(() => {
    follow.onSessionChange(listen.showing)
  }, [follow, listen.showing, bookKey])

  /** 阅读器子树在场信号（迷你条的可见性判据）：挂载记一笔、卸载撤一笔。 */
  useEffect(() => enterReader(bookKey), [bookKey])

  // 进入：开会话；卸载：关会话。「回阅读器」的一次性重定位在这里按书键取走（消费即摘）。
  useEffect(() => {
    chapterRefs.current = []
    const held = relocationRef.current
    const target =
      held !== null && held.sourceId === sourceId && held.bookKey === bookKey
        ? held.target
        : takeReaderRelocation(sourceId, bookKey)
    relocationRef.current = { sourceId, bookKey, target }
    if (target !== null) follow.onRelocation(target)
    void session.open(sourceId, bookKey, target === null ? null : { chapterIndex: target.index, offsetRatio: 0 })
    return () => session.dispose()
  }, [follow, session, sourceId, bookKey, chapterRefs, relocationRef])

  /** 滚动由 binding 注册探针，翻页和摸鱼在这里注册各自的测量方法。播放层只读章段，不区分模式（ADR-0127）。 */
  useLayoutEffect(() => {
    if (!isScrollView) {
      wasPagedRef.current = mode !== null
      setReadingProbe(() => stageProbeRef.current?.() ?? null)
      return () => setReadingProbe(null)
    }
    const shouldRestore = wasPagedRef.current
    wasPagedRef.current = false
    // 切回滚动时在播段只作定位。把它当作一次新起播，会将同页的原进度覆盖成章首。
    if (shouldRestore && !follow.getSnapshot()) {
      const live = ttsPlayer.get()
      if (live.active && live.bookKey === bookKey)
        follow.onRelocation({ index: live.chapterIndex, paragraphIndex: live.paragraphIndex })
    }
    const anchor = shouldRestore ? session.takeModeAnchor() : null
    const scrollAnchor = anchor === null ? null : { chapterIndex: anchor.index, paragraphIndex: anchor.paragraphIndex }
    binding.mount(
      session,
      shouldRestore
        ? {
            beforeFeed: () => {
              session.scrollToSavedPosition(scrollAnchor)
            },
          }
        : undefined,
    )
    return () => {
      binding.unmount()
    }
  }, [binding, session, isScrollView, mode, bookKey, follow])

  /** 翻页与摸鱼模式预取相邻章（N±1）：本章正文到位后静默拉取前后各一章。 */
  useEffect(() => {
    if (!sessionPaged || toc === null || currentChapterContent === null) return
    if (currentChapter + 1 < toc.length) {
      session.prefetchChapter(currentChapter + 1)
    }
    if (currentChapter > 0) session.prefetchChapter(currentChapter - 1)
  }, [sessionPaged, toc, currentChapter, currentChapterContent, session])

  /** 翻页模式听书章级同步：显式 seek 接回跟随并校准；跟随中与播放章不同则切章。
   *  摸鱼模式由 `MoyuChat` 独占 `follow.syncPlayback`，此处不清空共享基线；
   *  依赖不含 `followYielded`，避免异步重起播前 `resume()` 触发一次按旧播放章的瞬时回跳。 */
  useEffect(() => {
    if (isMoyu || waitingForShelf) return
    if ((!isPaged && !isPdf) || !listen.showing) {
      follow.syncPlayback(null)
      return
    }
    const live = ttsPlayer.get()
    const decision = follow.syncPlayback({
      active: live.active,
      bookKey: live.bookKey,
      chapterIndex: live.chapterIndex,
      paragraphIndex: live.paragraphIndex,
      currentChapter,
      chapterCount: toc?.length ?? null,
    })
    if (decision.explicit) setPagedLocateTick((n) => n + 1)
    if (decision.jumpTo !== null) session.requestJump(decision.jumpTo)
  }, [
    isMoyu,
    isPaged,
    isPdf,
    waitingForShelf,
    listen.showing,
    listen.chapterIndex,
    listen.paragraphIndex,
    follow,
    toc,
    currentChapter,
    session,
    setPagedLocateTick,
  ])

  /** 滚动跟读等开书位置确定后再接管。回阅读器先消费点击快照，正文到达时再核对最新播放段。
   *  没有推进时由 follow-controller 去重，避免把只定位的恢复记成新进度。 */
  useEffect(() => {
    if (!isScrollView || waitingForShelf) return
    const live = ttsPlayer.get()
    follow.onPlayback(
      {
        active: live.active,
        bookKey: live.bookKey,
        chapterIndex: live.chapterIndex,
        paragraphIndex: live.paragraphIndex,
      },
      followBottomInset(),
    )
  }, [
    isScrollView,
    waitingForShelf,
    currentChapterContent,
    follow,
    listen.showing,
    listen.chapterIndex,
    listen.paragraphIndex,
    followBottomInset,
  ])

  /** 字号/行距/栏宽变化 → 排版复位：触发归 lifecycle（提交后的 effect 知道新排版落定），采点、复位算式
   *  与 miss/重采分支归会话的 `applyTypesetRelocation`。 */
  useLayoutEffect(() => {
    const wasPaged = prevSessionPagedForTypesetRef.current
    prevSessionPagedForTypesetRef.current = sessionPaged
    if (sessionPaged || wasPaged) {
      typesetKeyRef.current = typesetKey
      return
    }
    if (typesetKeyRef.current === typesetKey) return
    typesetKeyRef.current = typesetKey
    session.applyTypesetRelocation()
  }, [sessionPaged, typesetKey, session, prevSessionPagedForTypesetRef, typesetKeyRef])

  const afterRender = useCallback(
    (afterBeat: () => void): void => {
      if (!isScrollView) return
      binding.rendered(domRevision, afterBeat)
    },
    [isScrollView, binding, domRevision],
  )

  return {
    t,
    prefs,
    mode: { isScrollView, isPaged, isMoyu, sessionPaged },
    session,
    state: st,
    actions,
    listen,
    follow: { yielded: followYielded, takeOver: takeOverReading, moyuPort: moyuFollow },
    anchors: {
      bodyRef,
      sentinelRef,
      chapterRefs,
      barRef,
      ttsBarRef,
      stageProbeRef,
    },
    tts: {
      settingsOpen: ttsSettingsOpen,
      setSettingsOpen: setTtsSettingsOpen,
      pagedLocateTick,
      startFromReading,
      fromParagraph,
      fromMoyuParagraph,
      togglePill: onListenPill,
      listenWith: onMoyuListen,
      locate: locateListen,
      bottomInset: followBottomInset,
    },
    afterRender,
  }
}
