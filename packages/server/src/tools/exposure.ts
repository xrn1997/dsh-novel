import type { AgentToolsMode } from '../config.js'
import type { ToolWhen } from './tools.js'

/**
 * 工具暴露档的实现面（`ADR-0144`）：内嵌 skill 的身份、skill 加载状态的日志观察、逐 step 判据与
 * skill 的在场同步。档位取值归 `config.ts`，注册形状归 `tools/tools.ts`，这里只回答
 * 「这一步给不给看」和「现在要不要挂 skill」。
 *
 * 为什么这样省：六个工具常驻时每个请求都带着它们的 schema；按需档把常驻成本压成 skill 目录里
 * 一行，模型决定要读书时才加载。规范依据是工具设计规范里的「minimal context + 发现要显式」；
 * 宿主同类工具走的是同一范式（skill 加载成功 → 会话日志记下加载 → `when` 放行 → 下一步可见）。
 *
 * 加载状态以**会话日志**为唯一事实源：内存只缓存从日志算出 / 当场观察到的结果，重启或恢复会话时
 * 从日志重建（见 `hydrate`）。技能名与正文标记共同证明加载的是本插件注册的 runtime skill，
 * 而不是被项目同名 skill 遮住后的冒名条目。
 */

/** 内嵌 skill 的身份：名字带插件前缀、提供方标签与正文标记用于来源核验。 */
export const NOVEL_TOOL_SKILL_PROVIDER = 'dsh-novel'
/** 正文里的固定标记：会话日志只留渲染后的 `<skill_content>` 文本，靠它认出确实是本插件的技能。 */
export const NOVEL_TOOL_SKILL_MARKER = '<!-- dshnovel:runtime-skill:dshnovel-reading -->'
export const NOVEL_TOOL_SKILL = {
  name: 'dshnovel-reading',
  description: '小说阅读：搜书、目录、读正文、书架与书源管理；加载后出现 dshnovel_ 系列工具',
  whenToUse: '用户想找小说、看目录或读某一章、把书加进书架、整理书源时',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'runtime',
  provider: NOVEL_TOOL_SKILL_PROVIDER,
  content: [
    '# 小说阅读',
    '',
    NOVEL_TOOL_SKILL_MARKER,
    '本 skill 加载后，获授权的 `dshnovel_` 工具从下一步起可用。请只使用实际可见且已获授权的操作。',
    '（用户直接在输入框打 `/dshnovel-reading` 时，本步的工具表已经定好，工具从**下一条消息**起可用；让用户把要找的书/要读的章再发一句即可。模型自己调用 `skill` 加载时，同一轮就能用。）',
    '',
    '调用顺序：`dshnovel_search` 找书 → `dshnovel_toc` 取目录与 `chapterIndex` → `dshnovel_read` 读正文；' +
      '书架用 `dshnovel_shelf`，书源管理用 `dshnovel_source` / `dshnovel_import_source`。',
    '',
    '- 搜索只查用户标记为「AI 搜索」的已启用文本书源。`eligible: 0` = 没有候选源（还没标记 AI 源，或 `sourceIds` 收窄到空）：前者提示用户去书源管理勾选「AI」列，不要说「没找到」。',
    '- `books` 为空时先看 `searched` / `answered` / `filtered`：「没人答话」与「答话了但都不相关」是两件事，照实说。',
    '- 结果里的 `url` 是其他工具的 `bookKey`；调 `toc` / `read` 时连同该行的 `sourceId` 一起带上。',
    '- 本地 EPUB 同样只给文字：插图为 `[图片：替代文字]` 占位，不含图片本身。',
  ].join('\n'),
} as const

/** 宿主 skills 服务的窄镜像（`ADR-0020`）：只声明本仓用到的注册口。 */
interface SkillsLike {
  register(skill: typeof NOVEL_TOOL_SKILL): () => void
}

/** 宿主事件 / effect / 依赖注入三面的窄镜像：载荷形状由宿主钉死，这里按 unknown 收。 */
export interface ExposureHost {
  get(name: string): unknown
  inject(deps: readonly string[], callback: (scope: ExposureHost) => void): unknown
  on(event: 'session/event' | 'agent/created', listener: (...args: unknown[]) => unknown): () => unknown
  effect(run: () => () => void, label?: string): void
}

export interface InstalledExposure {
  /** 对所有会话均关闭的工具直接撤销注册。 */
  permitted?(name: string): boolean
  /** 逐 step 判据：某一档是否放行，按当前活值档位与这一行的日志状态回答。 */
  readonly when: ToolWhen
  /** 判据本体（`when` 的 `{ agent }` 半边）：按档位与会话日志回答「这一行现在该不该看见工具」。
   *  新宿主的 `AgentToolRegistry.set(agent, names)` 与旧宿主的 `when` 共用这一份判据。 */
  visible(agent: unknown): boolean
  /** 从会话日志恢复加载状态（可等待；供投递面在首次定值前调用）。 */
  hydrate?: (agent: unknown) => Promise<void>
  /** 档位热更后同步 skill 的在场（`on-demand` 且有挂载的 `skills` 服务才挂；其余档摘掉）。 */
  sync(): void
}

/** 可见性可能需要重算的一格：`agent` 是加载事件落日志的 agent；`session` 是用户直调 skill 时只拿得到的会话身份；
 *  都不给 = 全局重算（档位热更、skill 在场变化）。 */
export interface ExposureChange {
  agent?: unknown
  session?: unknown
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function sessionOf(agent: unknown): object | null {
  if (!isObject(agent)) return null
  const session = agent.session
  return isObject(session) ? session : null
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 会话日志里的 skill 结果与用户直调注入共用同一份渲染文本形状：名字、提供方与正文标记三者同时吻合才算本插件技能。 */
function isOurRenderedSkill(text: string): boolean {
  const instructions = text.indexOf('<skill_instructions>')
  if (instructions === -1) return false
  const meta = text.slice(0, instructions)
  return (
    meta.includes(`<skill_content name="${NOVEL_TOOL_SKILL.name}">`) &&
    meta.includes(`provider "${NOVEL_TOOL_SKILL_PROVIDER}"`) &&
    text.slice(instructions).includes(NOVEL_TOOL_SKILL_MARKER)
  )
}

function userSkillInvocationIsOurs(message: unknown): boolean {
  if (!isObject(message) || !isObject(message.source)) return false
  const source = message.source
  if (source.kind !== 'skill-invocation' || source.name !== NOVEL_TOOL_SKILL.name) return false
  return isOurRenderedSkill(contentText(message.content))
}

function skillCallName(data: unknown): string | null {
  if (!isObject(data) || data.name !== 'skill') return null
  let args: unknown = data.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return null
    }
  }
  if (!isObject(args) || typeof args.name !== 'string') return null
  return args.name
}

function resultCallId(message: unknown): string | null {
  if (!isObject(message)) return null
  if (typeof message.toolCallId === 'string') return message.toolCallId
  if (isObject(message.source) && typeof message.source.callId === 'string') return message.source.callId
  return null
}

/** PTC 的内嵌 `skill` 调用结算后落 `tool/ptc-dispatch`（参数是对象、结果自带内容），不是 `tool/call` + `tool/result`。 */
function ptcSkillDispatchIsOurs(data: unknown): boolean {
  if (!isObject(data) || data.isError === true) return false
  if (skillCallName(data) !== NOVEL_TOOL_SKILL.name) return false
  return isOurRenderedSkill(contentText(data.content))
}

interface SessionState {
  loaded: boolean
  /** 已完成一次全量日志扫描（未加载的结论也不重扫；后续由 session/event 增量更新）。 */
  scanned: boolean
  /** 已见 `tool/call` 但还没等到 `tool/result` 的本插件 skill 调用。 */
  pending: Map<string, true>
}

function observeSkillEvent(state: SessionState, event: unknown): boolean {
  if (!isObject(event) || typeof event.type !== 'string') return false
  const data = event.data
  if (event.type === 'user/message') {
    if (!userSkillInvocationIsOurs(data)) return false
    state.loaded = true
    return true
  }
  if (event.type === 'tool/call') {
    if (!isObject(data) || typeof data.callId !== 'string') return false
    if (skillCallName(data) === NOVEL_TOOL_SKILL.name) state.pending.set(data.callId, true)
    return false
  }
  if (event.type === 'tool/result') {
    if (!isObject(data) || !isObject(data.message)) return false
    const message = data.message
    const callId = resultCallId(message)
    if (callId === null || state.pending.get(callId) !== true) return false
    state.pending.delete(callId)
    if (message.isError === true || !isOurRenderedSkill(contentText(message.content))) return false
    state.loaded = true
    return true
  }
  if (event.type === 'tool/ptc-dispatch') {
    if (!ptcSkillDispatchIsOurs(data)) return false
    state.loaded = true
    return true
  }
  return false
}

function scanSessionEvents(events: readonly unknown[]): SessionState {
  const state: SessionState = { loaded: false, scanned: false, pending: new Map() }
  for (const event of events) {
    if (observeSkillEvent(state, event)) break
  }
  return state
}

interface SessionLike {
  readEvents?: () => Promise<readonly unknown[]>
  snapshotEvents?: () => readonly unknown[]
  eventAt?: (seq: number) => unknown
  seq?: unknown
}

async function readSessionEvents(session: object): Promise<readonly unknown[] | null> {
  const s = session as SessionLike
  try {
    if (typeof s.readEvents === 'function') return await s.readEvents()
    if (typeof s.snapshotEvents === 'function') return s.snapshotEvents()
    if (typeof s.eventAt === 'function' && typeof s.seq === 'number') {
      const events: unknown[] = []
      const end = Math.max(0, Math.floor(s.seq))
      for (let i = 0; i < end; i += 1) {
        const event = s.eventAt(i)
        if (event !== undefined) events.push(event)
      }
      return events
    }
  } catch {
    // 日志暂时读不出不等于「没加载」：缓存不写死失败，后续事件仍可把它更新为已加载。
    return null
  }
  return null
}

/**
 * 装暴露面：会话日志观察常驻；skill 的在场由宿主公开的 `ctx.inject` 生命周期跟着 `skills` 服务走
 * （服务出现时挂、卸装 / 换实例时随子 fiber 卸载并重跑）；`sync` 只处理档位热更。
 * @param host - 组合根上下文（读可选服务、挂监听与依赖注入用）。
 * @param mode - 当前档位的读取口（活值：每次判据求值都重读）。
 * @param warn - 退化留痕的口子（缺服务 / 注册失败是配置与组合问题，不是正常路径）。
 * @param onChange - 可见性可能变了的通知口：日志恢复到已加载 / 用户直调 / 档位热更 / skill 在场变化后各报一次，
 *   由投递面据此重算逐 agent 可见集（`ADR-0163`）；判据本身仍只有 `visible` 一份。
 */
export function installExposure(
  host: ExposureHost,
  mode: () => AgentToolsMode,
  warn: (...args: unknown[]) => void,
  onChange?: (change: ExposureChange) => void,
): InstalledExposure {
  const sessions = new WeakMap<object, SessionState>()
  const hydrating = new WeakMap<object, Promise<boolean>>()
  /** 当前由宿主 `inject` 挂着的 skills 服务；它出现 / 卸装 / 换实例由子 fiber 生命周期维护。 */
  let mounted: SkillsLike | null = null
  let skillDisposer: (() => void) | null = null
  /** 注册失败 = 没有加载入口：这一档不能按「按需」落，否则六个工具永远不可见。 */
  let degraded = false
  let missingSkillsWarned = false

  const stateOf = (session: object): SessionState => {
    let state = sessions.get(session)
    if (state === undefined) {
      state = { loaded: false, scanned: false, pending: new Map() }
      sessions.set(session, state)
    }
    return state
  }

  /** 只有按需档且技能正常挂载才需要读日志；关闭 / 常驻 / 退化常驻直接可见，不做日志扫描。 */
  const shouldHydrate = (): boolean => mode() === 'on-demand' && mounted !== null && skillDisposer !== null && !degraded

  /** 从会话日志重建加载状态；返回本次是否由未加载变成已加载。 */
  const hydrateSession = async (session: object): Promise<boolean> => {
    const state = stateOf(session)
    if (state.loaded || state.scanned) return false
    const running = hydrating.get(session)
    if (running !== undefined) return running
    const task = (async (): Promise<boolean> => {
      try {
        const events = await readSessionEvents(session)
        if (events === null) return false
        const scanned = scanSessionEvents(events)
        state.scanned = true
        if (scanned.loaded) {
          if (state.loaded) return false
          state.loaded = true
          return true
        }
        for (const callId of scanned.pending.keys()) {
          if (!state.pending.has(callId)) state.pending.set(callId, true)
        }
        return false
      } catch (error) {
        warn('读取会话日志恢复技能加载状态失败（按未加载处理）：', error)
        return false
      }
    })()
    hydrating.set(session, task)
    try {
      return await task
    } finally {
      hydrating.delete(session)
    }
  }

  const hydrate = async (agent: unknown): Promise<void> => {
    if (!shouldHydrate()) return
    const session = sessionOf(agent)
    if (session === null) return
    await hydrateSession(session)
  }

  // 插件晚于会话挂载（HMR / 热启用）或热切到按需档：把既有活 agent 的日志各扫一遍，完成后重算可见集。
  const hydrateExisting = (): void => {
    if (!shouldHydrate()) return
    let service: unknown
    try {
      service = host.get('agents')
    } catch {
      return
    }
    if (!isObject(service) || typeof service.list !== 'function') return
    let rows: unknown
    try {
      rows = (service.list as () => unknown).call(service)
    } catch {
      return
    }
    if (!Array.isArray(rows)) return
    for (const agent of rows) {
      if (!isObject(agent)) continue
      const session = sessionOf(agent)
      if (session === null || stateOf(session).loaded) continue
      void hydrateSession(session).then((changed) => {
        if (changed) onChange?.({ agent })
      })
    }
  }

  const isSkillsLike = (value: unknown): value is SkillsLike => isObject(value) && typeof value.register === 'function'

  const skillsOf = (scope: ExposureHost): SkillsLike | undefined => {
    const service = scope.get('skills')
    return isSkillsLike(service) ? service : undefined
  }

  const disposeSkill = (): void => {
    skillDisposer?.()
    skillDisposer = null
    degraded = false
  }

  /** 服务缺席只在第一次留痕（运行中卸装归 inject 的卸载；重挂成功后不再刷）。 */
  const warnIfMissing = (): void => {
    if (missingSkillsWarned || mode() !== 'on-demand' || host.get('skills') !== undefined) return
    missingSkillsWarned = true
    warn(
      'agentTools=on-demand 需要宿主的 skills 服务（本 profile 没挂）：已授权的 dshnovel_ 工具按常驻暴露，档位未生效。' +
        '要真正按需，请挂载 skills；要关掉，请把 AI 工具暴露设为「关闭」。',
    )
  }

  /** 按当前活值档位挂 / 摘内嵌 skill；服务在不在看 `inject` 的挂载状态，不逐 step 探服务。 */
  const sync = (): void => {
    const current = mode()
    try {
      if (current !== 'on-demand') {
        disposeSkill()
        return
      }
      if (mounted === null) {
        warnIfMissing()
        return
      }
      if (skillDisposer !== null) return
      try {
        skillDisposer = mounted.register(NOVEL_TOOL_SKILL)
        degraded = false
      } catch (e) {
        degraded = true
        warn('agentTools=on-demand 的 skill 注册失败：已授权的 dshnovel_ 工具按常驻暴露，档位未生效。', e)
      }
    } finally {
      if (shouldHydrate()) hydrateExisting()
      // 可见性是写时状态：通知必须落在档位与 skill 在场都定下来之后，新宿主的逐 agent
      // 集合才读到最终答案（先通知会让 `skillDisposer === null` 的退化分支把工具全放出来）。
      onChange?.({})
    }
  }

  // 可选的 skills 服务交给公开的 `ctx.inject` 生命周期：服务出现时挂 skill，卸装 / 换实例时整个
  // 子 fiber 卸载（注册随旧服务一起收掉），新服务出现后回调重跑、按当前活值档位重挂。
  host.inject(['skills'], (scope) => {
    const skills = skillsOf(scope)
    if (skills === undefined) return
    mounted = skills
    skillDisposer = null
    degraded = false
    sync()
    scope.effect(
      () => () => {
        // 正常路径下注册随子 fiber 一起收掉；这里再兜底调一次（effect disposer 幂等）。
        disposeSkill()
        mounted = null
        // 按需档在 `mounted === null` 时退回常驻：可见性变了，逐 agent 集合必须跟着重算。
        onChange?.({})
      },
      'dsh-novel: skills mount',
    )
  })
  // 服务不在时 `inject` 的回调不会跑：这里留一次「按需档退化成常驻」的痕（服务出现后会自动挂上）。
  warnIfMissing()

  // 会话日志是唯一事实源：用户 `/dshnovel-reading` 直调与 `skill` 工具调用都以日志事件为准；
  // 内存只做从日志算出 / 当场观察到的缓存。
  host.effect(
    () =>
      host.on('session/event', (session, event) => {
        if (!isObject(session)) return
        const state = stateOf(session)
        if (state.loaded) return
        if (observeSkillEvent(state, event)) onChange?.({ session })
      }),
    'dsh-novel: skill load observation',
  )

  // 恢复 / 热挂载的会话：新 agent 到场时先从日志重建；宿主 serial 会等待异步监听结束。
  host.effect(
    () =>
      host.on('agent/created', (payload) => {
        const agent = isObject(payload) ? payload.agent : undefined
        if (!isObject(agent) || !shouldHydrate()) return
        const session = sessionOf(agent)
        if (session === null || stateOf(session).loaded) return
        return hydrateSession(session).then((changed) => {
          if (changed) onChange?.({ agent })
        })
      }),
    'dsh-novel: skill load hydration',
  )

  /** 单一判据：档位、skill 在场退化与会话日志加载状态都只在这里读。 */
  const visible = (agent: unknown): boolean => {
    const current = mode()
    if (current === 'always') return true
    if (current === 'off') return false
    // 按需档没有加载入口（服务不在 / 注入未落地 / 注册失败）时退化为常驻：宁可多付 schema，也不留不可达的工具。
    if (degraded || mounted === null || skillDisposer === null) return true
    const session = sessionOf(agent)
    if (session === null) return false
    return stateOf(session).loaded
  }

  return {
    sync,
    visible,
    hydrate,
    when: ({ agent }) => visible(agent),
  }
}
