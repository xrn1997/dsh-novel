import { describe, expect, it } from 'vitest'
import { must } from '../../support/fixture.js'
import { engineFetch, engineFetchGet, engineFetchPost } from '@dsh-novel/server/services/engine-fetch.js'
import type { FetchedPage, Fetcher, FetchInit } from '@dsh-novel/server/services/http/fetcher.js'

/** 抓取姿态的直测面：引擎桥只决定 FetchInit 的政策位（method / noFollow），
 *  真正跟不跟重定向由守门 fetcher 一张表决定。 */

const pageOf = (url: string): FetchedPage => ({
  raw: Buffer.from('ok'),
  finalUrl: url,
  contentType: 'text/plain',
  charset: 'utf-8',
  status: 200,
  setCookie: [],
  headers: {},
})

const capture = (): { fetcher: Fetcher; seen: FetchInit[] } => {
  const seen: FetchInit[] = []
  return {
    seen,
    fetcher: {
      fetchPage: async (url: string, init?: FetchInit): Promise<FetchedPage> => {
        seen.push(init ?? {})
        return pageOf(url)
      },
    },
  }
}

describe('engineFetchPost 的抓取姿态', () => {
  it('POST + 不跟重定向（对齐 java.get：脚本要读 Location/3xx 状态，跟了就拿不到跳转目标）', async () => {
    const { fetcher, seen } = capture()
    await engineFetchPost(fetcher, { 'X-Source': '1' })('https://a.test/p', 'a=1', { 'X-Script': '2' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      method: 'POST',
      body: 'a=1',
      noFollow: true,
      headers: { 'X-Source': '1', 'X-Script': '2' },
    })
  })
})

describe('URL 选项 js 在引擎桥的处理（只书源请求缝执行）', () => {
  it('点名 warn 后按原 URL 发出——认了不执行等于把改 URL/头的脚本静默丢掉', async () => {
    const seen: string[] = []
    const warns: string[] = []
    const orig = console.warn
    console.warn = (...a: unknown[]) => {
      warns.push(a.join(' '))
    }
    try {
      const fetcher: Fetcher = {
        fetchPage: async (url: string): Promise<FetchedPage> => {
          seen.push(url)
          return pageOf(url)
        },
      }
      await engineFetch(fetcher, {})('https://plain.test/x,{"js":"java.url"}')
    } finally {
      console.warn = orig
    }
    expect(warns.join('\n')).toMatch(/js 钩子/)
    expect(seen).toEqual(['https://plain.test/x'])
  })
})

describe('engineFetchGet 的抓取姿态（既有口径的邻居钉子）', () => {
  it('GET + 不跟重定向（GET 姿态不带 method 键，fetch 缺省即 GET）', async () => {
    const { fetcher, seen } = capture()
    await engineFetchGet(fetcher, {})('https://a.test/g')
    expect(seen[0]).toMatchObject({ noFollow: true })
    expect('method' in must(seen[0], 'first init')).toBe(false)
  })
})
