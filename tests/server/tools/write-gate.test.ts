import { describe, expect, it, vi } from 'vitest'
import { installWriteGate, writeActionOf, WRITE_ACTIONS } from '@dsh-novel/server/tools/write-gate.js'
import type { PendingToolCall, PreToolDecision } from '@dsh-novel/server/tools/write-gate.js'

/**
 * 写动作确认门：认表（工具名 → 写动作集）、置 ask、不替宿主做决定。
 * 三态：审批在场 → ask（不调 next，工具体不执行）；审批缺席 → 放行并记一次 info；读动作 → 放行。
 */

type Handler = (exec: PendingToolCall, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>

function fakeHost(opts: { approval?: unknown; throwOn?: boolean } = {}) {
  let handler: Handler | undefined
  return {
    get: vi.fn((name: string) => (name === 'approval' ? opts.approval : undefined)),
    on: vi.fn((_event: 'tools/pre-execute', h: Handler) => {
      if (opts.throwOn === true) throw new Error('unknown event')
      handler = h
      return () => undefined
    }),
    invoke: (name: string, args: unknown): Promise<PreToolDecision> => {
      if (handler === undefined) throw new Error('门没装上')
      return handler({ name, arguments: args }, async () => ({ kind: 'allow' }))
    },
  }
}

const silentLog = { info: vi.fn(), warn: vi.fn() }

describe('writeActionOf：写动作表是唯一判据', () => {
  it('导入整个工具都是写；书架与书源只认点名动作', () => {
    expect(WRITE_ACTIONS.dshnovel_import_source).toEqual(['*'])
    expect(writeActionOf('dshnovel_import_source', { sourceJson: '[]' })).toBe('*')
    for (const action of ['add', 'remove', 'save_progress']) {
      expect(writeActionOf('dshnovel_shelf', { action }), action).toBe(action)
    }
    expect(writeActionOf('dshnovel_shelf', { action: 'list' })).toBeNull()
    for (const action of ['remove', 'enable', 'disable', 'ai-enable', 'ai-disable']) {
      expect(writeActionOf('dshnovel_source', { action }), action).toBe(action)
    }
    expect(writeActionOf('dshnovel_source', { action: 'probe' })).toBeNull()
    expect(writeActionOf('dshnovel_source', { action: 'list' })).toBeNull()
  })

  it('不认识的工具 / 形状不全的参数都不判成写（不替调用方猜）', () => {
    expect(writeActionOf('dshnovel_read', { sourceId: 's' })).toBeNull()
    expect(writeActionOf('other_tool', { action: 'remove' })).toBeNull()
    expect(writeActionOf('dshnovel_shelf', null)).toBeNull()
    expect(writeActionOf('dshnovel_shelf', {})).toBeNull()
    expect(writeActionOf('dshnovel_shelf', { action: 42 })).toBeNull()
  })
})

describe('installWriteGate：ask / 放行 / 缺席三态', () => {
  it('审批在场：写动作置 ask 且不调 next（工具体不执行），文案带中英两档', async () => {
    const host = fakeHost({ approval: {} })
    installWriteGate(host, silentLog)
    const decision = await host.invoke('dshnovel_source', { action: 'remove', sourceId: 's1' })
    expect(decision.kind).toBe('ask')
    if (decision.kind === 'ask') {
      expect(decision.reason).toMatch(/remove/)
      expect(decision.displayReason?.['en']).toContain('dshnovel_source')
      expect(decision.displayReason?.['zh-CN']).toContain('dshnovel_source')
    }
  })

  it('读动作直接放行（next 被调用一次）', async () => {
    const host = fakeHost({ approval: {} })
    installWriteGate(host, silentLog)
    await expect(host.invoke('dshnovel_source', { action: 'probe', sourceId: 's1' })).resolves.toEqual({
      kind: 'allow',
    })
    await expect(host.invoke('dshnovel_read', { sourceId: 's', bookKey: 'k', chapterIndex: 0 })).resolves.toEqual({
      kind: 'allow',
    })
  })

  it('审批缺席：放行且只记一次 info（老宿主上 ask 会被折成拒绝，不能假门封死写）', async () => {
    const info = vi.fn()
    const host = fakeHost()
    installWriteGate(host, { info, warn: vi.fn() })
    await expect(host.invoke('dshnovel_shelf', { action: 'add', sourceId: 's', title: 'T' })).resolves.toEqual({
      kind: 'allow',
    })
    await expect(host.invoke('dshnovel_shelf', { action: 'remove', bookKey: 'k' })).resolves.toEqual({ kind: 'allow' })
    expect(info).toHaveBeenCalledTimes(1)
    expect(info.mock.calls[0]?.[0]).toMatch(/approval/)
  })

  it('事件不存在（更老宿主）：不抛、记 warn、返回可调用的卸载函数', async () => {
    const warn = vi.fn()
    const host = fakeHost({ throwOn: true })
    const dispose = installWriteGate(host, { info: vi.fn(), warn })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(() => dispose()).not.toThrow()
  })
})
