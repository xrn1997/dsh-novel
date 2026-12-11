import { useCallback, useEffect, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { RefObject } from 'react'
import type { MoyuMenuKey } from '../stage-chrome.js'
import type { MoyuCtxMenu } from './types.js'

export interface MoyuMenus {
  menu: MoyuMenuKey
  setMenu: (menu: MoyuMenuKey | ((prev: MoyuMenuKey) => MoyuMenuKey)) => void
  ctxMenu: MoyuCtxMenu | null
  setCtxMenu: (menu: MoyuCtxMenu | null) => void
  quickOpen: boolean
  setQuickOpen: Dispatch<SetStateAction<boolean>>
  focusDockTabOrTree: () => void
  closeQuickOpen: (cause?: 'escape' | 'outside') => void
}

/** 舞台的菜单面：菜单键、右键菜单、快速打开与「收起后焦点还回坞 tab」。 */
export function useMoyuMenus(input: {
  dockRef: RefObject<HTMLElement | null>
  treeRef: RefObject<HTMLDivElement | null>
  dockOpen: boolean
}): MoyuMenus {
  const { dockRef, treeRef, dockOpen } = input
  const [menu, setMenu] = useState<MoyuMenuKey>(null)
  const [ctxMenu, setCtxMenu] = useState<MoyuCtxMenu | null>(null)
  const [quickOpen, setQuickOpen] = useState(false)

  const focusDockTabOrTree = useCallback((): void => {
    window.requestAnimationFrame(() => {
      const activeTab =
        dockRef.current?.querySelector<HTMLElement>('.novel-moyu-dock-tab.is-on .novel-moyu-dock-tab-main') ?? null
      if (activeTab !== null) {
        activeTab.focus()
        return
      }
      treeRef.current?.focus()
    })
  }, [dockRef, treeRef])

  const closeQuickOpen = useCallback(
    (cause: 'escape' | 'outside' = 'escape'): void => {
      setQuickOpen(false)
      if (cause !== 'outside') focusDockTabOrTree()
    },
    [focusDockTabOrTree],
  )

  useEffect(() => {
    if (dockOpen) return
    setQuickOpen(false)
    setCtxMenu(null)
  }, [dockOpen])

  useEffect(() => {
    const close = (): void => {
      setQuickOpen(false)
      setCtxMenu(null)
    }
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('resize', close)
    }
  }, [])

  return { menu, setMenu, ctxMenu, setCtxMenu, quickOpen, setQuickOpen, focusDockTabOrTree, closeQuickOpen }
}
