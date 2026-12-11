import { describe, expect, it } from 'vitest'
import { resolveHeaders } from '@dsh-novel/server/services/sources/source-eval.js'
import { headerOf, effectiveUserAgent } from '@dsh-novel/server/services/http/fetcher.js'
import type { Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { normalizeSource, rawHeaderRule } from '@dsh-novel/server/services/sources/normalize.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { must } from '../../../support/fixture.js'

/**
 * 动态请求头（headerRule）回归钉子：
 * `@js:`/`<js>` header 规则经沙箱求值得 JSON 头表；求值失败 → warn 回退静态头（不炸请求）。
 * 这类写法把设备号/鉴权头全放在 @js 规则里——把 @js 头规则当坏 JSON 丢弃
 * 会让请求 4004 → ruleDetailInit `$.data` 空 → 详情/目录全链路失败。
 */

const mkSource = (over: Partial<NovelSource> = {}): NovelSource => ({
  id: 'i',
  name: '顶点小说',
  baseUrl: 'https://a.com',
  enabled: true,
  groups: [],
  type: 'text',
  raw: {},
  rules: {
    searchUrl: null,
    exploreUrl: null,
    probeKeyword: null,
    bookUrlPattern: null,
    ruleBookList: null,
    ruleBookName: null,
    ruleAuthor: null,
    ruleBookUrl: null,
    ruleCoverUrl: null,
    ruleIntro: null,
    ruleLastChapter: null,
    ruleKind: null,
    ruleWordCount: null,
    ruleTocUrl: null,
    ruleChapterList: null,
    ruleChapterName: null,
    ruleChapterUrl: null,
    ruleDetailName: null,
    ruleDetailAuthor: null,
    ruleDetailCoverUrl: null,
    ruleDetailIntro: null,
    ruleDetailLastChapter: null,
    ruleDetailKind: null,
    ruleDetailWordCount: null,
    ruleDetailInit: null,
    ruleExploreUrl: null,
    ruleExploreKinds: [],
    ruleExploreList: null,
    ruleExploreName: null,
    ruleExploreAuthor: null,
    ruleExploreBookUrl: null,
    ruleExploreCoverUrl: null,
    ruleExploreIntro: null,
    ruleExploreKind: null,
    ruleExploreLastChapter: null,
    ruleExploreWordCount: null,
    ruleContent: 'x',
    nextTocUrl: null,
    nextPageUrl: null,
    header: null,
    loginUrl: null,
    jsLib: null,
    headerRule: null,
  },
  status: 'unverified',
  importedAt: 0,
  ...over,
})
// 探针仅需占位：下面的 header 规则不发网络请求
const fetcher: Fetcher = {
  fetchPage: async () => {
    throw new Error('不应触网')
  },
}

describe('normalize：header 单字段两形态', () => {
  const base = {
    bookSourceName: 'X',
    bookSourceUrl: 'https://a.com',
    ruleContent: 'id.c@text',
  }
  it('@js: 规则形态 → headerRule 保留、header 为 null、不报「非法 JSON」警告', () => {
    const rule = '@js:\nvar uid=java.randomUUID();\nJSON.stringify({"X-Device": String(uid)})'
    const r = normalizeSource({ ...base, header: rule })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBe(rule)
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(false)
  })
  it('<js>…</js> 规则形态同样识别（两前缀都算规则形态）', () => {
    const rule = '<js>JSON.stringify({"A":"b"})</js>'
    const r = normalizeSource({ ...base, header: rule })
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBe(rule)
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
  })
  it('漏枚举的大小写变体 @jS: 同样判规则（判据不是前缀枚举清单）', () => {
    const rule = '@jS:JSON.stringify({"A":"b"})'
    const r = normalizeSource({ ...base, header: rule })
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBe(rule)
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(false)
  })
  it('前导空白 + <js> 闭合标签 → 规则形态，原文（含空白）照存', () => {
    const rule = '  <js>JSON.stringify({"A":"b"})</js>'
    const r = normalizeSource({ ...base, header: rule })
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBe(rule)
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(false)
  })
  it('裸 js: 不判规则、按坏 JSON 点名（与 URL 模板侧 isJsForm 的刻意宽窄差）', () => {
    const r = normalizeSource({ ...base, header: 'js:JSON.stringify({"A":"b"})' })
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBeNull()
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(true)
  })
  it('静态 JSON 形态：header 解析、headerRule 为 null（互斥同源）', () => {
    const r = normalizeSource({ ...base, header: '{"User-Agent":"UA"}' })
    expect(must(r.source, 'r 归一化后的 source').rules.header).toEqual({ 'User-Agent': 'UA' })
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBeNull()
  })
  it('非规则的坏 JSON → 仍报警告（坏 JSON 不参与规则判别）', () => {
    const r = normalizeSource({ ...base, header: '{bad json' })
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(must(r.source, 'r 归一化后的 source').rules.headerRule).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(true)
  })
  it('rawHeaderRule：raw 版判别（load 存量重推通道）——非对象返回 undefined（别动存量）', () => {
    expect(rawHeaderRule({ header: '@js:1' })).toBe('@js:1')
    // 存量读口与导入侧同一把尺：前导空白不挡判别，原文照回（求值侧再剥）
    expect(rawHeaderRule({ header: ' @js:1' })).toBe(' @js:1')
    expect(rawHeaderRule({ header: '{"A":"b"}' })).toBeNull()
    expect(rawHeaderRule(null)).toBeUndefined()
    expect(rawHeaderRule('not-an-object')).toBeUndefined()
  })
})

describe('resolveHeaders（静态头 + 动态头规则的合并口径）', () => {
  it('无规则 → 静态头直答（含 auth/cookie 合并）', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, header: { Referer: 'https://r' } },
      auth: { cookies: { a: '1' } },
    })
    const h = await resolveHeaders(fetcher, s)
    expect(h).toEqual(headerOf(s))
    expect(h.Referer).toBe('https://r')
    expect(h.Cookie).toBe('a=1')
  })
  it('@js 规则求值 → JSON 头表生效，auth 在后占优（与静态形态同序）', async () => {
    const s = mkSource({
      rules: {
        ...mkSource().rules,
        headerRule: '@js:JSON.stringify({"X-Device":"dev-1","X-Shared":"from-rule"})',
      },
      auth: { headers: { 'X-Shared': 'from-auth' }, cookies: { sid: 's' } },
    })
    const h = await resolveHeaders(fetcher, s)
    expect(h['X-Device']).toBe('dev-1')
    expect(h['X-Shared']).toBe('from-auth') // auth 在后占优
    expect(h.Cookie).toBe('sid=s')
  })
  it('存量 headerRule 带前导空白：判据与剥前缀同一把尺，规则照常生效', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, headerRule: ' @js:JSON.stringify({"X-Dev":"d1"})' },
    })
    expect(await resolveHeaders(fetcher, s)).toMatchObject({ 'X-Dev': 'd1' })
  })
  it('headerRule 脚本拿到 engineContextOf 的非头能力位（deviceId）', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, headerRule: '@js:JSON.stringify({"X-Android": java.androidId()})' },
    })
    const withDevice: Fetcher = { ...fetcher, deviceId: 'dev-1' }
    // 回归钉子：头规则必须走引擎上下文单点——手拼上下文（只带 fetch/userAgent/jsLib）会让
    // deviceId 到不了脚本，java.androidId 抛「ctx.deviceId 未接线」并被回退吞掉。
    expect((await resolveHeaders(withDevice, s))['X-Android']).toBe('dev-1')
  })
  it('randomUUID 逐次求值 → 设备号每请求刷新（头规则每请求求值一次，不缓存结果）', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, headerRule: '@js:JSON.stringify({"D": java.randomUUID()})' },
    })
    const a = await resolveHeaders(fetcher, s)
    const b = await resolveHeaders(fetcher, s)
    expect(a.D).not.toBe(b.D)
    expect(String(a.D)).toMatch(/^[0-9a-f-]{36}$/)
  })
  it('规则求值抛错 → warn 后回退静态头（不炸请求：动态头拿不到就用声明里那份静态的）', async () => {
    const s = mkSource({ rules: { ...mkSource().rules, headerRule: '@js:null.boom', header: { 'X-Fallback': '1' } } })
    const warn = console.warn
    const captured: unknown[] = []
    console.warn = (...a: unknown[]) => {
      captured.push(a.join(' '))
    }
    try {
      const h = await resolveHeaders(fetcher, s)
      expect(h['X-Fallback']).toBe('1')
      expect(captured.some((m) => String(m).includes('动态头规则求值失败'))).toBe(true)
    } finally {
      console.warn = warn
    }
  })
  it('产物不是合法 JSON 对象 → 同样回退 + warn', async () => {
    const s = mkSource({ rules: { ...mkSource().rules, headerRule: '@js:"not-json-object"' } })
    const warn = console.warn
    console.warn = () => {}
    try {
      const h = await resolveHeaders(fetcher, s)
      expect(h).toEqual(headerOf(s))
    } finally {
      console.warn = warn
    }
  })
  it('存量脏值 headerRule（判据不认的形态）→ 静态头直答、不 warn', async () => {
    // 这一支只服务坏库：normalize / rehydrate 只会落 `@js:` / `<js>` 原文或 null。
    for (const dirty of ['foo', 'js:JSON.stringify({"X-Dev":"d1"})']) {
      const s = mkSource({ rules: { ...mkSource().rules, headerRule: dirty, header: { Referer: 'https://r' } } })
      const warn = console.warn
      const captured: unknown[] = []
      console.warn = (...a: unknown[]) => {
        captured.push(a.join(' '))
      }
      try {
        expect(await resolveHeaders(fetcher, s)).toEqual(headerOf(s))
        expect(captured, `${dirty} 不该产生 warning`).toHaveLength(0)
      } finally {
        console.warn = warn
      }
    }
  })
})

describe('effectiveUserAgent（java.getWebViewUA 的取值口径）', () => {
  it('源静态头里的 User-Agent 优先；没覆盖时回落缺省 UA（与 fetch 实际发的一致）', () => {
    expect(effectiveUserAgent(mkSource())).toMatch(/^Mozilla\/5\.0/)
    const s = mkSource({ rules: { ...mkSource().rules, header: { 'User-Agent': 'UA-from-source' } } })
    expect(effectiveUserAgent(s)).toBe('UA-from-source')
  })
})

/**
 * 头 JSON 的**宽松度**：严格解析失败后回落宽松解析两段式（口径与出处记在矩阵行 `b-header-js`）。
 * 严格解析一步到底时，「单引号形态的头」会被静默丢——这份输入允许把头写成单引号形态。
 * 选项 JSON 走的是同一套宽松解析（`request.ts` 的 parseOptionJson），头这条必须跟上。
 */
describe('头 JSON 的单引号宽松度（与选项 JSON 同一口径）', () => {
  it('静态 header 是单引号 JSON → 派生成头表，不作坏 JSON 丢弃', () => {
    const r = normalizeSource({
      bookSourceName: 'X',
      bookSourceUrl: 'https://a.com',
      ruleContent: 'id.c@text',
      header: "{'Referer':'https://r','User-Agent':'UA-x'}",
    })
    expect(r.ok).toBe(true)
    expect(r.source?.rules.header).toEqual({ Referer: 'https://r', 'User-Agent': 'UA-x' })
  })

  it('动态头规则产出单引号 JSON → 同样生效（宽松解析段兜住）', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, headerRule: "@js:\"{'X-Dev':'d1'}\"" },
    })
    expect(await resolveHeaders(fetcher, s)).toMatchObject({ 'X-Dev': 'd1' })
  })

  it('两种解析都不行的头串仍然回退静态、并点名（不猜结构）', async () => {
    const s = mkSource({
      rules: { ...mkSource().rules, headerRule: '@js:"{not json at all"}' },
    })
    expect(await resolveHeaders(fetcher, s)).toEqual(headerOf(s))
  })
})
