// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  attachMoyuHost,
  bindMoyuWorkspace,
  moyuHostPortOf,
  moyuHostStore,
  moyuWorkspaceStore,
  openPluginList,
  patchMoyuHostPort,
  refreshMoyuHostPort,
  refreshMoyuWorkspaces,
  resetMoyuHostForTests,
  restoreMoyuWorkspaceBinding,
  watchMoyuHostServices,
  watchMoyuLaunchFaces,
} from '../../../packages/client/src/moyu/host.js'
import {
  bindMoyuDraft,
  moyuDraftStore,
  resetMoyuDraftForTests,
  setMoyuDraftText,
  watchMoyuDraftLifecycle,
} from '../../../packages/client/src/moyu/draft.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { ls } from '../../../packages/client/src/app/util.js'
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

  it('开发者工具偏好：读宿主 ui-settings，只在明确关闭时返回 false；设置服务缺席＝不误伤', () => {
    const withForm = (enabled: unknown): Context => {
      const ctx = new Context()
      ctx.reflect.provide('configForms', {
        get: (entryId: string) => ({
          getSnapshot: () => (entryId === 'ui-settings' ? { value: { enabled } } : {}),
        }),
      })
      return ctx
    }
    expect(moyuHostPortOf(withForm(false)).modeSettings?.developerTools).toBe(false)
    expect(moyuHostPortOf(withForm(true)).modeSettings?.developerTools).toBe(true)
    // 文档未载入（value 缺席）按开启处理，避免首帧把 PTC / 极简误藏。
    expect(moyuHostPortOf(withForm(undefined)).modeSettings?.developerTools).toBe(true)
    expect(moyuHostPortOf(new Context()).modeSettings).toBeUndefined()
  })

  it('会话模式的聊天开关只认就绪快照，设置变更通知随订阅卸载', () => {
    const ctx = new Context()
    let status = 'unavailable'
    let chatEnabled = false
    const listeners = new Map<string, () => void>()
    ctx.reflect.provide('configForms', {
      get: (id: string) => ({
        getSnapshot: () =>
          id === 'ui-agent-preset' ? { status, value: { chatEnabled } } : { status, value: { legacyEnabled: false } },
        subscribe: (listener: () => void) => {
          listeners.set(id, listener)
          return () => listeners.delete(id)
        },
      }),
    })
    const settings = moyuHostPortOf(ctx).modeSettings
    const changed = vi.fn()
    const stop = settings?.subscribe?.(changed)
    expect(settings?.chatEnabled).toBeUndefined()
    expect(settings?.legacyEnabled).toBeUndefined()
    status = 'ready'
    expect(settings?.chatEnabled).toBe(false)
    chatEnabled = true
    listeners.get('ui-agent-preset')?.()
    listeners.get('agent-preset-registry')?.()
    expect(changed.mock.calls).toEqual([['view'], ['registry']])
    expect(settings?.chatEnabled).toBe(true)
    expect(settings?.legacyEnabled).toBe(false)
    stop?.()
    expect(listeners.size).toBe(0)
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
    host.workspaces.setSnapshotShape({
      phase: 'ready',
      items: [{ title: '坏行' }, { workspaceId: {}, title: '坏 id' }, { workspaceId: 'w-1', title: '好行' }],
    })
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
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-1', title: '工作区一', path: '/w/w-1' }])
  })

  it('0.4+ 工作区环境面优先投影默认环境主目录并跟随变化，旧宿主无 environments 时回退行内 path', () => {
    const host = makeFakeMoyuHost()
    const stop = refreshMoyuWorkspaces(host.port)
    host.workspaces.setItems([{ workspaceId: 'w-1', title: '工作区一', path: '/old/a', defaultEnvironmentId: 'env-1' }])
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-1', title: '工作区一', path: '/old/a' }])

    // 0.4+ 宿主修改环境主目录后，environments 推送先于 list 到达也应立即更新投影。
    host.workspaces.setEnvironments([{ environmentId: 'env-1', resources: [{ kind: 'dir', path: '/new/b' }] }])
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-1', title: '工作区一', path: '/new/b' }])
    stop()

    // 旧宿主（无 environments 成员）：照常从 WorkspaceView.path 读取，不抛错。
    const legacy = makeFakeMoyuHost()
    legacy.port.workspaces = { list: legacy.workspaces.list } as never
    legacy.workspaces.setItems([{ workspaceId: 'w-2', title: '旧工作区', path: '/legacy/w2' }])
    const stopLegacy = refreshMoyuWorkspaces(legacy.port)
    expect(moyuWorkspaceStore.get().options).toEqual([{ workspaceId: 'w-2', title: '旧工作区', path: '/legacy/w2' }])
    stopLegacy()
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

  it('读服务抛错与缺席分开：留一次带服务名的 console.error，仍只降级这一格', () => {
    const workspacesFace = { list: { getSnapshot: () => ({ phase: 'ready', items: [] }) } }
    const seen: string[] = []
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      seen.push(args.map(String).join(' '))
    })
    try {
      const ctx = {
        get: (name: string): unknown => {
          if (name === 'sessions') throw new Error('inject denied')
          if (name === 'workspaces') return workspacesFace
          return undefined
        },
      } as unknown as Context
      const port = moyuHostPortOf(ctx)
      expect(port.sessions).toBeUndefined()
      expect(port.workspaces).toBe(workspacesFace)
      expect(seen).toHaveLength(1)
      expect(seen[0]).toContain('"sessions"')
      // 同一格第二次读失败不刷屏：每格一次。
      moyuHostPortOf(ctx)
      expect(seen).toHaveLength(1)
    } finally {
      error.mockRestore()
    }
  })

  it('浏览更多插件：宿主导航面抛错返回 false，不把异常冒到 React 事件', () => {
    const host = makeFakeMoyuHost()
    host.port.pluginNavigation = {
      openList: () => {
        throw new Error('navigation failed')
      },
    }
    expect(openPluginList(host.port)).toBe(false)
  })

  it('必需宿主面退场：模块级租约收口带内容走 recovery（真 cordis 跟踪器）', async () => {
    resetMoyuDraftForTests()
    const host = makeFakeMoyuHost()
    await bindMoyuDraft(host.port, 'w-1')
    expect(setMoyuDraftText('keep me')).toBe(true)
    const root = new Context()
    const removeConversation = root.reflect.provide('conversation', { placeholder: true })
    // 生产在 apply 时先挂端口快照（`client/index.tsx`）：服务退场的后果由生命周期订阅端口 store 判定，
    // 没有端口就没人重判 `moyuLeaseFacesReady`。
    const stopHost = attachMoyuHost(host.port)
    const fiber = await root.use({
      name: 'moyu-lease-probe',
      apply(ctx) {
        watchMoyuDraftLifecycle(ctx)
        watchMoyuHostServices(ctx, () => host.port)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await removeConversation()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.sessions.releasedSessionIds).toContain('s-1')
    expect(moyuDraftStore.get()).toMatchObject({
      status: 'accepted',
      sessionId: 's-1',
      draft: 'keep me',
      message: zhTranslate('reader.moyu.services.gone'),
    })
    // 现场与「打开宿主会话」入口都还在：这是租约释放后的可恢复态，不是空白终端。
    expect(moyuDraftStore.get().sessionId).toBe('s-1')
    expect(moyuDraftStore.get().message).toBe(zhTranslate('reader.moyu.services.gone'))
    await fiber.dispose()
    stopHost()
    resetMoyuDraftForTests()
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
    expect(moyuHostStore.get().port?.modelsRemote).toBeUndefined()
    expect(moyuHostStore.get().port?.sessionRemote).toBeUndefined()
    stop()
  })
})
