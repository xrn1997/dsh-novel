import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { onTestFinished } from 'vitest'
import { makeTempDir } from '../../temp-dir.js'
import { requestUrlOf as requestUrl } from '../../support/fetch-input.js'
import { ReadingService } from '@dsh-novel/server/services/reading/reading.js'
import { createApiHandler } from '@dsh-novel/server/api/dispatch.js'
import type { ApiHandlerOptions } from '@dsh-novel/server/api/dispatch.js'
import type { ApiEnvelope, ApiErrorBody, JobState, SearchJobSnapshot } from '@dsh-novel/shared/wire.js'

/** 起真 http.Server（127.0.0.1:0）承载 dispatch——忠实覆盖 Node 原生 req/res 语义 */
export async function startServer(
  service: ReadingService,
  opts?: ApiHandlerOptions,
): Promise<{ base: string; close: () => Promise<void> }> {
  const handler = createApiHandler(service, opts)
  const server = http.createServer((req, res) => {
    void handler(req, res).catch(() => {
      /* handler 内部已 writeError 兜底 */
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/**
 * `Response.json()` 的 `any` 只在这三处落地：路由回包一律是统一信封（`ApiEnvelope`），
 * 形状判形一次，用例侧就只跟具体 payload 类型打交道，不再一路 `as any` 往下传。
 */
export async function envelopeOf<T>(res: Response): Promise<ApiEnvelope<T>> {
  return (await res.json()) as ApiEnvelope<T>
}

/** 成功信封的 value：缺席即回包与用例脱节，响亮失败而不是让下游 undefined 蒙对。 */
export async function valueOf<T>(res: Response): Promise<T> {
  const env = await envelopeOf<T>(res)
  if (env.value === undefined) throw new Error(`回包不是成功信封（ok=${String(env.ok)}）`)
  return env.value
}

/** 失败信封的 error：成功信封走这条即用例与契约脱节。 */
export async function errorOf(res: Response): Promise<ApiErrorBody> {
  const env = await envelopeOf<unknown>(res)
  if (env.error === undefined) throw new Error('回包不是错误信封')
  return env.error
}

/** 抓取替身的入参判形；实现与 services 面共用同一份。 */
export { requestUrl }

/** 轮询 `sources/job-status` 到导入任务终态。`api` 由调用方注入：各套件各有自己的 server base。 */
export async function waitImport(
  api: (path: string, init?: RequestInit) => Promise<Response>,
  jobId: string,
): Promise<JobState> {
  return completedJob<JobState>(jobId, async () => valueOf(await api('sources/job-status')))
}

/** 整轮消费至服务端关流。流中途切轮的时序由专门的逐帧用例验证。 */
export async function readSearchFrames(res: Response): Promise<SearchJobSnapshot[]> {
  const frames: SearchJobSnapshot[] = []
  for (const event of (await res.text()).split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5))
      .join('\n')
    if (data !== '') frames.push((JSON.parse(data) as { job: SearchJobSnapshot }).job)
  }
  return frames
}

type FixturePage = string | Response | null

/** 每条用户流程独占一个服务和数据目录，只替换站点响应。 */
export async function readingApi(htmlOf: (url: string) => FixturePage | Promise<FixturePage> = () => null) {
  const dir = await makeTempDir('novel-flow-')
  const service = await ReadingService.create({
    dir,
    fetchImpl: async (input) => {
      const body = await htmlOf(requestUrl(input))
      if (body instanceof Response) return body
      return body === null
        ? new Response('', { status: 404 })
        : new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    },
  })
  onTestFinished(() => service.shutdown())
  const { base, close } = await startServer(service)
  onTestFinished(close)
  const api = (path: string, init?: RequestInit) => fetch(`${base}/novel-api/${path}`, init)
  const importSource = async (source: unknown) => {
    const { jobId } = await valueOf<{ jobId: string }>(
      await api('sources/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ name: 's.json', text: JSON.stringify(source) }] }),
      }),
    )
    return waitImport(api, jobId)
  }
  return { dir, api, importSource, service, base }
}

/** 只等待本次提交的任务，避免把上一轮终态当作本次结果。 */
export async function completedJob<T extends { id: string; phase: string }>(
  jobId: string,
  read: () => Promise<{ job: T | null }>,
): Promise<T> {
  for (let i = 0; i < 500; i++) {
    const { job } = await read()
    if (job?.id === jobId && job.phase !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`后台任务 ${jobId} 未在限时内收尾`)
}
