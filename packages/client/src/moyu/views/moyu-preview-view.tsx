import type { ReactNode } from 'react'
import type { Translate } from '../../copy/index.js'
import type { ChapterEntry } from '@dsh-novel/shared/wire.js'
import type { ReaderSessionState } from '../../reader/reader-session.js'
import type { MoyuTurnProjection } from './MoyuBody.js'
import { EMPTY_PROJECTION } from './moyu-stage-projection.js'
import { MoyuPreviewPane } from './moyu-preview.js'
import { MdSheetIcon, ProjectFileIcon, TsBadgeIcon } from './moyu-icons.js'
import type { MoyuCtxTarget, PreviewTab, PreviewTarget } from './types.js'
import { moyuProjectFileContent, moyuProjectFileOf } from '../project-files.js'
import { MOYU_README_NAME, chapterFileName, moyuChapterPath } from '../stream.js'
import { moyuReadmeMarkdown } from '../markdown.js'

export interface PreviewNodeInput {
  activePreview: PreviewTab | null
  activeDockTab: string
  t: Translate
  title: string
  toc: ChapterEntry[] | null
  importNotesCount: number
  setActiveDockTab: (id: string) => void
  turnProjections: MoyuTurnProjection[]
  chapters: ReaderSessionState['chapters']
  openInReader: (index: number) => void
}

/** 坞内当前预览 tab 的面板内容：README / 章节 / 布景文件各走一份来源。 */
export function previewNodeOf(input: PreviewNodeInput): ReactNode {
  const {
    activePreview,
    activeDockTab,
    t,
    title,
    toc,
    importNotesCount,
    setActiveDockTab,
    turnProjections,
    chapters,
    openInReader,
  } = input
  if (activePreview === null || activeDockTab === 'files') return null
  if (activePreview.kind === 'readme') {
    return (
      <MoyuPreviewPane
        path={MOYU_README_NAME}
        markdown={moyuReadmeMarkdown(t, title, toc?.length ?? 0, importNotesCount)}
        onToggleTree={() => setActiveDockTab('files')}
      />
    )
  }
  if (activePreview.kind === 'chapter') {
    const index = activePreview.chapterIndex
    return (
      <MoyuPreviewPane
        path={moyuChapterPath(index, toc?.[index]?.name ?? '')}
        text={(turnProjections[index] ?? EMPTY_PROJECTION).blocks
          .flatMap((block) => (block.kind === 'paragraph' ? [block.text] : []))
          .join('\n\n')}
        loaded={chapters[index] !== null}
        onOpenInReader={() => openInReader(index)}
        onToggleTree={() => setActiveDockTab('files')}
      />
    )
  }
  const file = moyuProjectFileOf(activePreview.fileId)
  const content = moyuProjectFileContent(t, file.id)
  return file.kind === 'markdown' ? (
    <MoyuPreviewPane path={file.name} markdown={content} onToggleTree={() => setActiveDockTab('files')} />
  ) : (
    <MoyuPreviewPane
      path={file.name}
      text={content}
      lang={t(file.langKey)}
      onToggleTree={() => setActiveDockTab('files')}
    />
  )
}

export interface CtxMenuInput {
  target: MoyuCtxTarget
  setCtxMenu: (menu: null) => void
  t: Translate
  previewTabs: PreviewTab[]
  closePreviewTab: (id: string) => void
  closeOtherPreviewTabs: (id: string) => void
  copyPath: (path: string) => void
  previewTabPathOf: (tab: PreviewTab) => string
  toc: ChapterEntry[] | null
  jump: (index: number) => void
  openPreviewTab: (target: PreviewTarget) => void
  openInReader: (index: number) => void
}

/** 文件坞 / 目录树 / 布景文件的右键菜单项：打开、只留这一枚、复制路径、回阅读器。 */
export function ctxMenuItemsOf(input: CtxMenuInput): ReactNode {
  const {
    target,
    setCtxMenu,
    t,
    previewTabs,
    closePreviewTab,
    closeOtherPreviewTabs,
    copyPath,
    previewTabPathOf,
    toc,
    jump,
    openPreviewTab,
    openInReader,
  } = input
  const item = (label: string, onSelect: () => void): ReactNode => (
    <button
      key={label}
      type="button"
      role="menuitem"
      className="novel-moyu-menu-item"
      onClick={() => {
        setCtxMenu(null)
        onSelect()
      }}
    >
      <span className="novel-moyu-menu-item-left">
        <span>{label}</span>
      </span>
    </button>
  )
  if (target.kind === 'tab') {
    const tab = previewTabs.find((entry) => entry.id === target.id)
    if (tab === undefined) return null
    return (
      <>
        {item(t('common.close'), () => closePreviewTab(tab.id))}
        {item(t('reader.moyu.ctx.closeOthers'), () => closeOtherPreviewTabs(tab.id))}
        <div className="novel-moyu-menu-sep" role="separator" />
        {item(t('reader.moyu.ctx.copyPath'), () => copyPath(previewTabPathOf(tab)))}
      </>
    )
  }
  if (target.kind === 'chapter') {
    const path = moyuChapterPath(target.index, toc?.[target.index]?.name ?? '')
    return (
      <>
        {item(t('reader.moyu.ctx.openChapter'), () => jump(target.index))}
        {item(t('reader.moyu.ctx.openPreview'), () => openPreviewTab({ kind: 'chapter', chapterIndex: target.index }))}
        <div className="novel-moyu-menu-sep" role="separator" />
        {item(t('reader.moyu.ctx.copyPath'), () => copyPath(path))}
        {item(t('reader.moyu.openInReader'), () => openInReader(target.index))}
      </>
    )
  }
  const path = target.kind === 'readme' ? MOYU_README_NAME : moyuProjectFileOf(target.fileId).name
  const previewTarget: PreviewTarget =
    target.kind === 'readme' ? { kind: 'readme' } : { kind: 'project', fileId: target.fileId }
  return (
    <>
      {item(t('reader.moyu.ctx.open'), () => openPreviewTab(previewTarget))}
      <div className="novel-moyu-menu-sep" role="separator" />
      {item(t('reader.moyu.ctx.copyPath'), () => copyPath(path))}
    </>
  )
}

/** tab 标题：README 用固定名，章节按 `章号 + 章名` 生成文件名，布景文件用原名。 */
export function previewTabNameOf(tab: PreviewTab, toc: ChapterEntry[] | null): string {
  if (tab.kind === 'readme') return MOYU_README_NAME
  if (tab.kind === 'chapter') return chapterFileName(tab.chapterIndex, toc?.[tab.chapterIndex]?.name ?? '')
  return moyuProjectFileOf(tab.fileId).name
}

/** tab 路径：与标题同源，但章节走 `moyuChapterPath` 的路径形态。 */
export function previewTabPathOf(tab: PreviewTab, toc: ChapterEntry[] | null): string {
  if (tab.kind === 'readme') return MOYU_README_NAME
  if (tab.kind === 'chapter') return moyuChapterPath(tab.chapterIndex, toc?.[tab.chapterIndex]?.name ?? '')
  return moyuProjectFileOf(tab.fileId).name
}

/** tab 图标：README / 章节 / 布景文件各自一枚，`base` 是坞给的类名。 */
export function tabIconOf(tab: PreviewTab, base: string, t: Translate): ReactNode {
  void t
  if (tab.kind === 'readme')
    return (
      <span className={`${base} is-md`} aria-hidden="true">
        <MdSheetIcon />
      </span>
    )
  if (tab.kind === 'chapter')
    return (
      <span className={`${base} is-ts`} aria-hidden="true">
        <TsBadgeIcon />
      </span>
    )
  const file = moyuProjectFileOf(tab.fileId)
  return (
    <span className={`${base} is-${file.icon}`} aria-hidden="true">
      <ProjectFileIcon file={file} />
    </span>
  )
}
