import { memo, useMemo, type ReactNode, type RefObject } from 'react'
import type { ChapterContent, LinkRole, ReadingTarget } from '@dsh-novel/shared/wire.js'
import { chapterBodyProjection } from '../../app/util.js'
import { ChapterBody } from './ChapterBody.js'
import { originalPage, PdfPageView, type PdfPresentation } from './PdfPageView.js'

/** 已载章块：memo 以 (content, name, bookKey, onNavigate) 为界，父视图的 loading/currentChapter
 *  变化不再重渲历史章节。章身份写在 `data-chapter` 上，「从本段听」由阅读器一处监听按它归属。 */
export const ChapterShell = memo(function ChapterShell(props: {
  index: number
  content: ChapterContent
  pdf?: PdfPresentation
  name: string
  bookKey: string
  onNavigate: (target: ReadingTarget, role: LinkRole) => void
  chapterRefs: RefObject<Array<HTMLDivElement | null>>
  listenParagraph: number | null
}): ReactNode {
  const { index, content, name, bookKey, onNavigate, chapterRefs, listenParagraph } = props
  const page = originalPage(content)
  const body = useMemo(() => (page ? null : chapterBodyProjection(content, name)), [content, name, page])
  return (
    <div
      ref={(el) => {
        chapterRefs.current[index] = el
      }}
      data-chapter={index}
    >
      {/* h2 不是 h3：阅读器这一屏没有更高的标题占位，从 h3 起等于给读屏一份断了头的大纲 */}
      {!(content.kind === 'rich' && content.titleInBody) && (
        <h2 data-novel-heading className="novel-rdr-mark">
          {name}
        </h2>
      )}
      {page && props.pdf && <PdfPageView page={page} name={name} bookKey={bookKey} view={props.pdf} />}
      {body && (
        <ChapterBody
          content={body.content}
          bookKey={bookKey}
          onNavigate={onNavigate}
          paragraphBase={body.paragraphBase}
          listenParagraph={listenParagraph}
        />
      )}
    </div>
  )
})

/**
 * 阅读器：连续滚动流（章章首尾相接）。三块各有主人——阅读时序归阅读会话，浮层/注释载荷/Esc/
 * 离开一问/入架写入归阅读场景，DOM 侧（拍点触发、帧泵、滚动容器刷新、监听装摘、探针）归阅读器
 * DOM 绑定。本视图只渲染状态、交 refs、摆纯 UI 策略；每次渲染后只调一个无条件的门
 * （`binding.rendered`），不再枚举「哪些状态变化要拍点」。
 *
 * 图文（EPUB）三个组件只做呈现与接线；prefs 色/字号/行距行内（正文层永不接宿主 token），
 * z 序归 CTRL_Z。deps 走 ReaderDeps，导出编排归 export-run.ts。
 */
