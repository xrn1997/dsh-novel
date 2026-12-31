import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ResolvedConfig } from '../config.js'
import { installAgentToolSurface } from './agent-surface.js'
import type { AgentToolRegistryCtor, AgentToolSurface } from './agent-surface.js'
import { createExposure, NOVEL_TOOL_SKILL } from './exposure.js'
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

interface SkillsLike {
  register(skill: typeof NOVEL_TOOL_SKILL): () => void
}

/**
 * 挂载 agent 工具面：**唯一**的宿主缝主人——`agent/created` / `session/event` 观察、一次
 * `agents.list()` 弱引用目录、可选的 `skills` 子 fiber 生命周期、策略门与两代投递面的接线都收口在
 * 这里，对外只交 `{ onConfigChange, dispose }`。暴露判据（`exposure`）与投递面（`agent-surface`）
 * 是纯内部模块，不再各自监听宿主事件或扫描 agent 目录。
 */
export function mountAgentTools(deps: MountAgentToolsDeps): MountedAgentTools {
  const { host, service, config, warn } = deps
  const cleanups = new Set<() => void>()
  const lifetime = new AbortController()
  const signal = deps.signal === undefined ? lifetime.signal : AbortSignal.any([deps.signal, lifetime.signal])
  const aborted = (): boolean => signal.aborted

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

  // ── 投递面的状态与重算：新宿主逐格写可见集，全局变化由这里同步权限并逐格复刷。 ──
  let surface: AgentToolSurface | null = null
  const applyAgent = (agent: Record<string, unknown>): void => {
    if (signal.aborted) return
    // 安装期间的会话也由同一份弱引用目录补刷。安装失败时不会残留另一份强引用。
    noteAgent(agent)
    surface?.applyAgent(agent)
  }
  const refreshAll = (): void => {
    if (signal.aborted || surface === null) return
    surface.syncPermitted()
    for (const agent of agentsFacade.list()) surface.applyAgent(agent)
  }
  const resolveSessionAgent = (session: unknown): Record<string, unknown> | undefined => {
    if (!isObject(session)) return undefined
    const agent = agentsFacade.get(session.id)
    return isObject(agent) ? agent : undefined
  }

  // ── 暴露面与 skill 在场：技能挂 / 摘跟着 `skills` 子 fiber 生命周期，档位热更只换活值读数。 ──
  const mode = () => agentToolsModeOf(config)
  let skills: SkillsLike | null = null
  let skillDisposer: (() => void) | null = null
  let skillDegraded = false
  let missingSkillsWarned = false
  const isSkillsLike = (value: unknown): value is SkillsLike => isObject(value) && typeof value.register === 'function'
  const skillsOf = (scope: MountAgentToolsHost): SkillsLike | undefined => {
    const service = scope.get('skills')
    return isSkillsLike(service) ? service : undefined
  }
  const disposeSkill = (): void => {
    skillDisposer?.()
    skillDisposer = null
    skillDegraded = false
  }
  const warnIfMissing = (): void => {
    if (missingSkillsWarned || mode() !== 'on-demand' || host.get('skills') !== undefined) return
    missingSkillsWarned = true
    warn(
      'agentTools=on-demand 需要宿主的 skills 服务（本 profile 没挂）：已授权的 dshnovel_ 工具按常驻暴露，档位未生效。' +
        '要真正按需，请挂载 skills；要关掉，请把 AI 工具暴露设为「关闭」。',
    )
  }
  const skillActive = (): boolean => skills !== null && skillDisposer !== null && !skillDegraded
  const exposure = createExposure({ mode, skillActive, warn })
  const hydrateAgent = async (agent: Record<string, unknown>): Promise<boolean> => {
    try {
      return await exposure.hydrate(agent)
    } catch (error) {
      warn('agent 会话日志水合失败（这一行按未加载处理）：', error)
      return false
    }
  }
  const hydrateExistingAgents = (): void => {
    if (surface === null || !exposure.shouldHydrate()) return
    for (const agent of agentsFacade.list()) {
      void hydrateAgent(agent).then((changed) => {
        if (changed) applyAgent(agent)
      })
    }
  }
  /** 按当前活值档位挂 / 摘内嵌 skill；服务在不在看 `inject` 的挂载状态，不逐 step 探服务。 */
  const syncSkills = (): void => {
    const current = mode()
    try {
      if (current !== 'on-demand') {
        disposeSkill()
      } else if (skills === null) {
        warnIfMissing()
      } else if (skillDisposer === null) {
        try {
          skillDisposer = skills.register(NOVEL_TOOL_SKILL)
          skillDegraded = false
        } catch (e) {
          skillDegraded = true
          warn('agentTools=on-demand 的 skill 注册失败：已授权的 dshnovel_ 工具按常驻暴露，档位未生效。', e)
        }
      }
    } finally {
      hydrateExistingAgents()
      // 可见性是写时状态：通知必须落在档位与 skill 在场都定下来之后，新宿主的逐 agent
      // 集合才读到最终答案（先通知会让 `skillDisposer === null` 的退化分支把工具全放出来）。
      refreshAll()
    }
  }

  host.inject(['skills'], (scope) => {
    if (signal.aborted) return
    const available = skillsOf(scope)
    if (available === undefined) return
    skills = available
    skillDisposer = null
    skillDegraded = false
    syncSkills()
    trackEffect(
      scope,
      () => () => {
        // 正常路径下注册随子 fiber 一起收掉；这里再兜底调一次（effect disposer 幂等）。
        disposeSkill()
        skills = null
        // 按需档在 `skills === null` 时退回常驻：可见性变了，逐 agent 集合必须跟着重算。
        refreshAll()
      },
      'dsh-novel: skills mount',
    )
  })
  // 服务不在时 `inject` 的回调不会跑：这里留一次「按需档退化成常驻」的痕（服务出现后会自动挂上）。
  warnIfMissing()

  // 会话日志是唯一事实源：用户 `/dshnovel-reading` 直调与 `skill` 工具调用都以日志事件为准；
  // 内存只做从日志算出 / 当场观察到的缓存。
  trackEffect(
    host,
    () =>
      host.on('session/event', (session, event) => {
        if (!exposure.observeSessionEvent(session, event)) return
        const agent = resolveSessionAgent(session)
        if (agent !== undefined) applyAgent(agent)
      }),
    'dsh-novel: skill load observation',
  )

  // ── 策略门：pre-execute 校验 / 拒绝 / 询问，guard 在审批后单调复核。 ──
  const gate = createAgentGate(config, (agent) => exposure.visible(agent))
  const offPreExecute = host.on('tools/pre-execute', (exec, next) =>
    gate.preExecute(exec as ToolExecution, next as () => Promise<PreToolDecision>),
  )
  const offGuard = host.tools.guard?.((exec) => gate.guard(exec)) ?? (() => undefined)

  const definitions = buildTools(service, (target) => gate.bind(target))

  // ── 唯一的 agent/created 观察：先水合会话日志，再给这一行定可见集（宿主 serial 会等待）。 ──
  const hydrateThenApply = async (agent: Record<string, unknown>): Promise<void> => {
    await hydrateAgent(agent)
    applyAgent(agent)
  }
  const offCreated = host.on('agent/created', (payload) => {
    const agent = isObject(payload) && isObject(payload.agent) ? payload.agent : undefined
    if (agent === undefined) return
    noteAgent(agent)
    return hydrateThenApply(agent)
  })

  // ── 投递面：异步安装；卸载与安装赛跑时先收掉刚装好的那份，安装期间到达的 agent 一并补刷。 ──
  void installAgentToolSurface({
    tools: host.tools,
    definitions,
    visible: (agent) => exposure.visible(agent),
    permitted: gate.permitted,
    signal,
    ...(deps.loadRegistry === undefined ? {} : { load: deps.loadRegistry }),
    warn,
  })
    .then((installed) => {
      if (aborted()) {
        installed.dispose()
        return
      }
      // 立即接管注册与撤权。每个 agent 只等自己的日志，慢会话不阻塞其它行或卸载。
      surface = installed
      surface.syncPermitted()
      for (const agent of agentsFacade.list()) void hydrateThenApply(agent)
    })
    .catch((error: unknown) => {
      if (signal.aborted && error === signal.reason) return
      ;(deps.reportError ?? warn)('agent tool surface registration failed:', error)
    })

  return {
    onConfigChange(): void {
      if (!signal.aborted) syncSkills()
    },
    dispose(): void {
      if (lifetime.signal.aborted) return
      lifetime.abort()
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
