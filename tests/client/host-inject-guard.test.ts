// @vitest-environment jsdom
/**
 * 宿主服务访问的注入纪律回归（用户症状：侧栏「小说」入口消失）。
 *
 * 根因形态：cordis 的服务跟踪器对**属性访问**执行注入门禁——插件 fiber 的 `inject` 未声明的服务，
 * `ctx.<name>` 直接抛「cannot get property "…" without inject」（@deepseek-ai/cordis 的
 * ReflectService.handler.get）；合法的可选读法是 `ctx.get(name)`（走服务表、无注入要求）。
 * 曾有一处 `moyuHostPortOf` 属性访问 `ctx.remote`，在 apply 期炸掉整个 client fiber，宿主回收
 * 已注册的侧栏槽位——入口随之消失。本文件用**真 cordis Context** 复刻跟踪器语义（fake ctx 是普通
 * 对象，永远抓不到这类越权），钉住两条：服务层零抛、apply 注册走完。
 */
import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { apply } from '../../packages/client/src/index.js'
import { speechHost } from '../../packages/client/src/tts/SpeechPlugins.js'
import {
  attachMoyuHost,
  moyuHostPortOf,
  moyuHostStore,
  resetMoyuHostForTests,
  watchMoyuHostServices,
  watchMoyuLaunchFaces,
} from '../../packages/client/src/moyu/host.js'

interface ProbeResult {
  error: unknown
  value: unknown
  injected: string[]
}

/** 真 cordis 跟踪器上下文 + 插件 fiber（inject 与 client 入口同款）：在里面跑被测调用。 */
async function probeUnderTracker(
  body: (ctx: Context) => unknown,
  provide?: Record<string, unknown>,
): Promise<ProbeResult> {
  const root = new Context()
  const injected: string[] = []
  root.reflect.provide('slots', {
    inject: (name: string, fn: () => () => void) => {
      injected.push(name)
      return fn()
    },
    register: () => () => {
      /* 空注册 */
    },
  })
  root.reflect.provide('layout', {
    selectPanel: () => {
      /* 空动作 */
    },
  })
  for (const [name, value] of Object.entries(provide ?? {})) root.reflect.provide(name, value)
  const out: ProbeResult = { error: null, value: undefined, injected }
  root.plugin({
    name: 'probe',
    inject: ['slots', 'layout'],
    apply(ctx) {
      try {
        out.value = body(ctx)
      } catch (e) {
        out.error = e
      }
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  return out
}

describe('宿主服务注入纪律（真 cordis 跟踪器）', () => {
  it('moyuHostPortOf 在跟踪器上下文上零抛，缺席的服务面留 undefined', async () => {
    const out = await probeUnderTracker((ctx) => moyuHostPortOf(ctx))
    expect(out.error).toBeNull()
    const port = out.value as {
      uiWorkspace?: unknown
      sessions?: unknown
      workspaces?: unknown
      conversation?: unknown
      inputTriggers?: unknown
      commandUi?: unknown
      pluginNavigation?: unknown
    }
    expect(port.uiWorkspace).toBeUndefined()
    expect(port.sessions).toBeUndefined()
    expect(port.workspaces).toBeUndefined()
    expect(port.conversation).toBeUndefined()
    expect(port.inputTriggers).toBeUndefined()
    expect(port.commandUi).toBeUndefined()
    expect(port.pluginNavigation).toBeUndefined()
  })

  it('机器门正控：未注入的服务名在本 harness 下直接取属性真会抛', async () => {
    const out = await probeUnderTracker((ctx) => {
      void (ctx as unknown as { conversation?: unknown }).conversation
      return 'no-throw'
    })
    // cordis 跟踪器若不再拦属性访问，这枚正控会红——门失效不许静默。
    expect(out.error).not.toBeNull()
  })

  it('可选宿主服务以服务名经服务表读到（workspace 与 conversation 面照常穿透）', async () => {
    const wsFace = { openWorkspace: () => Promise.resolve() }
    const convFace = { input: {} }
    const out = await probeUnderTracker((ctx) => moyuHostPortOf(ctx), {
      uiWorkspace: wsFace,
      conversation: convFace,
    })
    expect(out.error).toBeNull()
    const port = out.value as { uiWorkspace?: unknown; conversation?: unknown }
    expect(port.uiWorkspace).toBe(wsFace)
    expect(port.conversation).toBe(convFace)
  })

  it('同名服务缺席但邻面在场时不许抛（不从邻面钻属性）', async () => {
    const out = await probeUnderTracker((ctx) => moyuHostPortOf(ctx), { uiConversation: { binding: () => undefined } })
    expect(out.error).toBeNull()
    const port = out.value as { uiWorkspace?: unknown; conversation?: unknown }
    expect(port.uiWorkspace).toBeUndefined()
    expect(port.conversation).toBeUndefined()
  })

  it('apply() 在跟踪器上下文上走完注册（侧栏入口不因服务层越权而消失）', async () => {
    resetMoyuHostForTests()
    const out = await probeUnderTracker((ctx) => {
      apply(ctx)
      return 'applied'
    })
    expect(out.error).toBeNull()
    expect(out.value).toBe('applied')
    // 全局面板双注册走完（sidebar.panellist 是入口本体）
    expect(out.injected).toContain('sidebar.panellist')
    expect(out.injected).toContain('main')
    resetMoyuHostForTests()
  })

  it('顶层宿主服务晚到：按名可选注入后并入端口，不依赖舞台挂载重取', async () => {
    resetMoyuHostForTests()
    const root = new Context()
    const sessions = { binding: () => undefined }
    const inputTriggers = { sessionOf: () => undefined }
    const commandUi = { popupFor: () => undefined }
    root.plugin({
      name: 'probe',
      inject: [],
      apply(ctx) {
        const reread = (): ReturnType<typeof moyuHostPortOf> => moyuHostPortOf(ctx)
        attachMoyuHost(reread(), reread)
        watchMoyuHostServices(ctx, reread)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(moyuHostStore.get().port?.sessions).toBeUndefined()
    expect(moyuHostStore.get().port?.inputTriggers).toBeUndefined()
    expect(moyuHostStore.get().port?.commandUi).toBeUndefined()
    root.reflect.provide('sessions', sessions)
    root.reflect.provide('inputTriggers', inputTriggers)
    root.reflect.provide('commandUi', commandUi)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(moyuHostStore.get().port?.sessions).toBe(sessions)
    expect(moyuHostStore.get().port?.inputTriggers).toBe(inputTriggers)
    expect(moyuHostStore.get().port?.commandUi).toBe(commandUi)
    resetMoyuHostForTests()
  })

  it('发射目录分面注入：remote 命名空间就绪后并入端口，缺席不抛（真 cordis 跟踪器）', async () => {
    resetMoyuHostForTests()
    const root = new Context()
    root.reflect.provide('slots', {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: () => () => {
        /* 空注册 */
      },
    })
    root.reflect.provide('layout', {
      selectPanel: () => {
        /* 空动作 */
      },
    })
    root.plugin({
      name: 'probe',
      inject: ['slots', 'layout'],
      apply(ctx) {
        attachMoyuHost(moyuHostPortOf(ctx), () => moyuHostPortOf(ctx))
        watchMoyuLaunchFaces(ctx)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(moyuHostStore.get().port?.agentPresets).toBeUndefined()

    const presetsFace = {
      list: async () => ({ ok: true as const, value: { presets: [] } }),
      select: async () => ({ ok: true as const, value: undefined }),
    }
    const permissionFace = { catalog: async () => ({ ok: true as const, value: { options: [], defaultPreset: 'x' } }) }
    const modelsFace = { catalog: async () => ({ ok: true as const, value: { groups: [] } }) }
    const sessionFace = {
      // 旧宿主的模型目录口：新宿主把它搬到 `remote.models`，桥仍要留着（缺席只让模型 chip 隐藏）。
      modelCatalog: async () => ({ ok: true as const, value: { groups: [] } }),
      selectModel: async () => ({ ok: true as const, value: undefined }),
    }
    root.reflect.provide('remote', {
      agentPresets: presetsFace,
      permissionPresets: permissionFace,
      models: modelsFace,
      session: sessionFace,
    })
    root.reflect.provide('remote.agentPresets', presetsFace)
    root.reflect.provide('remote.permissionPresets', permissionFace)
    root.reflect.provide('remote.models', modelsFace)
    root.reflect.provide('remote.session', sessionFace)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(moyuHostStore.get().port?.agentPresets).toBeDefined()
    expect(moyuHostStore.get().port?.permissionPresets).toBeDefined()
    expect(moyuHostStore.get().port?.modelsRemote).toBeDefined()
    expect(moyuHostStore.get().port?.sessionRemote).toBeDefined()
    // 旧宿主的目录口应一起桥过来，且调用仍能落到原服务上
    expect(await moyuHostStore.get().port?.sessionRemote?.modelCatalog?.(), '旧宿主的目录口应一起桥过来').toEqual({
      ok: true,
      value: { groups: [] },
    })
    resetMoyuHostForTests()
  })

  it('真实 Cordis 按冒号注册关联服务时，摸鱼目录和插件管理可用', async () => {
    resetMoyuHostForTests()
    speechHost.set({ manager: undefined, navigation: undefined })
    class FakeRemoteService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'remote')
      }
    }
    const root = new Context()
    root.reflect.provide('slots', {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: () => () => {
        /* 空注册 */
      },
    })
    root.reflect.provide('layout', {
      selectPanel: () => {
        /* 空动作 */
      },
    })
    const presetsFace = {
      list: async () => ({ ok: true as const, value: { presets: [] } }),
      select: async () => ({ ok: true as const, value: undefined }),
    }
    const permissionFace = { catalog: async () => ({ ok: true as const, value: { options: [], defaultPreset: 'x' } }) }
    const modelsFace = { catalog: async () => ({ ok: true as const, value: { groups: [] } }) }
    const sessionFace = { selectModel: async () => ({ ok: true as const, value: undefined }) }
    const pluginManagerFace = {
      listBundles: async () => ({ ok: true as const, value: [] }),
      inspect: async () => ({ ok: false as const, error: { message: 'noop' } }),
      installBundle: async () => ({ ok: false as const, error: { message: 'noop' } }),
      removeBundle: async () => ({ ok: false as const, error: { message: 'noop' } }),
      setBundleEnabled: async () => ({ ok: false as const, error: { message: 'noop' } }),
    }
    // 宿主由独立兄弟插件 fiber 以冒号注册全部关联子服务（挂在 root 上会绕过兄弟隔离）。
    root.plugin({
      name: 'host-remote-provider',
      apply(ctx) {
        new FakeRemoteService(ctx)
        ctx.provide('remote:agentPresets', presetsFace)
        ctx.provide('remote:permissionPresets', permissionFace)
        ctx.provide('remote:models', modelsFace)
        ctx.provide('remote:session', sessionFace)
        ctx.provide('remote:pluginManager', pluginManagerFace)
      },
    })

    // 正控：未声明 remote:agentPresets 注入的 fiber 经 remote 追踪代理取子属性必须抛。
    let uninjectedError: unknown = null
    root.plugin({
      name: 'uninjected-probe',
      inject: ['remote'],
      apply(ctx) {
        try {
          void (ctx as unknown as { remote: { agentPresets?: unknown } }).remote.agentPresets
        } catch (error) {
          uninjectedError = error
        }
      },
    })

    const fiber = root.plugin({
      name: 'novel-client-04',
      inject: ['slots', 'layout'],
      apply(ctx) {
        apply(ctx)
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(uninjectedError).toBeInstanceOf(Error)
    expect(String(uninjectedError)).toContain('remote:agentPresets')
    expect(moyuHostStore.get().port?.agentPresets).toBeDefined()
    expect(moyuHostStore.get().port?.permissionPresets).toBeDefined()
    expect(moyuHostStore.get().port?.modelsRemote).toBeDefined()
    expect(moyuHostStore.get().port?.sessionRemote).toBeDefined()
    expect(speechHost.get().manager).toBe(pluginManagerFace)
    await fiber.dispose()
    speechHost.set({ manager: undefined, navigation: undefined })
    resetMoyuHostForTests()
  })

  it.each(['.', ':', '两种'] as const)('宿主支持 %s 分隔的服务名时只接入一次摸鱼目录和插件管理', (separator) => {
    resetMoyuHostForTests()
    speechHost.set({ manager: undefined, navigation: undefined })
    const manager = {
      listBundles: async () => ({ ok: true as const, value: [] }),
    }
    let reads = 0
    const remote = {
      agentPresets: {},
      permissionPresets: {},
      models: {},
      session: {},
      get pluginManager() {
        reads++
        return manager
      },
    }
    const available = (key: string) => separator === '两种' || !key.includes(separator === '.' ? ':' : '.')
    const effects: Array<() => void> = []
    const makeStrictScope = (): Record<string, unknown> => ({
      slots: {
        inject: (_name: string, fn: () => () => void) => fn(),
        register: () => () => undefined,
      },
      layout: { selectPanel: () => undefined },
      remote,
      get: (key: string) => (key.startsWith('remote:') && available(key) ? {} : undefined),
      effect: (run: () => unknown) => {
        const off = run()
        if (typeof off === 'function') effects.push(off as () => void)
      },
      inject: (deps: readonly string[], callback: (scope: unknown) => void) => {
        if (!deps.every(available)) return
        callback(makeStrictScope())
      },
    })
    apply(makeStrictScope() as never)
    const port = moyuHostStore.get().port
    expect(port?.agentPresets).toBeDefined()
    expect(port?.permissionPresets).toBeDefined()
    expect(port?.modelsRemote).toBeDefined()
    expect(port?.sessionRemote).toBeDefined()
    expect(reads).toBe(1)
    expect(speechHost.get().manager).toBe(manager)
    for (const off of effects.reverse()) off()
    speechHost.set({ manager: undefined, navigation: undefined })
    resetMoyuHostForTests()
  })
})
