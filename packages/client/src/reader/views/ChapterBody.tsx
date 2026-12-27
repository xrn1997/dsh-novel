import type { CSSProperties, ReactNode } from 'react'
import { Fragment, createElement, memo, useMemo, useState } from 'react'
import { chapterContentLines, playUnitStarts, playUnitStartsByNode } from '@dsh-novel/shared/chapter-text.js'
import { PHRASING_TAGS } from '@dsh-novel/shared/content-tags.js'
import { resourceUrl } from '@dsh-novel/shared/wire.js'
import { useCopy } from '../../copy/index.js'
import { paragraphSlotOf } from '../reader-paragraph.js'
import type { ChapterContent, ContentNode, ContentTag, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'

/**
 * 图文正文渲染器：本地图文树的**唯一呈现实现**（文字章原样过，图文章按白名单显式映射）。
 *
 * 三条硬边界：① **没有 HTML 注入入口**（书内文本一律当 React 子节点，不碰 dangerouslySetInnerHTML，
 * 也不把书内字符串写进 style/onError/src）；② **属性逐个明确赋值**（不展开外部对象——展开一次，
 * 未净化属性就有进 DOM 的路）；③ **链接不是 `<a>`**（raw href 会变成可点击导航，内部跳转走
 * `onNavigate`）。
 *
 * 呈现只管结构：颜色与字号一律**继承容器**——同一组件在阅读流与注释面板两处渲染，自己钉色必然
 * 在另一处不可读。视觉规则住 `styles/reader.css`。
 */

/** 白名单标签 → DOM 元素名。`Record<ContentTag, …>` 让白名单漏一个即编译红。
 *  查表**先过 `Object.hasOwn`**：直接索引会走原型链，被篡改的 `tag: 'constructor'` 取到函数，
 *  `createElement` 抛错把整个阅读器打崩。认不出的标签走保留子内容的降级路。 */
const TAG_OF: Record<ContentTag, string> = {
  p: 'p',
  div: 'div',
  span: 'span',
  h1: 'h1',
  h2: 'h2',
  h3: 'h3',
  h4: 'h4',
  h5: 'h5',
  h6: 'h6',
  strong: 'strong',
  em: 'em',
  ul: 'ul',
  ol: 'ol',
  li: 'li',
  blockquote: 'blockquote',
  details: 'details',
  summary: 'summary',
  pre: 'pre',
  code: 'code',
  sup: 'sup',
  sub: 'sub',
  table: 'table',
  caption: 'caption',
  thead: 'thead',
  tbody: 'tbody',
  tfoot: 'tfoot',
  tr: 'tr',
  th: 'th',
  td: 'td',
}

/** 渲染上下文：书身份、文档 ID、跳转回调，以及**是否落在链接里**——链接渲染成 `<button>`，
 *  而 button 的内容模型只收短语级元素。 */
interface Ctx {
  bookKey: string
  documentId: string
  onNavigate: (target: ReadingTarget, role: LinkRole, sourceNode: string) => void
  inLink: boolean
  /** 富文本块节点的起始段号（`playUnitStartsByNode` 从共享行清单挑行）；文字章不用这张表。 */
  pids: ReadonlyMap<string, number>
  /** 跟读高亮命中的**块身份**（null = 本章不在听）：不可朗读块与它后面第一块可能共享起段号，
   *  按段号值比会一次点亮多块。 */
  liveNode: string | null
}

/** 正文节点的 DOM id = 书身份 + 文档 ID + 节点 ID：宿主 DOM 里也常有自己的 id，只写裸锚点会撞。
 *  **查找不靠这个 id**，`data-novel-node` 才是钩子。非 [A-Za-z0-9_-] 一律折成 -（id 里空白非法）。 */
function domNodeId(ctx: Ctx, nodeId: string): string {
  return ['novel', ctx.bookKey, ctx.documentId, nodeId].map((p) => p.replace(/[^\w-]+/g, '-')).join('--')
}

/** 节点 key：文本节点按序号（它们没有 id），其余按节点 id——同一批兄弟里两类前缀不同，不会撞 */
const keyOf = (node: ContentNode, index: number): string => (node.kind === 'text' ? `t${index}` : `#${node.id}`)

/** 链接内容里有块级内容吗（插图 / 分隔线 / 非短语级元素）。短语级词表住 `shared/content-tags.ts`：
 *  `<button>` 只收短语级内容，集合外的都是流级——XHTML 的 `<a>` 允许它们做子节点，HTML 不允许，
 *  浏览器会替我们重排 DOM；链接上下文里因此降级成 span，块状观感由 CSS 拿回。
 *  有块级内容时链接自己必须是**块级容器**：`<button>` 缺省按内容收缩包裹，里面 `width: 100%` 的
 *  插图框会解析成 auto，图未解码时框塌成 0、到手后后文位移（钉子见 `tests/client/reader/chapter-body.test.tsx`）。 */
function hasBlockChild(children: readonly ContentNode[]): boolean {
  return children.some(
    (n) => n.kind === 'image' || n.kind === 'rule' || (n.kind === 'element' && !PHRASING_TAGS.has(n.tag)),
  )
}

function renderNode(node: ContentNode, index: number, ctx: Ctx): ReactNode {
  switch (node.kind) {
    case 'text':
      return node.text // 原样当子节点（React 转义；不解析 HTML）
    case 'break':
      return <br key={keyOf(node, index)} id={domNodeId(ctx, node.id)} data-novel-node={node.id} />
    case 'rule':
      // 分隔线是流级元素：在链接里降级成 span（样式层用 .novel-ref-rule 画回那条线）
      return ctx.inLink ? (
        <span
          key={keyOf(node, index)}
          data-novel-flow
          className="novel-ref-part novel-ref-rule"
          id={domNodeId(ctx, node.id)}
          data-novel-node={node.id}
        />
      ) : (
        <hr key={keyOf(node, index)} id={domNodeId(ctx, node.id)} data-novel-node={node.id} />
      )
    case 'image':
      return <Figure key={keyOf(node, index)} node={node} ctx={ctx} />
    case 'link': {
      const block = hasBlockChild(node.children)
      return (
        <button
          key={keyOf(node, index)}
          type="button"
          data-novel-flow={block || undefined}
          className={block ? 'novel-ref novel-ref-block' : 'novel-ref'}
          id={domNodeId(ctx, node.id)}
          data-novel-node={node.id}
          data-novel-role={node.role}
          onClick={() => ctx.onNavigate(node.target, node.role, node.id)}
        >
          {node.children.map((child, i) => renderNode(child, i, { ...ctx, inLink: true }))}
        </button>
      )
    }
    case 'element':
      return <ElementNode key={keyOf(node, index)} node={node} ctx={ctx} />
  }
}

/** 表格行上下文：React 对 `table` / 行组 / `tr` 的 `#text` 子节点一律报 `validateDOMNesting`
 *  （连纯空白也报），而真书的 HTML/XHTML 普遍按行缩进，`<table>\n  <tr>` 里就挂着这种文本节点。
 *  空白不承载内容——在行上下文里直接丢掉，渲染结果不差一个像素。非空白的裸文本仍是非法结构，
 *  这里不替它搬家（那是 HTML 的 foster parenting），交给 React 照实报。 */
const ROW_CONTEXT: ReadonlySet<ContentTag> = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr'])

/** 纯空白文本（缩进/换行）：在行上下文里只是排版噪声 */
const isBlankText = (node: ContentNode): boolean => node.kind === 'text' && node.text.trim() === ''

/** `<table>` 的子序列重排：HTML 规定 `tr` 只能住在 `thead` / `tbody` / `tfoot` 里，浏览器解析裸
 *  `tr` 时会给它自动补一层 `tbody`。若照源码原样渲染，React 在开发期直接报错（`<tr>` 不能是
 *  `<table>` 的子节点）——「渲染出的树」与「浏览器解析出的树」就此分叉。这里补同一层；连续的裸
 *  `tr` 归一个 `tbody`，与浏览器按段分组的做法相同。入参已由调用方去掉纯空白文本（`ROW_CONTEXT`），
 *  所以缩进不会把一段连续的 `tr` 拆成多个 `tbody`。 */
function tableChildren(children: ContentNode[], ctx: Ctx): ReactNode[] {
  const out: ReactNode[] = []
  let run: ReactNode[] = []
  let runStart = 0
  const flush = (): void => {
    if (run.length === 0) return
    out.push(<tbody key={`tbody-${String(runStart)}`}>{run}</tbody>)
    run = []
  }
  for (const [i, child] of children.entries()) {
    if (child.kind === 'element' && child.tag === 'tr') {
      if (run.length === 0) runStart = i
      run.push(renderNode(child, i, ctx))
      continue
    }
    flush()
    out.push(renderNode(child, i, ctx))
  }
  flush()
  return out
}

/** 白名单元素：只按种类带字段（rowSpan/colSpan 只对单元格、start 只对 ol、value 只对 li）——
 *  客户端不发明属性。 */
function ElementNode({ node, ctx }: { node: Extract<ContentNode, { kind: 'element' }>; ctx: Ctx }): ReactNode {
  // 只认自有键：原型链上的名字（'constructor' 这类）不是白名单标签，取到非元素名会打崩渲染
  const known: string | undefined = Object.hasOwn(TAG_OF, node.tag) ? TAG_OF[node.tag] : undefined
  if (known === undefined) {
    // 认不出的标签不发明元素：保留子内容（宁可少一层容器，不可多一个白名单外的标签）
    return <Fragment>{node.children.map((child, i) => renderNode(child, i, ctx))}</Fragment>
  }
  // 链接里的块级子节点降级成 span——非法嵌套会让浏览器重排 DOM，节点落点不再由渲染决定。
  const downgrade = ctx.inLink && !PHRASING_TAGS.has(node.tag)
  // 链接里的块改用 span 后仍独占一行，沿用文字投影的段号和跟读高亮。
  const paragraph = ctx.pids.get(node.id)
  const live = paragraph !== undefined && ctx.liveNode !== null && node.id === ctx.liveNode
  // 行上下文先去纯空白文本：它既会触发 React 的非法嵌套告警，也会把一段连续的裸 tr 拆成多个 tbody
  // （见 tableChildren）。`<table>` 再按 HTML 的解析规矩把裸 `tr` 收进一层 `<tbody>`。
  const kids = !downgrade && ROW_CONTEXT.has(node.tag) ? node.children.filter((c) => !isBlankText(c)) : node.children
  const children =
    !downgrade && node.tag === 'table' ? tableChildren(kids, ctx) : kids.map((child, i) => renderNode(child, i, ctx))
  const tag = downgrade ? 'span' : known
  const cell = !downgrade && (node.tag === 'td' || node.tag === 'th')
  const attrs: {
    id: string
    'data-novel-node': string
    className?: string
    'data-pidx'?: string
    'data-novel-flow'?: true
    'aria-current'?: true
    rowSpan?: number
    colSpan?: number
    start?: number
    value?: number
    open?: true
  } = {
    id: domNodeId(ctx, node.id),
    'data-novel-node': node.id,
  }
  if (paragraph !== undefined) attrs['data-pidx'] = String(paragraph)
  if (live) attrs['aria-current'] = true
  if (downgrade) {
    attrs['data-novel-flow'] = true
    attrs.className = live ? 'novel-ref-part novel-tts-live' : 'novel-ref-part'
  } else if (live) attrs.className = 'novel-tts-live'
  if (cell && node.rowSpan !== null) attrs.rowSpan = node.rowSpan
  if (cell && node.colSpan !== null) attrs.colSpan = node.colSpan
  if (!downgrade && node.tag === 'ol' && node.start !== null) attrs.start = node.start
  if (!downgrade && node.tag === 'li' && node.value !== null) attrs.value = node.value
  // 只传入文档的初始值。开合由原生控件负责，跟读刷新不覆盖读者的操作。
  if (tag === 'details' && node.open === true) attrs.open = true
  const el = createElement(tag, attrs, ...children)
  // 宽表套一层滚动容器（宽度归容器，滚动归样式层）：表格本体不缩，宿主不被撑宽。
  return node.tag === 'table' && !downgrade ? <div className="novel-table-wrap">{el}</div> : el
}

/** 插图：显示框由**可信宽高**提前占位（值槽 --novel-fig-ratio），加载完成或失败都不收缩框。
 *  失败时给出可见说明而不是破图图标——「空着」与「加载失败」不是同一件事。 */
function Figure({ node, ctx }: { node: Extract<ContentNode, { kind: 'image' }>; ctx: Ctx }): ReactNode {
  const t = useCopy()
  const [failed, setFailed] = useState(false)
  // 宽高比只在**可信宽高**（有限且为正）时落地：NaN / Infinity 会拼出浏览器认不出的 aspect-ratio。
  const sized = Number.isFinite(node.width) && Number.isFinite(node.height) && node.width > 0 && node.height > 0
  const ratio = sized ? `${node.width} / ${node.height}` : undefined
  return (
    <span
      data-novel-flow
      className="novel-fig"
      id={domNodeId(ctx, node.id)}
      data-novel-node={node.id}
      data-resource-id={node.resourceId}
      style={ratio === undefined ? undefined : ({ '--novel-fig-ratio': ratio } as CSSProperties)}
    >
      {failed ? (
        <span
          className="novel-fig-fail"
          role="img"
          aria-label={node.alt === '' ? t('reader.imageFailed') : t('reader.imageFailedAlt', { alt: node.alt })}
        >
          {t('reader.imageFailed')}
        </span>
      ) : (
        <img
          alt={node.alt}
          src={resourceUrl(ctx.bookKey, node.resourceId)}
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  )
}

const NO_PARAGRAPH_IDS: ReadonlyMap<string, number> = new Map()

/**
 * 章节正文：`kind:'text'` 逐行成段（切分与现阅读器一字不差）；`kind:'rich'` 走白名单映射。
 *
 * 起行的正文块带 `data-pidx`（0 基段号）：阅读探针与「从本段听」都按它把 DOM 几何换成听书位置。
 * 两种形态的段号都与播放层 `splitParagraphs(chapterContentToText(content))` 同一口径。
 * 「从本段听」的悬停按钮与选区胶囊**不在本组件**（`views/listen-from-paragraph.tsx`）。`listenParagraph` 给定时
 * 只标记跟读高亮、不写位置；视口跟随归阅读器。
 */
export const ChapterBody = memo(function ChapterBody({
  content,
  bookKey,
  onNavigate,
  paragraphBase = 0,
  listenParagraph = null,
}: {
  content: ChapterContent
  bookKey: string
  /** 内部跳转同时交出引用节点，供翻页阅读返回原屏。 */
  onNavigate: Ctx['onNavigate']
  /** 本章首行之前的播放单元数（被呈现层剥掉的重复章名）；不补这个偏移，「从本段听」会系统性早一段。 */
  paragraphBase?: number
  /** 正在念的播放单元号（null = 本章不在听）；高亮命中判据归 `paragraphSlotOf` */
  listenParagraph?: number | null
}): ReactNode {
  const textLines = useMemo(() => (content.kind === 'text' ? content.text.split('\n') : null), [content])
  const lineOffsets = useMemo(
    () =>
      textLines === null
        ? null
        : playUnitStarts(textLines.map((text) => ({ text }))).map((start) => start + paragraphBase),
    [textLines, paragraphBase],
  )
  const richIds = useMemo(
    () => (content.kind === 'rich' ? playUnitStartsByNode(chapterContentLines(content)) : null),
    [content],
  )
  /** 图文章的块序：不可朗读块与它后面第一块同起段号，高亮若按段号值比会一次点亮两块。 */
  const richBlocks = useMemo(() => {
    if (richIds === null) return null
    const blocks = [...richIds.entries()].sort(([, a], [, b]) => a - b)
    return { starts: blocks.map(([, start]) => start), ids: blocks.map(([id]) => id) }
  }, [richIds])
  const liveLine = listenParagraph === null || lineOffsets === null ? -1 : paragraphSlotOf(lineOffsets, listenParagraph)
  const liveNode =
    listenParagraph === null || richBlocks === null
      ? null
      : (richBlocks.ids[paragraphSlotOf(richBlocks.starts, listenParagraph)] ?? null)

  const ctx: Ctx = {
    bookKey,
    documentId: content.kind === 'rich' ? content.documentId : '',
    onNavigate,
    inLink: false,
    pids: richIds ?? NO_PARAGRAPH_IDS,
    liveNode,
  }
  return (
    <div className="novel-body">
      {content.kind === 'text'
        ? (textLines ?? []).map((para, i) => (
            <p
              key={i}
              data-pidx={lineOffsets?.[i] ?? paragraphBase + i}
              aria-current={i === liveLine ? true : undefined}
              className={i === liveLine ? 'novel-tts-live' : undefined}
            >
              {para}
            </p>
          ))
        : content.nodes.map((node, i) => renderNode(node, i, ctx))}
    </div>
  )
})
