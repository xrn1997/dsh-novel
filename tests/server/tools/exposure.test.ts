import { describe, expect, it } from 'vitest'
import type { AgentToolsMode } from '@dsh-novel/server/config.js'
import type { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { installExposure, type ExposureChange, type ExposureHost } from '@dsh-novel/server/tools/exposure.js'
import { registerTools, type ToolWhen, type ToolsCtxLike } from '@dsh-novel/server/tools/tools.js'
import { must } from '../../support/fixture.js'

/**
 * 工具暴露档（`ADR-0144`）的机器面：判据按活值档位回答、按需档的打标与 header 兜底、退化与
 * 热切时的 skill 在场同步。本文件不碰 service：`buildTools` 只在注册期拿 service 的闭包。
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
  invocation?: { modelInvocable: boolean; userInvocable: boolean }
}

/** 宿主 skills / 事件 / effect / 依赖注入的假面：注册与监听都记账，emit 按事件名分发。
 *  `inject` 按 cordis 的公开语义演：服务在时加载回调，换实例 / 卸装时整块卸载后再按需重跑。
 *  `setSkills` 用来演晚挂（true）与换实例（true, fresh）。 */
function fakeHost(options: { skills?: boolean; throwOnRegister?: boolean } = {}) {
  const skillRegs: SkillReg[] = []
  const listeners: Array<{ event: string; listener: (...args: unknown[]) => void }> = []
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
  /** 真实宿主的 `ctx.get` 每次包一层 traceable 代理；本仓只经它调 register，不比较对象身份。 */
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
      inject: host.inject,
      on: host.on,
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
  const host = {
    get: (name: string): unknown => (name === 'skills' && skills !== undefined ? viewOf(skills) : undefined),
    inject: (deps: readonly string[], callback: (scope: ExposureHost) => void): void => {
      if (!deps.includes('skills')) return
      injectCallback = callback
      disposers.push(() => {
        injectCallback = null
        unmount()
      })
      mount()
    },
    on: (event: string, listener: (...args: unknown[]) => void): (() => boolean) => {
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
  /** 晚挂（true）/ 卸装（false）/ 换实例（true, fresh）：换实例时旧注册随旧子 fiber 一起消失。 */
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
    disposeAll: (): void => {
      for (const d of disposers) d()
    },
  }
}

/** 注册面假面：逐次记下 `(tool, options)`，disposer 记名以便验聚合。 */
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

/** 一处可改的档位：热切用例直接改它再 `sync()`，判据下一次求值就换答案。 */
function install(
  options: { mode?: AgentToolsMode; skills?: boolean; throwOnRegister?: boolean; changes?: ExposureChange[] } = {},
) {
  const host = fakeHost({
    ...(options.skills === false ? { skills: false } : { skills: true }),
    ...(options.throwOnRegister === true ? { throwOnRegister: true } : {}),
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
    expect(labels).toContain('dsh-novel: tool exposure marking')
    expect(labels).toContain('dsh-novel: skill user invocation marking')
  })

  it('off：判据恒 false，不挂 skill（工具仍在注册表里，只是不声明）', () => {
    const { exposure, skillRegs } = install({ mode: 'off' })
    const agent = {}
    expect(exposure.when({ agent })).toBe(false)
    expect(skillRegs).toHaveLength(0)
  })

  it('on-demand：注册 skill、初始不可见；skill 成功加载后该 agent 可见', () => {
    const { exposure, skillRegs, emit } = install()
    const agent = {}
    expect(exposure.when({ agent })).toBe(false)
    const skill = must(skillRegs[0], 'skill 注册')
    expect(skill.name).toBe('novel-reading')
    expect(skill.description.length).toBeGreaterThan(0)
    expect(skill.content.length).toBeGreaterThan(0)
    expect(skill.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    // 运行时 skill 的 `source` 是宿主契约的一部分：缺席时目录照常显示、加载会抛，按需档整体失效。
    expect(skill.source).toBe('runtime')
    emit('tools/result', { name: 'skill', agent, arguments: { name: 'novel-reading' } }, { isError: false })
    expect(exposure.when({ agent })).toBe(true)
  })

  it('用户直调 `/novel-reading`：按会话打标，只认本会话 / 本 skill / user-message', () => {
    const { exposure, emit } = install()
    const session = { id: 's-1' }
    const agent = { session }
    expect(exposure.when({ agent })).toBe(false)
    emit('session/event', session, {
      type: 'user/message',
      data: { source: { kind: 'skill-invocation', name: 'novel-reading' } },
    })
    expect(exposure.when({ agent })).toBe(true)
    // 别的事件类型 / 别的 skill 名不打标：各用一枚新会话对象，判据也拿同一个对象（否则身份比对会让负例假绿）。
    const wrongName = { id: 's-2' }
    emit('session/event', wrongName, {
      type: 'user/message',
      data: { source: { kind: 'skill-invocation', name: 'other-skill' } },
    })
    expect(exposure.when({ agent: { session: wrongName } })).toBe(false)
    const wrongEvent = { id: 's-3' }
    emit('session/event', wrongEvent, {
      type: 'turn/start',
      data: { source: { kind: 'skill-invocation', name: 'novel-reading' } },
    })
    expect(exposure.when({ agent: { session: wrongEvent } })).toBe(false)
    // 已打标的会话不受这两条影响；没有会话身份的 agent 一律不可见。
    expect(exposure.when({ agent })).toBe(true)
    expect(exposure.when({ agent: {} })).toBe(false)
  })

  it('打标只认「skill 成功 + 名字对 + 按 agent 隔离」', () => {
    const { exposure, emit } = install()
    const failed = {}
    emit('tools/result', { name: 'skill', agent: failed, arguments: { name: 'novel-reading' } }, { isError: true })
    expect(exposure.when({ agent: failed })).toBe(false)
    const other = {}
    emit('tools/result', { name: 'skill', agent: other, arguments: { name: 'other-skill' } }, { isError: false })
    expect(exposure.when({ agent: other })).toBe(false)
    const otherTool = {}
    emit('tools/result', { name: 'bash', agent: otherTool, arguments: { name: 'novel-reading' } }, { isError: false })
    expect(exposure.when({ agent: otherTool })).toBe(false)
    const marked = {}
    const bystander = {}
    emit('tools/result', { name: 'skill', agent: marked, arguments: { name: 'novel-reading' } }, { isError: false })
    expect(exposure.when({ agent: marked })).toBe(true)
    expect(exposure.when({ agent: bystander })).toBe(false)
  })

  it('resume / fork 兜底：上一份 request header 已声明 dshnovel_ 工具即放行', () => {
    const { exposure } = install()
    const resumed = { session: { requestHeader: () => ({ tools: [{ name: 'dshnovel_read' }] }) } }
    expect(exposure.when({ agent: resumed })).toBe(true)
    const unrelated = { session: { requestHeader: () => ({ tools: [{ name: 'bash' }] }) } }
    expect(exposure.when({ agent: unrelated })).toBe(false)
    const noHeader = { session: { requestHeader: () => undefined } }
    expect(exposure.when({ agent: noHeader })).toBe(false)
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
    setSkills(true) // 服务出现：inject 回调自动重跑
    expect(skillRegs, '服务出现后由 inject 回调挂上，不用等插件重载').toHaveLength(1)
    expect(exposure.when({ agent }), '真正按需：未打标不可见').toBe(false)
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
    const { exposure, skillRegs, setMode } = install()
    expect(skillRegs).toHaveLength(1)
    setMode('always')
    exposure.sync()
    expect(exposure.when({ agent: {} })).toBe(true)
    expect(skillRegs).toHaveLength(0)
    setMode('off')
    exposure.sync()
    expect(exposure.when({ agent: {} })).toBe(false)
    setMode('on-demand')
    exposure.sync()
    expect(skillRegs).toHaveLength(1)
    expect(exposure.when({ agent: {} })).toBe(false)
  })

  it('卸载：skill 与两条打标监听都摘干净', () => {
    const { exposure, skillRegs, listenerCount, emit, disposeAll } = install()
    const agent = {}
    emit('tools/result', { name: 'skill', agent, arguments: { name: 'novel-reading' } }, { isError: false })
    expect(exposure.when({ agent })).toBe(true)
    expect(listenerCount()).toBe(2)
    disposeAll()
    expect(skillRegs, '卸载后 skill 应被摘掉').toHaveLength(0)
    expect(listenerCount(), '卸载后打标监听应被摘掉').toBe(0)
  })
})

describe('installExposure：可见性变化的通知口', () => {
  it('skill 打标 / 用户直调打标 / 档位热更各通知一次，带的正是那一格', () => {
    const changes: ExposureChange[] = []
    const { exposure, emit } = install({ changes })
    const agent = {}
    emit('tools/result', { name: 'skill', agent, arguments: { name: 'novel-reading' } }, { isError: false })
    expect(changes.at(-1)).toEqual({ agent })
    // 不命中的调用不通知：新宿主的逐 agent 集合不该为无关工具结果重算。
    const count = changes.length
    emit('tools/result', { name: 'bash', agent: {} }, { isError: false })
    expect(changes).toHaveLength(count)
    const session = { id: 's' }
    emit('session/event', session, {
      type: 'user/message',
      data: { source: { kind: 'skill-invocation', name: 'novel-reading' } },
    })
    expect(changes.at(-1)).toEqual({ session })
    // 档位热更通知全局重算（空对象 = 全部活 agent）。
    exposure.sync()
    expect(changes.at(-1)).toEqual({})
  })

  it('通知落在状态落定之后：热切到按需时读到的是「skill 已挂上」，不是退化放行', () => {
    const host = fakeHost({ skills: true })
    let mode: AgentToolsMode = 'always'
    const agent = {}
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
    expect(observed[0], '通知时 skill 已注册：未打标不可见').toBe(false)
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
    expect(observed.at(-1), '服务到达：按需档未打标不可见').toBe(false)
    observed.length = 0
    host.setSkills(false)
    expect(observed.at(-1), '服务卸装：没有加载入口，退回常驻').toBe(true)
  })
})
