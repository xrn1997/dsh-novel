import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ResolvedConfig } from '../config.js'
import { installAgentToolSurface } from './agent-surface.js'
import type { AgentSurfaceHost, AgentToolRegistryCtor, AgentToolSurface } from './agent-surface.js'
import { installExposure } from './exposure.js'
import type { ExposureChange, ExposureHost, InstalledExposure } from './exposure.js'
import { buildTools, type ToolReadingService } from './tools.js'
import { agentToolsModeOf, createAgentGate } from './write-gate.js'

/** 组合根交给挂载面的宿主窄口：工具注册、可选服务读数、事件、注入子作用域与 effect 生命周期。 */
export interface MountAgentToolsHost {
  tools: {
    register(tool: unknown, options?: { when?: (context: { agent: unknown }) => boolean }): () => void
    include?(registry: object): () => void
    guard?(guard: (execution: ToolExecution) => string | undefined): () => void
  }
  get(name: string): unknown
  inject(deps: readonly string[], callback: (scope: MountAgentToolsHost) => void): unknown
  on(event: string, listener: (...args: unknown[]) => unknown): () => unknown
  effect(run: () => () => void, label?: string): void
}

export interface MountAgentToolsDeps {
  host: MountAgentToolsHost
  /** 本次宿主执行的寿命，早于 effect 清理结束。 */
  signal?: AbortSignal
  service: ToolReadingService
  config: ResolvedConfig
  warn: (...args: unknown[]) => void
  /** 安装硬失败的上报口（组合根传 error 级日志；缺席退回 warn）。 */
  reportError?: (...args: unknown[]) => void
  /** 测试缝：取宿主 `AgentToolRegistry` 构造口（缺省走动态 import）。 */
  loadRegistry?: () => Promise<AgentToolRegistryCtor | undefined>
}

export interface MountedAgentTools {
  /** 档位 / 权限热更：重算 skill 在场与逐 agent 可见集（判据本身读活值）。 */
  onConfigChange(): void
  /** 收口全部接线：唯一的事件监听、策略门、投递面与作用域 effect。 */
  dispose(): void
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 挂载 agent 工具面：**唯一**的 `agent/created` 观察者与**一次** `agents.list()` 扫描，
 * 把暴露面（`exposure`）、策略门（`write-gate`）与投递面（`agent-surface`）收口成
 * `{ onConfigChange, dispose }`。组合根不再用可空闭包在三个模块间互指，也不再重复订阅宿主事件。
 */
export function mountAgentTools(deps: MountAgentToolsDeps): MountedAgentTools {
  const { host, service, config, warn } = deps
  const cleanups = new Set<() => void>()
  const lifetime = new AbortController()
  const signal = deps.signal === undefined ? lifetime.signal : AbortSignal.any([deps.signal, lifetime.signal])

  // ── 单次 agents.list()：弱引用跟踪 + agent/created 增量维护，不留死 agent 强引用；get(id) 按用时现查。 ──
  const knownAgentRefs = new Set<WeakRef<Record<string, unknown>>>()
  const seenAgents = new WeakSet<Record<string, unknown>>()
  const agentRegistry = new FinalizationRegistry<WeakRef<Record<string, unknown>>>((ref) => {
    knownAgentRefs.delete(ref)
  })
  const noteAgent = (agent: Record<string, unknown>): void => {
    if (seenAgents.has(agent)) return
    seenAgents.add(agent)
    const ref = new WeakRef(agent)
    knownAgentRefs.add(ref)
    agentRegistry.register(agent, ref)
  }
  const liveKnownAgents = (): Record<string, unknown>[] => {
    const live: Record<string, unknown>[] = []
    for (const ref of knownAgentRefs) {
      const agent = ref.deref()
      if (agent === undefined) knownAgentRefs.delete(ref)
      else live.push(agent)
    }
    return live
  }
  let listSeeded = false
  const rawAgentsDir = (): { list: () => unknown; get: (id: unknown) => unknown } | undefined => {
    let raw: unknown
    try {
      raw = host.get('agents')
    } catch {
      return undefined
    }
    if (!isObject(raw) || typeof raw.list !== 'function' || typeof raw.get !== 'function') return undefined
    return raw as { list: () => unknown; get: (id: unknown) => unknown }
  }
  const seedAgentsList = (): boolean => {
    if (listSeeded) return true
    const svc = rawAgentsDir()
    if (svc === undefined) return false
    listSeeded = true
    let rows: unknown
    try {
      rows = svc.list()
    } catch (e) {
      warn('宿主 agents 目录读取失败（既有 agent 的可见集先按空处理；新 agent 仍由 agent/created 定值）：', e)
      return true
    }
    if (Array.isArray(rows)) {
      for (const row of rows) if (isObject(row)) noteAgent(row)
    }
    return true
  }
  seedAgentsList()
  const agentsFacade = {
    list: (): Record<string, unknown>[] => {
      seedAgentsList()
      return liveKnownAgents()
    },
    get: (id: unknown): object | undefined => {
      const svc = rawAgentsDir()
      if (svc === undefined) return undefined
      try {
        const agent = svc.get(id)
        return isObject(agent) ? agent : undefined
      } catch (e) {
        warn('宿主 agents 目录读取失败（会话对应的 agent 暂不可解析）：', e)
        return undefined
      }
    },
  }
  const readGet = (name: string): unknown => {
    if (name === 'agents') return seedAgentsList() ? agentsFacade : undefined
    return host.get(name)
  }
  const readHost: MountAgentToolsHost = {
    tools: host.tools,
    get: readGet,
    inject: (depsList, callback) => host.inject(depsList, callback),
    on: (event, listener) => host.on(event, listener),
    effect: (run, label) => host.effect(run, label),
  }
  const agentSurfaceHost: AgentSurfaceHost = {
    signal,
    tools: host.tools,
    get: readGet,
    // 投递面的 agent/created 由本模块唯一监听（否则会与暴露面各订一份）。
    on: () => () => undefined,
  }

  // ── 暴露面：唯一监听 session/event；agent/created 同样收口到本模块。 ──
  const trackEffect = (scope: MountAgentToolsHost, run: () => () => void, label?: string): void => {
    let done = false
    let off: (() => void) | null = null
    const tracked = (): void => {
      if (done) return
      done = true
      cleanups.delete(tracked)
      off?.()
      off = null
    }
    cleanups.add(tracked)
    scope.effect(() => {
      if (signal.aborted) return tracked
      off = run()
      return tracked
    }, label)
  }
  const reframe = (scope: MountAgentToolsHost): ExposureHost => ({
    get: (name) => scope.get(name),
    inject: (depsList, callback) =>
      scope.inject(depsList, (children) => {
        if (signal.aborted) return
        callback(reframe(children))
      }),
    on: (event, listener) => (event === 'agent/created' ? () => undefined : scope.on(event, listener)),
    effect: (run, label) => {
      trackEffect(scope, run, label)
    },
  })
  let surface: AgentToolSurface | null = null
  const pendingApply = new Set<Record<string, unknown>>()
  let dirtyBeforeSurface = false
  const applyAgent = (agent: Record<string, unknown>): void => {
    if (signal.aborted) return
    if (surface !== null) surface.reapply({ agent })
    else pendingApply.add(agent)
  }
  const onChange = (change: ExposureChange = {}): void => {
    if (signal.aborted) return
    if (surface !== null) {
      surface.reapply(change)
      return
    }
    if (isObject(change.agent)) pendingApply.add(change.agent)
    else dirtyBeforeSurface = true
  }
  const exposure: InstalledExposure = installExposure(reframe(readHost), () => agentToolsModeOf(config), warn, onChange)
  const gate = createAgentGate(config, (agent) => exposure.visible(agent))

  // ── 策略门：pre-execute 校验 / 拒绝 / 询问，guard 在审批后单调复核。 ──
  const offPreExecute = host.on('tools/pre-execute', (exec, next) =>
    gate.preExecute(exec as ToolExecution, next as () => Promise<PreToolDecision>),
  )
  const offGuard = host.tools.guard?.((exec) => gate.guard(exec)) ?? (() => undefined)

  const definitions = buildTools(service, (target) => gate.bind(target))

  // ── 唯一的 agent/created 观察：先水合会话日志，再给这一行定可见集（宿主 serial 会等待）。 ──
  const hydrateThenApply = async (agent: Record<string, unknown>): Promise<void> => {
    try {
      await exposure.hydrate?.(agent)
    } catch (error) {
      warn('agent 会话日志水合失败（这一行按未加载处理）：', error)
    }
    applyAgent(agent)
  }
  const offCreated = host.on('agent/created', (payload) => {
    const agent = isObject(payload) && isObject(payload.agent) ? payload.agent : undefined
    if (agent === undefined) return
    noteAgent(agent)
    if (exposure.hydrate === undefined) {
      applyAgent(agent)
      return
    }
    return hydrateThenApply(agent)
  })

  // ── 投递面：异步安装；卸载与安装赛跑时先收掉刚装好的那份，安装期间到达的新 agent / 变更一并补刷。 ──
  void installAgentToolSurface(
    agentSurfaceHost,
    definitions,
    { ...exposure, permitted: gate.permitted },
    deps.loadRegistry,
    warn,
  )
    .then((installed) => {
      if (signal.aborted) {
        installed.dispose()
        return
      }
      surface = installed
      const batch = [...pendingApply]
      pendingApply.clear()
      if (dirtyBeforeSurface) {
        dirtyBeforeSurface = false
        surface.reapply({})
      }
      for (const agent of batch) surface.reapply({ agent })
    })
    .catch((error: unknown) => {
      if (signal.aborted && error === signal.reason) return
      ;(deps.reportError ?? warn)('agent tool surface registration failed:', error)
    })

  return {
    onConfigChange(): void {
      if (!signal.aborted) exposure.sync()
    },
    dispose(): void {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      pendingApply.clear()
      offCreated()
      offPreExecute()
      offGuard()
      surface?.dispose()
      surface = null
      for (const cleanup of [...cleanups].reverse()) cleanup()
      cleanups.clear()
    },
  }
}
