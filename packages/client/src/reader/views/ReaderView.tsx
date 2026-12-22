import { useShortcut } from '../../ui/shortcuts.js'
import { skipKey } from '../../app/util.js'
import type { ReactNode } from 'react'
import { useReaderTtsBridge } from './use-reader-tts-bridge.js'
import type { CSSProperties } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LOCAL_SOURCE_ID, queries } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { prodReaderDeps } from '../../app/deps.js'
import { markPanelShelfLanded } from '../../shelf/panel-shelf.js'
import type { ReaderDeps } from '../../app/deps.js'
import { applyPreset, createExportRun, draftOf, IDLE_EXPORT, matchPreset, validRangeOf } from '../../app/export-run.js'
import type { ExportDraft, ExportRunState } from '../../app/export-run.js'
import { navigate, setPref } from '../../app/store.js'
import { ReaderScene } from '../reader-scene.js'
import { nextChapterIndex } from '../reader-load.js'
import { addShelfSeat } from '../../shelf/shelf-model.js'
import { takeReaderRelocation, ttsPlayer } from '../../tts/player.js'
import { classifyFollow } from '../../tts/follow-controller.js'
import { setReadingProbe } from '../reading-probe.js'
import { TtsBar } from '../../tts/TtsBar.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'
import { displayChapterTitle, isDarkPaper, paperInk, paperLiveInk, centerInScroller } from '../../app/util.js'
import { ErrorBanner } from '../../ui/bits.js'
import { BookStage } from './BookStage.js'
import { ChapterShell } from './ReaderChapterShell.js'
import { ListenFromButton, useListenFromParagraph } from './listen-from-paragraph.js'
import { ExportPanel } from '../../app/views/ExportPanel.js'
import { ImportNotesPanel } from '../../app/views/ImportNotesPanel.js'
import { MoyuOverlayLayer, MoyuStage } from '../../moyu/views/MoyuStage.js'
import { PrefsPanel } from './PrefsPanel.js'
import { claimKeyLayer, Dialog } from '../../ui/dialog.js'
import { filterNavigationItems } from './ReaderNavigation.js'
import { ReaderTopBar } from './ReaderTopBar.js'
import { ReaderTocDrawer } from './ReaderTocDrawer.js'
import { ReaderNotes } from './ReaderNotes.js'
import type { LinkRole, LocalImportWarning, ReadingTarget } from '@dsh-novel/shared/wire.js'

// 以下三件是**兼容既有 import 路径**的再导出（实现住在各自面板文件；tests/client 仍从本模块取件，别当死代码清掉）
export { ExportPanel } from '../../app/views/ExportPanel.js'
export { ImportNotesPanel } from '../../app/views/ImportNotesPanel.js'
export { PrefsPanel } from './PrefsPanel.js'

/** 控制器层 z 序（不变量：**工具栏 > 遮罩**，面板在工具栏内）：sticky 工具栏自成 stacking
 *  context，工具栏若 ≤ 遮罩，透明遮罩反压整层：面板看得见但点不了。守卫见
 *  tests/client/reader/reader-ctrl-z.test.ts；目录抽屉同用 panel 值。 */
export const CTRL_Z = { toolbar: 12, mask: 10, panel: 11 } as const

/** 阅读时序归会话，浮层归场景，测量和探针归 DOM 绑定。 */
export function ReaderView({
  sourceId,
  bookKey,
  title,
  deps = prodReaderDeps,
}: {
  sourceId: string
  bookKey: string
  title: string
  deps?: ReaderDeps
}): ReactNode {
  const {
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
  } = useReaderTtsBridge(sourceId, bookKey, title, deps)

  /** 角落浮层、注释载荷、Esc 归属、离开一问与入架写入归 `client/reader/reader-scene.ts`；视图只持它的
   *  投影与命令，外加一份导出范围草稿（缺省/档位/校验归 `export-run`）。 */
  const [expDraft, setExpDraft] = useState<ExportDraft>(() => draftOf(0))
  const scene = useMemo(
    () =>
      new ReaderScene({
        session,
        sourceId,
        bookKey,
        title,
        // 目录总章数现读（场景只在「加入书架」那一刻取一次）：目录未到 = null
        tocLength: () => session.state.toc?.length ?? null,
        navigate,
        addSeat: async (input) => {
          const outcome = await addShelfSeat(input, deps)
          if (outcome.ok) markPanelShelfLanded([input.url])
          return outcome
        },
        pushOk: deps.pushOk,
        t,
      }),
    [session, sourceId, bookKey, title, deps, t],
  )
  // 第三参 = getServerSnapshot：renderToString（smoke/SSR）必需，缺了直接抛
  const sceneState = useSyncExternalStore(
    scene.subscribe,
    () => scene.state,
    () => scene.state,
  )
  /** 收场（Esc 与面板「关闭」钮同一条路）：内链打开的回到引用处——位置提交与返回栈仍归会话 */
  const closeCurrent = (): void => {
    scene.close()
  }
  /** 「关闭即回引用处」也是一次显式导航：只有这次关闭真的会返回时才让位；目录直接打开的关闭只收浮层。 */
  const takeOverOnReturn = useCallback((): void => {
    if (sceneState.surface === 'supplement' && scene.willReturnOnClose()) takeOverReading()
  }, [scene, sceneState.surface, takeOverReading])
  const closeSurface = useCallback((): void => {
    takeOverOnReturn()
    scene.close()
  }, [scene, takeOverOnReturn])
  const dismissSurface = useCallback((): void => {
    takeOverOnReturn()
    scene.handleEsc()
  }, [scene, takeOverOnReturn])
  /** 持久导入说明（本地书专属）：null = 还没问到 / 没有。入口只在**真有告警**时出现。 */
  const [importNotes, setImportNotes] = useState<LocalImportWarning[] | null>(null)
  const [tocQuery, setTocQuery] = useState('')
  const [tocLocateTick, setTocLocateTick] = useState(0)
  const drawerRef = useRef<HTMLDivElement | null>(null)
  /** 目录当前项：会话按「当前章内最近的已登记导航锚点」裁决，视图只负责在被问到时取一次 */
  const [navActive, setNavActive] = useState<string | null>(null)
  useEffect(() => {
    if (sceneState.surface !== 'toc') setTocQuery('')
  }, [sceneState.surface])
  const filteredNav = useMemo(() => filterNavigationItems(navigation ?? [], tocQuery, t), [navigation, tocQuery, t])
  const locateCurrentInToc = useCallback((): void => {
    setTocQuery('')
    setTocLocateTick((n) => n + 1)
  }, [])
  // 浮层共用一条 Esc：归属读场景的 `escOwner` 投影（模态在场时这条监听不装，Esc 归 dialog 的模态
  // 契约）。`escOwner` 必须在依赖里，否则模态上场时这条监听撤不下来。装监听时认领一层键盘现场：
  // 全局听书浮窗的设置卡是同场另一层，一次 Esc 只该收最上面那一层。
  useEffect(() => {
    if (sceneState.escOwner !== 'surface') return
    const layer = claimKeyLayer()
    const onKey = (e: KeyboardEvent): void => {
      if (!skipKey(e) && e.key === 'Escape' && layer.isTop()) {
        e.preventDefault()
        dismissSurface()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      layer.release()
    }
  }, [dismissSurface, sceneState.escOwner])
  const readerRoot = useRef<HTMLDivElement>(null)
  useShortcut('toggleMoyu', readerRoot, () => {
    setPref({ readingMode: prefs.readingMode === 'moyu' ? prefs.lastNormalMode : 'moyu' })
  })
  /** 「从本段听」：按钮挂 `.novel-rdr` 根（脱离书页点击链），浮层 / 模态 / 摸鱼舞台由 suppressed 收起。 */
  const listenFrom = useListenFromParagraph({
    containerRef: bodyRef,
    mountRef: readerRoot,
    kind: isPaged ? 'page' : 'scroll',
    ...(isPaged
      ? { clipSelector: '.novel-book-track-clip', stageSelector: '.novel-book-stage' }
      : { topInset: () => barRef.current?.getBoundingClientRect().height ?? 0, bottomInset: followBottomInset }),
    liveActive: listen.showing && listen.busy,
    suppressed: isMoyu || sceneState.surface !== null || sceneState.askShelf || ttsSettingsOpen,
    enabled: !isMoyu,
    resetKey: `${prefs.readingMode}:${prefs.fontSize}:${prefs.lineHeight}:${prefs.measure}:${bookKey}`,
  })
  const clearFrom = listenFrom.clear
  /** 正文内链回调：scene 稳定，回调身份不能每次渲染都换（ChapterShell 的 memo 依赖它）。 */
  const onBodyNavigate = useCallback(
    (target: ReadingTarget, role: LinkRole): void => {
      clearFrom()
      takeOverReading()
      scene.bodyLink(target, role)
    },
    [scene, takeOverReading, clearFrom],
  )
  const handleUserIntent = useCallback((): void => {
    clearFrom()
    takeOverReading()
  }, [clearFrom, takeOverReading])
  /** 目录高亮取一次读数（一次 DOM 测量，不在滚动路径上）：只在抽屉开着时调；**章块逐章到货**时
   *  由拍点后回调调——必须排在绑定测量与 `settleJump` 落位之后，否则量到落位前的几何。 */
  const recomputeNavActive = useCallback((): void => {
    if (sceneState.surface !== 'toc') return
    setNavActive(session.activeNavId())
  }, [sceneState.surface, session])
  useEffect(() => {
    recomputeNavActive()
  }, [recomputeNavActive, currentChapter, navigation])
  /** 打开抽屉或点「定位当前章」即把当前项摆到视野中间（扣除吸顶头高度）——**只滚抽屉自己**，不借 `scrollIntoView`（见 util.ts）。 */
  useEffect(() => {
    const drawerEl = drawerRef.current
    if (sceneState.surface !== 'toc' || drawerEl === null) return
    const headerHeight = drawerEl.querySelector('.novel-drawer-top')?.getBoundingClientRect().height ?? 0
    centerInScroller(drawerEl, drawerEl.querySelector('[aria-current="true"]'), headerHeight)
  }, [sceneState.surface, navActive, tocLocateTick])
  // 范围导出：编排归 export-run.ts（start/cancel/三态 + 卸载 abort，可单测）；本视图只接线：
  // ⤓ 钮开范围面板、面板确认才 start。导出失败单独一条（会话 error 归阅读链路）。
  const [exportState, setExportState] = useState<ExportRunState>(IDLE_EXPORT)
  const exportRun = useMemo(
    () =>
      createExportRun({
        sourceId,
        bookKey,
        title,
        deps,
        t,
        onChange: setExportState,
      }),
    [deps, sourceId, bookKey, title, t],
  )
  useEffect(() => () => exportRun.dispose(), [exportRun]) // 卸载即取消——不许孤儿抓取
  const expTotal = toc?.length ?? 0
  /** 开导出面板：缺省整本（缺省口径归 draftOf）。互斥不在这里抄一遍——判据在 `reader-surfaces` */
  const openExport = (): void => {
    setExpDraft(draftOf(expTotal))
    scene.toggle('export')
  }
  const closeMoyu = useCallback((): void => {
    setPref({ readingMode: prefs.lastNormalMode })
  }, [prefs.lastNormalMode])

  /** 持久导入说明：**只有本地书有这份东西**，按书取一次。取不到就不出入口（不拿未知当「有」），
   *  但**不静默**：入口不出现是降级，失败仍上报。 */
  useEffect(() => {
    if (sourceId !== LOCAL_SOURCE_ID) {
      setImportNotes(null)
      return
    }
    let alive = true
    void deps.apiGet<LocalImportWarning[]>(queries.localWarnings({ id: bookKey })).then(
      (list) => {
        if (alive) setImportNotes(list)
      },
      (e: unknown) => {
        if (!alive) return
        setImportNotes(null)
        deps.pushError(t('reader.importNotesFailed', { detail: describeError(e, t) }))
      },
    )
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 取数只随书变；错误文案的语言取发起时那一次
  }, [deps, sourceId, bookKey])
  const hasImportNotes = importNotes !== null && importNotes.length > 0

  // 模式开关先于开会话：翻页模式没有滚动视口，会话里的恢复/跳章/预取必须走无 pendingJump 的路径。
  // effect 声明次序即执行次序（这个在下面 open 之前），首帧也不会让 open 走错模式。
  useEffect(() => {
    session.setPaged(sessionPaged)
  }, [session, sessionPaged])

  // 进入：开会话；卸载：关会话。「回阅读器」的一次性重定位在这里**按书键**取走（消费即摘）：
  // 章号先按不写进度的恢复路径站定，精确段由随后的 `session.reveal` 落位（write:false）。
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
  useEffect(() => {
    if (!isScrollView) {
      wasPagedRef.current = true
      if (isPaged) {
        setReadingProbe(() => {
          return {
            chapterIndex: session.currentPosition.chapterIndex,
            paragraphIndex: pagedProbeParagraphRef.current?.() ?? 0,
          }
        })
        return () => {
          setReadingProbe(null)
        }
      }
      if (isMoyu) {
        // 只有舞台持有滚动区，正文未挂载时不能拿上一次的段号代替。
        setReadingProbe(() => {
          const measure = moyuProbePositionRef.current
          return measure === null ? null : measure()
        })
        return () => {
          setReadingProbe(null)
        }
      }
      return
    }
    // 切回滚动：滚动 DOM 刚提交，先由 binding.mount 刷新真实滚动容器再落位到保存/锚点位置；
    // 否则首帧 portEl 仍为 null，会把滚动位写到 window 上、.novel-main 留在 0 导致章号倒退。
    const shouldRestore = wasPagedRef.current
    wasPagedRef.current = false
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
  }, [binding, session, isScrollView, isPaged, isMoyu, wasPagedRef, pagedProbeParagraphRef, moyuProbePositionRef])

  /** 翻页与摸鱼模式预取相邻章（N±1）：本章正文到位后静默拉取前后各一章，前后翻章都无等待。 */
  const currentChapterContent = chapters[currentChapter] ?? null
  useEffect(() => {
    if (!sessionPaged || toc === null || currentChapterContent === null) return
    if (currentChapter + 1 < toc.length) {
      session.prefetchChapter(currentChapter + 1)
    }
    if (currentChapter > 0) session.prefetchChapter(currentChapter - 1)
  }, [sessionPaged, toc, currentChapter, currentChapterContent, session])

  /** 翻页模式听书进度同步：
   *  - 用户在听书条上主动拖滑杆、点上一段/上一章/下一章（非自然推进）时自动恢复跟随并校准；
   *  - 跟随态下若听书章号与当前章不同（含已预取的下一章），立即切章并由 BookStage 对齐高亮段落。
   *  推进分类只认 `classifyFollow`（三种阅读模式共用），本视图只决定翻不翻页。 */
  useEffect(() => {
    if (!isPaged || !listen.showing) {
      lastPagedListenRef.current = null
      return
    }
    const prev = lastPagedListenRef.current
    lastPagedListenRef.current = { chapterIndex: listen.chapterIndex, paragraphIndex: listen.paragraphIndex }
    const advance = classifyFollow(
      prev === null ? null : { index: prev.chapterIndex, paragraphIndex: prev.paragraphIndex },
      { index: listen.chapterIndex, paragraphIndex: listen.paragraphIndex },
    )
    const explicitTtsSeek = prev !== null && advance === 'explicit'
    const shouldFollow = !followYielded || explicitTtsSeek
    if (explicitTtsSeek) {
      follow.resume()
      setPagedLocateTick((n) => n + 1)
    }
    if (!shouldFollow || toc === null) return
    if (listen.chapterIndex < 0 || listen.chapterIndex >= toc.length) return
    if (listen.chapterIndex !== currentChapter) {
      session.requestJump(listen.chapterIndex)
    }
  }, [
    isPaged,
    listen.showing,
    listen.chapterIndex,
    listen.paragraphIndex,
    followYielded,
    follow,
    toc,
    currentChapter,
    session,
    lastPagedListenRef,
    setPagedLocateTick,
  ])

  /** 播放推进时自动跟随。滚动模式由 follow-controller 驱动 session.reveal；翻页模式由上方跨章 effect +
   *  BookStage 页内同步接管，避免在会话里留下挂起的纵向 pendingReveal。 */
  useEffect(() => {
    if (!isScrollView) return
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
  }, [isScrollView, follow, listen.showing, listen.chapterIndex, listen.paragraphIndex, followBottomInset])

  /** 拍点后回调：目录高亮重算（章块到货后 DOM 才可测）；精确落位归会话的 `afterRender`，视图不另记账。 */
  const afterBeat = (): void => {
    recomputeNavActive()
  }
  /** 每次渲染后的**唯一一道门**（无条件调用）：这一帧要不要测量由绑定按会话的 DOM 版本裁，
   *  「只改了 currentChapter」这类渲染自然不拍，新加影响布局的来源也不用回来改视图。 */
  useEffect(() => {
    if (!isScrollView) return
    binding.rendered(st.domRevision, afterBeat)
  })

  /** 字号/行距/栏宽变化 → 排版复位：触发归视图（提交后的 effect 知道新排版落定），采点、复位算式
   *  与 miss/重采分支归会话的 `applyTypesetRelocation`。effect 只依赖三个排版量、不写 prefs。 */
  useEffect(() => {
    const wasPaged = prevSessionPagedForTypesetRef.current
    prevSessionPagedForTypesetRef.current = sessionPaged
    // 模式切换不是排版变化：非滚动期间与刚切回滚动的那一拍只同步指纹、不走滚动复位；
    // 切回滚动的位置由 `scrollToSavedPosition` 负责，避免两套落位互相拉扯。
    if (sessionPaged || wasPaged) {
      typesetKeyRef.current = typesetKey
      return
    }
    if (typesetKeyRef.current === typesetKey) return
    typesetKeyRef.current = typesetKey
    session.applyTypesetRelocation()
  }, [sessionPaged, typesetKey, session, prevSessionPagedForTypesetRef, typesetKeyRef])

  const onPagedChangeChapter = useCallback(
    (nextChapter: number): void => {
      session.requestJump(nextChapter)
    },
    [session],
  )

  const onPagedReportRatio = useCallback(
    (ratio: number): void => {
      session.reportPosition(currentChapter, ratio)
    },
    [session, currentChapter],
  )

  /** 翻页舞台的取口：章号对不上就不消费，留给滚动恢复 / 下一次模式切换。 */
  const takeModeAnchorFor = useCallback(
    (chapterIndex: number): number | null => session.takeModeAnchorFor(chapterIndex),
    [session],
  )

  const shownError = error ?? exportState.error
  /** 纸与墨：条底、控件、进度槽、跟读高亮都由这几个值槽派生（规则住样式层，行内只给值）。
   *  写在 .novel-rdr 根上而非 main 上——条是 main 的兄弟，写在 main 里条够不着。
   *  `paperLiveInk` 按纸色 memo：每推进一段都会重渲本组件，只在用户换纸色时重算。 */
  const paper = useMemo(
    () =>
      ({
        '--novel-paper': prefs.paperColor,
        '--novel-paper-ink': paperInk(prefs.paperColor),
        '--novel-live-ink': paperLiveInk(prefs.paperColor),
      }) as CSSProperties,
    [prefs.paperColor],
  )
  const exportPanel =
    sceneState.surface === 'export' ? (
      <ExportPanel
        draft={expDraft}
        activePreset={matchPreset(expDraft, currentChapter, expTotal)}
        valid={validRangeOf(expDraft, expTotal)}
        total={expTotal}
        running={exportState.running}
        kb={exportState.kb}
        totalChapters={exportState.total}
        onFrom={(v) => setExpDraft((d) => ({ ...d, from: v }))}
        onTo={(v) => setExpDraft((d) => ({ ...d, to: v }))}
        onPreset={(kind) => setExpDraft(applyPreset(kind, currentChapter, expTotal))}
        onConfirm={() => {
          const v = validRangeOf(expDraft, expTotal)
          if (!v.ok) return
          exportRun.start({ from: v.from, to: v.to, total: expTotal })
        }}
        onClose={closeCurrent}
        onCancel={() => exportRun.cancel()}
        darkController={prefs.darkController}
        hostThemed={isMoyu}
        zIndex={CTRL_Z.panel}
      />
    ) : null
  const prefsPanel =
    sceneState.surface === 'prefs' ? (
      <PrefsPanel zIndex={CTRL_Z.panel} onClose={closeCurrent} hostThemed={isMoyu} />
    ) : null
  const importNotesPanel =
    sceneState.surface === 'importNotes' && hasImportNotes ? (
      <ImportNotesPanel
        warnings={importNotes}
        onClose={closeCurrent}
        darkController={prefs.darkController}
        hostThemed={isMoyu}
      />
    ) : null
  const supplementPanel =
    sceneState.surface === 'supplement' && sceneState.note !== null ? (
      <ReaderNotes
        bookKey={bookKey}
        target={sceneState.note.target}
        requestSeq={sceneState.note.seq}
        deps={deps}
        onNavigate={(target, role) => {
          takeOverReading()
          scene.panelLink(target, role)
        }}
        onClose={closeSurface}
        darkController={prefs.darkController}
      />
    ) : null
  const moyuOverlays = isMoyu ? (
    <>
      {sceneState.mask && <div data-novel-ctrl-mask className="novel-moyu-overlay-mask" onClick={closeCurrent} />}
      {exportPanel !== null && <MoyuOverlayLayer onClose={closeCurrent}>{exportPanel}</MoyuOverlayLayer>}
      {prefsPanel !== null && <MoyuOverlayLayer onClose={closeCurrent}>{prefsPanel}</MoyuOverlayLayer>}
      {importNotesPanel !== null && <MoyuOverlayLayer onClose={closeCurrent}>{importNotesPanel}</MoyuOverlayLayer>}
      {supplementPanel !== null && <MoyuOverlayLayer onClose={closeSurface}>{supplementPanel}</MoyuOverlayLayer>}
    </>
  ) : null
  return (
    <div
      ref={readerRoot}
      data-novel-view="reader"
      className={['novel-rdr', isPaged ? 'is-paged' : '', isPaged && listen.showing ? 'is-tts-open' : '']
        .filter(Boolean)
        .join(' ')}
      style={paper}
    >
      {isMoyu && (
        <MoyuStage
          session={session}
          sourceId={sourceId}
          bookKey={bookKey}
          title={title}
          state={st}
          prefs={prefs}
          scene={scene}
          sceneState={sceneState}
          listen={listen}
          importNotesCount={importNotes?.length ?? 0}
          onOpenExport={openExport}
          onListen={onMoyuListen}
          onListenFrom={onMoyuListenFrom}
          onClose={closeMoyu}
          onNavigate={onBodyNavigate}
          onTtsError={(cause) => deps.pushError(ttsErrorMessage(t, cause))}
          apiGet={deps.apiGet}
          overlays={moyuOverlays}
          probePositionRef={moyuProbePositionRef}
          follow={moyuFollow}
        />
      )}
      {/* 偏好/导出面板遮罩：挂 reader 根容器盖满阅读区；遮罩在不在场读阅读场景的 `mask` 投影。 */}
      {!isMoyu && sceneState.mask && (
        <div
          data-novel-ctrl-mask
          onClick={closeCurrent}
          style={{ position: 'absolute', inset: 0, zIndex: CTRL_Z.mask }}
        />
      )}
      {/* 控制器层 sticky（工具栏 > 遮罩的 z 序不变量见 CTRL_Z）：布局与配色归 .novel-rdr-bar，行内只留 sticky 与 z。 */}
      <ReaderTopBar
        barRef={barRef}
        toolbarZ={CTRL_Z.toolbar}
        darkController={prefs.darkController}
        title={title}
        toc={toc}
        currentChapter={currentChapter}
        returnDepth={returnDepth}
        surface={sceneState.surface}
        hasImportNotes={hasImportNotes}
        importNotesCount={importNotes?.length ?? 0}
        exportState={exportState}
        listening={listen.showing}
        exportPanel={isMoyu ? null : exportPanel}
        prefsPanel={isMoyu ? null : prefsPanel}
        onExitToShelf={() => {
          scene.exitToShelf()
        }}
        onBackOrigin={() => {
          takeOverReading()
          session.goBack()
        }}
        onToggleImportNotes={() => {
          scene.toggle('importNotes')
        }}
        onExport={() => {
          if (exportState.running) exportRun.cancel()
          else openExport()
        }}
        onTogglePrefs={() => {
          scene.toggle('prefs')
        }}
        onToggleToc={() => {
          scene.toggle('toc')
        }}
        onListen={onListenPill}
      />
      {/* 错误重试要真的重拉：会话错误走 session.retry，导出错误才复位导出态。 */}
      {shownError !== null && (
        <ErrorBanner
          error={shownError}
          onRetry={() => {
            if (error !== null) session.retry()
            else setExportState(IDLE_EXPORT)
          }}
        />
      )}
      {/* 离开前那一问：共用模态契约（遮罩 + 居中框 + Tab 圈内、关后还焦）。「先不加入」是**离开**，不再造第二次。 */}
      {sceneState.askShelf && (
        <Dialog
          title={t(sceneState.seatAdded ? 'reader.join.progressTitle' : 'reader.join.title')}
          onClose={() => {
            scene.dismissAsk()
          }}
          actions={
            <>
              <button
                className="novel-btn sm"
                onClick={() => navigate({ name: 'shelf' })}
                disabled={sceneState.joinBusy}
              >
                {t(sceneState.seatAdded ? 'reader.join.progressSkip' : 'reader.join.skip')}
              </button>
              <button
                className="novel-btn sm primary"
                onClick={() => {
                  void scene.joinAndBack()
                }}
                disabled={sceneState.joinBusy}
              >
                {sceneState.joinBusy
                  ? t(sceneState.seatAdded ? 'reader.join.saving' : 'reader.join.joining')
                  : t(sceneState.seatAdded ? 'reader.join.progressRetry' : 'reader.join.confirm')}
              </button>
            </>
          }
        >
          <div className="novel-modal-body">
            {t(sceneState.seatAdded ? 'reader.join.progressBody' : 'reader.join.body')}
          </div>
          {sceneState.joinError === null ? null : (
            <div className="novel-err novel-note-sm">
              {t(sceneState.seatAdded ? 'reader.join.progressFailed' : 'reader.join.failed', {
                detail: sceneState.joinError,
              })}
            </div>
          )}
        </Dialog>
      )}
      {/* 阅读区：纸铺满这一层；翻页模式走 BookStage，滚动模式走连续正文列；0 宽 sticky 抽屉槽同行。 */}
      <div className="novel-rdr-main">
        {isPaged ? (
          <BookStage
            chapterIndex={currentChapter}
            totalChapters={toc?.length ?? 0}
            chapterName={displayChapterTitle(toc?.[currentChapter]?.name, currentChapter, t)}
            content={currentChapterContent}
            loading={loadingIdx !== null}
            failed={error !== null}
            tocReady={toc !== null}
            bookKey={bookKey}
            fontSize={prefs.fontSize}
            lineHeight={prefs.lineHeight}
            measure={prefs.measure}
            columnMode={prefs.pageColumns}
            animation={prefs.pageAnimation}
            initialRatio={
              session.currentPosition.chapterIndex === currentChapter ? session.currentPosition.offsetRatio : 0
            }
            takeModeAnchor={takeModeAnchorFor}
            listenParagraph={listen.chapterIndex === currentChapter ? listen.paragraphIndex : null}
            listenFollowing={listen.showing && !followYielded}
            locateTick={pagedLocateTick}
            paperDark={isDarkPaper(prefs.paperColor)}
            keyboardBlocked={sceneState.surface !== null || sceneState.askShelf || (listen.showing && ttsSettingsOpen)}
            onNavigate={onBodyNavigate}
            onChangeChapter={onPagedChangeChapter}
            onReportRatio={onPagedReportRatio}
            onUserIntent={handleUserIntent}
            onViewportShift={listenFrom.clear}
            chapterRefs={chapterRefs}
            bodyRef={bodyRef}
            probeParagraphRef={pagedProbeParagraphRef}
          />
        ) : isMoyu ? null : (
          /* 正文层：字号/行距/栏宽由 prefs 行内固定——永不接宿主 token；字色走 --novel-paper-ink */
          <div
            ref={bodyRef}
            className="novel-rdr-body"
            style={
              {
                fontSize: prefs.fontSize,
                lineHeight: prefs.lineHeight,
                '--novel-measure': `${prefs.measure}px`,
              } as CSSProperties
            }
          >
            {toc === null && <div className="novel-rdr-loading">{t('reader.tocLoading')}</div>}
            {/* 只渲染已载章节：未载章节不进 DOM——scrollHeight 才等于「已读内容高」，预取判据才成立 */}
            {chapters.map((content, i) =>
              content === null ? null : (
                <ChapterShell
                  key={i}
                  index={i}
                  content={content}
                  name={displayChapterTitle(toc?.[i]?.name, i, t)}
                  bookKey={bookKey}
                  onNavigate={onBodyNavigate}
                  chapterRefs={chapterRefs}
                  listenParagraph={listen.chapterIndex === i ? listen.paragraphIndex : null}
                />
              ),
            )}
            {toc !== null && (
              <div ref={sentinelRef} data-novel-sentinel className="novel-sentinel">
                {loadingIdx !== null
                  ? t('common.loading')
                  : nextChapterIndex(chapters, currentChapter) === -1
                    ? t('reader.endOfBook')
                    : '…'}
              </div>
            )}
          </div>
        )}
        {/* 抽屉：0 宽 sticky 槽 + absolute 本体（锚视口、不切走正文宽度）。 */}
        {!isMoyu && sceneState.surface === 'toc' && (
          <ReaderTocDrawer
            drawerRef={drawerRef}
            darkController={prefs.darkController}
            toc={toc}
            items={filteredNav.items}
            matchedLeaves={filteredNav.matchedLeaves}
            totalLeaves={filteredNav.totalLeaves}
            query={tocQuery}
            activeId={navActive}
            onQueryChange={setTocQuery}
            onLocateCurrent={locateCurrentInToc}
            onClose={closeCurrent}
            onNavigate={(target) => {
              takeOverReading()
              scene.close()
              scene.openTarget(target)
            }}
          />
        )}
        {/* 导入说明面板（本地书持久告警）：与注释面板同几何、同 z、互斥——只读，不写任何进度 */}
        {!isMoyu && importNotesPanel}
        {/* 注释面板（脚注/附录）：面板是浮层，主阅读位置不受它影响；内链打开的关闭即回引用处 */}
        {!isMoyu && supplementPanel}
      </div>
      {/* 「从本段听」：悬停段落左缘的微按钮 / 键盘与触屏选区备用胶囊；挂在阅读器根上，不经过书页点击链。 */}
      {!isMoyu && (
        <ListenFromButton
          at={listenFrom.at}
          variant="paper"
          buttonHandlers={listenFrom.buttonHandlers}
          onClear={listenFrom.clear}
          onListen={(at) => {
            onListenFrom(at.chapterIndex, at.paragraphIndex)
          }}
        />
      )}
      {/* 听书条：**只在本会话是这本书时挂载**——它也是「从阅读位置起播」的闸门。 */}
      {!isMoyu && listen.showing && (
        <TtsBar
          darkController={prefs.darkController}
          apiGet={deps.apiGet}
          pushError={deps.pushError}
          onLocate={locateListen}
          onStartFromReading={onStartFromReading}
          rootRef={ttsBarRef}
          onPanelOpenChange={setTtsSettingsOpen}
        />
      )}
    </div>
  )
}
