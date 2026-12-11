import { createStore, useStore } from './store.js'

/**
 * 小说面板是否挂载在宿主 `main` 槽里。常驻状态层（`shell.overlay`）与面板树是两个分支，
 * 面板被切走时 `routeStore` 仍保留离开前的页面——判断「用户是不是正站在搜索页」不能只看路由，
 * 否则停在搜索页切到宿主别的界面时，泳道会被误当成「那一页自己就是现场」而收起来。
 */
const presence = createStore<{ mounted: boolean }>({ mounted: false })

export function setPanelMounted(mounted: boolean): void {
  presence.set({ mounted })
}
export function usePanelMounted(): boolean {
  return useStore(presence).mounted
}

/** 测试复位（模块级 store 跨用例存活——同 `resetSearchSurface` / `resetPanelShelf` 先例） */
export function resetPanelPresenceForTests(): void {
  presence.set({ mounted: false })
}
