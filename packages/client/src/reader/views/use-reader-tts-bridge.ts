import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { bodies, paramOps, queries } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { useCopy } from '../../copy/index.js'

import { patchPanelShelfProgress, readPanelShelf } from '../../shelf/panel-shelf.js'
import type { ReaderDeps } from '../../app/deps.js'

import { prefsStore, useStore } from '../../app/store.js'

import { ReaderSession } from '../reader-session.js'
import type { ReaderRevealTarget } from '../reader-session.js'
import { createReaderBinding } from '../reader-binding.js'

import { startFromReadingPosition, ttsPlayer } from '../../tts/player.js'
import { toggleListenPlayback } from '../../tts/listen-actions.js'
import { enterReader } from '../../tts/reader-presence.js'
import { createFollowController } from '../../tts/follow-controller.js'
import type { FollowController } from '../../tts/follow-controller.js'
import { readingProbeNow } from '../reading-probe.js'
import type { ReadingPosition } from '../reading-probe.js'
import { useListenScope } from '../../tts/use-listen-scope.js'

import { ttsErrorMessage } from '../../tts/tts-error.js'

import type { ListenStartOptions } from '../../tts/player.js'

import type { BookNavigation, ChapterContent } from '@dsh-novel/shared/wire.js'
export function useReaderTtsBridge(sourceId: string, bookKey: string, title: string, deps: ReaderDeps) {
  const t = useCopy()
  const prefs = useStore(prefsStore)
  const isScrollView = prefs.readingMode === 'scroll'
  const isPaged = prefs.readingMode === 'page'
  const isMoyu = prefs.readingMode === 'moyu'
  const sessionPaged = !isScrollView
  /** 排版三量的指纹：模式切换也会让 effect 重跑，但模式切换不归 `applyTypesetRelocation`。 */
  const typesetKey = `${prefs.fontSize}:${prefs.lineHeight}:${prefs.measure}`
  const typesetKeyRef = useRef(typesetKey)
  const prevSessionPagedForTypesetRef = useRef(sessionPaged)
  /** 听书范围按原语窄订阅一次算完（`tts/use-listen-scope`）：整店订阅会让每段推进都重渲顶层。
   *  `showing` = 本书就是正在听的会话——听书条挂载条件，也是「从阅读位置起播」的闸门。 */
  const listen = useListenScope(bookKey)
  const bodyRef = useRef<HTMLDivElement | null>(null) // 正文层：锚点测量基准
  const sentinelRef = useRef<HTMLDivElement | null>(null) // 未载边界哨兵：进预取区 → 加载下一章
  const chapterRefs = useRef<Array<HTMLDivElement | null>>([])
  /** 「回阅读器」的重定位现场（按书记）：模块级现场一次性，而本 mount 的 effect 可能连跑两趟
   *  （StrictMode），第一趟取走的现场必须留给第二趟，否则双挂载会丢掉听书位置。 */
  const relocationRef = useRef<{ sourceId: string; bookKey: string; target: ReaderRevealTarget | null } | null>(null)
  /** 跟读策略 module（零 React）：跟随开关、relocation 待办与 reveal 决策都住它。 */
  const followControllerRef = useRef<FollowController | null>(null)
  /** 听书条根：跟随的可视底界要扣掉它的高度（条贴视口底，目标段不许藏在它下面）。 */
  const ttsBarRef = useRef<HTMLDivElement | null>(null)
  /** 听书条内设置弹层是否打开：打开时让出翻页快捷键。 */
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState<boolean>(false)
  /** 翻页模式下「定位到正在念的段」脉冲计数：即便当前已在跟随态，点击定位仍触发一次校准。 */
  const [pagedLocateTick, setPagedLocateTick] = useState<number>(0)
  /** 翻页模式阅读位置探针：取当前可见页左上角第一段号，避免从任意页点「听书」退回章首第 0 段。 */
  const pagedProbeParagraphRef = useRef<(() => number) | null>(null)
  /** 摸鱼舞台的位置量法（舞台写、这里注册成探针）：与翻页那枚段号探针同形。 */
  const moyuProbePositionRef = useRef<(() => ReadingPosition | null) | null>(null)
  /** 翻页模式下记录上一次听书章段，用于区分自然顺序推进（+1）与用户主动跳段/拖滑杆/切章。 */
  const lastPagedListenRef = useRef<{ chapterIndex: number; paragraphIndex: number } | null>(null)
  /** 上一帧是否翻页模式：从翻页切回滚动时，绑定首帧喂视口前先把页内比例摆成滚动位。 */
  const wasPagedRef = useRef(sessionPaged)
  /** 用户把视口带走：跟随即让位，挂起的自动定位与在途落位一并作废。
   *  让位状态机住 `follow-controller`（三种阅读方式共用一枚）；这里只调动词，落位动作仍归各模式。
   *  `takeOver()` 会走 `session.cancelJump()`：翻页时保留当前章加载，滚动时按锚点重记位置。 */
  const takeOverReading = useCallback((): void => {
    followControllerRef.current?.takeOver()
  }, [])
  /** 顶条（sticky）：它的高度就是滚动视口顶的固定遮挡，阅读位置一律按「条下方第一行」算。 */
  const barRef = useRef<HTMLDivElement | null>(null)
  const topInset = useCallback((): number => barRef.current?.getBoundingClientRect().height ?? 0, [])

  /** 阅读器的 DOM 侧绑定：拍点触发、帧泵、端口刷新、监听装摘、探针与回调次序全归它。 */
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

  /** 会话在模式切换的同步 prefs 栈里回调：此刻挂在槽上的探针仍是**旧模式**那一枚（DOM 也是旧的），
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

  /** 会话依赖束：网络 + 帧调度（rAF 双帧 = 等布局落定再测量；视口喂入与端口重取经 `viewport`
   *  注入）。目录走 navigation 读面，正文一律 ChapterContent。`t` 只进构造：错误快照的语言
   *  在生成时定，语言切换不重开会话（重开会丢目录与阅读位置）。 */
  const translateRef = useRef(t)
  useEffect(() => {
    translateRef.current = t
  }, [t])
  const session = useMemo(
    () =>
      new ReaderSession(
        {
          fetchNavigation: (s, b) => deps.apiGet<BookNavigation>(queries.navigation({ sourceId: s, url: b })),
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
          saveProgress: async (chapterIndex, offsetRatio) => {
            await deps.apiSend(paramOps.shelfPut.at(bookKey), bodies.shelfProgress(chapterIndex, offsetRatio))
            // 落盘成功即回写面板书架投影：退出阅读器时 ShelfView 的 GET /shelf 可能跑在这只 PUT 前面，
            // 不回写投影会把旧进度读回缓存（与听书 player.ts 的进度/听书回写同一半径）。
            patchPanelShelfProgress(bookKey, chapterIndex, offsetRatio)
          },
          saveTotalChapters: (total) => {
            // 幂等补数据：缺 totalChapters 才回写；patch 只发这一个字段（保值语义在 Shelf.update）
            void deps
              .apiSend(paramOps.shelfPut.at(bookKey), bodies.shelfPatch({ totalChapters: total }))
              .catch(() => undefined)
          },
          afterFrames: (cb) => {
            requestAnimationFrame(() => requestAnimationFrame(cb))
          },
          // 顶条遮挡：位置读数与恢复落位吃同一个值（见 ReaderSessionDeps.topInset）
          topInset,
          // 视口喂入的帧调度缝由绑定给（合帧/布局标记合并/帧取消仍归会话；rAF 与端口刷新住绑定）
          viewport: binding.viewport,
          // 模式切换的精确位置在同步 prefs 栈里采：paged 由会话按切换前的模式传入
          paragraphAt,
          // bookKey 必须留在这格：两枚闭包捕的就是它，摘掉会让进度一路写给第一本书的地址。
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
  /** 摸鱼舞台的窄口：一个布尔 + 两个动词——舞台不拿整个控制器，也不自己存让位状态。 */
  const moyuFollow = useMemo(
    () => ({ yielded: followYielded, takeOver: follow.takeOver, resume: follow.resume }),
    [followYielded, follow],
  )

  // 第三参 = getServerSnapshot：renderToString（smoke/SSR）必需，缺了直接抛
  const st = useSyncExternalStore(
    session.subscribe,
    () => session.state,
    () => session.state,
  )
  const { toc, navigation, chapters, loadingIdx, error, currentChapter, returnDepth } = st
  // 模式切换的 prefs 回调可能在 React 重渲染前发生：章号走 ref，段号由探针 / 活 DOM 当场量。

  /** 听书起播的唯一入口：位置与起播前预设由调用方给，未给时回退链归播放层。
   *  位置来源恒为 `position`：`archive` 档是会话侧留给显式续听的入口（`ADR-0094`），视图不透传。 */
  const startListeningAt = useCallback(
    (
      target?: { chapterIndex: number; paragraphIndex: number },
      overrides?: Omit<ListenStartOptions, 'target'>,
    ): void => {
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
    [sourceId, bookKey, title, currentChapter, deps, t],
  )
  const onListenFrom = useCallback(
    (chapterIndex: number, paragraphIndex: number): void => {
      startListeningAt({ chapterIndex, paragraphIndex })
    },
    [startListeningAt],
  )
  /** 摸鱼「从本段听」：独立于开关语义的 `onMoyuListen`（它在听时会暂停），永远走显式 target 起播；
   *  待机 / 听他书时带上本书待机卡草稿参数，本书在听（含暂停）沿用当前会话参数与剩余定时。 */
  const onMoyuListenFrom = useCallback(
    (chapterIndex: number, paragraphIndex: number, draftOverrides?: Omit<ListenStartOptions, 'target'>): void => {
      startListeningAt({ chapterIndex, paragraphIndex }, listen.showing ? undefined : draftOverrides)
    },
    [startListeningAt, listen.showing],
  )
  /** 主动起播和定位会接回跟读（ADR-0128）。若读取探针就接回，切换模式时也会打断手动浏览。 */
  const onStartFromReading = useCallback((): void => {
    startListeningAt()
  }, [startListeningAt])
  /** 顶条 pill：没有会话时起播——位置来源链归播放层，视图只交当前章兜底；本书正在听时就是
   *  继续/暂停，再按一次不该把位置重置回去。 */
  const onListenPill = (): void => {
    if (listen.showing) {
      toggleListenPlayback()
      return
    }
    startListeningAt()
  }
  /** 摸鱼听书控制卡：待机可带预先配好的参数与起点起播，在听仍是暂停/继续。 */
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
  /** 听书条贴视口底：跟随时正文的可见底界要扣掉它，目标段不能藏在条后面。 */
  const followBottomInset = useCallback((): number => ttsBarRef.current?.getBoundingClientRect().height ?? 0, [])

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
  /** 听书会话开始 / 结束 / 换书：跟随回到默认开启（控制器自己 resume）；会话不在时清掉残留的重定位待办。 */
  useEffect(() => {
    follow.onSessionChange(listen.showing)
  }, [follow, listen.showing, bookKey])

  /** 阅读器子树在场信号（迷你条的可见性判据）：挂载记一笔、卸载撤一笔。不看路由——宿主切走
   *  面板时路由仍停在 `reader`（中央呈现座位切走即卸载面板子树），那正是迷你条要回到常驻层的场合。 */
  useEffect(() => enterReader(bookKey), [bookKey])

  return {
    t,
    prefs,
    isScrollView,
    isPaged,
    isMoyu,
    sessionPaged,
    typesetKey,
    typesetKeyRef,
    prevSessionPagedForTypesetRef,
    listen,
    bodyRef,
    sentinelRef,
    chapterRefs,
    relocationRef,
    followControllerRef,
    ttsBarRef,
    ttsSettingsOpen,
    setTtsSettingsOpen,
    pagedLocateTick,
    setPagedLocateTick,
    pagedProbeParagraphRef,
    moyuProbePositionRef,
    lastPagedListenRef,
    wasPagedRef,
    takeOverReading,
    barRef,
    binding,
    session,
    follow,
    followYielded,
    moyuFollow,
    st,
    toc,
    navigation,
    chapters,
    loadingIdx,
    error,
    currentChapter,
    returnDepth,
    onListenFrom,
    onMoyuListenFrom,
    onStartFromReading,
    onListenPill,
    onMoyuListen,
    followBottomInset,
    locateListen,
  }
}
