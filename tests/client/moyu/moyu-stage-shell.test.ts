// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { ls } from '../../../packages/client/src/app/util.js'
import { deriveMoyuEscState, EscStopSequence, escLayerOf } from '../../../packages/client/src/moyu/stage-chrome.js'
import { MoyuStageShell } from '../../../packages/client/src/moyu/views/stage-shell.js'
import type { MoyuStageEscInput } from '../../../packages/client/src/moyu/views/stage-shell.js'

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
  return new MoyuStageShell(undefined, now === undefined ? {} : { now })
}

describe('摸鱼舞台 Esc 判定', () => {
  it('多层同时打开时先关菜单，隐藏的预览和详情不消耗按键', () => {
    const active = {
      menu: null,
      ctxOpen: false,
      quickOpen: true,
      detailSelected: 'c1',
      activeTab: 'trajectory' as const,
      dockOpen: true,
      activeDockTab: 'readme',
      searchOpen: true,
      filter: 'x',
    }
    const layer = (patch: Partial<Parameters<typeof deriveMoyuEscState>[0]> = {}, composerOpen = false) =>
      escLayerOf(deriveMoyuEscState({ ...active, ...patch }, composerOpen))
    expect(layer({ menu: 'more' })).toBe('menu')
    expect(layer({ ctxOpen: true })).toBe('menu')
    expect(layer({}, true)).toBe('menu')
    expect(layer()).toBe('quick-open')
    const detail = { quickOpen: false }
    expect(layer(detail)).toBe('detail')
    const preview = { ...detail, activeTab: 'chat' as const }
    expect(layer(preview)).toBe('preview')
    const search = { ...preview, dockOpen: false }
    expect(layer(search)).toBe('search-clear')
    expect(layer({ ...search, filter: '' })).toBe('search-close')
    expect(layer({ ...search, searchOpen: false })).toBe('exit')
  })

  it('双击窗口含 500ms 边界，计时从零起也须按两次，停止流式或重置都会清掉前一次', () => {
    const seq = new EscStopSequence()
    expect(seq.press(0, true)).toBe(false)
    expect(seq.press(500, true)).toBe(true)
    expect(seq.press(1001, true)).toBe(false)
    expect(seq.press(1100, false)).toBe(false)
    expect(seq.press(1120, true)).toBe(false)
    expect(seq.press(1200, true)).toBe(true)
    seq.reset()
    expect(seq.press(1300, true)).toBe(false)
    const nearZero = new EscStopSequence()
    expect(nearZero.press(0.5, true)).toBe(false)
    expect(nearZero.press(600, true)).toBe(false)
  })
})

describe('MoyuStageShell：无头层序与联动', () => {
  it('Esc 逐层只收一层：菜单 → 快速打开 → 详情 → 预览 → 搜索清词 / 收框 → 退出', () => {
    const controller = make()
    const input = escInput()
    controller.openMenu('add')
    controller.handleStageEsc(input)
    expect(controller.state.menu).toBeNull()
    expect(input.dismissOverlays).toHaveBeenCalledTimes(1)
    expect(input.onClose).not.toHaveBeenCalled()

    controller.openDock()
    controller.openQuickOpen()
    controller.handleStageEsc(input)
    expect(controller.state.quickOpen).toBe(false)
    expect(input.focusDockTabOrTree).toHaveBeenCalledTimes(1)

    controller.selectViewTab('trajectory')
    controller.selectTrajectoryDetail('turn-1')
    controller.handleStageEsc(input)
    expect(controller.state.trajSelected).toBeNull()

    controller.openPreviewTab({ kind: 'readme' })
    controller.handleStageEsc(input)
    expect(controller.state.activeDockTab).toBe('files')

    controller.toggleFileSearch()
    controller.setFileFilter('关键字')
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
    controller.openMenu('add')
    input.sceneState = { ...input.sceneState, askShelf: true }
    controller.handleStageEsc(input)
    expect(controller.state.menu).toBe('add')
    expect(input.onClose).not.toHaveBeenCalled()
  })

  it('坞收起清掉瞬态菜单；打开预览 tab 自动展开坞并收起快速打开', () => {
    const controller = make()
    controller.openDock()
    controller.openQuickOpen()
    controller.openCtxMenu({ x: 10, y: 20, target: { kind: 'readme' } })
    controller.closeDock()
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

    controller.dismissNotice('missing')
    controller.closeDock()
    controller.closeListenPanel()
    controller.selectDockTab('files')
    controller.setFileFilter('')
    expect(onNotify).not.toHaveBeenCalled()

    controller.showToast('提示')
    expect(onNotify).toHaveBeenCalledTimes(1)
    controller.showToast('提示')
    controller.clearToast()
    expect(onNotify).toHaveBeenCalledTimes(3)
  })

  it('已读记录换书清空折叠现场、同书并进；通知可增删', () => {
    const controller = make()
    controller.toggleTurnFolded(1)
    controller.visitChapter('k1', 0, true)
    controller.visitChapter('k1', 2, true)
    expect([...controller.state.visited]).toEqual([0, 2])
    expect(controller.state.foldedTurns.has(1)).toBe(true)

    controller.setChapterSearch('第一章')
    controller.selectChapterActive(2)
    controller.visitChapter('k2', 0, false)
    expect(controller.state.visited.size).toBe(0)
    expect(controller.state.chapterFilter).toBe('')
    expect(controller.state.chapterActive).toBe(0)
    controller.visitChapter('k2', 0, true)
    expect([...controller.state.visited]).toEqual([0])
    expect(controller.state.foldedTurns.size).toBe(0)

    controller.addNotice({ id: 'n1', text: '第一行' })
    controller.addNotice({ id: 'n2', text: '第二行' })
    controller.dismissNotice('n1')
    expect(controller.state.notices).toEqual([{ id: 'n2', text: '第二行' }])
  })

  it('坞宽落盘钳制在舞台宽界内；拖拽只改预览，松手落一次盘', () => {
    const controller = make()
    controller.setStageRect({ left: 0, top: 0, width: 1000, height: 700 })
    controller.commitDockWidth(5000)
    expect(controller.state.savedDockWidth).toBe(600)
    expect(ls.getItem('novel.moyu.dockWidth')).toBe('600')

    controller.beginDockResize(500, 400)
    controller.previewDockResize(470)
    expect(controller.state.dragDockWidth).toBe(430)
    expect(controller.state.savedDockWidth).toBe(600)
    controller.finishDockResize()
    expect(controller.state.savedDockWidth).toBe(430)
    expect(controller.state.dragDockWidth).toBeNull()
    expect(ls.getItem('novel.moyu.dockWidth')).toBe('430')
  })
})
