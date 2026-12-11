/** 舞台的纯展示件：全书进度环、复制动作、过程披露行、标签、命中高亮与浮层外壳。
 *  从 `MoyuStage.tsx` 原样搬出，props 与渲染不变。 */
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import type { Translate } from '../../copy/index.js'
import { useDialogContract } from '../../ui/dialog.js'
import type { DurationPart } from '../stage-chrome.js'
import { CheckIcon, ChevronDownIcon, CopyIcon } from './moyu-icons.js'
import { MoyuTooltip } from './moyu-tooltip.js'

/** 千/万缩写（带 ~ 的估算读数；「万」档按万进位、k/M 档按百万进位，档位跟着单位符号走）。
 *  统计面板与文件坞共用：住这里而不是舞台，预览叶不反向依赖舞台。 */
export function formatTok(value: number, t: Translate): string {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(value)
  const scale = Number(t('reader.moyu.unit.wScale'))
  const big = Number.isFinite(scale) && scale > 0 ? scale : 10_000
  if (value < big) return `${scaled(value / 1_000)}${t('reader.moyu.unit.k')}`
  return `${scaled(value / big)}${t('reader.moyu.unit.w')}`
}

/** 全书进度环（宿主统计坞那枚圆环的真画法，只换含义：占用率改成全书位置）。 */
export function BookProgressRing({ pct }: { pct: number }): ReactNode {
  const circumference = 2 * Math.PI * 5.5
  const offset = circumference * (1 - Math.min(100, Math.max(0, pct)) / 100)
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true">
      <circle className="novel-moyu-progress-track" cx="7" cy="7" r="5.5" />
      <circle
        className="novel-moyu-progress-fill"
        cx="7"
        cy="7"
        r="5.5"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 7 7)"
      />
    </svg>
  )
}

/** 复制动作（宿主 MessageIconActions 反馈口径：点后换对勾 + tooltip「复制成功」）。 */
export function CopyActionButton({
  label,
  copiedLabel,
  onCopy,
  className,
}: {
  label: string
  copiedLabel: string
  onCopy: () => Promise<boolean>
  className: string
}): ReactNode {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <MoyuTooltip label={copied ? copiedLabel : label}>
      <button
        type="button"
        className={className}
        aria-label={copied ? copiedLabel : label}
        onClick={() => {
          void onCopy().then((ok) => {
            if (ok) setCopied(true)
          })
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
    </MoyuTooltip>
  )
}

/** 过程披露行（宿主 ReasoningRow / ToolRow 的 24px 边框无线稿）。
 *  摘要带 fileLink（独立可点件）时外层只能是容器：交互控件互套既违反 DOM 内容模型，
 *  也让屏幕阅读器把两个动作读成一枚按钮。 */
export function ProcessRow({
  icon,
  title,
  summary,
  streaming = false,
  expandable = false,
  expanded = false,
  onToggle,
  onActivate,
  body,
  summaryAction,
  result,
}: {
  icon: ReactNode
  title: string
  summary: string
  streaming?: boolean
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  onActivate?: () => void
  body?: string
  /** 摘要走宿主 fileLink 形态（虚线下划线、独立按钮）；缺省即纯文本。 */
  summaryAction?: { label: string; onClick: () => void }
  /** 工具结果卡（整行点击展开/收起）。 */
  result?: ReactNode
}): ReactNode {
  const interactive = expandable || result !== undefined || onActivate !== undefined
  const activate = result !== undefined ? onToggle : expandable ? onToggle : onActivate
  const expandedAttr = expandable || result !== undefined ? expanded : undefined
  const leading = (
    <span className="novel-moyu-disclosure-leading">
      {expandable || result !== undefined ? (
        <>
          <span className="novel-moyu-disclosure-icon">{icon}</span>
          <span className="novel-moyu-disclosure-chevron">
            <ChevronDownIcon up={expanded} />
          </span>
        </>
      ) : (
        icon
      )}
    </span>
  )
  const titleNode = (
    <span
      className={streaming ? 'novel-moyu-disclosure-title novel-moyu-shimmer' : 'novel-moyu-disclosure-title'}
      data-active={streaming ? 'true' : 'false'}
    >
      {title}
    </span>
  )
  const summaryNode =
    summary === '' && summaryAction === undefined ? null : (
      <>
        <span className="novel-moyu-disclosure-sep" aria-hidden="true" />
        {summaryAction === undefined ? (
          <span
            className={`novel-moyu-disclosure-summary${streaming ? ' is-streaming' : ''}${streaming ? ' novel-moyu-shimmer' : ''}`}
            data-active={streaming ? 'true' : 'false'}
          >
            {summary}
          </span>
        ) : (
          <span className={`novel-moyu-disclosure-summary${streaming ? ' is-streaming' : ''}`}>
            <button type="button" className="novel-moyu-file-link" onClick={summaryAction.onClick}>
              {summaryAction.label}
            </button>
          </span>
        )}
      </>
    )
  return (
    <div
      className="novel-moyu-disclosure"
      data-open={expanded && (result !== undefined || body !== undefined) ? '' : undefined}
    >
      {summaryAction !== undefined || !interactive ? (
        <div
          className="novel-moyu-disclosure-line"
          data-expandable={summaryAction !== undefined ? 'true' : 'false'}
          data-expanded={expanded ? 'true' : 'false'}
        >
          {interactive ? (
            <button
              type="button"
              className="novel-moyu-disclosure-toggle"
              aria-expanded={expandedAttr}
              onClick={activate}
            >
              {leading}
              {titleNode}
            </button>
          ) : (
            <>
              {leading}
              {titleNode}
            </>
          )}
          {summaryNode}
        </div>
      ) : (
        <button
          type="button"
          className="novel-moyu-disclosure-line"
          data-expandable={expandable || result !== undefined ? 'true' : 'false'}
          data-expanded={expanded ? 'true' : 'false'}
          aria-expanded={expandedAttr}
          onClick={activate}
        >
          {leading}
          {titleNode}
          {summaryNode}
        </button>
      )}
      {result !== undefined && expanded && result}
      {expandable && expanded && body !== undefined && <div className="novel-moyu-think-body">{body}</div>}
    </div>
  )
}

/** 标签文字：88px 截断 + 超宽才给 tooltip（宿主 ViewTabLabel 口径）。 */
export function TabLabel({ label }: { label: string }): ReactNode {
  let width = 0
  for (const glyph of label)
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(
      glyph,
    )
      ? 13
      : 7
  return (
    <MoyuTooltip label={label} disabled={width <= 88}>
      <span className="novel-moyu-tab-label">{label}</span>
    </MoyuTooltip>
  )
}

/** 命中片段 <mark> 高亮（宿主 FileTree `.match` 口径）。 */
export function highlightName(name: string, filter: string): ReactNode {
  const query = filter.trim()
  if (query === '') return name
  const at = name.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return name
  return (
    <>
      {name.slice(0, at)}
      <mark>{name.slice(at, at + query.length)}</mark>
      {name.slice(at + query.length)}
    </>
  )
}

export function MoyuOverlayLayer({ children, onClose }: { children: ReactNode; onClose: () => void }): ReactNode {
  const panelRef = useRef<HTMLDivElement | null>(null)
  useDialogContract({ panelRef, onClose })
  return (
    <div ref={panelRef} className="novel-moyu-overlay-layer">
      {children}
    </div>
  )
}

/** 过程组时长（`durationParts` 的渲染）：数字段用调用点给的类名，单位段不挂样式。 */
export function DurationText({ parts, className }: { parts: DurationPart[]; className: string }): ReactNode {
  return (
    <>
      {parts.map((part, index) => (
        <span key={index} className={part.numeric ? className : undefined}>
          {part.text}
        </span>
      ))}
    </>
  )
}
