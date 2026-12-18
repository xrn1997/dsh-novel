import type { AgentToolsMode } from '../config.js'
import type { ToolWhen } from './tools.js'

/**
 * 工具暴露档的实现面（`ADR-0144`）：内嵌 skill 的身份、skill 加载的打标、逐 step 判据与
 * skill 的在场同步。档位取值归 `config.ts`，注册形状归 `tools/tools.ts`，这里只回答
 * 「这一步给不给看」和「现在要不要挂 skill」。
 *
 * 为什么这样省：六个工具常驻时每个请求都带着它们的 schema；按需档把常驻成本压成 skill 目录里
 * 一行，模型决定要读书时才加载。规范依据是工具设计规范里的「minimal context + 发现要显式」；
 * 宿主同类工具走的是同一范式（skill 加载成功 → 给该 agent 打标 → `when` 放行 → 下一步可见）。
 */

/** 内嵌 skill 身份：名字、路由描述、正文与调用策略。正文只写「何时加载 + 顺序 + 口径」，
 *  不复述工具 schema（一条事实只说一次）。 */
export const NOVEL_TOOL_SKILL = {
  name: 'novel-reading',
  description: '小说阅读：搜书、目录、读正文、书架与书源管理；加载后出现 dshnovel_ 系列工具',
  whenToUse: '用户想找小说、看目录或读某一章、把书加进书架、整理书源时',
  invocation: { modelInvocable: true, userInvocable: true },
  source: 'runtime',
  content: [
    '# 小说阅读',
    '',
    '本 skill 加载后，获授权的 `dshnovel_` 工具从下一步起可用。请只使用实际可见且已获授权的操作。',
    '（用户直接在输入框打 `/novel-reading` 时，本步的工具表已经定好，工具从**下一条消息**起可用；让用户把要找的书/要读的章再发一句即可。模型自己调用 `skill` 加载时，同一轮就能用。）',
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

/** 宿主事件 / effect / 依赖注入三面的窄镜像：`tools/result` 与 `session/event` 的载荷形状由宿主钉死，
 *  这里按 unknown 收。`inject` 是 cordis 的公开插件生命周期：要求的服务出现时加载回调，
 *  服务卸装或换实例时卸载并在新服务上重跑。 */
export interface ExposureHost {
  get(name: string): unknown
  inject(deps: readonly string[], callback: (scope: ExposureHost) => void): unknown
  on(event: 'tools/result' | 'session/event', listener: (...args: unknown[]) => void): () => unknown
  effect(run: () => () => void, label?: string): void
}

export interface InstalledExposure {
  /** 对所有会话均关闭的工具直接撤销注册。 */
  permitted?(name: string): boolean
  /** 逐 step 判据：某一档是否放行，按当前活值档位与这一行的打标状态回答。 */
  readonly when: ToolWhen
  /** 判据本体（`when` 的 `{ agent }` 半边）：按档位与打标回答「这一行现在该不该看见工具」。
   *  新宿主的 `AgentToolRegistry.set(agent, names)` 与旧宿主的 `when` 共用这一份判据，
   *  两条投递路径不会各长一套可见性规则。 */
  visible(agent: unknown): boolean
  /** 档位热更后同步 skill 的在场（`on-demand` 且有挂载的 `skills` 服务才挂；其余档摘掉）。 */
  sync(): void
}

/** 可见性可能需要重算的一格：`agent` 是被打标的 agent；`session` 是用户直调 skill 时只拿得到的会话身份；
 *  都不给 = 全局重算（档位热更、skill 在场变化）。 */
export interface ExposureChange {
  agent?: unknown
  session?: unknown
}

/** 上一份 request header 已声明过 `dshnovel_` 工具 = 恢复 / fork 的会话仍应看见它们。
 *  native header 在 resume / fork 后保留已声明工具，兜底照抄宿主的 office 工具。 */
export function headerDeclaresNovelTools(agent: unknown): boolean {
  if (typeof agent !== 'object' || agent === null) return false
  const session = (agent as { session?: { requestHeader?: () => unknown } }).session
  const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  const tools = (header as { tools?: unknown } | null | undefined)?.tools
  if (!Array.isArray(tools)) return false
  return tools.some(
    (tool) =>
      typeof tool === 'object' &&
      tool !== null &&
      typeof (tool as { name?: unknown }).name === 'string' &&
      (tool as { name: string }).name.startsWith('dshnovel_'),
  )
}

/**
 * 装暴露面：打标监听常驻；skill 的在场由宿主公开的 `ctx.inject` 生命周期跟着 `skills` 服务走
 * （服务出现时挂、卸装 / 换实例时随子 fiber 卸载并重跑）；`sync` 只处理档位热更。
 * @param host - 组合根上下文（读可选服务、挂监听与依赖注入用）。
 * @param mode - 当前档位的读取口（活值：每次判据求值都重读）。
 * @param warn - 退化留痕的口子（缺服务 / 注册失败是配置与组合问题，不是正常路径）。
 * @param onChange - 可见性可能变了的通知口：打标 / 用户直调 / 档位热更 / skill 在场变化后各报一次，
 *   由投递面据此重算逐 agent 可见集（`ADR-0163`）；判据本身仍只有 `visible` 一份。
 */
export function installExposure(
  host: ExposureHost,
  mode: () => AgentToolsMode,
  warn: (...args: unknown[]) => void,
  onChange?: (change: ExposureChange) => void,
): InstalledExposure {
  const marked = new WeakSet<object>()
  /** 用户 `/novel-reading` 直调打的是**会话**（事件只给 session，拿不到 agent）：按会话记，判据再认 agent.session。 */
  const markedSessions = new WeakSet<object>()
  /** 当前由宿主 `inject` 挂着的 skills 服务；它出现 / 卸装 / 换实例由子 fiber 生命周期维护，
   *  这里不再自己发现服务或比较服务身份。 */
  let mounted: SkillsLike | null = null
  let skillDisposer: (() => void) | null = null
  /** 注册失败 = 没有加载入口：这一档不能按「按需」落，否则六个工具永远不可见。 */
  let degraded = false
  let missingSkillsWarned = false

  const skillsOf = (scope: ExposureHost): SkillsLike | undefined => {
    const service = scope.get('skills')
    return typeof service === 'object' && service !== null && typeof (service as SkillsLike).register === 'function'
      ? (service as SkillsLike)
      : undefined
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
      // 可见性是写时状态：通知必须落在档位与 skill 在场都定下来之后，新宿主的逐 agent
      // 集合才读到最终答案（先通知会让 `skillDisposer === null` 的退化分支把工具全放出来）。
      onChange?.({})
    }
  }

  // 可选的 skills 服务交给公开的 `ctx.inject` 生命周期：服务出现时挂 skill，卸装 / 换实例时整个
  // 子 fiber 卸载（注册随旧服务一起收掉），新服务出现后回调重跑、按当前活值档位重挂。这样既不需要
  // 自己发现服务，也不会出现「服务在、本实例的 skill 不在」这种不可达的按需档。
  host.inject(['skills'], (scope) => {
    const skills = skillsOf(scope)
    if (skills === undefined) return
    mounted = skills
    skillDisposer = null
    degraded = false
    sync()
    scope.effect(
      () => () => {
        // 正常路径下注册随子 fiber 一起收掉；这里再兜底调一次（effect disposer 幂等），
        // 免得某个没做上下文追踪的宿主把旧 skill 留在旧服务层里。
        disposeSkill()
        mounted = null
        // 按需档在 `mounted === null` 时退回常驻：可见性变了，逐 agent 集合必须跟着重算。
        onChange?.({})
      },
      'dsh-novel: skills mount',
    )
  })
  // 服务不在时 `inject` 的回调不会跑：这里留一次「按需档退化成常驻」的痕（服务出现后会自动挂上）。
  // 只查缺席、不在这里重注册——注册由 inject 回调 / 档位热更各管一次，避免同步注入时挂两遍。
  warnIfMissing()

  host.effect(
    () =>
      host.on('tools/result', (exec, result) => {
        const call = exec as { name?: unknown; agent?: unknown; arguments?: unknown }
        if (call.name !== 'skill') return
        if ((result as { isError?: unknown } | null | undefined)?.isError === true) return
        if (typeof call.agent !== 'object' || call.agent === null) return
        const args = call.arguments as { name?: unknown } | null | undefined
        if (args?.name !== NOVEL_TOOL_SKILL.name) return
        marked.add(call.agent)
        onChange?.({ agent: call.agent })
      }),
    'dsh-novel: tool exposure marking',
  )

  // 用户直调（`/novel-reading`）走的是 user/message 的 skill-invocation 源，不经过 `skill` 工具：
  // 不给这条路打标，用户手喊了 skill 却看不见工具。事件只给 session 身份，故按会话记住。
  host.effect(
    () =>
      host.on('session/event', (session, event) => {
        const e = event as { type?: unknown; data?: { source?: { kind?: unknown; name?: unknown } } }
        if (e.type !== 'user/message') return
        const source = e.data?.source
        if (source?.kind !== 'skill-invocation' || source.name !== NOVEL_TOOL_SKILL.name) return
        if (typeof session !== 'object' || session === null) return
        markedSessions.add(session)
        onChange?.({ session })
      }),
    'dsh-novel: skill user invocation marking',
  )

  /** 单一判据：档位与打标/header 兜底都只在这里读。`when` 与逐 agent 集合都从这里派生。 */
  const visible = (agent: unknown): boolean => {
    const current = mode()
    if (current === 'always') return true
    if (current === 'off') return false
    // 按需档没有加载入口（服务不在 / 注入未落地 / 注册失败）时退化为常驻：宁可多付 schema，也不留不可达的工具。
    if (degraded || mounted === null || skillDisposer === null) return true
    if (typeof agent !== 'object' || agent === null) return false
    const session = (agent as { session?: unknown }).session
    return (
      marked.has(agent) ||
      (typeof session === 'object' && session !== null && markedSessions.has(session)) ||
      headerDeclaresNovelTools(agent)
    )
  }

  return {
    sync,
    visible,
    when: ({ agent }) => visible(agent),
  }
}
