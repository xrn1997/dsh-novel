import { AGENT_CAPABILITIES, AGENT_KEYS } from '@dsh-novel/shared/config-names.js'
import { vi } from 'vitest'
import type { Mock } from 'vitest'

import type {
  ConfigForms,
  ConfigFormSnapshot,
  SettingsPathOp,
} from '../../packages/client/src/sources/config-settings.js'

export interface Registration {
  name: string
  options: Record<string, unknown>
  component: unknown
}

export interface FakeConfigForms extends ConfigForms {
  entries: string[]
  mutateCalls: Array<{ ns: string; ops: SettingsPathOp[]; revision: number }>
  update(value: Record<string, unknown>, writable?: boolean, notify?: boolean): void
}

export interface FakeConfigFormsOptions {
  /** 解析后的值（schema 缺省 → 宿主基准 → 用户层）：页面的输入框从这一份渲染。 */
  value?: Record<string, unknown>
  /** 出厂值：`unset` 后回到这里，模拟「撤用户层覆盖」而不是删成空。 */
  defaults?: Record<string, unknown>
  /** 用户层覆盖：键在 = 该字段显示「已覆盖」。 */
  user?: Record<string, unknown>
  writable?: boolean
  /** true = `describe` 里没有我们的命名空间（插件未加载的形态）。 */
  missing?: boolean
  /** 一次 `describe` 失败（宿主未挂载设置提供方）。 */
  describeFailure?: string
  /** 下一笔写入被宿主拒绝，表单只返回 false。 */
  mutateFailure?: boolean
}

export interface FakeHost {
  slots: {
    inject: (name: string, fn: () => () => void) => () => void
    register: (options: Record<string, unknown>, component: unknown) => () => void
  }
  layout: { selectPanel: Mock }
  forms?: FakeConfigForms | undefined
  injected: string[]
  registrations: Registration[]
  effects: string[]
}

export function fakeHost(options: { forms?: FakeConfigForms } = {}): FakeHost {
  const injected: string[] = []
  const registrations: Registration[] = []
  const effects: string[] = []
  return {
    injected,
    registrations,
    effects,
    forms: options.forms,
    slots: {
      inject(name: string, fn: () => () => void): () => void {
        injected.push(name)
        return fn()
      },
      register(options: Record<string, unknown>, component: unknown): () => void {
        registrations.push({ name: String(options.name), options, component })
        return () => {}
      },
    },
    layout: { selectPanel: vi.fn() },
  }
}

/** 宿主公开服务边界。外部更新既可主动推送，也可等下一笔被拒后才发布。 */
export function fakeConfigForms(options: FakeConfigFormsOptions = {}): FakeConfigForms {
  // 宿主交回的 `value` 是**解析后的值**（schema 缺省 → 宿主基准 → 用户层）：每个字段都有值，
  // 否则页面会按「空框」判非法。替身照这条语义给一份出厂值，测试只覆盖它关心的字段。
  const factoryDefaults: Record<string, unknown> = {
    searchTimeoutMs: 15000,
    searchParallel: 5,
    jsTimeoutMs: 15000,
    exportDelayMs: 300,
    cacheMaxBytes: 209715200,
    localImportMaxBytes: 52428800,
    proxyUrl: '',
    agentTools: 'off',
    ...Object.fromEntries(AGENT_KEYS.map((name) => [name, AGENT_CAPABILITIES[name].default])),
    ttsDefaultEngine: 'builtin:baidu',
    ttsDefaultRate: 1,
    ttsDefaultVolume: 0.8,
    ttsCacheMaxBytes: 134217728,
    ttsPrefetchParagraphs: 10,
    ttsDirectorEnabled: false,
    ttsDirectorTimeoutMs: 8000,
    ttsDirectorMaxFragments: 40,
  }
  const defaults: Record<string, unknown> = { ...factoryDefaults, ...(options.defaults ?? {}) }
  const value: Record<string, unknown> = { ...defaults, ...(options.value ?? {}) }
  const user: Record<string, unknown> = { ...(options.user ?? {}) }
  let revision = 0
  let writable = options.writable ?? true
  let reject = options.mutateFailure === true
  const listeners = new Set<() => void>()
  const snapshot = (): ConfigFormSnapshot => ({
    status: options.missing ? 'unavailable' : options.describeFailure ? 'loading' : 'ready',
    value: { ...value },
    base: defaults,
    user: { ...user },
    revision,
    writable,
  })
  let held = snapshot()
  const emit = () => {
    held = snapshot()
    for (const listener of listeners) listener()
  }
  const fake: FakeConfigForms = {
    entries: [],
    mutateCalls: [],
    update(patch, canWrite = writable, notify = true) {
      if (Object.keys(patch).length) revision++
      Object.assign(value, patch)
      Object.assign(user, patch)
      writable = canWrite
      if (notify) emit()
    },
    describe: () => ({
      getSnapshot: () => ({ error: options.describeFailure ?? null }),
      subscribe: () => () => {},
      ensure: async () => {},
    }),
    get(ns) {
      fake.entries.push(ns)
      if (ns === 'ui-settings')
        return {
          getSnapshot: () => ({ ...held, value: { enabled: true } }),
          subscribe: () => () => {},
          mutate: async () => false,
        }
      return {
        getSnapshot: () => held,
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        async mutate(ops, expected) {
          fake.mutateCalls.push({ ns, ops: [...ops], revision: expected })
          if (!writable || expected !== revision || reject) {
            reject = false
            emit()
            return false
          }
          for (const op of ops) {
            const field = op.path[0]
            if (!field) continue
            if (op.op === 'set') user[field] = value[field] = op.value
            else {
              Reflect.deleteProperty(user, field)
              value[field] = defaults[field]
            }
          }
          revision++
          emit()
          return true
        },
      }
    },
  }
  return fake
}

export function fakeCtx(h: FakeHost): unknown {
  /** 服务表与宿主跟踪器同形：`ctx.get(name)` 是生产代码唯一合法的可选读法（缺席回 undefined）。
   *  假宿主不实现 `get` 时，`moyuHostPortOf` 的「读失败留痕」会为每一格刷一条错误——
   *  那是假体形状与真契约不同形，不该让生产代码把日志关掉来迁就。 */
  const faces: Record<string, unknown> = { slots: h.slots, layout: h.layout, configForms: h.forms }
  const ctx = {
    ...faces,
    get(name: string): unknown {
      return faces[name]
    },
    effect(fn: () => unknown, label?: string): unknown {
      h.effects.push(String(label))
      return fn()
    },
    inject(deps: string[], callback: (child: unknown) => void): void {
      h.injected.push(...deps)
      if (deps.includes('configForms') && !h.forms) return
      callback(ctx)
    },
  }
  return ctx
}

/**
 * 宿主拆 fiber 的可观察面：把 `ctx.effect` 注册的清理逐个收下，返回「跑完本 fiber 的全部清理」。
 * 生命周期用例共用这一份——宿主会在卸载时跑完 effect 清理，用例要演的就是那一发；别在用例里
 * 各写一套 effect seam（形状漂移没有编译信号，只会变成假红 / 假绿）。
 */
export function fiberCleanupOf(ctx: unknown): () => void {
  const seam = ctx as { effect: (fn: () => unknown, label?: string) => unknown }
  const disposers: Array<() => void> = []
  const effect = seam.effect
  seam.effect = (fn, label) => {
    const out = effect(fn, label)
    if (typeof out === 'function') disposers.push(out as () => void)
    return out
  }
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
