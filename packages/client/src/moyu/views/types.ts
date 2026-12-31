import type { ReactNode } from 'react'
import type { MoyuProjectFileId } from '../project-files.js'

/**
 * 摸鱼舞台的视图形状：快速打开名册、右键菜单落点、预览 tab。
 *
 * 这些形状住独立模块而不是舞台：`MoyuQuickOpen` / `MoyuChromeMenus` / `MoyuDock` 是渲染叶，
 * 不能反向 `import type` 依赖巨型舞台（值环虽被擦除，结构上是倒的）。舞台与各叶子都从本模块取。
 *
 * 以前拆成 `quick-types` / `ctx-types` / `preview-types` 三份，各 15 行上下；合并后同一组
 * 视图形状只有一个入口，加字段不再先猜它归哪一份。
 */

/** 摸鱼舞台的通知行（`role=status`）；Toast 单独由舞台 store 管理。 */
export interface MoyuNotice {
  id: string
  text: string
}

/** 快速打开名册里的一行：README、布景文件或某一章。 */
export interface QuickEntry {
  key: string
  name: string
  path: string
  /** 过滤用：章文件还带上目录里的章名，输入「檐下」也能命中。 */
  keywords: string
  target: PreviewTarget
  icon: ReactNode
  iconClass: string
}

/** 右键菜单的落点：某一章、README、根目录布景文件或一枚预览 tab。 */
export type MoyuCtxTarget =
  | { kind: 'chapter'; index: number }
  | { kind: 'readme' }
  | { kind: 'project'; fileId: MoyuProjectFileId }
  | { kind: 'tab'; id: string }

/** 右键菜单：视口落点 + 菜单项要读的目标。 */
export interface MoyuCtxMenu {
  x: number
  y: number
  target: MoyuCtxTarget
}

/** 一枚文档预览 tab：README、某一章的伪装文件或根目录的布景文件（D1+D2 的 tab 体系）。 */
export interface PreviewTargetReadme {
  kind: 'readme'
}
export interface PreviewTargetChapter {
  kind: 'chapter'
  chapterIndex: number
}
export interface PreviewTargetProject {
  kind: 'project'
  fileId: MoyuProjectFileId
}
export type PreviewTarget = PreviewTargetReadme | PreviewTargetChapter | PreviewTargetProject
export type PreviewTab = PreviewTarget & { id: string }

export function previewTabIdOf(target: PreviewTarget): string {
  if (target.kind === 'readme') return 'readme'
  if (target.kind === 'chapter') return `c-${target.chapterIndex}`
  return `f-${target.fileId}`
}
