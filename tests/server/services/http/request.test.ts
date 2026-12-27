import { describe, expect, it } from 'vitest'
import { must } from '../../../support/fixture.js'
import {
  assembleRequest,
  buildSearchRequest,
  fetchInitOf,
  parseUrlOption,
  stripUrlOption,
  absUrlKeepOption,
} from '@dsh-novel/server/services/http/request.js'
import { preEvaluateUrlJs, resolveJsSearchTemplate } from '@dsh-novel/server/services/sources/search-template.js'
import type { Fetcher } from '@dsh-novel/server/services/http/fetcher.js'
import { JsSandboxError } from '@dsh-novel/engine/errors.js'
import { createSourceEval } from '@dsh-novel/server/services/sources/source-eval.js'
import type { ScriptEvalFactory } from '@dsh-novel/server/services/sources/search-template.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'

/** 宁吵不瞒：选项里的未知键不许静默丢弃（这套输入还带本插件不消费的 dnsIp/bodyJs/type 等键） */
describe('URL 选项的未知键留痕', () => {
  const captureWarn = (run: () => unknown): string[] => {
    const warns: string[] = []
    const orig = console.warn
    console.warn = (...a: unknown[]) => {
      warns.push(a.join(' '))
    }
    try {
      run()
    } finally {
      console.warn = orig
    }
    return warns
  }

  it('含本插件不支持的键 → 点名这些键', () => {
    const warns = captureWarn(() =>
      assembleRequest('https://x/api,{"method":"POST","dnsIp":"1.2.3.4","bodyJs":"@js:1"}', {}, 'https://x'),
    )
    expect(warns.join('\n')).toMatch(/dnsIp/)
    expect(warns.join('\n')).toMatch(/bodyJs/)
  })

  it('retry 键进入请求计划（非 2xx 额外重试次数）', () => {
    const plan = assembleRequest('https://x/api,{"retry":2}', {}, 'https://x')
    expect(plan.retry).toBe(2)
  })

  it('只含支持的键 → 一条 warn 都不发', () => {
    const warns = captureWarn(() =>
      assembleRequest(
        'https://x/api,{"method":"POST","body":"a=1","charset":"gbk","headers":{"Referer":"https://x"}}',
        {},
        'https://x',
      ),
    )
    expect(warns).toEqual([])
  })
})

/** URL 模板请求形态：纯 URL / url,{json} 选项 / 相对 URL 按 baseUrl 解析 */
describe('assembleRequest + fetchInitOf（选项语义唯一主人）', () => {
  it('baseUrl=null 不做绝对化（@js ajax 形态：URL 由脚本自己拼）', () => {
    expect(assembleRequest('/rel?a={{key}}', { key: '书' }, null).url).toBe('/rel?a=%E4%B9%A6')
    expect(assembleRequest('/rel?a={{key}}', { key: '书' }, 'https://s.com').url).toBe('https://s.com/rel?a=%E4%B9%A6')
  })
  it('GET 姿态：不带 method/body 键（fetch 缺省即 GET）', () => {
    const init = fetchInitOf(assembleRequest('https://s.com/s?q={{key}}', { key: 'x' }, null), { Cookie: 'a=1' })
    expect(init).toEqual({ headers: { Cookie: 'a=1' } })
    expect('method' in init).toBe(false)
  })
  it('POST：method/body + 表单默认 urlencoded；计划 headers 覆盖 baseHeaders 同名', () => {
    const plan = assembleRequest(
      'https://s.com/s,{"method":"POST","body":"s={{key}}","headers":{"X-A":"1"}}',
      { key: '书' },
      null,
    )
    const init = fetchInitOf(plan, { 'X-A': 'base', Cookie: 'c=1' })
    expect(init.method).toBe('POST')
    expect(init.body).toBe('s=%E4%B9%A6')
    expect(init.headers).toMatchObject({
      'X-A': '1',
      Cookie: 'c=1',
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    expect(plan.charset).toBeUndefined()
  })
  it('HEAD：带 method 且不带 body（元数据探测不发体，口径与出处见矩阵 b-opt-method-head）', () => {
    // 矩阵行 b-opt-method-head：method 按声明原样用（HEAD 不是 POST）——把它降级成 GET 等于把降级当成实现。
    const plan = assembleRequest('https://s.com/s,{"method":"HEAD","body":"a=1"}', {}, null)
    expect(plan.method).toBe('HEAD')
    expect(plan.body, 'HEAD 声明了 body 也不发（否则一次探测变成真的写请求）').toBeUndefined()
    const init = fetchInitOf(plan, { Cookie: 'c=1' })
    expect(init.method).toBe('HEAD')
    expect('body' in init).toBe(false)
    // 表单默认 urlencoded 头也不该被补上（没有体可编）
    expect(init.headers['Content-Type']).toBeUndefined()
  })
  it('charset 透传到计划（解码优先级交给 fetchTextPage）', () => {
    expect(assembleRequest('https://s.com/x,{"charset":"gbk"}', {}, null).charset).toBe('gbk')
  })
  it('buildSearchRequest 是 assembleRequest 的搜索专用薄壳', () => {
    expect(
      buildSearchRequest('/so/{{key}}/{{page}}', { key: 'a', page: 1 }, 'https://s.com', { trimFirstPage: true }).url,
    ).toBe('https://s.com/so/a')
  })
})

/** 表单体的 charset 编码：声明了非 UTF-8 charset 时，表单体（含 `{{key}}` 代入的关键词）
 *  按该 charset 编码后再发。
 *  charset 同时管请求编码与解码链：只用在解码链（fetchTextPage → decodeBody）时，声明 GBK 的站点
 *  收到 UTF-8 关键词就搜不到——请求编码与解码共用这份声明，不在两处各判。
 *  注：未转义的体可直接按表单百分号编码；本仓的体已过 interpolateUrl 的 UTF-8 转义，
 *  故按「转义段解码后重编码」处理——效果等价，且不会二次编码。 */
describe('charset 参与请求编码（请求编码与解码链共用同一 charset）', () => {
  it('charset=gbk：表单体里的中文按 GBK 转义', () => {
    const plan = assembleRequest(
      'https://s.com/s,{"method":"POST","charset":"gbk","body":"s={{key}}"}',
      { key: '青春' },
      null,
    )
    expect(plan.body).toBe('s=%C7%E0%B4%BA')
  })
  it('charset=UTF-8：体原样不动（存量 verified 源的形态）', () => {
    const plan = assembleRequest(
      'https://s.com/s,{"method":"POST","charset":"UTF-8","body":"s={{key}}"}',
      { key: '书' },
      null,
    )
    expect(plan.body).toBe('s=%E4%B9%A6')
  })
  it('模板里直写的中文同样按 charset 转义', () => {
    const plan = assembleRequest('https://s.com/s,{"method":"POST","charset":"gbk","body":"s=书"}', {}, null)
    expect(plan.body).toBe('s=%CA%E9')
  })
  it('ASCII 转义段与分隔符原样保留（不二次编码）', () => {
    const plan = assembleRequest('https://s.com/s,{"method":"POST","charset":"gbk","body":"a=%41&b=1"}', {}, null)
    expect(plan.body).toBe('a=%41&b=1')
  })
  it('未声明 charset：体仍是 UTF-8 转义（缺省姿态不变）', () => {
    const plan = assembleRequest('https://s.com/s,{"method":"POST","body":"s={{key}}"}', { key: '书' }, null)
    expect(plan.body).toBe('s=%E4%B9%A6')
  })

  // GET 的 query 与 POST 体共用同一份 charset 声明：杰奇等 GBK 老站只认 `%D0%A1%CB%B5`，
  // 插值期产出的 UTF-8 `%E4%B9%A6` 在站端解成乱码 → 0 命中（B1）。
  it('charset=gbk：GET query 里的中文按 GBK 转义，路径与分隔符不动', () => {
    const plan = assembleRequest(
      '/书/{{key}}?q={{key}}&p={{page}},{"charset":"gbk"}',
      { key: '书', page: 1 },
      'https://s.com',
    )
    // 路径段保持插值期的 UTF-8 转义（charset 只管 query）；`&`/`=` 是分隔符，不重编码
    expect(plan.url).toBe('https://s.com/%E4%B9%A6/%E4%B9%A6?q=%CA%E9&p=1')
    // ruleUrl 是「实际发出的规则 URL」的相对形态：loginCheckJs 复用时看到同一份编码
    expect(plan.ruleUrl).toBe('/书/%E4%B9%A6?q=%CA%E9&p=1')
  })
  it('charset=gbk：fragment 不参与 query 编码；绝对/相对 URL 同口径', () => {
    const plan = assembleRequest('/s?q={{key}}#f={{key}},{"charset":"gbk"}', { key: '书' }, 'https://s.com')
    expect(plan.url).toBe('https://s.com/s?q=%CA%E9#f=%E4%B9%A6')
    const noQuery = assembleRequest('/s/{{key}},{"charset":"gbk"}', { key: '书' }, 'https://s.com')
    expect(noQuery.url).toBe('https://s.com/s/%E4%B9%A6')
  })
  it('charset=UTF-8 别名 / 认不出的 charset：query 原样（认不出由解码链点名）', () => {
    const utf8 = assembleRequest('/s?q={{key}},{"charset":"UTF-8"}', { key: '书' }, 'https://s.com')
    expect(utf8.url).toBe('https://s.com/s?q=%E4%B9%A6')
    const unknown = assembleRequest('/s?q={{key}},{"charset":"no-such"}', { key: '书' }, 'https://s.com')
    expect(unknown.url).toBe('https://s.com/s?q=%E4%B9%A6')
  })
})

describe('parseUrlOption', () => {
  it('纯 URL：无 ,{ → 选项 undefined', () => {
    expect(parseUrlOption('/search?q={{key}}')).toEqual({ urlPart: '/search?q={{key}}', option: undefined })
  })
  it('POST 选项形态：URL 与 JSON 分离，method/body/charset 提取', () => {
    const r = parseUrlOption('/search.html,{"method":"POST","body":"searchkey={{key}}","charset":"gbk"}')
    expect(r.urlPart).toBe('/search.html')
    expect(r.option).toMatchObject({ method: 'POST', body: 'searchkey={{key}}', charset: 'gbk' })
  })
  it('单引号 JSON 形态：宽容解析（引号不苛求合法 JSON）', () => {
    const r = parseUrlOption("/s.php,{'charset':'utf-8','method':'POST','body':'s={{key}}'}")
    expect(r.option).toMatchObject({ method: 'POST', body: 's={{key}}' })
  })
  it('headers 双重编码（JSON 字符串）→ 解析成对象；非法 → undefined', () => {
    const r = parseUrlOption('/x,{"headers":"{\\"User-Agent\\":\\"UA\\"}"}')
    expect(r.option?.headers).toEqual({ 'User-Agent': 'UA' })
    const bad = parseUrlOption('/x,{"headers":"not json"}')
    // 先钉「选项在场」：对可选链取字段时，整份选项没解出来也会让这条蒙对
    expect(must(bad.option, '非法 headers 那次的选项').headers).toBeUndefined()
  })
  it('headers 双重编码且键/值是裸标识符（#126）：全部收下，数字值也按字符串发', () => {
    const r = parseUrlOption(
      '/api,{"headers":"{packname:com.mfyueduqi.book,cnid:14001,version:5.6.0,vcode:98,platform:android,uid:90684954,appname:aks,oscode:28,channelId:14001}"}',
    )
    expect(must(r.option, '裸值 headers 那次的选项').headers).toEqual({
      packname: 'com.mfyueduqi.book',
      cnid: '14001',
      version: '5.6.0',
      vcode: '98',
      platform: 'android',
      uid: '90684954',
      appname: 'aks',
      oscode: '28',
      channelId: '14001',
    })
  })
  it('webView 标志透传（我们不支持，调用方 warning）', () => {
    expect(parseUrlOption('/x,{"webView":true}').option?.webView).toBe(true)
  })
  it('选项 JSON 非法 → URL 仍无条件切分，只是没有选项（切分先于解析）', () => {
    // 解析选项**之前**就把 URL 切干净——解析失败只意味着「没有选项」，不意味着
    // 「整串是 URL」：留着 `,{…}` 会把选项串带进 URL，站点回 404。
    const r = parseUrlOption('/x,{not json at all}')
    expect(r.urlPart).toBe('/x')
    expect(r.option).toBeUndefined()
    const curly = parseUrlOption('/c/1.html,{webView:“true”}')
    expect(curly.urlPart).toBe('/c/1.html')
    expect(curly.option).toBeUndefined()
  })
  // 选项分隔的逗号两侧允许空白：输入里就写 `, {...}` 带空格，切分不苛求紧贴 `{`
  it('逗号两侧空白的选项形态（宽容切分）', () => {
    const r = parseUrlOption('/s.php, {   "charset": "gbk",   "method": "POST",   "body": "s={{key}}" }')
    expect(r.urlPart).toBe('/s.php')
    expect(r.option).toMatchObject({ method: 'POST', body: 's={{key}}', charset: 'gbk' })
  })
})

describe('buildSearchRequest', () => {
  it('相对 URL 按 baseUrl 解析成绝对 URL（相对串不绝对化就发不出去）', () => {
    const r = buildSearchRequest('/search.php?q={{key}}', { key: '书' }, 'https://m.biqu.com')
    expect(r.url).toBe('https://m.biqu.com/search.php?q=%E4%B9%A6')
    expect(r.method).toBe('GET')
  })
  it('POST 组装：body 插值 + 选项 headers + charset 透传；无显式 Content-Type → 默认 urlencoded', () => {
    const r = buildSearchRequest(
      '/s.php,{"method":"POST","body":"s={{key}}&t=1","charset":"gbk","headers":{"User-Agent":"UA"}}',
      { key: '书' },
      'https://b.com',
    )
    // 体里的关键词按声明 charset 编码（GBK 的「书」= %CA%E9；见上方「charset 参与请求编码」一节）
    expect(r).toMatchObject({
      url: 'https://b.com/s.php',
      method: 'POST',
      body: 's=%CA%E9&t=1',
      charset: 'gbk',
      headers: { 'User-Agent': 'UA', 'Content-Type': 'application/x-www-form-urlencoded' },
    })
  })
  it('POST Content-Type：字符串 JSON 体（脚本/字面量产出）同样默认 application/json', () => {
    // 体形状判据只有 `isJsonBodyText` 一份：走 JSON 插值就必须补 JSON 头，否则站点把 JSON 当表单解 → 签名/关键字为空。
    const strJson = buildSearchRequest(
      '/api/search,{"method":"POST","body":"{\\"keyword\\":\\"{{key}}\\"}"}',
      { key: '书' },
      'https://b.com',
    )
    expect(strJson.body).toBe('{"keyword":"书"}')
    expect(strJson.headers).toEqual({ 'Content-Type': 'application/json; charset=utf-8' })
    const arrJson = buildSearchRequest('/api,{"method":"POST","body":"[1,2]"}', {}, 'https://b.com')
    expect(arrJson.headers).toEqual({ 'Content-Type': 'application/json; charset=utf-8' })
    // charset 声明仍把串体当表单（编码链与体形状判据互斥，两者不各判一份）
    const form = buildSearchRequest(
      '/api,{"method":"POST","charset":"gbk","body":"{\\"keyword\\":\\"{{key}}\\"}"}',
      { key: '书' },
      'https://b.com',
    )
    expect(form.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' })
    // 显式头优先（大小写不敏感）
    const explicit = buildSearchRequest(
      '/api,{"method":"POST","body":"{\\"a\\":1}","headers":{"content-type":"application/json;charset=UTF-8"}}',
      {},
      'https://b.com',
    )
    expect(explicit.headers).toEqual({ 'content-type': 'application/json;charset=UTF-8' })
  })
  it('POST Content-Type：显式声明（任意大小写）不被默认值覆盖', () => {
    const explicit = buildSearchRequest(
      '/s,{"method":"POST","body":"a=1","headers":{"content-type":"application/json"}}',
      { key: 'x' },
      'https://b.com',
    )
    expect(explicit.headers).toEqual({ 'content-type': 'application/json' })
    const none = buildSearchRequest('/s,{"method":"POST","body":"a=1"}', { key: 'x' }, 'https://b.com')
    expect(none.headers).toEqual({ 'Content-Type': 'application/x-www-form-urlencoded' })
    const get = buildSearchRequest('/s?q={{key}}', { key: 'x' }, 'https://b.com')
    expect(get.headers).toEqual({}) // GET 无 body 不加
  })
  it('绝对 URL 原样保留', () => {
    const r = buildSearchRequest('https://api.example.com/s?k={{key}}', { key: 'x' }, 'https://other.com')
    expect(r.url).toBe('https://api.example.com/s?k=x')
  })
  it('trimFirstPage（Native 语义）：模板以 /{{page}} 结尾且首页 → 裁掉页码段', () => {
    const first = buildSearchRequest('/so/{{key}}/{{page}}', { key: '斗罗', page: 1 }, 'https://bq.com', {
      trimFirstPage: true,
    })
    expect(first.url).toBe('https://bq.com/so/%E6%96%97%E7%BD%97')
    const second = buildSearchRequest('/so/{{key}}/{{page}}', { key: '斗罗', page: 2 }, 'https://bq.com', {
      trimFirstPage: true,
    })
    expect(second.url).toBe('https://bq.com/so/%E6%96%97%E7%BD%97/2')
  })
  it('trimFirstPage 不越界：缺省关闭（裁页只在原生分页模板那档开）、模板不以 /{{page}} 结尾不裁', () => {
    const legado = buildSearchRequest('/so/{{key}}/{{page}}', { key: '斗罗', page: 1 }, 'https://bq.com')
    expect(legado.url).toBe('https://bq.com/so/%E6%96%97%E7%BD%97/1')
    const query = buildSearchRequest('/s?kw={{key}}&p={{page}}', { key: 'x', page: 1 }, 'https://bq.com', {
      trimFirstPage: true,
    })
    expect(query.url).toBe('https://bq.com/s?kw=x&p=1')
  })
})

describe('stripUrlOption', () => {
  it('章节 URL 尾部的 ,{"webView":true} 后缀剥离', () => {
    expect(stripUrlOption('https://a.com/ch/1.html,{"webView":true}')).toBe('https://a.com/ch/1.html')
    expect(stripUrlOption('https://a.com/ch/1.html')).toBe('https://a.com/ch/1.html')
  })
  it('正文中的逗号+花括号不误剥（只认尾部完整 JSON 形态）', () => {
    expect(stripUrlOption('https://a.com/s?q={a,b}')).toBe('https://a.com/s?q={a,b}')
  })
})

// ── searchUrl 的 JS 形态（这一族的 searchUrl 就是 @js 脚本形态，得先求值再拼 URL）──────

describe('resolveJsSearchTemplate', () => {
  const mkSource = (header: Record<string, string> | null = null): NovelSource => ({
    id: 'i',
    name: 'n',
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
      header,
      loginUrl: null,
      jsLib: null,
      headerRule: null,
    },
    status: 'unverified',
    importedAt: 0,
  })
  // 探针只需网络能力占位：@js 不发请求时 fetch 不会被调用
  const fetcher: Fetcher = {
    fetchPage: async () => {
      throw new Error('不应触网')
    },
  }
  const evalFor: ScriptEvalFactory = (source, opts) =>
    createSourceEval(fetcher, source, { jsTimeoutMs: opts?.jsTimeoutMs ?? 1000 })

  it('完成值语义：裸表达式结尾（无 return）→ 最后一个表达式的值即 URL', async () => {
    const t = await resolveJsSearchTemplate(
      mkSource(),
      '@js:var enc = encodeURIComponent(key);\n"https://a.com/s?k=" + enc + "&p=" + page',
      '剑来',
      2,
      evalFor,
    )
    expect(t).toBe('https://a.com/s?k=%E5%89%91%E6%9D%A5&p=2')
  })
  it('串首裸 `js:` 形态（isJsForm 三形态之一）同样吃串尾求值——不把整串 `js:…` 当字面 URL 发出去', async () => {
    // 回归形态（矩阵 b-url-js-anywhere）：块扫描只认 `@js:` 时，整串 `js:…` 无块可配、
    // 原样落到 URL 上。红检：把 URL_JS_BLOCK_RE 的 `(?:@|^\\s*)js:` 退回 `@js:` 即红在字面量上。
    const t = await resolveJsSearchTemplate(
      mkSource(),
      'js:"https://a.com/s?k=" + encodeURIComponent(key)',
      '剑来',
      1,
      evalFor,
    )
    expect(t).toBe('https://a.com/s?k=%E5%89%91%E6%9D%A5')
  })
  it('顶层 return 形态 → SyntaxError 回落函数体，返回值生效', async () => {
    const t = await resolveJsSearchTemplate(
      mkSource(),
      '@js:if (key) { return "https://a.com/ret/" + key; }',
      'x',
      1,
      evalFor,
    )
    expect(t).toBe('https://a.com/ret/x')
  })
  it('<js>…</js> 形态 + url,{json} 选项产出（模板交给 buildSearchRequest 统一收口）', async () => {
    const t = await resolveJsSearchTemplate(
      mkSource(),
      '<js>"https://a.com/api/search," + JSON.stringify({method:"POST",body:"wd="+key})</js>',
      'abc',
      1,
      evalFor,
    )
    expect(t).toBe('https://a.com/api/search,{"method":"POST","body":"wd=abc"}')
  })
  it('source.getVariable/setVariable 垫片按源隔离', async () => {
    const src = mkSource()
    await resolveJsSearchTemplate(src, '@js:source.setVariable(JSON.stringify({host:"x.com"}));"ok"', '', 1, evalFor)
    const t = await resolveJsSearchTemplate(src, '@js:JSON.parse(source.getVariable()).host', '', 1, evalFor)
    expect(t).toBe('x.com')
  })
  it('脚本未产出 URL（空结果）→ RuleEvalError 如实报错', async () => {
    await expect(resolveJsSearchTemplate(mkSource(), '@js:""', 'x', 1, evalFor)).rejects.toThrow(/求值结果为空/)
  })
  it('纯脚本 searchUrl + 脚本 bookList（列表脚本自取数据）→ 空结果落回基础地址，不中止搜索', async () => {
    // 宿主语义：整串是脚本、没有 URL 尾巴时，空结果按基础地址解析、搜索照发一次；列表脚本自己发请求。
    // 现库形态：可阅文学（searchUrl 只 put 变量，bookList 用 java.ajaxAll 拉结果）。
    const src = mkSource()
    const withJsList = { ...src, rules: { ...src.rules, ruleBookList: '<js>return []</js>' } }
    expect(await resolveJsSearchTemplate(withJsList, '@js:java.put("page", page); ""', 'x', 1, evalFor)).toBe(
      'https://a.com',
    )
    // 列表规则不是脚本形态 → 门不放宽，照旧点名（坏源不许静默放行成一次无意义抓取）
    const withCssList = { ...src, rules: { ...src.rules, ruleBookList: '.book li' } }
    await expect(
      resolveJsSearchTemplate(withCssList, '@js:java.put("page", page); ""', 'x', 1, evalFor),
    ).rejects.toThrow(/求值结果为空/)
  })
  it('java.put 返回写入串，URL 选项拼接不再落成 ,null', async () => {
    const t = await resolveJsSearchTemplate(
      mkSource(),
      '@js:"/api/search?wd=" + key + "," + java.put("headers", JSON.stringify({ headers: { "X-T": "1" } }))',
      'x',
      1,
      evalFor,
    )
    expect(t).toBe('/api/search?wd=x,{"headers":{"X-T":"1"}}')
  })
  it('脚本运行期抛错 → JsSandboxError 上抛（不吞错）', async () => {
    await expect(resolveJsSearchTemplate(mkSource(), '@js:null.x', 'x', 1, evalFor)).rejects.toBeInstanceOf(
      JsSandboxError,
    )
  })
  // `<js>…</js>` 闭区间可出现在**任意位置**，`@js:` 吃到串尾；块间的字面文本按 `@result` 拼接。
  // 回归钉子：块可出现在**任意位置**，不是只在整串前缀（内嵌形态必须支持）。
  it('内嵌 <js> 块 + 字面尾巴：字面文本即 URL（块只做副作用）', async () => {
    const t = await resolveJsSearchTemplate(
      mkSource(),
      '<js>cookie.removeCookie(source.key);</js>/search/?searchkey={{key}}',
      '书',
      1,
      evalFor,
    )
    expect(t).toBe('/search/?searchkey={{key}}')
  })
  it('字面文本里的 @result 占位拼上块的结果', async () => {
    const t = await resolveJsSearchTemplate(mkSource(), '<js>"https://a.com"</js>@result/search', 'x', 1, evalFor)
    expect(t).toBe('https://a.com/search')
  })
  it('尾部 @js: 后处理整串（结果即最终模板，含选项）', async () => {
    const t = await resolveJsSearchTemplate(mkSource(), '/x?a=1,{"method":"POST"}@js:"done"', 'x', 1, evalFor)
    expect(t).toBe('done')
  })
  it('无 js 块的模板原样返回（不进沙箱）', async () => {
    const t = await resolveJsSearchTemplate(mkSource(), '/s?q={{key}}&p={{page}}', 'x', 1, evalFor)
    expect(t).toBe('/s?q={{key}}&p={{page}}')
  })
})

// ── {{...}} JS 表达式预求值（URL 模板内 {{...}} 全按 JS 执行）──

describe('preEvaluateUrlJs', () => {
  const mkSource = (jsLib: string | null = null): NovelSource => ({
    id: 'i',
    name: 'n',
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
      jsLib,
      headerRule: null,
    },
    status: 'unverified',
    importedAt: 0,
  })
  const fetcher: Fetcher = {
    fetchPage: async () => {
      throw new Error('不应触网')
    },
  }
  const evalFor: ScriptEvalFactory = (source, opts) =>
    createSourceEval(fetcher, source, { jsTimeoutMs: opts?.jsTimeoutMs ?? 1000 })

  it('JS 表达式求值（{{java.encodeURI(key)}} 等——不预求值会把字面花括号发上网）', async () => {
    const t = await preEvaluateUrlJs(mkSource(), '/s?k={{java.encodeURI(key)}}&p={{page*2}}', '剑来', 3, evalFor)
    expect(t).toBe('/s?k=%E5%89%91%E6%9D%A5&p=6')
  })
  it('纯变量占位 {{key}}/{{page}} 原样保留（交给后续 interpolateUrl 保持编码口径）', async () => {
    const t = await preEvaluateUrlJs(mkSource(), '/s?q={{key}}&p={{page}}', 'x', 1, evalFor)
    expect(t).toBe('/s?q={{key}}&p={{page}}')
  })
  it('无 {{}} → 原样返回（零开销快路径）', async () => {
    expect(await preEvaluateUrlJs(mkSource(), '/s?q=abc', 'x', 1, evalFor)).toBe('/s?q=abc')
  })
  it('求值结果拼回原位（混合纯变量与 JS 表达式）', async () => {
    const t = await preEvaluateUrlJs(mkSource(), '/s?q={{key}}&n={{1+2}}', 'x', 1, evalFor)
    expect(t).toBe('/s?q={{key}}&n=3')
  })
  // **每一段** `{{…}}` 都过 evalJS，裸标识符同样如此——evalJS 的引擎里装着源级 jsLib，
  // 故 jsLib 定义的全局变量能在 URL 模板里取到值。
  // 留给 interpolateUrl（它只认 key/page）会让 `{{host}}` 原样留在 URL 上、被百分号编码成
  // `%7B%7Bhost%7D%7D`——站点收到的是字面花括号，只能回错误页。
  it('jsLib 定义的全局变量在 {{}} 里取到值（{{host}} 形态）', async () => {
    const src = mkSource('host = "https://wechat.idejian.com/api/wechat";')
    const t = await preEvaluateUrlJs(src, '{{host}}/search/do?keyword={{key}}', '书', 1, evalFor)
    expect(t).toBe('https://wechat.idejian.com/api/wechat/search/do?keyword={{key}}')
  })
  it('既不是变量占位、jsLib 也没定义 → 照实抛（不把字面花括号留给站点）', async () => {
    await expect(preEvaluateUrlJs(mkSource(), '/s?q={{host}}', 'x', 1, evalFor)).rejects.toThrow(/host/)
  })
})

describe('absUrlKeepOption 不吃换行（多值拼出来的 URL 宁可取不到，也不拼成路径重复的假 URL）', () => {
  it('值内部有换行 → null（多个同值命中以 \\n 拼接时，new URL 会吃掉换行、拼成假 URL）', () => {
    expect(absUrlKeepOption('/a/b\n/a/b', 'https://x.com/search')).toBeNull()
    expect(absUrlKeepOption('/a/b\n/c,{"method":"POST"}', 'https://x.com/search')).toBeNull()
  })
  it('正常相对 URL + 选项后缀照旧保留', () => {
    expect(absUrlKeepOption('/a/b,{"method":"POST"}', 'https://x.com/search')).toBe(
      'https://x.com/a/b,{"method":"POST"}',
    )
  })
})

describe('搜索 URL 的页码角列表接线（`<a,b,c>` 走 assembleRequest）', () => {
  it('page=1 时整段消失（带角标列表的源：两侧发的 URL 从此一致）', () => {
    const p = buildSearchRequest(
      'https://e.example/<,page/{{page}}/>?s={{key}}',
      { key: '书', page: 1 },
      'https://e.example',
    )
    expect(p.url).toBe('https://e.example/?s=%E4%B9%A6')
  })
  it('page=2 落在第二项上（末斜杠在角括号内，属被选中项的一部分）', () => {
    const p = buildSearchRequest('https://e.example/<,page/{{page}}/>?s=k', { key: 'x', page: 2 }, 'https://e.example')
    expect(p.url).toBe('https://e.example/page/2/?s=k')
  })
})

describe('assembleRequest 剥离 URL 模板换行与多行 {{…}} 模板', () => {
  it('URL 模板内部 \\r\\n 剥离（免费h小说形态），absUrlKeepOption 多值换行仍拒绝', () => {
    const p = buildSearchRequest('/s.php?\naction=search&q={{key}}', { key: '凡人', page: 1 }, 'https://e.example')
    expect(p.url).toBe('https://e.example/s.php?action=search&q=%E5%87%A1%E4%BA%BA')
    expect(absUrlKeepOption('/a\n/b', 'https://e.example')).toBeNull()
  })

  it('URL 与 JSON 体共用占位语法，重访时保留已展开的结果和各自的转义', () => {
    const key = '书"\\名'
    const fields = { padded: '{{ key }}', present: '{{key||x}}', fallback: '{{other||default}}', unknown: '{{other}}' }
    for (const body of [fields, JSON.stringify(fields)]) {
      const plan = assembleRequest(
        '/search?q={{ key }}&alt={{key||x}}&missing={{other||default}},' + JSON.stringify({ method: 'POST', body }),
        { key },
        'https://s.com',
      )
      expect(plan.url).toBe(
        'https://s.com/search?q=%E4%B9%A6%22%5C%E5%90%8D&alt=%E4%B9%A6%22%5C%E5%90%8D&missing=default',
      )
      expect(JSON.parse(plan.body ?? '')).toEqual({
        padded: key,
        present: key,
        fallback: 'default',
        unknown: '{{other}}',
      })
      const replay = assembleRequest(must(plan.urlWithOptions, '重访地址'), {}, 'https://s.com')
      expect(replay.body).toBe(plan.body)
      expect(replay.url).toBe(plan.url)
    }
  })

  it('宽松选项 JSON：无引号键名、单引号嵌套双引号与换行、对象型 body 含 {{key}} 占位', () => {
    const unquoted = buildSearchRequest('/p,{"method": "post", body: "a=1",}', { key: 'x' }, 'https://e.example')
    expect(unquoted.method).toBe('POST')
    expect(unquoted.body).toBe('a=1')
    expect(unquoted.headers['Content-Type']).toBe('application/x-www-form-urlencoded')

    const nestedSingle = parseUrlOption(
      `/s,{'method': 'POST',\n'body': '{"keyword":"{{key}}"}','headers':'{User-Agent: "UA"}'}`,
    )
    expect(nestedSingle.option?.method).toBe('POST')
    expect(nestedSingle.option?.body).toBe('{"keyword":"{{key}}"}')
    expect(nestedSingle.option?.headers).toEqual({ 'User-Agent': 'UA' })

    const objBody = buildSearchRequest(
      '/v1/search,{"method":"POST","body":{"keyword":{{key}},"page_index":{{page}},"page_size":20}}',
      { key: 'test', page: 2 },
      'https://e.example',
    )
    expect(objBody.method).toBe('POST')
    expect(objBody.body).toBe('{"keyword":"test","page_index":"2","page_size":20}')
    expect(objBody.headers['Content-Type']).toBe('application/json; charset=utf-8')

    // JSON body 内的中文与引号不走百分号编码，保持合法 JSON 字面串
    const cnJsonObj = buildSearchRequest(
      '/api/book/bookSearch,{"method":"POST","body":{"searchTerms":"{{key}}","pageSize":"20","pageNum":"{{page}}"}}',
      { key: '书', page: 1 },
      'https://e.example',
    )
    expect(cnJsonObj.body).toBe('{"searchTerms":"书","pageSize":"20","pageNum":"1"}')

    const cnJsonStr = buildSearchRequest(
      '/api/search,{"method":"POST","body":"{\\"keyword\\":\\"{{key}}\\"}"}',
      { key: '凡"人', page: 1 },
      'https://e.example',
    )
    expect(cnJsonStr.body).toBe('{"keyword":"凡\\"人"}')
    expect(JSON.parse(cnJsonStr.body ?? '')).toEqual({ keyword: '凡"人' })

    const formBody = buildSearchRequest('/s,{"method":"POST","body":"s={{key}}"}', { key: '书' }, 'https://e.example')
    expect(formBody.body).toBe('s=%E4%B9%A6')

    // 真正非法语法仍拒绝
    expect(parseUrlOption('/plus/search.php?q={{key}},\n{"body": "id"="search-form"}').option).toBeUndefined()
  })
})
