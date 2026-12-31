import { describe, expect, it } from 'vitest'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import {
  installAgentToolSurface,
  loadAgentToolRegistry,
  type AgentSurfaceTools,
  type AgentToolRegistryLike,
} from '@dsh-novel/server/tools/agent-surface.js'
import type { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { buildTools, type ToolDefinition } from '@dsh-novel/server/tools/tools.js'
import { must } from '../../support/fixture.js'

/**
 * 投递面（`ADR-0163` 的宿主代际分叉）：新宿主把六个工具注册进 `AgentToolRegistry` 并按 agent
 * 定可见集；旧宿主退回逐 step 判据。事件订阅、agents 目录扫描与水合归 `mount-agent-tools.test.ts`；
 * 本文件注入假的 `visible` / `permitted`，只验「按哪一代口径投递、权限热改怎么重算、收口摘干净」。
 */

const definitions = buildTools({} as unknown as ReadingService)
const names = definitions.map((tool) => tool.name)

/** 假注册表：逐工具记账、逐次 `set` 记账；`set` 只接受登记过的名字（与宿主同一条契约）。 */
function fakeRegistry(options: { registerThrowsOn?: string } = {}) {
  const registered: string[] = []
  const sets: Array<{ agent: object; names: readonly string[] }> = []
  const disposed: string[] = []
  class Registry implements AgentToolRegistryLike {
    register(tool: ToolDefinition): () => void {
      if (options.registerThrowsOn === tool.name) throw new Error('测试：注册被拒')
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

/** 假工具面：`include` 可选（缺席 = 旧宿主）；`register` 记下 when。 */
function fakeTools(options: { include?: boolean; includeThrows?: boolean; registerThrowsOn?: string } = {}) {
  const registered: Array<{ name: string; when?: unknown }> = []
  const disposed: string[] = []
  const included: object[] = []
  const tools: AgentSurfaceTools = {
    register: (tool, registerOptions) => {
      if (options.registerThrowsOn === tool.name) throw new Error(`测试：注册 ${tool.name} 被拒`)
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
  }
  return { tools, registered, disposed, included }
}

describe('installAgentToolSurface：新宿主（AgentToolRegistry）', () => {
  it('已有 Agent 随权限热改，只收到仍有可用动作的工具', async () => {
    const registry = fakeRegistry()
    const { tools } = fakeTools()
    const agent = {}
    let enabled = 'dshnovel_search'
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => true,
      permitted: (name) => name === enabled,
      load: async () => registry.ctor,
    })
    expect(registry.sets, '安装不自行扫描 / 定值').toEqual([])
    surface.applyAgent(agent)
    expect(registry.sets.at(-1)?.names).toEqual([enabled])
    enabled = 'dshnovel_source'
    surface.syncPermitted()
    surface.applyAgent(agent)
    expect(registry.disposed).toEqual(['dshnovel_search'])
    expect(registry.sets.at(-1)?.names).toEqual([enabled])
    enabled = ''
    surface.syncPermitted()
    surface.applyAgent(agent)
    expect(registry.sets.at(-1)?.names).toEqual([])
    surface.dispose()
  })

  it('六个工具进分面注册表、先包含再逐 agent 定可见集', async () => {
    const registry = fakeRegistry()
    const { tools, registered, included } = fakeTools()
    const alice = { id: 'a' }
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => true,
      permitted: () => true,
      load: async () => registry.ctor,
    })
    expect(registry.registered).toEqual(names)
    expect(included).toEqual([expect.anything()])
    expect(registered, '新路径不经 ctx.tools.register').toEqual([])
    expect(registry.sets).toEqual([])
    surface.applyAgent(alice)
    expect(registry.sets).toEqual([{ agent: alice, names }])
    surface.dispose()
  })

  it('不可见的 agent 得到空集：工具仍注册、只是这一行看不见', async () => {
    const registry = fakeRegistry()
    const { tools } = fakeTools()
    const alice = { id: 'a' }
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => false,
      permitted: () => true,
      load: async () => registry.ctor,
    })
    surface.applyAgent(alice)
    expect(registry.sets).toEqual([{ agent: alice, names: [] }])
    surface.dispose()
  })

  it('applyAgent 只重算那一行：可见性翻转只写它自己', async () => {
    const registry = fakeRegistry()
    const { tools } = fakeTools()
    let allow = false
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => allow,
      permitted: () => true,
      load: async () => registry.ctor,
    })
    const alice = { id: 'a' }
    surface.applyAgent(alice)
    expect(registry.sets).toEqual([{ agent: alice, names: [] }])
    allow = true
    surface.applyAgent(alice)
    expect(registry.sets.at(-1)).toEqual({ agent: alice, names })
    expect(registry.sets).toHaveLength(2)
    surface.dispose()
  })

  it('判据抛错只收这一行：不阻断同批其余 agent，也不让 agent 创建失败', async () => {
    const registry = fakeRegistry()
    const { tools } = fakeTools()
    const broken = { id: 'broken' }
    const healthy = { id: 'healthy' }
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: (agent) => {
        if (agent === broken) throw new Error('判据炸了')
        return true
      },
      permitted: () => true,
      load: async () => registry.ctor,
      warn: (...a) => {
        warns.push(a)
      },
    })
    expect(() => surface.applyAgent(broken)).not.toThrow()
    surface.applyAgent(healthy)
    expect(registry.sets, '失败的一格写空集，另一格照常可见').toEqual([
      { agent: broken, names: [] },
      { agent: healthy, names },
    ])
    expect(warns.length).toBeGreaterThan(0)
    // `agent/created` 是串行监听：判据抛错不能带走 agent 创建。
    const late = { id: 'late' }
    expect(() => surface.applyAgent(late)).not.toThrow()
    expect(registry.sets.at(-1)).toEqual({ agent: late, names })
    surface.dispose()
  })

  it('收口：逐工具退订、撤销包含；收口后不再写可见集', async () => {
    const registry = fakeRegistry()
    const { tools, included } = fakeTools()
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => true,
      permitted: () => true,
      load: async () => registry.ctor,
    })
    expect(included).toHaveLength(1)
    surface.dispose()
    expect(registry.disposed).toEqual(names)
    expect(included).toEqual([])
    registry.sets.length = 0
    surface.applyAgent({ id: 'late' })
    surface.syncPermitted()
    expect(registry.sets).toEqual([])
    expect(() => surface.dispose()).not.toThrow()
  })
})

describe('installAgentToolSurface：旧宿主与退化', () => {
  it('没有 include 的旧宿主：退回 register(def, when)，判据从 visible 派生', async () => {
    const { tools, registered, disposed } = fakeTools({ include: false })
    let allow = false
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => allow,
      permitted: () => true,
      load: async () => undefined,
    })
    expect(registered.map((row) => row.name)).toEqual(names)
    for (const row of registered) {
      expect(typeof row.when).toBe('function')
      const when = row.when as (context: { agent?: unknown }) => boolean
      expect(when({ agent: {} })).toBe(false)
      allow = true
      expect(when({ agent: {} })).toBe(true)
      allow = false
    }
    // 旧路径没有可见集可重算：调了也不炸。
    expect(() => surface.applyAgent({})).not.toThrow()
    surface.dispose()
    expect(disposed).toEqual(names)
  })

  it('新宿主上取不到注册表：同一条退化路径（宿主忽略 `when` → 常驻），并留一次痕', async () => {
    const { tools, registered, included } = fakeTools()
    const warns: unknown[][] = []
    const surface = await installAgentToolSurface({
      tools,
      definitions,
      visible: () => true,
      permitted: () => true,
      load: async () => undefined,
      warn: (...a) => {
        warns.push(a)
      },
    })
    expect(included, '取不到注册表就不包含').toEqual([])
    expect(registered.map((row) => row.name)).toEqual(names)
    expect(warns).toHaveLength(1)
    expect(String(warns[0]?.[0])).toContain('AgentToolRegistry')
    surface.dispose()
  })

  it('包含被拒（同名冲突）：收回这批注册并让安装失败（入口留 error 痕），不留空可见集的幽灵包含', async () => {
    const registry = fakeRegistry()
    const { tools, registered, included } = fakeTools({ includeThrows: true })
    await expect(
      installAgentToolSurface({
        tools,
        definitions,
        visible: () => true,
        permitted: () => true,
        load: async () => registry.ctor,
      }),
    ).rejects.toThrow('测试：包含被拒')
    expect(registry.disposed, '失败的那批注册要收回').toEqual(names)
    // 同一作用域再 `register` 同名会再抛，所以不再走退回常驻这条假后备。
    expect(registered).toEqual([])
    expect(included).toEqual([])
  })

  it('注册中途抛错：收回已注册的工具并重抛，不留下未包含的半套注册', async () => {
    const registry = fakeRegistry({ registerThrowsOn: must(names[1], '第二个工具名') })
    const { tools, included } = fakeTools()
    await expect(
      installAgentToolSurface({
        tools,
        definitions,
        visible: () => true,
        permitted: () => true,
        load: async () => registry.ctor,
      }),
    ).rejects.toThrow('测试：注册被拒')
    expect(registry.disposed).toEqual([names[0]])
    expect(included).toEqual([])
  })

  it('安装前已卸载（signal 中止）：不注册、不包含', async () => {
    const registry = fakeRegistry()
    const { tools, registered, included } = fakeTools()
    const abort = new AbortController()
    abort.abort(new Error('已卸载'))
    await expect(
      installAgentToolSurface({
        tools,
        definitions,
        visible: () => true,
        permitted: () => true,
        signal: abort.signal,
        load: async () => registry.ctor,
      }),
    ).rejects.toThrow('已卸载')
    expect(registry.registered).toEqual([])
    expect(registered).toEqual([])
    expect(included).toEqual([])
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
