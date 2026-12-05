/**
 * 宿主可选 `llm` 服务的窄桥。
 *
 * **接口出处是宿主发布物，不是记忆**：该服务只公开流式接口（`stream`），没有
 * `complete` / `chat` / `generate` 一类便捷方法。因此本桥收两层：
 *
 * ① 宿主真实面：`listProviders()` → `listModels(provider)` 解析一条路由，再用 `stream` 拼
 *    `text-delta`。服务缺席（或组合里没挂 LLM 插件）时这条路径根本不该被走到——调用方
 *    经 `ctx.get('llm')` 现查，拿不到就不排任务；`inject` 里**永远没有 `'llm'`**。
 * ② 可注入的极窄替身面：`complete(prompt, { signal }) => Promise<string>`，只服务测试与
 *    少数自己实现这一形状的组合。两条面共用 `DirectorLlmClient`，导演插件只认它。
 *
 * 形状不认识的返回值一律拒绝（不猜、不把对象强转成字符串）；超时与 abort 归调用方的
 * `AbortController`，本文件只保证「已 abort 就绝不发起宿主调用」。
 */

/** 一次导演请求的取消位：插件在超时或卸载时 abort。 */
export interface DirectorLlmRequestOptions {
  signal: AbortSignal
}

/** 导演插件唯一消费的模型面：一次 prompt → 一段原始文本（围栏/JSON 由 schema 层清洗）。 */
export interface DirectorLlmClient {
  complete(prompt: string, opts: DirectorLlmRequestOptions): Promise<string>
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

interface LlmRoute {
  provider: string
  model: string
}

/** 服务实例 → 已解析路由：`listModels` 可能打网络，成功后不重复解析；失败不缓存。 */
const routeCache = new WeakMap<object, LlmRoute>()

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

function providerIdsOf(service: PlainRecord): string[] {
  const lister = service.listProviders
  if (typeof lister !== 'function') return []
  let raw: unknown
  try {
    raw = (lister as ProvidersLike).call(service)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const entry of raw) {
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id !== '') ids.push(entry.id)
  }
  return ids
}

async function modelIdsOf(
  service: PlainRecord, provider: string, fallback: string | undefined, signal: AbortSignal,
): Promise<string[]> {
  const lister = service.listModels
  if (typeof lister !== 'function') return fallback === undefined ? [] : [fallback]
  const raw = await raceAbort(Promise.resolve((lister as ModelsLike).call(service, provider)), signal)
  if (!Array.isArray(raw)) return fallback === undefined ? [] : [fallback]
  const ids: string[] = []
  for (const entry of raw) {
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id !== '') ids.push(entry.id)
  }
  if (ids.length === 0 && fallback !== undefined) return [fallback]
  return ids
}

async function resolveRoute(service: PlainRecord, signal: AbortSignal): Promise<LlmRoute> {
  const cached = routeCache.get(service)
  if (cached !== undefined) return cached
  const providerProp = typeof service.provider === 'string' && service.provider !== '' ? service.provider : undefined
  const modelProp = typeof service.model === 'string' && service.model !== '' ? service.model : undefined
  const fromDirectory = providerIdsOf(service)
  const providers = fromDirectory.length > 0 ? fromDirectory : providerProp === undefined ? [] : [providerProp]
  for (const provider of providers) {
    ensureNotAborted(signal)
    const fallback = provider === providerProp ? modelProp : undefined
    const models = await modelIdsOf(service, provider, fallback, signal)
    ensureNotAborted(signal)
    const model = models[0]
    if (model !== undefined) {
      const route: LlmRoute = { provider, model }
      routeCache.set(service, route)
      return route
    }
  }
  throw new Error('宿主 llm 服务没有可用的 provider/model 路由')
}

async function completeViaStream(
  service: PlainRecord,
  stream: StreamLike,
  prompt: string,
  opts: DirectorLlmRequestOptions,
): Promise<string> {
  if (opts.signal.aborted) throw abortedError()
  const route = await resolveRoute(service, opts.signal)
  ensureNotAborted(opts.signal)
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

/**
 * 可选服务的归一化入口：形状不认识 / 缺席一律 `undefined`（调用方据此报不可用）。
 * 每次经 `ctx.get('llm')` 现查后再调用它；路由缓存按服务实例身份，不跨实例复用。
 */
export function normalizeDirectorLlm(service: unknown): NormalizedDirectorLlm | undefined {
  if (!isPlainRecord(service)) return undefined
  const complete = service.complete
  if (typeof complete === 'function') {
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
  const call = stream as StreamLike
  return {
    route: 'stream',
    complete: (prompt, opts) => completeViaStream(service, call, prompt, opts),
  }
}