import { getDomain } from 'tldts'
import { siteOf } from './url.js'

export interface CookieEntry {
  domain: string
  hostOnly: boolean
  path: string
  name: string
  value: string
  /** 毫秒时间戳；null = 会话 cookie（进程内生存） */
  expires: number | null
  secure: boolean
  /** 传输面可见、脚本面不可读（脚本读 cookie 的 facade 会过滤掉这一格） */
  httpOnly: boolean
}

const keyOf = (domain: string, path: string, name: string): string => `${domain}\n${path}\n${name}`

/** 容量闸（单域 180、总量 3300）。jar 跨源共享且 headerFor 全表扫描，
 *  没有闸时一个恶意源站点就能灌爆它并拖慢此后每个请求；超出按插入序淘汰最旧的。 */
const MAX_COOKIES_PER_DOMAIN = 180
const MAX_COOKIES = 3300

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true
  if (!requestPath.startsWith(cookiePath)) return false
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/'
}

function hostMatches(host: string, entry: CookieEntry): boolean {
  if (entry.hostOnly) return host === entry.domain
  return host === entry.domain || host.endsWith(`.${entry.domain}`)
}

/** Cookie 的同站判据：**只按 eTLD+1**（RFC 6265 的 cookie 没有端口维度；拿头作用域那套连端口一起比，
 *  会把 `127.0.0.1:端口` 这类非默认端口的站点判成跨站）。任一侧解析不出 URL/站点即 false。 */
export function sameSiteForCookies(aUrl: string, bUrl: string): boolean {
  const siteOfUrl = (raw: string): string | null => {
    try {
      return siteOf(new URL(raw).hostname.toLowerCase())
    } catch {
      return null
    }
  }
  const a = siteOfUrl(aUrl)
  return a !== null && a !== '' && a === siteOfUrl(bUrl)
}

/** 域/路径/过期/secure 的 cookie jar（RFC 6265 子集）。
 *  一张表跨源共享（按域/路径粒度，两个同站源复用登录态）；脚本侧
 *  `source.cookieJar` 垫片仍按源隔离，两者不是同一张表。 */
export class CookieJar {
  private readonly store = new Map<string, CookieEntry>()

  absorb(url: string, setCookie: string[]): void {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return
    }
    const host = parsed.hostname.toLowerCase()
    for (const raw of setCookie) {
      const parts = raw.split(';').map((s) => s.trim())
      const pair = parts[0]
      // 首段即 name=value：切不出首段就没有可读的条目，与本循环的其余跳过同路
      if (pair === undefined) continue
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (name === '') continue

      // 头注入防线：名字/值里的控制字符一律拒绝（Cookie 值来自站点响应，不许带 CR/LF 进请求头）
      // eslint-disable-next-line no-control-regex -- 控制字符正是这一格的匹配对象（头注入防线），不是笔误
      if (/[\x00-\x1f\x7f]/.test(name) || /[\x00-\x1f\x7f]/.test(value)) continue

      let domain = host
      let hostOnly = true
      let path = '/'
      // Max-Age 与 Expires 按 RFC 6265 分开记：Max-Age 优先，且不受属性顺序影响。
      // 若按属性出现顺序让后出现的 Expires 覆盖先出现的 Max-Age，`Max-Age=3600; Expires=过去` 会被误删。
      let maxAgeExpires: number | null = null
      let expiresAt: number | null = null
      let domainAttr: string | null = null
      let secure = false
      let httpOnly = false

      for (const attr of parts.slice(1)) {
        const at = attr.indexOf('=')
        const key = (at < 0 ? attr : attr.slice(0, at)).trim().toLowerCase()
        const val = at < 0 ? '' : attr.slice(at + 1).trim()
        if (key === 'domain' && val !== '') {
          domainAttr = val.replace(/^\./, '').toLowerCase()
        } else if (key === 'path' && val !== '') {
          path = val.startsWith('/') ? val : '/'
        } else if (key === 'max-age') {
          const n = Number(val)
          if (Number.isFinite(n)) maxAgeExpires = Date.now() + n * 1000
        } else if (key === 'expires') {
          const t = Date.parse(val)
          if (Number.isFinite(t)) expiresAt = t
        } else if (key === 'secure') {
          secure = true
        } else if (key === 'httponly') {
          httpOnly = true
        }
      }
      if (domainAttr !== null) {
        // 公共后缀表（含私有段）：jar 跨源共享，`Domain=com` / `Domain=co.uk` / `Domain=github.io`
        // 会让一个源把 cookie 种给一整片站点。`Domain=localhost` 这类 host 自身形态放行（含 IP）。
        // eslint-disable-next-line no-control-regex -- 头注入防线：Domain 里的空白与控制字符也拒绝
        if (/[\s\x00-\x1f\x7f]/.test(domainAttr)) continue
        const registrable = getDomain(domainAttr, { allowPrivateDomains: true })
        if (registrable === null && domainAttr !== host) continue
        domain = domainAttr
        hostOnly = false
      }
      const expires = maxAgeExpires ?? expiresAt

      if (!hostMatches(host, { domain, hostOnly, path, name, value, expires, secure, httpOnly })) continue
      const key = keyOf(domain, path, name)
      if (expires !== null && expires <= Date.now()) {
        this.store.delete(key)
        continue
      }
      this.store.set(key, { domain, hostOnly, path, name, value, expires, secure, httpOnly })
      this.evictOverflow(domain)
    }
  }

  /** 插一条后收口：先按域裁到上限，再按总量裁；Map 插入序即「最旧在前」。
   *  「数一遍同域」是 O(表大小)/写，而表大小由总量闸自己封顶（`MAX_COOKIES`）——
   *  闸值下界即扫描上界，所以不为此另立一张按域索引（两份账迟早分叉）。 */
  private evictOverflow(domain: string): void {
    let inDomain = 0
    for (const e of this.store.values()) if (e.domain === domain) inDomain++
    if (inDomain > MAX_COOKIES_PER_DOMAIN) {
      for (const [key, e] of this.store) {
        if (e.domain !== domain) continue
        this.store.delete(key)
        if (--inDomain <= MAX_COOKIES_PER_DOMAIN) break
      }
    }
    while (this.store.size > MAX_COOKIES) {
      const oldest = this.store.keys().next().value
      if (oldest === undefined) break
      this.store.delete(oldest)
    }
  }

  /** 传输面：所有匹配条目都在（含 HttpOnly——登录态靠它）。 */
  headerFor(url: string): string {
    return headerOf(this.matched(url, false))
  }

  /** 脚本面：同站（eTLD+1；cookie 无端口维度）才看得见，且过滤掉 HttpOnly。
   *  作用域不是 URL（朗读引擎 id 一类）时读空——那不是可以判定同站的输入。 */
  scriptHeaderFor(url: string, scope: string): string {
    if (!sameSiteForCookies(url, scope)) return ''
    return headerOf(this.matched(url, true))
  }

  /** 脚本写 cookie：作用域外拒绝、不许覆写已存在的 HttpOnly（含父/子路径遮蔽），其余按同一张 jar 落。 */
  scriptSetCookie(url: string, raw: string, scope: string): void {
    if (!sameSiteForCookies(url, scope)) throw new Error(`Cookie 作用域外：${url}（源作用域 ${scope}）`)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return
    }
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname === '' ? '/' : parsed.pathname
    const now = Date.now()
    const pairs = cookiePairsOf(raw)
    for (const pair of pairs) {
      const name = pair.slice(0, pair.indexOf('=')).trim()
      for (const [key, entry] of this.store) {
        if (entry.expires !== null && entry.expires <= now) {
          this.store.delete(key)
          continue
        }
        if (
          entry.httpOnly &&
          entry.name === name &&
          hostMatches(host, entry) &&
          (pathMatches(path, entry.path) || pathMatches(entry.path, path))
        ) {
          throw new Error(`不允许覆盖 HttpOnly cookie：${name}`)
        }
      }
    }
    if (pairs.length > 0) this.absorb(url, pairs)
  }

  /** 脚本的 removeSessionCookies：只清作用域内的会话 cookie；作用域不是 URL 时 no-op。 */
  removeSessionCookiesFor(scope: string): void {
    for (const [key, entry] of this.store) {
      if (entry.expires !== null) continue
      if (!sameSiteForCookies(urlOfEntry(entry), scope)) continue
      this.store.delete(key)
    }
  }

  private matched(url: string, script: boolean): CookieEntry[] {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return []
    }
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname === '' ? '/' : parsed.pathname
    const https = parsed.protocol === 'https:'
    const now = Date.now()
    const matched: CookieEntry[] = []
    for (const [key, entry] of this.store) {
      if (entry.expires !== null && entry.expires <= now) {
        this.store.delete(key)
        continue
      }
      if (script && entry.httpOnly) continue
      if (!hostMatches(host, entry)) continue
      if (entry.secure && !https) continue
      if (!pathMatches(path, entry.path)) continue
      matched.push(entry)
    }
    // RFC 6265：路径长的先发；同长按创建顺序（Map 插入序，sort 稳定）——不按名字重排
    matched.sort((a, b) => b.path.length - a.path.length)
    return matched
  }

  entries(): CookieEntry[] {
    const now = Date.now()
    const out: CookieEntry[] = []
    for (const [key, entry] of this.store) {
      if (entry.expires !== null && entry.expires <= now) {
        this.store.delete(key)
        continue
      }
      out.push({ ...entry })
    }
    return out
  }

  /** CookieManager.removeSessionCookies 的口：清掉无过期时间的会话 cookie。 */
  removeSessionCookies(): void {
    for (const [key, entry] of this.store) if (entry.expires === null) this.store.delete(key)
  }
}

/** 匹配结果的请求头投影（空表 = 空串，不是 '; ' 垃圾） */
function headerOf(matched: CookieEntry[]): string {
  return matched.map((e) => `${e.name}=${e.value}`).join('; ')
}

/** cookie 串 → 可写的 name=value 对：属性（Path/Domain/Expires/...）不是键；整串塞给 absorb 会把第二个键当属性丢掉。 */
export function cookiePairsOf(raw: string): string[] {
  return raw
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .filter((s) => !/^(?:path|domain|expires|max-age|secure|httponly|samesite)\s*=/i.test(s))
    .filter((s) => s.includes('='))
}

/** 条目 → 它自己的作用域 URL（判同站与浏览器桥共用；scheme 只影响 secure 条目的可见性判定，这里取它自己的 secure）。 */
export function urlOfEntry(e: { readonly secure?: boolean; readonly domain: string; readonly path: string }): string {
  return `${e.secure === true ? 'https' : 'http'}://${e.domain}${e.path.startsWith('/') ? e.path : `/${e.path}`}`
}
