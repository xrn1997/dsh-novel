import { ApiClientError, networkErrorOf } from './api.js'
import type { ApiEnvelope } from '@dsh-novel/shared/wire.js'
import { NOVEL_API_PREFIX, queries } from '@dsh-novel/shared/wire.js'

/**
 * 范围导出下载：fetch 流式读取 → Blob；进度按已收字节回调（from/to 缺席 = 全本）；
 * 失败（headers 未发）为 JSON 信封 → ApiClientError；signal 取消即断。
 */
export async function streamExport(opts: {
  sourceId: string
  bookKey: string
  title: string
  /** 导出范围（1 基含端，缺省全本——两个键都缺席即零参数旧链接） */
  from?: number
  to?: number
  onProgress: (bytes: number, totalChapters: string | null) => void
  signal: AbortSignal
}): Promise<Blob> {
  // 范围键按需建：两个键都缺席 = 零参数旧链接（`encodeQuery` 本来也丢 undefined，这里只是不建键）
  const q = queries.exportBook({
    sourceId: opts.sourceId,
    url: opts.bookKey,
    title: opts.title,
    ...(opts.from === undefined ? {} : { from: opts.from }),
    ...(opts.to === undefined ? {} : { to: opts.to }),
  })
  let res: Response
  try {
    res = await fetch(`${NOVEL_API_PREFIX}/${q}`, { signal: opts.signal })
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    throw networkErrorOf(e)
  }
  if (!res.ok || res.body === null) {
    // 失败在首包前 → 走 JSON 错误信封（还没开始流式输出）
    const env = (await res.json().catch(() => null)) as ApiEnvelope<never> | null
    throw new ApiClientError(env?.error?.code ?? 'Unknown', res.status, env?.error?.message ?? `HTTP ${res.status}`)
  }
  // 头是本仓服务端写的（`dispatch` 的 `String(plan.totalInRange)`）：解析不成立就当缺席，读取面按
  // 「只报字节」处理——代理改写或旧服务端不认这个头时，不该把脏串念成「共 N 章」。
  const rawTotal = res.headers.get('x-novel-total-chapters')
  const total = rawTotal !== null && /^\d+$/.test(rawTotal) ? rawTotal : null
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let bytes = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    bytes += value.byteLength
    opts.onProgress(bytes, total)
  }
  return new Blob(parts as BlobPart[], { type: 'text/plain;charset=utf-8' })
}

/** Blob → 浏览器下载（临时 <a download> 点击，立即回收） */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
