import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useCopy } from '../../copy/index.js'
import { copyText } from '../../app/util.js'
import type { MoyuMarkdownBlock, MoyuMarkdownInline } from '../markdown.js'
import { parseMoyuMarkdown } from '../markdown.js'
import { MoyuTooltip } from './moyu-tooltip.js'

/* ── 文档预览：PathLabel + PreviewFrame 头 + CodeBlock（带行号）/ MarkdownBody ── */

function Inline({ inlines }: { inlines: MoyuMarkdownInline[] }): ReactNode {
  return (
    <>
      {inlines.map((inline, index) => {
        if (inline.kind === 'code') return <code key={index}>{inline.text}</code>
        if (inline.kind === 'strong') return <strong key={index}>{inline.text}</strong>
        return <span key={index}>{inline.text}</span>
      })}
    </>
  )
}

/** README 源文 → 宿主 MarkdownBody 排版口径的块级渲染。 */
export function MoyuMarkdownView({ source }: { source: string }): ReactNode {
  const blocks = parseMoyuMarkdown(source)
  return (
    <div className="novel-moyu-md">
      {blocks.map((block, index) => <MarkdownBlock key={index} block={block} />)}
    </div>
  )
}

function MarkdownBlock({ block }: { block: MoyuMarkdownBlock }): ReactNode {
  if (block.kind === 'hr') return <hr className="novel-moyu-md-hr" />
  if (block.kind === 'code') return <pre className="novel-moyu-md-pre">{block.text}</pre>
  if (block.kind === 'heading') {
    const inlines = <Inline inlines={block.inlines} />
    switch (block.level) {
      case 1: return <h1 className="novel-moyu-md-h1">{inlines}</h1>
      case 2: return <h2 className="novel-moyu-md-h2">{inlines}</h2>
      case 3: return <h3 className="novel-moyu-md-h3">{inlines}</h3>
      default: return <h4 className="novel-moyu-md-h4">{inlines}</h4>
    }
  }
  if (block.kind === 'quote') return <blockquote className="novel-moyu-md-quote"><Inline inlines={block.inlines} /></blockquote>
  if (block.kind === 'list') {
    return (
      <ul className="novel-moyu-md-list">
        {block.items.map((item, index) => <li key={index}><Inline inlines={item} /></li>)}
      </ul>
    )
  }
  return <p className="novel-moyu-md-p"><Inline inlines={block.inlines} /></p>
}

/** 宿主 PathLabel：12px UI 字体，目录段 tertiary、文件名 primary；仅真实溢出时才加左缘渐隐。 */
export function PathLabel({ path, dir, name }: { path: string; dir?: string; name?: string }): ReactNode {
  const outerRef = useRef<HTMLSpanElement | null>(null)
  const innerRef = useRef<HTMLSpanElement | null>(null)
  const [clipped, setClipped] = useState(false)

  const slash = path.lastIndexOf('/')
  const resolvedDir = dir ?? (slash >= 0 ? path.slice(0, slash + 1) : '')
  const resolvedName = name ?? (slash >= 0 ? path.slice(slash + 1) : path)

  useEffect(() => {
    const outer = outerRef.current
    const inner = innerRef.current
    if (outer === null || inner === null) return
    const check = (): void => {
      setClipped(inner.offsetWidth > outer.clientWidth)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    ro.observe(outer)
    ro.observe(inner)
    return () => ro.disconnect()
  }, [resolvedDir, resolvedName])

  return (
    <MoyuTooltip label={path}>
      <span ref={outerRef} className="novel-moyu-path" data-path-clipped={clipped ? '' : undefined}>
        <span ref={innerRef} className="novel-moyu-path-text">
          {resolvedDir !== '' && <span className="novel-moyu-path-dir">{resolvedDir}</span>}
          <span className="novel-moyu-path-name">{resolvedName}</span>
        </span>
      </span>
    </MoyuTooltip>
  )
}

function WrapFillIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M10.9999 8C10.9999 6.89543 10.1046 6 9 6H4.5V5H9C10.6568 5 11.9999 6.34315 11.9999 8C11.9999 9.65685 10.6568 11 9 11H6.20703L6.85351 11.6465L6.14648 12.3535L4.64652 10.8536C4.45126 10.6583 4.45126 10.3417 4.64652 10.1464L6.14648 8.64648L6.85351 9.35352L6.20703 10H9C10.1046 10 10.9999 9.10457 10.9999 8Z" />
      <path d="M2 15H1V1H2V15Z" />
      <path d="M15 15H14V1H15V15Z" />
    </svg>
  )
}

function NowrapFillIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 15H1V1H2V15Z" />
      <path d="M12.3535 7.64645C12.5487 7.84171 12.5487 8.15829 12.3535 8.35355L9.85352 10.8535L9.14648 10.1465L10.793 8.5H3.5V7.5H10.793L9.14648 5.85352L9.85352 5.14648L12.3535 7.64645Z" />
      <path d="M15 15H14V1H15V15Z" />
    </svg>
  )
}

function FolderOpenIcon(): ReactNode {
  return (
    <svg className="novel-moyu-svg-fill" viewBox="0 0 16 16" aria-hidden="true">
      <path
        opacity="0.16"
        d="M12.9999 5.59641H4.03425C3.54167 5.59641 3.12257 5.95532 3.04628 6.44201L2.09427 12.5142C1.99923 13.1204 2.46787 13.668 3.08152 13.668H12.9999C13.5521 13.668 13.9999 13.2203 13.9999 12.668V6.59641C13.9999 6.04412 13.5521 5.59641 12.9999 5.59641Z"
      />
      <path d="M1.32929 14.0419C1.1684 13.6213 1.07727 12.9317 1.24554 12.1602L2.54822 6.18792C2.69973 5.49326 3.31478 4.99805 4.02576 4.99805H12.9999C13.8351 4.99812 14.5119 5.67498 14.512 6.51019V12.6684C14.512 13.5037 13.8352 14.1815 12.9999 14.1816H1.59496C1.47709 14.1816 1.37144 14.1519 1.32929 14.0419ZM12.9999 13.1816C13.2836 13.1815 13.512 12.9522 13.512 12.6684V6.51019C13.5119 6.22645 13.2836 5.99812 12.9999 5.99805H4.02576C3.78481 5.99805 3.57678 6.16601 3.52527 6.40179L2.22253 12.3741C2.12926 12.8017 2.16207 13.063 2.18976 13.1816H12.9999Z" />
      <path d="M3.15364 1.32715H5.70268C6.02899 1.32719 6.34581 1.43425 6.60544 1.63184L8.04057 2.72461C8.12286 2.78717 8.22325 2.82129 8.3267 2.82129H12.6333C13.4618 2.82136 14.1333 3.49283 14.1333 4.32129V5.49805H13.1333V4.32129C13.1333 4.04529 12.9093 3.82136 12.6333 3.82129H8.3267C8.00674 3.82129 7.6961 3.71588 7.44144 3.52246L6.00626 2.42969C5.91889 2.36325 5.81244 2.32719 5.70268 2.32715H3.15364C2.80151 2.32724 2.51594 2.61269 2.51586 2.96484V10.6774L1.5159 14.0846C1.5159 14.0846 1.5159 13.4622 1.5159 12.4622V2.96484C1.51598 2.06057 2.24938 1.32724 3.15364 1.32715Z" />
    </svg>
  )
}

function CopyIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="1.52075" y="4.07373" width="10.3932" height="10.3932" rx="2" />
      <path d="M11.9792 1.53296C13.36 1.53296 14.4792 2.65225 14.4792 4.03296V9.42847C14.4792 10.3756 13.9521 11.1987 13.1755 11.6228V10.3298C13.3652 10.0787 13.4792 9.7674 13.4792 9.42847V4.03296C13.4792 3.20453 12.8077 2.53296 11.9792 2.53296H6.58374C6.27966 2.53301 5.99684 2.6235 5.7605 2.77905H4.42358C4.85652 2.03463 5.66056 1.53304 6.58374 1.53296H11.9792Z" />
    </svg>
  )
}

function CheckIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4" />
    </svg>
  )
}

function OpenReaderIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6.5 3.5H3.5C2.94772 3.5 2.5 3.94772 2.5 4.5V12.5C2.5 13.0523 2.94772 13.5 3.5 13.5H11.5C12.0523 13.5 12.5 13.0523 12.5 12.5V9.5" />
      <path d="M9.5 2.5H13.5V6.5" />
      <path d="M13.5 2.5L7.5 8.5" />
    </svg>
  )
}

/** 预览面板：宿主 PreviewFrame 头（PathLabel + 视图切换 + 换行 + 目录树切换）+ CodeBlock/Markdown 体。 */
export function MoyuPreviewPane({ path, markdown, text, lang, loaded = true, onOpenInReader, onToggleTree }: {
  path: string
  /** README 的 Markdown 源文；与 `text` 二选一。 */
  markdown?: string
  /** 章节真文本（默认走带行号的代码视图）。 */
  text?: string
  /** 代码视图工具栏的语言标记；缺省按章节的 TypeScript。 */
  lang?: string
  /** 章节正文是否已在阅读会话里载入：未载入且没有文本时给空态，不假装本章是空的。 */
  loaded?: boolean
  /** 「在阅读器打开」：只有章节预览有这一格（README 没有可打开的章）。 */
  onOpenInReader?: () => void
  onToggleTree?: () => void
}): ReactNode {
  const t = useCopy()
  const isReadme = markdown !== undefined
  const [viewerMode, setViewerMode] = useState<'rich' | 'plain'>('rich')
  const [wrap, setWrap] = useState(true)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setViewerMode('rich')
  }, [path])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])

  const bodyText = markdown ?? text ?? ''
  const lines = bodyText.split('\n')
  const lineDigits = Math.max(2, String(lines.length).length)
  const viewerLabel = viewerMode === 'plain'
    ? t('reader.moyu.viewer.plain')
    : isReadme
      ? t('reader.moyu.viewer.markdown')
      : t('reader.moyu.viewer.code')

  return (
    <div className="novel-moyu-preview">
      <div className="novel-moyu-preview-head">
        <PathLabel path={path} />
        <MoyuTooltip label={t('reader.moyu.viewer.menuAria')}>
          <button
            type="button"
            className="novel-moyu-tool novel-moyu-viewer-tool"
            aria-label={t('reader.moyu.viewer.menuAria')}
            onClick={() => setViewerMode((mode) => mode === 'rich' ? 'plain' : 'rich')}
          >
            {viewerLabel}
          </button>
        </MoyuTooltip>
        {!isReadme && viewerMode === 'rich' && (
          <MoyuTooltip label={wrap ? t('reader.moyu.nowrap') : t('reader.moyu.wrap')}>
            <button
              type="button"
              className="novel-moyu-tool"
              aria-pressed={wrap}
              aria-label={wrap ? t('reader.moyu.nowrap') : t('reader.moyu.wrap')}
              onClick={() => setWrap((value) => !value)}
            >
              {wrap ? <NowrapFillIcon /> : <WrapFillIcon />}
            </button>
          </MoyuTooltip>
        )}
        {onOpenInReader !== undefined && (
          <MoyuTooltip label={t('reader.moyu.openInReader')}>
            <button
              type="button"
              className="novel-moyu-tool"
              aria-label={t('reader.moyu.openInReader')}
              onClick={onOpenInReader}
            >
              <OpenReaderIcon />
            </button>
          </MoyuTooltip>
        )}
        {onToggleTree !== undefined && (
          <MoyuTooltip label={t('reader.moyu.toggleTree')}>
            <button
              type="button"
              className="novel-moyu-tool novel-moyu-nav-toggle"
              aria-label={t('reader.moyu.toggleTree')}
              onClick={onToggleTree}
            >
              <FolderOpenIcon />
            </button>
          </MoyuTooltip>
        )}
      </div>
      <div className={`novel-moyu-preview-body${!isReadme && viewerMode === 'rich' ? ' is-code' : ''}`}>
        {!isReadme && !loaded && bodyText.trim() === '' ? (
          <p className="novel-moyu-preview-empty">{t('reader.moyu.preview.chapterEmpty')}</p>
        ) : viewerMode === 'plain' ? (
          <pre className="novel-moyu-preview-text">{bodyText}</pre>
        ) : isReadme ? (
          <MoyuMarkdownView source={markdown} />
        ) : (
          <>
            <div className="novel-moyu-code-toolbar">
              <span className="novel-moyu-code-lang">{lang ?? t('reader.moyu.code.langTs')}</span>
              <MoyuTooltip label={copied ? t('reader.moyu.copied') : t('reader.moyu.copy')}>
                <button
                  type="button"
                  className="novel-moyu-code-action"
                  aria-label={copied ? t('reader.moyu.copied') : t('reader.moyu.copy')}
                  onClick={() => { void copyText(bodyText).then((ok) => { if (ok) setCopied(true) }) }}
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </button>
              </MoyuTooltip>
            </div>
            <div className="novel-moyu-code-scroll">
              <pre
                className="novel-moyu-code-pre"
                data-wrap={wrap ? 'true' : 'false'}
                style={{ '--novel-line-num-w': `${lineDigits}ch` } as CSSProperties}
              >
                <code>
                  {lines.map((line, index) => (
                    <span className="line" key={index}>{line}</span>
                  ))}
                </code>
              </pre>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
