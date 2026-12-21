import { useSyncExternalStore } from 'react'
import { createStore, useStore } from './store.js'

/**
 * 全局瞬态状态层（「全局状态条」）：
 * 成功/失败反馈统一收进一个有序条目队列，避免同一语义在多个位置长出多种长相：
 * - `ok` 成功：**少而淡**——单行开关翻转本身即反馈不进条，显式保存类才进条，TTL 自动退场；
 *   **批量写口例外**：分页 + 过滤下被改的行可能在屏幕外，「看见开关翻了」不成立，批量要补确认；
 * - `error` 错误：sticky 手动 dismiss；携带 `anchor` 供「定位」跳转 + 行内装饰标记
 *   （.row-err 红左边）——行内从内容层降为装饰层，文案全部归条。
 * 模块级 store：重开设置不丢错误。通用层，书架/搜索的散落状态服务于场景内重试，按需接入。
 */

export type TransientKind = 'ok' | 'error'

export interface TransientEntry {
  id: number
  kind: TransientKind
  label: string
  /** 出错对象锚点（CSS 选择器，如 `[data-novel-source-row="x"]`）：定位跳转 + 行内标记共用。
   *  这一层是**内存里的瞬态条目**（不落盘、不上 wire）：读者一律按「值是不是 undefined」判，
   *  所以键的缺席与显式 undefined 在这里是同一件事。 */
  anchor?: string | undefined
}

const store = createStore<{ entries: TransientEntry[] }>({ entries: [] })
let nextId = 1

/** 成功条自动退场时长 */
const OK_TTL_MS = 2500
const timers = new Map<number, ReturnType<typeof setTimeout>>()

export function useTransient(): { entries: TransientEntry[]; dismiss: (id: number) => void } {
  const { entries } = useStore(store)
  return { entries, dismiss }
}

/** 行内装饰层用的布尔 selector：useSyncExternalStore 快照是原始值——条目变化只唤醒
 *  快照翻转的行（大列表逐条订阅，全量重渲染不可接受）。SSR 快照 false（无标记）。 */
export function useTransientFlag(match: (e: TransientEntry) => boolean): boolean {
  return useSyncExternalStore(
    store.subscribe,
    () => store.get().entries.some(match),
    () => false,
  )
}

/** 非 React 读口（测试/调试） */
export function transientEntries(): TransientEntry[] {
  return store.get().entries
}

function push(kind: TransientKind, label: string, anchor?: string): number {
  const id = nextId++
  store.set({ entries: [...store.get().entries, { id, kind, label, anchor }] })
  return id
}

function remove(id: number): void {
  const t = timers.get(id)
  if (t !== undefined) {
    clearTimeout(t)
    timers.delete(id)
  }
  const { entries } = store.get()
  if (entries.some((e) => e.id === id)) store.set({ entries: entries.filter((e) => e.id !== id) })
}

export function pushError(label: string, anchor?: string): number {
  return push('error', label, anchor)
}

export function dismiss(id: number): void {
  remove(id)
}

/** 显式保存类成功（少而淡策略）：TTL 自动退场 */
export function pushOk(label: string): number {
  const id = push('ok', label)
  timers.set(
    id,
    setTimeout(() => remove(id), OK_TTL_MS),
  )
  return id
}

/** 插件卸载（热替换 / 停用）时收口：清掉在途 TTL 定时器，旧模块回调不再于卸载后触发。 */
export function disposeTransientTimers(): void {
  for (const t of timers.values()) clearTimeout(t)
  timers.clear()
}

/** 测试专用：清空队列与定时器（模块级 store 会跨用例残留） */
export function resetTransient(): void {
  disposeTransientTimers()
  store.set({ entries: [] })
}
