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

interface RegisteredTool {
  name: string
  when?: unknown
}

/** 宿主假面：工具注册 / agents 目录 / skills 注入 / 事件 / effect 全记账。 */
function fakeHost(options: { agents: object[]; skills?: boolean }) {
  let listCalls = 0
  const agents = [...options.agents]
  const skillRegs: unknown[] = []
  const registered: RegisteredTool[] = []
  const registeredDisposed: string[] = []
  const included: object[] = []
  const listeners: Array<{ event: string; listener: (...args: unknown[]) => unknown }> = []
  const guards: Array<(execution: ToolExecution) => string | undefined> = []
  const labels: string[] = []
  const childEffects: Array<() => void> = []
  const effectDisposers: Array<() => void> = []
  let skillsActive: { register: (skill: unknown) => () => void } | undefined =
    options.skills === false
      ? undefined
      : {
          register: (skill: unknown) => {
            skillRegs.push(skill)
            let done = false
            return () => {
              if (done) return
              done = true
              const i = skillRegs.indexOf(skill)
              if (i !== -1) skillRegs.splice(i, 1)
            }
          },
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
      if (name === 'skills') return skillsActive
      if (name === 'agents') {
        return {
          list: () => {
            listCalls += 1
            return agents
          },
          get: (id: unknown) => agents.find((agent) => (agent as { id?: unknown }).id === id),
        }
      }
      return undefined
    },
    inject: (deps, callback) => {
      if (!deps.includes('skills')) return undefined
      const child: MountAgentToolsHost = {
        tools: host.tools,
        get: (name) => host.get(name),
        inject: (deps, cb) => host.inject(deps, cb),
        on: (event, listener) => host.on(event, listener),
        effect: (run, label) => {
          labels.push(label ?? '')
          childEffects.push(run())
        },
      }
      callback(child)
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
    childEffects,
    effectDisposers,
    listCalls: () => listCalls,
    emit: (event: string, ...args: unknown[]): unknown[] => {
      const out: unknown[] = []
      for (const entry of [...listeners]) if (entry.event === event) out.push(entry.listener(...args))
      return out
    },
    listenerCount: (event: string): number => listeners.filter((entry) => entry.event === event).length,
    setSkillsActive: (active: boolean) => {
      skillsActive = active
        ? {
            register: (skill: unknown) => {
              skillRegs.push(skill)
              let done = false
              return () => {
                if (done) return
                done = true
                const i = skillRegs.indexOf(skill)
                if (i !== -1) skillRegs.splice(i, 1)
              }
            },
          }
        : undefined
      if (!active) for (const dispose of childEffects.splice(0)) dispose()
    },
  }
}

interface FakeRegistryRun {
  registered: string[]
  sets: Array<{ agent: object; names: readonly string[] }>
  disposed: string[]
  ctor: new () => AgentToolRegistryLike
}

function fakeRegistry(): FakeRegistryRun {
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

async function mounted(options: { agents?: object[]; skills?: boolean; values?: Record<string, string> } = {}) {
  const live = liveConfig(options.values ?? { agentTools: 'on-demand' })
  const host = fakeHost({
    agents: options.agents ?? [],
    ...(options.skills === undefined ? {} : { skills: options.skills }),
  })
  const registry = fakeRegistry()
  const reportError = vi.fn()
  const mountedTools: MountedAgentTools = mountAgentTools({
    host: host.host,
    service: {} as unknown as ReadingService,
    config: live.config,
    warn: vi.fn(),
    reportError,
    loadRegistry: async () => registry.ctor,
  })
  await vi.waitFor(() => expect(host.included.length, '投递面注册表应已包含').toBe(1))
  return { live, host, registry, reportError, mountedTools }
}

describe('mountAgentTools：唯一的 agent/created 观察与一次 agents.list() 扫描', () => {
  it('暴露面与投递面共用一次目录扫描；按需档挂 skill，既有与新 agent 都先水合再定可见集', async () => {
    const existing = loadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [existing] })

    expect(host.listCalls(), '整轮挂载只扫描目录一次').toBe(1)
    expect(host.listenerCount('agent/created'), '宿主上唯一一份 agent/created 监听').toBe(1)
    expect(host.listenerCount('tools/pre-execute')).toBe(1)
    expect(host.guards).toHaveLength(1)
    expect(host.skillRegs).toContainEqual(NOVEL_TOOL_SKILL)
    expect(registry.registered).toEqual(names)

    const initialSet = must(
      registry.sets.findLast((row) => row.agent === existing),
      '既有 agent 的首次可见集',
    )
    expect(initialSet.names).toEqual(names)

    const fresh = loadedSession('s-2')
    const [pending] = host.emit('agent/created', { agent: fresh })
    await pending
    expect(
      must(
        registry.sets.findLast((row) => row.agent === fresh),
        '新 agent 的可见集',
      ).names,
    ).toEqual(names)

    const dark = unloadedSession('s-3')
    const [darkPending] = host.emit('agent/created', { agent: dark })
    await darkPending
    expect(
      must(
        registry.sets.findLast((row) => row.agent === dark),
        '未加载 skill 的新 agent',
      ).names,
    ).toEqual([])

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
    expect(must(registry.sets.at(-1), '关闭档重算').names).toEqual([])
    expect(host.listCalls(), '档位热更复用目录快照').toBe(1)

    live.set('agentTools', 'on-demand')
    mountedTools.onConfigChange()
    expect(host.skillRegs).toHaveLength(1)
    expect(must(registry.sets.at(-1), '切回按需档重算').names).toEqual(names)
    expect(host.listCalls()).toBe(1)

    mountedTools.dispose()
  })

  it('技能加载事件经 onChange 重算对应会话的 agent；用户直调只按会话 id 找回活 agent', async () => {
    const agent = unloadedSession('s-1')
    const { host, registry, mountedTools } = await mounted({ agents: [agent] })
    expect(
      must(
        registry.sets.findLast((row) => row.agent === agent),
        '未加载时不可见',
      ).names,
    ).toEqual([])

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
    expect(
      must(
        registry.sets.findLast((row) => row.agent === agent),
        '加载后可见',
      ).names,
    ).toEqual(names)

    const other = unloadedSession('s-2')
    const { host: host2, registry: registry2, mountedTools: tools2 } = await mounted({ agents: [other] })
    host2.emit('session/event', other.session, {
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name, form: 'instructions' },
        content: [{ type: 'text', text: renderedSkill() }],
      },
    })
    expect(
      must(
        registry2.sets.findLast((row) => row.agent === other),
        '直调加载后可见',
      ).names,
    ).toEqual(names)

    mountedTools.dispose()
    tools2.dispose()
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
    expect(host.listenerCount('tools/pre-execute')).toBe(0)
    expect(host.guards).toHaveLength(0)
    expect(host.included).toHaveLength(0)
    expect(host.skillRegs).toHaveLength(0)
    expect(registry.disposed).toEqual(names)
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
    const host = fakeHost({ agents: [loadedSession('s-1')], skills: false })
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
    expect(must(registry.sets.at(-1), '退化常驻下既有 agent 可见集').names).toEqual(names)
    mountedTools.dispose()
  })

  it('投递面仍在异步安装期间到达的 agent/created（即便宿主无 agents 目录）在安装落地后仍补刷可见集', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const live = liveConfig({ agentTools: 'on-demand' })
    const host = fakeHost({ agents: [] })
    const noAgentsHost: MountAgentToolsHost = {
      ...host.host,
      get: (name) => (name === 'agents' ? undefined : host.host.get(name)),
    }
    const registry = fakeRegistry()
    const mountedTools = mountAgentTools({
      host: noAgentsHost,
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
    expect(
      must(
        registry.sets.findLast((row) => row.agent === early),
        '安装期间到达的 agent 应在落地后补刷可见集',
      ).names,
    ).toEqual(names)
    mountedTools.dispose()
  })
})
