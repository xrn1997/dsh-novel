import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import iconv from 'iconv-lite'
import { createFetcher, declaredCharsetOf, decodeBody } from '@dsh-novel/server/services/http/fetcher.js'
import { makeTempDir } from '../temp-dir.js'
import { must } from '../support/fixture.js'
import { loadCases, makeReplayFetch } from './harness.js'
import { recordBodyOf, recordFetch, writeCapture, MAX_PAGE_BYTES, sanitizedPage, parseManifest } from './record.js'

/**
 * 采集侧脱敏时按生产解码链读文本。落盘及回放的字节和状态由下方闭环核对。
 */
describe('采集落盘解码（与生产同链）', () => {
  it('带引号的字符集仍按声明脱敏，保留 UTF-16 字节序标记', () => {
    const bytes = iconv.encode('第一章 {"token":"Q12"}', 'utf16-le', { addBOM: true })
    const clean = sanitizedPage(bytes, 'text/html; charset="utf-16le"')
    expect(iconv.decode(clean, 'utf16-le')).toBe('第一章 {"token":"[REDACTED]"}')
    expect(clean.subarray(0, 2)).toEqual(bytes.subarray(0, 2))
  })

  it('旧版页面也只接受夹具 pages 目录内的文件', () => {
    const manifest = (file: string) => JSON.stringify({ keyword: '书', pages: { 'https://books.example': file } })
    expect(() => parseManifest(manifest('pages/0-abc.html'))).not.toThrow()
    expect(() => parseManifest(manifest('pages/../source.json'))).toThrow(/manifest/)
  })

  it('GBK 响应：落盘是真中文，不是乱码（旧写法在这条上必红）', () => {
    const gbk = iconv.encode('第一章 初入江湖', 'gbk')
    const stored = recordBodyOf(gbk, 'https://x/y.html', 'text/html; charset=gbk')
    expect(stored).toBe('第一章 初入江湖')
    expect(gbk.toString('utf8')).not.toBe('第一章 初入江湖') // 旧写法确实错（红检的等价物）
  })

  it('无 content-type 时走 meta 嗅探（GBK 页声明在 <meta> 里）', () => {
    const html = '<html><head><meta charset="gbk"></head><body>正文甲</body></html>'
    const stored = recordBodyOf(iconv.encode(html, 'gbk'), 'https://x/y.html', undefined)
    expect(stored).toContain('正文甲')
  })

  it('UTF-8 响应照常', () => {
    expect(recordBodyOf(Buffer.from('你好', 'utf8'), 'https://x/y.html', 'text/html; charset=utf-8')).toBe('你好')
  })

  it('`declaredCharsetOf` 只认响应头里的 charset（大小写不敏感）', () => {
    expect(declaredCharsetOf('text/html; charset=GBK')).toBe('GBK')
    expect(declaredCharsetOf('text/html')).toBeUndefined()
    expect(declaredCharsetOf(undefined)).toBeUndefined()
  })
})

describe('请求录制、落盘和离线回放', () => {
  const url = 'https://books.example/chapter'
  const source = { bookSourceName: '离线样本', bookSourceUrl: 'https://books.example' }
  const post = (chapter: number): RequestInit => ({ method: 'POST', body: `chapter=${chapter}` })

  it('过大的声明长度与未声明长度的超限流都不进入夹具', async () => {
    for (const response of [
      new Response('x', { headers: { 'Content-Length': String(MAX_PAGE_BYTES + 1) } }),
      new Response(new Uint8Array(MAX_PAGE_BYTES + 1)),
    ]) {
      const recorder = recordFetch(async () => response)
      await expect(recorder.fetchImpl(url)).rejects.toThrow(/超过大小上限/)
      expect(recorder.pages.size).toBe(0)
    }
  })

  it('同址的 HEAD、204 和错误状态独立回放，空响应保持 null body', async () => {
    const dir = await makeTempDir('record-empty-')
    const recorder = recordFetch(async (_, init) => {
      if (init?.method === 'HEAD') return new Response(null, { status: 200 })
      return init?.method === 'POST' ? new Response(null, { status: 204 }) : new Response('缺章', { status: 404 })
    })
    await recorder.fetchImpl(url, { method: 'HEAD' })
    await recorder.fetchImpl(url, post(1))
    await recorder.fetchImpl(url)
    await writeCapture(dir, source, '书', recorder.pages)
    const replay = makeReplayFetch(must(loadCases(dir)[0], '录制结果'))
    expect(await replay(url, { method: 'HEAD' })).toMatchObject({ status: 200, body: null })
    expect(await replay(url, post(1))).toMatchObject({ status: 204, body: null })
    const error = await replay(url)
    expect(error.status).toBe(404)
    expect(await error.text()).toBe('缺章')
  })

  it('同址双 POST 逆序回放，原始 GBK 和未声明编码的响应分别交生产解码链处理', async () => {
    const dir = await makeTempDir('record-post-')
    const first = iconv.encode('第一章正文', 'gbk')
    const second = iconv.encode('第二章正文', 'gbk')
    const recorder = recordFetch(async (_, init) =>
      init?.body === 'chapter=1'
        ? new Response(Uint8Array.from(first), { headers: { 'content-type': 'text/html; charset=gbk' } })
        : new Response(Uint8Array.from(second), { status: 201 }),
    )
    await recorder.fetchImpl(url, post(1))
    await recorder.fetchImpl(url, post(2))
    await writeCapture(dir, source, '书', recorder.pages)
    const replay = makeReplayFetch(must(loadCases(dir)[0], '录制结果'))
    const b = await replay(new Request(url, post(2)))
    expect(b.status).toBe(201)
    expect(b.headers.get('content-type')).toBeNull()
    const bytes = Buffer.from(await b.arrayBuffer())
    expect(bytes).toEqual(second)
    expect(recordBodyOf(bytes, url, 'text/plain; charset=gbk')).toBe('第二章正文')
    const a = await replay(url, post(1))
    expect(a.headers.get('content-type')).toBe('text/html; charset=gbk')
    expect(Buffer.from(await a.arrayBuffer())).toEqual(first)
    await expect(replay(url)).rejects.toThrow(/fixture 缺失.*GET/)
    await expect(replay(url, post(3))).rejects.toThrow(/fixture 缺失.*POST/)
  })

  it.each([302, 307])('回放 %i 跳转时，由生产 fetcher 决定改 GET 或保留 POST', async (status) => {
    const dir = await makeTempDir('record-redirect-')
    const recorder = recordFetch(async (input) =>
      input === url ? new Response(null, { status, headers: { location: '/landing' } }) : new Response('正文'),
    )
    const replayPage = (fetchImpl: typeof globalThis.fetch) =>
      createFetcher({ fetchImpl, egress: { mode: 'source', allowPrivate: false } }).fetchPage(url, {
        method: 'POST',
        body: 'chapter=1',
      })
    await replayPage(recorder.fetchImpl)
    await writeCapture(dir, source, '书', recorder.pages)
    const page = await replayPage(makeReplayFetch(must(loadCases(dir)[0], '录制结果')))
    expect(page.finalUrl).toBe('https://books.example/landing')
    expect(page.redirectedMethod).toBe(status === 302 ? 'GET' : 'POST')
    expect(decodeBody(page)).toBe('正文')
  })

  it('不落明文请求凭据，响应头只留必要字段；正文脱敏后仍按原编码解码', async () => {
    const dir = await makeTempDir('record-redact-')
    const token = 'Q12'
    const recorder = recordFetch(
      async () =>
        new Response(Uint8Array.from(iconv.encode('第一章 {"token":"' + token + '"}', 'gbk')), {
          headers: { 'content-type': 'text/plain; charset=gbk', 'set-cookie': 'a=' + token },
        }),
    )
    const requestUrl = url + '?token=' + token
    const init = { method: 'POST', headers: { authorization: token }, body: 'token=' + token + '&chapter=2' }
    await recorder.fetchImpl(requestUrl, init)
    await writeCapture(
      dir,
      { ...source, header: { Authorization: token }, searchUrl: requestUrl },
      '书',
      recorder.pages,
    )
    for (const file of ['source.json', 'manifest.json']) {
      expect(await fs.readFile(path.join(dir, file), 'utf8')).not.toContain(token)
    }
    const fetch = makeReplayFetch(must(loadCases(dir)[0], '录制结果'))
    const response = await fetch(url + '?token=rotated', { ...init, body: 'token=rotated&chapter=2' })
    expect(response.headers.get('set-cookie')).toBeNull()
    const body = Buffer.from(await response.arrayBuffer())
    expect(body.includes(token)).toBe(false)
    expect(iconv.decode(body, 'gbk')).toBe('第一章 {"token":"[REDACTED]"}')
    expect(sanitizedPage(body, response.headers.get('content-type') ?? undefined)).toEqual(body)
  })
})
