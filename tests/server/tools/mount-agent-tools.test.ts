import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '@dsh-novel/server/config.js'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import {
  mountAgentTools,
  type MountAgentToolsHost,
  type MountedAgentTools,
} from '@dsh-novel/server/tools/mount-agent-tools.js'
import { buildTools, type ToolDefinition } from '@dsh-novel/server/tools/tools.js'
import type { AgentToolRegistryLike } from '@dsh-novel/server/tools/agent-surface.js'
import {
  NOVEL_TOOL_SKILL,
  NOVEL_TOOL_SKILL_MARKER,
  NOVEL_TOOL_SKILL_PROVIDER,
} from '@dsh-novel/server/tools/exposure.js'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { must } from '../../support/fixture.js'

/** 活配置：与 `write-gate.test.ts` 同一条卷写缝，热改档位读时生效。 */
function liveConfig(initial: Record<string, string>) {
  const values: Record<string, string | undefined> = { ...initial }
  const fields: Record<string, { get: () => string | undefined; [key: symbol]: (next: string) => void }> = {}
  for (const name of Object.keys(initial)) {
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

const renderedSkill = (): string =>
  [
    `<skill_content name="${NOVEL_TOOL_SKILL.name}">`,
    `Resources for this skill are managed by provider "${NOVEL_TOOL_SKILL_PROVIDER}".`,
    '<skill_instructions>',
    NOVEL_TOOL_SKILL_MARKER,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')

/** 已加载本插件 skill 的会话日志：按需档下该 agent 可见全部六个工具。 */
const loadedSession = (id: string) => {
  const events = [
    {
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: `c-${id}`,
        name: 'skill',
        arguments: JSON.stringify({ name: NOVEL_TOOL_SKILL.name }),
      },
    },
    {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: `c-${id}`,
          source: { kind: 'tool', callId: `c-${id}` },
          content: [{ type: 'text', text: renderedSkill() }],
        },
      },
    },
  ]
  return { id, session: { id, readEvents: async () => events } }
}

const unloadedSession = (id: string) => ({ id, session: { id, readEvents: async () => [] } })

const userInvocation = (): unknown => ({
  type: 'user/message',
  data: {
    role: 'user',
    source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name, form: 'instructions' },
    content: [{ type: 'text', text: renderedSkill() }],
  },
})

interface RegisteredTool {
  name: string
  when?: unknown
}

interface SkillReg {
  name: string
  description: string
  content: string
  source?: string
  provider?: string
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

/** 唯一宿主缝假面：工具注册 / agents 目录 / skills 注入 / 事件 / effect 全记账。 */
function fakeHost(
  options: {
    agents?: object[]
    skills?: boolean
    throwOnRegister?: boolean
    agentsReady?: boolean
    agentsListThrows?: boolean
    agentsGetThrows?: boolean
  } = {},
) {
  const agents = [...(options.agents ?? [])]
  let agentsReady = options.agentsReady !== false
  let listCalls = 0
  const skillRegs: SkillReg[] = []
  let registerCalls = 0
  let disposedSkills = 0
  const registered: RegisteredTool[] = []
  const registeredDisposed: string[] = []
  const included: object[] = []
  const listeners: Array<{ event: string; listener: (...args: unknown[]) => unknown }> = []
  const guards: Array<(execution: ToolExecution) => string | undefined> = []
  const labels: string[] = []
  const effectDisposers: Array<() => void> = []
  let injectCallback: ((scope: MountAgentToolsHost) => void) | null = null
  let child: { effects: Array<() => void> } | null = null
  const makeSkills = () => ({
    register: (skill: SkillReg): (() => void) => {
      if (options.throwOnRegister === true) throw new Error('skills.register 被拒')
      registerCalls += 1
      skillRegs.push(skill)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        disposedSkills += 1
        const i = skillRegs.indexOf(skill)
        if (i !== -1) skillRegs.splice(i, 1)
      }
    },
  })
  let skillsService: ReturnType<typeof makeSkills> | undefined = options.skills === false ? undefined : makeSkills()
  const mountChild = (): void => {
    if (skillsService === undefined || child !== null || injectCallback === null) return
    const effects: Array<() => void> = []
    child = { effects }
    const scope: MountAgentToolsHost = {
      tools: host.tools,
      get: (name) => (name === 'skills' ? skillsService : host.get(name)),
      inject: (deps, callback) => host.inject(deps, callback),
      on: (event, listener) => host.on(event, listener),
      effect: (run, label) => {
        labels.push(label ?? '')
        effects.push(run())
      },
    }
    injectCallback(scope)
  }
  const unmountChild = (): void => {
    if (child === null) return
    const current = child
    child = null
    for (const dispose of current.effects.splice(0)) dispose()
  }
  const host: MountAgentToolsHost = {
    tools: {
      register: (tool, registerOptions) => {
        const row = tool as ToolDefinition
        registered.push({
          name: row.name,
          ...(registerOptions?.when === undefined ? {} : { when: registerOptions.when }),
        })
        return () => {
          registeredDisposed.push(row.name)
        }
      },
      include: (registry: object) => {
        included.push(registry)
        return () => {
          const i = included.indexOf(registry)
          if (i !== -1) included.splice(i, 1)
        }
      },
      guard: (guard) => {
        guards.push(guard)
        return () => {
          const i = guards.indexOf(guard)
          if (i !== -1) guards.splice(i, 1)
        }
      },
    },
    get: (name) => {
      if (name === 'skills') return skillsService
      if (name === 'agents' && agentsReady) {
        return {
          list: () => {
            if (options.agentsListThrows === true) throw new Error('测试：agents 目录已卸装')
            listCalls += 1
            return agents
          },
          get: (id: unknown) => {
            if (options.agentsGetThrows === true) throw new Error('测试：agents 目录已卸装')
            return agents.find((agent) => (agent as { id?: unknown }).id === id)
          },
        }
      }
      return undefined
    },
    inject: (deps, callback) => {
      if (!deps.includes('skills')) return undefined
      injectCallback = callback
      mountChild()
      return undefined
    },
    on: (event, listener) => {
      const entry = { event, listener }
      listeners.push(entry)
      return () => {
        const i = listeners.indexOf(entry)
        if (i !== -1) listeners.splice(i, 1)
      }
    },
    effect: (run, label) => {
      labels.push(label ?? '')
      effectDisposers.push(run())
    },
  }
  return {
    host,
    agents,
    registered,
    registeredDisposed,
    included,
    guards,
    labels,
    skillRegs,
    listeners,
    effectDisposers,
    listCalls: () => listCalls,
    skillStats: () => ({ registerCalls, disposedSkills }),
    setAgentsReady: (ready: boolean) => {
      agentsReady = ready
    },
    setSkillsActive: (active: boolean, fresh = false) => {
      if (!active) {
        unmountChild()
        skillsService = undefined
        return
      }
      if (skillsService === undefined || fresh) {
        unmountChild()
        skillsService = makeSkills()
      }
      mountChild()
    },
    emit: (event: string, ...args: unknown[]): unknown[] => {
      const out: unknown[] = []
      for (const entry of [...listeners]) if (entry.event === event) out.push(entry.listener(...args))
      return out
    },
    emitAsync: async (event: string, ...args: unknown[]): Promise<void> => {
      for (const entry of [...listeners]) if (entry.event === event) await entry.listener(...args)
    },
    listenerCount: (event: string): number => listeners.filter((entry) => entry.event === event).length,
  }
}

interface FakeRegistryRun {
  registered: string[]
  sets: Array<{ agent: object; names: readonly string[] }>
  disposed: string[]
  ctor: new () => AgentToolRegistryLike
}

function fakeRegistry() {
  const registered: string[] = []
  const sets: Array<{ agent: object; names: readonly string[] }> = []
  const disposed: string[] = []
  class Registry implements AgentToolRegistryLike {
    register(tool: ToolDefinition): () => void {
      registered.push(tool.name)
      return () => {
        disposed.push(tool.name)
      }
    }

    set(agent: object, names: readonly string[]): void {
      for (const name of names) expect(registered).toContain(name)
      sets.push({ agent, names })
    }
  }
  return { registered, sets, disposed, ctor: Registry }
}

const names = buildTools({} as unknown as ReadingService).map((tool) => tool.name)

const lastSetFor = (registry: FakeRegistryRun, agent: object) =>
  must(
    registry.sets.findLast((row) => row.agent === agent),
    '该 agent 的可见集',
  ).names

async function mounted(
  options: {
    agents?: object[]
    skills?: boolean
    values?: Record<string, string>
    throwOnRegister?: boolean
    agentsReady?: boolean
    agentsListThrows?: boolean
    agentsGetThrows?: boolean
  } = {},
) {
  const live = liveConfig(options.values ?? { agentTools: 'on-demand' })
  const host = fakeHost({
    ...(options.agents === undefined ? {} : { agents: options.agents }),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.throwOnRegister === undefined ? {} : { throwOnRegister: options.throwOnRegister }),
    ...(options.agentsReady === undefined ? {} : { agentsReady: options.agentsReady }),
    ...(options.agentsListThrows === undefined ? {} : { agentsListThrows: options.agentsListThrows }),
    ...(options.agentsGetThrows === undefined ? {} : { agentsGetThrows: options.agentsGetThrows }),
  })
  const registry = fakeRegistry()
  const warn = vi.fn()
  const reportError = vi.fn()
  const mountedTools: MountedAgentTools = mountAgentTools({
    host: host.host,
    service: {} as unknown as ReadingService,
    config: live.config,
    warn,
    reportError,
    loadRegistry: async () => registry.ctor,
  })
  await vi.waitFor(() => expect(host.included.length, '投递面注册表应已包含').toBe(1))
  return { live, host, registry, reportError, warn, mountedTools }
}

describe('mountAgentTools：唯一宿主缝（事件 / 目录 / skills 生命周期）', () => {
  it('暴露面与投递面共用一次目录扫描；按需档挂 skill，既有与新 agent 都先水合再定可见集', async () => {
    const existing = loadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [existing] })

    expect(host.listCalls(), '整轮挂载只扫描目录一次').toBe(1)
    expect(host.listenerCount('agent/created'), '宿主上唯一一份 agent/created 监听').toBe(1)
    expect(host.listenerCount('session/event'), '宿主上唯一一份 session/event 监听').toBe(1)
    expect(host.listenerCount('tools/pre-execute')).toBe(1)
    expect(host.guards).toHaveLength(1)
    expect(host.skillRegs).toContainEqual(NOVEL_TOOL_SKILL)
    expect(host.skillRegs).toHaveLength(1)
    const skill = must(host.skillRegs[0], 'skill 注册')
    expect(skill.name).toBe('dshnovel-reading')
    expect(skill.provider).toBe(NOVEL_TOOL_SKILL_PROVIDER)
    expect(skill.content).toContain(NOVEL_TOOL_SKILL_MARKER)
    expect(skill.description.length).toBeGreaterThan(0)
    expect(skill.content.length).toBeGreaterThan(0)
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    expect(skill.source).toBe('runtime')
    expect(registry.registered).toEqual(names)

    expect(lastSetFor(registry, existing)).toEqual(names)

    const fresh = loadedSession('s-2')
    const [pending] = host.emit('agent/created', { agent: fresh })
    await pending
    expect(lastSetFor(registry, fresh)).toEqual(names)

    const dark = unloadedSession('s-3')
    const [darkPending] = host.emit('agent/created', { agent: dark })
    await darkPending
    expect(lastSetFor(registry, dark)).toEqual([])

    mountedTools.dispose()
  })

  it('档位热更多次重算不再碰宿主 agents.list()；关闭档摘 skill 并清空可见集，切回按需重挂', async () => {
    const agent = loadedSession('s-1')
    const { live, host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(host.listCalls()).toBe(1)
    expect(host.skillRegs).toHaveLength(1)

    live.set('agentTools', 'off')
    mountedTools.onConfigChange()
    expect(host.skillRegs).toHaveLength(0)
    expect(lastSetFor(registry, agent)).toEqual([])
    expect(host.listCalls(), '档位热更复用目录快照').toBe(1)

    live.set('agentTools', 'on-demand')
    mountedTools.onConfigChange()
    expect(host.skillRegs).toHaveLength(1)
    expect(lastSetFor(registry, agent)).toEqual(names)
    expect(host.listCalls()).toBe(1)

    mountedTools.dispose()
  })

  it('档位热切 on-demand → always → off：判据当场换答案，skill 跟着挂上 / 摘下', async () => {
    const agent = unloadedSession('s-1')
    const { live, host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(host.skillRegs).toHaveLength(1)
    expect(lastSetFor(registry, agent)).toEqual([])

    live.set('agentTools', 'always')
    mountedTools.onConfigChange()
    expect(host.skillRegs).toHaveLength(0)
    expect(lastSetFor(registry, agent)).toEqual(names)

    live.set('agentTools', 'off')
    mountedTools.onConfigChange()
    expect(lastSetFor(registry, agent)).toEqual([])

    live.set('agentTools', 'on-demand')
    mountedTools.onConfigChange()
    expect(host.skillRegs).toHaveLength(1)
    expect(lastSetFor(registry, agent)).toEqual([])

    host.emit('session/event', agent.session, userInvocation())
    expect(lastSetFor(registry, agent)).toEqual(names)

    mountedTools.dispose()
  })

  it('全量重算逐格刷新所有活 agent；无关 session 事件不触发重算', async () => {
    const alice = unloadedSession('s-a')
    const bob = loadedSession('s-b')
    const { live, host, registry, mountedTools } = await mounted({ agents: [alice, bob] })
    expect(lastSetFor(registry, alice)).toEqual([])
    expect(lastSetFor(registry, bob)).toEqual(names)

    const before = registry.sets.length
    host.emit('session/event', { id: 's-none' }, { type: 'turn/start', data: {} })
    expect(registry.sets, '不命中的事件不重算').toHaveLength(before)

    live.set('agentTools', 'always')
    mountedTools.onConfigChange()
    expect(lastSetFor(registry, alice)).toEqual(names)
    expect(lastSetFor(registry, bob)).toEqual(names)

    mountedTools.dispose()
  })

  it('技能加载事件经 onChange 重算对应会话的 agent；用户直调只按会话 id 找回活 agent', async () => {
    const agent = unloadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(lastSetFor(registry, agent)).toEqual([])

    host.emit('session/event', agent.session, {
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: 'c-1',
        name: 'skill',
        arguments: JSON.stringify({ name: NOVEL_TOOL_SKILL.name }),
      },
    })
    host.emit('session/event', agent.session, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'c-1',
          source: { kind: 'tool', callId: 'c-1' },
          content: [{ type: 'text', text: renderedSkill() }],
        },
      },
    })
    expect(lastSetFor(registry, agent)).toEqual(names)

    const other = unloadedSession('s-2')
    const { host: host2, registry: registry2, mountedTools: tools2 } = await mounted({ agents: [other] })
    host2.emit('session/event', other.session, userInvocation())
    expect(lastSetFor(registry2, other)).toEqual(names)

    // 解析不到活 agent 的会话变化不炸、不猜。
    const ghost = { session: { id: 'missing', readEvents: async () => [] } }
    const ghostSession = { id: 'missing' }
    expect(() => host2.emit('session/event', ghostSession, userInvocation())).not.toThrow()
    expect(registry2.sets.some((row) => row.agent === ghost)).toBe(false)

    mountedTools.dispose()
    tools2.dispose()
  })

  it('会话变更按会话 id 找回迟到的目录服务；目录缺席时不猜', async () => {
    const alice = unloadedSession('s-a')
    const { host, registry, mountedTools } = await mounted({ agents: [alice], agentsReady: false })
    host.emit('session/event', alice.session, userInvocation())
    expect(
      registry.sets.some((row) => row.agent === alice),
      '服务缺席时不猜',
    ).toBe(false)

    host.setAgentsReady(true)
    const bob = unloadedSession('s-b')
    host.agents.push(bob)
    host.emit('session/event', bob.session, userInvocation())
    expect(lastSetFor(registry, bob)).toEqual(names)
    mountedTools.dispose()
  })

  it.each(['registry', 'legacy'])('%s：会话日志挂起时卸载立即注销全部工具，迟到日志不能重新投递', async (path) => {
    const log = Promise.withResolvers<unknown[]>()
    const existing = { id: 'slow', session: { id: 'slow', readEvents: () => log.promise } }
    const host = fakeHost({ agents: [existing] })
    const registry = fakeRegistry()
    if (path === 'legacy') delete host.host.tools.include
    const tools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: liveConfig({ agentTools: 'on-demand' }).config,
      warn: vi.fn(),
      loadRegistry: async () => registry.ctor,
    })
    const disposed = path === 'legacy' ? host.registeredDisposed : registry.disposed
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(path === 'legacy' ? host.registered.map((row) => row.name) : registry.registered).toEqual(names)
      tools.dispose()
      expect(disposed).toEqual(names)
      expect(host.included).toHaveLength(0)
    } finally {
      tools.dispose()
      log.resolve([userInvocation()])
    }
    await new Promise((resolve) => setImmediate(resolve))
    expect(disposed).toEqual(names)
    expect(registry.sets).toHaveLength(0)
  })

  it('既有 agent 的日志水合完成前不定可见集', async () => {
    let release = (): void => {
      throw new Error('水合闸未就绪')
    }
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const existing = {
      id: 'existing',
      session: {
        id: 'existing',
        readEvents: async () => {
          await gate
          return [
            {
              type: 'user/message',
              data: {
                role: 'user',
                source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name, form: 'instructions' },
                content: [{ type: 'text', text: renderedSkill() }],
              },
            },
          ]
        },
      },
    }
    const live = liveConfig({ agentTools: 'on-demand' })
    const host = fakeHost({ agents: [existing] })
    const registry = fakeRegistry()
    const mountedTools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: live.config,
      warn: vi.fn(),
      loadRegistry: async () => registry.ctor,
    })
    await vi.waitFor(() => expect(host.included.length).toBe(1))
    await new Promise((resolve) => setImmediate(resolve))
    expect(registry.sets, '水合未完成前不定可见集').toEqual([])
    release()
    await vi.waitFor(() => expect(lastSetFor(registry, existing)).toEqual(names))
    mountedTools.dispose()
  })

  it('agent/created 水合失败留痕并按当前判据定值，不把宿主 serial 监听带崩', async () => {
    const { host, registry, warn, mountedTools } = await mounted()
    const fresh = {
      id: 'fresh',
      get session(): never {
        throw new Error('日志读不出')
      },
    }
    const [pending] = host.emit('agent/created', { agent: fresh })
    await expect(pending).resolves.toBeUndefined()
    expect(lastSetFor(registry, fresh)).toEqual([])
    expect(warn.mock.calls.some((args) => args.some((arg) => String(arg).includes('水合失败')))).toBe(true)
    mountedTools.dispose()
  })

  it('策略门接到宿主 pre-execute 与 guard：未知工具直接被拒；卸载收口全部监听、守卫与注册表包含', async () => {
    const { host, registry, mountedTools } = await mounted({ agents: [loadedSession('s-1')] })
    const exec = Object.freeze({
      callId: 'c',
      rootCallId: 'c',
      token: Symbol('exec'),
      name: 'dshnovel_search',
      arguments: Object.freeze({ keyword: 'x' }),
      agent: unloadedSession('s-stranger'),
      signal: new AbortController().signal,
    }) as unknown as ToolExecution
    const [decision] = host.emit('tools/pre-execute', exec, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(await decision).toMatchObject({ kind: 'deny' })

    mountedTools.dispose()
    expect(host.listenerCount('agent/created')).toBe(0)
    expect(host.listenerCount('session/event')).toBe(0)
    expect(host.listenerCount('tools/pre-execute')).toBe(0)
    expect(host.guards).toHaveLength(0)
    expect(host.included).toHaveLength(0)
    expect(host.skillRegs).toHaveLength(0)
    expect(registry.disposed).toEqual(names)
    const before = registry.sets.length
    host.emit('agent/created', { agent: loadedSession('s-late') })
    host.emit('session/event', loadedSession('s-late').session, userInvocation())
    mountedTools.onConfigChange()
    expect(registry.sets).toHaveLength(before)
    mountedTools.dispose()
  })

  it('投递面注册硬失败上报 reportError', async () => {
    const live = liveConfig({ agentTools: 'always' })
    const host = fakeHost({ agents: [] })
    const reportError = vi.fn()
    const mountedTools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: live.config,
      warn: vi.fn(),
      reportError,
      loadRegistry: async () => {
        throw new Error('测试：注册表构造失败')
      },
    })
    await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(1))
    expect(host.registered).toHaveLength(0)
    mountedTools.dispose()
  })

  it.each([
    ['registry', 'fiber'],
    ['fallback', 'fiber'],
    ['registry', 'effect'],
    ['fallback', 'effect'],
  ])('%s 在 %s 卸载后才完成动态导入，不再向宿主注册或误报故障', async (path, source) => {
    const host = fakeHost({ agents: [] })
    const registry = fakeRegistry()
    const include = vi.spyOn(host.host.tools, 'include')
    const reportError = vi.fn()
    const gate = Promise.withResolvers<undefined>()
    const unloading = new AbortController()
    const mounted = mountAgentTools({
      host: host.host,
      signal: unloading.signal,
      service: {} as unknown as ReadingService,
      config: liveConfig({ agentTools: 'always' }).config,
      warn: vi.fn(),
      reportError,
      loadRegistry: async () => {
        await gate.promise
        return path === 'registry' ? registry.ctor : undefined
      },
    })
    if (source === 'fiber') unloading.abort()
    else mounted.dispose()
    gate.resolve(undefined)
    await new Promise((resolve) => setImmediate(resolve))
    expect(include).not.toHaveBeenCalled()
    expect(host.registered).toHaveLength(0)
    mounted.dispose()
    expect(host.listenerCount('agent/created')).toBe(0)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('缺 skills 服务时按需档退化为常驻并留痕，不阻断工具注册', async () => {
    const warn = vi.fn()
    const live = liveConfig({ agentTools: 'on-demand' })
    const existing = loadedSession('s-1')
    const host = fakeHost({ agents: [existing], skills: false })
    const registry = fakeRegistry()
    const mountedTools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: live.config,
      warn,
      loadRegistry: async () => registry.ctor,
    })
    await vi.waitFor(() => expect(host.included).toHaveLength(1))
    expect(host.skillRegs).toHaveLength(0)
    expect(warn.mock.calls.some(([message]) => String(message).includes('按常驻暴露'))).toBe(true)
    await vi.waitFor(() => expect(lastSetFor(registry, existing)).toEqual(names))
    mountedTools.onConfigChange()
    expect(
      warn.mock.calls.filter(([message]) => String(message).includes('按常驻暴露')),
      '重复 sync 不该重复刷同一句',
    ).toHaveLength(1)
    mountedTools.dispose()
  })

  it('skill 注册抛错：退化为常驻并带上原始错误', async () => {
    const warn = vi.fn()
    const live = liveConfig({ agentTools: 'on-demand' })
    const existing = unloadedSession('s-1')
    const host = fakeHost({ agents: [existing], throwOnRegister: true })
    const registry = fakeRegistry()
    const mountedTools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: live.config,
      warn,
      loadRegistry: async () => registry.ctor,
    })
    await vi.waitFor(() => expect(host.included).toHaveLength(1))
    expect(host.skillRegs).toHaveLength(0)
    const skillWarn = must(
      warn.mock.calls.find(([message]) => String(message).includes('skill 注册失败')),
      '注册失败留痕',
    )
    expect(String(skillWarn[1])).toContain('skills.register 被拒')
    await vi.waitFor(() => expect(lastSetFor(registry, existing)).toEqual(names))
    mountedTools.dispose()
  })

  it('skills 晚挂：服务出现时 inject 回调自动挂上，之前按需档退回常驻', async () => {
    const agent = unloadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [agent], skills: false })
    expect(host.skillRegs).toHaveLength(0)
    await vi.waitFor(() => expect(lastSetFor(registry, agent)).toEqual(names))

    host.setSkillsActive(true)
    expect(host.skillRegs, '服务出现后由 inject 回调挂上，不用等插件重载').toHaveLength(1)
    expect(lastSetFor(registry, agent), '真正按需：未加载 skill 不可见').toEqual([])
    mountedTools.dispose()
  })

  it('skills 卸装：子 fiber 卸载后判据退回常驻，旧注册收掉', async () => {
    const agent = unloadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(host.skillRegs).toHaveLength(1)
    expect(lastSetFor(registry, agent)).toEqual([])

    host.setSkillsActive(false)
    expect(host.skillRegs, '服务卸装时注册随子 fiber 收掉').toHaveLength(0)
    expect(host.skillStats().disposedSkills).toBe(1)
    expect(lastSetFor(registry, agent), '没有加载入口 → 退回常驻').toEqual(names)
    mountedTools.dispose()
  })

  it('skills 换实例：旧注册随旧子 fiber 收掉，新服务上自动重挂', async () => {
    const agent = unloadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(host.skillStats()).toEqual({ registerCalls: 1, disposedSkills: 0 })
    expect(lastSetFor(registry, agent)).toEqual([])

    host.setSkillsActive(true, true)
    expect(host.skillStats(), '旧注册被收、新服务上重挂一次').toEqual({ registerCalls: 2, disposedSkills: 1 })
    expect(host.skillRegs).toHaveLength(1)
    expect(lastSetFor(registry, agent)).toEqual([])
    mountedTools.dispose()
  })

  it('可见性通知落在状态落定之后：热切到按需时读到的是「skill 已挂上」而非退化放行', async () => {
    const agent = unloadedSession('s-1')
    const { live, registry, mountedTools } = await mounted({
      agents: [agent],
      values: { agentTools: 'always' },
    })
    expect(lastSetFor(registry, agent)).toEqual(names)
    const before = registry.sets.length
    live.set('agentTools', 'on-demand')
    mountedTools.onConfigChange()
    expect(registry.sets.length, '热切触发一次全量重算').toBe(before + 1)
    expect(lastSetFor(registry, agent), '通知时 skill 已注册：未加载不可见').toEqual([])
    mountedTools.dispose()
  })

  it('插件晚挂载 / 热切按需：既有 agent 先水合日志再通知', async () => {
    let reads = 0
    const events = [
      {
        type: 'user/message',
        data: {
          role: 'user',
          source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name, form: 'instructions' },
          content: [{ type: 'text', text: renderedSkill() }],
        },
      },
    ]
    const agent = {
      id: 'existing',
      session: {
        id: 'existing',
        readEvents: async () => {
          reads += 1
          return events
        },
      },
    }
    const { live, registry, mountedTools } = await mounted({
      agents: [agent],
      values: { agentTools: 'off' },
    })
    expect(lastSetFor(registry, agent)).toEqual([])
    live.set('agentTools', 'on-demand')
    mountedTools.onConfigChange()
    await vi.waitFor(() => expect(lastSetFor(registry, agent)).toEqual(names))
    expect(reads).toBe(1)
    mountedTools.dispose()
  })

  it('投递面仍在异步安装期间到达的 agent/created（即便宿主无 agents 目录）在安装落地后仍补刷可见集', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const live = liveConfig({ agentTools: 'on-demand' })
    const host = fakeHost({ agents: [], agentsReady: false })
    const registry = fakeRegistry()
    const mountedTools = mountAgentTools({
      host: host.host,
      service: {} as unknown as ReadingService,
      config: live.config,
      warn: vi.fn(),
      loadRegistry: async () => {
        await gate
        return registry.ctor
      },
    })
    const early = loadedSession('s-early')
    const [pending] = host.emit('agent/created', { agent: early })
    await pending

    release?.()
    await vi.waitFor(() => expect(host.included).toHaveLength(1))
    await vi.waitFor(() => expect(lastSetFor(registry, early)).toEqual(names))
    mountedTools.dispose()
  })

  it('agents 目录读失败：既有格子先按空处理，安装不 reject，新 agent 仍由 agent/created 定值', async () => {
    const alice = unloadedSession('s-a')
    const { host, registry, warn, mountedTools } = await mounted({
      agents: [alice],
      values: { agentTools: 'always' },
      agentsListThrows: true,
    })
    expect(host.listCalls()).toBe(0)
    expect(
      registry.sets.some((row) => row.agent === alice),
      '既有目录读不出时不猜可见集',
    ).toBe(false)
    expect(warn.mock.calls.some((args) => args.some((arg) => String(arg).includes('agents 目录读取失败')))).toBe(true)
    const bob = unloadedSession('s-b')
    const [pending] = host.emit('agent/created', { agent: bob })
    await pending
    expect(lastSetFor(registry, bob)).toEqual(names)
    mountedTools.dispose()
  })

  it('agent/created 判据抛错只收这一行：不阻断健康 agent 的定值', async () => {
    const { host, registry, mountedTools } = await mounted()
    const broken = {
      id: 'broken',
      get session(): never {
        throw new Error('判据炸了')
      },
    }
    const healthy = loadedSession('s-healthy')
    const [pending] = host.emit('agent/created', { agent: broken })
    await expect(pending).resolves.toBeUndefined()
    const [healthyPending] = host.emit('agent/created', { agent: healthy })
    await healthyPending
    expect(lastSetFor(registry, broken)).toEqual([])
    expect(lastSetFor(registry, healthy)).toEqual(names)
    mountedTools.dispose()
  })

  it('agent/created 从日志恢复并通知可见性变化', async () => {
    const { host, registry, mountedTools } = await mounted()
    const resumed = {
      id: 'resumed',
      session: { id: 'resumed', readEvents: async () => [userInvocation()] },
    }
    expect(registry.sets.some((row) => row.agent === resumed)).toBe(false)
    await host.emitAsync('agent/created', { agent: resumed })
    expect(lastSetFor(registry, resumed)).toEqual(names)
    mountedTools.dispose()
  })
})
