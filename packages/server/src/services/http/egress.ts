import dns from 'node:dns'
import { isIP } from 'node:net'
import { FetchError } from './errors.js'

/**
 * 出站目的地策略的**唯一叶子**（不 import `fetcher.ts`，避免值环）：地址分类表、字面量闸、DNS 闸与
 * 抗 rebinding 的 `lookup` 钩子都住这里。
 *
 * 三种调用形态的边界：
 * - `trusted`：用户自己配置的端点（TTS 音频、订阅 URL）。只校验 scheme，不做私网判据。
 * - `source` 直连：`Agent({ connect: { lookup } })` 在**建连瞬间**校验并回传已校验 IP，消除
 *   「预检一个 IP、建连再解析一次」的 rebinding 窗口。
 * - `source` 代理：目标由代理解析，本仓无法钉 IP。只判字面量 host/IP；本地 DNS 失败**不** fail-closed
 *   （否则仅代理可达的站点与 Clash Fake-IP 全灭）。代理侧解析是明确残余（ADR-0170）。
 */

export type LookupFn = (host: string) => Promise<readonly string[]>

export type EgressPolicy =
  | { readonly mode: 'trusted' }
  | {
      readonly mode: 'source'
      /** 局域网/NAS 书源或自建局域网 TTS 的显式私网授权位（缺省 false） */
      readonly allowPrivate?: boolean
      /** 测试注入自定义解析；生产直连走 `node:dns` 的 `lookup({ all: true })` */
      readonly resolve?: LookupFn
    }

/** 合法 `trusted` 的唯一符号：所有允许 trusted 的调用点只准用这个常量（分层门禁按它扫）。 */
export const TRUSTED_EGRESS: EgressPolicy = Object.freeze({ mode: 'trusted' })

export type AddressClass = 'public' | 'private' | 'loopback' | 'link-local' | 'cgnat' | 'reserved'

const PROTOCOLS = new Set(['http:', 'https:'])

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    out.push(n)
  }
  return out
}

/** IPv6 → 16 字节；支持 `::` 压缩与末尾内嵌 IPv4（`::ffff:127.0.0.1`）。 */
function parseIpv6(ip: string): number[] | null {
  let s = ip.toLowerCase()
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)

  if (s.includes('.')) {
    const idx = s.lastIndexOf(':')
    if (idx < 0) return null
    const v4 = parseIpv4(s.slice(idx + 1))
    if (v4 === null) return null
    const [a, b, c, d] = v4
    if (a === undefined || b === undefined || c === undefined || d === undefined) return null
    s = `${s.slice(0, idx + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }

  const halves = s.split('::')
  if (halves.length > 2) return null
  const leftText = halves[0]
  const rightText = halves[1]
  const left = leftText === undefined || leftText === '' ? [] : leftText.split(':')
  const right = halves.length === 2 && rightText !== undefined && rightText !== '' ? rightText.split(':') : []
  const missing = 8 - left.length - right.length
  if (halves.length === 1 ? left.length !== 8 : missing < 0) return null
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  const bytes: number[] = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    const n = Number.parseInt(group, 16)
    bytes.push((n >> 8) & 0xff, n & 0xff)
  }
  return bytes
}

function classifyV4([a, b, c, d]: number[]): AddressClass {
  if (a === undefined || b === undefined || c === undefined || d === undefined) return 'reserved'
  if (a === 0) return 'reserved' // 0.0.0.0/8
  if (a === 10) return 'private'
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat' // 100.64/10
  if (a === 127) return 'loopback'
  if (a === 169 && b === 254) return 'link-local'
  if (a === 172 && b >= 16 && b <= 31) return 'private'
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return 'reserved' // 192.0.0/24, 192.0.2/24
  if (a === 192 && b === 168) return 'private'
  if (a === 198 && (b === 18 || b === 19)) return 'reserved' // 198.18/15（Fake-IP / benchmark）
  if (a === 198 && b === 51 && c === 100) return 'reserved' // 198.51.100/24
  if (a === 203 && b === 0 && c === 113) return 'reserved' // 203.0.113/24
  if (a >= 224) return 'reserved' // 组播 + 保留 + 广播
  return 'public'
}

function classifyV6(bytes: number[]): AddressClass {
  const [b0, b1] = bytes
  if (b0 === undefined || b1 === undefined) return 'reserved'
  // ::ffff:0:0/96（IPv4-mapped）：内层 32 位按 IPv4 判（`::ffff:127.0.0.1` 与 `::ffff:7f00:1` 同一条路）
  if (bytes.slice(0, 10).every((x) => x === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return classifyV4(bytes.slice(12))
  }
  if (bytes.every((x) => x === 0)) return 'reserved' // ::
  if (bytes.slice(0, 15).every((x) => x === 0) && bytes[15] === 1) return 'loopback' // ::1
  // ::/96（废弃 IPv4-compatible IPv6，如 ::127.0.0.1 / ::10.0.0.1）按内层 IPv4 判
  if (bytes.slice(0, 12).every((x) => x === 0)) return classifyV4(bytes.slice(12))
  if (b0 === 0x01 && b1 === 0x00 && bytes.slice(2, 8).every((x) => x === 0)) return 'reserved' // 0100::/64 (Discard-Only)
  if ((b0 & 0xfe) === 0xfc) return 'private' // fc00::/7
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return 'link-local' // fe80::/10
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return 'reserved' // fec0::/10 (deprecated site-local)
  if (b0 === 0xff) return 'reserved' // ff00::/8
  if (b0 === 0x20 && b1 === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) return 'reserved' // 2001:0::/32 (Teredo)
  if (b0 === 0x20 && b1 === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return 'reserved' // 2001:db8::/32
  if (b0 === 0x20 && b1 === 0x02) return 'reserved' // 2002::/16 (6to4)
  if (b0 === 0x00 && b1 === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) return 'reserved' // 64:ff9b::/96 & 64:ff9b:1::/48
  return 'public'
}

/**
 * 地址分类的**唯一 DENY 表**：`public` 之外的每一类都拒绝。认不出的字符串按 `reserved` 处理
 * （宁拒不放），不要回落成 public。
 */
export function classifyAddress(ip: string): AddressClass {
  const s = ip.trim().replace(/^\[|\]$/g, '')
  const v4 = parseIpv4(s)
  if (v4 !== null) return classifyV4(v4)
  const v6 = parseIpv6(s)
  if (v6 !== null) return classifyV6(v6)
  return 'reserved'
}

function hostOf(url: URL): string {
  return url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
}

function isLocalhost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost')
}

function parseUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new FetchError(`出站地址不是合法 URL：${rawUrl}`, { url: rawUrl })
  }
  return url
}

/**
 * 同步字面量校验（不触发 DNS）：
 * 1) WHATWG `new URL` 归一（`2130706433`、`0x7f000001`、`127.1` 会被折叠成 `127.0.0.1`）；
 * 2) 只放行 `http:` / `https:`；
 * 3) `source` 且未授权私网时：拒 `localhost` / `*.localhost` / 字面量非 public IP。
 */
export function assertEgressLiteral(rawUrl: string, policy: EgressPolicy): URL {
  const url = parseUrl(rawUrl)
  if (!PROTOCOLS.has(url.protocol)) {
    throw new FetchError(`出站只接受 http(s) 地址，拒绝 ${url.protocol}：${rawUrl}`, { url: rawUrl })
  }
  if (policy.mode === 'trusted' || policy.allowPrivate === true) return url
  const host = hostOf(url)
  if (isLocalhost(host)) {
    throw new FetchError(`出站目标指向本机（${host}），书源默认不可访问：${rawUrl}`, { url: rawUrl })
  }
  if (isIP(host) !== 0 && classifyAddress(host) !== 'public') {
    throw new FetchError(`出站目标不是公网地址（${host}），书源默认不可访问：${rawUrl}`, { url: rawUrl })
  }
  return url
}

const DNS_TIMEOUT_MS = 5_000

/** 解析全部 A/AAAA。DNS 失败/超时一律 `FetchError`（fail-closed），不回落成「没解析到就放行」。 */
async function resolveHost(
  host: string,
  policy: Extract<EgressPolicy, { mode: 'source' }>,
): Promise<readonly string[]> {
  const work =
    policy.resolve === undefined
      ? dns.promises.lookup(host, { all: true }).then((rows) => rows.map((r) => r.address))
      : policy.resolve(host)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`DNS 解析超时（>${DNS_TIMEOUT_MS}ms）`)), DNS_TIMEOUT_MS)
    timer.unref()
  })
  try {
    const out = await Promise.race([work, timeout])
    if (out.length === 0) throw new Error('DNS 没有返回地址')
    return out
  } catch (e) {
    throw new FetchError(`出站域名解析失败：${host}（${e instanceof Error ? e.message : String(e)}）`, {
      url: `http://${host}/`,
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 完整校验：字面量 +（直连时）DNS。
 * `proxied: true` 只跑字面量闸——代理侧解析不在本进程可见范围，本地 DNS 失败也不该把
 * 「只有代理能通」的站点判死；残余写进 ADR-0170。
 */
export async function assertEgressUrl(
  rawUrl: string,
  policy: EgressPolicy,
  opts?: { proxied?: boolean },
): Promise<URL> {
  const url = assertEgressLiteral(rawUrl, policy)
  if (policy.mode === 'trusted' || policy.allowPrivate === true) return url
  const host = hostOf(url)
  if (isIP(host) !== 0 || opts?.proxied === true) return url
  const blocked = firstNonPublicAddress(await resolveHost(host, policy))
  if (blocked !== undefined) {
    throw new FetchError(`出站目标解析到非公网地址（${blocked}），书源默认不可访问：${rawUrl}`, { url: rawUrl })
  }
  return url
}

/** 解析结果逐条过分类闸：直连的预检与建连钩子共用这一条判据（见 `ADR-0170`）。 */
function firstNonPublicAddress(addresses: readonly string[]): string | undefined {
  return addresses.find((address) => classifyAddress(address) !== 'public')
}

export type GuardedLookup = (
  hostname: string,
  options: dns.LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
) => void

/**
 * undici `connect.lookup` 的钩子：在**真正建连**的解析里逐条分类，把校验通过的地址直接交给 socket。
 * 这是直连 `source` 模式抗 DNS rebinding 的关键——不要改成「先 assertEgressUrl、再让 undici 自己解析」。
 */
export function createGuardedLookup(policy: Extract<EgressPolicy, { mode: 'source' }>): GuardedLookup {
  return (hostname, options, callback) => {
    void (async () => {
      try {
        const rawAddrs = isIP(hostname) !== 0 ? [hostname] : await resolveHost(hostname, policy)
        const wantFamily = options.family === 4 || options.family === 6 ? options.family : 0
        const addrs = wantFamily === 0 ? rawAddrs : rawAddrs.filter((addr) => isIP(addr) === wantFamily)
        if (addrs.length === 0) {
          const notFound = new Error(`DNS 未返回匹配 IPv${wantFamily} 的地址：${hostname}`) as NodeJS.ErrnoException
          notFound.code = 'ENOTFOUND'
          throw notFound
        }
        if (policy.allowPrivate !== true) {
          const blocked = firstNonPublicAddress(addrs)
          if (blocked !== undefined) {
            throw new FetchError(`出站目标解析到非公网地址（${blocked}），书源默认不可访问：${hostname}`, {
              url: `http://${hostname}/`,
            })
          }
        }
        if (options.all === true) {
          callback(
            null,
            addrs.map((address) => ({
              address,
              family: isIP(address),
            })),
          )
          return
        }
        const first = addrs[0]
        if (first === undefined) throw new Error('DNS 没有返回地址')
        callback(null, first, isIP(first))
      } catch (e) {
        const err = e instanceof Error ? (e as NodeJS.ErrnoException) : new Error(String(e))
        callback(err, '')
      }
    })()
  }
}
