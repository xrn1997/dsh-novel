// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MoyuStageController } from '../../../packages/client/src/moyu/views/moyu-stage-controller.js'
import type { MoyuStageEscInput } from '../../../packages/client/src/moyu/views/moyu-stage-controller.js'

/**
 * 舞台控制器（无 DOM）：Esc 层序、预览 tab 与坞收起联动在进程内验证——
 * 视图只负责把层源与回调喂进来，判据本身不再绑 jsdom。
 */
function escInput(over: Partial<MoyuStageEscInput> = {}): MoyuStageEscInput {
  return {
    sceneState: {
      surface: null,
      note: null,
      askShelf: false,
      seatAdded: false,
      joinBusy: false,
      joinError: null,
      mask: false,
      escOwner: 'none',
    },
    streaming: false,
    hasOverlay: () => false,
    dismissOverlays: vi.fn(),
    focusDockTabOrTree: vi.fn(),
    focusTree: vi.fn(),
    completeReveal: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
}

function make(now?: () => number) {
  return new MoyuStageController(undefined, now === undefined ? {} : { now })
}

describe('MoyuStageController：无头层序与联动', () => {
  it('Esc 逐层只收一层：菜单 → 快速打开 → 详情 → 预览 → 搜索清词 / 收框 → 退出', () => {
    const controller = make()
    const input = escInput()
    controller.setMenu('add')
    controller.handleStageEsc(input)
    expect(controller.state.menu).toBeNull()
    expect(input.dismissOverlays).toHaveBeenCalledTimes(1)
    expect(input.onClose).not.toHaveBeenCalled()

    controller.setDockOpen(true)
    controller.setQuickOpen(true)
    controller.handleStageEsc(input)
    expect(controller.state.quickOpen).toBe(false)
    expect(input.focusDockTabOrTree).toHaveBeenCalledTimes(1)

    controller.setActiveTab('trajectory')
    controller.setTrajSelected('turn-1')
    controller.handleStageEsc(input)
    expect(controller.state.trajSelected).toBeNull()

    controller.openPreviewTab({ kind: 'readme' })
    controller.handleStageEsc(input)
    expect(controller.state.activeDockTab).toBe('files')

    controller.setSearchOpen(true)
    controller.setFilter('关键字')
    controller.handleStageEsc(input)
    expect(controller.state.filter).toBe('')
    controller.handleStageEsc(input)
    expect(controller.state.searchOpen).toBe(false)
    expect(input.focusTree).toHaveBeenCalledTimes(1)

    controller.handleStageEsc(input)
    expect(input.onClose).toHaveBeenCalledTimes(1)
  })

  it('流式中 Esc：单击不退出，500ms 内双击补完当前章', () => {
    let clock = 1000
    const controller = make(() => clock)
    const input = escInput({ streaming: true })
    controller.handleStageEsc(input)
    expect(input.completeReveal).not.toHaveBeenCalled()
    expect(input.onClose).not.toHaveBeenCalled()
    clock += 300
    controller.handleStageEsc(input)
    expect(input.completeReveal).toHaveBeenCalledTimes(1)
    expect(input.onClose).not.toHaveBeenCalled()
  })

  it('浮层或模态在场时 Esc 不分层（交给宿主 dialog 契约）', () => {
    const controller = make()
    const input = escInput()
    controller.setMenu('add')
    input.sceneState = { ...input.sceneState, askShelf: true }
    controller.handleStageEsc(input)
    expect(controller.state.menu).toBe('add')
    expect(input.onClose).not.toHaveBeenCalled()
  })

  it('坞收起清掉瞬态菜单；打开预览 tab 自动展开坞并收起快速打开', () => {
    const controller = make()
    controller.setDockOpen(true)
    controller.setQuickOpen(true)
    controller.setCtxMenu({ x: 10, y: 20, target: { kind: 'readme' } })
    controller.setDockOpen(false)
    expect(controller.state).toMatchObject({ dockOpen: false, quickOpen: false, ctxMenu: null })

    controller.openPreviewTab({ kind: 'readme' })
    expect(controller.state.dockOpen).toBe(true)
    expect(controller.state.quickOpen).toBe(false)
    expect(controller.state.activePreview).not.toBeNull()
    controller.closePreviewTab(controller.state.activeDockTab)
    expect(controller.state.activeDockTab).toBe('files')
    expect(controller.state.activePreview).toBeNull()
  })

  it('同值写与无变化收起不通知订阅者（避免滚动与 70ms 流式 tick 空重渲）', () => {
    const controller = make()
    const onNotify = vi.fn()
    controller.subscribe(onNotify)

    controller.setShowToBottom(false)
    controller.setDockOpen(false)
    controller.setListenPanelOpen(false)
    controller.setReadingPos((prev) => prev)
    expect(onNotify).not.toHaveBeenCalled()

    controller.setShowToBottom(true)
    expect(onNotify).toHaveBeenCalledTimes(1)
    controller.setShowToBottom(true)
    expect(onNotify).toHaveBeenCalledTimes(1)
  })
})
