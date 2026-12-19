import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { createApiHandler } from '@dsh-novel/server/api/dispatch.js'
import { ApiError, writeError } from '@dsh-novel/server/api/wire.js'
import { AGENT_KEYS } from '@dsh-novel/shared/config-names.js'
import { CONFIG_FIELDS, resolveConfig, type NovelConfig } from '@dsh-novel/server/config.js'
import { acquireRejectionGuard } from '@dsh-novel/engine/rejection-guard.js'
import type { JobHost } from '@dsh-novel/server/services/jobs/job-holder.js'
import { log, setLogSink } from '@dsh-novel/server/services/http/log.js'
import { readSystemProxy, redactProxyUrl, resolveProxyUrl } from '@dsh-novel/server/services/http/proxy.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { novelDir } from '@dsh-novel/server/services/cache/storage.js'
import {
  normalizeDirectorLlm,
  readDirectorModels,
  type DirectorLlmClient,
  type DirectorLlmRoute,
} from '@dsh-novel/server/services/tts/director/llm-bridge.js'
import { normalizeSpeechSynthesis } from '@dsh-novel/server/services/tts/tts-cordis.js'
import { NOVEL_API_PREFIX, type DirectorModelCatalog } from '@dsh-novel/shared/wire.js'
import { installExposure } from '@dsh-novel/server/tools/exposure.js'
import { createAgentGate } from '@dsh-novel/server/tools/write-gate.js'
import type { InstalledExposure } from '@dsh-novel/server/tools/exposure.js'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import {
  installAgentToolSurface,
  type AgentSurfaceHost,
  type AgentToolSurface,
} from '@dsh-novel/server/tools/agent-surface.js'
import { buildTools, type ToolWhen } from '@dsh-novel/server/tools/tools.js'

// 配置口径全住 config.js；入口只 re-export 门面符号，cordis 装载期仍从这里取 `Config`（tests/packaging-build.test.ts 钉 dts）。
export { Config, type NovelConfig, type ResolvedConfig } from '@dsh-novel/server/config.js'

/** 结构镜像：webServer / tools / jobs 的 module 增强来自未安装的宿主包（完整签名以宿主发布物为准）；
 *  不能 extends Context——dsh-tools 已对 tools 做更宽增强，会冲突。`jobs` 只镜像 `start` 与 `attachController`；
 *  `start` 的 spec 形状归 `services/jobs/job-holder.ts` 的 `JobHostSpec`。kind 一律非空、带 `novel-` 前缀。
 */
/** 宿主准入面的窄镜像（`ADR-0020`）：`ctx.connection.admit` 把「这次请求带着谁的凭据」翻成对端身份。
 *  两条宿主线都有这扇门；缺席只说明这套组合没挂准入面，不说明调用者可信。返回值按 `unknown` 收——
 *  它是宿主的事，形状是 `PeerAdmission` 的两态（`{ peer }` / `{ rejection }`），由 `identityVerdict` 判。 */
interface PeerLike {
  readonly principal?: { readonly kind?: string | undefined } | undefined
}
interface ConnectionLike {
  admit(request: { headers: IncomingMessage['headers'] }): unknown
}
/** 路由声明窄镜像：`auth` 只对懂它的宿主有意义（身份判据在本仓，见 `identityVerdict`），老宿主按未知键忽略。 */
interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    auth?: 'anonymous' | 'required'
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}
/** 工具注册面：`register` 是各代宿主都有的口；`include` 是分面包含口
 *  （有它就走 `AgentToolRegistry` 路径，见 `tools/agent-surface.ts`）。 */
interface ToolsRuntimeLike {
  register(tool: unknown, options?: { when?: ToolWhen }): () => void
  include?(registry: object): () => void
  guard(guard: (execution: ToolExecution) => string | undefined): () => void
}
interface JobsRuntimeLike extends JobHost {
  /** 准入闸：`start` 要求有已挂载 controller 服务该 owner；非 scoped 上下文挂的 controller 进 global layer，
   *  对所有 owner 有效——所以这句必须由我们挂。 */
  attachController(name: string): () => void
}
interface NovelContext {
  webServer: WebServerLike
  tools: ToolsRuntimeLike
  jobs: JobsRuntimeLike
}

export const name = '@xrn1997/dsh-novel'
/** 挂载前必须就绪的服务；名字集合由 `tests/plugin/index.test.ts` 钉住（宿主 base 补丁以 `jobs` 注册任务注册表，
 *  与 webServer 同档硬依赖）。 */
export const inject = ['webServer', 'tools', 'jobs']

/** 双重启用防御：双启用时重复注册 /novel-api 会崩宿主进程。语义是「当前有一份实例已注册」——dispose 复位，
 *  热替换与 HMR 后新实例仍能注册。只拦注册，不接管配置；第二份 config 不生效，所以留痕必须是 error
 *  （宿主缺省闸只放行 error/info，warn 看不见）。 */
let applied = false

/** 缝送来的 args → 宿主 severity 方法的形状：模板位打头 + rest，第二参不是 meta 对象；尾随 Error 先成形为
 *  文本（宿主格式化器对对象一律 JSON 化，Error 会塌成空壳）。 */
function hostArgs(args: unknown[]): [unknown, ...unknown[]] {
  const [head, ...rest] = args
  const logArg = (v: unknown): unknown => (v instanceof Error ? (v.stack ?? v.message) : v)
  return [head, ...rest.map(logArg)]
}

/** `loader/volatile-update` 载荷：宿主给顶层路径段数组，会捕获监听器错误、不中断配置保存。异形载荷只许
 *  留可读痕迹，不许升级成故障；只有顶层单段 `proxyUrl` 才重算代理、工具档位与各动作权限才触发注册和可见性重算。
 *  最外层兜底吞掉连字符串化都会抛的极端载荷。 */
function readVolatilePaths(payload: unknown): { text: string; proxyUrl: boolean; agentTools: boolean } {
  try {
    const entries = Array.isArray(payload) ? payload : [payload]
    const parts: string[] = []
    let proxyUrl = false
    let agentTools = false
    for (const entry of entries) {
      if (Array.isArray(entry)) {
        parts.push(entry.join('.'))
        if (entry.length === 1 && entry[0] === 'proxyUrl') proxyUrl = true
        if (entry.length === 1 && (entry[0] === 'agentTools' || AGENT_KEYS.some((key) => key === entry[0])))
          agentTools = true
      } else {
        const text = String(entry)
        parts.push(text)
        if (text === 'proxyUrl') proxyUrl = true
        if (text === 'agentTools' || AGENT_KEYS.some((key) => key === text)) agentTools = true
      }
    }
    return { text: parts.join(', '), proxyUrl, agentTools }
  } catch {
    return { text: '(不可读的变更路径)', proxyUrl: false, agentTools: false }
  }
}

/** 身份门三态（`ADR-0103`）：`unavailable` 是故意不猜的第三态——准入面在却判不出来，宁可拒也不放行。 */
type IdentityVerdict = 'allow' | 'deny' | 'unavailable'

/**
 * `/novel-api` 的身份判据：带凭据的请求只放行宿主 owner；没有凭据 / 凭据无效按本机调用放行，
 * 来源判据仍归 `api/wire.ts` 的同源 fence（README 承诺的 curl 与健康检查由它兑现）。
 * 准入面缺席（老宿主，或没挂 Connection 的自组组合）时只留 fence，不猜身份。
 */
function identityVerdict(connection: ConnectionLike | undefined, req: IncomingMessage): IdentityVerdict {
  if (connection === undefined) return 'allow'
  let raw: unknown
  try {
    raw = connection.admit(req)
  } catch (error) {
    // 判不出调用者就别当它是自己人：留痕并按 503 拒，不把准入面的故障降级成放行。
    log.error('准入面校验失败，本次 /novel-api 请求已拒绝：', error)
    return 'unavailable'
  }
  if (typeof raw === 'object' && raw !== null) {
    const candidate = raw as { peer?: unknown; rejection?: unknown }
    if (typeof candidate.peer === 'object' && candidate.peer !== null) {
      const peer = candidate.peer as PeerLike
      return peer.principal?.kind === 'owner' ? 'allow' : 'deny'
    }
    if (candidate.rejection !== undefined && candidate.rejection !== null) {
      return 'allow'
    }
  }
  log.error('准入面返回了未知形状，本次 /novel-api 请求已拒绝：', raw)
  return 'unavailable'
}

/** 裸读 `connection`（无注入门禁）：旧宿主 / 没挂认证服务的组合走这条。 */
function bareConnectionOf(ctx: Context): ConnectionLike | undefined {
  const read = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof read !== 'function') return undefined
  const service = read.call(ctx, 'connection')
  if (typeof service !== 'object' || service === null) return undefined
  return typeof (service as { admit?: unknown }).admit === 'function' ? (service as ConnectionLike) : undefined
}

/**
 * 准入面句柄的读取口（`ADR-0103`、`ADR-0164`）：**优先**用注入了 `connection` / `connection.authentication` 的子作用域
 * 取到的那一份（`injected`）。原因不是省事：宿主把 `connection` 的关联服务 `connection.authentication`
 * 挡在注入门禁后——在没注入这两个名字的上下文里调解 `admit`，宿主实现内部读 `this.authentication` 会抛
 * 「cannot get property "connection.authentication" without inject」，身份门于是整面 503。
 * 注入面缺席（老宿主没有这层门禁，或组合里没挂认证服务）时退回裸读；每次用时重查，服务晚到 / 中途卸装
 * 都跟着变。
 */
function connectionOf(ctx: Context, injected: ConnectionLike | null): ConnectionLike | undefined {
  return injected ?? bareConnectionOf(ctx)
}

/**
 * 可选宿主 `llm` 服务的每次用时现查：**绝不进 `inject`**——没装 LLM 插件的宿主
 * 里把 `'llm'` 写进 inject 会让整个小说插件拒绝挂载。路由由调用方显式传入，桥不替用户猜；
 * 服务缺席 / 形状不认识 / 没选路由 → `undefined`（导演明确报不可用，规则版照常）。
 */
function directorLlmOf(ctx: Context, route: DirectorLlmRoute): DirectorLlmClient | undefined {
  const read = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof read !== 'function') return undefined
  try {
    return normalizeDirectorLlm(read.call(ctx, 'llm'), route)
  } catch (error: unknown) {
    log.warn('宿主 llm 服务读取失败（章节导演本次不可用，规则版照常）：', error)
    return undefined
  }
}

/** 配置页的模型目录读面：宿主 `llm` 的 `listProviders` × `listModels`，只读、无缓存。
 *  超时按服务商各自计（`readDirectorModels` 内部），这里只给取消位、不压一份总超时。 */
async function directorModelsOf(ctx: Context): Promise<DirectorModelCatalog> {
  const read = (ctx as unknown as { get?: (name: string) => unknown }).get
  if (typeof read !== 'function') return { available: false, providers: [], failedProviders: 0 }
  let service: unknown
  try {
    service = read.call(ctx, 'llm')
  } catch (error: unknown) {
    log.warn('宿主 llm 服务读取失败（章节导演模型目录不可用）：', error)
    return { available: false, providers: [], failedProviders: 0 }
  }
  return readDirectorModels(service, new AbortController().signal)
}

/**
 * Cordis 插件入口：ReadingService 异步初始化，routes/tools 两 effect 等 ready 后注册；
 * ready 失败不炸整树，路由/工具不挂载并留痕。
 */
export function apply(ctx: Context, config?: NovelConfig): void {
  const resolved = resolveConfig(config)
  if (applied) {
    // 这是配置错（同一插件被两个入口启用）且第二份 config 被丢弃；措辞点名后果与出口，否则用户不知道哪份生效。
    log.error(
      'duplicate apply ignored：本插件已被另一份实例注册，本次不注册路由/工具且配置不生效（请停用重复的入口后重启宿主）',
    )
    return
  }
  const c = ctx as unknown as NovelContext
  /** 暴露面句柄：档位热更要重挂 / 摘掉内嵌 skill（工具判据本就读活值，不用重挂）。 */
  let exposureRef: InstalledExposure | null = null

  // 日志 = console + ctx.logger 双腿：ctx.logger 只进 ring buffer 且缺省闸吞 warn/debug，只走它会让 warn 进不了
  // 宿主面、本机 stdout 也暗。console 腿保本机可见性；Error 原样进 stderr 才保住栈形，logger 腿才成形。
  // 窄镜像（ADR-0020）只管没装的宿主包，ctx.logger 直接吃。
  const named = ctx.logger('dsh-novel')
  setLogSink({
    info: (...a) => {
      console.log(...a)
      named.info(...hostArgs(a))
    },
    warn: (...a) => {
      console.warn(...a)
      named.warn(...hostArgs(a))
    },
    error: (...a) => {
      console.error(...a)
      named.error(...hostArgs(a))
    },
  })
  // sink 是模块级单点：不能指向已卸载实例的 logger，复位也归组合根这一处。
  ctx.effect(
    () => () => {
      setLogSink(console)
    },
    'dsh-novel: log sink',
  )

  // 自绘设置页仍使用宿主读写服务，只退出按 schema 自动建页。策略归插件实例，随注入子作用域释放。
  ctx.inject(['settings'], (child) => {
    const settings = child.get('settings') as
      | { configure?: (policy: { auto: boolean }, owner: unknown) => () => void }
      | undefined
    if (typeof settings?.configure !== 'function') return
    const configure = settings.configure.bind(settings)
    child.effect(() => configure({ auto: false }, ctx.fiber), 'dsh-novel: settings presentation')
  })

  const unknownKeys = Object.keys(config ?? {}).filter((key) => !Object.hasOwn(CONFIG_FIELDS, key))
  if (unknownKeys.length) log.warn('忽略未知配置项：' + unknownKeys.join(', '))
  // volatile 热更只留痕、不重建（消费方用时读当前值）；代理需重算一次，因为 fallback 启动期只取一次；
  // 工具权限改变时按当前权限更新注册和可见集；审批后的 guard 复核当前值，使旧审批不能落地。
  // 日志过 redactProxyUrl：地址可能带 userinfo 密码。
  let proxyFor: (() => string | null) | null = null
  // 载荷照 unknown 收：事件面形状不由本仓钉死，按窄镜像硬吃会把观测变成运行期 throw。
  const events = ctx as unknown as {
    on(event: 'loader/volatile-update', listener: (payload: unknown) => void): () => boolean
  }
  ctx.effect(() => {
    const off = events.on('loader/volatile-update', (payload) => {
      const changed = readVolatilePaths(payload)
      log.info(`配置热更: ${changed.text}`)
      if (changed.agentTools) {
        exposureRef?.sync()
      }
      if (proxyFor !== null && changed.proxyUrl) {
        const next = proxyFor()
        log.info(`出站代理: ${next === null ? '(直连)' : redactProxyUrl(next)}`)
      }
    })
    return () => {
      off()
    }
  }, 'dsh-novel: volatile config log')

  // 准入面句柄（`ADR-0103`、`ADR-0164`）：宿主把 `connection` 的关联服务 `connection.authentication` 挡在注入门禁后，
  // 裸读拿到的 `admit` 一调就抛「cannot get property ... without inject」（理由见 `connectionOf`）。
  // 这里按名可选注入两名并在子作用域里取句柄：依赖缺席只挂起、等它出现；卸装 / 换实例时整块卸载重跑。
  let injectedConnection: ConnectionLike | null = null
  ctx.inject(['connection', 'connection.authentication'], (scope) => {
    const connection = bareConnectionOf(scope)
    if (connection === undefined) return
    injectedConnection = connection
    scope.effect(
      () => () => {
        injectedConnection = null
      },
      'dsh-novel: connection admission',
    )
  })

  // 守卫放到宿主成员同步调用与 volatile 监听装好之后：apply 同步抛错时还没有 effect 可复位 applied，重试会被挡死。
  applied = true

  /** 各注册共用的时序：等 ready、取消就收手、拆时调 disposer 并复位 applied。只有排在 ready 之后的注册才收进来；
   *  flush 与 rejection 守卫留在外面——它们靠「注册得早 ⇒ 拆得晚」的次序成立。 */
  const afterReady = (
    ready: Promise<{ service: ReadingService } | null>,
    attach: (r: { service: ReadingService }) => (() => void) | null,
    label: string,
  ): void => {
    let dispose: (() => void) | null = null
    let cancelled = false
    const isCancelled = (): boolean => cancelled
    // 日志文案用去掉 `[dsh-novel] ` 前缀的短名：label 是 cordis 诊断元数据，前缀由日志缝缀一次。
    const logName = label.replace(/^dsh-novel: /, '')
    void ready
      .then((r) => {
        if (isCancelled() || r === null) return
        const d = attach(r)
        if (isCancelled()) {
          if (typeof d === 'function') d()
          return
        }
        dispose = typeof d === 'function' ? d : null
      })
      .catch((e: unknown) => {
        log.error(`${logName} registration failed:`, e)
      })
    ctx.effect(
      () => () => {
        cancelled = true
        applied = false
        dispose?.()
      },
      label,
    )
  }

  // 沙箱 unhandledRejection 常驻防线：vm realm 里自建又 fire-and-forget 的 rejection 会冒到进程顶层，Node 默认致命。
  // 探针逐源跑 @js 时尤其危险；java.ajax 走同步语义不产 rejection，但脚本自建 Promise 照样会。
  // 挂上后常驻至 dispose（只挂跑脚本那段会漏掉迟到 rejection）；sink 由这里递入，留痕走日志缝。
  // 边界见 `rejection-guard.ts` / `ADR-0059`。
  ctx.effect(() => {
    const detach = acquireRejectionGuard({ warn: (...a) => log.warn(...a), error: (...a) => log.error(...a) })
    return () => {
      detach()
    }
  }, 'dsh-novel: unhandledRejection guard')

  // 宿主任务注册表 controller：start 的准入闸要求有已挂载 controller 服务该 owner，不挂这句我们的 start 会被拒。
  // 非 scoped 上下文 → global layer，对所有 owner 有效。
  ctx.effect(() => c.jobs.attachController('dsh-novel'), 'dsh-novel: job controller')

  // ready 失败收敛为 null、日志留痕，不炸整树；派生 then 链必须带 catch，否则往进程顶层丢 unhandled rejection。
  // LocalBooks 初始化失败同样收进这条 catch。
  const ready = (async () => {
    const dir = resolved.dataDir ?? novelDir()
    // undici 不读系统代理，有代理才通的站点直连会被重置；fallback（环境变量 > Windows 系统代理）启动期只取一次，
    // 显式配置覆盖它。优先级见 `resolveProxyUrl`。
    const fallbackProxy = resolveProxyUrl({ env: process.env, systemProxy: await readSystemProxy() })
    const proxyUrl = (): string | null => {
      const explicit = resolved.proxyUrl?.trim()
      return explicit === undefined || explicit === ''
        ? fallbackProxy
        : resolveProxyUrl({ configProxy: explicit, env: {}, systemProxy: null })
    }
    proxyFor = proxyUrl
    // 走 info：这是信息不是异常，且宿主缺省闸只放行 error/info（本机经 console 腿走 stdout）。
    const initialProxy = proxyUrl()
    if (initialProxy !== null) log.info(`出站代理: ${redactProxyUrl(initialProxy)}`)
    const service = await ReadingService.create({
      dir,
      config: resolved,
      // 代理走独立的 proxyUrl 源而非 config.proxyUrl：只传 config 的直装调用方不该因此被接上网关。
      proxyUrl,
      // 任务生命周期交宿主注册表；本仓 JobState 仍是计数与明细的唯一载体，单任务槽互斥不变。
      jobHost: c.jobs,
      // 听书面：`ctx.get` 每次用时重查（社区服务可选、可能中途卸装——缺席即除名 / TTS_ENGINE_MISSING）。
      // 适配器类型只 type-only import（运行时零依赖）；合成服务与注册表由 create 用同一个 fetcher 装配。
      tts: {
        readService: ctx.get.bind(ctx),
        speechSynthesis: () => {
          const read = ctx.get.bind(ctx) as unknown as (name: string) => unknown
          const service = read('speechSynthesis')
          return service === undefined || service === null
            ? undefined
            : normalizeSpeechSynthesis(service as Parameters<typeof normalizeSpeechSynthesis>[0])
        },
      },
      // 章节导演：可选宿主 LLM 面每次排任务时现查；缺席 = 导演不可用，起播路径完全不碰它。
      // 模型目录只服务设置页下拉，与调度路径分开接线。
      directorLlm: (route) => directorLlmOf(ctx, route),
      directorModels: () => directorModelsOf(ctx),
    })
    return { service }
  })().catch((e: unknown) => {
    log.error('service init failed（路由/工具未挂载）:', e)
    return null
  })

  // 卸载时把防抖写落地：宿主重启（SIGINT → fiber 卸载）会丢掉窗口里的最后一条写，而进度是高频写。
  // 注册得早 ⇒ 拆得晚。顺手关掉出站 dispatcher（代理连接池不该活过插件实例）。
  ctx.effect(() => {
    let service: ReadingService | null = null
    let disposed = false
    void ready.then((r) => {
      if (disposed) {
        if (r !== null) {
          void r.service.flush().catch((e: unknown) => {
            log.error('卸载前落盘失败：', e)
          })
          r.service.dispose()
        }
        return
      }
      service = r?.service ?? null
    })
    return () => {
      disposed = true
      applied = false
      if (service !== null) {
        void service.flush().catch((e: unknown) => {
          log.error('卸载前落盘失败：', e)
        })
        service.dispose()
      }
    }
  }, 'dsh-novel: flush shelf + close fetcher')

  afterReady(
    ready,
    (r) => {
      const handler = createApiHandler(r.service, {
        exportDelayMs: () => resolved.exportDelayMs,
        // 本机别名名单走启动期快照（非活值）；fence 判据在 api/wire.ts。没配就不建这个键——契约面只认缺席。
        ...(resolved.apiAllowHosts === undefined ? {} : { allowHosts: resolved.apiAllowHosts }),
      })
      return c.webServer.register({
        kind: 'prefix',
        path: NOVEL_API_PREFIX,
        // 显式 anonymous：身份判据住 identityVerdict，不让懂 auth 的宿主把「无凭据的本机调用」拦成 401——
        // README 承诺的 curl 与健康检查在任何宿主线上都保持同一结果；来源判据仍归 createApiHandler 的 fence。
        auth: 'anonymous',
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          const verdict = identityVerdict(connectionOf(ctx, injectedConnection), req)
          if (verdict !== 'allow') {
            res.setHeader('cache-control', 'no-store')
            writeError(
              res,
              verdict === 'deny'
                ? new ApiError('禁止访问 /novel-api：仅宿主拥有者可操作', 403, 'Forbidden')
                : new ApiError(
                    '暂无法校验 /novel-api 调用者身份（宿主准入面不可用），本次请求已拒绝',
                    503,
                    'Unavailable',
                  ),
            )
            return
          }
          await handler(req, res)
        },
      })
    },
    'dsh-novel: /novel-api routes',
  )

  // 暴露面与工具一起在 ready 后装（skill 与六个工具同一批进入会话）。可选的 `skills` 服务交给
  // `ctx.inject` 的公开生命周期：晚挂 / 卸装 / 换实例时回调自己卸载重跑，不在这里读服务；判据
  // 读活值档位，配置页热切不用重挂（ADR-0144）。
  // 投递路径按宿主代际二选一（`tools/agent-surface.ts`）：新宿主逐 agent 集合、旧宿主逐 step 判据；
  // 两条都用 `exposure.visible` 这一份答案。技能加载 / 档位变化经第四个实参（`onChange`）回到投递面重算。
  afterReady(
    ready,
    (r) => {
      let surface: AgentToolSurface | null = null
      let exposure: InstalledExposure | null = null
      const gate = createAgentGate(resolved, (agent) => exposure?.visible(agent) ?? false)
      exposure = installExposure(
        ctx,
        gate.mode,
        (...a) => log.warn(...a),
        (change) => surface?.reapply(change),
      )
      exposureRef = exposure
      let cancelled = false
      const host: AgentSurfaceHost = {
        tools: c.tools,
        // `ctx.get` 的返回面由宿主按名决定（cordis 标成 any）：窄口按 unknown 收，不把 any 带出这一格。
        get: (name) => ctx.get(name) as unknown,
        on: (event, listener) =>
          (
            ctx as unknown as {
              on(event: 'agent/created', listener: (payload: unknown) => void): () => unknown
            }
          ).on(event, listener),
      }
      const definitions = buildTools(r.service, (target) => gate.bind(target))
      // 授权归宿主策略管线：pre-execute 负责校验 / 拒绝 / 询问，guard 在审批后做单调复核。
      const policyEvents = ctx as unknown as {
        on(
          event: 'tools/pre-execute',
          listener: (exec: ToolExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>,
        ): () => boolean
      }
      const offPreExecute = policyEvents.on('tools/pre-execute', gate.preExecute)
      const offGuard = c.tools.guard((exec) => gate.guard(exec))
      void installAgentToolSurface(host, definitions, { ...exposure, permitted: gate.permitted }, undefined, (...a) =>
        log.warn(...a),
      )
        .then((installed) => {
          // 卸载与安装赛跑：先卸载就把刚装好的当场收掉，不留幽灵注册。
          if (cancelled) {
            installed.dispose()
            return
          }
          surface = installed
        })
        .catch((e: unknown) => {
          log.error('agent tool surface registration failed:', e)
        })
      return () => {
        cancelled = true
        offPreExecute()
        offGuard()
        surface?.dispose()
        surface = null
        exposureRef = null
      }
    },
    'dsh-novel: agent tools',
  )
}
