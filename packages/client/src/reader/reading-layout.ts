import { LOCAL_SOURCE_ID, type ChapterContent, type LocalReading } from '@dsh-novel/shared/wire.js'
import { isScannedPdfPage } from '@dsh-novel/shared/chapter-text.js'
import type { Prefs, ReadingMode } from '../app/store.js'
import { ls, normalizeHex } from '../app/util.js'
import { FONT_STEPS, LINE_HEIGHT_RANGE, MEASURES, WHITE_PAPER } from './prefs-ui.js'

/** 架位只记住显式版式。排版值按文档格式共享，阅读位置仍由会话统一持有。 */
export type BookLayout = 'novel' | 'document' | 'pdf'
export type DocumentFormat = Extract<LocalReading, { content: 'rich' }>['format']
export type TextStyle = Pick<Prefs, 'fontSize' | 'lineHeight' | 'measure' | 'paperColor' | 'customPaperColor'>
export interface DocumentPrefs extends TextStyle {
  wrapCode: boolean
  paragraphGap: number
}

export interface PdfPrefs {
  mode: 'single' | 'continuous'
  fit: 'page' | 'width'
  zoom: number
}

export const PDF_DEFAULTS: PdfPrefs = { mode: 'single', fit: 'page', zoom: 100 }
export const PDF_ZOOM = { min: 50, max: 400, step: 25 } as const
const PDF_KEY = 'dsh-novel.pdf'

export type ReadingPlan =
  | { view: 'novel'; mode: 'scroll' | 'page' }
  | { view: 'document'; mode: 'scroll'; format: DocumentFormat; style: DocumentPrefs }
  | ({ view: 'pdf' } & PdfPrefs)
  | { view: 'moyu'; mode: 'moyu' }

export interface ReadingLayout {
  local: LocalReading | null
  plan: ReadingPlan
}

export const PARAGRAPH_GAP = { min: 0, max: 2, step: 0.1 } as const
export const DOCUMENT_DEFAULTS: DocumentPrefs = {
  fontSize: 18,
  lineHeight: 1.7,
  measure: 820,
  paperColor: WHITE_PAPER,
  customPaperColor: null,
  wrapCode: false,
  paragraphGap: 0.8,
}

function storedSettings(key: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(ls.getItem(key) ?? 'null')
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch {
    // 偏好可丢弃。不要用默认值覆盖另一窗口保存的内容。
  }
  return {}
}

function inRange(raw: unknown, range: { min: number; max: number }, fallback: number): number {
  return typeof raw === 'number' && raw >= range.min && raw <= range.max ? raw : fallback
}

function documentPrefs(format: DocumentFormat): DocumentPrefs {
  const saved = storedSettings(documentKey(format))
  const defaults = DOCUMENT_DEFAULTS
  return {
    fontSize: FONT_STEPS.find((size) => size === saved.fontSize) ?? defaults.fontSize,
    lineHeight: inRange(saved.lineHeight, LINE_HEIGHT_RANGE, defaults.lineHeight),
    measure: MEASURES.find(({ px }) => px === saved.measure)?.px ?? defaults.measure,
    paperColor: (typeof saved.paperColor === 'string' && normalizeHex(saved.paperColor)) || defaults.paperColor,
    customPaperColor: typeof saved.customPaperColor === 'string' ? normalizeHex(saved.customPaperColor) : null,
    wrapCode: typeof saved.wrapCode === 'boolean' ? saved.wrapCode : defaults.wrapCode,
    paragraphGap: inRange(saved.paragraphGap, PARAGRAPH_GAP, defaults.paragraphGap),
  }
}

const documentKey = (format: DocumentFormat): string => `dsh-novel.document.${format}`
const choiceKey = (bookKey: string): string => `dsh-novel.layout.${bookKey}`

export function forgetBookLayout(bookKey: string): void {
  ls.removeItem(choiceKey(bookKey))
}

export type LayoutChange = { choice: BookLayout } | { document: Partial<DocumentPrefs> } | { pdf: Partial<PdfPrefs> }

/** 所有变更都核对当前版式，防止过期控件把另一份偏好写坏。 */
export function changeLayout(
  layout: ReadingLayout,
  bookKey: string,
  mode: ReadingMode,
  content: ChapterContent | null,
  change: LayoutChange,
): ReadingLayout | null {
  const { local, plan } = layout
  if ('document' in change) {
    if (plan.view !== 'document') return null
    const style = { ...plan.style, ...change.document }
    ls.setItem(documentKey(plan.format), JSON.stringify(style))
    return { local, plan: { ...plan, style } }
  }
  if ('pdf' in change) {
    if (plan.view !== 'pdf') return null
    const { mode, fit, zoom } = { ...plan, ...change.pdf }
    ls.setItem(PDF_KEY, JSON.stringify({ mode, fit, zoom }))
    return { local, plan: { view: 'pdf', mode, fit, zoom } }
  }
  const { choice } = change
  const actions = pageActions(layout, content)
  if (actions.pdfPage) {
    if (choice === 'document' || (choice === 'novel' && !actions.canListen)) return null
    // 导航缺少格式时，只凭已到手的页切换，不据此推断整本书的文字覆盖。
    if (!local) return choice === 'pdf' ? { local, plan: pdfPlan() } : readingLayout(bookKey, local, mode)
  } else if (local?.content !== 'rich' || choice === 'pdf') return null
  ls.setItem(choiceKey(bookKey), choice)
  return readingLayout(bookKey, local, mode)
}

function pdfPlan(): ReadingPlan {
  const saved = storedSettings(PDF_KEY)
  return {
    view: 'pdf',
    mode: saved.mode === 'continuous' ? saved.mode : PDF_DEFAULTS.mode,
    fit: saved.fit === 'width' ? saved.fit : PDF_DEFAULTS.fit,
    zoom: inRange(saved.zoom, PDF_ZOOM, PDF_DEFAULTS.zoom),
  }
}

/** 摸鱼始终优先。明确切到小说排版才跟随全局翻页设置，扫描本不允许文字重排。 */
export function resolveReading(
  local: LocalReading | null,
  choice: string | null,
  mode: ReadingMode,
): BookLayout | 'moyu' {
  if (mode === 'moyu') return 'moyu'
  if (local?.content === 'pages') return choice === 'novel' && local.textLayer !== 'none' ? 'novel' : 'pdf'
  if (local?.content === 'rich' && (choice === 'document' || (choice !== 'novel' && local.format !== 'epub')))
    return 'document'
  return 'novel'
}

export function readingLayout(bookKey: string, local: LocalReading | null, mode: ReadingMode): ReadingLayout {
  const choice = local ? ls.getItem(choiceKey(bookKey)) : null
  const view = resolveReading(local, choice, mode)
  if (mode === 'moyu') return { local, plan: { view: 'moyu', mode } }
  if (view === 'pdf') return { local, plan: pdfPlan() }
  if (view === 'document' && local?.content === 'rich')
    return { local, plan: { view, mode: 'scroll', format: local.format, style: documentPrefs(local.format) } }
  return { local, plan: { view: 'novel', mode } }
}

export type PageActions = ReturnType<typeof pageActions>

export function pageActions(layout: ReadingLayout | null, content: ChapterContent | null, sourceId?: string) {
  // 旧目录响应可以不声明 local，但目录未到时不能先把本地书当小说改写全局偏好。
  const pending = sourceId === LOCAL_SOURCE_ID && !layout
  const page = content?.kind === 'text' && content.pdfPage ? content : null
  const pages = layout?.local?.content === 'pages' ? layout.local : null
  const imageOnly = pages?.textLayer === 'none'
  const scan = isScannedPdfPage(page)
  return {
    pending,
    original: layout?.plan.view === 'pdf',
    pdfPage: page !== null,
    imageOnly,
    scan,
    canListen: !pending && !imageOnly && !scan && (!pages || page !== null),
    canExport: !pending,
  }
}

export function typesetKey(plan: ReadingPlan | undefined, prefs: Prefs): string {
  if (plan?.view === 'document') {
    const { fontSize, lineHeight, measure, paragraphGap, wrapCode } = plan.style
    return `document:${fontSize}:${lineHeight}:${measure}:${paragraphGap}:${String(wrapCode)}`
  }
  return `${prefs.fontSize}:${prefs.lineHeight}:${prefs.measure}`
}
