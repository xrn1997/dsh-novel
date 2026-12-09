import type { ReactNode } from 'react'
import type { PreviewTarget } from './preview-types.js'

/** 快速打开名册里的一行：README、布景文件或某一章。
 *  形状住这里而不是舞台：`MoyuQuickOpen` 是渲染叶，不能反向 `import type` 依赖巨型舞台
 *  （与 `preview-types.ts` 同一条理由）。舞台负责造名册，组件只消费。 */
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