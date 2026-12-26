import { type CSSProperties, type ReactNode, useMemo, useState } from 'react'
import { resourceUrl, type ChapterContent, type PdfPage } from '@dsh-novel/shared/wire.js'
import { useCopy } from '../../copy/index.js'
import { Dialog } from '../../ui/dialog.js'
import { Icon } from '../../ui/icons.js'
import type { PageActions } from '../reading-layout.js'

interface Sheet {
  src: string
  name: string
}
export interface PdfPresentation {
  expand: (sheet: Sheet) => void
}

/** 纯呈现选择。切换版式不改章节内容，播放、导出、助手始终读取同一份文字层。 */
export function originalPage(content: ChapterContent | null): PdfPage | null {
  return content?.kind === 'text' && !content.text.trim() ? (content.pdfPage ?? null) : null
}

export function usePdfPresentation(bookKey: string, actions: PageActions, onSwitch: () => void) {
  const t = useCopy()
  const [selected, setSelected] = useState<(Sheet & { bookKey: string }) | null>(null)
  const { original, scan } = actions
  const view = useMemo<PdfPresentation>(
    () => ({
      expand: (sheet) => setSelected({ ...sheet, bookKey }),
    }),
    [bookKey],
  )
  const label = scan && original ? t('reader.pdf.noText') : t(original ? 'reader.pdf.reflow' : 'reader.pdf.original')
  const expanded = selected?.bookKey === bookKey
  return {
    view,
    expanded,
    button: actions.pdfPage ? (
      <button
        type="button"
        className="novel-rdr-ctl"
        aria-label={label}
        title={label}
        disabled={scan && original}
        onClick={onSwitch}
      >
        <Icon name={original && !scan ? 'book' : 'file'} />
        <span className="novel-rdr-label">
          {t(original && !scan ? 'reader.pdf.reflowShort' : 'reader.pdf.originalShort')}
        </span>
      </button>
    ) : null,
    dialog: expanded ? <PageDialog sheet={selected} onClose={() => setSelected(null)} /> : null,
  }
}

/** 原页按实际纵横比预占位置。加载失败就地重试，不重拉目录或重置读到的页。 */
export function PdfPageView({
  page,
  name,
  bookKey,
  view,
}: {
  page: PdfPage
  name: string
  bookKey: string
  view: PdfPresentation
}): ReactNode {
  const t = useCopy()
  const [failed, setFailed] = useState(false)
  const src = resourceUrl(bookKey, page.resourceId)
  const alt = t('reader.pdf.page', { name })
  return (
    <div className="novel-pdf-frame" style={{ '--novel-fig-ratio': page.width / page.height } as CSSProperties}>
      {failed ? (
        <div role="alert" className="novel-pdf-error">
          {t('reader.pdf.failed')}
          <button type="button" className="novel-btn sm" onClick={() => setFailed(false)}>
            {t('common.retry')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="novel-pdf-page"
          aria-label={t('reader.pdf.enlarge', { name })}
          onClick={() => view.expand({ src, name: alt })}
        >
          <img
            src={src}
            width={page.width}
            height={page.height}
            alt={alt}
            draggable={false}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        </button>
      )}
    </div>
  )
}

/** 弹层在翻页裁剪盒之外，键盘、焦点恢复和 Esc 复用阅读器的模态契约。 */
function PageDialog({ sheet, onClose }: { sheet: Sheet; onClose: () => void }): ReactNode {
  const t = useCopy()
  const [zoom, setZoom] = useState(150)
  return (
    <Dialog
      title={sheet.name}
      variant="wide"
      onClose={onClose}
      actions={
        <>
          <button type="button" className="novel-btn sm" disabled={zoom <= 100} onClick={() => setZoom(zoom - 50)}>
            {t('reader.pdf.zoomOut')}
          </button>
          <output>{zoom}%</output>
          <button type="button" className="novel-btn sm" disabled={zoom >= 400} onClick={() => setZoom(zoom + 50)}>
            {t('reader.pdf.zoomIn')}
          </button>
          <button type="button" className="novel-btn sm primary" onClick={onClose}>
            {t('common.close')}
          </button>
        </>
      }
    >
      <div className="novel-pdf-zoom" tabIndex={0} role="region" aria-label={sheet.name}>
        <img src={sheet.src} alt={sheet.name} style={{ '--novel-pdf-scale': zoom / 100 } as CSSProperties} />
      </div>
    </Dialog>
  )
}
