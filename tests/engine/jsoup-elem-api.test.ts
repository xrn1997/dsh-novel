import { describe, expect, it } from 'vitest'
import vm from 'node:vm'
import { ELEM_OPS, elemHostOp, elemWrapperSource } from '@dsh-novel/engine/host-surface-elem.js'
import { evalJs } from '@dsh-novel/engine/js-sandbox.js'
import type { JsHost } from '@dsh-novel/engine/js-sandbox.js'
import type { EngineValue, EvalContext } from '@dsh-novel/engine/types.js'
import { loadHtml, nodePathOf } from '@dsh-novel/engine/dom.js'
import { pick } from '../support/fixture.js'
import { valueTextOf } from './value.js'

/**
 * 元素包装对象补齐的 jsoup Node/Element 读法：`data()` / `ownText()` / `attributes()`。
 *
 * 三条都有真实书源脚本在用，语义按 jsoup 公开文档取：`data()` 合并脚本、样式与注释的「数据」
 * （不是普通文本）；`ownText()` 只看元素自身直系文本节点、空白归一；`attributes()` 返回按原
 * HTML 顺序可迭代的属性表，单条属性 `toString()` 即 `key="value"`。
 *
 * 元素桥的形状约定与 `host-surface-elem.test.ts` 同款：片段级 vm 按 BOOTSTRAP 的步法执行，
 * 自由标识符由入参供出；宿主分派直接按「op 名 + JSON payload」调用。
 */

/** 引导层载荷的 JSON 形态：`call('__elem.<op>', JSON.stringify(payload))` 的实参。 */
const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {}

/** 按真实宿主步法执行引导层调用：解析实参 → 本 module 的 op 分派 → JSON 串回包。 */
function hostCall(name: string, argsJson: string): string {
  if (!name.startsWith('__elem.')) throw new Error(`非 __elem 通道：${name}`)
  return JSON.stringify(elemHostOp(name.slice('__elem.'.length), asRecord(JSON.parse(argsJson))))
}

/** 片段级 vm：与 BOOTSTRAP 相同的自由标识符/挂载步法，返回在同一 context 里跑探针脚本的入口。 */
function scopeOf(): (code: string) => unknown {
  const context = vm.createContext({
    call: hostCall,
    ser: (v: unknown): string => JSON.stringify(v),
    msg: (e: unknown): string =>
      e !== null && typeof e === 'object' && 'message' in e ? String(e.message) : String(e),
  })
  vm.runInContext('globalThis.g = globalThis', context)
  const boot = `(function (g, call, ser, msg) {\n${elemWrapperSource()}\n})(g, call, ser, msg)`
  vm.runInContext(boot, context)
  return (code: string): unknown => vm.runInContext(code, context)
}

/** 探针脚本统一以 JSON 串收口（vm realm 的数组/对象过不了宿主断言）。 */
const probe = (runIn: (code: string) => unknown, code: string): unknown => JSON.parse(String(runIn(code)))

/** 真沙箱链路：`org.jsoup.Jsoup.parse` 由 pkg 片段提供，元素方法由本 module 的 wrapper 提供。 */
async function runSandbox(code: string): Promise<EngineValue> {
  const baseUrl = 'https://m.example.com/read/1'
  const source = 'https://m.example.com'
  const ctx: EvalContext = { baseUrl, source, vars: {} }
  const host: JsHost = { result: '', baseUrl, source }
  const out = await evalJs({ code, host, ctx, loc: { segmentIndex: 0, segmentRaw: '@js:test' }, facet: 'content' })
  return out.value
}

describe('元素桥名册：jsoup 数据/属性/自身文本三个 op 已入册且分派可达', () => {
  it('名册收录 data / ownText / attributes', () => {
    expect([...ELEM_OPS]).toEqual(expect.arrayContaining(['data', 'ownText', 'attributes']))
  })

  it('三个 op 都有宿主分派（不落到「未知元素桥操作」）', () => {
    for (const op of ['data', 'ownText', 'attributes'] as const) {
      expect(() => elemHostOp(op, { html: '' }), `名册有 ${op} 而分派不认`).not.toThrow(/未知元素桥操作/)
    }
  })
})

describe('data()：脚本 / 样式 / 注释的数据合并（jsoup 口径，普通文本不算数据）', () => {
  it('<style> 片段的 data() 是 CSS 原文，可直接串化后参与替换', () => {
    const css = '.a{display:none}.b{display:none}'
    expect(elemHostOp('data', { html: `<style>${css}</style>` })).toBe(css)
  })

  it('<script> 片段的 data() 是脚本原文（含尖括号等字符也不走文本转义）', () => {
    const js = 'var a = 1 < 2;'
    expect(elemHostOp('data', { html: `<script>${js}</script>` })).toBe(js)
  })

  it('注释是数据、普通文本不是：<div><!-- 甲 --><span>乙</span></div> 只给注释内容', () => {
    expect(elemHostOp('data', { html: '<div><!-- 甲 --><span>乙</span></div>' })).toBe(' 甲 ')
  })

  it('嵌套的脚本/样式也算：外层 div 的 data() 合并后代的数据节点', () => {
    const html = '<div><script>var x = 1;</script><style>.c{color:red}</style></div>'
    expect(elemHostOp('data', { html })).toBe('var x = 1;.c{color:red}')
  })

  it('空片段与非数据元素：如实给空串，不是抛错', () => {
    expect(elemHostOp('data', { html: '' })).toBe('')
    expect(elemHostOp('data', { html: '<div class="box">正文</div>' })).toBe('')
  })
})

describe('ownText()：只取元素自身直系文本、空白归一（与 text() 的子树口径不同）', () => {
  it('外层自身文本连成一段，子元素文本不混入', () => {
    expect(elemHostOp('ownText', { html: '<p>外<b>内</b>尾</p>' })).toBe('外尾')
  })

  it('空白与全角空格归一，保留段间单个空格', () => {
    expect(elemHostOp('ownText', { html: '<p>\u3000外  <b>内</b>  尾\u3000</p>' })).toBe('外 尾')
  })

  it('只有子元素文本时自身文本为空（不做后代兜底）', () => {
    expect(elemHostOp('ownText', { html: '<p><b>内</b></p>' })).toBe('')
  })

  it('空片段如实给空串', () => {
    expect(elemHostOp('ownText', { html: '' })).toBe('')
  })
})

describe('attributes()：按原 HTML 顺序可迭代的属性表（jsoup Attributes 最小面）', () => {
  it('宿主分派按源顺序给 key/value 对', () => {
    const out = elemHostOp('attributes', { html: '<a class="c" data-real="题" href="u">x</a>' })
    expect(out).toEqual([
      { key: 'class', value: 'c' },
      { key: 'data-real', value: '题' },
      { key: 'href', value: 'u' },
    ])
  })

  it('无属性元素与空片段给空表（不是 undefined / 抛错）', () => {
    expect(elemHostOp('attributes', { html: '<a>x</a>' })).toEqual([])
    expect(elemHostOp('attributes', { html: '' })).toEqual([])
  })
})

describe('元素包装对象的 jsoup 读法（vm 级：正常 / 空元素 / 链式）', () => {
  it('链式 .select("style").first().data()：真实目录脚本的形态', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var a = g.__mkElem__('<html><head><style>.a{display:none}.b{display:none}</style></head><body><p>正文</p></body></html>')
      return String(a.select('style').first().data())
    })())`,
    )
    expect(out).toBe('.a{display:none}.b{display:none}')
  })

  it('样式数据 -> 选择器 -> remove() 的真实净化链（目录章节名脚本的形态）', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var a = g.__mkElem__('<html><head><style>.hide{display:none}.hide2{display:none}</style></head><body><p class="hide">甲</p><p class="hide2">乙</p><p>丙</p></body></html>')
      var b = String(a.select('style').first().data()).replace(/{display:none}/g, ',').slice(0, -1)
      a.select(b).remove()
      return a.html()
    })())`,
    )
    expect(String(out)).not.toContain('甲')
    expect(String(out)).not.toContain('乙')
    expect(String(out)).toContain('丙')
  })

  it('元素自身的 ownText() 只取直系文本，链式 .first().ownText() 可用', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var list = g.__mkElem__('<li>甲<b>乙</b>丙</li><li>丁</li>')
      return [list.first().ownText(), list.select('li').last().ownText()]
    })())`,
    )
    expect(out).toEqual(['甲丙', '丁'])
  })

  it('空元素 / 零命中链：data()、ownText() 给空串，attributes() 给空表', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var empty = g.__mkElem__('')
      var a = empty.attributes()
      return [empty.data(), empty.ownText(), a.size(), empty.select('nope').first().data()]
    })())`,
    )
    expect(out).toEqual(['', '', 0, ''])
  })

  it('attributes() 可 Array.from 迭代，单条属性 toString() 为 key="value"（真实书源的取位形态）', () => {
    const runIn = scopeOf()
    const html =
      '<div class="BCsectionTwo-top-chapter"><ul><li><a class="u" data-real="书名" href="aHR0cA==">甲</a></li></ul></div>'
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var a = g.__mkElem__(${JSON.stringify(html)})
      var b = Array.from(a.selectFirst('li>a').attributes())
      return {
        n: b.length,
        third: b[2].toString(),
        captured: b[2].toString().match(/"(.+)"/)[1],
      }
    })())`,
    )
    expect(out).toEqual({ n: 3, third: 'href="aHR0cA=="', captured: 'aHR0cA==' })
  })

  it('Attributes 助手：size/isEmpty/get/hasKey/asList/html，方法与属性表都不进 for-in', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var attrs = g.__mkElem__('<a class="c" href="u">x</a>').attributes()
      var seen = []
      for (var k in attrs) seen.push(k)
      return {
        size: attrs.size(),
        empty: attrs.isEmpty(),
        cls: attrs.get('class'),
        missing: attrs.get('nope'),
        hasHref: attrs.hasKey('href'),
        hasNope: attrs.hasKey('nope'),
        asList: attrs.asList().length,
        html: attrs.html(),
        string: String(attrs),
        seen: seen,
      }
    })())`,
    )
    expect(out).toEqual({
      size: 2,
      empty: false,
      cls: 'c',
      missing: '',
      hasHref: true,
      hasNope: false,
      asList: 2,
      html: 'class="c" href="u"',
      string: 'class="c" href="u"',
      seen: ['0', '1'],
    })
  })

  it('属性值里的 HTML 特殊字符按属性面转义（toString 仍是 key="value"）', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var attrs = g.__mkElem__('<a title="a&amp;b&lt;c&gt;d&quot;e">x</a>').attributes()
      return [Array.from(attrs)[0].toString(), attrs.get('title')]
    })())`,
    )
    expect(out).toEqual(['title="a&amp;b&lt;c&gt;d&quot;e"', 'a&b<c>d"e'])
  })
})

describe('真实沙箱链路：org.jsoup.Jsoup.parse 产出的元素带新读法', () => {
  it('目录/详情脚本形态：data() 取样式数据、ownText() 取自身文本、attributes() 按位取属性', async () => {
    const html =
      '<html><head><style>.hide{display:none}</style></head><body>' +
      '<ul><li><a class="u" data-real="书名" href="aHR0cA==">甲<b>乙</b>丙</a></li></ul></body></html>'
    const value = await runSandbox(`var a = org.jsoup.Jsoup.parse(${JSON.stringify(html)})
return [
  String(a.select('style').first().data()),
  a.selectFirst('li>a').ownText(),
  Array.from(a.selectFirst('li>a').attributes())[2].toString(),
]`)
    expect(value).toEqual({ kind: 'list', items: ['.hide{display:none}', '甲丙', 'href="aHR0cA=="'] })
  })

  it('目录脚本形态：Jsoup.parse 后 select(真串) 认 jsoup 伪类（言情小说吧 ruleTocUrl 的形态）', async () => {
    const html =
      '<html><body><div class="list">' +
      '<a href="javascript:void(0)">全文目录</a><a href="javascript:void(0)">最新章节</a>' +
      '</div></body></html>'
    const value = await runSandbox(`var a = org.jsoup.Jsoup.parse(${JSON.stringify(html)})
var s = a.select(${JSON.stringify(REAL_TOC_RULE)})
return s.size() + '|' + String(s.first())`)
    expect(value).toEqual({ kind: 'value', text: '1|<a href="javascript:void(0)">全文目录</a>' })
  })

  it('详情脚本形态：select(含 :not(a,b) 与 :has(...:matchesOwn)) 后 remove() 走同一入口', async () => {
    const html =
      '<html><head><meta charset="utf-8"><title>书</title></head><body>' +
      '<div class="content"><p>正文一</p><footer>回顶部</footer><div class="foot-x">脚</div></div>' +
      '</body></html>'
    const value = await runSandbox(`var r = org.jsoup.Jsoup.parse(${JSON.stringify(html)})
r.select("head>:not(meta,title),footer,[class~=^foot],a:has(>:last-child:matchesOwn(^分类$))").remove()
return String(r)`)
    const text = valueTextOf(value)
    expect(text).toContain('正文一')
    expect(text).not.toContain('回顶部')
    expect(text).not.toContain('脚')
  })
})

describe('元素包装对象的集合面不受影响（回归钉子）', () => {
  it('集合的 text() 仍是整段拼接（段间换行归一为空格）、attr() 仍取首个：新增方法没有改聚合口径', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var list = g.__mkElem__('<i class="a">甲</i><i class="b">乙</i>').toArray()
      return [list.text(), list.attr('class'), list.size()]
    })())`,
    )
    expect(out).toEqual(['甲 乙', 'a', 2])
  })

  it('宿主直读：同片段连发 data / ownText / attributes 与既有 op 共用解析缓存且各读各的', () => {
    const html = '<div class="box"><style>.c{}</style><p>外<b>内</b>尾</p></div>'
    expect(elemHostOp('data', { html })).toBe('.c{}')
    expect(elemHostOp('ownText', { html: '<p>外<b>内</b>尾</p>' })).toBe('外尾')
    const attrs = elemHostOp('attributes', { html })
    expect(pick(asRecordArray(attrs), 0)).toEqual({ key: 'class', value: 'box' })
  })
})

/**
 * 元素包装对象的 `.select()` / `.selectFirst()` 与规则语言侧（`packages/engine/src/css.ts` 的 jsoup 选择器
 * 入口）共用同一份实现。裸 cheerio 不认 `:matches` / `:matchesOwn` / `:containsOwn` / `[attr~=regex]`
 * ——现库言情小说吧🎃 两源与就去看网在目录/详情脚本的 `src.select(...)` 上正因此抛 Unknown pseudo-class。
 */
const JSOUP_HTML =
  '<div class="list">' +
  '<a href="javascript:void(0)">全文目录</a>' +
  '<a href="javascript:void(0)">最新章节</a>' +
  '<a href="/book/1">第一章</a>' +
  '</div>'

/** 言情小说吧 `ruleTocUrl` 的现库真串：原样钉住，不做等价改写。 */
const REAL_TOC_RULE = ':matchesOwn(^$)>a[href^=javascript:]:matches(全文|章[節节]|目[錄录]):not(:matches(最新))'

describe('元素 .select() / .selectFirst() 走 jsoup 选择器（与规则面共用入口）', () => {
  it('真串：空自身文本的容器 + 直系 javascript 链接命中，且排除「最新」', () => {
    expect(elemHostOp('select', { html: JSOUP_HTML, rule: REAL_TOC_RULE })).toEqual([
      '<a href="javascript:void(0)">全文目录</a>',
    ])
  })

  it('真串在链式形态下可用：select(...).size() / selectFirst() 走同一条路', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var a = g.__mkElem__(${JSON.stringify(JSOUP_HTML)})
      return [a.select(${JSON.stringify(REAL_TOC_RULE)}).size(), a.selectFirst(${JSON.stringify(REAL_TOC_RULE)}).text()]
    })())`,
    )
    expect(out).toEqual([1, '全文目录'])
  })

  it(':matchesOwn 只看自身直系文本（子节点里的字不算），空自身文本可被 ^$ 命中', () => {
    const html = '<div class="tag">标题<b>藏在子节点</b></div><p class="empty"></p>'
    expect(elemHostOp('select', { html, rule: '.tag:matchesOwn(藏在子节点)' })).toEqual([])
    expect(elemHostOp('select', { html, rule: '.tag:matchesOwn(标题)' })).toEqual([
      '<div class="tag">标题<b>藏在子节点</b></div>',
    ])
    expect(elemHostOp('select', { html, rule: '.empty:matchesOwn(^$)' })).toEqual(['<p class="empty"></p>'])
  })

  it(':not(a,b) 多参：元素面照常解（就去看网详情脚本形态）', () => {
    const doc =
      '<html><head><meta charset="utf-8"><title>T</title><style>.c{}</style></head><body><p>正文</p></body></html>'
    expect(elemHostOp('select', { html: doc, rule: 'head>:not(meta,title)' })).toEqual(['<style>.c{}</style>'])
    expect(
      elemHostOp('select', { html: '<div><a href="/1">甲</a><span>乙</span><b>丙</b></div>', rule: 'div>:not(a,b)' }),
    ).toEqual(['<span>乙</span>'])
  })

  it('嵌在 :not / :has 里的文本伪类按 jsoup 语义在所属位置判（不被后置过滤搬错层级）', () => {
    const html = '<div class="wrap"><p class="ad">广告</p><p>正文</p><div class="box"><a>全文</a></div></div>'
    expect(elemHostOp('select', { html, rule: 'p:not(:matches(广告))' })).toEqual(['<p>正文</p>'])
    expect(elemHostOp('select', { html, rule: 'div:has(> a:matches(全文))' })).toEqual([
      '<div class="box"><a>全文</a></div>',
    ])
  })

  it(':contains 忽略大小写、:containsOwn 只取自身文本', () => {
    const html = '<div class="wrap"><p>第一章 Abc</p><span class="tag">标题 <b>藏在子节点</b></span></div>'
    expect(elemHostOp('select', { html, rule: 'p:contains(abc)' })).toHaveLength(1)
    expect(elemHostOp('select', { html, rule: '.tag:containsOwn(标题)' })).toEqual([
      '<span class="tag">标题 <b>藏在子节点</b></span>',
    ])
  })

  it('普通 CSS 选择器零行为变化：与裸 cheerio 的命中串逐条相同', () => {
    const html =
      '<div id="w"><ul class="list"><li class="skip">甲</li><li><a href="/x">乙</a></li></ul><p title="t">丙</p></div>'
    const api = loadHtml(html)
    for (const rule of ['#w', '.list > li', 'li:nth-child(2)', '[href]', 'ul.list a', '[title="t"]', 'div p']) {
      const expected = api(rule)
        .toArray()
        .map((n) => api.html(n))
      expect(elemHostOp('select', { html, rule }), rule).toEqual(expected)
    }
  })

  it('活节点上的 select 仍回原文档找：命中项带自己的路径（后续父子导航不断链）', () => {
    const doc = '<div class="list"><p>甲</p><a href="javascript:;">全文目录</a><a href="/n">第一章</a></div>'
    const api = loadHtml(doc)
    const div = api('div').get(0)
    if (div === undefined) throw new Error('夹具缺 div')
    const entries = asRecordArray(
      elemHostOp('select', {
        html: api.html(div),
        docHtml: doc,
        path: nodePathOf(div),
        rule: 'a:matchesOwn(章|全文)',
      }),
    )
    expect(entries).toHaveLength(2)
    expect(entries.map((entry) => String(entry.html))).toEqual([
      '<a href="javascript:;">全文目录</a>',
      '<a href="/n">第一章</a>',
    ])
    for (const entry of entries) expect(Array.isArray(entry.path)).toBe(true)
  })

  it('select(rule).remove() 的净化链也认 jsoup 选择器（与 select 同一入口）', () => {
    const runIn = scopeOf()
    const out = probe(
      runIn,
      `JSON.stringify((function () {
      var a = g.__mkElem__('<div class="wrap"><p class="ad">广告</p><p>正文</p><a href="javascript:;">全文</a></div>')
      a.select('p:matchesOwn(广告),a[href^=javascript:]').remove()
      return String(a.html())
    })())`,
    )
    expect(String(out)).not.toContain('广告')
    expect(String(out)).not.toContain('全文')
    expect(String(out)).toContain('正文')
  })
})

describe('元素面 jsoup 选择器的失败档位（宁炸不猜）', () => {
  it('认不出的选择器照旧抛「选择器无法解析：<rule>（…）」并带 cause', () => {
    let caught: unknown
    try {
      elemHostOp('select', { html: '<p>甲</p>', rule: 'p<<' })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    const err = caught as Error & { cause?: unknown }
    expect(err.message).toContain('选择器无法解析：p<<')
    expect(err.cause).toBeInstanceOf(Error)
  })

  it('jsoup 选择器自身的语法错（非法正则 / 空参数）同样点名，不吞成空集合', () => {
    expect(() => elemHostOp('select', { html: '<p>甲</p>', rule: 'p:matches([)' })).toThrow(/选择器无法解析/)
    expect(() => elemHostOp('select', { html: '<p>甲</p>', rule: 'p:matchesOwn(   )' })).toThrow(/选择器无法解析/)
  })
})

/** `attributes` 的宿主回包是 key/value 对数组（纯 JSON）；按记录读避免断言里散落 `as`。 */
function asRecordArray(v: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(v)) throw new Error(`attributes 回包不是数组：${String(v)}`)
  return v.map((item) => asRecord(item))
}
/**
 * 片段包装对象代表哪个元素：作者片段**自己以 head/body 开头**时那标签就是元素本身，不是解析器补的壳；
 * 整页文档形态（含前导注释 + doctype）根元素是 html。data/ownText/attributes 三个 op 都按这一份认法。
 */
describe('元素认法的边界（作者 head/body 片段 / 前导注释的整页文档）', () => {
  it('body 片段：ownText/attributes/data 在 body 上求值（不是它的第一个子元素）', () => {
    expect(elemHostOp('ownText', { html: '<body>外壳<b>子</b></body>' })).toBe('外壳')
    expect(elemHostOp('attributes', { html: '<body class="page" data-x="1">正文</body>' })).toEqual([
      { key: 'class', value: 'page' },
      { key: 'data-x', value: '1' },
    ])
    expect(elemHostOp('data', { html: '<body><script>var a=1;</script>正文</body>' })).toBe('var a=1;')
  })

  it('head 片段：data 取样式原文', () => {
    expect(elemHostOp('data', { html: '<head><style>.c{}</style></head>' })).toBe('.c{}')
  })

  it('前导注释 + doctype 的整页仍是文档形态（根元素 html；data 合并文档内数据节点）', () => {
    const doc =
      '<!-- 前导注释 --><!doctype html><html><head><style>.a{}</style></head>' + '<body><p>正文</p></body></html>'
    expect(elemHostOp('data', { html: doc })).toBe('.a{}')
    expect(elemHostOp('ownText', { html: doc })).toBe('')
  })
})
