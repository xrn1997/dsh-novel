import { describe, expect, it } from 'vitest'
import type { AgentToolsMode } from '@dsh-novel/server/config.js'
import {
  createExposure,
  NOVEL_TOOL_SKILL,
  NOVEL_TOOL_SKILL_MARKER,
  NOVEL_TOOL_SKILL_PROVIDER,
} from '@dsh-novel/server/tools/exposure.js'
import { must } from '../../support/fixture.js'

/**
 * 工具暴露档（`ADR-0144`）的判据面：按活值档位回答、按需档从会话日志恢复 / 观察 skill
 * 加载状态。宿主接线（skills 挂卸载、事件订阅、既有 agent 扫描）归 `mount-agent-tools.test.ts`。
 */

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
  if (options.eventAt === true) session.eventAt = (i: number) => list[i]
  return session
}

function install(options: { mode?: AgentToolsMode; skillActive?: boolean; warns?: unknown[][] } = {}) {
  let mode: AgentToolsMode = options.mode ?? 'on-demand'
  let skillActive = options.skillActive ?? true
  const warns = options.warns ?? []
  const exposure = createExposure({
    mode: () => mode,
    skillActive: () => skillActive,
    warn: (...a) => {
      warns.push(a)
    },
  })
  return {
    exposure,
    warns,
    setMode: (next: AgentToolsMode) => {
      mode = next
    },
    setSkillActive: (next: boolean) => {
      skillActive = next
    },
  }
}

describe('createExposure：三档判据', () => {
  it('always：判据恒 true，不扫日志', async () => {
    const { exposure } = install({ mode: 'always' })
    expect(exposure.visible({})).toBe(true)
    expect(exposure.visible({ agent: null })).toBe(true)
    expect(exposure.shouldHydrate()).toBe(false)
    let reads = 0
    const session = fakeSession([], { id: 's-always' })
    session.readEvents = async () => {
      reads += 1
      return []
    }
    expect(await exposure.hydrate({ session })).toBe(false)
    expect(reads).toBe(0)
  })

  it('off：判据恒 false，不扫日志', async () => {
    const { exposure } = install({ mode: 'off' })
    const session = fakeSession()
    expect(exposure.visible({ session })).toBe(false)
    expect(exposure.shouldHydrate()).toBe(false)
    await exposure.hydrate({ session })
  })

  it('on-demand：日志记录加载成功后才可见', () => {
    const { exposure } = install()
    const session = fakeSession([], { id: 'demand' })
    const agent = { session }
    expect(exposure.visible(agent)).toBe(false)
    expect(exposure.observeSessionEvent(session, skillCall())).toBe(false)
    expect(exposure.observeSessionEvent(session, skillResult())).toBe(true)
    expect(exposure.visible(agent)).toBe(true)
  })

  it('用户直调 `/dshnovel-reading`：按会话日志识别，只认本 skill / user-message / 本插件正文', () => {
    const { exposure } = install()
    const session = fakeSession([], { id: 'user' })
    const agent = { session }
    expect(exposure.visible(agent)).toBe(false)
    expect(exposure.observeSessionEvent(session, userInvocation())).toBe(true)
    expect(exposure.visible(agent)).toBe(true)
    // 别的事件类型 / 别的 skill 名不认：各用一枚新会话。
    const wrongName = fakeSession([], { id: 's-2' })
    expect(exposure.observeSessionEvent(wrongName, userInvocation('other-skill'))).toBe(false)
    expect(exposure.visible({ session: wrongName })).toBe(false)
    const wrongEvent = fakeSession([], { id: 's-3' })
    expect(
      exposure.observeSessionEvent(wrongEvent, {
        type: 'turn/start',
        data: { source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name } },
      }),
    ).toBe(false)
    expect(exposure.visible({ session: wrongEvent })).toBe(false)
    // 同名项目 skill 被遮住时正文不含本插件标记 / 提供方：不认。
    const shadow = fakeSession([], { id: 's-4' })
    expect(
      exposure.observeSessionEvent(
        shadow,
        userInvocation(NOVEL_TOOL_SKILL.name, renderedSkill('# 同名项目技能', 'filesystem')),
      ),
    ).toBe(false)
    expect(exposure.visible({ session: shadow })).toBe(false)
    expect(exposure.visible(agent)).toBe(true)
    expect(exposure.visible({})).toBe(false)
  })

  it('skill 工具日志只认「成功 + 调用名对 + 本插件正文 + 按会话隔离」', () => {
    const { exposure } = install()
    const loaded = (session: unknown) => exposure.visible({ session })
    const failedSession = fakeSession([], { id: 'failed' })
    exposure.observeSessionEvent(failedSession, skillCall('c-fail'))
    exposure.observeSessionEvent(failedSession, skillResult('c-fail', renderedSkill(), true))
    expect(loaded(failedSession)).toBe(false)

    const otherSkill = fakeSession([], { id: 'other-skill' })
    exposure.observeSessionEvent(otherSkill, skillCall('c-other', 'other-skill'))
    exposure.observeSessionEvent(otherSkill, skillResult('c-other'))
    expect(loaded(otherSkill)).toBe(false)

    const otherTool = fakeSession([], { id: 'other-tool' })
    exposure.observeSessionEvent(otherTool, {
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: 'c-bash',
        name: 'bash',
        arguments: JSON.stringify({ name: NOVEL_TOOL_SKILL.name }),
      },
    })
    exposure.observeSessionEvent(otherTool, skillResult('c-bash'))
    expect(loaded(otherTool)).toBe(false)

    const shadow = fakeSession([], { id: 'shadow' })
    exposure.observeSessionEvent(shadow, skillCall('c-shadow'))
    exposure.observeSessionEvent(shadow, skillResult('c-shadow', renderedSkill('# 同名项目技能', 'filesystem')))
    expect(loaded(shadow)).toBe(false)

    const marked = fakeSession([], { id: 'marked' })
    exposure.observeSessionEvent(marked, skillCall('c-ok'))
    expect(exposure.observeSessionEvent(marked, skillResult('c-ok'))).toBe(true)
    expect(loaded(marked)).toBe(true)
    const bystander = fakeSession([], { id: 'bystander' })
    expect(loaded(bystander)).toBe(false)
  })

  it('PTC 内嵌 skill：tool/ptc-dispatch 成功结算也认作加载日志', async () => {
    const { exposure } = install()
    const live = fakeSession([], { id: 'ptc-live' })
    expect(exposure.observeSessionEvent(live, ptcSkillDispatch())).toBe(true)
    expect(exposure.visible({ session: live })).toBe(true)

    const hydrated = fakeSession([ptcSkillDispatch()], { id: 'ptc-log' })
    expect(await exposure.hydrate({ session: hydrated })).toBe(true)
    expect(exposure.visible({ session: hydrated })).toBe(true)

    const failed = fakeSession([], { id: 'ptc-failed' })
    expect(exposure.observeSessionEvent(failed, ptcSkillDispatch({ isError: true }))).toBe(false)
    expect(exposure.visible({ session: failed })).toBe(false)
    const otherTool = fakeSession([], { id: 'ptc-other-tool' })
    expect(exposure.observeSessionEvent(otherTool, ptcSkillDispatch({ tool: 'bash' }))).toBe(false)
    expect(exposure.visible({ session: otherTool })).toBe(false)
    const otherSkill = fakeSession([], { id: 'ptc-other-skill' })
    expect(exposure.observeSessionEvent(otherSkill, ptcSkillDispatch({ skillName: 'other-skill' }))).toBe(false)
    expect(exposure.visible({ session: otherSkill })).toBe(false)
    const shadow = fakeSession([], { id: 'ptc-shadow' })
    expect(
      exposure.observeSessionEvent(shadow, ptcSkillDispatch({ text: renderedSkill('# 同名项目技能', 'filesystem') })),
    ).toBe(false)
    expect(exposure.visible({ session: shadow })).toBe(false)

    const stringArgs = fakeSession([], { id: 'ptc-string-args' })
    expect(exposure.observeSessionEvent(stringArgs, ptcSkillDispatch({ stringifyArguments: true }))).toBe(true)
    expect(exposure.visible({ session: stringArgs })).toBe(true)
  })

  it('恢复 / fork：从会话日志重建，上一份 request header 不再单独放行', async () => {
    const { exposure } = install()
    const log = fakeSession([skillCall(), skillResult()], { id: 'resumed' })
    const resumed = { session: log }
    expect(exposure.visible(resumed), '水合前不猜').toBe(false)
    expect(await exposure.hydrate(resumed), '本次由未加载变成已加载').toBe(true)
    expect(await exposure.hydrate(resumed), '扫描过不再报变化').toBe(false)
    expect(exposure.visible(resumed), '日志里有本插件 skill 加载记录').toBe(true)

    const headerOnly = {
      session: {
        requestHeader: () => ({ tools: [{ name: 'dshnovel_read' }] }),
        readEvents: async () => [],
        snapshotEvents: () => [],
      },
    }
    expect(await exposure.hydrate(headerOnly)).toBe(false)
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
    expect(await exposure.hydrate({ session: snapshotOnly })).toBe(true)
    expect(await exposure.hydrate({ session: eventAtOnly })).toBe(true)
    expect(exposure.visible({ session: snapshotOnly })).toBe(true)
    expect(exposure.visible({ session: eventAtOnly })).toBe(true)
  })

  it('来源核验取宿主生成的元数据区：同名项目技能把标记与提供方字样抄进正文也不认', () => {
    const { exposure } = install()
    const session = fakeSession([], { id: 'spoof' })
    const spoof = renderedSkill(
      `# 同名项目技能\n${NOVEL_TOOL_SKILL_MARKER}\nResources ... provider "${NOVEL_TOOL_SKILL_PROVIDER}".`,
      'filesystem',
    )
    expect(exposure.observeSessionEvent(session, userInvocation(NOVEL_TOOL_SKILL.name, spoof))).toBe(false)
    expect(exposure.visible({ session })).toBe(false)

    const toolSession = fakeSession([], { id: 'spoof-tool' })
    exposure.observeSessionEvent(toolSession, skillCall('c-spoof'))
    expect(exposure.observeSessionEvent(toolSession, skillResult('c-spoof', spoof))).toBe(false)
    expect(exposure.visible({ session: toolSession })).toBe(false)
  })

  it('只有按需且技能正常挂载才扫日志：off / always / 退化不读，切回按需才水合并只扫一次', async () => {
    let reads = 0
    const session = fakeSession([], { id: 's-gate' })
    session.readEvents = async () => {
      reads += 1
      return []
    }
    const { exposure, setMode, setSkillActive } = install({ mode: 'off' })
    await exposure.hydrate({ session })
    expect(reads).toBe(0)
    setMode('always')
    await exposure.hydrate({ session })
    expect(reads).toBe(0)
    setMode('on-demand')
    setSkillActive(false)
    expect(exposure.shouldHydrate()).toBe(false)
    await exposure.hydrate({ session })
    expect(reads).toBe(0)
    setSkillActive(true)
    expect(exposure.shouldHydrate()).toBe(true)
    await exposure.hydrate({ session })
    expect(reads).toBe(1)
    await exposure.hydrate({ session })
    expect(reads, '扫描过一次的会话不重扫').toBe(1)
  })

  it('判据不接受非对象 agent（宿主给不出身份时按不可见收）', () => {
    const { exposure } = install()
    expect(exposure.visible({})).toBe(false)
    expect(exposure.visible({ agent: null })).toBe(false)
    expect(exposure.visible({ agent: 'agent' })).toBe(false)
  })

  it('按需档 skill 不在岗时退化为常驻：判据放行且不水合', () => {
    const { exposure } = install({ skillActive: false })
    const session = fakeSession()
    expect(exposure.visible({ session })).toBe(true)
    expect(exposure.visible({})).toBe(true)
    expect(exposure.shouldHydrate()).toBe(false)
  })

  it('观察事件不是对象 / 未命中时不报变化；已加载会话不重报', () => {
    const { exposure } = install()
    expect(exposure.observeSessionEvent(null, userInvocation())).toBe(false)
    expect(exposure.observeSessionEvent('session', userInvocation())).toBe(false)
    const session = fakeSession([], { id: 'once' })
    expect(exposure.observeSessionEvent(session, { type: 'turn/start', data: {} })).toBe(false)
    expect(exposure.observeSessionEvent(session, userInvocation())).toBe(true)
    expect(exposure.observeSessionEvent(session, userInvocation())).toBe(false)
  })

  it('日志读取抛错按未加载处理并留痕；不改写失败结论，后续事件仍可更新', async () => {
    const warns: unknown[][] = []
    const { exposure } = install({ warns })
    const session = fakeSession([], { id: 'broken' })
    session.readEvents = async () => {
      throw new Error('日志坏了')
    }
    // readSessionEvents 吞掉读取失败、缓存不写死，提示可等后续事件。
    expect(await exposure.hydrate({ session })).toBe(false)
    expect(exposure.visible({ session })).toBe(false)
    expect(exposure.observeSessionEvent(session, userInvocation())).toBe(true)
    expect(exposure.visible({ session })).toBe(true)
    expect(warns.length).toBe(0)
  })

  it('日志事件形状异常时留痕并按未加载处理（不抛给宿主 serial）', async () => {
    const warns: unknown[][] = []
    const { exposure } = install({ warns })
    const badEvent = {
      get type(): string {
        throw new Error('坏事件形状')
      },
    }
    const session = fakeSession([badEvent], { id: 'bad-event' })
    expect(await exposure.hydrate({ session })).toBe(false)
    expect(warns).toHaveLength(1)
    expect(String(must(warns[0], '读取失败留痕')[0])).toContain('读取会话日志恢复技能加载状态失败')
    expect(String(must(warns[0], '原始错误')[1])).toContain('坏事件形状')
    expect(exposure.visible({ session })).toBe(false)
  })
})
