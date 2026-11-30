// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  attachMoyuHost,
  bindMoyuWorkspace,
  moyuHostStore,
  moyuWorkspaceStore,
  openPluginList,
  patchMoyuHostPort,
  refreshMoyuHostPort,
  refreshMoyuWorkspaces,
  resetMoyuHostForTests,
  restoreMoyuWorkspaceBinding,
  watchMoyuLaunchFaces,
} from '../../../src/client/moyu/host.js'
import { ls } from '../../../src/client/app/util.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'

describe('摸鱼宿主服务窄口', () => {
  beforeEach(() => {
    resetMoyuHostForTests()
    ls.removeItem('novel.moyu.workspace')
  })

  it('重取端口保留输入触发器与命令 UI 服务面', () => {
    const host = makeFakeMoyuHost()
    const inputTriggers = { sessionOf: () => undefined }
    const commandUi = { popupFor: () => undefined }
    host.port.inputTriggers = inputTriggers as never
    host.port.commandUi = commandUi as never
    const stop = attachMoyuHost({}, () => host.port)
    refreshMoyuHostPort()
    expect(moyuHostStore.get().port?.inputTriggers).toBe(inputTriggers)
    expect(moyuHostStore.get().port?.commandUi).toBe(commandUi)
    stop()
  })

  it('工作区选择落 localStorage，恢复读同一份', () => {
    bindMoyuWorkspace('w-9')
    expect(moyuWorkspaceStore.get().boundId).toBe('w-9')
    resetMoyuHostForTests()
    restoreMoyuWorkspaceBinding()
    expect(moyuWorkspaceStore.get().boundId).toBe('w-9')
    bindMoyuWorkspace(null)
    expect(ls.getItem('novel.moyu.workspace')).toBeNull()
  })

  it('枚举面未就绪（pending 空快照）时不裁决选择：持久化选择不许被 loading 首帧误删', () => {
    const host = makeFakeMoyuHost()
    bindMoyuWorkspace('w-9')
    refreshMoyuWorkspaces(host.port)
    expect(moyuWorkspaceStore.get().boundId).toBe('w-9')
    expect(ls.getItem('novel.moyu.workspace')).toBe('w-9')
    host.workspaces.setItems([{ workspaceId: 'w-9', title: '工作区九' }])
    expect(moyuWorkspaceStore.get().boundId).toBe('w-9')
  })

  it('工作区枚举面换代：选择不在列表里即收敛为空（陈旧选择不画在 chip 上）', () => {
    const host = makeFakeMoyuHost()
    bindMoyuWorkspace('w-gone')
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    refreshMoyuWorkspaces(host.port)
    expect(moyuWorkspaceStore.get().boundId).toBeNull()
    expect(ls.getItem('novel.moyu.workspace')).toBeNull()
  })

  it('工作区枚举面：有服务出标题行并可订阅；缺席＝隐藏（available=false）', () => {
    const host = makeFakeMoyuHost()
    const stop = refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    expect(moyuWorkspaceStore.get()).toMatchObject({
      available: true,
      options: [{ workspaceId: 'w-1', title: '工作区一' }],
    })
    stop()
    const bare = makeFakeMoyuHost()
    bare.port.workspaces = undefined
    bindMoyuWorkspace('w-9')
    refreshMoyuWorkspaces(bare.port)
    expect(moyuWorkspaceStore.get().available).toBe(false)
    expect(moyuWorkspaceStore.get().boundId).toBe('w-9')
    expect(ls.getItem('novel.moyu.workspace')).toBe('w-9')
  })

  it('枚举面快照形状认不出：隐藏、不清持久化选择、不抛（失败半径＝这一格）', () => {
    const host = makeFakeMoyuHost()
    bindMoyuWorkspace('w-9')
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setSnapshotShape({ phase: 'ready' })
    expect(moyuWorkspaceStore.get()).toMatchObject({ available: false, options: [], boundId: 'w-9' })
    host.workspaces.setSnapshotShape({ items: [{ workspaceId: 'w-9', title: 9 }] })
    expect(moyuWorkspaceStore.get().options).toEqual([])
  })

  it('工作区快照或订阅抛错：只降级这一格，不抛且保留持久化选择', () => {
    const host = makeFakeMoyuHost()
    bindMoyuWorkspace('w-9')
    refreshMoyuWorkspaces(host.port)
    host.workspaces.failSnapshot = true
    expect(() => refreshMoyuWorkspaces(host.port)).not.toThrow()
    expect(moyuWorkspaceStore.get()).toMatchObject({ available: false, options: [], boundId: 'w-9' })
    host.workspaces.failSnapshot = false
    host.workspaces.failSubscribe = true
    expect(() => refreshMoyuWorkspaces(host.port)).not.toThrow()
    expect(moyuWorkspaceStore.get()).toMatchObject({ available: false, options: [], boundId: 'w-9' })
  })

  it('工作区行缺合法 id 时只剪该行，不把 undefined 字符串当成目标', () => {
    const host = makeFakeMoyuHost()
    host.workspaces.setSnapshotShape({ phase: 'ready', items: [
      { title: '坏行' },
      { workspaceId: {}, title: '坏 id' },
      { workspaceId: 'w-1', title: '好行' },
    ] })
    refreshMoyuWorkspaces(host.port)
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-1', title: '好行' }])
  })

  it('宿主真导航入口：浏览更多插件＝openList；服务缺席＝该行隐藏', () => {
    const host = makeFakeMoyuHost()
    expect(openPluginList(host.port)).toBe(true)
    expect(host.openListCalls).toBe(1)
    const bare = makeFakeMoyuHost()
    bare.port.pluginNavigation = undefined
    expect(openPluginList(bare.port)).toBe(false)
  })

  it('attachMoyuHost 的摘除句柄收掉工作区订阅', () => {
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一' }])
    expect(moyuWorkspaceStore.get().options).toHaveLength(1)
    stop()
    host.workspaces.setItems([{ workspaceId: 'w-2', title: '工作区二' }])
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-1', title: '工作区一' }])
  })

  it('服务晚到：apply 时的空快照可经 refreshMoyuHostPort 重取，摘除即收口', () => {
    const late = makeFakeMoyuHost()
    const stop = attachMoyuHost({}, () => late.port)
    expect(moyuHostStore.get().port).toEqual({})
    refreshMoyuHostPort()
    expect(moyuHostStore.get().port?.sessions).toBe(late.sessions)
    expect(moyuHostStore.get().port?.uiWorkspace).toBe(late.port.uiWorkspace)
    stop()
    expect(moyuHostStore.get().port).toBeNull()
  })

  it('重取端口保留分面并入的发射目录（增量不被顶层重取冲掉）', () => {
    const late = makeFakeMoyuHost()
    const stop = attachMoyuHost({}, () => late.port)
    const presetFace = {
      list: async () => ({ ok: true as const, value: { presets: [] } }),
      select: async () => ({ ok: true as const, value: undefined }),
    }
    patchMoyuHostPort({ agentPresets: presetFace })
    refreshMoyuHostPort()
    expect(moyuHostStore.get().port?.agentPresets).toBe(presetFace)
    expect(moyuHostStore.get().port?.sessions).toBe(late.sessions)
    stop()
  })

  it('发射目录注入对缺席命名空间静默跳过：宽松 tracker 提前回调也不抛、不误并入', () => {
    // 各代 tracker 的回调时机不一：回调里对 `remote.*` 缺席面做裸转型会在 apply 期抛，
    // 把「接入失败」误报出来、还会带走后面的 draft 生命周期（与 read() 同一条缺席纪律）。
    const host = makeFakeMoyuHost()
    const stop = attachMoyuHost(host.port)
    const loose = {
      inject: (_deps: string[], callback: (scope: unknown) => unknown): unknown => callback({}),
    }
    expect(() => watchMoyuLaunchFaces(loose as unknown as Context)).not.toThrow()
    expect(moyuHostStore.get().port?.agentPresets).toBeUndefined()
    expect(moyuHostStore.get().port?.permissionPresets).toBeUndefined()
    expect(moyuHostStore.get().port?.sessionRemote).toBeUndefined()
    stop()
  })
})
