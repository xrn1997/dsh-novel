import { useCallback, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { previewTabIdOf } from './types.js'
import type { PreviewTab, PreviewTarget } from './types.js'

export interface PreviewTabs {
  previewTabs: PreviewTab[]
  activeDockTab: string
  setActiveDockTab: Dispatch<SetStateAction<string>>
  openPreviewTab: (target: PreviewTarget) => void
  closePreviewTab: (id: string) => void
  closeOtherPreviewTabs: (id: string) => void
  activePreview: PreviewTab | null
}

/**
 * 文件坞的预览 tab 面：开 / 关 / 只留这一枚与当前激活 tab 都在这里，
 * 舞台只负责把「打开预览顺手收起快速打开 / 展开坞」的联动注入。
 */
export function usePreviewTabs(opts: {
  setDockOpen: (open: boolean) => void
  setQuickOpen: (open: boolean) => void
}): PreviewTabs {
  const [previewTabs, setPreviewTabs] = useState<PreviewTab[]>([])
  const [activeDockTab, setActiveDockTab] = useState<string>('files')

  const { setDockOpen, setQuickOpen } = opts
  const openPreviewTab = useCallback(
    (target: PreviewTarget): void => {
      setDockOpen(true)
      const id = previewTabIdOf(target)
      setPreviewTabs((prev) => (prev.some((tab) => tab.id === id) ? prev : [...prev, { ...target, id }]))
      setActiveDockTab(id)
      setQuickOpen(false)
    },
    [setDockOpen, setQuickOpen],
  )

  const closePreviewTab = useCallback((id: string): void => {
    setPreviewTabs((prev) => prev.filter((tab) => tab.id !== id))
    setActiveDockTab((current) => (current === id ? 'files' : current))
  }, [])

  const closeOtherPreviewTabs = useCallback((id: string): void => {
    setPreviewTabs((prev) => prev.filter((tab) => tab.id === id))
    setActiveDockTab(id)
  }, [])

  return {
    previewTabs,
    activeDockTab,
    setActiveDockTab,
    openPreviewTab,
    closePreviewTab,
    closeOtherPreviewTabs,
    activePreview: previewTabs.find((tab) => tab.id === activeDockTab) ?? null,
  }
}
