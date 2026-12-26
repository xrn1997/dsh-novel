import { useCallback, useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import { displayChapterTitle, skipKey } from '../../app/util.js'
import { useCopy } from '../../copy/index.js'
import { Icon } from '../../ui/icons.js'
import { PDF_ZOOM, type PdfPrefs } from '../reading-layout.js'
import type { ReaderSession, ReaderSessionState } from '../reader-session.js'
import { PdfPageView, type PdfPresentation } from './PdfPageView.js'

/** 页内比例仅用于在缩放、前插和窗口尺寸变化时留住可见的点。它永远不作为文字进度上报。 */
interface PageFocus {
  index: number
  x: number
  y: number
  portX: number
  portY: number
}

function focusAt(port: HTMLElement, index: number, clientX?: number, clientY?: number): PageFocus | null {
  const sheet = port.querySelector<HTMLElement>(`[data-novel-page="${index}"]`)
  if (!sheet) return null
  const bounds = sheet.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return null
  const frame = port.getBoundingClientRect()
  const portX = clientX === undefined ? 0.5 : (clientX - frame.left) / port.clientWidth
  const portY = clientY === undefined ? 0.5 : (clientY - frame.top) / port.clientHeight
  return {
    index,
    portX,
    portY,
    x: (frame.left + port.clientWidth * portX - bounds.left) / bounds.width,
    y: (frame.top + port.clientHeight * portY - bounds.top) / bounds.height,
  }
}

/** 当前页按视口中线判，翻越页间留白后才改变章号。 */
function pageAtCenter(port: HTMLElement, fallback: number): number {
  const center = port.getBoundingClientRect().top + port.clientHeight / 2
  for (const child of port.querySelectorAll<HTMLElement>('[data-novel-page]')) {
    const rect = child.getBoundingClientRect()
    if (rect.height > 0 && rect.top <= center && center < rect.bottom) return Number(child.dataset.novelPage)
  }
  return fallback
}

function placePage(port: HTMLElement, index: number, focus: PageFocus | null): void {
  const sheet = port.querySelector<HTMLElement>(`[data-novel-page="${index}"]`)
  if (!sheet) return
  const rect = sheet.getBoundingClientRect()
  const frame = port.getBoundingClientRect()
  const prior = focus?.index === index ? focus : null
  const targetY = prior
    ? prior.portY * port.clientHeight - prior.y * rect.height
    : Math.max(12, (port.clientHeight - rect.height) / 2)
  port.scrollTop += rect.top - frame.top - targetY
  port.scrollLeft += rect.left - frame.left + (prior?.x ?? 0.5) * rect.width - (prior?.portX ?? 0.5) * port.clientWidth
}

interface PdfStageProps {
  bookKey: string
  plan: PdfPrefs
  view: PdfPresentation
  state: ReaderSessionState
  session: ReaderSession
  keyboardBlocked: boolean
  onUserIntent: () => void
}

/** 原版自管几何。只渲染当前物理页和连续模式下的邻页，取章、抢占和裁剪沿用会话。 */
export function PdfStage({
  bookKey,
  plan,
  view,
  state,
  session,
  keyboardBlocked,
  onUserIntent,
}: PdfStageProps): ReactNode {
  const t = useCopy()
  const portRef = useRef<HTMLDivElement>(null)
  const focus = useRef<PageFocus | null>(null)
  const placed = useRef({ left: 0, top: 0 })
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)
  const moved = useRef(false)
  const { currentChapter: index, toc, chapters } = state
  const total = toc?.length ?? 0
  const continuous = plan.mode === 'continuous'
  const here = chapters[index]
  const visible = continuous ? [index - 1, index, index + 1] : [index]

  const go = useCallback(
    (to: number) => {
      if (!Number.isInteger(to) || to < 0 || to >= total || to === index) return
      onUserIntent()
      session.requestJump(to)
    },
    [index, onUserIntent, session, total],
  )

  const zoomBy = useCallback(
    (step: number, x?: number, y?: number) => {
      const port = portRef.current
      const zoom = Math.max(PDF_ZOOM.min, Math.min(PDF_ZOOM.max, plan.zoom + step * PDF_ZOOM.step))
      if (!port || zoom === plan.zoom) return
      focus.current = focusAt(port, index, x, y)
      session.configureLayout({ pdf: { zoom } })
    },
    [index, session, plan.zoom],
  )

  useLayoutEffect(() => {
    const port = portRef.current
    if (!port || !here) return
    const position = (): void => {
      placePage(port, index, focus.current)
      placed.current = { left: port.scrollLeft, top: port.scrollTop }
      focus.current = focusAt(port, index)
    }
    position()
    if (typeof ResizeObserver === 'undefined') return
    const resize = new ResizeObserver(position)
    resize.observe(port)
    return () => resize.disconnect()
  }, [chapters, here, index, plan.fit, plan.zoom, continuous])

  useEffect(() => {
    if (keyboardBlocked) return
    const key = (e: KeyboardEvent): void => {
      if (skipKey(e) || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true],[role=dialog]'))
        return
      switch (e.key) {
        case 'ArrowLeft':
        case 'PageUp':
          go(index - 1)
          break
        case 'ArrowRight':
        case 'PageDown':
          go(index + 1)
          break
        case 'Home':
          go(0)
          break
        case 'End':
          go(total - 1)
          break
        case '+':
        case '=':
          zoomBy(1)
          break
        case '-':
          zoomBy(-1)
          break
        default:
          return
      }
      e.preventDefault()
    }
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('keydown', key)
    }
  }, [go, index, keyboardBlocked, total, zoomBy])

  useEffect(() => {
    const port = portRef.current
    if (!port) return
    const wheel = (e: WheelEvent): void => {
      if (!e.ctrlKey || !e.deltaY) return
      if (e.target instanceof Element && e.target.closest('[role=dialog]')) return
      e.preventDefault()
      zoomBy(e.deltaY < 0 ? 1 : -1, e.clientX, e.clientY)
    }
    port.addEventListener('wheel', wheel, { passive: false })
    return () => {
      port.removeEventListener('wheel', wheel)
    }
  }, [zoomBy])

  const onScroll = (): void => {
    const port = portRef.current
    if (!port || !here) return
    if (Math.abs(placed.current.top - port.scrollTop) < 1 && Math.abs(placed.current.left - port.scrollLeft) < 1) return
    const next = continuous ? pageAtCenter(port, index) : index
    placed.current = { left: port.scrollLeft, top: port.scrollTop }
    focus.current = focusAt(port, next)
    if (next !== index) go(next)
    else onUserIntent()
  }
  const notice =
    state.layout?.local?.content === 'pages' && state.layout.local.textLayer === 'none'
      ? t('reader.pdf.noTextBook')
      : here?.kind === 'text' && !here.text.trim()
        ? t('reader.pdf.noTextListen')
        : null

  return (
    <div className="novel-pdf-stage">
      <div role="toolbar" className="novel-pdf-tools" aria-label={t('reader.pdf.toolbar')}>
        <div className="novel-pdf-controls">
          <button type="button" aria-label={t('reader.pagePrev')} disabled={index === 0} onClick={() => go(index - 1)}>
            <Icon name="left" />
          </button>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const input = e.currentTarget.querySelector('input')
              if (input) {
                go(input.valueAsNumber - 1)
                input.value = String(index + 1)
              }
            }}
          >
            <input
              key={index}
              type="number"
              inputMode="numeric"
              min={1}
              max={total}
              required
              defaultValue={index + 1}
              aria-label={t('reader.pdf.jump')}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => {
                e.currentTarget.value = String(index + 1)
              }}
            />
          </form>
          <span>/ {total}</span>
          <button
            type="button"
            aria-label={t('reader.pageNext')}
            disabled={index + 1 >= total}
            onClick={() => go(index + 1)}
          >
            <Icon name="right" />
          </button>
        </div>
        <div className="novel-pdf-controls">
          <button
            type="button"
            aria-label={t('reader.pdf.zoomOut')}
            disabled={plan.zoom <= PDF_ZOOM.min}
            onClick={() => zoomBy(-1)}
          >
            −
          </button>
          <button
            type="button"
            aria-label={t('reader.pdf.resetZoom')}
            onClick={() => session.configureLayout({ pdf: { zoom: 100 } })}
          >
            {plan.zoom}%
          </button>
          <button
            type="button"
            aria-label={t('reader.pdf.zoomIn')}
            disabled={plan.zoom >= PDF_ZOOM.max}
            onClick={() => zoomBy(1)}
          >
            +
          </button>
        </div>
        <div className="novel-pdf-controls">
          <button
            type="button"
            aria-pressed={plan.fit === 'width' && plan.zoom === 100}
            onClick={() => session.configureLayout({ pdf: { fit: 'width', zoom: 100 } })}
          >
            {t('reader.pdf.fitWidth')}
          </button>
          <button
            type="button"
            aria-pressed={plan.fit === 'page' && plan.zoom === 100}
            onClick={() => session.configureLayout({ pdf: { fit: 'page', zoom: 100 } })}
          >
            {t('reader.pdf.fitPage')}
          </button>
        </div>
      </div>
      {notice && (
        <div role="status" className="novel-pdf-notice">
          {notice}
        </div>
      )}
      <div
        ref={portRef}
        className="novel-pdf-port"
        data-novel-fit={plan.fit}
        tabIndex={0}
        role="region"
        aria-label={t('reader.pdf.toolbar')}
        onScroll={onScroll}
        onPointerDown={(e) => {
          moved.current = false
          if (
            e.pointerType === 'touch' ||
            e.button !== 0 ||
            !(e.target instanceof Element) ||
            !e.target.closest('[data-novel-page]')
          )
            return
          drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY }
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (!start || start.id !== e.pointerId || !(e.buttons & 1)) return
          const dx = start.x - e.clientX
          const dy = start.y - e.clientY
          if (!moved.current && Math.hypot(dx, dy) < 4) return
          if (!moved.current) e.currentTarget.setPointerCapture(start.id)
          moved.current = true
          // 连续翻页会增删首尾页并补偿滚动位置，不能再用按下时的绝对偏移。
          e.currentTarget.scrollLeft += dx
          e.currentTarget.scrollTop += dy
          start.x = e.clientX
          start.y = e.clientY
        }}
        onPointerUp={() => {
          drag.current = null
        }}
        onPointerCancel={() => {
          drag.current = null
        }}
        onClickCapture={(e) => {
          if (moved.current && e.detail > 0) {
            e.preventDefault()
            e.stopPropagation()
            moved.current = false
          }
        }}
      >
        <div className="novel-pdf-strip" style={{ '--novel-pdf-factor': plan.zoom / 100 } as CSSProperties}>
          {!here && !state.error && <div role="status">{t('common.loading')}</div>}
          {here &&
            visible.map((i) => {
              const content = chapters[i]
              if (!content) return null
              const page = content.kind === 'text' && content.pdfPage
              if (!page)
                return (
                  <div key={i} role="alert">
                    {t('reader.pdf.missing')}
                  </div>
                )
              return (
                <div
                  className="novel-pdf-sheet"
                  key={i}
                  data-novel-page={i}
                  style={{ '--novel-pdf-ratio': page.width / page.height } as CSSProperties}
                >
                  <PdfPageView
                    page={page}
                    name={displayChapterTitle(toc?.[i]?.name, i, t)}
                    bookKey={bookKey}
                    view={view}
                  />
                </div>
              )
            })}
        </div>
      </div>
    </div>
  )
}
