import { ls } from '../../app/util.js'
import { MOYU_DOCK_WIDTH_MIN } from '../geometry.js'

/** 附件扩展名徽标：取最后一个点后的后缀，大写截 8 字；无扩展名返回空串。 */
export function attachmentExtOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name
    .slice(dot + 1)
    .toUpperCase()
    .slice(0, 8)
}

/** 附件大小：B / KB / MB 三档，越界按 0 处理。 */
export function attachmentSizeOf(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 坞宽偏好键：像素读数，上下界与缺省比例归 `geometry.ts`（宿主 AppFrame 口径）。 */
export const DOCK_WIDTH_KEY = 'novel.moyu.dockWidth'

export function readSavedDockWidth(): number | null {
  const stored = Number(ls.getItem(DOCK_WIDTH_KEY))
  return Number.isFinite(stored) && stored >= MOYU_DOCK_WIDTH_MIN ? stored : null
}
