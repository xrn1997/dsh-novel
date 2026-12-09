import type { MoyuProjectFileId } from '../project-files.js'

/** 一枚文档预览 tab：README、某一章的伪装文件或根目录的布景文件（D1+D2 的 tab 体系）。
 *  形状住这里而不是舞台：`MoyuDock` 是渲染叶，不能反向 `import type` 依赖巨型舞台
 *  （值环虽被擦除，结构上是倒的）。舞台与坞都从本模块取。 */
export interface PreviewTargetReadme { kind: 'readme' }
export interface PreviewTargetChapter { kind: 'chapter'; chapterIndex: number }
export interface PreviewTargetProject { kind: 'project'; fileId: MoyuProjectFileId }
export type PreviewTarget = PreviewTargetReadme | PreviewTargetChapter | PreviewTargetProject
export type PreviewTab = PreviewTarget & { id: string }

export function previewTabIdOf(target: PreviewTarget): string {
  if (target.kind === 'readme') return 'readme'
  if (target.kind === 'chapter') return `c-${target.chapterIndex}`
  return `f-${target.fileId}`
}
