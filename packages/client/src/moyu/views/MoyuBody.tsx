import type { ReactNode } from 'react'
import { memo, useCallback, useRef, useState } from 'react'
import type { LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { resourceUrl } from '@dsh-novel/shared/wire.js'
import type { Translate } from '../../copy/index.js'
import type { MoyuStyle } from '../../app/store.js'
import type { MoyuFormattedParagraph, MoyuTurnBlock, VisibleMoyuBlock } from '../stream.js'
import { formatMoyuBodyNodes } from '../stream.js'

/** 章轮投影（与 `MoyuStage` 的 `turnProjections` 同形）：正文叶只读它，不自己重算字数。 */
export interface MoyuTurnProjection {
  blocks: MoyuTurnBlock[]
  lengths: number[]
  paragraphCount: number
  /** 纯正文段字数（不含图片等占位长度），用于状态坞读数与样本统计。 */
  chars: number
  /** 揭示步进总预算（段落字数 + 非段落块占位）。 */
  total: number
  /** 各正文块的起段号（与 `paragraphChars` 同序）：听书段号与章内比例的唯一取数口，别处不重算。 */
  paragraphStarts: number[]
  /** 各正文块的字数（与 `paragraphStarts` 同序，取自 `lengths`）：章内比例按它累计，不再重算 `Array.from(text)`。 */
  paragraphChars: number[]
}

export interface MoyuBodyProps {
  projection: MoyuTurnProjection
  /** 已揭示字数（揭示预算）；`full` 时忽略。 */
  revealed: number
  /** 本章揭示总预算（`projection.total`）。 */
  totalChars: number
  /** 整篇直出：非当前章、即时档、或已收流。 */
  full: boolean
  style: MoyuStyle
  /** 当前轮正在揭示（只影响最后一段的 live 标记）。 */
  live: boolean
  /** 听书正在念的段序号（-1 = 不在念）。 */
  liveOrdinal: number
  turnIndex: number
  bookKey: string
  t: Translate
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
}

interface VisibleBlock {
  block: MoyuTurnBlock
  text: string
}

/** 按揭示预算切块：段落可半截、图片/链接只在已揭示到它位置时出现（与旧链路口径一致）。 */
function visibleBlocksOf(
  blocks: readonly MoyuTurnBlock[],
  lengths: readonly (number | null)[],
  revealed: number,
  full: boolean,
): VisibleBlock[] {
  if (full) return blocks.map((block) => ({ block, text: block.kind === 'paragraph' ? block.text : '' }))
  const out: VisibleBlock[] = []
  let consumed = 0
  for (const [index, block] of blocks.entries()) {
    if (block.kind === 'paragraph') {
      if (revealed <= consumed) break
      const length = lengths[index] ?? 0
      const remaining = revealed - consumed
      const text = remaining >= length ? block.text : Array.from(block.text).slice(0, remaining).join('')
      out.push({ block, text })
      consumed += remaining >= length ? length : remaining
      if (remaining < length) break
      continue
    }
    const length = lengths[index] ?? 0
    const remaining = revealed - consumed
    if (remaining < length) break
    out.push({ block, text: '' })
    consumed += length
  }
  return out
}

function MoyuIllustration({
  block,
  bookKey,
  t,
  onNavigate,
}: {
  block: Extract<MoyuTurnBlock, { kind: 'image' }>
  bookKey: string
  t: Translate
  onNavigate: MoyuBodyProps['onNavigate']
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const name = block.alt.trim() === '' ? block.resourceId : block.alt
  const link = block.link
  return (
    <div className="novel-moyu-illust-wrap" data-novel-node={block.nodeId}>
      <button
        type="button"
        className="novel-moyu-illust-card"
        aria-expanded={open}
        aria-label={t('reader.moyu.image.folded', { name: block.resourceId })}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">📎</span>
        <span className="novel-moyu-illust-name">{name}</span>
        <span className="novel-moyu-illust-meta">
          {t('reader.moyu.image.meta', { w: block.width, h: block.height })}
          {' · '}
          {open ? t('reader.moyu.image.collapse') : t('reader.moyu.image.expand')}
        </span>
      </button>
      {open && (
        <div className="novel-moyu-illust-preview">
          {failed ? (
            <span role="img" aria-label={t('reader.moyu.image.failed')}>
              {t('reader.moyu.image.failed')}
            </span>
          ) : (
            <img src={resourceUrl(bookKey, block.resourceId)} alt={block.alt} onError={() => setFailed(true)} />
          )}
          <div className="novel-moyu-illust-foot">
            {link ? (
              <button type="button" className="novel-moyu-link" onClick={() => onNavigate(link.target, link.role)}>
                {name}
              </button>
            ) : (
              <span>{block.alt}</span>
            )}
            <button type="button" className="novel-moyu-mini-btn" onClick={() => setOpen(false)}>
              {t('reader.moyu.image.collapse')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 单段正文叶（memo 化）：揭示 tick 只改变最后一段的 text，其余段落的 props 不变时跳过整棵子树重渲染。
 * 用基础类型 + 稳定回调做浅比较，避免 `MoyuFormattedParagraph` 每 tick 新对象导致 memo 失效。
 */
const MoyuParagraph = memo(function MoyuParagraph({
  block,
  text,
  boldPrefixLen,
  ttsLive,
  tag,
  onNavigate,
}: {
  block: Extract<MoyuTurnBlock, { kind: 'paragraph' }>
  text: string
  boldPrefixLen: number
  ttsLive: boolean
  tag: 'p' | 'li'
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
}): ReactNode {
  let content: ReactNode = text
  if (block.segments !== undefined) {
    let remaining = Array.from(text).length
    content = block.segments.map((segment, index) => {
      const units = Array.from(segment.text)
      const shown = remaining <= 0 ? '' : remaining >= units.length ? segment.text : units.slice(0, remaining).join('')
      remaining -= Math.min(remaining, units.length)
      if (shown === '') return null
      if (segment.kind === 'text' || shown !== segment.text) return <span key={`s-${index}`}>{shown}</span>
      return (
        <button
          key={`s-${index}`}
          data-novel-node={segment.nodeId}
          type="button"
          className="novel-moyu-link"
          onClick={() => onNavigate(segment.target, segment.role)}
        >
          {shown}
        </button>
      )
    })
  } else if (boldPrefixLen > 0) {
    const units = Array.from(text)
    if (units.length > boldPrefixLen) {
      content = (
        <>
          <strong>{units.slice(0, boldPrefixLen).join('')}</strong>
          {units.slice(boldPrefixLen).join('')}
        </>
      )
    }
  }
  const className = ['novel-moyu-p', ttsLive ? 'is-tts-live' : ''].filter(Boolean).join(' ')
  if (tag === 'li') {
    return (
      <li
        className={className}
        data-pidx={block.paragraphIndex}
        aria-current={ttsLive || undefined}
        data-novel-node={block.nodeId}
      >
        {content}
      </li>
    )
  }
  return (
    <p
      className={className}
      data-pidx={block.paragraphIndex}
      aria-current={ttsLive || undefined}
      data-novel-node={block.nodeId}
    >
      {content}
    </p>
  )
})

/**
 * 正文叶：把「揭示预算 → 可见块 → 排版节点 → JSX」这一整段从 `MoyuStage` 的轮次闭包里拆出来。
 *
 * 拆出来之前，揭示 tick 是 `MoyuStage` 的 state，70 ms 一次会让整棵舞台树重算；
 * 正文叶只吃 `revealed` 与投影，是这棵树里唯一需要跟着 tick 变的部分——后续把 tick 搬进来，
 * 壳就不再随揭示重渲染。本轮只做拆分，不改行为（`revealed` 仍由壳传入）。
 */
export function MoyuBody({
  projection,
  revealed,
  totalChars,
  full,
  style,
  live,
  liveOrdinal,
  turnIndex,
  bookKey,
  t,
  onNavigate,
}: MoyuBodyProps): ReactNode {
  const visible = visibleBlocksOf(projection.blocks, projection.lengths, full ? totalChars : revealed, full)
  const lastParagraph =
    visible
      .map((entry, index) => (entry.block.kind === 'paragraph' ? index : -1))
      .filter((index) => index >= 0)
      .at(-1) ?? -1
  let paragraphOrdinal = 0
  const visibleForFormat: VisibleMoyuBlock[] = visible.map((entry, blockIndex) => {
    if (entry.block.kind !== 'paragraph') {
      return { block: entry.block, text: '', paragraphOrdinal, live: false, ttsLive: false }
    }
    const item: VisibleMoyuBlock = {
      block: entry.block,
      text: entry.text,
      paragraphOrdinal,
      live: live && blockIndex === lastParagraph,
      ttsLive: liveOrdinal === paragraphOrdinal,
    }
    paragraphOrdinal += 1
    return item
  })
  const formattedNodes = formatMoyuBodyNodes(visibleForFormat, style, projection.paragraphCount)
  const navigateRef = useRef(onNavigate)
  navigateRef.current = onNavigate
  const stableNavigate = useCallback((target: ReadingTarget, role: LinkRole) => {
    navigateRef.current(target, role)
  }, [])

  const renderFormattedParagraph = (item: MoyuFormattedParagraph, tag: 'p' | 'li'): ReactNode => (
    <MoyuParagraph
      key={`${tag}-${item.block.nodeId ?? item.block.paragraphIndex}-${item.paragraphOrdinal}`}
      block={item.block}
      text={item.text}
      boldPrefixLen={item.boldPrefixLen}
      ttsLive={item.ttsLive}
      tag={tag}
      onNavigate={stableNavigate}
    />
  )

  const body = formattedNodes.map((node, index) => {
    if (node.kind === 'p') return renderFormattedParagraph(node.item, 'p')
    if (node.kind === 'blockquote') {
      return (
        <blockquote key={`bq-${turnIndex}-${index}`}>
          {node.items.map((item) => renderFormattedParagraph(item, 'p'))}
        </blockquote>
      )
    }
    if (node.kind === 'ul') {
      return <ul key={`ul-${turnIndex}-${index}`}>{node.items.map((item) => renderFormattedParagraph(item, 'li'))}</ul>
    }
    if (node.kind === 'hr') return <hr key={`hr-${turnIndex}-${index}`} />
    if (node.kind === 'image')
      return (
        <MoyuIllustration
          key={`i-${node.block.nodeId}`}
          block={node.block}
          bookKey={bookKey}
          t={t}
          onNavigate={stableNavigate}
        />
      )
    return (
      <button
        key={`l-${node.block.nodeId}`}
        data-novel-node={node.block.nodeId}
        type="button"
        className="novel-moyu-link"
        onClick={() => onNavigate(node.block.target, node.block.role)}
      >
        {node.block.text}
      </button>
    )
  })

  return <div className="novel-moyu-assistant-body novel-moyu-md">{body}</div>
}
