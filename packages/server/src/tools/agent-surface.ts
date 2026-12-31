import type { ToolDefinition, ToolWhen } from './tools.js'

/**
 * 工具面的**投递路径**：宿主新一代把逐 step 判据 `register(def, { when })` 换成「每个 Agent
 * 一份可见集」的 `AgentToolRegistry`——工具先注册进这张分面注册表，再
 * `ctx.tools.include(registry)` 进调用作用域，之后由 `set(agent, names)` 决定某一行这一步看见什么。
 *
 * 两条路径共用同一份判据（调用方传入的 `visible` / `permitted`），这里只管「按哪一代宿主的口投递」：
 * - 新宿主：`AgentToolRegistry` + `set`（逐 agent 重算，档位热更当场生效）。
 * - 旧宿主：`register(def, when)`（判据逐 step 求值）；新宿主上若拿不到注册表同样退到这条，
 *   宿主若忽略第二个实参，按需档已授权的工具声明可能常驻，执行入口仍检查可见性。
 *
 * 事件订阅、agents 目录扫描与水合均归 `tools/mount-agent-tools.ts`（唯一宿主缝）：这里只提供
 * `syncPermitted`（重算受权限约束的注册集合）与 `applyAgent`（给一格写可见集）。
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

/** 宿主工具面窄口（`ADR-0020`：只声明本仓用到的成员）。 */
export interface AgentSurfaceTools {
  register(tool: ToolDefinition, options?: { when?: ToolWhen }): () => void
  /** 新宿主的分面包含口；缺席 = 旧宿主。 */
  include?(registry: object): () => void
}

export interface AgentToolSurfaceOptions {
  tools: AgentSurfaceTools
  /** 六个工具的定义（名字即可见集里的成员）。 */
  definitions: readonly ToolDefinition[]
  /** 唯一可见性判据：`visible(agent)` 是唯一答案。 */
  visible: (agent: unknown) => boolean
  /** 逐工具授权：false 的工具注销注册。 */
  permitted: (name: string) => boolean
  /** 动态导入和既有会话日志读取结束后，本次挂载可能已卸载。 */
  signal?: AbortSignal
  /** 取注册表构造口；测试可换假体。缺省走动态 import。 */
  load?: () => Promise<AgentToolRegistryCtor | undefined>
  /** 退化留痕（配置/组合问题，不是正常路径）。 */
  warn?: (...args: unknown[]) => void
}

/** 已装好的投递面：`syncPermitted` 重算注册集合、`applyAgent` 给一格定可见集、`dispose` 收口。 */
export interface AgentToolSurface {
  /** 权限 / 档位热更后重算受权限约束的注册集合；新宿主随后由调用方逐格 `applyAgent`。 */
  syncPermitted(): void
  /** 给单个 agent 写可见集；旧宿主逐 step 判据没有写口，空操作。 */
  applyAgent(agent: object): void
  dispose(): void
}

export async function installAgentToolSurface(options: AgentToolSurfaceOptions): Promise<AgentToolSurface> {
  const { tools, definitions, visible, permitted } = options
  const load = options.load ?? loadAgentToolRegistry
  const warn = options.warn ?? (() => undefined)
  const ctor = tools.include === undefined ? undefined : await load()
  // 新宿主卸载期间 tools.include / register 都会拒绝注册，旧代回退也必须在同一处止步。
  options.signal?.throwIfAborted()
  const registered = new Map<string, () => void>()
  const clear = () => {
    for (const off of registered.values()) off()
    registered.clear()
  }
  const sync = (register: (tool: ToolDefinition) => () => void) => {
    try {
      for (const tool of definitions) {
        const off = registered.get(tool.name)
        if (!permitted(tool.name)) {
          off?.()
          registered.delete(tool.name)
        } else if (!off) registered.set(tool.name, register(tool))
      }
    } catch (error) {
      clear()
      throw error
    }
  }
  let disposed = false
  let uninclude: (() => void) | null = null
  let applyAgent: (agent: object) => void = () => undefined
  let runSync: () => void
  if (ctor === undefined || tools.include === undefined) {
    // 旧宿主（或新宿主上取不到注册表）：逐 step 判据。新宿主会忽略 `{ when }` 第二实参，
    // 按需档的工具声明可能常驻，关闭或没有授权动作的工具仍会注销。
    if (tools.include !== undefined) {
      warn(
        '宿主工具面没有 AgentToolRegistry（按需档退化为常驻）：工具仍可用，按需工具声明可能常驻，调用时仍会检查权限。',
      )
    }
    const when: ToolWhen = ({ agent }) => visible(agent)
    runSync = () => sync((tool) => tools.register(tool, { when }))
    runSync()
  } else {
    const registry = new ctor()
    runSync = () => sync((tool) => registry.register(tool))
    runSync()
    // 包含必须先于第一次 `set`：注册表要先进调用作用域，逐 agent 的可见集才有人读。
    try {
      uninclude = tools.include(registry)
    } catch (e) {
      // 包含失败是同名冲突一类硬错：同一作用域再 `register` 同名会再抛，收回这批注册、交入口留 error 痕。
      // 这不是可按档位降级的失败——宁可让「工具面这一轮不可用」显形，也不假装还能退回常驻。
      clear()
      throw e
    }
    // 可见性判据抛错只该收掉这一行的工具，不该外溢：`agent/created` 是串行监听，抛出去会带走
    // 整个 agent 创建；全量重算也会被一格拖住。失败一律 fail-closed（这一行保持空集）并留痕。
    applyAgent = (agent: object): void => {
      if (disposed) return
      try {
        registry.set(agent, visible(agent) ? [...registered.keys()] : [])
      } catch (e) {
        try {
          registry.set(agent, [])
        } catch {
          /* 注册表本身不可写时只能留痕 */
        }
        warn('agent 工具可见集重算失败（这一行保持不可见）：', e)
      }
    }
  }
  // 注册完成就接上卸载，旧宿主的同步注册也不能留下等待异步安装回执的空档。
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    options.signal?.removeEventListener('abort', dispose)
    clear()
    uninclude?.()
  }
  if (options.signal?.aborted) dispose()
  else options.signal?.addEventListener('abort', dispose, { once: true })
  return {
    syncPermitted: () => {
      if (!disposed) runSync()
    },
    applyAgent,
    dispose,
  }
}
