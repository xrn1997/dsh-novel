import { chapterBodyProjection, displayChapterTitle, isDarkPaper, skipKey } from '../../app/util.js'
import { Icon } from '../../ui/icons.js'
import type { CSSProperties, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useIsomorphicLayoutEffect } from '../../app/use-isomorphic-layout-effect.js'
import { useCopy } from '../../copy/index.js'
import type { ReaderSessionState } from '../reader-session-types.js'
import type { ReaderSession } from '../reader-session.js'
import type { ReaderAnchors } from '../reader-lifecycle.js'
import type { ReadingProbe } from '../reading-probe.js'
import { classifyClickZone, pageRangeOfSpread } from '../reader-pagination.js'
import type { Prefs } from '../../app/store.js'
import { PagedStageController } from '../paged-stage-controller.js'
import { createBrowserStageClock, createDomStageGeometry } from '../paged-stage-dom.js'
import { ChapterBody } from './ChapterBody.js'
import { originalPage, PdfPageView, type PdfPresentation } from './PdfPageView.js'
import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'

export interface BookStageProps {
  bookKey: string
  state: Pick<ReaderSessionState, 'currentChapter' | 'toc' | 'chapters' | 'loadingIdx' | 'error' | 'pageTarget'>
  session: Pick<
    ReaderSession,
    'currentPosition' | 'requestJump' | 'reportPosition' | 'takeModeAnchorFor' | 'pageTargetPlaced'
  >
  prefs: Pick<Prefs, 'fontSize' | 'lineHeight' | 'measure' | 'pageColumns' | 'pageAnimation' | 'paperColor'>
  anchors: Pick<ReaderAnchors, 'chapterRefs' | 'bodyRef' | 'stageProbeRef'>
  pdf?: PdfPresentation
  listenParagraph: number | null
  listenFollowing: boolean
  locateTick?: number
  /** 初始舞台尺寸（供无水合 SSR 浏览器几何门注入目标视口实测尺寸；生产态由 useLayoutEffect 实测覆盖）。 */
  initialStageSize?: { width: number; height: number } | undefined
  keyboardBlocked: boolean
  onNavigate: (target: ReadingTarget, role: LinkRole, sourceNode: string) => void
  onUserIntent: () => void
  /** 翻页 / 自动跟读切页 / 重排 / 换章：让浮在旧几何上的「从本段听」钮立即收起（不是用户接管）。 */
  onViewportShift?: () => void
}

const WHEEL_COOLDOWN_MS = 260
const SWIPE_THRESHOLD_PX = 42

function interactiveTarget(target: EventTarget | null): boolean {
  // SVG 子节点（按钮里的图标）也是 Element：只认 HTMLElement 会把图标点击当成空白页点击。
  if (!(target instanceof Element)) return false
  return target.closest('a, button, input, textarea, select, [role="button"], [role="link"]') !== null
}

function insideEditableOrControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return true
  }
  return target.closest('button, a[href], summary, [role="button"], [role="link"], [role="dialog"]') !== null
}

/**
 * 翻页阅读舞台：基于 CSS multi-column 实现厚实精装书质感 + 自适应单/双页摊开阅读。
 * - 支持自动（宽屏 ≥860px 双页 / 窄屏单页）、单页、双页三种分栏模式
 * - 纯 CSS 轻盈动效（零正文 DOM 复制）：拟真翻书（柔焦 3D 透明纸页掠影）、顺滑平移（横向柔焦）、极速直切
 * - 同章重排以当前屏首段为内容锚点重新落页，避免字号/尺寸变化导致页码向回漂移
 * - 完整支持点击左右区、键盘、滚轮、手势滑动、进度落盘以及与听书双向精准同步
 * 状态机住无头 `PagedStageController`；本视图只量 DOM、接事件并渲染。
 */
export function BookStage(props: BookStageProps): ReactNode {
  const {
    state: { currentChapter: chapterIndex, toc, chapters, loadingIdx, error, pageTarget },
    session,
    prefs: { fontSize, lineHeight, measure, pageAnimation: animation, pageColumns, paperColor },
    anchors: { chapterRefs, bodyRef, stageProbeRef: probePositionRef },
    bookKey,
    listenParagraph,
    listenFollowing,
    locateTick = 0,
    initialStageSize,
    keyboardBlocked,
    onNavigate,
    onUserIntent,
    onViewportShift,
  } = props
  const t = useCopy()
  const content = chapters[chapterIndex] ?? null
  const chapterName = displayChapterTitle(toc?.[chapterIndex]?.name, chapterIndex, t)
  const loading = loadingIdx !== null
  const failed = error !== null
  const tocReady = toc !== null
  const { chapterIndex: savedChapter, offsetRatio } = session.currentPosition
  const initialRatio = savedChapter === chapterIndex ? offsetRatio : 0
  const onReportRatio = useCallback(
    (ratio: number) => session.reportPosition(chapterIndex, ratio),
    [session, chapterIndex],
  )
  const onTargetPlaced = session.pageTargetPlaced
  const page = originalPage(content)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const controllerRef = useRef<PagedStageController | null>(null)
  const lastWheelRef = useRef<number>(0)
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  const config = {
    chapterIndex,
    totalChapters: toc?.length ?? 0,
    hasContent: content !== null,
    originalPage: page !== null,
    measure,
    columnMode: pageColumns,
    animation,
    initialRatio,
    pageTarget: pageTarget ?? null,
    takeModeAnchor: (index: number) => session.takeModeAnchorFor(index),
    listenParagraph,
    listenFollowing,
    onReportRatio,
    onTargetPlaced,
    onChangeChapter: (index: number) => session.requestJump(index),
    onUserIntent,
  }
  if (controllerRef.current === null) {
    controllerRef.current = new PagedStageController({
      geometry: createDomStageGeometry(() => trackRef.current),
      clock: createBrowserStageClock(),
      stageSize: initialStageSize,
      inputs: config,
    })
  }
  const controller = controllerRef.current
  controller.syncInputs(config)
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const layout = controller.layout
  const pageHeight = controller.pageHeight
  const isDouble = layout.columnsPerSpread === 2
  const viewportShiftRef = useRef(onViewportShift)
  viewportShiftRef.current = onViewportShift

  // 页位 / 重排 / 动效 / 换章都会让浮在旧几何上的「从本段听」钮失去锚点：
  // 这里只通知清掉旧钮，不碰 onUserIntent（自动跟读翻页不是读者接管）。
  useEffect(() => {
    viewportShiftRef.current?.()
  }, [state.spreadIndex, state.layoutVersion, state.motion, chapterIndex])

  useEffect(
    () => () => {
      controller.dispose()
    },
    [controller],
  )

  // 切换动画模式时立刻清掉挂起动效
  useEffect(() => {
    controller.setAnimation(animation)
  }, [controller, animation])

  // 外部切章与冷开恢复（存档比例晚于挂载到达）：本章尚未测量时跟上 initialRatio。
  // 已测量的章不再跟——那之后的比例变化是别处写的进度，不能把读者正在看的页挪走。
  useEffect(() => {
    controller.syncInitialRatio(initialRatio, chapterIndex)
  }, [controller, initialRatio, chapterIndex])

  useIsomorphicLayoutEffect(() => {
    controller.consumeModeAnchor()
  }, [controller, chapterIndex, session])

  // 监听舞台容器尺寸：同步首测避免首帧拿默认假尺寸排错一轮 + 自适应单/双页 + 窗口缩放重排
  useIsomorphicLayoutEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const measureStage = (): void => {
      const rect = el.getBoundingClientRect()
      controller.resizeStage(rect.width, rect.height)
    }
    measureStage()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measureStage)
    ro.observe(el)
    return () => {
      ro.disconnect()
    }
  }, [controller])

  const body = useMemo(
    () => (content === null || page ? null : chapterBodyProjection(content, chapterName)),
    [content, chapterName, page],
  )

  // 注册翻页模式阅读探针：供「听书」按钮精准从当前页第一段起播
  useIsomorphicLayoutEffect(() => {
    const measureProbe: ReadingProbe = () => controller.probePosition()
    probePositionRef.current = measureProbe
    return () => {
      if (probePositionRef.current === measureProbe) probePositionRef.current = null
    }
  }, [probePositionRef, controller])

  // 内容、章号、字号、行距、尺寸变化后测量多栏总宽度并站定目标屏
  useEffect(() => {
    if (content === null) {
      controller.clearMeasurement()
      return
    }
    const track = trackRef.current
    if (!track) return
    controller.requestMeasure()
    // toggle 不冒泡。开合与其它重排共用测量，先使段落跨度缓存失效，同帧多层展开只量一次。
    const onToggle = (): void => {
      controller.requestMeasure()
    }
    track.addEventListener('toggle', onToggle, true)
    return () => {
      track.removeEventListener('toggle', onToggle, true)
      controller.cancelMeasure()
    }
  }, [
    controller,
    content,
    chapterIndex,
    page,
    pageTarget,
    onTargetPlaced,
    layout.columnWidth,
    layout.columnGap,
    layout.columnsPerSpread,
    layout.contentWidth,
    layout.stride,
    pageHeight,
    fontSize,
    lineHeight,
    onReportRatio,
  ])

  // 听书自动跟读：当播放段落在本章内推进或点击「定位」时，直接对齐真实高亮块并同步进度
  useEffect(() => {
    controller.followListen()
  }, [
    controller,
    listenFollowing,
    listenParagraph,
    content,
    chapterIndex,
    state.layoutVersion,
    locateTick,
    layout.stride,
    state.pageCount.totalSpreads,
    onReportRatio,
  ])

  const goNext = useCallback((): void => {
    controller.next()
  }, [controller])

  const goPrev = useCallback((): void => {
    controller.prev()
  }, [controller])

  // 键盘翻页：← / PageUp 上一页，→ / PageDown / Space 下一页
  useEffect(() => {
    if (keyboardBlocked) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (skipKey(event)) return
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
      if (insideEditableOrControl(event.target)) return
      if (event.key === 'ArrowRight' || event.key === 'PageDown' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault()
        goNext()
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault()
        goPrev()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [keyboardBlocked, goNext, goPrev])

  const onBookClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (interactiveTarget(event.target)) return
    if (event.target instanceof Element && event.target.closest('summary')) {
      onUserIntent()
      return
    }
    const selection = typeof window !== 'undefined' ? window.getSelection()?.toString() : ''
    if (selection !== undefined && selection.length > 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    const zone = classifyClickZone(event.clientX, rect.left, rect.width)
    if (zone === 'next') goNext()
    else if (zone === 'prev') goPrev()
  }

  const onBookWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
    if (Math.abs(delta) < 12) return
    const now = Date.now()
    if (now - lastWheelRef.current < WHEEL_COOLDOWN_MS) return
    lastWheelRef.current = now
    if (delta > 0) goNext()
    else goPrev()
  }

  const onTouchStart = (event: React.TouchEvent<HTMLDivElement>): void => {
    const touch = event.touches[0]
    if (touch === undefined) return
    touchStartRef.current = { x: touch.clientX, y: touch.clientY }
  }

  const onTouchEnd = (event: React.TouchEvent<HTMLDivElement>): void => {
    const start = touchStartRef.current
    touchStartRef.current = null
    const touch = event.changedTouches[0]
    if (start === null || touch === undefined) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return
    if (dx < 0) goNext()
    else goPrev()
  }

  const trackSettled = state.measuredChapter === chapterIndex
  const displaySpread = trackSettled ? state.spreadIndex : 0
  const displayTotalColumns = trackSettled ? state.pageCount.totalColumns : 1
  const range = pageRangeOfSpread(displaySpread, layout.columnsPerSpread, displayTotalColumns)
  const pageLabel =
    range.from === range.to
      ? t('reader.pageIndicator', { current: range.from, total: range.total })
      : t('reader.pageRangeIndicator', { from: range.from, to: range.to, total: range.total })
  const canPrev = controller.canPrev
  const canNext = controller.canNext
  const motion = state.motion

  const shellStyle: CSSProperties = {
    width: layout.contentWidth + 40,
    '--novel-book-page-h': `${pageHeight}px`,
  } as CSSProperties

  const trackStyle: CSSProperties = {
    width: layout.contentWidth,
    height: pageHeight,
    fontSize,
    lineHeight,
    columnCount: layout.columnsPerSpread,
    columnWidth: layout.columnWidth,
    columnGap: layout.columnGap,
    transform: `translate3d(${-displaySpread * layout.stride}px, 0, 0)`,
  }

  const trackClass = [
    'novel-book-track',
    trackSettled ? 'is-settled' : '',
    motion !== null && motion.kind === 'flip' ? 'is-flipping' : '',
    motion !== null && motion.kind === 'slide' && !motion.crossChapter ? 'is-sliding' : '',
  ]
    .filter((c) => c !== '')
    .join(' ')

  const chapterClass =
    trackSettled && motion !== null && motion.kind === 'slide' && motion.crossChapter
      ? `novel-book-chapter is-slide-enter-${motion.dir}`
      : 'novel-book-chapter'

  return (
    <div
      ref={stageRef}
      data-novel-book-stage
      data-page-layout={isDouble ? 'spread' : 'single'}
      data-page-anim={animation}
      data-paper-dark={isDarkPaper(paperColor) ? 'true' : undefined}
      className="novel-book-stage"
      onWheel={onBookWheel}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* 外层硬壳书封：提供物理书封边、中央书脊凹槽与桌面立体投影 */}
      <div data-novel-book-cover className={isDouble ? 'novel-book-cover is-spread' : 'novel-book-cover is-single'}>
        {isDouble && <div className="novel-book-binding-back" aria-hidden="true" />}
        <div className="novel-book-edge novel-book-edge-left" aria-hidden="true" />
        {/* 书页本体块：底部叠页与拱形底衬同属一个坐标系，确保中缝与弯弧像素级对齐 */}
        <div
          className={isDouble ? 'novel-book-shell is-spread' : 'novel-book-shell is-single'}
          style={shellStyle}
          data-novel-book-shell
          onClick={onBookClick}
        >
          {isDouble ? (
            <>
              <div className="novel-book-edge-bottom is-left" aria-hidden="true" />
              <div className="novel-book-edge-bottom is-right" aria-hidden="true" />
              <div className="novel-book-arch novel-book-arch-left" aria-hidden="true" />
              <div className="novel-book-arch novel-book-arch-right" aria-hidden="true" />
              <div className="novel-book-spine" aria-hidden="true" />
            </>
          ) : (
            <>
              <div className="novel-book-edge-bottom is-single" aria-hidden="true" />
              <div className="novel-book-arch novel-book-arch-single" aria-hidden="true" />
            </>
          )}
          <span data-novel-prev-hint className="novel-book-zone-hint left" aria-hidden="true">
            <Icon name="left" size={14} />
          </span>
          <span className="novel-book-zone-hint right" aria-hidden="true">
            <Icon name="right" size={14} />
          </span>
          <div className="novel-book-viewport" style={{ width: layout.contentWidth, height: pageHeight }}>
            {/* 静态正文裁剪盒：仅裁剪静态多栏轨道，外层 viewport 保持 overflow:visible 避免切掉翻页顶底角 */}
            <div
              className="novel-book-track-clip"
              data-novel-spread
              style={{ width: layout.contentWidth, height: pageHeight }}
            >
              {content === null ? (
                failed && !loading ? null : !tocReady || loading ? (
                  <div className="novel-rdr-loading">{!tocReady ? t('reader.tocLoading') : t('common.loading')}</div>
                ) : (
                  <div role="status" className="novel-rdr-loading">
                    {t('reader.noBody')}
                  </div>
                )
              ) : (
                <div
                  key={chapterIndex}
                  ref={(el) => {
                    trackRef.current = el
                    bodyRef.current = el
                  }}
                  className={trackClass}
                  data-novel-book-track
                  aria-busy={!trackSettled}
                  style={trackStyle}
                >
                  <div
                    ref={(el) => {
                      chapterRefs.current[chapterIndex] = el
                    }}
                    data-chapter={chapterIndex}
                    className={chapterClass}
                  >
                    {page && props.pdf ? (
                      <PdfPageView
                        key={page.resourceId}
                        page={page}
                        name={chapterName}
                        bookKey={bookKey}
                        view={props.pdf}
                      />
                    ) : content.kind === 'rich' && content.titleInBody ? null : (
                      <h2 data-novel-heading className="novel-rdr-mark">
                        {chapterName}
                      </h2>
                    )}
                    {body !== null && (
                      <ChapterBody
                        content={body.content}
                        bookKey={bookKey}
                        onNavigate={onNavigate}
                        paragraphBase={body.paragraphBase}
                        listenParagraph={listenParagraph}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 纯 CSS 轻盈 3D 翻页层（零正文 DOM 复制）：半透明柔焦纸页轻掠书脊 + 柔和扫影 */}
            {animation === 'flip' && motion !== null && motion.kind === 'flip' && (
              <div
                key={motion.seq}
                aria-hidden="true"
                className={`novel-book-flip-stage ${isDouble ? 'is-spread' : 'is-single'} dir-${motion.dir}`}
              >
                <div className={`novel-book-cast-shadow ${isDouble ? 'is-spread' : 'is-single'} dir-${motion.dir}`} />
                <div
                  className={`novel-book-leaf ${isDouble ? 'is-spread' : 'is-single'} dir-${motion.dir}`}
                  onAnimationEnd={(event) => {
                    if (event.target === event.currentTarget) controller.finishMotion(motion.seq)
                  }}
                />
              </div>
            )}
          </div>
          <div className="novel-book-footer">
            <button
              type="button"
              className="novel-book-nav"
              aria-label={t('reader.pagePrev')}
              disabled={!canPrev}
              onClick={goPrev}
            >
              <Icon name="left" size={14} /> {t('reader.pagePrev')}
            </button>
            <span className="novel-book-page-num" data-novel-page-num>
              {pageLabel}
            </span>
            <button
              type="button"
              className="novel-book-nav"
              aria-label={t('reader.pageNext')}
              disabled={!canNext}
              onClick={goNext}
            >
              {t('reader.pageNext')} <Icon name="right" size={14} />
            </button>
          </div>
        </div>
        <div className="novel-book-edge novel-book-edge-right" aria-hidden="true" />
      </div>
    </div>
  )
}
