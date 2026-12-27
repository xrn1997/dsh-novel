import { useShortcut } from '../../ui/shortcuts.js'
import { skipKey } from '../../app/util.js'
import type { ReactNode } from 'react'
import { useReaderLifecycle } from '../reader-lifecycle.js'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import type { CSSProperties } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { LOCAL_SOURCE_ID, queries } from '@dsh-novel/shared/wire.js'
import { describeError } from '../../app/api.js'
import { prodReaderDeps } from '../../app/deps.js'
import type { ReaderDeps } from '../../app/deps.js'
import { applyPreset, createExportRun, draftOf, IDLE_EXPORT, matchPreset, validRangeOf } from '../../app/export-run.js'
import type { ExportDraft, ExportRun, ExportRunState } from '../../app/export-run.js'
import { navigate, setPref } from '../../app/store.js'
import { ReaderScene } from '../reader-scene.js'
import { nextChapterIndex } from '../reader-load.js'
import { addShelfSeat } from '../../shelf/shelf-model.js'
import { TtsBar } from '../../tts/TtsBar.js'
import { ttsErrorMessage } from '../../tts/tts-error.js'
import { displayChapterTitle, isDarkPaper, paperInk, paperLiveInk, centerInScroller } from '../../app/util.js'
import { EmptyState, ErrorBanner } from '../../ui/bits.js'
import { BookStage } from './BookStage.js'
import { usePdfPresentation } from './PdfPageView.js'
import { PdfStage } from './PdfStage.js'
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
    mode,
    session,
    state: st,
    actions,
    listen,
    follow,
    anchors,
    tts,
    afterRender,
  } = useReaderLifecycle(sourceId, bookKey, title, deps)
  const { isPaged, isMoyu } = mode
  const { toc, navigation, chapters, loadingIdx, error, currentChapter, returnDepth } = st
  const plan = st.layout?.plan
  const documentStyle = plan?.view === 'document' ? plan.style : null
  const style = documentStyle ?? prefs
  const { bodyRef, sentinelRef, chapterRefs, barRef, ttsBarRef, stageProbeRef } = anchors
  const {
    settingsOpen: ttsSettingsOpen,
    setSettingsOpen: setTtsSettingsOpen,
    pagedLocateTick,
    startFromReading,
    fromParagraph,
    fromMoyuParagraph,
    togglePill,
    listenWith,
    locate: locateListen,
    bottomInset: followBottomInset,
  } = tts
  const { yielded: followYielded, takeOver: takeOverReading, moyuPort } = follow
  const currentChapterContent = chapters[currentChapter] ?? null
  const pdf = usePdfPresentation(bookKey, actions, () => {
    scene.close()
    session.configureLayout({ choice: actions.original ? 'novel' : 'pdf' })
  })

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
        tocLength: () => session.state.toc?.length || null,
        navigate,
        addSeat: (input) => addShelfSeat(input, deps),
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
      ? { clipSelector: '[data-novel-spread]', stageSelector: '[data-novel-book-stage]' }
      : { topInset: () => barRef.current?.getBoundingClientRect().height ?? 0, bottomInset: followBottomInset }),
    liveActive: listen.showing && listen.busy,
    suppressed: isMoyu || sceneState.surface !== null || sceneState.askShelf || ttsSettingsOpen,
    enabled: !isMoyu && !actions.original,
    resetKey: `${plan?.view}:${plan?.mode}:${style.fontSize}:${style.lineHeight}:${style.measure}:${bookKey}`,
  })
  const clearFrom = listenFrom.clear
  /** 正文内链回调：scene 稳定，回调身份不能每次渲染都换（ChapterShell 的 memo 依赖它）。 */
  const onBodyNavigate = useCallback(
    (target: ReadingTarget, role: LinkRole, sourceNode?: string): void => {
      clearFrom()
      takeOverReading()
      scene.bodyLink(target, role, sourceNode)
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
  useIsomorphicLayoutEffect(() => {
    recomputeNavActive()
  }, [recomputeNavActive, currentChapter, navigation])
  /** 打开抽屉或点「定位当前章」即把当前项摆到视野中间（扣除吸顶头高度）——**只滚抽屉自己**，不借 `scrollIntoView`（见 util.ts）。 */
  useEffect(() => {
    const drawerEl = drawerRef.current
    if (sceneState.surface !== 'toc' || drawerEl === null) return
    const headerHeight = drawerEl.querySelector('[data-novel-drawer-header]')?.getBoundingClientRect().height ?? 0
    centerInScroller(drawerEl, drawerEl.querySelector('[aria-current="true"]'), headerHeight)
  }, [sceneState.surface, navActive, tocLocateTick])
  // 下载和取消共用一条流，导出失败与阅读失败分开显示。
  const [exportState, setExportState] = useState<ExportRunState>(IDLE_EXPORT)
  // 创建与释放属于同一次挂载。严格模式重放 effect 时不能复用已销毁的导出流。
  const exportRun = useRef<ExportRun | null>(null)
  useIsomorphicLayoutEffect(() => {
    const run = createExportRun({ sourceId, bookKey, title, deps, t, onChange: setExportState })
    exportRun.current = run
    return () => {
      exportRun.current = null
      run.dispose()
    }
  }, [deps, sourceId, bookKey, title, t])
  const expTotal = toc?.length ?? 0
  const localBook = sourceId === LOCAL_SOURCE_ID ? st.layout?.local : null
  const openExport = (): void => {
    if (!actions.canExport) return
    if (sourceId === LOCAL_SOURCE_ID) {
      // 旧目录未报格式时仍可整本导出文字。TXT 直接取原件，保留编码和换行。
      if (!localBook) return exportRun.current?.start()
      if (localBook.format === 'txt' || actions.imageOnly)
        return exportRun.current?.start({ original: localBook.format })
    } else {
      setExpDraft(draftOf(expTotal))
    }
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

  /** 拍点后回调：目录高亮重算（章块到货后 DOM 才可测）；精确落位归会话的 `afterRender`，视图不另记账。 */
  const afterBeat = (): void => {
    recomputeNavActive()
  }
  /** 每次渲染后的**唯一一道门**（无条件调用）：这一帧要不要测量由绑定按会话的 DOM 版本裁，
   *  「只改了 currentChapter」这类渲染自然不拍，新加影响布局的来源也不用回来改视图。 */
  useEffect(() => {
    afterRender(afterBeat)
  })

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

  const shownError = error ?? (isMoyu ? null : exportState.error)
  /** 纸与墨：条底、控件、进度槽、跟读高亮都由这几个值槽派生（规则住样式层，行内只给值）。
   *  写在 .novel-rdr 根上而非 main 上——条是 main 的兄弟，写在 main 里条够不着。
   *  `paperLiveInk` 按纸色 memo：每推进一段都会重渲本组件，只在用户换纸色时重算。 */
  const paper = useMemo(
    () =>
      ({
        '--novel-paper': style.paperColor,
        '--novel-paper-ink': paperInk(style.paperColor),
        '--novel-live-ink': paperLiveInk(style.paperColor),
      }) as CSSProperties,
    [style.paperColor],
  )
  const exportPanel =
    sceneState.surface === 'export' ? (
      <ExportPanel
        local={localBook ?? null}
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
        onConfirm={(original) => {
          if (!actions.canExport) return
          if (localBook) {
            exportRun.current?.start(original ? { original: localBook.format } : null)
            closeCurrent()
            return
          }
          const range = validRangeOf(expDraft, expTotal)
          if (range.ok) exportRun.current?.start({ from: range.from, to: range.to, total: expTotal })
        }}
        onClose={closeCurrent}
        onCancel={() => exportRun.current?.cancel()}
        darkController={prefs.darkController}
        hostThemed={isMoyu}
        zIndex={CTRL_Z.panel}
      />
    ) : null
  const prefsPanel =
    sceneState.surface === 'prefs' ? (
      <PrefsPanel session={session} zIndex={CTRL_Z.panel} onClose={closeCurrent} hostThemed={isMoyu} />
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
  const retry = (
    <button type="button" className="novel-btn sm" onClick={() => session.retry()}>
      {t('common.retry')}
    </button>
  )
  const moyuOverlays = isMoyu ? (
    <>
      {(toc?.length === 0 || (toc === null && error !== null)) && (
        <div className="novel-moyu-toast" role="alert">
          {error?.message ?? t('reader.tocEmpty')}
          {retry}
        </div>
      )}
      {exportState.running && !exportPanel && (
        <div className="novel-moyu-toast" role="status">
          {t('reader.export.runningBytes', { kb: exportState.kb })}
          <button type="button" className="novel-btn sm" onClick={() => exportRun.current?.cancel()}>
            {t('reader.export.cancel')}
          </button>
        </div>
      )}
      {exportState.error && (
        <div className="novel-moyu-toast" role="alert">
          {exportState.error.message}
          <button type="button" className="novel-btn sm" onClick={() => setExportState(IDLE_EXPORT)}>
            {t('common.close')}
          </button>
        </div>
      )}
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
      data-novel-layout={plan?.view}
      className={['novel-rdr', isPaged ? 'is-paged' : '', isPaged && listen.showing ? 'is-tts-open' : '']
        .filter(Boolean)
        .join(' ')}
      style={actions.original ? undefined : paper}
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
          onListen={listenWith}
          onStartFromReading={startFromReading}
          onListenFrom={fromMoyuParagraph}
          onClose={closeMoyu}
          onNavigate={onBodyNavigate}
          onTtsError={(cause) => deps.pushError(ttsErrorMessage(t, cause))}
          apiGet={deps.apiGet}
          overlays={moyuOverlays}
          probePositionRef={stageProbeRef}
          follow={moyuPort}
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
        actions={actions}
        pdfToggle={isMoyu ? null : pdf.button}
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
          if (exportState.running) exportRun.current?.cancel()
          else openExport()
        }}
        onTogglePrefs={() => {
          scene.toggle('prefs')
        }}
        onToggleToc={() => {
          scene.toggle('toc')
        }}
        onListen={togglePill}
      />
      {/* 错误重试要真的重拉：会话错误走 session.retry，导出错误才复位导出态。 */}
      {pdf.dialog}
      {shownError !== null && !(isMoyu && toc === null) && (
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
      <div data-novel-paper className="novel-rdr-main">
        {toc?.length === 0 && !isMoyu ? (
          <div ref={bodyRef} className="novel-rdr-body" data-novel-reader-body>
            <EmptyState title={t('reader.tocEmpty')} actions={retry} />
          </div>
        ) : plan?.view === 'pdf' ? (
          <PdfStage
            bookKey={bookKey}
            plan={plan}
            state={st}
            view={pdf.view}
            keyboardBlocked={
              pdf.expanded || sceneState.surface !== null || sceneState.askShelf || (listen.showing && ttsSettingsOpen)
            }
            onUserIntent={handleUserIntent}
            session={session}
          />
        ) : isPaged ? (
          <BookStage
            chapterIndex={currentChapter}
            totalChapters={toc?.length ?? 0}
            chapterName={displayChapterTitle(toc?.[currentChapter]?.name, currentChapter, t)}
            content={currentChapterContent}
            pdf={pdf.view}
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
            pageTarget={st.pageTarget ?? null}
            onTargetPlaced={session.pageTargetPlaced}
            listenParagraph={listen.chapterIndex === currentChapter ? listen.paragraphIndex : null}
            listenFollowing={listen.showing && !followYielded}
            locateTick={pagedLocateTick}
            paperDark={isDarkPaper(prefs.paperColor)}
            keyboardBlocked={
              pdf.expanded || sceneState.surface !== null || sceneState.askShelf || (listen.showing && ttsSettingsOpen)
            }
            onNavigate={onBodyNavigate}
            onChangeChapter={onPagedChangeChapter}
            onReportRatio={onPagedReportRatio}
            onUserIntent={handleUserIntent}
            onViewportShift={listenFrom.clear}
            chapterRefs={chapterRefs}
            bodyRef={bodyRef}
            probePositionRef={stageProbeRef}
          />
        ) : isMoyu ? null : (
          /* 正文层：字号/行距/栏宽由 prefs 行内固定——永不接宿主 token；字色走 --novel-paper-ink */
          <div
            ref={bodyRef}
            className="novel-rdr-body"
            data-novel-reader-body
            data-novel-wrap-code={documentStyle?.wrapCode}
            style={
              {
                fontSize: style.fontSize,
                lineHeight: style.lineHeight,
                '--novel-measure': `${style.measure}px`,
                '--novel-paragraph-gap': documentStyle && `${documentStyle.paragraphGap}em`,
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
                  pdf={pdf.view}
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
            fromParagraph(at.chapterIndex, at.paragraphIndex)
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
          onStartFromReading={startFromReading}
          readingStart={!actions.canListen ? 'unavailable' : actions.original ? 'page' : 'paragraph'}
          rootRef={ttsBarRef}
          onPanelOpenChange={setTtsSettingsOpen}
        />
      )}
    </div>
  )
}
