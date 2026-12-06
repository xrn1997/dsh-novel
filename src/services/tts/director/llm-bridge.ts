/**
 * 宿主可选 `llm` 服务的窄桥。
 *
 * **接口出处是宿主发布物，不是记忆**：该服务只公开流式接口（`stream`），没有
 * `complete` / `chat` / `generate` 一类便捷方法。因此本桥收两层：
 *
 * ① 宿主真实面：`stream` 收显式 `provider` / `model`，本桥按用户选定的那一条路由组请求并拼
 *    `text-delta`。**路由绝不由注册顺序推断**：章节文本外送给谁必须由用户显式选择（设置页的
 *    「服务商 / 模型」两格），桥不读 `listProviders()` 的第一条来补空。服务缺席（或组合里没挂
 *    LLM 插件）时这条路径根本不该被走到——调用方经 `ctx.get('llm')` 现查，拿不到就不排任务；
 *    `inject` 里**永远没有** `'llm'`。
 * ② 可注入的极窄替身面：`complete(prompt, { signal }) => Promise<string>`，只服务测试与
 *    少数自己实现这一形状的组合。两条面共用 `DirectorLlmClient`，导演插件只认它。
 *
 * 另有一条只读的模型目录面 `readDirectorModels`：给配置页出下拉用，**不影响**调度。
 * 形状不认识的返回值一律拒绝（不猜、不把对象强转成字符串）；超时与 abort 归调用方的
 * `AbortController`，本文件只保证「已 abort 就绝不发起宿主调用」。
 */

import type { DirectorModelCatalog, DirectorModelOption, DirectorModelProvider } from '../../../shared/wire.js'

/** 一次导演请求的取消位：插件在超时或卸载时 abort。 */
export interface DirectorLlmRequestOptions {
  signal: AbortSignal
}

/** 导演插件唯一消费的模型面：一次 prompt → 一段原始文本（围栏/JSON 由 schema 层清洗）。 */
export interface DirectorLlmClient {
  complete(prompt: string, opts: DirectorLlmRequestOptions): Promise<string>
}

/** 用户显式选定的宿主路由：`provider` / `model` 都来自设置页的两格，不做任何兜底。 */
export interface DirectorLlmRoute {
  provider: string
  model: string
}

/** 宿主 `GenerateOptions` 里本桥真正填写的那几格（窄镜像，不 import 宿主类型包）。 */
export interface DirectorLlmStreamRequest {
  provider: string
  model: string
  messages: readonly {
    readonly role: 'user'
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  }[]
  signal: AbortSignal
}

/** 归一化后的客户端：`route` 只用于日志与测试断言，不参与协议。 */
export interface NormalizedDirectorLlm extends DirectorLlmClient {
  readonly route: 'complete' | 'stream'
}

type PlainRecord = Record<string, unknown>
type CompleteLike = (this: unknown, prompt: string, opts: DirectorLlmRequestOptions) => unknown
type StreamLike = (this: unknown, options: DirectorLlmStreamRequest) => unknown
type ProvidersLike = (this: unknown) => unknown
type ModelsLike = (this: unknown, provider: string) => unknown

/** 回执文本上限：低置信度窗口的回执远小于此，超过就是模型跑飞或宿主缓存了脏流。 */
export const MAX_REPLY_CHARS = 256 * 1024

function isPlainRecord(value: unknown): value is PlainRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function abortedError(): Error {
  const error = new Error('导演请求已取消（AbortSignal）')
  error.name = 'AbortError'
  return error
}

/** 单独成函数：`AbortSignal.aborted` 是只读布尔，TS 会在首个 `if` 后把后续读窄成 false。 */
function ensureNotAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortedError()
}

function requireText(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('导演模型返回了非字符串')
  if (raw.trim() === '') throw new Error('导演模型返回了空字符串')
  return raw
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return isPlainRecord(value) && typeof Reflect.get(value, Symbol.asyncIterator) === 'function'
}

function isTextDelta(chunk: unknown): chunk is { type: 'text-delta'; text: string } {
  return isPlainRecord(chunk) && chunk.type === 'text-delta' && typeof chunk.text === 'string'
}

/** 终止块里的失败原因：宿主把 adapter 失败收成 `finish`，桥把它重新抛给插件的 catch。 */
function finishFailureOf(chunk: unknown): string | null {
  if (!isPlainRecord(chunk) || chunk.type !== 'finish') return null
  const reason = chunk.reason
  if (!isPlainRecord(reason)) return null
  if (reason.kind !== 'error' && reason.kind !== 'aborted') return null
  const failure = reason.failure
  if (isPlainRecord(failure) && typeof failure.message === 'string' && failure.message !== '') {
    return failure.message
  }
  return reason.kind === 'aborted' ? 'aborted' : 'error'
}

/** 用 abort 事件给一个可能不认 signal 的宿主 Promise 装上取消位（外层仍会超时竞速）。 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortedError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortedError()) }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** `listProviders()` → 归一化的服务商条目；形状不认识时返回空表（调用方据此报「没有可选模型」）。 */
function providerEntriesOf(service: PlainRecord): { id: string; name?: string }[] {
  const lister = service.listProviders
  if (typeof lister !== 'function') return []
  const raw = (lister as ProvidersLike).call(service)
  if (!Array.isArray(raw)) return []
  const entries: { id: string; name?: string }[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue
    const id = textOf(entry.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const name = textOf(entry.name)
    entries.push(name === undefined ? { id } : { id, name })
  }
  return entries
}

/** `listModels(provider)` → 归一化的模型条目：`id` 必填，`name` 只作显示。 */
async function modelEntriesOf(
  service: PlainRecord, provider: string, signal: AbortSignal,
): Promise<DirectorModelOption[]> {
  const lister = service.listModels
  if (typeof lister !== 'function') return []
  const raw = await raceAbort(Promise.resolve((lister as ModelsLike).call(service, provider)), signal)
  ensureNotAborted(signal)
  if (!Array.isArray(raw)) return []
  const models: DirectorModelOption[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue
    const id = textOf(entry.id)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    const name = textOf(entry.name)
    models.push(name === undefined ? { id } : { id, name })
  }
  return models
}

/** 单家 `listModels` 的超时：适配器可能打远端；到点只剪这一家，其余照常列出（失败半径 = 服务商）。 */
const MODEL_LIST_TIMEOUT_MS = 15_000

/**
 * 只读模型目录：宿主 `llm` 的 `listProviders()` × `listModels()`。
 *
 * 三条口径：
 * ① **服务缺席 ≠ 目录为空**：前者 `available: false`（章节导演整条不可用），后者 `available: true`
 *    但 `providers: []`（服务在、只是没配模型）。
 * ② **失败半径按服务商剪**：某一家 `listModels` 抛错或超时只剪掉这一家并计入 `failedProviders`，
 *    其余照常列出；`listProviders` 自身抛错仍向上抛（那是整面读不出来）。
 * ③ **不排序、不替用户挑**：顺序就是宿主注册顺序；「选哪条」只由用户的两次选择决定。
 */
export async function readDirectorModels(
  service: unknown, signal: AbortSignal,
): Promise<DirectorModelCatalog> {
  if (!isPlainRecord(service) || typeof service.listProviders !== 'function') {
    return { available: false, providers: [], failedProviders: 0 }
  }
  ensureNotAborted(signal)
  const providers: DirectorModelProvider[] = []
  let failedProviders = 0
  for (const entry of providerEntriesOf(service)) {
    ensureNotAborted(signal)
    // 每家各自计时：同一份总超时会让先慢的那家把后面几家一起拖下整面
    const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)])
    try {
      const models = await modelEntriesOf(service, entry.id, providerSignal)
      providers.push({ ...entry, models })
    } catch {
      ensureNotAborted(signal)
      failedProviders += 1
    }
  }
  return { available: true, providers, failedProviders }
}

async function completeViaStream(
  service: PlainRecord,
  stream: StreamLike,
  prompt: string,
  opts: DirectorLlmRequestOptions,
  route: DirectorLlmRoute,
): Promise<string> {
  if (opts.signal.aborted) throw abortedError()
  const request: DirectorLlmStreamRequest = {
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    signal: opts.signal,
  }
  let iterable: unknown
  try {
    iterable = stream.call(service, request)
  } catch (error: unknown) {
    throw error instanceof Error ? error : new Error(String(error))
  }
  if (!isAsyncIterable(iterable)) throw new Error('宿主 llm 服务的 stream 没有返回 async iterable')
  let text = ''
  for await (const chunk of iterable) {
    ensureNotAborted(opts.signal)
    const failure = finishFailureOf(chunk)
    if (failure !== null) throw new Error(failure)
    if (isTextDelta(chunk)) {
      text += chunk.text
      // 回执量纲上限：模型跑飞时不许把无界文本累到进程里再交给 JSON.parse
      if (text.length > MAX_REPLY_CHARS) {
        throw new Error(`章节导演回执超长（>${MAX_REPLY_CHARS} 字符），整批丢弃`)
      }
    }
  }
  return requireText(text)
}

function routeOf(route: DirectorLlmRoute | undefined): DirectorLlmRoute | undefined {
  if (route === undefined) return undefined
  const provider = route.provider.trim()
  const model = route.model.trim()
  return provider === '' || model === '' ? undefined : { provider, model }
}

/**
 * 可选服务的归一化入口：形状不认识 / 缺席 / 没选路由一律 `undefined`（调用方据此报不可用）。
 * 每次经 `ctx.get('llm')` 现查后再调用它；路由由调用方显式传入，没有缓存、没有注册序兜底。
 */
export function normalizeDirectorLlm(
  service: unknown, selected?: DirectorLlmRoute,
): NormalizedDirectorLlm | undefined {
  if (!isPlainRecord(service)) return undefined
  const route = routeOf(selected)
  const complete = service.complete
  // `complete(prompt, opts)` 不认识服务商 / 模型，只服务测试与替身：一旦调用方给了显式路由，
  // 就不能让这条支接管（否则外送对象由宿主默认决定，绕开 ADR-0136 的隐私边界）。
  if (typeof complete === 'function' && route === undefined) {
    const call = complete as CompleteLike
    return {
      route: 'complete',
      async complete(prompt: string, opts: DirectorLlmRequestOptions): Promise<string> {
        if (opts.signal.aborted) throw abortedError()
        const raw = await raceAbort(Promise.resolve(call.call(service, prompt, opts)), opts.signal)
        return requireText(raw)
      },
    }
  }
  const stream = service.stream
  if (typeof stream !== 'function') return undefined
  if (route === undefined) return undefined
  const call = stream as StreamLike
  return {
    route: 'stream',
    complete: (prompt, opts) => completeViaStream(service, call, prompt, opts, route),
  }
}