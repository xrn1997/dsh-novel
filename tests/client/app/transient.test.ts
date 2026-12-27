import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import {
  dismiss,
  pushError,
  pushOk,
  resetTransient,
  transientEntries,
} from '../../../packages/client/src/app/transient.js'
import { resetJobSurface } from '../../../packages/client/src/app/jobs.js'
import { NovelStatusOverlay } from '../../../packages/client/src/app/views/NovelStatusOverlay.js'
import { SettingsSection } from '../../../packages/client/src/sources/views/SettingsSection.js'

/** 瞬态统一层（「全局状态条」）：条目生命周期 + 状态条渲染分支 */

const kinds = (): string[] => transientEntries().map((e) => e.kind)

describe('transient 条目生命周期', () => {
  beforeEach(resetTransient)
  afterEach(() => {
    resetTransient()
    vi.useRealTimers()
  })

  it('ok：TTL 自动退场（少而淡——成功不粘屏）', () => {
    vi.useFakeTimers()
    pushOk('已保存登录态')
    expect(kinds()).toEqual(['ok'])
    vi.advanceTimersByTime(2500)
    expect(transientEntries()).toEqual([])
  })
  it('error：sticky——不自动退场，dismiss 才移除', () => {
    vi.useFakeTimers()
    const id = pushError('boom')
    vi.advanceTimersByTime(60_000)
    expect(kinds()).toEqual(['error'])
    dismiss(id)
    expect(transientEntries()).toEqual([])
  })
})

describe('全局状态条渲染分支（renderToString；住址＝shell.overlay 的常驻层）', () => {
  beforeEach(() => {
    resetTransient()
    resetJobSurface()
  })
  afterEach(() => {
    resetTransient()
    resetJobSurface()
  })

  it('空闲零占用：无条目无任务 → 条身整体不渲染', () => {
    const html = renderToString(createElement(NovelStatusOverlay, { focusPanel: () => {} }))
    expect(html).not.toContain('data-novel-status-bar')
  })
  it('有错误 → 状态条渲染：文案 + 「定位 →」（带 anchor 时）', () => {
    pushError('「笔趣阁」启停失败：boom', '[data-novel-source-row="a1"]')
    pushError('批量删除失败：boom2') // 无 anchor：不出定位按钮
    const html = renderToString(createElement(NovelStatusOverlay, { focusPanel: () => {} }))
    expect(html).toContain('data-novel-status-bar')
    expect(html).toContain('「笔趣阁」启停失败：boom')
    expect(html).toContain('定位 →')
    expect(html.match(/定位 →/g)).toHaveLength(1) // 仅带 anchor 的条目有定位按钮
  })
  it('有成功 → 状态条渲染 ✓；行内不插「保存中…」行（文案归条）', () => {
    pushOk('已保存登录态')
    const html = renderToString(createElement(NovelStatusOverlay, { focusPanel: () => {} }))
    expect(html).toContain('data-novel-status-bar')
    expect(html).toContain('已保存登录态')
  })
  it('书源管理区不自带状态条——同一读数不留第二住址', () => {
    pushOk('已保存登录态')
    expect(renderToString(createElement(SettingsSection))).not.toContain('data-novel-status-bar')
  })
})
