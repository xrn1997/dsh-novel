import type { MoyuProjectFileId } from '../project-files.js'

/** 右键菜单的落点：某一章、README、根目录布景文件或一枚预览 tab。
 *  形状住这里而不是舞台：`MoyuChromeMenus` 是渲染叶，不能反向 `import type` 依赖巨型舞台
 *  （与 `preview-types.ts` / `quick-types.ts` 同一条理由）。舞台与菜单组件都从本模块取。 */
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