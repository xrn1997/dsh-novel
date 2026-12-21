import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiEventStream } from '../../../packages/client/src/app/api.js'

/** 把响应体按给定块喂给 SSE 读流：每块独立到达，跨块行尾（\r|\n）必须拼回同一行。 */
function stubStream(chunks: string[]): void {
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk))
      c.close()
    },
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
  )
}

async function framesOf(chunks: string[]): Promise<string[]> {
  stubStream(chunks)
  const frames: string[] = []
  await apiEventStream('/stream', (data) => frames.push(data), new AbortController().signal)
  return frames
}

describe('apiEventStream 的 SSE 分帧', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('LF / CRLF / CR 行尾都认，单行 data 帧解析一致', async () => {
    expect(await framesOf(['data: a\r\n\r\ndata: b\r\rdata: c\n\n'])).toEqual(['a', 'b', 'c'])
  })

  it('CRLF 跨块切开（\\r | \\n）不被误认成空行：多行 data 不被提前截帧', async () => {
    expect(await framesOf(['data: line1\r', '\ndata: line2\r\n', '\r\n'])).toEqual(['line1\nline2'])
  })

  it('块尾单独悬着的 CR 留到下一块，与下一块的 \\n 配成同一行尾', async () => {
    expect(await framesOf(['data: one\r', '\r', 'data: two\r', '\r'])).toEqual(['one', 'two'])
  })
})
