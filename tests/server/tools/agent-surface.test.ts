import { describe, expect, it } from 'vitest'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import type { InstalledExposure } from '@dsh-novel/server/tools/exposure.js'
import {
  installAgentToolSurface,
  loadAgentToolRegistry,
  type AgentToolRegistryLike,
  type AgentSurfaceHost,
} from '@dsh-novel/server/tools/agent-surface.js'
import type { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { buildTools, type ToolDefinition } from '@dsh-novel/server/tools/tools.js'
import { must } from '../../support/fixture.js'

/**
 * 投递面（`ADR-0163` 的宿主代际分叉）：新宿主把六个工具注册进 `AgentToolRegistry` 并按 agent
 * 定可见集；旧宿主退回逐 step 判据。判据本身不在这里验——本文件注入假的 `visible`，只验
 * 「按哪一代口径投递、什么时候重算、收口摘干净」。
 */

const definitions = buildTools({} as unknown as ReadingService)
const names = definitions.map((tool) => tool.name)

/** 假注册表：逐工具记账、逐次 `set` 记账；`set` 只接受登记过的名字（与宿主同一条契约）。 */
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

    set(agent: object, set: readonly string[]): void {
      for (const name of set) expect(registered).toContain(name)
      sets.push({ agent, names: set })
    }
  }
  return { ctor: Registry, registered, sets, disposed }
}

/** 假宿主窄口：`include` 可选（缺席 = 旧宿主），`agents` 目录与 `agent/created` 都能推。 */
function fakeHost(
  options: {
    agents?: object[]
    include?: boolean
    /** `include` 抛错：同名冲突 / 作用域拒绝（本仓应收回注册并退回逐 step 判据）。 */
    includeThrows?: boolean
    /** `agents` 目录读取抛错：已换实例 / 已卸装时访问旧句柄。 */
    agentsThrow?: boolean
    /** `agents` 服务晚到：安装时 `ctx.get('agents')` 还是 undefined，`agentsArrive()` 后才出现。 */
    agentsDeferred?: boolean
    /** `ctx.on` 抛错：装到一半失败时的收口路径。 */
    onThrows?: boolean
  } = {},
) {
  const agents = [...(options.agents ?? [])]
  let agentsReady = options.agentsDeferred !== true
  const registered: Array<{ name: string; when?: unknown }> = []
  const disposed: string[] = []
  const included: object[] = []
  const listeners: Array<{ event: string; listener: (payload: unknown) => unknown; off: () => void }> = []
  const host: AgentSurfaceHost = {
    tools: {
      register: (tool, registerOptions) => {
        registered.push({ name: tool.name, when: registerOptions?.when })
        return () => {
          disposed.push(tool.name)
        }
      },
      ...(options.include === false
        ? {}
        : {
            include: (registry: object) => {
              if (options.includeThrows === true) throw new Error('测试：包含被拒')
              included.push(registry)
              return () => {
                included.splice(included.indexOf(registry), 1)
              }
            },
          }),
    },
    get: (name) =>
      name === 'agents' && agentsReady
        ? {
            list: () => {
              if (options.agentsThrow === true) throw new Error('测试：agents 目录已卸装')
              return agents
            },
            get: (id: unknown) => {
              if (options.agentsThrow === true) throw new Error('测试：agents 目录已卸装')
              return agents.find((agent) => (agent as { id?: unknown }).id === id)
            },
          }
        : undefined,
    on: (event, listener) => {
      if (options.onThrows === true) throw new Error('测试：事件订阅失败')
      const entry = {
        event,
        listener,
        off: (): void => {
          listeners.splice(listeners.indexOf(entry), 1)
        },
      }
      listeners.push(entry)
      return entry.off
    },
  }
  return {
    host,
    agents,
    registered,
    disposed,
    included,
    listeners,
    agentsArrive: (): void => {
      agentsReady = true
    },
    create: (agent: object): void => {
      agents.push(agent)
      for (const entry of [...listeners]) if (entry.event === 'agent/created') entry.listener({ agent })
    },
  }
}

/** 假判据：只交 `visible`，其余成员由投递面按需读。 */
function fakeExposure(visible: (agent: unknown) => boolean): InstalledExposure {
  return {
    visible,
    when: (context) => visible(context.agent),
    sync: () => undefined,
  }
}

describe('installAgentToolSurface：新宿主（AgentToolRegistry）', () => {
  it('已有 Agent 随权限热改，只收到仍有可用动作的工具', async () => {
    const registry = fakeRegistry()
    const agent = {}
    const host = fakeHost({ agents: [agent] })
    let enabled = 'dshnovel_search'
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      {
        ...fakeExposure(() => true),
        permitted: (name) => name === enabled,
      },
      async () => registry.ctor,
    )
    expect(registry.sets.at(-1)?.names).toEqual([enabled])
    enabled = 'dshnovel_source'
    surface.reapply()
    expect(registry.disposed).toEqual(['dshnovel_search'])
    expect(registry.sets.at(-1)?.names).toEqual([enabled])
    enabled = ''
    surface.reapply()
    expect(registry.sets.at(-1)?.names).toEqual([])
    surface.dispose()
  })

  it('六个工具进分面注册表、先包含再逐 agent 定可见集', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const host = fakeHost({ agents: [alice] })
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => registry.ctor,
    )
    expect(registry.registered).toEqual(names)
    expect(host.included).toEqual([expect.anything()])
    expect(host.registered, '新路径不经 ctx.tools.register').toEqual([])
    expect(registry.sets).toEqual([{ agent: alice, names }])
    surface.dispose()
  })

  it('安装前等待既有 agent 的日志水合，再按恢复后的可见性定值', async () => {
    const registry = fakeRegistry()
    const existing = { id: 'existing' }
    const host = fakeHost({ agents: [existing] })
    const hydrated: object[] = []
    let release = (): void => {
      throw new Error('水合闸未就绪')
    }
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const installPromise = installAgentToolSurface(
      host.host,
      definitions,
      {
        ...fakeExposure((agent) => agent === existing),
        hydrate: async (agent) => {
          hydrated.push(agent as object)
          await gate
        },
      },
      async () => registry.ctor,
    )
    for (let i = 0; i < 20 && hydrated.length === 0; i += 1) await Promise.resolve()
    expect(hydrated).toEqual([existing])
    expect(registry.sets, '水合未完成前不定可见集').toEqual([])
    release()
    const surface = await installPromise
    expect(registry.sets).toEqual([{ agent: existing, names }])
    surface.dispose()
  })

  it('agent/created 水合失败留痕并按当前判据定值，不把宿主 serial 监听带崩', async () => {
    const registry = fakeRegistry()
    const host = fakeHost()
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      {
        ...fakeExposure(() => false),
        hydrate: async () => {
          throw new Error('日志读不出')
        },
      },
      async () => registry.ctor,
      (...args) => warns.push(args),
    )
    const fresh = { id: 'fresh' }
    const listener = must(
      host.listeners.find((entry) => entry.event === 'agent/created'),
      'agent/created 监听',
    )
    await listener.listener({ agent: fresh })
    expect(registry.sets.at(-1)).toEqual({ agent: fresh, names: [] })
    expect(warns.some((args) => args.some((arg) => String(arg).includes('水合失败')))).toBe(true)
    surface.dispose()
  })

  it('不可见的 agent 得到空集：工具仍注册、只是这一行看不见', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const host = fakeHost({ agents: [alice] })
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => false),
      async () => registry.ctor,
    )
    expect(registry.sets).toEqual([{ agent: alice, names: [] }])
    surface.dispose()
  })

  it('新 agent 到场即定值；`reapply(agent)` 只重算那一行', async () => {
    const registry = fakeRegistry()
    const host = fakeHost()
    let allow = false
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => allow),
      async () => registry.ctor,
    )
    const alice = { id: 'a' }
    host.create(alice)
    expect(registry.sets.at(-1)).toEqual({ agent: alice, names: [] })
    allow = true
    surface.reapply({ agent: alice })
    expect(registry.sets.at(-1)).toEqual({ agent: alice, names })
    surface.dispose()
  })

  it('会话变更：解析成该会话绑定的活 agent 后重算；解析不到不炸、不猜', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const host = fakeHost({ agents: [alice] })
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => registry.ctor,
    )
    registry.sets.length = 0
    surface.reapply({ session: { id: 'a' } })
    expect(registry.sets).toEqual([{ agent: alice, names }])
    registry.sets.length = 0
    surface.reapply({ session: { id: 'missing' } })
    expect(registry.sets, '会话没有活 agent 时留给 agent/created 那一格').toEqual([])
    surface.dispose()
  })

  it('`reapply()` 不带目标 = 全量重算（档位热更走这条）', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const bob = { id: 'b' }
    const host = fakeHost({ agents: [alice, bob] })
    let allow = true
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => allow),
      async () => registry.ctor,
    )
    allow = false
    registry.sets.length = 0
    surface.reapply()
    expect(registry.sets).toEqual([
      { agent: alice, names: [] },
      { agent: bob, names: [] },
    ])
    surface.dispose()
  })

  it('收口：摘监听、逐工具退订、撤销包含', async () => {
    const registry = fakeRegistry()
    const host = fakeHost()
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => registry.ctor,
    )
    expect(host.listeners).toHaveLength(1)
    surface.dispose()
    expect(host.listeners).toEqual([])
    expect(registry.disposed).toEqual(names)
    expect(host.included).toEqual([])
    // 收口后新 agent 到场不再写可见集（不往已卸的注册表里塞）。
    registry.sets.length = 0
    host.create({ id: 'late' })
    expect(registry.sets).toEqual([])
  })

  it('判据抛错只收这一行：不阻断同批其余 agent，也不让 agent 创建失败', async () => {
    const registry = fakeRegistry()
    const broken = { id: 'broken' }
    const healthy = { id: 'healthy' }
    const host = fakeHost({ agents: [broken, healthy] })
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure((agent) => {
        if (agent === broken) throw new Error('判据炸了')
        return true
      }),
      async () => registry.ctor,
      (...a) => {
        warns.push(a)
      },
    )
    expect(registry.sets, '失败的一格写空集，另一格照常可见').toEqual([
      { agent: broken, names: [] },
      { agent: healthy, names },
    ])
    expect(warns.length).toBeGreaterThan(0)
    // `agent/created` 是串行监听：判据抛错不能带走 agent 创建。
    const late = { id: 'late' }
    expect(() => host.create(late)).not.toThrow()
    expect(registry.sets.at(-1)).toEqual({ agent: late, names })
    surface.dispose()
  })
})

describe('installAgentToolSurface：旧宿主与退化', () => {
  it('没有 include 的旧宿主：退回 register(def, when)，判据就是 exposure.when', async () => {
    const host = fakeHost({ include: false })
    const exposure = fakeExposure(() => true)
    const surface = await installAgentToolSurface(host.host, definitions, exposure, async () => undefined)
    expect(host.registered.map((row) => row.name)).toEqual(names)
    for (const row of host.registered) expect(row.when).toBe(exposure.when)
    // 旧路径没有可见集可重算：调了也不炸。
    expect(() => surface.reapply({ agent: {} })).not.toThrow()
    surface.dispose()
    expect(host.disposed).toEqual(names)
  })

  it('新宿主上取不到注册表：同一条退化路径（宿主忽略 `when` → 常驻），并留一次痕', async () => {
    const host = fakeHost()
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => undefined,
      (...a) => {
        warns.push(a)
      },
    )
    expect(host.included, '取不到注册表就不包含').toEqual([])
    expect(host.registered.map((row) => row.name)).toEqual(names)
    expect(warns).toHaveLength(1)
    expect(String(warns[0]?.[0])).toContain('AgentToolRegistry')
    surface.dispose()
  })

  it('包含被拒（同名冲突）：收回这批注册并让安装失败（入口留 error 痕），不留空可见集的幽灵包含', async () => {
    const registry = fakeRegistry()
    const host = fakeHost({ includeThrows: true })
    await expect(
      installAgentToolSurface(
        host.host,
        definitions,
        fakeExposure(() => true),
        async () => registry.ctor,
      ),
    ).rejects.toThrow('测试：包含被拒')
    expect(registry.disposed, '失败的那批注册要收回').toEqual(names)
    // 同一作用域再 `register` 同名会再抛，所以不再走退回常驻这条假后备。
    expect(host.registered).toEqual([])
    expect(host.included).toEqual([])
  })

  it('agents 目录读失败：既有格子先按空处理，安装不 reject，新 agent 仍由 agent/created 定值', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const host = fakeHost({ agents: [alice], agentsThrow: true })
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => registry.ctor,
      (...a) => {
        warns.push(a)
      },
    )
    expect(registry.sets, '既有目录读不出时不猜可见集').toEqual([])
    expect(warns.length).toBeGreaterThan(0)
    const bob = { id: 'b' }
    host.create(bob)
    expect(registry.sets.at(-1)).toEqual({ agent: bob, names })
    surface.dispose()
  })

  it('agents 晚到：目录按用时重读，用户直调会话仍能找回它的 agent', async () => {
    const registry = fakeRegistry()
    const alice = { id: 'a' }
    const host = fakeHost({ agents: [alice], agentsDeferred: true })
    const surface = await installAgentToolSurface(
      host.host,
      definitions,
      fakeExposure(() => true),
      async () => registry.ctor,
    )
    expect(registry.sets, '安装时服务缺席：不冻结成永久缺格').toEqual([])
    surface.reapply({ session: { id: 'a' } })
    expect(registry.sets, '服务仍缺席时不猜').toEqual([])
    host.agentsArrive()
    surface.reapply({ session: { id: 'a' } })
    expect(registry.sets, '服务到达后按用时重读到').toEqual([{ agent: alice, names }])
    surface.dispose()
  })

  it('订阅失败：撤销包含与注册后重抛，调用作用域里不留空可见集的注册表', async () => {
    const registry = fakeRegistry()
    const host = fakeHost({ onThrows: true })
    await expect(
      installAgentToolSurface(
        host.host,
        definitions,
        fakeExposure(() => true),
        async () => registry.ctor,
      ),
    ).rejects.toThrow('测试：事件订阅失败')
    expect(host.included).toEqual([])
    expect(registry.disposed).toEqual(names)
  })
})

/** 宿主 `Agent` 的类型只在真注册表签名里出现；从签名取，不为此新增宿主类型包依赖。 */
type RegistryAgent = Parameters<AgentToolRegistry['set']>[0]

describe('loadAgentToolRegistry：编译所依的真发布物', () => {
  it('从 dsh-tools/pipeline 取到 AgentToolRegistry，且 set / getAll 语义就是本仓依赖的那两条', async () => {
    const ctor = must(
      await loadAgentToolRegistry(),
      'devDependency 的 dsh-tools 必须导出 AgentToolRegistry（/pipeline）',
    )
    const registry = new ctor() as unknown as AgentToolRegistry
    for (const tool of definitions) registry.register(tool)
    // 未定值：无 scope 的目录视图列全部（目录 / 限制可以点名），带 agent 的行一格都没有。
    expect(registry.getAll()).toHaveLength(definitions.length)
    const agent = {} as RegistryAgent
    expect(registry.getAll(agent)).toEqual([])
    expect(registry.get('dshnovel_search', agent)).toBeUndefined()
    registry.set(agent, names)
    expect(
      registry
        .getAll(agent)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual([...names].sort())
    // 换一份空集 = 这一行隐藏，但工具仍在册（另一行照常可见）。
    const other = {} as RegistryAgent
    registry.set(other, [])
    expect(registry.getAll(other)).toEqual([])
    expect(registry.getAll(agent)).toHaveLength(definitions.length)
    // 未登记的名字按宿主契约炸，而不是静默忽略。
    expect(() => registry.set(other, ['dshnovel_missing'])).toThrow(/unregistered tool/)
  })
})
