import type { ExposureChange, InstalledExposure } from './exposure.js'
import type { ToolDefinition, ToolWhen } from './tools.js'

/**
 * 工具面的**投递路径**：宿主新一代把逐 step 判据 `register(def, { when })` 换成「每个 Agent
 * 一份可见集」的 `AgentToolRegistry`——工具先注册进这张分面注册表，再
 * `ctx.tools.include(registry)` 进调用作用域，之后由 `set(agent, names)` 决定某一行这一步看见什么。
 *
 * 两条路径共用同一份判据（`exposure.visible`），这里只管「按哪一代宿主的口投递」：
 * - 新宿主：`AgentToolRegistry` + `set`（逐 agent 重算，档位热更当场生效）。
 * - 旧宿主：`register(def, when)`（判据逐 step 求值）；新宿主上若拿不到注册表同样退到这条，
 *   宿主若忽略第二个实参，按需档已授权的工具声明可能常驻，执行入口仍检查可见性。
 */

/** 宿主 `AgentToolRegistry` 的结构面（真类带私有成员，按名取构造口更省事，见 `loadAgentToolRegistry`）。 */
export interface AgentToolRegistryLike {
  register(tool: ToolDefinition): () => void
  set(agent: object, names: readonly string[]): void
}

export type AgentToolRegistryCtor = new () => AgentToolRegistryLike

/**
 * 动态取分面注册表的构造口：入口是 `@deepseek-ai/dsh-tools/pipeline`，只有新宿主导出这个类。
 * **必须动态 import**：旧宿主的 dsh-tools 没有这个子路径/导出，静态 import 会让整棵插件树在装载期
 * 就炸，连「旧宿主退化成常驻」这条后备都没有。取不到一律交 undefined，由调用方走旧路径。
 */
export async function loadAgentToolRegistry(): Promise<AgentToolRegistryCtor | undefined> {
  try {
    const mod: unknown = await import('@deepseek-ai/dsh-tools/pipeline')
    const ctor = (mod as { AgentToolRegistry?: unknown }).AgentToolRegistry
    return typeof ctor === 'function' ? (ctor as AgentToolRegistryCtor) : undefined
  } catch {
    return undefined
  }
}

/** 宿主 `ctx` 在投递面上用到的窄口（`ADR-0020`：只声明本仓用到的成员）。 */
export interface AgentSurfaceHost {
  /** 动态导入和既有会话日志读取结束后，本次挂载可能已卸载。 */
  signal?: AbortSignal
  tools: {
    register(tool: ToolDefinition, options?: { when?: ToolWhen }): () => void
    /** 新宿主的分面包含口；缺席 = 旧宿主。 */
    include?(registry: object): () => void
  }
  /** 可选服务读口：只有 `agents` 一个用处（热挂载时补齐既有的活 agent）。 */
  get(name: string): unknown
  /** 事件订阅口：只订 `agent/created`（新 agent 到了要给它的可见集定值）。 */
  on(event: 'agent/created', listener: (payload: unknown) => unknown): () => unknown
}

/** 已装好的投递面：`reapply` 供暴露面在技能加载 / 档位变化后重算可见集；`dispose` 收口。 */
export interface AgentToolSurface {
  /** 重算一格：`agent` 直给、`session` 先解析成它绑定的活 agent、都不给 = 全部活 agent。 */
  reapply(change?: ExposureChange): void
  dispose(): void
}

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null

/** 读宿主 `ctx.agents` 的窄面：目录 + 按会话 id 取。缺席（受限 Peer / 未挂 agent 面）交 undefined。 */
function agentsOf(
  host: AgentSurfaceHost,
  report: (cause: unknown) => void,
):
  | {
      list(): readonly object[]
      get(id: unknown): object | undefined
    }
  | undefined {
  let service: unknown
  try {
    service = host.get('agents')
  } catch {
    return undefined
  }
  if (!isObject(service)) return undefined
  const candidate = service as { list?: unknown; get?: unknown }
  if (typeof candidate.list !== 'function' || typeof candidate.get !== 'function') return undefined
  /** 目录读失败只该丢掉这些既有格子：`agent/created` 仍会给新 agent 定值，不能把投递面整个带走。 */
  return {
    list: () => {
      try {
        const rows = (candidate.list as () => unknown).call(service)
        return Array.isArray(rows) ? rows.filter(isObject) : []
      } catch (e) {
        report(e)
        return []
      }
    },
    get: (id) => {
      try {
        const agent = (candidate.get as (key: unknown) => unknown).call(service, id)
        return isObject(agent) ? agent : undefined
      } catch (e) {
        report(e)
        return undefined
      }
    },
  }
}

/**
 * 装投递面。新宿主上注册进 `AgentToolRegistry` 并按 `agent/created` / 既有 agent 目录逐行定值；
 * 旧宿主上退回 `register(def, when)`。两条路径的判据都只来自 `exposure.visible`。
 *
 * @param host - 宿主窄口（`ctx.tools` / `ctx.get` / `ctx.on`）。
 * @param definitions - 六个工具的定义（名字即可见集里的成员）。
 * @param exposure - 暴露判据；`visible(agent)` 是唯一答案。
 * @param load - 取注册表构造口；测试可换假体。缺省走动态 import。
 * @param warn - 退化留痕（配置/组合问题，不是正常路径）。
 * @returns 装上后的投递面；调用方负责在卸载时 `dispose()`。
 */
export async function installAgentToolSurface(
  host: AgentSurfaceHost,
  definitions: readonly ToolDefinition[],
  exposure: InstalledExposure,
  load: () => Promise<AgentToolRegistryCtor | undefined> = loadAgentToolRegistry,
  warn: (...args: unknown[]) => void = () => undefined,
): Promise<AgentToolSurface> {
  const tools = host.tools
  const ctor = tools.include === undefined ? undefined : await load()
  // 新宿主卸载期间 tools.include / register 都会拒绝注册，旧代回退也必须在同一处止步。
  host.signal?.throwIfAborted()
  const registered = new Map<string, () => void>()
  const clear = () => {
    for (const off of registered.values()) off()
    registered.clear()
  }
  const sync = (register: (tool: ToolDefinition) => () => void) => {
    try {
      for (const tool of definitions) {
        const off = registered.get(tool.name)
        if (exposure.permitted?.(tool.name) === false) {
          off?.()
          registered.delete(tool.name)
        } else if (!off) registered.set(tool.name, register(tool))
      }
    } catch (error) {
      clear()
      throw error
    }
  }
  if (ctor === undefined || tools.include === undefined) {
    // 旧宿主（或新宿主上取不到注册表）：逐 step 判据。新宿主会忽略 `{ when }` 第二实参，
    // 按需档的工具声明可能常驻，关闭或没有授权动作的工具仍会注销。
    if (tools.include !== undefined) {
      warn(
        '宿主工具面没有 AgentToolRegistry（按需档退化为常驻）：工具仍可用，按需工具声明可能常驻，调用时仍会检查权限。',
      )
    }
    const reapply = () => sync((tool) => tools.register(tool, { when: exposure.when }))
    reapply()
    return { reapply, dispose: clear }
  }

  const registry = new ctor()
  const update = () => sync((tool) => registry.register(tool))
  update()
  // 包含必须先于第一次 `set`：注册表要先进调用作用域，逐 agent 的可见集才有人读。
  let uninclude: () => void
  try {
    uninclude = tools.include(registry)
  } catch (e) {
    // 包含失败是同名冲突一类硬错：同一作用域再 `register` 同名会再抛，收回这批注册、交入口留 error 痕。
    // 这不是可按档位降级的失败——宁可让「工具面这一轮不可用」显形，也不假装还能退回常驻。
    clear()
    throw e
  }
  /** `agents` 是可选服务，可能晚于本插件安装才出现：目录按用时重读，不把「缺席」冻结成永久缺格。 */
  let agentsReported = false
  const reportAgents = (cause: unknown): void => {
    if (agentsReported) return
    agentsReported = true
    warn('宿主 agents 目录读取失败（既有 agent 的可见集先按空处理；新 agent 仍由 agent/created 定值）：', cause)
  }
  const agentsNow = (): ReturnType<typeof agentsOf> => agentsOf(host, reportAgents)

  // 可见性判据抛错只该收掉这一行的工具，不该外溢：`agent/created` 是串行监听，抛出去会带走
  // 整个 agent 创建；全量重算也会被一格拖住。失败一律 fail-closed（这一行保持空集）并留痕。
  const apply = (agent: object): void => {
    try {
      registry.set(agent, exposure.visible(agent) ? [...registered.keys()] : [])
    } catch (e) {
      try {
        registry.set(agent, [])
      } catch {
        /* 注册表本身不可写时只能留痕 */
      }
      warn('agent 工具可见集重算失败（这一行保持不可见）：', e)
    }
  }

  const reapply = (change?: ExposureChange): void => {
    if (isObject(change?.agent)) {
      apply(change.agent)
      return
    }
    const session = change?.session
    if (session !== undefined) {
      if (!isObject(session)) return
      // 用户直调 skill 只给会话身份（事件没有 agent）：按会话 id 找回它的活 agent，找不到就等
      // 下一格（该会话的 agent 建立时 `agent/created` 会再算一次）。
      const id = (session as { id?: unknown }).id
      const agent = agentsNow()?.get(id)
      if (agent !== undefined) apply(agent)
      return
    }
    update()
    for (const agent of agentsNow()?.list() ?? []) apply(agent)
  }

  // 先订新 agent、再补既有目录：两段之间建立的 agent 会被目录看到（可能重算两次，无副作用）。
  // 新 agent 的会话日志先恢复为可见性缓存，再定值（宿主 serial 会等待异步监听完成）。
  let offCreated: (() => unknown) | null = null
  let disposed = false
  try {
    const hydrate = exposure.hydrate
    const hydrateSafely = async (agent: object): Promise<void> => {
      if (hydrate === undefined) return
      try {
        await hydrate(agent)
      } catch (error) {
        warn('agent 会话日志水合失败（这一行按未加载处理）：', error)
      }
    }
    offCreated = host.on('agent/created', (payload) => {
      const agent = (payload as { agent?: unknown } | null | undefined)?.agent
      if (!isObject(agent)) return
      if (hydrate === undefined) {
        apply(agent)
        return
      }
      return hydrateSafely(agent).then(() => {
        if (!disposed) apply(agent)
      })
    })
    if (hydrate !== undefined) {
      const existing = agentsNow()?.list() ?? []
      await Promise.all(existing.map((agent) => hydrateSafely(agent)))
      host.signal?.throwIfAborted()
    }
    reapply()
  } catch (e) {
    // 装到一半失败：先把自己挂上去的东西摘干净，别在调用作用域里留一份可见集全空的注册表。
    try {
      offCreated?.()
    } catch {
      /* 取消失败也不再遮住原始错误 */
    }
    clear()
    uninclude()
    throw e
  }

  return {
    reapply,
    dispose: () => {
      disposed = true
      offCreated()
      clear()
      uninclude()
    },
  }
}
