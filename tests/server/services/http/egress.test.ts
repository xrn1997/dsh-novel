import { describe, expect, it } from 'vitest'
import {
  assertEgressLiteral,
  assertEgressUrl,
  classifyAddress,
  createGuardedLookup,
  TRUSTED_EGRESS,
} from '@dsh-novel/server/services/http/egress.js'
import type { EgressPolicy } from '@dsh-novel/server/services/http/egress.js'
import { FetchError } from '@dsh-novel/server/services/http/errors.js'

const SOURCE: EgressPolicy = { mode: 'source' }
const SOURCE_LAN: EgressPolicy = { mode: 'source', allowPrivate: true }

describe('classifyAddress：唯一 DENY 表', () => {
  it.each([
    ['0.0.0.0', 'reserved'],
    ['0.1.2.3', 'reserved'],
    ['127.0.0.1', 'loopback'],
    ['10.0.0.1', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'link-local'],
    ['100.64.0.1', 'cgnat'],
    ['198.18.0.1', 'reserved'],
    ['198.19.255.255', 'reserved'],
    ['192.0.0.1', 'reserved'],
    ['198.51.100.7', 'reserved'],
    ['203.0.113.7', 'reserved'],
    ['224.0.0.1', 'reserved'],
    ['255.255.255.255', 'reserved'],
    ['::', 'reserved'],
    ['::1', 'loopback'],
    ['fc00::1', 'private'],
    ['fd12:3456::1', 'private'],
    ['fe80::1', 'link-local'],
    ['ff02::1', 'reserved'],
    ['2001:db8::1', 'reserved'],
    ['64:ff9b::127.0.0.1', 'reserved'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['::ffff:7f00:1', 'loopback'],
    ['::ffff:a00:1', 'private'],
    ['8.8.8.8', 'public'],
    ['1.1.1.1', 'public'],
    ['2001:4860:4860::8888', 'public'],
  ])('%s → %s', (ip, expected) => {
    expect(classifyAddress(ip)).toBe(expected)
  })
})

describe('assertEgressLiteral：字面量闸', () => {
  it('trusted 放行本机，source 拒绝', () => {
    expect(() => assertEgressLiteral('http://127.0.0.1:8080/x', TRUSTED_EGRESS)).not.toThrow()
    expect(() => assertEgressLiteral('http://127.0.0.1:8080/x', SOURCE)).toThrow(FetchError)
    expect(() => assertEgressLiteral('http://[::1]:8080/x', SOURCE)).toThrow(FetchError)
  })
  it('WHATWG 归一后的十进制/十六进制/短写 IPv4 也拒', () => {
    for (const raw of ['http://2130706433/', 'http://0x7f000001/', 'http://127.1/']) {
      expect(() => assertEgressLiteral(raw, SOURCE)).toThrow(FetchError)
    }
  })
  it('localhost 与 *.localhost 拒；allowPrivate 放行', () => {
    expect(() => assertEgressLiteral('http://localhost:8080/', SOURCE)).toThrow(FetchError)
    expect(() => assertEgressLiteral('http://a.localhost/', SOURCE)).toThrow(FetchError)
    expect(() => assertEgressLiteral('http://localhost:8080/', SOURCE_LAN)).not.toThrow()
  })
  it('非 http(s) 一律拒，allowPrivate 也不放宽', () => {
    for (const raw of ['file:///etc/passwd', 'data:text/html,x', 'gopher://x/']) {
      expect(() => assertEgressLiteral(raw, TRUSTED_EGRESS)).toThrow(FetchError)
      expect(() => assertEgressLiteral(raw, SOURCE_LAN)).toThrow(FetchError)
    }
  })
  it('公网字面量放行', () => {
    expect(() => assertEgressLiteral('https://8.8.8.8/x', SOURCE)).not.toThrow()
  })
})

describe('assertEgressUrl：DNS 闸', () => {
  it('直连：任一解析结果落在 DENY 段即拒', async () => {
    const policy: EgressPolicy = { mode: 'source', resolve: async () => ['8.8.8.8', '127.0.0.1'] }
    await expect(assertEgressUrl('https://a.example/', policy)).rejects.toBeInstanceOf(FetchError)
  })
  it('直连：全公网放行；DNS 失败/超时 fail-closed', async () => {
    const ok: EgressPolicy = { mode: 'source', resolve: async () => ['8.8.8.8'] }
    await expect(assertEgressUrl('https://a.example/', ok)).resolves.toBeInstanceOf(URL)
    const bad: EgressPolicy = {
      mode: 'source',
      resolve: async () => {
        throw new Error('SERVFAIL')
      },
    }
    await expect(assertEgressUrl('https://a.example/', bad)).rejects.toBeInstanceOf(FetchError)
    const empty: EgressPolicy = { mode: 'source', resolve: async () => [] }
    await expect(assertEgressUrl('https://a.example/', empty)).rejects.toBeInstanceOf(FetchError)
  })
  it('代理模式只判字面量：不因本地 DNS 失败 fail-closed', async () => {
    const bad: EgressPolicy = {
      mode: 'source',
      resolve: async () => {
        throw new Error('ENOTFOUND')
      },
    }
    await expect(assertEgressUrl('https://only-via-proxy.example/', bad, { proxied: true })).resolves.toBeInstanceOf(
      URL,
    )
    await expect(assertEgressUrl('http://127.0.0.1:8080/', bad, { proxied: true })).rejects.toBeInstanceOf(FetchError)
  })
  it('allowPrivate 跳过 DNS 判据', async () => {
    const policy: EgressPolicy = { mode: 'source', allowPrivate: true, resolve: async () => ['192.168.1.5'] }
    await expect(assertEgressUrl('http://nas.lan/', policy)).resolves.toBeInstanceOf(URL)
  })
})

describe('createGuardedLookup：建连瞬间钉 IP', () => {
  it('私网解析回错误，公网回地址与 family', async () => {
    const lookup = createGuardedLookup({ mode: 'source', resolve: async () => ['8.8.8.8'] })
    const ok = await new Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family?: number }>(
      (resolve) => {
        lookup('a.example', {}, (err, address, family) =>
          resolve({ err, address, ...(family === undefined ? {} : { family }) }),
        )
      },
    )
    expect(ok.err).toBeNull()
    expect(ok.address).toBe('8.8.8.8')
    expect(ok.family).toBe(4)

    const deny = createGuardedLookup({ mode: 'source', resolve: async () => ['127.0.0.1'] })
    const bad = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      deny('a.example', {}, (err) => resolve(err))
    })
    expect(bad).toBeInstanceOf(Error)
  })
})
