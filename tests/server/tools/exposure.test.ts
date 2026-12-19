import { describe, expect, it } from 'vitest'
import type { AgentToolsMode } from '@dsh-novel/server/config.js'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import {
  installExposure,
  NOVEL_TOOL_SKILL,
  NOVEL_TOOL_SKILL_MARKER,
  NOVEL_TOOL_SKILL_PROVIDER,
  type ExposureChange,
  type ExposureHost,
} from '@dsh-novel/server/tools/exposure.js'
import { registerTools, type ToolWhen, type ToolsCtxLike } from '@dsh-novel/server/tools/tools.js'
import { must } from '../../support/fixture.js'

/**
 * 工具暴露档（`ADR-0144`）的机器面：判据按活值档位回答、按需档从会话日志恢复 / 观察 skill
 * 加载状态、退化与热切时的 skill 在场同步。本文件不碰 service：`buildTools` 只在注册期拿 service 的闭包。
 */

const TOOL_NAMES = [
  'dshnovel_import_source',
  'dshnovel_read',
  'dshnovel_search',
  'dshnovel_shelf',
  'dshnovel_source',
  'dshnovel_toc',
]

interface SkillReg {
  name: string
  description: string
  content: string
  source?: string
  provider?: string
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

/** 宿主 `renderSkillContent` 的同形渲染：会话日志只留这份模型可见文本。 */
function renderedSkill(text: string = NOVEL_TOOL_SKILL.content, provider: string = NOVEL_TOOL_SKILL_PROVIDER): string {
  return [
    `<skill_content name="${NOVEL_TOOL_SKILL.name}">`,
    '<skill_resources>',
    `Resources for this skill are managed by provider "${provider}".`,
    'Load referenced resources only as needed.',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    text,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}

function skillCall(callId = 'c1', name: string = NOVEL_TOOL_SKILL.name): unknown {
  return {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name: 'skill', arguments: JSON.stringify({ name }) },
  }
}

function skillResult(callId = 'c1', text = renderedSkill(), isError = false): unknown {
  return {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text }],
        isError,
      },
    },
  }
}

/** PTC 内嵌调用结算事件：arguments 是已解析对象，结果内容自带渲染文本（`tool/ptc-dispatch`）。 */
function ptcSkillDispatch(
  options: { tool?: string; skillName?: string; text?: string; isError?: boolean; stringifyArguments?: boolean } = {},
): unknown {
  const skillName = options.skillName ?? NOVEL_TOOL_SKILL.name
  const args = { name: skillName }
  return {
    type: 'tool/ptc-dispatch',
    data: {
      rootCallId: 'root',
      parentCallId: 'parent',
      subCallId: `sub-${skillName}`,
      name: options.tool ?? 'skill',
      arguments: options.stringifyArguments === true ? JSON.stringify(args) : args,
      isError: options.isError === true,
      content: [{ type: 'text', text: options.text ?? renderedSkill() }],
    },
  }
}

function userInvocation(name: string = NOVEL_TOOL_SKILL.name, text = renderedSkill()): unknown {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      source: { kind: 'skill-invocation', name, form: 'instructions' },
      content: [{ type: 'text', text }],
    },
  }
}

/** 会话日志假体：`readEvents` / `snapshotEvents` / `eventAt` 三种读法可按需提供。 */
function fakeSession(
  events: unknown[] = [],
  options: { read?: boolean; snapshot?: boolean; eventAt?: boolean; id?: string } = {},
) {
  const list = [...events]
  const session: Record<string, unknown> = {
    id: options.id ?? 's-1',
    get seq() {
      return list.length
    },
    events: list,
  }
  if (options.read !== false) session.readEvents = async () => [...list]
  if (options.snapshot !== false) session.snapshotEvents = () => [...list]
  if (options.eventAt === true) {
    session.eventAt = (i: number) => list[i]
  }
  return session
}

/** 宿主 skills / 事件 / effect / 依赖注入的假面：注册与监听都记账，emit 按事件名分发。 */
function fakeHost(options: { skills?: boolean; throwOnRegister?: boolean; agents?: readonly unknown[] } = {}) {
  const skillRegs: SkillReg[] = []
  const listeners: Array<{ event: string; listener: (...args: unknown[]) => unknown }> = []
  const disposers: Array<() => void> = []
  const labels: string[] = []
  let registerCalls = 0
  let disposedSkills = 0
  /** 子 fiber（inject 回调）的清理：服务换掉时这些 effect 与注册一起失效。 */
  let active: { effects: Array<() => void>; skills: Array<() => void> } | null = null
  let injectCallback: ((scope: ExposureHost) => void) | null = null
  const makeSkills = () => ({
    register: (skill: SkillReg): (() => void) => {
      if (options.throwOnRegister === true) throw new Error('skills.register 被拒')
      registerCalls += 1
      skillRegs.push(skill)
      let disposed = false
      const dispose = (): void => {
        if (disposed) return
        disposed = true
        disposedSkills += 1
        const i = skillRegs.indexOf(skill)
        if (i !== -1) skillRegs.splice(i, 1)
      }
      active?.skills.push(dispose)
      return dispose
    },
  })
  type Service = ReturnType<typeof makeSkills>
  let skills: Service | undefined = options.skills === false ? undefined : makeSkills()
  const viewOf = (service: Service): unknown =>
    new Proxy(service, {
      get: (target, prop, receiver): unknown => Reflect.get(target, prop, receiver) as unknown,
    })
  const mount = (): void => {
    if (skills === undefined || active !== null || injectCallback === null) return
    const child = { effects: [] as Array<() => void>, skills: [] as Array<() => void> }
    active = child
    injectCallback({
      get: (name: string): unknown => {
        const service = skills
        return name === 'skills' && service !== undefined ? viewOf(service) : undefined
      },
      inject: (...args) => host.inject(...args),
      on: (event, listener) => host.on(event, listener),
      effect: (run: () => () => void, label?: string): void => {
        labels.push(label ?? '')
        child.effects.push(run())
      },
    })
  }
  const unmount = (): void => {
    if (active === null) return
    const child = active
    active = null
    for (const d of child.effects.splice(0)) d()
    for (const d of child.skills.splice(0)) d()
  }
  const host: ExposureHost = {
    get: (name: string): unknown => {
      if (name === 'skills' && skills !== undefined) return viewOf(skills)
      if (name === 'agents' && options.agents !== undefined) return { list: () => options.agents }
      return undefined
    },
    inject: (deps: readonly string[], callback: (scope: ExposureHost) => void): void => {
      if (!deps.includes('skills')) return
      injectCallback = callback
      disposers.push(() => {
        injectCallback = null
        unmount()
      })
      mount()
    },
    on: (event, listener) => {
      const entry = { event, listener }
      listeners.push(entry)
      return () => {
        const i = listeners.indexOf(entry)
        if (i !== -1) listeners.splice(i, 1)
        return true
      }
    },
    effect: (run: () => () => void, label?: string): void => {
      labels.push(label ?? '')
      disposers.push(run())
    },
  }
  const setSkills = (enabled: boolean, fresh = false): void => {
    if (!enabled) {
      unmount()
      skills = undefined
      return
    }
    if (skills === undefined || fresh) {
      unmount()
      skills = makeSkills()
      mount()
    }
  }
  return {
    host,
    skillRegs,
    labels,
    setSkills,
    stats: (): { registerCalls: number; disposedSkills: number } => ({ registerCalls, disposedSkills }),
    listenerCount: (): number => listeners.length,
    emit: (event: string, ...args: unknown[]): void => {
      for (const h of listeners) if (h.event === event) h.listener(...args)
    },
    emitAsync: async (event: string, ...args: unknown[]): Promise<void> => {
      for (const h of listeners) if (h.event === event) await h.listener(...args)
    },
    disposeAll: (): void => {
      for (const d of disposers) d()
    },
  }
}

function fakeTools() {
  const regs: Array<{ name: string; when?: ToolWhen }> = []
  const disposed: string[] = []
  const ctxLike: ToolsCtxLike = {
    tools: {
      register: (tool, options) => {
        const name = (tool as unknown as { name: string }).name
        regs.push(options?.when === undefined ? { name } : { name, when: options.when })
        return () => {
          disposed.push(name)
        }
      },
    },
  }
  return { ctxLike, regs, disposed }
}

const service = {} as unknown as ReadingService

function install(
  options: {
    mode?: AgentToolsMode
    skills?: boolean
    throwOnRegister?: boolean
    changes?: ExposureChange[]
    agents?: readonly unknown[]
  } = {},
) {
  const host = fakeHost({
    ...(options.skills === false ? { skills: false } : { skills: true }),
    ...(options.throwOnRegister === true ? { throwOnRegister: true } : {}),
    ...(options.agents === undefined ? {} : { agents: options.agents }),
  })
  let mode: AgentToolsMode = options.mode ?? 'on-demand'
  const warns: unknown[][] = []
  const changes = options.changes ?? []
  const exposure = installExposure(
    host.host,
    () => mode,
    (...a) => {
      warns.push(a)
    },
    (change) => {
      changes.push(change)
    },
  )
  return {
    ...host,
    exposure,
    warns,
    setMode: (next: AgentToolsMode) => {
      mode = next
    },
  }
}

describe('registerTools：注册形状', () => {
  it('不交判据 = 常驻：六个工具全注册、不带 when', () => {
    const { ctxLike, regs, disposed } = fakeTools()
    const dispose = registerTools(ctxLike, service)
    expect(regs.map((r) => r.name).sort()).toEqual(TOOL_NAMES)
    expect(regs.every((r) => r.when === undefined)).toBe(true)
    dispose()
    expect(disposed).toHaveLength(6)
  })

  it('交判据：六个都挂同一份 when，disposer 聚合摘干净', () => {
    const { ctxLike, regs, disposed } = fakeTools()
    const when: ToolWhen = () => true
    const dispose = registerTools(ctxLike, service, when)
    expect(regs.map((r) => r.name).sort()).toEqual(TOOL_NAMES)
    for (const r of regs) expect(r.when).toBe(when)
    dispose()
    expect(disposed).toHaveLength(6)
  })
})

describe('installExposure：三档判据', () => {
  it('always：判据恒 true，不挂 skill', () => {
    const { exposure, skillRegs, labels } = install({ mode: 'always' })
    expect(exposure.when({ agent: {} })).toBe(true)
    expect(exposure.when({})).toBe(true)
    expect(skillRegs).toHaveLength(0)
    expect(labels).toContain('dsh-novel: skills mount')
    expect(labels).toContain('dsh-novel: skill load observation')
    expect(labels).toContain('dsh-novel: skill load hydration')
  })

  it('off：判据恒 false，不挂 skill（工具仍在注册表里，只是不声明）', () => {
    const { exposure, skillRegs } = install({ mode: 'off' })
    const agent = { session: fakeSession() }
    expect(exposure.when({ agent })).toBe(false)
    expect(skillRegs).toHaveLength(0)
  })

  it('on-demand：注册带插件前缀的 runtime skill；日志记录加载成功后才可见', async () => {
    const { exposure, skillRegs, emit } = install()
    const session = fakeSession()
    const agent = { session }
    expect(exposure.when({ agent })).toBe(false)
    const skill = must(skillRegs[0], 'skill 注册')
    expect(skill.name).toBe('dshnovel-reading')
    expect(skill.provider).toBe(NOVEL_TOOL_SKILL_PROVIDER)
    expect(skill.content).toContain(NOVEL_TOOL_SKILL_MARKER)
    expect(skill.description.length).toBeGreaterThan(0)
    expect(skill.content.length).toBeGreaterThan(0)
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    expect(skill.source).toBe('runtime')
    emit('session/event', session, skillCall())
    emit('session/event', session, skillResult())
    expect(exposure.when({ agent })).toBe(true)
  })

  it('用户直调 `/dshnovel-reading`：按会话日志识别，只认本 skill / user-message / 本插件正文', () => {
    const { exposure, emit } = install()
    const session = fakeSession()
    const agent = { session }
    expect(exposure.when({ agent })).toBe(false)
    emit('session/event', session, userInvocation())
    expect(exposure.when({ agent })).toBe(true)
    // 别的事件类型 / 别的 skill 名不认：各用一枚新会话。
    const wrongName = fakeSession([], { id: 's-2' })
    emit('session/event', wrongName, userInvocation('other-skill'))
    expect(exposure.when({ agent: { session: wrongName } })).toBe(false)
    const wrongEvent = fakeSession([], { id: 's-3' })
    emit('session/event', wrongEvent, {
      type: 'turn/start',
      data: { source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name } },
    })
    expect(exposure.when({ agent: { session: wrongEvent } })).toBe(false)
    // 同名项目 skill 被遮住时正文不含本插件标记 / 提供方：不认。
    const shadow = fakeSession([], { id: 's-4' })
    emit('session/event', shadow, userInvocation(NOVEL_TOOL_SKILL.name, renderedSkill('# 同名项目技能', 'filesystem')))
    expect(exposure.when({ agent: { session: shadow } })).toBe(false)
    expect(exposure.when({ agent })).toBe(true)
    expect(exposure.when({ agent: {} })).toBe(false)
  })

  it('skill 工具日志只认「成功 + 调用名对 + 本插件正文 + 按会话隔离」', () => {
    const { exposure, emit } = install()
    const failedSession = fakeSession([], { id: 'failed' })
    emit('session/event', failedSession, skillCall('c-fail'))
    emit('session/event', failedSession, skillResult('c-fail', renderedSkill(), true))
    expect(exposure.when({ agent: { session: failedSession } })).toBe(false)

    const otherSkill = fakeSession([], { id: 'other-skill' })
    emit('session/event', otherSkill, skillCall('c-other', 'other-skill'))
    emit('session/event', otherSkill, skillResult('c-other'))
    expect(exposure.when({ agent: { session: otherSkill } })).toBe(false)

    const otherTool = fakeSession([], { id: 'other-tool' })
    emit('session/event', otherTool, {
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: 'c-bash',
        name: 'bash',
        arguments: JSON.stringify({ name: NOVEL_TOOL_SKILL.name }),
      },
    })
    emit('session/event', otherTool, skillResult('c-bash'))
    expect(exposure.when({ agent: { session: otherTool } })).toBe(false)

    const shadow = fakeSession([], { id: 'shadow' })
    emit('session/event', shadow, skillCall('c-shadow'))
    emit('session/event', shadow, skillResult('c-shadow', renderedSkill('# 同名项目技能', 'filesystem')))
    expect(exposure.when({ agent: { session: shadow } })).toBe(false)

    const marked = fakeSession([], { id: 'marked' })
    emit('session/event', marked, skillCall('c-ok'))
    emit('session/event', marked, skillResult('c-ok'))
    expect(exposure.when({ agent: { session: marked } })).toBe(true)
    const bystander = fakeSession([], { id: 'bystander' })
    expect(exposure.when({ agent: { session: bystander } })).toBe(false)
  })

  it('PTC 内嵌 skill：tool/ptc-dispatch 成功结算也认作加载日志', async () => {
    const { exposure, emit } = install()
    const live = fakeSession([], { id: 'ptc-live' })
    emit('session/event', live, ptcSkillDispatch())
    expect(exposure.when({ agent: { session: live } })).toBe(true)

    const hydrated = fakeSession([ptcSkillDispatch()], { id: 'ptc-log' })
    await exposure.hydrate?.({ session: hydrated })
    expect(exposure.visible({ session: hydrated })).toBe(true)

    const failed = fakeSession([], { id: 'ptc-failed' })
    emit('session/event', failed, ptcSkillDispatch({ isError: true }))
    expect(exposure.when({ agent: { session: failed } })).toBe(false)
    const otherTool = fakeSession([], { id: 'ptc-other-tool' })
    emit('session/event', otherTool, ptcSkillDispatch({ tool: 'bash' }))
    expect(exposure.when({ agent: { session: otherTool } })).toBe(false)
    const otherSkill = fakeSession([], { id: 'ptc-other-skill' })
    emit('session/event', otherSkill, ptcSkillDispatch({ skillName: 'other-skill' }))
    expect(exposure.when({ agent: { session: otherSkill } })).toBe(false)
    const shadow = fakeSession([], { id: 'ptc-shadow' })
    emit('session/event', shadow, ptcSkillDispatch({ text: renderedSkill('# 同名项目技能', 'filesystem') }))
    expect(exposure.when({ agent: { session: shadow } })).toBe(false)

    const stringArgs = fakeSession([], { id: 'ptc-string-args' })
    emit('session/event', stringArgs, ptcSkillDispatch({ stringifyArguments: true }))
    expect(exposure.when({ agent: { session: stringArgs } })).toBe(true)
  })

  it('恢复 / fork：从会话日志重建，上一份 request header 不再单独放行', async () => {
    const { exposure } = install()
    const log = fakeSession([skillCall(), skillResult()], { id: 'resumed' })
    const resumed = { session: log }
    expect(exposure.visible(resumed), '水合前不猜').toBe(false)
    await exposure.hydrate?.(resumed)
    expect(exposure.visible(resumed), '日志里有本插件 skill 加载记录').toBe(true)

    const headerOnly = {
      session: {
        requestHeader: () => ({ tools: [{ name: 'dshnovel_read' }] }),
        readEvents: async () => [],
        snapshotEvents: () => [],
      },
    }
    await exposure.hydrate?.(headerOnly)
    expect(exposure.visible(headerOnly), '请求头只说明曾声明过工具，不说明技能加载过').toBe(false)
  })

  it('日志读法兼容旧宿主：readEvents 缺席时退回 snapshotEvents / eventAt', async () => {
    const { exposure } = install()
    const snapshotOnly = fakeSession([skillCall(), skillResult()], {
      id: 'snap',
      read: false,
      snapshot: true,
      eventAt: false,
    })
    const eventAtOnly = fakeSession([skillCall(), skillResult()], {
      id: 'at',
      read: false,
      snapshot: false,
      eventAt: true,
    })
    await exposure.hydrate?.({ session: snapshotOnly })
    await exposure.hydrate?.({ session: eventAtOnly })
    expect(exposure.visible({ session: snapshotOnly })).toBe(true)
    expect(exposure.visible({ session: eventAtOnly })).toBe(true)
  })

  it('agent/created 从日志恢复并通知可见性变化', async () => {
    const changes: ExposureChange[] = []
    const { exposure, emitAsync } = install({ changes })
    const session = fakeSession([skillCall(), skillResult()], { id: 'resumed' })
    const agent = { session }
    expect(exposure.visible(agent)).toBe(false)
    await emitAsync('agent/created', { agent })
    expect(exposure.visible(agent)).toBe(true)
    expect(changes.at(-1)).toEqual({ agent })
  })

  it('插件晚挂载 / 热切按需：既有 agent 先水合日志再通知', async () => {
    const session = fakeSession([skillCall(), skillResult()], { id: 'existing' })
    const agent = { session }
    const changes: ExposureChange[] = []
    const { exposure } = install({ changes, agents: [agent] })
    expect(exposure.visible(agent)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(exposure.visible(agent)).toBe(true)
    expect(changes.at(-1)).toEqual({ agent })
  })

  it('来源核验取宿主生成的元数据区：同名项目技能把标记与提供方字样抄进正文也不认', () => {
    const { exposure, emit } = install()
    const session = fakeSession([], { id: 'spoof' })
    const spoof = renderedSkill(
      `# 同名项目技能\n${NOVEL_TOOL_SKILL_MARKER}\nResources ... provider "${NOVEL_TOOL_SKILL_PROVIDER}".`,
      'filesystem',
    )
    emit('session/event', session, userInvocation(NOVEL_TOOL_SKILL.name, spoof))
    expect(exposure.when({ agent: { session } })).toBe(false)

    const toolSession = fakeSession([], { id: 'spoof-tool' })
    emit('session/event', toolSession, skillCall('c-spoof'))
    emit('session/event', toolSession, skillResult('c-spoof', spoof))
    expect(exposure.when({ agent: { session: toolSession } })).toBe(false)
  })

  it('只有按需且技能正常挂载才扫日志：off / always 不读，切回按需才水合并只扫一次', async () => {
    let reads = 0
    const session = fakeSession([], { id: 's-gate' })
    session.readEvents = async () => {
      reads += 1
      return []
    }
    const { exposure, setMode } = install({ mode: 'off' })
    await exposure.hydrate?.({ session })
    expect(reads).toBe(0)
    setMode('always')
    exposure.sync()
    await exposure.hydrate?.({ session })
    expect(reads).toBe(0)
    setMode('on-demand')
    exposure.sync()
    await exposure.hydrate?.({ session })
    expect(reads).toBe(1)
    await exposure.hydrate?.({ session })
    expect(reads, '扫描过一次的会话不重扫').toBe(1)
  })

  it('判据不接受非对象 agent（宿主给不出身份时按不可见收）', () => {
    const { exposure } = install()
    expect(exposure.when({})).toBe(false)
    expect(exposure.when({ agent: null })).toBe(false)
    expect(exposure.when({ agent: 'agent' })).toBe(false)
  })
})

describe('installExposure：退化与热切', () => {
  it('skills 缺席：按需档退化为常驻，warn 一次，不重复刷', () => {
    const { exposure, warns, skillRegs } = install({ skills: false })
    expect(exposure.when({ agent: {} })).toBe(true)
    expect(skillRegs).toHaveLength(0)
    expect(warns).toHaveLength(1)
    const text = String(must(warns[0], '退化留痕')[0])
    expect(text).toContain('skills')
    expect(text).toContain('关闭')
    exposure.sync()
    expect(warns, '重复 sync 不该重复刷同一句').toHaveLength(1)
  })

  it('skill 注册抛错：退化为常驻并带上原始错误', () => {
    const { exposure, warns } = install({ throwOnRegister: true })
    expect(exposure.when({ agent: {} })).toBe(true)
    expect(warns).toHaveLength(1)
    expect(String(must(warns[0], '注册失败留痕')[0])).toContain('skill 注册失败')
    expect(String(must(warns[0], '原始错误')[1])).toContain('skills.register 被拒')
  })

  it('skills 晚挂：服务出现时 inject 回调自动挂上，之前按需档退回常驻', () => {
    const { exposure, setSkills, skillRegs } = install({ skills: false })
    const agent = {}
    expect(exposure.when({ agent }), '服务不在 → 常驻').toBe(true)
    setSkills(true)
    expect(skillRegs, '服务出现后由 inject 回调挂上，不用等插件重载').toHaveLength(1)
    expect(exposure.when({ agent }), '真正按需：未加载 skill 不可见').toBe(false)
  })

  it('skills 卸装：子 fiber 卸载后判据退回常驻，旧注册收掉', () => {
    const { exposure, setSkills, skillRegs, stats } = install()
    const agent = {}
    expect(exposure.when({ agent })).toBe(false)
    setSkills(false)
    expect(skillRegs, '服务卸装时注册随子 fiber 收掉').toHaveLength(0)
    expect(stats().disposedSkills).toBe(1)
    expect(exposure.when({ agent }), '没有加载入口 → 退回常驻').toBe(true)
  })

  it('skills 换实例：旧注册随旧子 fiber 收掉，新服务上自动重挂', () => {
    const { exposure, setSkills, skillRegs, stats } = install()
    const agent = {}
    expect(exposure.when({ agent })).toBe(false)
    setSkills(true, true)
    expect(stats(), '旧注册被收、新服务上重挂一次').toEqual({ registerCalls: 2, disposedSkills: 1 })
    expect(skillRegs).toHaveLength(1)
    expect(exposure.when({ agent })).toBe(false)
  })

  it('热切 on-demand → always → off：判据当场换答案，skill 跟着挂上 / 摘下', () => {
    const { exposure, skillRegs, setMode, emit } = install()
    const session = fakeSession()
    const agent = { session }
    expect(skillRegs).toHaveLength(1)
    setMode('always')
    exposure.sync()
    expect(exposure.when({ agent })).toBe(true)
    expect(skillRegs).toHaveLength(0)
    setMode('off')
    exposure.sync()
    expect(exposure.when({ agent })).toBe(false)
    setMode('on-demand')
    exposure.sync()
    expect(skillRegs).toHaveLength(1)
    expect(exposure.when({ agent })).toBe(false)
    emit('session/event', session, userInvocation())
    expect(exposure.when({ agent })).toBe(true)
    setMode('always')
    exposure.sync()
    expect(exposure.when({ agent })).toBe(true)
  })

  it('卸载：skill 与会话日志两条监听都摘干净', () => {
    const { exposure, skillRegs, listenerCount, emit, disposeAll } = install()
    const session = fakeSession()
    const agent = { session }
    emit('session/event', session, userInvocation())
    expect(exposure.when({ agent })).toBe(true)
    expect(listenerCount()).toBe(2)
    disposeAll()
    expect(skillRegs, '卸载后 skill 应被摘掉').toHaveLength(0)
    expect(listenerCount(), '卸载后监听应被摘掉').toBe(0)
  })
})

describe('installExposure：可见性变化的通知口', () => {
  it('用户直调 / 热更各通知一次，带的正是那一格', () => {
    const changes: ExposureChange[] = []
    const { exposure, emit } = install({ changes })
    const session = fakeSession()
    emit('session/event', session, userInvocation())
    expect(changes.at(-1)).toEqual({ session })
    // 不命中的事件不通知：新宿主的逐 agent 集合不该为无关事件重算。
    const count = changes.length
    emit('session/event', session, { type: 'turn/start', data: {} })
    expect(changes).toHaveLength(count)
    exposure.sync()
    expect(changes.at(-1)).toEqual({})
  })

  it('通知落在状态落定之后：热切到按需时读到的是「skill 已挂上」，不是退化放行', () => {
    const host = fakeHost({ skills: true })
    let mode: AgentToolsMode = 'always'
    const agent = { session: fakeSession() }
    const observed: boolean[] = []
    let exposure: ReturnType<typeof installExposure> | null = null
    const installed = installExposure(
      host.host,
      () => mode,
      () => undefined,
      () => {
        if (exposure !== null) observed.push(exposure.visible(agent))
      },
    )
    exposure = installed
    observed.length = 0
    mode = 'on-demand'
    installed.sync()
    expect(observed, '热切只该通知一次').toHaveLength(1)
    expect(observed[0], '通知时 skill 已注册：未加载不可见').toBe(false)
    expect(installed.visible(agent)).toBe(false)
  })

  it('skills 晚挂 / 卸装各通知一次：落定后分别是「按需不可见」与「退回常驻」', () => {
    const host = fakeHost({ skills: false })
    const agent = {}
    const observed: boolean[] = []
    let exposure: ReturnType<typeof installExposure> | null = null
    const installed = installExposure(
      host.host,
      () => 'on-demand',
      () => undefined,
      () => {
        if (exposure !== null) observed.push(exposure.visible(agent))
      },
    )
    exposure = installed
    observed.length = 0
    host.setSkills(true)
    expect(observed.at(-1), '服务到达：按需档未加载不可见').toBe(false)
    observed.length = 0
    host.setSkills(false)
    expect(observed.at(-1), '服务卸装：没有加载入口，退回常驻').toBe(true)
  })
})
