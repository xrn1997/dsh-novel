import { Icon } from '../ui/icons.js'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useCopy } from '../copy/index.js'
import { useStore } from '../app/store.js'
import { castCapsuleOf, lineOf, listenFaceOf, miniSegmentLabel, rateLabel } from './listen-readout.js'
import { ChapterSeek, RingPlay } from './mini-parts.js'
import { useTimerReadout } from './use-timer-readout.js'
import { pushError } from '../app/transient.js'
import { skipParagraph, stopListening, ttsPlayer } from './player.js'
import { listenErrorReporter, runListen } from './listen-actions.js'
import { TtsCastCapsule } from './TtsCastCapsule.js'

/**
 * 展开形态：顶行身份钮 + 设置钮 / 正文区 / 运输行 / 底行读数。
 *
 * 身份钮同时是**移动拖面**与**收起钮**：位移 ≥ 8px 算拖动，否则算点击；正文区也是拖面但点击无动作
 * （避免误收起）。设置钮、正文里的「看全文」、章内进度条都是真控件，从它们起手不拖也不 resize。
 * 高度由现场值槽给（`--novel-tts-panel-h`），正文区吃掉剩余高度、装不下的那一截挂「看全文 →」；
 * 浮窗仍不滚动、不翻页。
 */
export interface TtsMiniPanelProps {
  /** 设置卡（设置主视图 / 演员表）是否开着：只决定设置钮的回显，卡片本身由浮窗根层居中渲染。 */
  settingsOpen: boolean
  onOpenCast: () => void
  onToggleSettings: () => void
  onCollapse: () => void
  onBackToReader: () => void
  onDragPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  onHeaderKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
}

export function TtsMiniPanel({
  settingsOpen,
  onOpenCast,
  onToggleSettings,
  onCollapse,
  onBackToReader,
  onDragPointerDown,
  onHeaderKeyDown,
}: TtsMiniPanelProps): ReactNode {
  const t = useCopy()
  const st = useStore(ttsPlayer)
  const face = listenFaceOf(st)
  const line = lineOf(st)
  const timer = useTimerReadout(st, t)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [truncated, setTruncated] = useState(false)
  const report = listenErrorReporter(t, pushError)
  const skip = (delta: 1 | -1): void => {
    runListen(skipParagraph(delta), report)
  }
  const sub = `${st.title} · ${t('tts.mini.chapter', { n: st.chapterIndex + 1 })}`
  const showFoot = face.hasSegments || st.rate !== 1 || timer.counting
  const castCapsule = castCapsuleOf(st, t)

  // 截断判据取实际几何（字数估算会撒谎）：换段、换尺寸都会重跑；没有 ResizeObserver 的宿主只量一次。
  useEffect(() => {
    const el = bodyRef.current
    if (el === null) return
    const measure = (): void => {
      setTruncated(el.scrollHeight > el.clientHeight + 1)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [line])

  return (
    <div data-novel-mini-surface className="novel-tts-mini-panel">
      <div className="novel-tts-mini-head">
        <button
          type="button"
          className="novel-tts-mini-id"
          data-drag="1"
          aria-label={`${t('tts.mini.collapse')} · ${sub}`}
          title={t('tts.mini.dragHint')}
          onPointerDown={onDragPointerDown}
          onKeyDown={onHeaderKeyDown}
          onClick={onCollapse}
        >
          <span className="novel-tts-mini-title">{sub}</span>
          <span className="novel-tts-mini-chev" aria-hidden="true">
            <Icon name="down" />
          </span>
        </button>
        {castCapsule !== null && <TtsCastCapsule capsule={castCapsule} compact onClick={onOpenCast} />}
        <button
          type="button"
          className={settingsOpen ? 'novel-tts-ictl sm novel-tts-on' : 'novel-tts-ictl sm'}
          aria-label={t('tts.settings')}
          title={t('tts.settings')}
          aria-expanded={settingsOpen}
          onClick={onToggleSettings}
        >
          <Icon name="settings" />
        </button>
      </div>
      <div
        ref={bodyRef}
        className={face.hasSegments ? 'novel-tts-mini-body' : 'novel-tts-mini-body empty'}
        data-drag="1"
        onPointerDown={onDragPointerDown}
      >
        {line === null ? t('tts.emptyChapter') : line}
        {truncated && line !== null ? (
          <button type="button" className="novel-tts-mini-more" onClick={onBackToReader}>
            {t('tts.mini.viewAll')}
          </button>
        ) : null}
      </div>
      {/* 连败暂停的可见读数：与阅读器条同一份投影、同一份文案键；真开口后停因清零即消失。 */}
      {face.failedHint !== null ? (
        <div className="novel-tts-fail" role="status">
          {t('tts.failedHint', { n: face.failedHint })}
        </div>
      ) : null}
      <div data-novel-mini-controls className="novel-tts-mini-acts">
        <button
          type="button"
          className="novel-tts-ictl"
          aria-label={t('tts.mini.backToReader')}
          title={t('tts.mini.backToReader')}
          onClick={onBackToReader}
        >
          <Icon name="book" />
        </button>
        <button
          type="button"
          className="novel-tts-ictl"
          aria-label={t('tts.prevParagraph')}
          title={t('tts.prevParagraph')}
          onClick={() => {
            skip(-1)
          }}
        >
          <Icon name="previous" />
        </button>
        <RingPlay />
        <button
          type="button"
          className="novel-tts-ictl"
          aria-label={t('tts.nextParagraph')}
          title={t('tts.nextParagraph')}
          onClick={() => {
            skip(1)
          }}
        >
          <Icon name="next" />
        </button>
        <button
          type="button"
          className="novel-tts-ictl quiet"
          aria-label={t('tts.stop')}
          title={t('tts.stop')}
          onClick={stopListening}
        >
          <Icon name="stop" />
        </button>
      </div>
      {showFoot ? (
        <div data-novel-mini-progress className="novel-tts-mini-foot">
          {st.rate !== 1 ? <span className="novel-tts-ro">{rateLabel(st, t)}</span> : null}
          {face.hasSegments ? <span className="novel-tts-ro">{miniSegmentLabel(st, t)}</span> : null}
          <ChapterSeek />
          {timer.counting ? <span className="novel-tts-ro">{timer.label}</span> : null}
        </div>
      ) : null}
    </div>
  )
}
