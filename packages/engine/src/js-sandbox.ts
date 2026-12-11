import vm from 'node:vm'
import { DEFAULT_JS_TIMEOUT_MS } from './types.js'
import type { EngineValue, EvalContext, Facet, SegmentLoc } from './types.js'
import type { SubRule } from './compiler.js'
import type { SourceSession } from './session.js'
import { JsSandboxError } from './errors.js'
import { defaultScriptCompiler, isSyntaxError } from './js-compiler.js'
import { acquireRejectionGuard } from './rejection-guard.js'
import { SANDBOX_MOUNTS, SYNC_WORKER_RE } from './js-protocol.js'
import type { BridgeDeps } from './js-protocol.js'
import { scriptInitOf } from './script-surface.js'
import { createRuleVarStore, wireSessionVars } from './stores.js'
import { runInContextVm } from './vm-body.js'
import { currentSourceRuntime, nestHostCall } from './source-runtime.js'
import {
  evalJsInRuntime,
  evalJsInWorker,
  isVmTimeout,
  jsErr,
  jsTimeoutErr,
  needsSyncBridge,
  prefixOfPhase,
  toEngineValue,
} from './js-sandbox-exec.js'
import { HMAP_OPS, makeHostCall } from './js-sandbox-host-call.js'

/** `runInContextVm` / `sanitizeForPost` 的唯一实现住 `vm-body.ts`（worker 复用要它，不能成环）；
 *  这里 re-export 保住既有测试与调用路径。 */
export { runInContextVm, sanitizeForPost } from './vm-body.js'
export { resetSourceRuntimeStats, sourceRuntimeStats, withSourceRuntime } from './source-runtime.js'

/** JavaBridge 协议的唯一登记点在 js-protocol.ts 的 JAVA_PROTOCOL 表；此处只 re-export 类型。 */
export type { JavaBridge } from './js-protocol.js'

/** headerMap 写口的 op 名册定义在宿主分派 module（BOOTSTRAP 物化侧与宿主侧共读一份）。 */
export { HMAP_OPS }

/** 沙箱宿主注入面。桥恒由 evalJs 按协议表构造；不要在此加 `java` 覆盖点（会造出没有生产者的假 seam）。 */
export interface JsHost {
  /** 上一段结果的序列化串（Value.text / List.items.join('\n') / 页面原文） */
  result: string
  /** nodes/page：沙箱把 result 包成元素包装对象（`result.attr()` 等形态） */
  resultKind?: string
  /** 以宿主响应对象绑定 result（loginCheckJs：脚本读 result.url()/code()/body()） */
  resultHost?: import('./host-object.js').ResponseHost
  /** 以宿主 Map 绑定 result（登录按钮动作读 result.get(...)；与 resultHost 互斥） */
  resultMap?: Record<string, string>
  /** 以**活节点**绑定 result（条目在原文档里的定位）：脚本可做 parent()/children()/elementSiblingIndex()
   *  等节点导航（矩阵 `h-jsoup-live-node-navigation`）。三档绑定与 resultHost/resultMap 互斥。 */
  resultLive?: { docHtml: string; path: number[]; html: string }
  /** 上一段结果所在的路径：list → 元素集合（forEach/length/下标），value → 仍是字符串对象 */
  resultCtx?: 'list' | 'value'
  /** list 用途下的**逐项原文**（JSONPath 列表）：沙箱把 result 绑成带 ArrayList 助手的数组，
   *  `String(result)` 仍是换行 join 的旧口径（不回归）。缺省 = 无这一态。 */
  resultItems?: string[]
  baseUrl: string
  source: string
  /** searchUrl @js 形态的沙箱全局变量 key/page */
  key?: string
  page?: number
  /** 源静态 header 的 JSON 串（输入脚本有 `JSON.parse(source.header)` 形态） */
  header?: string
  console?: { log: (...a: unknown[]) => void; error: (...a: unknown[]) => void }
}

/** 脚本形态缺省的唯一主人：`scriptForm` 未给即按脚本形态跑（完成值即结果，见 `EvalJsOptions`）。 */
const DEFAULT_SCRIPT_FORM = true

export interface EvalJsOptions {
  /** 脚本完成值语义：最后表达式的值即结果；顶层 return/await 编译失败时回落函数体形态 */
  scriptForm?: boolean
  /** 脚本可见的源会话；缺省进程级实例（跨调用存活），测试注入 createSourceSession() 隔离 */
  session?: SourceSession
}

/**
 * runScript：沙箱对**服务层与测试**的那一扇门（引擎内部走 `evalJs`，入参形状见 `JsCall`）。
 * 能力面就是 `EvalContext` 的全部位——不要在这里抄第二份清单：漏一格会让 `java.post` 抛 fetchPost 缺失。
 */
export interface RunScriptOptions extends EvalContext {
  code: string
  result?: string
  key?: string
  page?: number
  header?: string
  loc: SegmentLoc
  facet: Facet
  scriptForm?: boolean
  evaluateRef?: EvaluateRef
  session?: SourceSession
  /** loginCheckJs 的响应对象绑定（与规则链的 result 字符串互斥） */
  resultHost?: import('./host-object.js').ResponseHost
  /** 登录按钮动作的 loginInfo Map（与 resultHost / result 字符串互斥） */
  resultMap?: Record<string, string>
}

export function runScript(o: RunScriptOptions): Promise<JsOutcome> {
  // 能力位原样透传，只剥出 host/驱动专属格；`resultKind`/`resultCtx`/`console` 只由规则链的求值层构造。
  const {
    code,
    result,
    key,
    page,
    header,
    loc,
    facet,
    scriptForm,
    evaluateRef,
    session,
    resultHost,
    resultMap,
    ...ctx
  } = o
  const host: JsHost = {
    result: result ?? '',
    baseUrl: ctx.baseUrl ?? '',
    source: ctx.source ?? '',
    ...(key === undefined ? {} : { key }),
    ...(page === undefined ? {} : { page }),
    ...(header === undefined ? {} : { header }),
    ...(resultHost === undefined ? {} : { resultHost }),
    ...(resultMap === undefined ? {} : { resultMap }),
  }
  return evalJs({
    code,
    host,
    ctx,
    loc,
    facet,
    ...(evaluateRef === undefined ? {} : { evaluateRef }),
    opts: { scriptForm: scriptForm ?? DEFAULT_SCRIPT_FORM, ...(session === undefined ? {} : { session }) },
  })
}

export interface JsOutcome {
  value: EngineValue
  logs: string[]
}

/** 规则递归求值回调（由求值层注入，避免循环依赖）。用途不作第三参外传——要强制列表时由
 *  `subRuleOf` 的 `forceUsage` 在构造期定；baseUrl 由外层 EvalContext 经 `{...ctx, html}` 继承。 */
export type EvaluateRef = (sub: SubRule, data: unknown) => EngineValue

/** 求值层 → 沙箱的唯一调用描述符。字段按名传递；不要改回位置元组——加一格要同时改两处 yield 与
 *  driveSync 的下标。 */
export interface JsCall {
  code: string
  host: JsHost
  ctx: EvalContext
  loc: SegmentLoc
  facet: Facet
  evaluateRef?: EvaluateRef
  opts?: EvalJsOptions
}

/** 超时哨兵。必须作为 Promise rejection 的原因出门（`prefer-promise-reject-errors` 要 Error），两处判定按
 *  **同一性**比较、从不读文案——不要改成按 message 认。 */
const TIMEOUT = new Error('js-sandbox-timeout')

import { BOOTSTRAP } from './js-sandbox-bootstrap.js'

export async function evalJs(call: JsCall): Promise<JsOutcome> {
  try {
    return await evalJsCore(call)
  } finally {
    ;(call.opts?.session ?? call.ctx.session)?.flush?.()
  }
}

async function evalJsCore(call: JsCall): Promise<JsOutcome> {
  const { code, host, ctx, loc, facet, evaluateRef, opts } = call
  const logs: string[] = []
  const timeout = Math.max(1, ctx.jsTimeoutMs ?? DEFAULT_JS_TIMEOUT_MS)
  // 兜底挂防线：组合根已挂真 sink 时为空操作；离线直用引擎时由它保底。
  acquireRejectionGuard()
  const session = opts?.session ?? ctx.session ?? processSession
  // 变量读链的 source 层与 ruleData/book/chapter 作用域链由 wireSessionVars 统一接线；
  // 测试显式传 opts.session 覆盖时按覆盖会话重绑（不把旧会话读口留给新会话）。
  const activeCtx: EvalContext = (() => {
    if (opts?.session === undefined || opts.session === ctx.session) return ctx
    const copy: EvalContext = { ...ctx }
    Reflect.deleteProperty(copy, 'sourceVar')
    Reflect.deleteProperty(copy, 'ruleVar')
    Reflect.deleteProperty(copy, 'putRuleVar')
    return copy
  })()
  wireSessionVars(activeCtx, session)
  const deps: BridgeDeps = {
    ctx: activeCtx,
    code,
    loc,
    facet,
    result: host.result,
    session,
    sourceKey: activeCtx.source ?? activeCtx.baseUrl ?? '',
    evaluateRef,
    contentBase: null,
    ...(host.resultHost === undefined ? {} : { resultHost: host.resultHost }),
  }
  const hostCall = makeHostCall(deps, logs, host.console)
  // java.ajax 同步语义路由：命中 SYNC_WORKER_RE 即整段进 worker（SAB RPC 同步阻塞拿 body），无 ajax 的
  // 脚本走主线程 vm。**正则只是性能启发，不是语义开关**——认不出的等价写法由哨兵兜回 worker，语义一致。
  const rawJsLib = await resolveJsLib(activeCtx.jsLib, activeCtx, loc, facet)
  // Rhino 兼容降级 + 预编译脚本缓存（仅在语法合法时取编译缓存，非法脚本交 runInContextVm 走统一阶段错误前缀）
  let jsLibCode = rawJsLib
  let jsLibScript: vm.Script | undefined
  if (rawJsLib.trim() !== '') {
    try {
      const compiledLib = defaultScriptCompiler.compileJsLib(rawJsLib)
      jsLibCode = compiledLib.code
      jsLibScript = compiledLib.script
    } catch {
      /* 编译失败由 runInContextVm 带 jsLib 前缀如实抛出 */
    }
  }
  const scriptForm = opts?.scriptForm ?? DEFAULT_SCRIPT_FORM
  let effectiveCode = code
  let wrapped = wrappedFormOf(code)
  let compiledScript: vm.Script | undefined
  if (scriptForm) {
    try {
      const compiled = defaultScriptCompiler.compileUserScript(code)
      effectiveCode = compiled.code
      compiledScript = compiled.script
      wrapped = wrappedFormOf(effectiveCode)
    } catch (e) {
      if (isSyntaxError(e)) {
        try {
          const compiledWrap = defaultScriptCompiler.compileUserScript(wrapped)
          wrapped = compiledWrap.code
          compiledScript = compiledWrap.script
        } catch {
          /* 非法脚本交 runInContextVm 带 compile 阶段前缀如实抛出 */
        }
      }
    }
  } else {
    try {
      const compiledWrap = defaultScriptCompiler.compileUserScript(wrapped)
      wrapped = compiledWrap.code
      compiledScript = compiledWrap.script
    } catch {
      /* 非法脚本交 runInContextVm 带 compile 阶段前缀如实抛出 */
    }
  }
  const useWorker = SYNC_WORKER_RE.test(jsLibCode + '\n' + effectiveCode)
  // JSON 页/条目：上下文是合法 JSON 时按**解析后的对象**绑定 result——`result.data.list` 这类字段访问全靠它。
  const pageRaw = host.result
  const trimmedResult = pageRaw.trim()
  const resultJson =
    host.resultKind === 'page' &&
    ((trimmedResult.startsWith('{') && trimmedResult.endsWith('}')) ||
      (trimmedResult.startsWith('[') && trimmedResult.endsWith(']')))
      ? pageRaw
      : ''
  // 只有整页是 HTML/XML 文档片段（以标签/注释/DOCTYPE/XML 声明开头）才包成元素对象；
  // JSONP（`callback({"content":"<div>...</div>"})`）含 HTML 字面量但不是 HTML 页，必须保持原生字符串，否则 `eval(result)` 不求值。
  const resultPageHtml =
    host.resultKind === 'page' && resultJson === '' && /^[\s\uFEFF]*<(?:!doctype|!--|\?xml|[a-zA-Z])/i.test(pageRaw)
  // init 按 syncAjax 参数化：哨兵路线让 worker 重跑时必须拿 syncAjax:true 那一份，复用主线程的 init 会让
  // worker 里的 ajax 包装再抛一次哨兵。
  const initOf = (syncAjax: boolean): string =>
    JSON.stringify({
      ...scriptInitOf(activeCtx),
      result: pageRaw,
      resultKind: host.resultKind ?? '',
      resultJson,
      resultPageHtml,
      resultHost: host.resultHost ?? null,
      resultMap: host.resultMap ?? null,
      resultLive: host.resultLive ?? null,
      resultCtx: host.resultCtx ?? 'value',
      resultItems: host.resultItems ?? null,
      // URL 选项 js 钩子的两个绑定（不在 SCRIPT_FIELDS 的可见面里：普通求值不该看见它们）
      requestUrl: activeCtx.requestUrl ?? null,
      requestHeaders: activeCtx.requestHeaders ?? null,
      key: host.key ?? '',
      page: host.page ?? 1,
      header: host.header ?? '{}',
      syncAjax,
      // 沙箱挂载清单从协议表派生（见 js-protocol.SANDBOX_MOUNTS）
      mounts: SANDBOX_MOUNTS,
    })
  // 源操作帧内：整段进本次操作的 worker（不止 `java.ajax`）；帧外的单测/工具直调保持原路由。
  // `resultHost` 是带方法的活宿主对象，过不了 worker 边界——这类求值（loginCheckJs）仍走主线程。
  const runtime = currentSourceRuntime()
  const runtimeEligible = runtime !== null && runtime.depth === 0 && host.resultHost === undefined
  const init = initOf(useWorker || runtimeEligible)
  const guardedCall = (name: string, argsJson: string): string | Promise<string> =>
    nestHostCall(() => hostCall(name, argsJson))
  if (runtimeEligible) {
    return evalJsInRuntime(runtime, {
      bootstrap: BOOTSTRAP,
      init,
      code: effectiveCode,
      wrapped,
      jsLib: jsLibCode,
      timeout,
      scriptForm,
      call: guardedCall,
      logs,
      loc,
      facet,
    })
  }
  if (useWorker) {
    return evalJsInWorker({
      bootstrap: BOOTSTRAP,
      init,
      code: effectiveCode,
      wrapped,
      jsLib: jsLibCode,
      timeout,
      scriptForm,
      call: guardedCall,
      logs,
      loc,
      facet,
    })
  }
  // 整段包一层哨兵捕获：BOOTSTRAP init / jsLib / 同步执行 / await 到的完成值四处都可能冒哨兵。
  try {
    return await inlineExecutor.execute({
      bootstrap: BOOTSTRAP,
      bootstrapScript: defaultScriptCompiler.compileBootstrap(BOOTSTRAP),
      init,
      jsLib: jsLibCode,
      ...(jsLibScript === undefined ? {} : { jsLibScript }),
      code: effectiveCode,
      wrapped,
      ...(compiledScript === undefined ? {} : { compiledScript }),
      timeout,
      scriptForm,
      call: hostCall,
      logs,
      loc,
      facet,
    })
  } catch (e) {
    if (!needsSyncBridge(e)) throw e
    // 别名写法调 ajax（java["ajax"] / 解构 / 动态键）：主线程给不出同步语义，换 worker 重跑；日志已产生的丢弃。
    logs.length = 0
    return evalJsInWorker({
      bootstrap: BOOTSTRAP,
      init: initOf(true),
      code: effectiveCode,
      wrapped,
      jsLib: jsLibCode,
      timeout,
      scriptForm,
      call: guardedCall,
      logs,
      loc,
      facet,
    })
  }
}

interface SandboxRunArgs {
  bootstrap: string
  bootstrapScript?: vm.Script
  init: string
  code: string
  wrapped: string
  compiledScript?: vm.Script
  jsLib: string
  jsLibScript?: vm.Script
  timeout: number
  scriptForm: boolean
  call: (name: string, argsJson: string) => string | Promise<string>
  logs: string[]
  loc: SegmentLoc
  facet: Facet
}

interface SandboxExecutor {
  execute(args: SandboxRunArgs): Promise<JsOutcome>
}

class InlineVmExecutor implements SandboxExecutor {
  async execute(a: SandboxRunArgs): Promise<JsOutcome> {
    let started: unknown
    try {
      started = runInContextVm(vm, {
        hostCall: a.call,
        bootstrap: a.bootstrap,
        ...(a.bootstrapScript === undefined ? {} : { bootstrapScript: a.bootstrapScript }),
        init: a.init,
        jsLib: a.jsLib,
        ...(a.jsLibScript === undefined ? {} : { jsLibScript: a.jsLibScript }),
        code: a.code,
        wrapped: a.wrapped,
        ...(a.compiledScript === undefined ? {} : { compiledScript: a.compiledScript }),
        timeout: a.timeout,
        scriptForm: a.scriptForm,
      })
    } catch (e) {
      const t = e as { phase?: string; timedOut?: boolean }
      if (t.timedOut === true) throw jsTimeoutErr(a.timeout, a.code, a.loc, a.facet)
      throw jsErr(e, a.code, a.loc, a.facet, prefixOfPhase(t.phase))
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const ret = await Promise.race([
        started,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(TIMEOUT), a.timeout)
          timer.unref()
        }),
      ])
      return { value: toEngineValue(ret), logs: a.logs }
    } catch (e) {
      if (e === TIMEOUT || isVmTimeout(e)) throw jsTimeoutErr(a.timeout, a.code, a.loc, a.facet)
      if (e instanceof JsSandboxError) throw e
      throw jsErr(e, a.code, a.loc, a.facet, prefixOfPhase(undefined))
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

const inlineExecutor = new InlineVmExecutor()

/** 函数体形态（wrapped）文本：把用户代码包进 async IIFE，`return` 有处可去。主线程与 worker 共用。 */
function wrappedFormOf(code: string): string {
  return `;(async function (result, baseUrl, source, java, cookie, console) {\n${code}\n}).apply(undefined, [__d__.result, __d__.baseUrl, __src__, java, cookie, console])`
}

// `java.ajax` 的同步语义由 `worker-session.ts` 的 SAB 桥给（worker 同步返回 / 主线程抛哨兵），不由正则给。
// 路由谓词住协议表（js-protocol 的 `SYNC_WORKER_RE`）——此处只消费，不养第二份手写正则（见 ADR-0005）。
// 帧内（`withSourceRuntime`）的求值按源操作复用同一枚 worker；帧外的单测/工具直调走一次性 worker。

/** cookie 垫片存储：按源隔离的脚本键值表。它**不是**请求层的 CookieJar——域/路径/过期匹配归
 *  `services/http/cookies.ts`。存储本体归 SourceSession，这里只是进程级缺省实例的后仓。 */
const COOKIE_JARS = new Map<string, Map<string, string>>()

/** 源级状态的四张进程级表：COOKIE_JARS、SOURCE_VARS（source.put/get）、SOURCE_STRINGS（setVariable 的单串槽）、
 *  CACHE_STORES（cache 垫片）。四者必须分开——合并会让 setVariable 顺手 clear() 整表。生产组合根注入
 *  `services/sources/source-session.ts` 的 `FileSourceSession`（矩阵 `h-source-variable-persistence`）。 */
const SOURCE_VARS = new Map<string, Map<string, string>>()

const SOURCE_STRINGS = new Map<string, string>()
const CACHE_STORES = new Map<string, Map<string, string>>()

function keyedStore(get: () => Map<string, Map<string, string>>): (sourceKey: string) => Map<string, string> {
  return (sourceKey: string): Map<string, string> => {
    const all = get()
    let m = all.get(sourceKey)
    if (m === undefined) {
      m = new Map()
      all.set(sourceKey, m)
    }
    return m
  }
}

/** 表的会话装配（进程级与隔离实例只差在取哪一组 Map） */
function sessionOf(
  jars: Map<string, Map<string, string>>,
  vars: Map<string, Map<string, string>>,
  strings: Map<string, string>,
  caches: Map<string, Map<string, string>>,
): SourceSession {
  const scoped = createRuleVarStore()
  return {
    cookieJar: keyedStore(() => jars),
    sourceVars: keyedStore(() => vars),
    peekSourceVars: (sourceKey) => vars.get(sourceKey),
    sourceString: (sourceKey) => strings.get(sourceKey) ?? '',
    setSourceString: (sourceKey, value) => {
      // setVariable(null) 即删除（清空即回「从未设置」），不是存 "null"
      if (value === null) strings.delete(sourceKey)
      else strings.set(sourceKey, value)
    },
    cacheStore: keyedStore(() => caches),
    ruleVars: (scopeKey) => scoped.ruleVars(scopeKey),
    peekRuleVars: (scopeKey) => scoped.peekRuleVars(scopeKey),
    forget: (sourceKey) => {
      scoped.forgetSource(sourceKey)
    },
  }
}

/** 进程级缺省会话（生产） */
export const processSession: SourceSession = sessionOf(COOKIE_JARS, SOURCE_VARS, SOURCE_STRINGS, CACHE_STORES)

/** 全新隔离会话（测试）：与进程级实例、与其他隔离实例互不可见 */
export function createSourceSession(): SourceSession {
  return sessionOf(
    new Map<string, Map<string, string>>(),
    new Map<string, Map<string, string>>(),
    new Map<string, string>(),
    new Map<string, Map<string, string>>(),
  )
}

// ── jsLib 两形态（裸文本 / URL 字典）───────────────────────────────
// 裸 JS 文本，或 `{"名字":"https://…/x.js"}` URL 字典（下载后按 URL 原文缓存）。解析发生在 evalJs 顶部
// ——SYNC_WORKER_RE 因此能看到下载后的库代码，库含 java.ajax 的源才会被送进 worker。
const JSLIB_URL_CACHE_MAX = 32
const jsLibUrlCache = new Map<string, string>()

/** 值是 URL 字典才返回清单；否则 null（裸 JS 文本里 `{` 开头的对象字面量不当字典解析） */
function jsLibUrlDict(jsLib: string): string[] | null {
  if (!jsLib.trim().startsWith('{')) return null
  let obj: unknown
  try {
    obj = JSON.parse(jsLib)
  } catch {
    return null
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null
  const values = Object.values(obj as Record<string, unknown>)
  if (values.length === 0 || !values.every((v) => typeof v === 'string' && /^https?:\/\//i.test(v))) return null
  return values as string[]
}

async function resolveJsLib(
  jsLib: string | undefined,
  ctx: EvalContext,
  loc: SegmentLoc,
  facet: Facet,
): Promise<string> {
  if (jsLib === undefined || jsLib.trim() === '') return ''
  const urls = jsLibUrlDict(jsLib)
  if (urls === null) return jsLib
  if (ctx.fetch === undefined) {
    throw new JsSandboxError('jsLib 是 URL 字典但本源未提供网络能力（ctx.fetch 缺失）', {
      ...loc,
      facet,
      script: jsLib.slice(0, 200),
    })
  }
  const parts: string[] = []
  for (const url of urls) {
    let body = jsLibUrlCache.get(url)
    if (body === undefined) {
      try {
        body = (await ctx.fetch(url)).body
      } catch (e) {
        // 下载失败如实抛：少一层库会让后面的脚本报「xxx is not a function」，把库缺失伪装成脚本错误
        throw new JsSandboxError(`jsLib 下载失败：${url}（${e instanceof Error ? e.message : String(e)}）`, {
          ...loc,
          facet,
          script: jsLib.slice(0, 200),
        })
      }
      if (jsLibUrlCache.size >= JSLIB_URL_CACHE_MAX) jsLibUrlCache.delete(jsLibUrlCache.keys().next().value as string)
      jsLibUrlCache.set(url, body)
    }
    parts.push(body)
  }
  return parts.join('\n')
}
