import { vi } from 'vitest'

/**
 * 面板级集成共用的**网络边界替身**：只演 `/novel-api` 的 HTTP 面（信封 / SSE / 下载流），
 * 其余请求一律交给用例自己响亮失败。
 *
 * 为什么收成一份：四个面板链路都要「render 整块 `NovelView` + 真实 `api.ts` + fetch 边界」，
 * 若各自抄一遍 url 解析、信封拼装与流控制器，形状漂移只会变成假红/假绿（判据同 `fake-host.ts`
 * 与 `tts-fakes.ts`：一个替身面只留一个住址）。
 *
 * 口径：
 *  ① 信封只有两种——`{ ok:true, value }` 与 `{ ok:false, error }`；后者用 `envelopeError` 造；
 *  ② 请求记录给出 path / query / body，断言读它们而不是读页面内部状态；
 *  ③ 未应的请求由用例 handler 自己抛（通常 `throw new Error('未预期的请求：…')`），
 *     这里绝不兜底成空响应。
 */

/** 一次被截住的请求：URL 三形态已归一，body 已按 JSON 解开（无体 = 空对象）。 */
export interface FetchCall {
  /** 原样 URL（断言前缀/整串用） */
  url: string
  /** `new URL(...).pathname`（不含 `/novel-api` 之外的 origin；相对 URL 以 http://novel.test 为基） */
  path: string
  /** 大写方法 */
  method: string
  query: URLSearchParams
  body: Record<string, unknown>
}

export interface HttpBoundary {
  calls: FetchCall[]
}

/** RequestInfo 三形态 → URL 串；直接 String() 会把 Request 变 `[object Object]`。 */
export function urlOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
}

/** 装网络边界：handler 命中则回包，未命中应自己抛错（替身不替用例决定「未知请求算成功」）。 */
export function installHttpBoundary(handler: (call: FetchCall) => Response | Promise<Response>): HttpBoundary {
  const calls: FetchCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input)
      const parsed = new URL(url, 'http://novel.test')
      const method = (init?.method ?? 'GET').toUpperCase()
      const rawBody = init?.body
      const body = typeof rawBody === 'string' ? (JSON.parse(rawBody) as Record<string, unknown>) : {}
      const call: FetchCall = { url, path: parsed.pathname, method, query: parsed.searchParams, body }
      calls.push(call)
      return handler(call)
    }),
  )
  return { calls }
}

/** 成功信封：`{ ok:true, value }` */
export function ok(value: unknown): Response {
  return new Response(JSON.stringify({ ok: true, value }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** 失败信封：`{ ok:false, error }`——客户端 `api.ts` 据此抛 `ApiClientError`。 */
export function envelopeError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** SSE 推送口：用例自己决定什么时候推一帧、什么时候收流（不拿墙钟等下一拍）。 */
export interface SseFeed {
  response: Response
  /** 推一帧 `{ job }` 信封体（`data: <json>` + 空行分隔） */
  pushJob(job: unknown): void
  /** 推一帧原文（坏帧/自定义帧用） */
  pushRaw(data: string): void
  close(): void
}

/** 任务流读口的替身：帧按 `data: …\n\n` 形状写，`close` 即流正常结束。 */
export function sseFeed(): SseFeed {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let closed = false
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  const write = (text: string): void => {
    if (closed || controller === null) return
    controller.enqueue(encoder.encode(text))
  }
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    pushJob(job: unknown): void {
      write(`data: ${JSON.stringify({ job })}\n\n`)
    },
    pushRaw(data: string): void {
      write(data)
    },
    close(): void {
      if (closed || controller === null) return
      closed = true
      controller.close()
    },
  }
}

/** 下载/字节流的推送口：分块喂字节，读完即 `close`。 */
export interface ByteFeed {
  response: Response
  push(chunk: string): void
  close(): void
}

/** `/novel-api/export` 的替身流：可带响应头（`x-novel-total-chapters` 由服务端写）。 */
export function byteFeed(headers: Record<string, string> = {}): ByteFeed {
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  let closed = false
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
    }),
    push(chunk: string): void {
      if (closed || controller === null) return
      controller.enqueue(encoder.encode(chunk))
    },
    close(): void {
      if (closed || controller === null) return
      closed = true
      controller.close()
    },
  }
}
