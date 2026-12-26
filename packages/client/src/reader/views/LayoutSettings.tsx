import { useId, type CSSProperties, type ReactNode } from 'react'
import { useCopy } from '../../copy/index.js'
import { setPref } from '../../app/store.js'
import { rangePercent } from '../../app/util.js'
import { FONT_STEPS, LINE_HEIGHT_RANGE, MEASURES } from '../prefs-ui.js'
import { PDF_DEFAULTS, PDF_ZOOM, PARAGRAPH_GAP, type TextStyle, type PdfPrefs } from '../reading-layout.js'
import type { ReaderSession } from '../reader-session.js'

/** 文档与小说共用字号、行距和宽度控件。生效值和写口成对传入，文档独有设置只在文档排版呈现。 */
export function TypesetSettings({
  session,
  prefs,
  setTextStyle,
  onSwitch,
}: {
  session: ReaderSession | undefined
  prefs: TextStyle
  setTextStyle: (patch: Partial<TextStyle>) => void
  onSwitch: () => void
}): ReactNode {
  const t = useCopy()
  const layout = session?.state.layout
  const doc = layout?.plan.view === 'document' ? layout.plan : null
  const lhId = useId()
  const gapId = useId()
  const step = (delta: number): void => {
    const i = FONT_STEPS.indexOf(prefs.fontSize)
    const at = Math.min(FONT_STEPS.length - 1, Math.max(0, (i === -1 ? 3 : i) + delta))
    const next = FONT_STEPS.at(at)
    if (next !== undefined) setTextStyle({ fontSize: next })
  }

  const measureIdxRaw = MEASURES.findIndex((m) => m.px === prefs.measure)

  return (
    <>
      {layout?.local?.content === 'rich' && (
        <section className="novel-setting-section">
          <div className="novel-setting-title">{t('reader.layout')}</div>
          <div
            className="novel-rdr-seg"
            role="group"
            aria-label={t('reader.layout')}
            style={{ '--novel-seg-count': '2', '--novel-seg-index': doc ? '0' : '1' } as CSSProperties}
          >
            <span className="novel-rdr-seg-thumb" aria-hidden="true" />
            {(['document', 'novel'] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className={layout.plan.view === choice ? 'on' : undefined}
                aria-pressed={layout.plan.view === choice}
                onClick={() => {
                  onSwitch()
                  session?.configureLayout({ choice })
                }}
              >
                {t(choice === 'document' ? 'reader.document' : 'reader.novel')}
              </button>
            ))}
          </div>
          <div className="novel-note-sm">{t('reader.layoutHint')}</div>
        </section>
      )}
      <section className="novel-setting-section">
        <div className="novel-setting-title">
          {doc
            ? t('reader.documentPrefs', {
                format: doc.format === 'markdown' ? t('shelf.markdown') : doc.format.toUpperCase(),
              })
            : t('reader.prefs.typography')}
        </div>
        <div className="novel-setting-row">
          <span className="novel-setting-row-label">{t('reader.fontSizeCurrent', { size: prefs.fontSize })}</span>
          <div className="novel-stepper">
            <button
              type="button"
              onClick={() => step(-1)}
              disabled={prefs.fontSize <= (FONT_STEPS[0] ?? 12)}
              aria-label={t('reader.fontSizeDown')}
            >
              A−
            </button>
            <span>{prefs.fontSize}px</span>
            <button
              type="button"
              onClick={() => step(1)}
              disabled={prefs.fontSize >= (FONT_STEPS.at(-1) ?? 28)}
              aria-label={t('reader.fontSizeUp')}
            >
              A＋
            </button>
          </div>
        </div>

        <div className="novel-setting-row">
          <label className="novel-setting-row-label" htmlFor={lhId}>
            {t('reader.lineHeight')}
          </label>
          <div className="novel-range-ctl">
            <input
              id={lhId}
              type="range"
              className="novel-rdr-range"
              min={LINE_HEIGHT_RANGE.min}
              max={LINE_HEIGHT_RANGE.max}
              step={LINE_HEIGHT_RANGE.step}
              value={prefs.lineHeight}
              style={
                {
                  '--novel-range-fill': rangePercent(prefs.lineHeight, LINE_HEIGHT_RANGE.min, LINE_HEIGHT_RANGE.max),
                } as CSSProperties
              }
              onChange={(e) => setTextStyle({ lineHeight: Number(e.target.value) })}
            />
            <output htmlFor={lhId}>{prefs.lineHeight.toFixed(1)}</output>
          </div>
        </div>

        <div className="novel-setting-sublabel">{t('reader.measureCurrent', { n: prefs.measure })}</div>
        <div
          className="novel-rdr-seg"
          role="group"
          aria-label={t('reader.measureCurrent', { n: prefs.measure })}
          style={
            {
              '--novel-seg-count': String(MEASURES.length),
              '--novel-seg-index': String(Math.max(0, measureIdxRaw)),
            } as CSSProperties
          }
        >
          {measureIdxRaw >= 0 && <span className="novel-rdr-seg-thumb" aria-hidden="true" />}
          {MEASURES.map((m) => (
            <button
              key={m.px}
              type="button"
              className={prefs.measure === m.px ? 'on' : undefined}
              aria-pressed={prefs.measure === m.px}
              onClick={() => setTextStyle({ measure: m.px })}
            >
              {t(m.labelKey)}
            </button>
          ))}
        </div>
        {doc && (
          <>
            <div className="novel-setting-row">
              <label className="novel-setting-row-label" htmlFor={gapId}>
                {t('reader.paragraphGap')}
              </label>
              <div className="novel-range-ctl">
                <input
                  id={gapId}
                  type="range"
                  className="novel-rdr-range"
                  {...PARAGRAPH_GAP}
                  value={doc.style.paragraphGap}
                  style={
                    {
                      '--novel-range-fill': rangePercent(doc.style.paragraphGap, PARAGRAPH_GAP.min, PARAGRAPH_GAP.max),
                    } as CSSProperties
                  }
                  onChange={(e) => session?.configureLayout({ document: { paragraphGap: Number(e.target.value) } })}
                />
                <output htmlFor={gapId}>{doc.style.paragraphGap.toFixed(1)}em</output>
              </div>
            </div>
            {doc.format !== 'docx' && (
              <label className="novel-switch-row">
                <span className="novel-switch-copy">{t('reader.wrapCode')}</span>
                <span className="novel-rdr-switch">
                  <input
                    type="checkbox"
                    className="novel-rdr-switch-input"
                    checked={doc.style.wrapCode}
                    onChange={(e) => session?.configureLayout({ document: { wrapCode: e.target.checked } })}
                  />
                  <span data-novel-switch-track className="novel-rdr-switch-track" aria-hidden="true" />
                </span>
              </label>
            )}
          </>
        )}
      </section>
    </>
  )
}

export function MoyuButton({ onClose }: { onClose: (() => void) | undefined }): ReactNode {
  const t = useCopy()
  return (
    <section className="novel-setting-section">
      <button
        type="button"
        className="novel-btn sm"
        onClick={() => {
          setPref({ readingMode: 'moyu' })
          onClose?.()
        }}
      >
        {t('prefs.readingMode.moyu')}
      </button>
    </section>
  )
}

export function PdfSettings({
  session,
  plan,
  onClose,
}: {
  session: ReaderSession
  plan: PdfPrefs
  onClose: (() => void) | undefined
}): ReactNode {
  const t = useCopy()
  const zoomId = useId()
  return (
    <div className="novel-prefs-body">
      <section className="novel-setting-section">
        <div className="novel-setting-title">{t('reader.pdf.toolbar')}</div>
        <div className="novel-setting-sublabel">{t('reader.readingMode')}</div>
        <div
          className="novel-rdr-seg"
          role="group"
          aria-label={t('reader.readingMode')}
          style={{ '--novel-seg-count': '2', '--novel-seg-index': plan.mode === 'single' ? '0' : '1' } as CSSProperties}
        >
          <span className="novel-rdr-seg-thumb" aria-hidden="true" />
          {(['single', 'continuous'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={plan.mode === mode}
              className={plan.mode === mode ? 'on' : undefined}
              onClick={() => session.configureLayout({ pdf: { mode } })}
            >
              {t(mode === 'single' ? 'reader.pdf.single' : 'reader.pdf.continuous')}
            </button>
          ))}
        </div>
        <div className="novel-setting-sublabel">{t('reader.pdf.fit')}</div>
        <div className="novel-rdr-pills" role="group" aria-label={t('reader.pdf.fit')}>
          {(['page', 'width'] as const).map((fit) => (
            <button
              key={fit}
              type="button"
              aria-pressed={plan.fit === fit}
              className={plan.fit === fit ? 'novel-rdr-pill on' : 'novel-rdr-pill'}
              onClick={() => session.configureLayout({ pdf: { fit, zoom: 100 } })}
            >
              {t(fit === 'width' ? 'reader.pdf.fitWidth' : 'reader.pdf.fitPage')}
            </button>
          ))}
        </div>
        <div className="novel-setting-row">
          <label className="novel-setting-row-label" htmlFor={zoomId}>
            {t('reader.pdf.zoom')}
          </label>
          <div className="novel-range-ctl">
            <input
              id={zoomId}
              type="range"
              className="novel-rdr-range"
              {...PDF_ZOOM}
              value={plan.zoom}
              style={{ '--novel-range-fill': rangePercent(plan.zoom, PDF_ZOOM.min, PDF_ZOOM.max) } as CSSProperties}
              onChange={(e) => session.configureLayout({ pdf: { zoom: Number(e.target.value) } })}
            />
            <output htmlFor={zoomId}>{plan.zoom}%</output>
          </div>
        </div>
        <div className="novel-note-sm">{t('reader.pdf.hint')}</div>
      </section>
      <MoyuButton onClose={onClose} />
      <div className="novel-prefs-reset-row">
        <button
          type="button"
          className="novel-prefs-reset"
          onClick={() => session.configureLayout({ pdf: PDF_DEFAULTS })}
        >
          {t('reader.pdf.reset')}
        </button>
      </div>
    </div>
  )
}
