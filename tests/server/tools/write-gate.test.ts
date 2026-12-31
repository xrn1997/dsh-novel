import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '@dsh-novel/server/config.js'
import { createAgentGate, capabilityOf } from '@dsh-novel/server/tools/write-gate.js'
import { buildTools, type ToolPolicyTarget } from '@dsh-novel/server/tools/tools.js'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { must } from '../../support/fixture.js'

const AUTO: PreToolDecision = { kind: 'allow' }
type LiveValues = Partial<Record<string, string>>

/** 活配置：卷写符号与 Loader 的 volatile ref 同一条缝，`resolveConfig` 每次读时求值。 */
function liveConfig(initial: LiveValues) {
  const values: LiveValues = { ...initial }
  type LiveRef = { get: () => string | undefined; [key: symbol]: (next: string) => void }
  const fields: Record<string, LiveRef> = {}
  for (const name of Object.keys(values)) {
    fields[name] = {
      get: () => values[name],
      [Symbol.for('cosmokit.volatile.write')]: (next: string) => {
        values[name] = next
      },
    }
  }
  return {
    config: resolveConfig(fields),
    set: (name: string, value: string) => {
      const ref = fields[name] as unknown as Record<symbol, ((next: string) => void) | undefined> | undefined
      ref?.[Symbol.for('cosmokit.volatile.write')]?.(value)
    },
  }
}

function setup(options: { visible?: (agent: unknown) => boolean; config?: LiveValues } = {}) {
  const removeBook = vi.fn(async () => ({ removed: true }))
  const shelfList = vi.fn(() => [])
  const live = liveConfig(options.config ?? { agentTools: 'always' })
  const visible = options.visible ?? (() => true)
  const gate = createAgentGate(live.config, visible)
  const tools = buildTools(
    { shelf: { removeBook, list: shelfList } } as unknown as ReadingService,
    (target: ToolPolicyTarget) => gate.bind(target),
  )
  const byName = (name: string) =>
    must(
      tools.find((tool) => tool.name === name),
      name,
    )
  const execOf = (name: string, args: unknown, agent: unknown = { id: 'a' }): ToolExecution =>
    Object.freeze({
      callId: 'c',
      rootCallId: 'c',
      token: Symbol('exec'),
      name,
      arguments: Object.isFrozen(args) ? args : frozen(args),
      agent,
      signal: new AbortController().signal,
    }) as never
  const frozen = (value: unknown): unknown => {
    if (typeof value === 'object' && value !== null) {
      Object.freeze(value)
      for (const child of Object.values(value)) frozen(child)
    }
    return value
  }
  const pre = async (exec: ToolExecution, next: () => Promise<PreToolDecision> = async () => AUTO) =>
    gate.preExecute(exec, next)
  const allow = async (name: string, args: unknown, agent?: unknown): Promise<ToolExecution> => {
    const exec = execOf(name, args, agent)
    const decision = await pre(exec)
    expect(decision.kind, `${name} 应放行`).toBe('allow')
    expect(gate.guard(exec)).toBeUndefined()
    return exec
  }
  const ask = async (name: string, args: unknown, agent?: unknown): Promise<ToolExecution> => {
    const exec = execOf(name, args, agent)
    const decision = await pre(exec)
    expect(decision.kind, `${name} 应询问`).toBe('ask')
    return exec
  }
  return { removeBook, shelfList, live, gate, tools, byName, execOf, pre, allow, ask }
}

describe('Agent 动作授权（宿主 pre-execute / guard 策略面）', () => {
  it('按动作和来源判定，未知动作无授权项', () => {
    for (const [tool, actions] of Object.entries({
      shelf: {
        list: 'agentShelfRead',
        add: 'agentShelfWrite',
        save_progress: 'agentShelfWrite',
        remove: 'agentShelfRemove',
      },
      source: {
        list: 'agentSourceRead',
        probe: 'agentSourceProbe',
        remove: 'agentSourceRemove',
        enable: 'agentSourceToggle',
        disable: 'agentSourceToggle',
        'ai-enable': 'agentSourceAiToggle',
        'ai-disable': 'agentSourceAiToggle',
      },
    })) {
      for (const [action, key] of Object.entries(actions))
        expect(capabilityOf('dshnovel_' + tool, { action })).toBe(key)
      expect(capabilityOf('dshnovel_' + tool, { action: 'unexpected' })).toBeUndefined()
    }
    expect(capabilityOf('dshnovel_read', { sourceId: '__local__' })).toBe('agentLocalRead')
    expect(capabilityOf('dshnovel_read', { sourceId: 'online' })).toBe('agentRead')
    expect(capabilityOf('dshnovel_toc', { sourceId: '__local__' })).toBe('agentLocalRead')
    expect(capabilityOf('dshnovel_import_source', {})).toBe('agentImport')
  })

  it('无效目标与缺参在 pre-execute 拒绝，不进入审批也不写入', async () => {
    const w = setup()
    for (const [name, input] of [
      ['dshnovel_shelf', { action: 'remove' }],
      ['dshnovel_shelf', { action: 'remove', bookKey: '   ' }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0 }],
      ['dshnovel_shelf', { action: 'unexpected' }],
      ['dshnovel_shelf', {}],
      ['dshnovel_source', { action: 'remove' }],
      ['dshnovel_source', { action: 123 }],
      ['dshnovel_source', { action: 'ai-enable', sourceId: '' }],
      ['dshnovel_read', { sourceId: '__local__', bookKey: 'a', chapterIndex: -1 }],
      ['dshnovel_read', { sourceId: 'online', bookKey: 'a', chapterIndex: -1 }],
      ['dshnovel_toc', { sourceId: '__local__' }],
      ['dshnovel_toc', { sourceId: 'online' }],
      ['dshnovel_search', { keyword: '   ' }],
      ['dshnovel_import_source', { sourceJson: '{bad' }],
      ['dshnovel_import_source', { sourceJson: '[]' }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0, offsetRatio: 2 }],
      ['dshnovel_shelf', { action: 'save_progress', bookKey: 'a', chapterIndex: 0, offsetRatio: -0.1 }],
      ['dshnovel_shelf', { action: 'remove', bookKey: 'a', extra: true }],
    ] as const) {
      const next = vi.fn(async () => AUTO)
      const exec = w.execOf(name, input)
      await expect(w.pre(exec, next), name).rejects.toMatchObject({ name: 'ToolArgsError' })
      expect(next, name).not.toHaveBeenCalled()
      expect(w.removeBook).not.toHaveBeenCalled()
    }
  })

  it('参数形状非对象直接拒绝', async () => {
    const w = setup()
    await expect(w.pre(w.execOf('dshnovel_shelf', null))).rejects.toMatchObject({ name: 'ToolArgsError' })
    await expect(w.pre(w.execOf('dshnovel_shelf', []))).rejects.toMatchObject({ name: 'ToolArgsError' })
  })

  it('同一工具的查看直接放行，移除返回带目标信息的 ask；审批后的 guard 复核当前权限', async () => {
    const w = setup()
    const listExec = await w.allow('dshnovel_shelf', { action: 'list' })
    expect(w.gate.guard(listExec)).toBeUndefined()

    const removeExec = await w.ask('dshnovel_shelf', { action: 'remove', bookKey: 'local:a\nB' })
    const decision = await w.pre(w.execOf('dshnovel_shelf', { action: 'remove', bookKey: 'local:a\nB' }))
    expect(decision).toMatchObject({ kind: 'ask', reason: 'dshnovel_shelf / agentShelfRemove' })
    expect(decision.kind === 'ask' ? decision.displayReason?.zh : '').toContain('local:a B')
    expect(w.gate.guard(removeExec), '审批期间权限未变时 guard 放行').toBeUndefined()
  })

  it('拒绝权限、不可见与缺少 Agent 身份都在 pre-execute 拒绝并带结构化错误码', async () => {
    const w = setup({ config: { agentTools: 'always', agentRead: 'deny' } })
    const denied = await w.pre(w.execOf('dshnovel_read', { sourceId: 'online', bookKey: 'a', chapterIndex: 0 }))
    expect(denied).toMatchObject({
      kind: 'deny',
      reason: '未授权此小说操作',
      info: { name: 'NovelToolDeniedError', code: 'NOVEL_TOOL_DENIED' },
    })
    const hidden = await w.pre(w.execOf('dshnovel_shelf', { action: 'list' }, null))
    expect(hidden).toMatchObject({ kind: 'deny', reason: '未授权此小说工具' })
    const invisible = await w.pre(w.execOf('dshnovel_shelf', { action: 'list' }))
    expect(invisible.kind).toBe('allow')
    const hiddenByVisibility = setup({ visible: () => false })
    expect(await hiddenByVisibility.pre(hiddenByVisibility.execOf('dshnovel_shelf', { action: 'list' }))).toMatchObject(
      {
        kind: 'deny',
        reason: '未授权此小说工具',
      },
    )
  })

  it('审批期间权限收紧使在途调用失效：allow → ask 与 ask → deny 都被 guard 拦下', async () => {
    const w = setup({ config: { agentTools: 'always', agentShelfRead: 'allow', agentShelfRemove: 'ask' } })
    const listExec = await w.allow('dshnovel_shelf', { action: 'list' })
    w.live.set('agentShelfRead', 'ask')
    expect(w.gate.guard(listExec), '原允许的调用不能绕过新增审批').toBe('小说工具权限已变化，请重新发起操作')

    const removeExec = await w.ask('dshnovel_shelf', { action: 'remove', bookKey: 'k' })
    w.live.set('agentShelfRemove', 'deny')
    expect(w.gate.guard(removeExec)).toBe('未授权此小说操作')
  })

  it('更严格的宿主策略优先：下游 deny 覆盖本插件的 ask', async () => {
    const w = setup()
    const exec = w.execOf('dshnovel_shelf', { action: 'remove', bookKey: 'k' })
    const decision = await w.pre(exec, async () => ({ kind: 'deny', reason: 'host policy' }))
    expect(decision).toEqual({ kind: 'deny', reason: 'host policy' })
  })

  it('未经过本插件 pre-execute 的调用，guard 只放行始终允许，不放行需要审批的操作', async () => {
    const w = setup({ config: { agentTools: 'always', agentShelfRead: 'allow', agentShelfRemove: 'ask' } })
    expect(w.gate.guard(w.execOf('dshnovel_shelf', { action: 'list' }))).toBeUndefined()
    expect(w.gate.guard(w.execOf('dshnovel_shelf', { action: 'remove', bookKey: 'k' }))).toBe(
      '此小说操作需要审批，请重新发起',
    )
  })

  it('冻结参数快照在策略阶段不被改写，移除动作的执行体只拿同一份参数', async () => {
    const w = setup()
    const input = { action: 'remove', bookKey: 'first' }
    const exec = await w.ask('dshnovel_shelf', input)
    expect(exec.arguments).toEqual({ action: 'remove', bookKey: 'first' })
    expect(Object.isFrozen(exec.arguments)).toBe(true)
    await w.byName('dshnovel_shelf').execute(exec.arguments, exec as never)
    expect(w.removeBook).toHaveBeenCalledWith('first')
  })

  it('permitted / mode 读活配置：关闭或全部拒绝即撤下', () => {
    const live = liveConfig({ agentTools: 'off', agentRead: 'deny' })
    const gate = createAgentGate(live.config, () => true)
    expect(gate.mode()).toBe('off')
    expect(gate.permitted('dshnovel_shelf')).toBe(false)
    live.set('agentTools', 'on-demand')
    expect(gate.mode()).toBe('on-demand')
    expect(gate.permitted('dshnovel_shelf')).toBe(true)
  })
})
