import { describe, expect, it } from 'vitest'
import { CookieJar } from '@dsh-novel/server/services/http/cookies.js'
import { pick } from '../../../support/fixture.js'

describe('CookieJar', () => {
  it('host-only cookie is sent to the same host only', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/x', ['sid=1; Path=/'])
    expect(jar.headerFor('https://a.test/y')).toBe('sid=1')
    expect(jar.headerFor('https://b.test/y')).toBe('')
    expect(jar.headerFor('https://sub.a.test/y')).toBe('')
  })

  it('domain cookie is sent to the domain and its subdomains', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/x', ['sid=1; Domain=.a.test; Path=/'])
    expect(jar.headerFor('https://a.test/y')).toBe('sid=1')
    expect(jar.headerFor('https://sub.a.test/y')).toBe('sid=1')
    expect(jar.headerFor('https://b.test/y')).toBe('')
  })

  it('path matching uses a path boundary and sends longer paths first', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['root=1; Path=/'])
    jar.absorb('https://a.test/', ['deep=2; Path=/api'])
    expect(jar.headerFor('https://a.test/api/books')).toBe('deep=2; root=1')
    expect(jar.headerFor('https://a.test/apix')).toBe('root=1')
  })

  it('same-path cookies keep creation order (not alphabetical)', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['b=1; Path=/'])
    jar.absorb('https://a.test/', ['a=2; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('b=1; a=2')
  })

  it('replaces the same name on the same domain/path and deletes on Max-Age=0', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['sid=1; Path=/'])
    jar.absorb('https://a.test/', ['sid=2; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('sid=2')
    jar.absorb('https://a.test/', ['sid=; Max-Age=0; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('')
  })

  it('expired cookies are not sent and are removed', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('')
    expect(jar.entries()).toHaveLength(0)
  })

  it('Secure cookies are only sent over https', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['sid=1; Secure; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('sid=1')
    expect(jar.headerFor('http://a.test/')).toBe('')
  })

  it('Max-Age wins over Expires regardless of attribute order', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['sid=1; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'])
    expect(jar.headerFor('https://a.test/')).toBe('sid=1')
    expect(pick(jar.entries(), 0).expires).toBeGreaterThan(Date.now())
  })

  it('rejects a single-label Domain (public-suffix guard for the shared jar)', () => {
    const jar = new CookieJar()
    jar.absorb('https://evil.com/', ['sid=1; Domain=com; Path=/'])
    expect(jar.entries()).toHaveLength(0)
    expect(jar.headerFor('https://good.com/')).toBe('')
  })

  it('rejects control characters in name/value (no header injection)', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['sid=x\r\nX-Injected: 1; Path=/'])
    expect(jar.entries()).toHaveLength(0)
    expect(jar.headerFor('https://a.test/')).toBe('')
  })

  it('removeSessionCookies only clears session cookies', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.test/', ['s=1'])
    jar.absorb('https://a.test/', ['p=2; Max-Age=3600'])
    jar.removeSessionCookies()
    expect(jar.headerFor('https://a.test/')).toBe('p=2')
  })

  it('单域容量闸：超出 180 条按插入序淘汰最旧的', () => {
    const jar = new CookieJar()
    for (let i = 0; i < 200; i++) jar.absorb('https://a.test/', [`c${i}=v; Path=/`])
    const entries = jar.entries()
    expect(entries).toHaveLength(180)
    expect(entries.some((e) => e.name === 'c0')).toBe(false) // 最旧的被裁
    expect(entries.some((e) => e.name === 'c199')).toBe(true) // 最新的在
  })

  it('总量容量闸：跨域累计超 3300 条时淘汰最旧的', () => {
    const jar = new CookieJar()
    // 19 个域 × 180 条 = 3420 > 3300；每域都不超单域上限
    for (let d = 0; d < 19; d++) {
      for (let i = 0; i < 180; i++) jar.absorb(`https://d${d}.test/`, [`c${i}=v; Path=/`])
    }
    expect(jar.entries()).toHaveLength(3300)
    // 3420 − 3300 = 120 条最早插入的被挤出，全部来自第一个域
    expect(jar.entries().filter((e) => e.domain === 'd0.test')).toHaveLength(60)
    expect(jar.entries().filter((e) => e.domain === 'd18.test')).toHaveLength(180)
  })
})

describe('HttpOnly 与脚本作用域（传输面 / 脚本面分口）', () => {
  it('传输 headerFor 带 HttpOnly；脚本 headerFor 不带（脚本能看到的只有非 HttpOnly 的同站条目）', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.com/', ['sid=1; Path=/; HttpOnly', 'lang=zh; Path=/'])
    expect(jar.headerFor('https://a.com/')).toBe('sid=1; lang=zh')
    expect(jar.scriptHeaderFor('https://a.com/', 'https://a.com')).toBe('lang=zh')
  })

  it('脚本面按同站（eTLD+1）收窄：跨站读空，同站子域可读，cookie 不含端口维度', () => {
    const jar = new CookieJar()
    // 域 cookie（host-only 本来就不发子域，别把「本就不该有」当成作用域判据）
    jar.absorb('https://s.com/', ['sid=1; Path=/; Domain=s.com'])
    expect(jar.scriptHeaderFor('https://s.com/', 'https://s.com')).toBe('sid=1')
    expect(jar.scriptHeaderFor('https://m.s.com/', 'https://s.com')).toBe('sid=1')
    expect(jar.scriptHeaderFor('https://other.com/', 'https://s.com')).toBe('')
    // RFC 6265 的 cookie 不带端口：不同端口仍同站
    expect(jar.scriptHeaderFor('https://s.com:8443/', 'https://s.com')).toBe('sid=1')
    // 作用域本身不是 URL（TTS engine id 一类）：读空、不抛
    expect(jar.scriptHeaderFor('https://s.com/', 'tts:builtin:x')).toBe('')
  })

  it('PSL：多标签公共后缀 Domain 一律拒（co.uk / github.io），合法域照收', () => {
    const jar = new CookieJar()
    jar.absorb('https://a.co.uk/', ['sid=1; Domain=co.uk'])
    expect(jar.entries()).toHaveLength(0)
    jar.absorb('https://x.github.io/', ['sid=1; Domain=github.io'])
    expect(jar.entries()).toHaveLength(0)
    jar.absorb('https://a.co.uk/', ['sid=2; Domain=a.co.uk; Path=/'])
    expect(jar.headerFor('https://a.co.uk/')).toBe('sid=2')
  })

  it('脚本 setCookie：作用域外拒绝、不许覆写 HttpOnly，其余照写', () => {
    const jar = new CookieJar()
    jar.absorb('https://s.com/', ['sid=server; Path=/; HttpOnly'])
    expect(() => jar.scriptSetCookie('https://other.com/', 'x=1; Path=/', 'https://s.com')).toThrow(/作用域/)
    expect(() => jar.scriptSetCookie('https://s.com/', 'sid=hack; Path=/', 'https://s.com')).toThrow(/HttpOnly/)
    expect(jar.headerFor('https://s.com/')).toBe('sid=server')
    jar.scriptSetCookie('https://s.com/', 'theme=dark; Path=/', 'https://s.com')
    expect(jar.headerFor('https://s.com/')).toBe('sid=server; theme=dark')
  })

  it('removeSessionCookiesFor 只清作用域内的会话 cookie（别的站的会话与本站持久都没事）', () => {
    const jar = new CookieJar()
    jar.absorb('https://s.com/', ['s=1'])
    jar.absorb('https://s.com/', ['p=2; Max-Age=3600'])
    jar.absorb('https://t.com/', ['s=3'])
    jar.removeSessionCookiesFor('https://s.com')
    expect(jar.headerFor('https://s.com/')).toBe('p=2')
    expect(jar.headerFor('https://t.com/')).toBe('s=3')
    // 非 URL 作用域：no-op，不抛
    jar.removeSessionCookiesFor('tts:builtin:x')
    expect(jar.headerFor('https://t.com/')).toBe('s=3')
  })
})
