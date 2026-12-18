import { useRef } from 'react'
import type { RefObject } from 'react'
import { EscStopSequence, deriveMoyuEscState, escLayerOf } from '../stage-chrome.js'
import type { MoyuLayerSource } from '../stage-chrome.js'
import type { ReaderSceneState } from '../../reader/reader-scene.js'
import { useDialogContract } from '../../ui/dialog.js'

export interface MoyuEscInput {
  uiRef: RefObject<(MoyuLayerSource & { sceneState: ReaderSceneState; streaming: boolean }) | null>
  panelRef: RefObject<HTMLDivElement | null>
  hasOverlay: () => boolean
  dismissOverlays: () => void
  closeQuickOpen: () => void
  onClose: () => void
  completeReveal: () => void
  setMenu: (menu: null) => void
  setListenPanelOpen: (open: boolean) => void
  setChapterFilter: (value: string) => void
  setCtxMenu: (menu: null) => void
  setTrajSelected: (value: null) => void
  setActiveDockTab: (id: string) => void
  setFilter: (value: string) => void
  setSearchOpen: (open: boolean) => void
  treeRef: RefObject<HTMLDivElement | null>
}

/** Esc 一层只收一层：菜单 → 快速打开 → 详情 → 预览 → 搜索 → 流式补完 → 退出。 */
export function useMoyuEsc(input: MoyuEscInput): void {
  const escStopRef = useRef(new EscStopSequence())
  const handleStageEsc = (): void => {
    const ui = input.uiRef.current
    if (ui === null || ui.sceneState.surface !== null || ui.sceneState.askShelf) return
    const action = escLayerOf(deriveMoyuEscState(ui, input.hasOverlay()))
    if (action === 'menu') {
      input.dismissOverlays()
      input.setMenu(null)
      input.setListenPanelOpen(false)
      input.setChapterFilter('')
      input.setCtxMenu(null)
      return
    }
    if (action === 'quick-open') {
      input.closeQuickOpen()
      return
    }
    if (action === 'detail') {
      input.setTrajSelected(null)
      return
    }
    if (action === 'preview') {
      input.setActiveDockTab('files')
      return
    }
    if (action === 'search-clear') {
      input.setFilter('')
      return
    }
    if (action === 'search-close') {
      input.setSearchOpen(false)
      input.treeRef.current?.focus()
      return
    }
    if (ui.streaming) {
      if (escStopRef.current.press(performance.now(), true)) input.completeReveal()
      return
    }
    escStopRef.current.reset()
    input.onClose()
  }
  useDialogContract({ stage: true, panelRef: input.panelRef, onClose: handleStageEsc })
}
