/**
 * URL 纯工具（独立 module：absUrl 是请求组装与链接规约的公共依赖，
 * 放在 bridge 会让 request/engine-fetch/bridge 三方成环：bridge→engineFetch→request→bridge）。
 * 选项后缀那一族同住这里：装配书目的一侧（bridge）也要按同一口径绝对化并保留 `,{option}`，
 * 而它不能 import request——同一个环。
 */
import { URL_OPTION_SPLIT } from '@dsh-novel/engine/index.js'
import { isIP } from 'node:net'
import { getDomain } from 'tldts'

/** URL 绝对化：空 / javascript: / 值内部含空白（多值拼接的产物）/ new URL 解析失败 → null（不猜）。
 *
 * 「内部含空白」这一条不是防御性冗余：属性终端把条目里多个 `<a>` 的同一个
 * href 收成多值后，上层以 `\n` 拼接，而 `new URL()` 会**静默吃掉**换行——两截路径拼成一个
 * 看着合法、实际不存在的 URL（多源同型，证据见矩阵行 `b-url-value-first-item`）。
 * 宁可 null（上层按「URL 取不到」如实报错），不产出冒充成功的错 URL。
 * 只拦 WHATWG 解析器会**吃掉**的制表/换行符（`\t\n\r`）——空格不在此列：空格会被百分号编码成
 * `%20`（浏览器同行为），拦空格会打死书名里真带空格的源（英文小说一类）。 */
export function absUrl(href: string | null | undefined, base: string): string | null {
  if (href === null || href === undefined) return null
  const h = href.trim()
  if (h === '' || /^\s*javascript:/i.test(h)) return null
  if (/[\t\n\r]/.test(h)) return null
  try {
    return new URL(h, base).toString()
  } catch {
    return null
  }
}

/** URL 尾部 `,{option}` 后缀切分（章节/下一页 URL 常带——嗅探语义）。
 *  只认「逗号 + 完整 JSON 对象收尾」形态（严格 JSON 或单引号形态），正文里的 `{a,b}` 不误剥。
 *  `suffix` 是**原文**（含逗号），绝对化后原样接回——选项语义由 assembleRequest 在抓取时解释。 */
export function splitUrlOption(href: string): { url: string; suffix: string | null } {
  const m = URL_OPTION_SPLIT.exec(href)
  if (m === null) return { url: href, suffix: null }
  // 同 parseUrlOption 的切分口径（命中即无条件取串首部分，不做尾段 JSON 校验）：
  // 命中即切、**不校验尾段是不是合法 JSON**——后缀原文保留给抓取时的 assembleRequest
  // 解释（解析失败 → 无选项 + warn，URL 已干净）；`{a,b}` 形态不受影响（逗号后不是 `{`，正则不命中）。
  return { url: href.slice(0, m.index).trimEnd(), suffix: href.slice(m.index) }
}

/** URL 尾部的 `,{"webView":true}` 选项后缀剥离（兼容入口——语义即 splitUrlOption().url）。
 *  `webView:true` 已由源请求缝执行；这里只剥选项文本，选项语义归 assembleRequest。 */
export function stripUrlOption(href: string): string {
  return splitUrlOption(href).url
}

/** 绝对化并保留选项后缀（章节/下一页 URL 的组装口径：
 *  URL 部分按 baseUrl 绝对化，`",{option}"` 接回）。不要先 strip 再绝对化：POST/charset
 *  选项会在目录落库时被丢弃，API 型章节端点（POST body 模板）会全部退化成裸 GET。 */
export function absUrlKeepOption(href: string, base: string): string | null {
  const { url, suffix } = splitUrlOption(href)
  const abs = absUrl(url, base)
  if (abs === null) return null
  return suffix === null ? abs : abs + suffix
}

/**
 * 站点归属键（eTLD+1）：`www.qidian.com` 与 `m.qidian.com` 同为 `qidian.com`。
 * IP / `localhost` / 单标签局域网主机没有 eTLD+1，回退为**精确小写 host**（`192.168.1.5` 仍是它自己）。
 * 取不到注册域（例如公共后缀本身、畸形 host）时同样回退原文——判据宁可窄，不要编一个不存在的站点。
 *
 * 这是头作用域、Cookie 脚本作用域与重定向「同站」判断的**唯一**站点键；不要在别处再写一份
 * `endsWith('.' + host)` 的抄本（那份只认父子域，兄弟子域会误判）。
 */
export function siteOf(host: string): string {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (h === '' || h === 'localhost' || !h.includes('.') || isIP(h) !== 0) return h
  try {
    return getDomain(h) ?? h
  } catch {
    return h
  }
}

/**
 * 源级头/重定向的「同站」判据：同 eTLD+1 且同端口。
 * 端口按 `URL.port` 比较——WHATWG 会把默认端口归一成空串，所以 `http://a.com` 与 `https://a.com`
 * 端口相同（都是空），仍判同站；是否允许携带凭据由 `isSchemeDowngrade` 另判，两件事不混。
 * 显式不同端口（`:8080` vs `:8443`）判非同站，宁可少带。
 */
export function sameSiteForHeaders(aUrl: string, bUrl: string): boolean {
  let a: URL
  let b: URL
  try {
    a = new URL(aUrl)
    b = new URL(bUrl)
  } catch {
    return false
  }
  if (a.port !== b.port) return false
  return siteOf(a.hostname) === siteOf(b.hostname)
}

/** 仅判协议降级（`https:` → `http:`）：降级后不得再携带鉴权头。解析失败按「不降级」处理，由调用方的 URL 校验兜底。 */
export function isSchemeDowngrade(fromUrl: string, toUrl: string): boolean {
  try {
    return new URL(fromUrl).protocol === 'https:' && new URL(toUrl).protocol === 'http:'
  } catch {
    return false
  }
}

/** 静态字面 URL 提取用：只认 `http(s)://` 开头、遇空白/引号/模板定界符即止。 */
const LITERAL_URL = /https?:\/\/[^\s"'<>`{}|\\^]+/gi

/**
 * 从 `searchUrl` / `exploreUrl` 的**静态字面** `http(s)://` 段提取额外站点（eTLD+1）。
 *
 * 为什么只认字面：模板里的 `{{key}}`、`@js:`/`<js>` 脚本段在解析期没有可信的最终地址；
 * 从脚本源码里猜 URL 等于把「源自己写的字符串」当成「声明过的端点」。`loginUrl` 故意不在此列：
 * 它常是第三方登录域，把源站鉴权头按它外送是跨站凭据泄露。
 */
export function extraAllowedSitesOf(rules: {
  readonly searchUrl: string | null
  readonly exploreUrl: string | null
}): ReadonlySet<string> {
  const sites = new Set<string>()
  for (const text of [rules.searchUrl, rules.exploreUrl]) {
    if (text === null || /^\s*(?:@js:|<js>)/i.test(text)) continue
    for (const hit of text.matchAll(LITERAL_URL)) {
      const raw = hit[0].replace(/[),.;]+$/, '')
      try {
        const u = new URL(raw)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
        const site = siteOf(u.hostname)
        if (site !== '') sites.add(site)
      } catch {
        // 不是完整 URL 的残段（模板断在中间）不算声明；不猜
      }
    }
  }
  return sites
}
