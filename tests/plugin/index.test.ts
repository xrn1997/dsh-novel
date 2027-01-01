import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { existsSync, promises as fs } from 'node:fs'
import http from 'node:http'
import { NOVEL_TOOL_SKILL, NOVEL_TOOL_SKILL_PROVIDER } from '@dsh-novel/server/tools/exposure.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { Config, apply, inject, name } from '../../packages/plugin/src/index.js'
import type { NovelConfig } from '../../packages/plugin/src/index.js'
import { DEFAULT_TIMEOUT_MS } from '@dsh-novel/server/services/http/fetcher.js'
import { log, setLogSink } from '@dsh-novel/server/services/http/log.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { must } from '../support/fixture.js'
import { makeTempDir } from '../temp-dir.js'

/** 宿主面的窄镜像（只覆盖组合根取用的成员）：真形状由 cordis 的 `Context` 与三个 declare module
 *  增强持有，本仓不装那几个包——假面在**位置**上顶替它，成员形状在此声明一次。 */
interface FakeRoute {
  kind: 'prefix'
  path: string
  auth?: string | undefined
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}
/** 宿主准入面（`ctx.connection.admit`）：返回值是本用例要摆的凭据身份，形状按 `PeerAdmission` 两态。
 *  故意不写死成 peer：`rejection` 也是合法裁决，身份门必须两条都认。 */
interface FakeConnection {
  admit(request: { headers: IncomingMessage['headers']; url?: string }): unknown
}
interface FakeTool {
  name: string
  execute(args: unknown, exec: never): Promise<unknown>
}
/** 工具注册的第二个参数（宿主 `register(def, { when })`）：暴露档按需档靠它逐 step 收放。 */
interface FakeWhenContext {
  agent?: unknown
}
interface FakeSkill {
  name: string
  description: string
  content: string
}
interface FakeLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}
interface FakeCtx {
  fiber: object
  /** 缺成员的两条腿按可缺席建模：tests 里要故意拔掉它们验「响亮失败且不锁死 applied」 */
  logger?: ((name: string) => FakeLogger) | undefined
  on?: ((event: string, listener: (...args: unknown[]) => void) => () => void) | undefined
  get?: ((name: string) => unknown) | undefined
  /** cordis 公开的依赖注入生命周期：服务在时加载回调，服务换掉 / 卸装时卸载并重跑。 */
  inject: (deps: readonly string[], callback: (scope: unknown) => void) => unknown
  effect: (fn: () => () => void, label?: string) => void
  webServer: { register(route: FakeRoute): () => void }
  tools: {
    register(tool: FakeTool, options?: { when?: (context: FakeWhenContext) => boolean }): () => void
    /** 新宿主的分面包含口；缺席 = 旧宿主（`ADR-0163` 的代际判据）。 */
    include?(registry: object): () => void
    guard(guard: (exec: unknown) => string | undefined): () => void
  }
}

/** 一次宿主调用：kind 是判别键，载荷跟着 kind 走（filter 之后读到的就是那一支的形状） */
type Recorded =
  | { kind: 'off'; label?: string }
  | { kind: 'off-route' | 'off-tool' }
  | { kind: 'route'; route: FakeRoute }
  | { kind: 'tool'; tool: FakeTool; when?: (context: FakeWhenContext) => boolean }

/** 判别键收窄：find/filter 的谓词显式写成类型守卫，取到的就是那一支的形状 */
type CallOf<K extends Recorded['kind']> = Extract<Recorded, { kind: K }>
const isRoute = (c: Recorded): c is CallOf<'route'> => c.kind === 'route'
const isTool = (c: Recorded): c is CallOf<'tool'> => c.kind === 'tool'

/** 落盘读数：`shelf.json` 的首项 progress 位（形状不符就抛，不静默断言过） */
function firstProgressOf(json: unknown): unknown {
  if (!Array.isArray(json)) throw new Error('shelf.json 顶层不是数组')
  const first: unknown = json[0]
  if (typeof first !== 'object' || first === null || !('progress' in first))
    throw new Error('shelf.json 首项缺 progress')
  return first.progress
}

/** 宿主 Loader 写活值的符号口：热切用例经它改档位，走的是与配置页同一条 ref 语义。 */
const VOLATILE_WRITE: unique symbol = Symbol.for('cosmokit.volatile.write')
function ref<T>(value: T): { get(): T; [VOLATILE_WRITE]: (next: T) => void } {
  let current = value
  return {
    get: () => current,
    [VOLATILE_WRITE]: (next: T) => {
      current = next
    },
  }
}

/** 装进组合根：cordis 的 `Context` 是宿主的完整面，假面按位置顶替（窄镜像口径，同 ADR-0020） */
function mount(ctx: FakeCtx, config?: NovelConfig): void {
  apply(ctx as never, config)
}

function fakeCtx(
  options: {
    connection?: FakeConnection | undefined
    skills?: boolean
    /** 旧宿主：`connection` 在，但没有可注入的 `connection.authentication`（无注入面 / 没挂认证服务）。 */
    oldHostConnection?: boolean
    authenticationKey?: 'connection.authentication' | 'connection:authentication'
    /** 新宿主工具面：`ctx.tools.include` 存在（分面注册表代际判据），`agents` 目录与 `agent/created` 可推。 */
    generationTools?: boolean
  } = {},
) {
  const calls: Recorded[] = []
  const skillCalls: FakeSkill[] = []
  const logs: Array<{ name: string; level: string; args: unknown[] }> = []
  /** 宿主日志服务面（官方 Context 成员，入口不再窄镜像它）：`ctx.logger(name)` 返回按级别的
   *  命名 logger，severity 方法收变参（宿主的 printf 口径是「format + rest」）。假面挂本仓
   *  日志缝用到的三级——info/warn/error。 */
  const namedLogger = (name: string): FakeLogger => ({
    info: (...args: unknown[]) => {
      logs.push({ name, level: 'info', args })
    },
    warn: (...args: unknown[]) => {
      logs.push({ name, level: 'warn', args })
    },
    error: (...args: unknown[]) => {
      logs.push({ name, level: 'error', args })
    },
  })
  /** 宿主事件面（cordis 的 `ctx.on`）：`loader/volatile-update` 是配置热更的信号口，
   *  假面按事件名收 listener，`emit` 按名分发。disposer 必须真摘 handler——否则「dispose 后
   *  不再留痕」这条性质在假宿主上无从验证（disposer 若返 no-op，监听就会活过卸载）。 */
  const handlers: Array<{ event: string; listener: (...args: unknown[]) => void }> = []
  const disposers: Array<() => void> = []
  /** 当前挂着的 skills 子作用域清理槽：注册的 disposer 要跟子 fiber 同生共灭（换实例时旧注册随之消失）。 */
  let skillsChild: Array<() => void> | null = null
  /** skills 服务假面：稳定实例（真宿主经 traceable 代理暴露，本仓只经它调 register，不比身份）。 */
  const skillsService =
    options.skills === false
      ? undefined
      : {
          register: (skill: FakeSkill): (() => void) => {
            skillCalls.push(skill)
            let disposed = false
            const dispose = (): void => {
              if (disposed) return
              disposed = true
              const i = skillCalls.indexOf(skill)
              if (i !== -1) skillCalls.splice(i, 1)
            }
            skillsChild?.push(dispose)
            return dispose
          },
        }
  const onEvent = (event: string, listener: (...args: unknown[]) => void): (() => void) => {
    const entry = { event, listener }
    handlers.push(entry)
    return () => {
      const i = handlers.indexOf(entry)
      if (i !== -1) handlers.splice(i, 1)
    }
  }
  /** 宿主注入面：按名给出假服务。`connection.authentication` 与 `connection` 同生同灭——真宿主里它
   *  是 Connection 的关联服务，准入面内部读它时要过调用方的注入门禁（`connectionOf` 的注释）。
   *  旧宿主（`oldHostConnection`）没有这条关联服务：注入面永远等不齐，宿主的裸读仍是可用路径。 */
  const oldHostConnection = options.oldHostConnection === true
  let settings: unknown
  const serviceOf = (name: string): unknown =>
    name === 'settings'
      ? settings
      : name === 'skills'
        ? skillsService
        : name === 'connection'
          ? options.connection
          : name === (options.authenticationKey ?? 'connection.authentication')
            ? options.connection === undefined || oldHostConnection
              ? undefined
              : { authenticate: () => undefined }
            : undefined
  /** 新宿主 `ctx.agents` 目录的假面：`get` 按会话 id 找活 agent（与宿主 `agents.get` 的入参一致）。 */
  const agents: Array<{ session: { id: string } }> = []
  /** 新宿主上被 `ctx.tools.include` 收下的分面注册表。 */
  const includedRegistries: object[] = []
  /** 宿主 `ctx.tools.guard` 登记的单调守卫。 */
  const guards: Array<(exec: unknown) => string | undefined> = []
  /** inject 的待命清单：cordis 的语义是「依赖齐了挂上、少了就摘」。用例中途接上 / 摘掉服务时必须重算，
   *  否则「准入面中途卸装 → 回到仅同源 fence」这条腿在假面上根本走不到。 */
  const waiters: Array<{
    deps: readonly string[]
    callback: (scope: unknown) => void
    disposers: Array<() => void> | null
  }> = []
  const settleInjects = (): void => {
    for (const waiter of waiters) {
      const ready = waiter.deps.every((dep) => serviceOf(dep) !== undefined)
      if (ready && waiter.disposers === null) {
        const child: Array<() => void> = []
        waiter.disposers = child
        if (waiter.deps.includes('skills')) skillsChild = child
        waiter.callback({
          get: serviceOf,
          inject: (): void => {
            /* 子作用域再注入不在假面射程内 */
          },
          on: onEvent,
          effect: (run: () => () => void): void => {
            child.push(run())
          },
        })
      } else if (!ready && waiter.disposers !== null) {
        for (const dispose of waiter.disposers.splice(0)) dispose()
        waiter.disposers = null
        if (waiter.deps.includes('skills')) skillsChild = null
      }
    }
  }
  /** 裸读准入面被调解的次数：本仓应当恒为 0（走了注入门禁那条路）。 */
  let bareAdmitCalls = 0
  const ctx: FakeCtx = {
    fiber: {},
    logger: namedLogger,
    // 宿主服务读取口（cordis 的 `ctx.get`）：准入面按用时重查，`options` 由用例持有——用例中途接上
    // 或摘掉 connection，就是在验「在场按凭据判」与「缺席只留 fence」两条腿。
    // **裸读拿到的准入面按新宿主的口径建模**：`connection` 的关联服务 `connection.authentication` 在
    // 注入门禁后面，没注入就调解 `admit` 会抛（本仓必须走注入了这两名的子作用域，见 `connectionOf`）。
    get: (service: string) => {
      // 裸读拿到的准入面按新宿主的口径建模；旧宿主没这条门禁，裸读返回真句柄（`bareAdmitCalls` 只在门禁内计数）。
      if (service === 'connection' && options.connection !== undefined && !oldHostConnection) {
        return {
          admit: () => {
            bareAdmitCalls += 1
            throw new Error('cannot get property "connection.authentication" without inject')
          },
        }
      }
      if (service === 'agents') {
        return { list: () => [...agents], get: (id: unknown) => agents.find((agent) => agent.session.id === id) }
      }
      return serviceOf(service)
    },
    inject: (deps: readonly string[], callback: (scope: unknown) => void): void => {
      const waiter: {
        deps: readonly string[]
        callback: (scope: unknown) => void
        disposers: Array<() => void> | null
      } = { deps, callback, disposers: null }
      waiters.push(waiter)
      disposers.push(() => {
        if (waiter.disposers !== null) for (const dispose of waiter.disposers.splice(0)) dispose()
        waiter.disposers = null
        const at = waiters.indexOf(waiter)
        if (at !== -1) waiters.splice(at, 1)
      })
      settleInjects()
    },
    on: onEvent,
    effect: (fn: () => () => void, label?: string) => {
      const d = fn()
      // 无标签时不建这个键（缺席与「值是 undefined」在记录里是两件事）
      calls.push(label === undefined ? { kind: 'off' } : { kind: 'off', label })
      disposers.push(() => {
        d()
      })
    },
    webServer: {
      register: (route: FakeRoute) => {
        calls.push({ kind: 'route', route })
        return () => calls.push({ kind: 'off-route' })
      },
    },
    tools: {
      register: (tool: FakeTool, gate?: { when?: (context: FakeWhenContext) => boolean }) => {
        calls.push(gate?.when === undefined ? { kind: 'tool', tool } : { kind: 'tool', tool, when: gate.when })
        return () => calls.push({ kind: 'off-tool' })
      },
      guard: (guard: (exec: unknown) => string | undefined) => {
        guards.push(guard)
        return () => {
          const at = guards.indexOf(guard)
          if (at !== -1) guards.splice(at, 1)
        }
      },
      ...(options.generationTools === true
        ? {
            include: (registry: object) => {
              includedRegistries.push(registry)
              return () => {
                const at = includedRegistries.indexOf(registry)
                if (at !== -1) includedRegistries.splice(at, 1)
              }
            },
          }
        : {}),
    },
  }
  return {
    ctx,
    calls,
    skillCalls,
    logs,
    /** 新宿主上被 `ctx.tools.include` 收下的分面注册表（用例直接读各 agent 的可见集）。 */
    includedRegistries: (): readonly object[] => includedRegistries,
    /** 假 `ctx.agents` 目录（用例可推进活 agent；`agent/created` 经 `emit` 推）。 */
    agents,
    /** 模拟一次宿主调用：同一个 exec 对象穿过 pre-execute 与审批后的 guard（与宿主 pipeline 同身份）。 */
    runPolicy: async (
      exec: Record<string, unknown>,
    ): Promise<{
      call: Record<string, unknown>
      decision: { kind: string; reason?: string; info?: unknown; displayReason?: { zh?: string } }
      guard: () => string | undefined
    }> => {
      const list = handlers
        .filter((handler) => handler.event === 'tools/pre-execute')
        .map((handler) => handler.listener as (current: unknown, next: () => Promise<unknown>) => Promise<unknown>)
      const call = { callId: 'call-1', token: Symbol('exec'), signal: new AbortController().signal, ...exec }
      const step = async (index: number): Promise<unknown> => {
        const listener = list[index]
        if (listener === undefined) return { kind: 'allow' }
        return await listener(call, async () => step(index + 1))
      }
      const decision = (await step(0)) as {
        kind: string
        reason?: string
        info?: unknown
        displayReason?: { zh?: string }
      }
      return {
        call,
        decision,
        guard: (): string | undefined => {
          for (const guard of guards) {
            const reason = guard(call)
            if (reason !== undefined) return reason
          }
          return undefined
        },
      }
    },
    /** 裸读准入面被调解的次数：本仓应当恒为 0（只走注入门禁那条路）。 */
    bareAdmitCalls: (): number => bareAdmitCalls,
    /** 接上 / 摘掉准入面：等价于宿主里连接服务挂载与卸装（会重算 inject 的挂载状态）。 */
    setSettings: (service: unknown) => {
      settings = service
      settleInjects()
    },
    setConnection: (connection: FakeConnection | undefined) => {
      options.connection = connection
      settleInjects()
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const h of handlers) if (h.event === event) h.listener(...args)
    },
    disposeAll: () => {
      for (const d of disposers) d()
    },
  }
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

/** 宿主 `renderSkillContent` 的同形文本：会话日志只留这份模型可见内容。 */
function renderedNovelSkill(): string {
  return [
    `<skill_content name="${NOVEL_TOOL_SKILL.name}">`,
    '<skill_resources>',
    `Resources for this skill are managed by provider "${NOVEL_TOOL_SKILL_PROVIDER}".`,
    'Load referenced resources only as needed.',
    '</skill_resources>',
    '',
    '<skill_instructions>',
    NOVEL_TOOL_SKILL.content,
    '</skill_instructions>',
    '</skill_content>',
  ].join('\n')
}

function fakeSession(events: unknown[] = [], id = 's-1') {
  const list = [...events]
  return {
    id,
    events: list,
    get seq() {
      return list.length
    },
    readEvents: async () => [...list],
    snapshotEvents: () => [...list],
    push: (event: unknown) => {
      list.push(event)
    },
  }
}

function skillLoadEvents(callId = 'c1'): unknown[] {
  return [
    {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId, name: 'skill', arguments: JSON.stringify({ name: NOVEL_TOOL_SKILL.name }) },
    },
    {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: renderedNovelSkill() }],
          isError: false,
        },
      },
    },
  ]
}

function userSkillInvocationEvent(): unknown {
  return {
    type: 'user/message',
    data: {
      role: 'user',
      source: { kind: 'skill-invocation', name: NOVEL_TOOL_SKILL.name, form: 'instructions' },
      content: [{ type: 'text', text: renderedNovelSkill() }],
    },
  }
}

/** 断言过长度的取项：取不到即本用例自身失效——响亮抛，不用 ?. 把缺席读成 undefined */
function mustAt<T>(items: readonly T[], i: number): T {
  const v = items[i]
  if (v === undefined) throw new Error(`第 ${i} 项缺席（前面的长度断言已失效）`)
  return v
}

/** `Config` 调用结果的一格：库的输出面是 `Dict`（索引签名 any），这里按 unknown 判形收窄 */
function fieldOf(cfg: unknown, field: string): unknown {
  return typeof cfg === 'object' && cfg !== null ? (cfg as Record<string, unknown>)[field] : undefined
}

interface RefLike {
  get(): unknown
}

/** 一格 volatile 字段的读数：不是 ref 就说明 schema 掉档，响亮抛 */
function isRef(value: unknown): value is RefLike {
  return typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function'
}
function refOf(cfg: unknown, field: string): unknown {
  const value = fieldOf(cfg, field)
  if (!isRef(value)) throw new Error(`Config.${field} 不是 volatile ref`)
  return value.get()
}

/** 轮询等到条件成立，而不是硬等一个固定时长：全套并发跑时，异步 init 有可能超过
 *  固定窗口——断言先抛会让用例里的 disposeAll 不执行，模块级 applied 守卫永久置位，
 *  同文件后续用例被 "duplicate apply ignored" 级联带崩。
 *  等不到的用例仍会如常失败，只是不再污染同文件的其他用例。 */
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond() && Date.now() < deadline) await tick()
}

describe('Cordis 插件入口', () => {
  // 注：@deepseek-ai/schemastery 的 schema 实例是可调用的（Config(data)），无 .parse 方法——
  // 调用形态按库实际 API 适配。
  it('身份与 Config（schemastery：默认值与值域都住 schema，外层 default({}) 兜 cordis 缺省行）', () => {
    expect(name).toBe('@xrn1997/dsh-novel')
    expect(inject).toEqual(['webServer', 'tools'])
    // `Config` 的调用结果在 schemastery 里是 `Dict`（索引签名 any）：按 ref / 纯值判形读一次
    const cfg = Config({})
    expect(refOf(cfg, 'searchTimeoutMs')).toBe(DEFAULT_TIMEOUT_MS)
    expect(refOf(Config(undefined), 'searchTimeoutMs')).toBe(DEFAULT_TIMEOUT_MS)
    expect(fieldOf(Config({ dataDir: 'D:/x' }), 'dataDir')).toBe('D:/x')
    expect(() => Config({ dataDir: 1 })).toThrow()
  })
  it('配置值域校验：searchParallel ≤ 0 加载期响亮失败（否则批循环 i+=0 永久挂起）', () => {
    expect(() => mount(fakeCtx().ctx, { dataDir: 'D:/x', searchParallel: 0 })).toThrow(/配置非法/)
    expect(() => mount(fakeCtx().ctx, { dataDir: 'D:/x', searchParallel: -1 })).toThrow(/配置非法/)
    expect(() => mount(fakeCtx().ctx, { dataDir: 'D:/x', searchTimeoutMs: 0 })).toThrow(/配置非法/)
    expect(() => mount(fakeCtx().ctx, { dataDir: 'D:/x', jsTimeoutMs: 0 })).toThrow(/配置非法/)
  })
  it('apply：ready 后注册 prefix 路由 + 6 工具；disposer 摘干净', async () => {
    const dir = await makeTempDir('novel-entry-')
    const { ctx, calls, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir, agentTools: 'on-demand' })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      const routes = calls.filter(isRoute)
      expect(routes).toHaveLength(1)
      const route = mustAt(routes, 0)
      expect(route.route).toMatchObject({ kind: 'prefix', path: '/novel-api', auth: 'anonymous' })
      expect(typeof route.route.handler).toBe('function')
      await waitFor(() => calls.filter((c) => c.kind === 'tool').length === 6)
      expect(calls.filter((c) => c.kind === 'tool')).toHaveLength(6)
      disposeAll()
      expect(calls.filter((c) => c.kind === 'off-route')).toHaveLength(1)
      expect(calls.filter((c) => c.kind === 'off-tool')).toHaveLength(6)
    } finally {
      disposeAll()
    } // 断言失败也要复位 applied 守卫，别污染后续用例（目录归 setup.ts 登记簿）
  })
  it('自绘设置页按插件实例退出自动建页，支持服务晚到、替换与卸载', async () => {
    const dir = await makeTempDir('novel-settings-policy-')
    const { ctx, calls, setSettings, disposeAll } = fakeCtx()
    const off = vi.fn()
    const configure = vi.fn(() => off)
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some(isRoute))
      setSettings({})
      setSettings(undefined)
      setSettings({ configure })
      expect(configure).toHaveBeenCalledWith({ auto: false }, ctx.fiber)
      setSettings(undefined)
      expect(off).toHaveBeenCalledOnce()
      setSettings({ configure })
      expect(configure).toHaveBeenCalledTimes(2)
    } finally {
      disposeAll()
    }
    expect(off).toHaveBeenCalledTimes(2)
  })
  it('缺省关闭，不挂工具或 skill；热开启后走宿主策略面，撤销权限后新调用被拒', async () => {
    const dir = await makeTempDir('novel-tools-off-')
    const { ctx, calls, skillCalls, emit, runPolicy, disposeAll } = fakeCtx()
    const mode = ref<'always' | 'on-demand' | 'off'>('off')
    const access = ref<'deny' | 'ask' | 'allow'>('allow')
    try {
      mount(ctx, { dataDir: dir, agentTools: mode, agentShelfRead: access } as never)
      await waitFor(() => calls.some(isRoute))
      expect(calls.filter(isTool)).toHaveLength(0)
      expect(skillCalls).toHaveLength(0)
      mode[VOLATILE_WRITE]('always')
      emit('loader/volatile-update', [['agentTools']])
      await waitFor(() => calls.filter(isTool).length === 6)
      const agent = { session: fakeSession([], 'caller') }
      const base = { agent, callId: '1', signal: new AbortController().signal }
      const listCall = await runPolicy({
        ...base,
        name: 'dshnovel_shelf',
        arguments: { action: 'list' },
      })
      expect(listCall.decision).toMatchObject({ kind: 'allow' })
      expect(listCall.guard()).toBeUndefined()
      const removeCall = await runPolicy({
        ...base,
        name: 'dshnovel_shelf',
        arguments: { action: 'remove', bookKey: 'k' },
      })
      expect(removeCall.decision.kind).toBe('ask')
      expect(removeCall.decision.displayReason?.zh).toContain('dshnovel_shelf')
      expect(removeCall.guard(), '审批后同一 exec 命中 pre-execute 记录，权限未变放行').toBeUndefined()
      access[VOLATILE_WRITE]('deny')
      emit('loader/volatile-update', [['agentTools']])
      expect(listCall.guard(), '同一 exec 的 guard 复核当前权限，撤权后拒绝').toContain('未授权')
      const deniedCall = await runPolicy({
        ...base,
        name: 'dshnovel_shelf',
        arguments: { action: 'list' },
      })
      expect(deniedCall.decision).toMatchObject({ kind: 'deny' })
      expect(deniedCall.guard()).toContain('未授权')
      mode[VOLATILE_WRITE]('off')
      emit('loader/volatile-update', [['agentTools']])
      expect(calls.filter((c) => c.kind === 'off-tool')).toHaveLength(6)
    } finally {
      disposeAll()
    }
  })
  it('agentTools=on-demand 且宿主没有 skills：退化为常驻并留痕（不制造不可达工具）', async () => {
    const dir = await makeTempDir('novel-tools-degrade-')
    const { ctx, calls, skillCalls, logs, disposeAll } = fakeCtx({ skills: false })
    try {
      mount(ctx, { dataDir: dir, agentTools: 'on-demand' })
      await waitFor(() => calls.filter(isTool).length === 6)
      expect(
        calls.filter(isTool).every((c) => c.when?.({ agent: {} }) === true),
        '退化路径仍把工具藏起来',
      ).toBe(true)
      expect(skillCalls).toHaveLength(0)
      expect(
        logs.some((l) => l.level === 'warn' && l.args.some((a) => String(a).includes('agentTools=on-demand'))),
        '退化没有留痕',
      ).toBe(true)
    } finally {
      disposeAll()
    }
  })
  it('agentTools = on-demand：工具按需、skill 在场；加载成功后该 agent 才可见', async () => {
    const dir = await makeTempDir('novel-tools-ondemand-')
    const { ctx, calls, skillCalls, emit, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir, agentTools: 'on-demand' })
      await waitFor(() => calls.filter(isTool).length === 6)
      expect(skillCalls.map((s) => s.name)).toEqual(['dshnovel-reading'])
      const gated = calls.filter(isTool)
      const when = must(mustAt(gated, 0).when, '第一枚工具的 when')
      const session = fakeSession([], 'session-1')
      const agent = { session }
      expect(when({ agent })).toBe(false)
      for (const event of skillLoadEvents()) emit('session/event', session, event)
      expect(when({ agent })).toBe(true)
    } finally {
      disposeAll()
    }
  })
  it('用户直调 `/dshnovel-reading`：同会话的 agent 在加载事件落日志后放行', async () => {
    const dir = await makeTempDir('novel-tools-user-invoke-')
    const { ctx, calls, emit, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir, agentTools: 'on-demand' })
      await waitFor(() => calls.filter(isTool).length === 6)
      const when = must(mustAt(calls.filter(isTool), 0).when, '第一枚工具的 when')
      const session = fakeSession([], 'session-1')
      const agent = { session }
      expect(when({ agent })).toBe(false)
      emit('session/event', session, userSkillInvocationEvent())
      expect(when({ agent })).toBe(true)
    } finally {
      disposeAll()
    }
  })
  it('agentTools 热切：判据当场换答案，skill 跟着挂上 / 摘下（page 活值）', async () => {
    const dir = await makeTempDir('novel-tools-live-')
    const { ctx, calls, skillCalls, logs, emit, disposeAll } = fakeCtx()
    const mode = ref<'always' | 'on-demand' | 'off'>('always')
    try {
      mount(ctx, { dataDir: dir, agentTools: mode } as never)
      await waitFor(() => calls.filter(isTool).length === 6)
      const when = must(mustAt(calls.filter(isTool), 0).when, '第一枚工具的 when')
      expect(skillCalls, 'always 档不挂 skill').toHaveLength(0)
      expect(when({ agent: {} })).toBe(true)
      mode[VOLATILE_WRITE]('off')
      emit('loader/volatile-update', [['agentTools']])
      expect(when({ agent: {} }), '切到 off 判据没当场换').toBe(false)
      mode[VOLATILE_WRITE]('on-demand')
      emit('loader/volatile-update', [['agentTools']])
      expect(
        skillCalls.map((s) => s.name),
        '切到按需后 skill 没挂上',
      ).toEqual(['dshnovel-reading'])
      const session = fakeSession([], 'session-1')
      const agent = { session }
      expect(when({ agent })).toBe(false)
      for (const event of skillLoadEvents()) emit('session/event', session, event)
      expect(when({ agent })).toBe(true)
      mode[VOLATILE_WRITE]('always')
      emit('loader/volatile-update', [['agentTools']])
      expect(skillCalls, '切回常驻后 skill 没摘').toHaveLength(0)
      expect(when({ agent }), '常驻档应放行所有人').toBe(true)
      expect(logs.some((l) => l.args.some((a) => String(a).includes('配置热更: agentTools')))).toBe(true)
    } finally {
      disposeAll()
    }
  })
  it('新宿主（有 include）：工具进分面注册表并按 agent 定可见集，加载日志落档后当场重算，卸载撤销包含', async () => {
    const dir = await makeTempDir('novel-tools-generation-')
    const { ctx, calls, emit, agents, includedRegistries, disposeAll } = fakeCtx({ generationTools: true })
    agents.push({ session: fakeSession([], 's-existing') })
    const loadedExisting = { session: fakeSession(skillLoadEvents(), 's-loaded') }
    agents.push(loadedExisting)
    try {
      mount(ctx, { dataDir: dir, agentTools: 'on-demand' })
      await waitFor(() => includedRegistries().length === 1)
      expect(includedRegistries(), '新宿主应走 include 那条投递路径').toHaveLength(1)
      expect(calls.filter(isTool), '新路径不再经 ctx.tools.register').toHaveLength(0)
      const registry = must(includedRegistries()[0], '分面注册表') as unknown as {
        getAll(agent?: object): readonly { name: string }[]
      }
      // 未定值的目录视图列全部（限制与目录可以点名），带 agent 的行一格都没有。
      expect(registry.getAll()).toHaveLength(6)
      const existing = mustAt(agents, 0)
      expect(registry.getAll(existing), '未加载 skill 的既有 agent 看不见').toEqual([])
      expect(
        registry.getAll(loadedExisting).map((tool) => tool.name),
        '重启 / 热挂载后从会话日志恢复已加载状态',
      ).toHaveLength(6)

      // 新 agent 到场即定值（维护期从日志恢复：空日志 = 不可见）
      const fresh = { session: fakeSession([], 's-fresh') }
      agents.push(fresh)
      emit('agent/created', { agent: fresh })
      await tick()
      expect(registry.getAll(fresh)).toEqual([])

      // skill 加载事件落日志 = 让这一行可见：当场重算，其余行不受影响
      for (const event of skillLoadEvents()) emit('session/event', fresh.session, event)
      expect(registry.getAll(fresh).map((tool) => tool.name)).toHaveLength(6)
      expect(registry.getAll(fresh).map((tool) => tool.name)).toContain('dshnovel_search')
      expect(registry.getAll(existing), '只重算那一格').toEqual([])

      disposeAll()
      expect(includedRegistries(), '卸载应撤销包含').toHaveLength(0)
    } finally {
      disposeAll()
    }
  })
  it('dispose：书架防抖写落地（宿主重启前的最后一条进度不许丢在窗口里）', async () => {
    const dir = await makeTempDir('novel-flush-')
    const { ctx, calls, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir, agentTools: 'always', agentShelfWrite: 'allow' })
      await waitFor(() => calls.filter((c) => c.kind === 'tool').length === 6)
      const shelf = must(
        calls.find((c): c is CallOf<'tool'> => isTool(c) && c.tool.name === 'dshnovel_shelf'),
        'dshnovel_shelf 工具',
      ).tool
      // **冻结防抖窗口**再写入：定时器一旦被假造，100ms 那笔永远不会自己到点——此后文件只可能由
      // 「卸载即落盘」写出来。旧口径靠 wall-clock 判（6×10ms 压在 100ms 窗口内），负载下会抖：
      // 慢机器上窗口先到点，断言的就不是这条性质了。setImmediate 留给真实 I/O 轮询。
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      // 工具体只从 exec.signal 取取消位（可选链，同 tests/tools）：按位置交一份最小面即可
      await shelf.execute({ action: 'add', bookKey: 'k', title: '书', sourceId: 's' }, {
        agent: { id: 'caller' },
        signal: new AbortController().signal,
      } as never)
      await shelf.execute({ action: 'save_progress', bookKey: 'k', chapterIndex: 7, offsetRatio: 0.5 }, {
        agent: { id: 'caller' },
        signal: new AbortController().signal,
      } as never)
      disposeAll() // 立刻卸载
      const file = path.join(dir, 'shelf.json')
      for (let i = 0; i < 2000 && !existsSync(file); i++) await new Promise((r) => setImmediate(r))
      expect(existsSync(file), '卸载后防抖窗口里的进度没有落盘（flush 未接线）').toBe(true)
      const onDisk: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
      expect(firstProgressOf(onDisk)).toMatchObject({ chapterIndex: 7, offsetRatio: 0.5 })
    } finally {
      vi.useRealTimers()
      disposeAll()
    }
  })
  it.each(['effect', 'fiber'])('ready 前 %s 卸载：不建服务、不注册也不漏，不把卸载取消当真故障', async (source) => {
    const dir = await makeTempDir('novel-entry2-')
    const { ctx, calls, disposeAll } = fakeCtx()
    const unloading = new AbortController()
    if (source === 'fiber') ctx.fiber = { signal: unloading.signal }
    const create = vi.spyOn(ReadingService, 'create').mockRejectedValue(new Error('unexpected create'))
    const errors: unknown[][] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args)
    })
    try {
      mount(ctx, { dataDir: dir })
      // 新 Cordis 进入 UNLOADING 时同步中止旧信号，effect 清理可能还在等其他任务。
      if (source === 'fiber') unloading.abort()
      else disposeAll()
      await tick(300) // 等过 ready 窗口，确认之后也不会补注册
      expect(calls.filter((c) => c.kind === 'route')).toHaveLength(0)
      expect(calls.filter((c) => c.kind === 'tool')).toHaveLength(0)
      expect(create, '卸载已取消创建，不该再进入 ReadingService.create').not.toHaveBeenCalled()
      expect(errors, '卸载取消按正常收尾处理，不打错误日志').toEqual([])
      expect(await fs.readdir(dir), '卸载取消后不碰数据目录').toEqual([])
    } finally {
      create.mockRestore()
      errorSpy.mockRestore()
      disposeAll()
    }
  })
  it('loader/volatile-update：变更路径进日志', async () => {
    const dir = await makeTempDir('novel-volatile-')
    const { ctx, calls, logs, emit, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      emit('loader/volatile-update', [['searchParallel']])
      await waitFor(() => logs.some((l) => l.args.some((a) => String(a).includes('配置热更: searchParallel'))), 1500)
      expect(
        logs.some((l) => l.args.some((a) => String(a).includes('配置热更: searchParallel'))),
        '变更路径没有进日志（volatile 热更在配置页上是静默的）',
      ).toBe(true)
    } finally {
      disposeAll()
    }
  })
  /** 现行 Loader 的载荷是顶层 `string[][]`（0.2.1-rc.2 实测）。这两条钉的是跨版本硬化：
   *  旧代次 / 异形载荷上监听器只许留下可读痕迹，不许把宿主的配置保存派发带崩。 */
  it('loader/volatile-update：字符串载荷不抛、照常留痕', async () => {
    const dir = await makeTempDir('novel-volatile-str-')
    const { ctx, calls, logs, emit, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      expect(() => emit('loader/volatile-update', 'searchParallel')).not.toThrow()
      const hit = () => logs.some((l) => l.args.some((a) => String(a).includes('配置热更: searchParallel')))
      await waitFor(hit, 1500)
      expect(hit(), '字符串载荷没有进日志').toBe(true)
    } finally {
      disposeAll()
    }
  })
  it('loader/volatile-update：混合/嵌套载荷不抛，逐段可读且代理仍会重算', async () => {
    const dir = await makeTempDir('novel-volatile-mixed-')
    const { ctx, calls, logs, emit, disposeAll } = fakeCtx()
    const proxyLines = () => logs.filter((l) => l.args.some((a) => String(a).includes('出站代理:')))
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      const before = proxyLines().length
      expect(() => emit('loader/volatile-update', [['searchParallel'], 'proxyUrl', ['a', 'b'], 42])).not.toThrow()
      const changedLine = () =>
        logs.some((l) => l.args.some((a) => String(a) === '配置热更: searchParallel, proxyUrl, a.b, 42'))
      await waitFor(changedLine, 1500)
      expect(changedLine(), '混合载荷的路径没有逐段留痕').toBe(true)
      await waitFor(() => proxyLines().length > before, 1500)
      expect(proxyLines().length, '字符串形态的顶层 proxyUrl 没触发热更重算').toBe(before + 1)
    } finally {
      disposeAll()
    }
  })
  it('代理留痕脱敏：初始与 volatile 热更都不回显 userinfo 密码', async () => {
    const dir = await makeTempDir('novel-proxy-log-')
    const { ctx, calls, logs, emit, disposeAll } = fakeCtx()
    const proxyLines = () => logs.filter((l) => l.args.some((a) => String(a).includes('出站代理:')))
    try {
      mount(ctx, { dataDir: dir, proxyUrl: 'http://user:pass@127.0.0.1:9' })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      await waitFor(() => proxyLines().length >= 1)
      emit('loader/volatile-update', [['proxyUrl']])
      await waitFor(() => proxyLines().length >= 2, 1500)
      expect(proxyLines().length, '初始与热更各应留一条代理日志').toBeGreaterThanOrEqual(2)
      for (const l of proxyLines()) {
        expect(
          l.args.some((a) => String(a).includes('pass')),
          '代理日志漏出 userinfo 密码',
        ).toBe(false)
        expect(l.args.some((a) => String(a).includes('***@127.0.0.1:9'))).toBe(true)
      }
    } finally {
      disposeAll()
    }
  })
  it('dispose：volatile 监听随 effect 摘除（卸载后 emit 不再留痕）', async () => {
    const dir = await makeTempDir('novel-volatile-off-')
    const { ctx, calls, logs, emit, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      emit('loader/volatile-update', [['searchParallel']])
      await waitFor(() => logs.some((l) => l.args.some((a) => String(a).includes('配置热更: searchParallel'))), 1500)
      disposeAll()
      // sink 随卸载复位回 console：残留的监听会走 console.info 而不是假宿主 logger，故盯那一腿。
      const seen: string[] = []
      const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
        seen.push(args.map(String).join(' '))
      })
      try {
        emit('loader/volatile-update', [['searchParallel']])
      } finally {
        spy.mockRestore()
      }
      expect(
        seen.filter((line) => line.includes('配置热更')),
        '卸载后 on 的 disposer 没摘 handler，监听仍在留痕',
      ).toEqual([])
    } finally {
      disposeAll()
    }
  })
  it('ctx.on 缺失时 apply 抛错但不锁死 applied（监听注册排在守卫置位之前）', async () => {
    const dir = await makeTempDir('novel-volatile-no-on-')
    const bad = fakeCtx()
    bad.ctx.on = undefined
    expect(() => mount(bad.ctx, { dataDir: dir })).toThrow(/on is not a function/)
    const good = fakeCtx()
    try {
      mount(good.ctx, { dataDir: dir })
      await waitFor(() => good.calls.some((c) => c.kind === 'route'))
      expect(good.calls.filter((c) => c.kind === 'route')).toHaveLength(1)
    } finally {
      good.disposeAll()
    }
  })
  it('初始化失败（dataDir 指向文件）：不炸、零注册', async () => {
    // mkdtemp 建目录再换成文件：Date.now() 命名在同一毫秒内会撞已存在路径（writeFile EEXIST）
    const dir = await makeTempDir('novel-entry3-')
    await fs.rmdir(dir)
    const file = dir
    await fs.writeFile(file, 'not a dir', 'utf8')
    const { ctx, calls, disposeAll } = fakeCtx()
    try {
      mount(ctx, { dataDir: file })
      await tick(200)
      expect(calls.filter((c) => c.kind === 'route')).toHaveLength(0)
      expect(calls.filter((c) => c.kind === 'tool')).toHaveLength(0)
    } finally {
      disposeAll()
    }
  })
  it('双重启用防御：第二次 apply 零注册；dispose 后可再注册（HMR 复位）', async () => {
    const dir = await makeTempDir('novel-entry4-')
    const a = fakeCtx()
    const c = fakeCtx()
    try {
      mount(a.ctx, { dataDir: dir })
      await waitFor(() => a.calls.some((x) => x.kind === 'route'))
      expect(a.calls.filter((x) => x.kind === 'route')).toHaveLength(1)
      const b = fakeCtx()
      mount(b.ctx, { dataDir: dir }) // 双启用（bundles+插槽）
      await tick(150)
      expect(b.calls.filter((x) => x.kind === 'route')).toHaveLength(0) // 被防御拦下
      a.disposeAll()
      await tick()
      mount(c.ctx, { dataDir: dir }) // HMR：旧实例已卸载
      await waitFor(() => c.calls.some((x) => x.kind === 'route'))
      expect(c.calls.filter((x) => x.kind === 'route')).toHaveLength(1) // 标志已复位，可注册
    } finally {
      a.disposeAll()
      c.disposeAll()
    }
  })

  /** 日志缝的运行时 adapter 是**双腿**：宿主 `ctx.logger` 只进 ring buffer 且默认级别吞 warn，
   *  只走那条腿本机 stdout 就看不见了。这条用例同时钉两件事——组合根真的装了 sink（漏装的话缝
   *  一路走缺省 console，其余用例照样全绿），以及两条腿收到的是同一条消息。 */
  it('apply：运行时 logger adapter 双腿装上了（console 与 ctx.logger 各收到一条）', async () => {
    const dir = await makeTempDir('novel-log-')
    const a = fakeCtx()
    const b = fakeCtx()
    const seen: unknown[][] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      seen.push(args)
    })
    try {
      mount(a.ctx, { dataDir: dir })
      expect(seen, '装 adapter 这一步本身不该吭声').toEqual([])
      expect(a.logs, '装 adapter 这一步本身不该吭声').toEqual([])
      mount(b.ctx, { dataDir: dir }) // 第二次撞双重启用守卫 → 经缝发一条 error（warn 会被宿主级别闸吞掉）
      expect(seen, 'console 腿没收到（stdout 变暗）').toHaveLength(1)
      const errorArgs = mustAt(seen, 0)
      expect(errorArgs[0]).toBe('[dsh-novel]')
      expect(String(errorArgs[1])).toContain('duplicate apply ignored')
      expect(a.logs).toHaveLength(1)
      const errorLog = mustAt(a.logs, 0)
      expect(errorLog).toMatchObject({ name: 'dsh-novel', level: 'error' })
      expect(errorLog.args).toEqual(['[dsh-novel]', expect.stringContaining('duplicate apply ignored')])
    } finally {
      spy.mockRestore()
      a.disposeAll()
      b.disposeAll()
    }
  })

  /** `named.error` 腿 + `hostArgs()` 成形层的钉子：缝把前缀当首参、消息本体与尾随 Error 按 rest 递，
   *  组合根的 adapter 用 `hostArgs(a)` 成形后才喂得进宿主的「format + rest」severity 方法。假面的
   *  severity 签名是 `(...args: unknown[])`、不塌缩 Error，所以只有这条能验出「Error 已转成形」——
   *  有人把 `hostArgs(a)` 换回 `...a`，logger 腿收到的仍是 Error 实例（真机上会塌成 `{}`），这里就红。 */
  it('apply：log.error 尾随的 Error 在 logger 腿被 hostArgs 成形为文本', async () => {
    const dir = await makeTempDir('novel-log-error-')
    const a = fakeCtx()
    const seen: unknown[][] = []
    const err = new Error('boom')
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      seen.push(args)
    })
    try {
      mount(a.ctx, { dataDir: dir }) // 组合根把双腿 adapter 装进模块级 sink
      log.error('x', err) // 经缝 → adapter.error 腿
      const shaped = must(
        a.logs.find((l) => l.level === 'error'),
        'logger 腿没收到 error',
      )
      expect(shaped.args[0]).toBe('[dsh-novel]') // format 位是缝缀的前缀
      expect(shaped.args[1]).toBe('x')
      expect(shaped.args[2]).not.toBeInstanceOf(Error) // 换回 `...a` 时这里红：Error 未成形
      expect(typeof shaped.args[2], 'Error 应被转成形为文本').toBe('string')
      expect(String(shaped.args[2])).toContain('boom')
      // console 腿收到同一条（前缀 + 消息本体 + **原样 Error**：成形只发生在 logger 腿）
      expect(seen).toHaveLength(1)
      const errorArgs = mustAt(seen, 0)
      expect(errorArgs[0]).toBe('[dsh-novel]')
      expect(errorArgs[1]).toBe('x')
      expect(errorArgs[2]).toBe(err)
    } finally {
      spy.mockRestore()
      setLogSink(console) // 复位模块级 sink，别把这条 adapter 漏给后续用例
      a.disposeAll()
    }
  })

  it('dispose：日志 sink 复位到 console（模块级单点不指向已卸载实例）', async () => {
    const dir = await makeTempDir('novel-log-dispose-')
    const a = fakeCtx()
    mount(a.ctx, { dataDir: dir })
    a.disposeAll()
    const seen: unknown[][] = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      seen.push(args)
    })
    try {
      log.warn('after dispose')
      expect(seen).toHaveLength(1)
      const warnArgs = mustAt(seen, 0)
      expect(warnArgs[0]).toBe('[dsh-novel]')
      expect(String(warnArgs[1])).toBe('after dispose')
    } finally {
      spy.mockRestore()
    }
  })

  it('ready 后注册失败：经日志缝留痕，且不带重复的满名', async () => {
    const dir = await makeTempDir('novel-log-register-')
    const a = fakeCtx()
    a.ctx.webServer.register = () => {
      throw new Error('register boom')
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      mount(a.ctx, { dataDir: dir })
      await waitFor(() => a.logs.some((l) => l.level === 'error'))
      const hit = must(
        a.logs.find((l) => l.level === 'error'),
        'logger 腿的 error 留痕',
      )
      expect(String(hit.args[1])).toContain('/novel-api routes registration failed')
      expect(String(hit.args[1])).not.toContain('dsh-novel: /novel-api routes')
      expect(hit.args[2]).not.toBeInstanceOf(Error) // logger 腿同样过 hostArgs 成形
    } finally {
      spy.mockRestore()
      a.disposeAll()
    }
  })

  it('ctx.logger 缺失时 apply 抛错但不锁死 applied（下一次 apply 仍能注册）', async () => {
    const dir = await makeTempDir('novel-log-nologger-')
    const bad = fakeCtx()
    bad.ctx.logger = () => {
      throw new Error('no logger')
    }
    expect(() => mount(bad.ctx, { dataDir: dir })).toThrow(/no logger/)
    const good = fakeCtx()
    try {
      mount(good.ctx, { dataDir: dir })
      await waitFor(() => good.calls.some((c) => c.kind === 'route'))
      expect(good.calls.filter((c) => c.kind === 'route')).toHaveLength(1)
    } finally {
      good.disposeAll()
    }
  })

  const authenticationKeys = ['connection.authentication', 'connection:authentication'] as const
  it.each(authenticationKeys)('/novel-api 仅提供 %s 时按调用者身份准入', async (authenticationKey) => {
    const dir = await makeTempDir('novel-entry-identity-')
    // options 由用例持有：准入面可以中途接上/摘掉，验「缺席只留 fence」与「在场按凭据判」两条腿。
    const options: { connection?: FakeConnection; authenticationKey: typeof authenticationKey } = { authenticationKey }
    let admission: unknown = { rejection: 401 }
    let broken = false
    const seenRequests: Array<{ headers: IncomingMessage['headers']; url?: string }> = []
    const connection: FakeConnection = {
      admit: (request) => {
        seenRequests.push(request)
        if (broken) throw new Error('准入面坏了')
        return admission
      },
    }
    const { ctx, calls, logs, disposeAll, setConnection, bareAdmitCalls } = fakeCtx(options)
    let server: http.Server | null = null
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      const route = must(calls.find(isRoute), '/novel-api 路由注册').route
      // 声明面：本仓自己准入；宿主若替我们挡匿名请求，curl 与健康检查就不再是契约里的形状。
      expect(route).toMatchObject({ kind: 'prefix', path: '/novel-api', auth: 'anonymous' })
      const srv = http.createServer((req, res) => {
        void Promise.resolve(route.handler(req, res)).catch(() => {
          /* handler 内部已兜底 */
        })
      })
      server = srv
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      const address = srv.address()
      if (address === null || typeof address === 'string') throw new Error('测试服务器没有取到监听地址')
      const url = `http://127.0.0.1:${address.port}/novel-api`

      // 准入面缺席（老宿主 / 没挂 Connection 的组合）：只按来源 fence，健康检查照旧 200
      expect((await fetch(url)).status).toBe(200)

      setConnection(connection)
      // 请求头与路径必须完整透传进 admit（宿主可能同时看 cookie / authorization / url）
      admission = { rejection: 401 }
      expect(
        (
          await fetch(`${url}/shelf?probe=1`, {
            headers: { authorization: 'Bearer test-token', cookie: 'dsh=1' },
          })
        ).status,
      ).toBe(200)
      // 准入面在且用的是**注入门禁内**的那一份句柄：裸读（`ctx.get`）在真宿主上一调就抛，
      // 所以这里恒为 0 才是「身份门真的接上了」的读数（见 `connectionOf`）。
      expect(bareAdmitCalls(), '准入面被裸读调解了').toBe(0)
      expect(seenRequests.at(-1)?.headers.authorization).toBe('Bearer test-token')
      expect(seenRequests.at(-1)?.headers.cookie).toBe('dsh=1')
      expect(seenRequests.at(-1)?.url).toContain('/shelf?probe=1')

      // 无凭据 / 凭据无效 / 占位 `{ peer: undefined, rejection }`：当成本机调用放行——来源判据仍是同源 fence 的活
      admission = { rejection: 403 }
      expect((await fetch(url)).status).toBe(200)
      admission = { peer: undefined, rejection: 401 }
      expect((await fetch(url)).status).toBe(200)

      // 放行后仍要过同源 fence：跨源 Origin 一样拦成 403
      expect((await fetch(url, { headers: { origin: 'https://evil.example' } })).status).toBe(403)

      // 有凭据：只放 owner（owner 也受同源 fence 约束）
      admission = { peer: { principal: { kind: 'owner' } } }
      expect((await fetch(url)).status).toBe(200)
      expect((await fetch(url, { headers: { origin: 'https://evil.example' } })).status).toBe(403)

      admission = { peer: { principal: { kind: 'share-viewer' } } }
      const denied = await fetch(url)
      expect(denied.status).toBe(403)
      expect(denied.headers.get('cache-control')).toBe('no-store')
      const deniedBody = (await denied.json()) as { ok: boolean; error: { code: string; message: string } }
      expect(deniedBody).toMatchObject({ ok: false, error: { code: 'Forbidden' } })
      expect(deniedBody.error.message).toContain('拥有者')

      // 有对端但读不出身份：不猜，照拒
      admission = { peer: {} }
      expect((await fetch(url)).status).toBe(403)

      // 准入面返回未知形状（null / 空对象 / 占位 undefined / Promise）：全部 503 + no-store + error 留痕
      for (const bad of [
        null,
        {},
        { rejection: undefined },
        Promise.resolve({ peer: { principal: { kind: 'owner' } } }),
      ]) {
        const beforeErrors = logs.filter((entry) => entry.level === 'error').length
        admission = bad
        const res = await fetch(url)
        expect(res.status).toBe(503)
        expect(res.headers.get('cache-control')).toBe('no-store')
        const body = (await res.json()) as { ok: boolean; error: { code: string } }
        expect(body).toMatchObject({ ok: false, error: { code: 'Unavailable' } })
        expect(logs.filter((entry) => entry.level === 'error').length).toBe(beforeErrors + 1)
      }

      // 准入面抛错：503 + no-store + error 留痕
      const beforeThrowErrors = logs.filter((entry) => entry.level === 'error').length
      broken = true
      const unavailable = await fetch(url)
      expect(unavailable.status).toBe(503)
      expect(unavailable.headers.get('cache-control')).toBe('no-store')
      const unavailableBody = (await unavailable.json()) as { ok: boolean; error: { code: string } }
      expect(unavailableBody).toMatchObject({ ok: false, error: { code: 'Unavailable' } })
      expect(logs.filter((entry) => entry.level === 'error').length).toBe(beforeThrowErrors + 1)

      // 准入面中途卸装：回到仅同源 fence，本机请求恢复 200
      setConnection(undefined)
      expect((await fetch(url)).status).toBe(200)
    } finally {
      if (server !== null) {
        const srv = server
        await new Promise<void>((r) => {
          srv.close(() => r())
        })
      }
      disposeAll()
    }
  })

  it('/novel-api 身份门（旧宿主）：没有可注入的认证子服务时，裸读的准入面仍按凭据判身份', async () => {
    const dir = await makeTempDir('novel-entry-identity-bare-')
    let admission: unknown = { peer: { principal: { kind: 'share-viewer' } } }
    const seen: Array<{ headers: IncomingMessage['headers']; url?: string }> = []
    const connection: FakeConnection = {
      admit: (request) => {
        seen.push(request)
        return admission
      },
    }
    // `connection` 在，但 `connection.authentication` 没有 → 注入面永远等不齐，本仓必须退回裸读而不是恒 503。
    const { ctx, calls, disposeAll } = fakeCtx({ connection, oldHostConnection: true })
    let server: http.Server | null = null
    try {
      mount(ctx, { dataDir: dir })
      await waitFor(() => calls.some((c) => c.kind === 'route'))
      const route = must(calls.find(isRoute), '/novel-api 路由注册').route
      const srv = http.createServer((req, res) => {
        void Promise.resolve(route.handler(req, res)).catch(() => {
          /* handler 内部已兜底 */
        })
      })
      server = srv
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      const address = srv.address()
      if (address === null || typeof address === 'string') throw new Error('测试服务器没有取到监听地址')
      const url = `http://127.0.0.1:${address.port}/novel-api`

      // 非 owner 照拒：说明裸读拿到的是真句柄（注入缺席不等于身份门坏掉）
      expect((await fetch(url, { headers: { authorization: 'Bearer legacy' } })).status).toBe(403)
      expect(seen.at(-1)?.headers.authorization, '请求头应透传进裸读得到的 admit').toBe('Bearer legacy')

      admission = { rejection: 401 }
      expect((await fetch(url)).status).toBe(200)
    } finally {
      if (server !== null) {
        const srv = server
        await new Promise<void>((r) => {
          srv.close(() => r())
        })
      }
      disposeAll()
    }
  })

  it('/novel-api 在真实 Cordis 重启后只保留新路由，仍通过 connection:authentication 校验身份', async () => {
    const dir = await makeTempDir('novel-entry-identity-cordis04-')
    const registeredRoutes: FakeRoute[] = []
    class FakeHostConnection extends Service {
      constructor(ctx: Context) {
        super(ctx, 'connection')
      }
      admit(request: { headers: IncomingMessage['headers'] }): unknown {
        // 复刻宿主 Connection：内部读关联服务 `this.authentication`（由 Cordis 归一化为 `connection:authentication`），
        // 未注入的子作用域调这里会抛 `cannot get property "connection:authentication" without inject`。
        const auth = (
          this as unknown as {
            authentication?: { authenticate: (r: { headers: IncomingMessage['headers'] }) => unknown }
          }
        ).authentication
        return auth?.authenticate(request)
      }
    }
    const root = new Context()
    root.provide('webServer', {
      register: (route: FakeRoute) => {
        registeredRoutes.push(route)
        return () => {
          const idx = registeredRoutes.indexOf(route)
          if (idx !== -1) registeredRoutes.splice(idx, 1)
        }
      },
    })
    root.provide('tools', {
      register: () => () => undefined,
      guard: () => () => undefined,
    })
    // 宿主由独立兄弟插件 fiber 以冒号注册关联子服务（挂在 root 上会绕过兄弟隔离）。
    await root.use({
      name: 'host-auth-provider',
      apply(ctx) {
        ctx.provide('connection:authentication', {
          authenticate: (req: { headers: IncomingMessage['headers'] }) =>
            req.headers.authorization === 'Bearer guest'
              ? { peer: { principal: { kind: 'share-viewer' } } }
              : { rejection: 401 },
        })
      },
    })
    await root.use({
      name: 'host-connection-provider',
      inject: ['connection:authentication'],
      apply(ctx) {
        new FakeHostConnection(ctx)
      },
    })

    // 正控：只注入 connection、未注入 connection:authentication 的 fiber 裸读 connection 调 admit 必抛。
    let bareError: unknown = null
    await root.use({
      name: 'bare-connection-probe',
      inject: ['connection'],
      apply(ctx) {
        const bare = ctx.get('connection') as FakeConnection | undefined
        try {
          bare?.admit({ headers: {} })
        } catch (error) {
          bareError = error
        }
      },
    })

    const fiber = root.use({ name, inject, apply }, { dataDir: dir })
    let server: http.Server | null = null
    try {
      await fiber
      await waitFor(() => registeredRoutes.length > 0)
      expect(bareError).toBeInstanceOf(Error)
      expect(String(bareError)).toContain('connection:authentication')
      const previous = registeredRoutes[0]
      const signal = fiber.signal
      const restarting = fiber.restart()
      expect(signal.aborted).toBe(true)
      await restarting
      expect(fiber.signal.aborted).toBe(false)
      await waitFor(() => registeredRoutes.length > 0)
      expect(registeredRoutes).toHaveLength(1)
      const route = must(registeredRoutes[0], '/novel-api 路由注册')
      expect(route).not.toBe(previous)
      const srv = http.createServer((req, res) => {
        void Promise.resolve(route.handler(req, res)).catch(() => {
          /* handler 内部已兜底 */
        })
      })
      server = srv
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      const address = srv.address()
      if (address === null || typeof address === 'string') throw new Error('测试服务器没有取到监听地址')
      const url = `http://127.0.0.1:${address.port}/novel-api`

      expect((await fetch(url, { headers: { authorization: 'Bearer guest' } })).status).toBe(403)
      expect((await fetch(url)).status).toBe(200)
    } finally {
      if (server !== null) {
        const srv = server
        await new Promise<void>((r) => {
          srv.close(() => r())
        })
      }
      await fiber.dispose()
      expect(registeredRoutes).toHaveLength(0)
    }
  })
})
