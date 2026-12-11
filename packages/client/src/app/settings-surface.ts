import type { OnEffectiveValue } from '../sources/config-page.js'
import type { RemoteSettingsLike } from '../sources/config-settings.js'
import { createStore, useStore } from './store.js'

/**
 * 设置面（宿主 `ctx.remote.settings`）在浏览器半的交接点。
 *
 * 设置页已经从宿主插件详情页搬进小说面板的「设置」tab，但 `remote.settings` 仍是**可选**能力：
 * `apply` 里由 `ctx.inject(['remote', 'remote.settings'], …)` 递进来，宿主没有设置面时这一格缺席。
 * 面板的 `main` 槽注册得比 inject 早，且不能为了一个可选服务把整个面板卡住，所以这里用一条
 * 模块级 store 做交接：inject 到了就挂上（同时把 `dispose` 交给 `ctx.effect`），读侧是
 * `useSettingsSurface`。
 *
 * 口径：
 * ① **缺席 ≠ 页面消失**：设置 tab 常驻（IA 是固定的），没有设置面时页内显示「服务不可用」；
 * ② **只挂最后一份**：后挂的面覆盖先挂的；旧 disposer 只清「还是自己那一份」时才清，
 *    避免热替换时把新面误摘掉；
 * ③ 值协议仍归宿主：这里只递 `describe` / `mutate` 与生效值回调，不读不写字段。
 */
export interface SettingsSurface {
  remote: RemoteSettingsLike
  /** 每次读到生效值（初始 / 保存 / 恢复默认 / 冲突重读）推进听书缺省快照的同一发。 */
  refresh: OnEffectiveValue
}

/**
 * 设置面生命周期三态：
 * - `pending`：`apply` 已挂上 `ctx.inject(['remote', 'remote.settings'])`、等待宿主交付（最多等
 *   `SETTINGS_SURFACE_WAIT_MS`，避免首帧误报「不可用」）；
 * - `absent`：独立挂载 / 超时未到 / 宿主显式交来无效面 / 已退订；
 * - `ready`：设置面已就绪。
 */
export type SettingsSurfaceState =
  | { status: 'pending' }
  | { status: 'absent' }
  | { status: 'ready'; surface: SettingsSurface }

/** 等待可选 `remote.settings` 注入的宽限期：首帧先报「等待就绪」，超时才落成「不可用」。 */
export const SETTINGS_SURFACE_WAIT_MS = 1500

const store = createStore<SettingsSurfaceState>({ status: 'absent' })
let waitTimer: ReturnType<typeof setTimeout> | null = null
let waitToken = 0

function clearWaitTimer(): void {
  waitToken += 1
  if (waitTimer !== null) {
    clearTimeout(waitTimer)
    waitTimer = null
  }
}

/** 插件入口挂上可选 inject 时开启「未到」宽限窗口；同步命中时会被随后立刻到来的 `setSettingsSurface` 覆盖。 */
export function beginSettingsSurfaceWait(waitMs: number = SETTINGS_SURFACE_WAIT_MS): () => void {
  clearWaitTimer()
  const token = waitToken
  if (store.get().status !== 'ready') {
    store.set({ status: 'pending' })
    waitTimer = setTimeout(() => {
      waitTimer = null
      if (waitToken === token && store.get().status === 'pending') {
        store.set({ status: 'absent' })
      }
    }, waitMs)
  }
  return () => {
    if (waitToken === token) clearWaitTimer()
    if (store.get().status === 'pending') store.set({ status: 'absent' })
  }
}

/** 显式宣告设置面缺席（如注入回调拿到了空面或缺少方法），不让页面白等满超时。 */
export function markSettingsSurfaceAbsent(): void {
  clearWaitTimer()
  if (store.get().status !== 'ready') store.set({ status: 'absent' })
}

/** 挂上设置面；返回的 disposer 只摘自己那一份。 */
export function setSettingsSurface(surface: SettingsSurface): () => void {
  clearWaitTimer()
  store.set({ status: 'ready', surface })
  return () => {
    const cur = store.get()
    if (cur.status === 'ready' && cur.surface === surface) store.set({ status: 'absent' })
  }
}

export function useSettingsSurface(): SettingsSurfaceState {
  return useStore(store)
}

/** 测试专用：清模块级现场，避免用例之间串面（生产只靠 disposer）。 */
export function resetSettingsSurfaceForTests(): void {
  clearWaitTimer()
  store.set({ status: 'absent' })
}
