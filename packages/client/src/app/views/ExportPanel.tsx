import { Icon } from '../../ui/icons.js'
import type { CSSProperties, ReactNode } from 'react'
import type { LocalReading } from '@dsh-novel/shared/wire.js'
import { plural, useCopy } from '../../copy/index.js'
import type { ExportDraft, ExportPreset, RangeParse } from '../export-run.js'

const PRESETS: ReadonlyArray<{
  kind: ExportPreset
  labelKey: 'reader.export.all' | 'reader.export.rest' | 'reader.export.current'
}> = [
  { kind: 'all', labelKey: 'reader.export.all' },
  { kind: 'rest', labelKey: 'reader.export.rest' },
  { kind: 'current', labelKey: 'reader.export.current' },
]

/**
 * 本地书点选格式即下载整本，网络书可选章节范围。
 * 校验与范围推导归 export-run 的 validRangeOf / applyPreset / matchPreset，本面板只负责呈现。
 */
export function ExportPanel(props: {
  local?: LocalReading | null
  draft: ExportDraft
  activePreset: ExportPreset | null
  valid: RangeParse
  total: number
  running: boolean
  kb: number
  totalChapters: string
  onFrom: (v: string) => void
  onTo: (v: string) => void
  onPreset: (kind: ExportPreset) => void
  onConfirm: (original: boolean) => void
  onClose: () => void
  onCancel: () => void
  darkController: boolean
  hostThemed?: boolean
  zIndex: number
}): ReactNode {
  const t = useCopy()
  const local = props.local
  const heading = t(local ? 'reader.export.local' : 'reader.export.range')
  const format = local?.format === 'markdown' ? t('shelf.markdown') : local?.format.toUpperCase()
  const textHint =
    local?.content === 'pages'
      ? local.textLayer === 'some'
        ? 'reader.export.mixedPages'
        : 'reader.export.pdfText'
      : 'reader.export.textOnly'
  const valid = props.valid
  const activePreset = props.activePreset
  const presetIdx = activePreset === null ? -1 : PRESETS.findIndex((p) => p.kind === activePreset)

  return (
    <div
      data-novel-ctrl
      role="dialog"
      aria-label={heading}
      className={[
        props.hostThemed ? 'novel-prefs-host' : '',
        !props.hostThemed && props.darkController ? 'novel-dark' : '',
        'novel-prefs',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        position: 'absolute',
        right: props.hostThemed ? 20 : 12,
        top: props.hostThemed ? 64 : 52,
        zIndex: props.zIndex,
      }}
    >
      <div className="novel-panel-head">
        <span className="novel-panel-head-title">
          {heading}
          <span className="novel-panel-head-sub">
            {format
              ? t('reader.export.source', { format })
              : plural(t, props.total, 'reader.export.chapterCount.one', 'reader.export.chapterCount.other', {
                  total: props.total,
                })}
          </span>
        </span>
        <button
          type="button"
          className="novel-panel-close"
          aria-label={t('common.close')}
          title={t('common.close')}
          onClick={props.onClose}
        >
          <Icon name="close" size={12} />
        </button>
      </div>

      <div className="novel-export-body">
        {props.running ? (
          <>
            <div className="novel-export-progress">
              <div className="novel-export-bar streaming" aria-hidden="true">
                <i />
              </div>
              <div className="novel-export-meta">
                {props.totalChapters === ''
                  ? t('reader.export.runningBytes', { kb: props.kb })
                  : plural(t, Number(props.totalChapters), 'reader.export.running.one', 'reader.export.running.other', {
                      total: props.totalChapters,
                      kb: props.kb,
                    })}
              </div>
            </div>
            <div className="novel-export-actions">
              <button type="button" className="novel-btn" onClick={props.onCancel}>
                {t('reader.export.cancel')}
              </button>
              <button type="button" className="novel-btn" onClick={props.onClose}>
                {t('reader.export.collapse')}
              </button>
            </div>
          </>
        ) : format ? (
          <>
            <div className="novel-export-notice">
              <Icon name="info" />
              <span>
                {local?.format === 'html' && <>{t('reader.export.originalHtml')} </>}
                {t(textHint)}
              </span>
            </div>
            <div className="novel-export-actions novel-export-formats">
              <button type="button" className="novel-btn primary" onClick={() => props.onConfirm(true)}>
                <Icon name="download" size={15} />
                {t('reader.export.original', { format })}
              </button>
              <button type="button" className="novel-btn" onClick={() => props.onConfirm(false)}>
                <Icon name="download" size={15} />
                {t('reader.export.plain')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div
              className="novel-rdr-seg"
              role="group"
              aria-label={plural(t, props.total, 'reader.export.rangeTotal.one', 'reader.export.rangeTotal.other', {
                total: props.total,
              })}
              style={
                {
                  '--novel-seg-count': String(PRESETS.length),
                  '--novel-seg-index': String(Math.max(0, presetIdx)),
                } as CSSProperties
              }
            >
              {presetIdx >= 0 && <span className="novel-rdr-seg-thumb" aria-hidden="true" />}
              {PRESETS.map((p) => (
                <button
                  key={p.kind}
                  type="button"
                  className={activePreset === p.kind ? 'on' : undefined}
                  aria-pressed={activePreset === p.kind}
                  onClick={() => {
                    props.onPreset(p.kind)
                  }}
                >
                  {t(p.labelKey)}
                </button>
              ))}
            </div>

            <div className="novel-range-pair">
              <label className="novel-export-field">
                <span>{t('reader.export.startChapter')}</span>
                <input
                  type="number"
                  min={1}
                  max={props.total}
                  value={props.draft.from}
                  aria-label={t('reader.export.startChapter')}
                  aria-invalid={!valid.ok}
                  onChange={(e) => {
                    props.onFrom(e.target.value)
                  }}
                />
              </label>
              <span className="novel-range-dash" aria-hidden="true">
                —
              </span>
              <label className="novel-export-field">
                <span>{t('reader.export.endChapter')}</span>
                <input
                  type="number"
                  min={1}
                  max={props.total}
                  value={props.draft.to}
                  aria-label={t('reader.export.endChapter')}
                  aria-invalid={!valid.ok}
                  onChange={(e) => {
                    props.onTo(e.target.value)
                  }}
                />
              </label>
            </div>

            {!valid.ok && (
              <div className="novel-export-error" role="status">
                {t(valid.reason, { total: props.total })}
              </div>
            )}

            {/* 导出面只有文字：图文书的插图在投影里是占位文字（chapterContentToText），必须在确认前说明。 */}
            <div className="novel-export-notice">
              <Icon name="info" />
              <span>{t('reader.export.textOnly')}</span>
            </div>

            <div className="novel-export-actions">
              <button
                type="button"
                className="novel-btn primary"
                disabled={!valid.ok}
                onClick={() => props.onConfirm(false)}
              >
                <Icon name="download" size={15} />
                {t('reader.export.download')}
              </button>
              <button type="button" className="novel-btn" onClick={props.onClose}>
                {t('common.cancel')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
