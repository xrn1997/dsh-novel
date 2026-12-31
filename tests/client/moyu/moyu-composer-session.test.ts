// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import {
  MoyuComposerSession,
  type MoyuComposerShellBridge,
} from '../../../packages/client/src/moyu/composer-session.js'
import {
  initialSnapshot,
  moyuDraftStore,
  resetMoyuDraftForTests,
  bindMoyuDraft,
  setMoyuDraftText,
} from '../../../packages/client/src/moyu/draft.js'
import type { MoyuDraftSnapshot } from '../../../packages/client/src/moyu/draft.js'
import type { MoyuSessionId, MoyuWorkspaceState } from '../../../packages/client/src/moyu/host.js'
import { zhTranslate } from '../../../packages/client/src/copy/index.js'
import { makeFakeMoyuHost } from './fake-moyu-host.js'
import type { FakeMoyuHost } from './fake-moyu-host.js'

function shellBridge() {
  const shell: MoyuComposerShellBridge = {
    openMenu: vi.fn(),
    closeMenu: vi.fn(),
    closePresetMenuIfHidden: vi.fn(),
    showToast: vi.fn(),
  }
  return shell
}

function readyDraft(over: Partial<MoyuDraftSnapshot> = {}): MoyuDraftSnapshot {
  return { ...initialSnapshot, status: 'ready', sessionId: 's-1' as MoyuSessionId, draft: '你好世界', ...over }
}

function workspaceState(over: Partial<MoyuWorkspaceState> = {}): MoyuWorkspaceState {
  return {
    available: true,
    options: [{ workspaceId: 'w-1', title: '工作区一' }],
    boundId: 'w-1',
    ...over,
  }
}

function makeSession(host: FakeMoyuHost, over: { draft?: MoyuDraftSnapshot; workspace?: MoyuWorkspaceState } = {}) {
  const shell = shellBridge()
  const session = new MoyuComposerSession({
    t: zhTranslate,
    title: '测试书',
    toc: [{ name: '第一章', url: 'u1' }],
    currentChapter: 0,
    hostPort: host.port,
    workspace: over.workspace ?? workspaceState(),
    draftSnapshot: over.draft ?? readyDraft(),
    shell,
  })
  return { session, shell }
}

describe('MoyuComposerSession：发射、权限与提交流程（进程内）', () => {
  beforeEach(() => {
    resetMoyuDraftForTests()
  })
  afterEach(() => {
    resetMoyuDraftForTests()
  })

  it('目录就绪后校验发射参数；危险访问模式须确认，不可用访问模式拒绝发射', async () => {
    const host = makeFakeMoyuHost({ launchFaces: true })
    const { session, shell } = makeSession(host)
    const stop = session.startCatalog(host.port)
    try {
      await waitFor(() => expect(session.state.launchCatalog.presets).not.toBeNull())
      expect(session.state.entryReady).toBe(true)
      expect(session.state.composerReady).toBe(true)
      expect(session.state.hasDraftContent).toBe(true)

      session.selectPreset('ptc')
      expect(session.state.selectedPresetId).toBe('ptc')
      expect(session.launchChoicesOf()).toEqual({ agentPreset: 'ptc' })

      session.selectModel({ provider: 'deepseek', model: 'v4-flash' })
      expect(session.launchChoicesOf()).toEqual({
        agentPreset: 'ptc',
        model: { provider: 'deepseek', model: 'v4-flash' },
      })

      // 危险档位先进确认态，不立即落选择；确认后才随发射送达。
      session.pickPermission({ value: 'danger-full-access', name: 'danger-full-access' })
      expect(shell.closeMenu).toHaveBeenCalled()
      expect(session.state.permissionConfirm).toMatchObject({ value: 'danger-full-access' })
      expect(session.state.permissionChoice).toBeNull()
      expect(session.launchChoicesOf()).not.toHaveProperty('permission')
      session.confirmPermission()
      expect(session.state.permissionChoice).toBeNull()
      session.markPermissionAcknowledged(true)
      session.markPermissionAcknowledged(false)
      session.confirmPermission()
      expect(session.launchChoicesOf()).not.toHaveProperty('permission')
      session.markPermissionAcknowledged(true)
      session.confirmPermission()
      expect(session.state.permissionConfirm).toBeNull()
      expect(session.state.permissionChoice).toBe('danger-full-access')
      expect(session.launchChoicesOf()).toMatchObject({ permission: 'danger-full-access' })

      // 普通档位立即落选择；风险选项缺少确认契约时拒绝落选择。
      session.pickPermission({ value: 'read-only', name: 'read-only' })
      expect(session.state.permissionChoice).toBe('read-only')
      session.pickPermission({ value: 'custom-risk', name: 'custom-risk', requiresConfirmation: true })
      expect(session.state.permissionChoice).toBe('read-only')

      // 目录里已经不存在的访问模式不得静默发送（旧选择退场后显式报错）。
      session.pickPermission({ value: 'ghost', name: 'ghost' })
      expect(session.launchChoicesOf()).toEqual({
        error: zhTranslate('reader.moyu.launch.err.accessUnavailable'),
      })
    } finally {
      stop()
    }
  })

  it('会话模式不在当前可选名册且未知实际组合时拒绝发射', async () => {
    const host = makeFakeMoyuHost({ launchFaces: true })
    host.launch.presetRoster = { presets: [{ id: 'ptc', isDefault: true }], legacyIds: ['standard'] }
    const { session } = makeSession(host)
    const stop = session.startCatalog(host.port)
    try {
      await waitFor(() => expect(session.state.launchCatalog.presets).toHaveLength(1))
      session.selectPreset('standard')
      expect(session.launchChoicesOf()).toEqual({
        error: zhTranslate('reader.moyu.launch.err.modeUnavailable'),
      })
    } finally {
      stop()
    }
  })

  it('提交把预设 / 访问模式 / 模型送达宿主并导航到同一会话', async () => {
    const host = makeFakeMoyuHost({ launchFaces: true })
    const bound = await bindMoyuDraft(host.port, 'w-1')
    expect(bound.ok).toBe(true)
    expect(setMoyuDraftText('你好世界')).toBe(true)
    await waitFor(() => expect(moyuDraftStore.get().draft).toBe('你好世界'))
    const { session } = makeSession(host, { draft: moyuDraftStore.get() })
    const stop = session.startCatalog(host.port)
    try {
      await waitFor(() => expect(session.state.launchCatalog.presets).not.toBeNull())
      session.selectPreset('chat')
      session.pickPermission({ value: 'read-only', name: 'read-only' })
      session.selectModel({ provider: 'deepseek', model: 'v4-flash' })
      await session.submit()
      expect(host.conversation.submits).toEqual([
        { sessionId: 's-1', draft: '你好世界', mode: 'queue', source: 'enter' },
      ])
      expect(host.launch.presetSelectCalls).toContainEqual({ sessionId: 's-1', preset: 'chat' })
      expect(host.sessions.commandCalls).toContainEqual({ sessionId: 's-1', line: '/permission read-only' })
      expect(host.launch.modelSelectCalls).toContainEqual({
        sessionId: 's-1',
        provider: 'deepseek',
        model: 'v4-flash',
      })
      expect(host.openSessionCalls).toEqual(['s-1'])
      expect(session.state.launching).toBe(false)
      expect(session.state.presetChoice).toBeNull()
      expect(session.state.permissionChoice).toBeNull()
      expect(session.state.modelChoice).toBeNull()
    } finally {
      stop()
    }
  })

  it('未选工作区时提交只提示并打开工作区菜单，不触碰宿主', async () => {
    const host = makeFakeMoyuHost({ launchFaces: true })
    const { session, shell } = makeSession(host, {
      workspace: workspaceState({ boundId: null }),
    })
    const stop = session.startCatalog(host.port)
    try {
      await waitFor(() => expect(session.state.launchCatalog.presets).not.toBeNull())
      await session.submit()
      expect(shell.openMenu).toHaveBeenCalledWith('workspace')
      expect(shell.showToast).toHaveBeenCalledWith(zhTranslate('reader.moyu.workspace.needChoose'))
      expect(host.conversation.submits).toHaveLength(0)
      expect(host.openSessionCalls).toHaveLength(0)
      expect(session.state.launching).toBe(false)
    } finally {
      stop()
    }
  })
})
