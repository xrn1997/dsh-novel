import { describe, expect, it } from 'vitest'
import { load } from 'cheerio'
import type { Cheerio } from 'cheerio'
import type { AnyNode } from 'domhandler'
import { evalXPath } from '@dsh-novel/engine/xpath.js'
import { loadHtml } from '@dsh-novel/engine/dom.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import type { EngineValue } from '@dsh-novel/engine/types.js'
import { elementOf, itemsOf, nodesOf } from './value.js'

// 样本取 XPath 规则的代表性形态；fixture 规整化以钉死语义
const html = `<html><body>
<div id="sitebox">
  <dl class="book"><dt><a href="/book/1/">书一</a></dt><dd class="info">作者甲</dd></dl>
  <dl class="book"><dt><a href="/book/2/">书二</a></dt><dd class="info">作者乙</dd></dl>
  <dl class="book"><dt><a href="/book/3/">书三</a></dt><dd class="info">作者丙</dd></dl>
</div>
<div id="ddbox"><dd class="d">dd甲</dd><dd class="d">dd乙</dd><dd class="d">dd丙</dd></div>
<div id="infobox"><dd class="info">朋甲</dd><dd class="info">朋乙</dd><dd class="info">朋丙</dd></div>
<ul class="vodlist"><li class="v1"><a href="/v/1">影一</a></li><li class="v2"><a href="/v/2">影二</a></li></ul>
<div id="allchapter">
  <dd><a href="/c/1.html">第一章 起点</a></dd>
  <dd><a href="/c/2.html">第二章 转折</a></dd>
  <dd><a href="/c/3.html">第三章 高潮</a></dd>
</div>
<div class="bookbox"><span class="bookname"><a href="/b/9">斗罗大陆</a></span>
  <span class="author">作者：唐家三少</span><span class="update">简介：玄幻大作</span></div>
<meta property="og:novel:author" content="唐家三少"/>
<meta property="og:title" content="斗罗大陆"/>
<div id="pagelist"><input value="/p=1"/><input value="/p=2"/><input value="/p=3"/></div>
<a id="next" href="/toc/2.html">下一页</a>
<a href="/read/9.html">阅读</a>
<div id="content"><p>第一段正文</p><p>第二段正文</p><span>尾段</span></div>
<ul class="novel_list"><li class="novel_li">甲</li><li class="other">乙</li></ul>
<div id="reader"><div class="hint"><span>上一章</span></div><div class="bar"><div class="row"><div class="cell"><a id="pgnext" href="/p/2">下页</a></div></div></div></div>
<ul class="vols"><li class="deep">甲<span><b><a href="/v/7">链</a></b></span></li><li class="flat">乙<span>无链接</span></li></ul>
<ul class="pages"><li><a id="pgcur" href="/p/1">本页</a></li><li><a href="/v/8">影八</a></li><li><a href="/v/9">影九</a></li></ul>
</body></html>`

const $ = load(html)
const root = () => $.root().children().first()
const L = { segmentIndex: 0, segmentRaw: '//x' }
const evalX = (path: string, cur?: Cheerio<AnyNode>) =>
  evalXPath({ kind: 'xpath', path }, $, cur ?? root(), L, 'search')

const texts = (v: EngineValue): string[] => (v.kind === 'list' ? v.items : v.kind === 'value' ? [v.text] : [])

/** 取一次抛错的文案：用来钉「报错说的是操作数形态，不是函数不支持」这类**文案不误导**的判据。 */
const thrownMessageOf = (run: () => unknown): string => {
  try {
    run()
    return ''
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

describe('XPath last() 偏移', () => {
  it('last()/last()-1 选择末尾节点', () => {
    expect(texts(evalX('//*[@id="pagelist"]/*[last()-1]/@value'))).toEqual(['/p=2'])
    expect(texts(evalX('//*[@id="pagelist"]/*[last()]/@value'))).toEqual(['/p=3'])
  })
})

describe('XPath 子集：路径与末段（真实样本）', () => {
  it('父子命中穿插时按文档序输出，重叠上下文只收同一节点一次', () => {
    const doc = load('<div><a href="/1">甲</a><div><a href="/2">乙</a></div><a href="/3">丙</a></div>')
    const read = (path: string) => texts(evalXPath({ kind: 'xpath', path }, doc, doc.root(), L, 'toc'))
    expect(read('//a/@href')).toEqual(['/1', '/2', '/3'])
    expect(read('//div/a/@href')).toEqual(['/1', '/2', '/3'])
    expect(read('//div//a/@href')).toEqual(['/1', '/2', '/3'])
    expect(read('//a[last()]/@href')).toEqual(['/2', '/3'])
  })
  it('深层嵌套不耗尽调用栈，跨层合并仍按文档顺序', () => {
    const chapters = '<div><a>甲</a><div><a>乙</a></div><a>丙</a></div>'
    const doc = load('<section>'.repeat(12_000) + chapters + '</section>'.repeat(12_000), { xml: true })
    const result = evalXPath({ kind: 'xpath', path: '//div/a/text()' }, doc, doc.root(), L, 'toc')
    expect(texts(result)).toEqual(['甲', '乙', '丙'])
  })
  it('连续谓词按上一轮结果重新编号，前序兄弟按逆序取位', () => {
    const doc = load('<ul><li>广告</li><li class="ch">甲</li><li>广告</li><li class="ch">乙</li><li>尾</li></ul>')
    const read = (path: string) => texts(evalXPath({ kind: 'xpath', path }, doc, doc.root(), L, 'toc'))
    expect(read('//li[@class="ch"][1]/text()')).toEqual(['甲'])
    expect(read('//li[@class="ch"][2]/text()')).toEqual(['乙'])
    expect(read('//li[@class="ch"][last()]/text()')).toEqual(['乙'])
    expect(read('//li[last()]/preceding-sibling::li[@class="ch"][1]/text()')).toEqual(['乙'])
  })
  it(' //*[@id="sitebox"]/dl —— id 谓词 + 子步 → nodes', () => {
    const v = evalX('//*[@id="sitebox"]/dl')
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(3)
  })
  it(' //dt/a/@href —— 末段属性提取（从候选元素读属性，不是过滤子节点）', () => {
    expect(texts(evalX('//dt/a/@href'))).toEqual(['/book/1/', '/book/2/', '/book/3/'])
  })
  it(' //dd[2]/text() —— 位置谓词按父分组（真 XPath 语义：每父第 2 个 dd）', () => {
    // #ddbox 与 #infobox 各有 3 个 dd → 各取第 2；dl/allchapter 内单 dd 无第 2
    expect(texts(evalX('//dd[2]/text()'))).toEqual(['dd乙', '朋乙'])
  })
  it(' //*[@id="content"]/p/text() —— 多节点多文本', () => {
    expect(texts(evalX('//*[@id="content"]/p/text()'))).toEqual(['第一段正文', '第二段正文'])
  })
  it(' //*[@id="content"]//text() —— 双斜杠取全部后代文本', () => {
    expect(texts(evalX('//*[@id="content"]//text()'))).toEqual(['第一段正文', '第二段正文', '尾段'])
  })
  it('末端文本按每个父节点取位，后代属性含当前节点、重叠上下文不重复', () => {
    const doc = load('<div href="/0"><p>标题<b>附</b>注释</p><div><a href="/1">甲</a></div><p>末</p></div>')
    const read = (path: string) => evalXPath({ kind: 'xpath', path }, doc, doc.root(), L, 'toc')
    expect(texts(read('//p/text()[1]'))).toEqual(['标题', '末'])
    expect(texts(read('//p/text()[last()]'))).toEqual(['注释', '末'])
    expect(texts(read('//div//text()[1]'))).toEqual(['标题', '附', '甲', '末'])
    expect(texts(read('//@href'))).toEqual(['/0', '/1'])
    expect(texts(read('//div//@href[1]'))).toEqual(['/0', '/1'])
    expect(texts(read('//div[.//@href]/@href'))).toEqual(['/0'])
    expect(read('//p/text()[3]').kind).toBe('miss')
    expect(read('//a/@href[2]').kind).toBe('miss')
    expect(read('//p/@href')).toEqual({ kind: 'list', items: [] })
    expect(read('//missing/@href').kind).toBe('miss')
  })
  it.each(['//a/@href[@id]', '//a/following-sibling::@href', '//a/text()[@id]'])(
    '无法解释的末端取值组合带段位置拒绝 %s',
    (path) => {
      const loc = { segmentIndex: 2, segmentRaw: path }
      expect(() => evalXPath({ kind: 'xpath', path }, $, root(), loc, 'toc')).toThrow(
        expect.objectContaining({ name: 'UnsupportedRuleError', facet: 'toc', ...loc }),
      )
    },
  )
  it(' //*[contains(@class, "bookname")]/a/text() —— contains + 文本', () => {
    expect(texts(evalX('//*[contains(@class, "bookname")]/a/text()'))).toEqual(['斗罗大陆'])
  })
  it(' //ul[contains(@class,"vodlist")]/li —— 元素末段 → nodes（可继续链）', () => {
    const v = evalX('//ul[contains(@class,"vodlist")]/li')
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(2)
  })
  it(' //a[text()="阅读"]/@href —— text() 等值谓词', () => {
    expect(texts(evalX('//a[text()="阅读"]/@href'))).toEqual(['/read/9.html'])
  })
  it(' //*[@id="pagelist"]/*[position()>1]/@value —— 通配 + position()', () => {
    expect(texts(evalX('//*[@id="pagelist"]/*[position()>1]/@value'))).toEqual(['/p=2', '/p=3'])
  })
  it(' //*[@id="allchapter"]//dd[a] —— 后代步 + 子元素存在谓词', () => {
    const v = evalX('//*[@id="allchapter"]//dd[a]')
    expect(nodesOf(v)).toHaveLength(3)
  })
  it(' //a[contains(text(), "下一页")]/@href —— contains(text())', () => {
    expect(texts(evalX('//a[contains(text(), "下一页")]/@href'))).toEqual(['/toc/2.html'])
  })
  it(' //*[@id="next" and contains(text(), "下一页")]/@href —— and 组合', () => {
    expect(texts(evalX('//*[@id="next" and contains(text(), "下一页")]/@href'))).toEqual(['/toc/2.html'])
  })
  it(' //meta[@property="og:novel:author"]/@content —— meta 属性', () => {
    expect(texts(evalX('//meta[@property="og:novel:author"]/@content'))).toEqual(['唐家三少'])
  })
  it(' .//a/text() —— 相对路径在上下文节点内作用域（条目内取值）', () => {
    const item = evalX('//ul[@class="novel_list"]/li')
    const v = evalXPath({ kind: 'xpath', path: './/a/text()' }, $, nodesOf(item).eq(0), L, 'toc')
    // li 内无 a → Miss（作用域正确，不外溢到全文档）
    expect(v.kind).toBe('miss')
    const dt = evalX('//dl')
    const v2 = evalXPath({ kind: 'xpath', path: './/a/@href' }, $, nodesOf(dt).eq(0), L, 'toc')
    expect(texts(v2)).toEqual(['/book/1/'])
  })
})

describe('XPath 子集：轴与函数（真实样本低频形态）', () => {
  it(' following-sibling 轴', () => {
    expect(
      texts(evalX('//dd[contains(@class,"info") and contains(text(),"朋")][1]/following-sibling::dd[1]/text()')),
    ).toEqual(['朋乙'])
  })
  it(' preceding-sibling 轴（逆向轴：位置按逆文档序编号——[1]=最近前序）', () => {
    // 真 XPath：//dd[..#3]/preceding-sibling::dd[1] = 最近的前序兄弟「朋乙」；[last()] = 最远的「朋甲」
    expect(
      texts(evalX('//dd[contains(@class,"info") and contains(text(),"朋")][3]/preceding-sibling::dd[1]/text()')),
    ).toEqual(['朋乙'])
    expect(
      texts(evalX('//dd[contains(@class,"info") and contains(text(),"朋")][3]/preceding-sibling::dd[last()]/text()')),
    ).toEqual(['朋甲'])
  })
  it(' starts-with / not / position()=last()', () => {
    expect(texts(evalX('//a[starts-with(@href, "/book/2")]/@href'))).toEqual(['/book/2/'])
    // 所有 dd 都有 class 的容器（#ddbox/#infobox）无命中；#allchapter 的 dd 无 class → 命中 3
    const v = evalX('//dd[not(@class)]')
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(3)
    // position()=last() 按父分组：每个 dt 的最后一个 a（各 dt 仅一个 a）→ 全部
    expect(texts(evalX('//dt/a[position()=last()]/@href'))).toEqual(['/book/1/', '/book/2/', '/book/3/'])
  })
  it(' 单引号/双引号字面量等价', () => {
    expect(texts(evalX("//meta[@property='og:title']/@content"))).toEqual(['斗罗大陆'])
  })
})

describe('XPath：与引擎链协作', () => {
  it(' xpath 段产出 nodes 可被后续 css/取值段消费（混链形态）', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const v = await evaluate('//ul[contains(@class,"vodlist")]@css:li>a@text', { html: $.html() }, 'toc')
    expect(v.kind === 'list' || v.kind === 'value').toBe(true)
    expect(v.kind === 'value' ? v.text : itemsOf(v).join(',')).toContain('影一')
  })
  it(' ## 替换尾与 XPath 组合（真实样本：作者：xx##作者：）', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const v = await evaluate('//span[contains(@class,"author")]/text()##作者：', { html: $.html() }, 'search')
    expect(v.kind === 'list' || v.kind === 'value').toBe(true)
    expect(v.kind === 'value' ? v.text : itemsOf(v).join('')).toContain('唐家三少')
    expect(v.kind === 'value' ? v.text : itemsOf(v).join('')).not.toContain('作者：')
  })
})

describe('XPath 父步 `..`（连续父步、攀过文档根、父步上挂谓词与属性末段）', () => {
  // 原文：//a[text()="下一页"]/../../../preceding-sibling::div[1]（正文）
  //          //a[text()="下一页"]/../following-sibling::li/a（目录）
  it(' 三级父步后接逆向兄弟轴：preceding-sibling::div[1] = 最近前序兄弟', () => {
    const v = evalX('//a[@id="pgnext"]/../../../preceding-sibling::div[1]')
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v).text().trim()).toBe('上一章')
  })
  it(' 两级父步后接正向兄弟轴再接子步 → 该 li 之后的兄弟 li 的 a（节点集，目录面形态）', () => {
    const v = evalX('//a[@id="pgcur"]/../following-sibling::li/a')
    expect(v.kind).toBe('nodes')
    expect(
      nodesOf(v)
        .toArray()
        .map((n) => elementOf(n).attribs['href']),
    ).toEqual(['/v/8', '/v/9'])
  })
  it(' 单父步取父元素；父步后接属性末段 = 提取父的属性', () => {
    expect(nodesOf(evalX('//a[@id="pgnext"]/..')).attr('class')).toBe('cell')
    expect(texts(evalX('//a[@id="pgnext"]/../@class'))).toEqual(['cell'])
  })
  it(' 攀过文档根：文档节点不是元素 → 零命中 Miss（不猜成 html）', () => {
    expect(evalX('//a[@id="next"]/../../..').kind).toBe('miss')
  })
  it(' 父步上的谓词按分组生效：..[1] 仍取到父（单元素组第 1 个）', () => {
    expect(nodesOf(evalX('//a[@id="pgnext"]/..[1]')).attr('class')).toBe('cell')
  })
})

describe('XPath：宁炸不猜的边界', () => {
  it(' 未支持函数（count/sum 等）→ UnsupportedRuleError', () => {
    expect(() => evalX('//dd[count(a)>0]')).toThrow(UnsupportedRuleError)
  })
  it(' 未支持轴（ancestor 等）→ UnsupportedRuleError', () => {
    expect(() => evalX('//a[1]/ancestor::div/@id')).toThrow(UnsupportedRuleError)
  })
  it(' 属性步在末段 = 提取（文档序全量）', () => {
    const v = evalX('//a/@href') // 文档序：sitebox(3) → vodlist(2) → allchapter(3) → bookbox(1) → next/阅读(2) → reader/pages(3)
    expect(texts(v)).toEqual([
      '/book/1/',
      '/book/2/',
      '/book/3/',
      '/v/1',
      '/v/2',
      '/c/1.html',
      '/c/2.html',
      '/c/3.html',
      '/b/9',
      '/toc/2.html',
      '/read/9.html',
      '/p/2',
      '/v/7',
      '/p/1',
      '/v/8',
      '/v/9',
    ])
  })
  it(' 空路径/畸形 → UnsupportedRuleError', () => {
    expect(() => evalX('//')).toThrow(UnsupportedRuleError)
    expect(() => evalX('//dd[unclosed')).toThrow(UnsupportedRuleError)
  })
})

// ── 片段上下文：单 `/` 绝对路径按「当前内容节点即根节点」求值 ─────────────
//
// 条目（列表行 / 目录行）在字段规则求值时是脱离文档的 outerHTML 片段：上下文原文是
// `<div …>…</div>` 这样的片段，书源却把它当根写绝对路径（`/a/p[1]/text()`）。语义裁决：
// 片段上下文里单 `/` 从**片段根元素的子步**起步；整页（原文带 doctype / `<html>` 骨架）保持
// 「从 document 根」语义。cheerio 会把片段也包成 `<html><body>…`，DOM 形状分不出两者——
// 故判据看**内容原文**，由链首段（`cur === null`）的调用方随上下文一并交给 evalXPath。

/** 片段上下文的求值口：与引擎链首段同形态（cur = 文档根，内容原文一并传入）。 */
function evalFragment(path: string, contentHtml: string): EngineValue {
  const $f = load(contentHtml)
  return evalXPath({ kind: 'xpath', path }, $f, $f.root(), L, 'search', contentHtml)
}

/** 整页上下文的求值口：与引擎链首段同形态（cur = 文档根，内容原文一并传入）。 */
function evalPage(path: string): EngineValue {
  return evalXPath({ kind: 'xpath', path }, $, $.root(), L, 'search', html)
}

// 飘天文学搜索面的真实行片段形态：div.hot_sale 是被选中的条目，字段规则却从 `/a/…` 起
const HOT_SALE =
  '<div class="hot_sale"><a href="/ptwx/1/"><img src="x"/>' +
  '<p class="title">重生幼龙</p><p class="author">作 者 ：某</p><p class="review">简介文本</p></a></div>'

describe('XPath 单 `/`：片段上下文按「当前内容节点即根节点」求值', () => {
  it(' /a/… 起点是片段根的子步（飘天文学 ruleSearch 五条字段规则全命中）', () => {
    expect(texts(evalFragment('/a/p[1]/text()', HOT_SALE))).toEqual(['重生幼龙'])
    expect(texts(evalFragment('/a/p[2]/text()', HOT_SALE))).toEqual(['作 者 ：某'])
    expect(texts(evalFragment('/a/p[3]/text()', HOT_SALE))).toEqual(['简介文本'])
    expect(texts(evalFragment('/a/img/@src', HOT_SALE))).toEqual(['x'])
    expect(texts(evalFragment('/a/@href', HOT_SALE))).toEqual(['/ptwx/1/'])
  })
  it(' /meta/@content 读片段根下子元素 meta 的属性', () => {
    const frag = '<div class="head"><meta property="og:novel:author" content="唐家三少"/></div>'
    expect(texts(evalFragment('/meta/@content', frag))).toEqual(['唐家三少'])
  })
  it(' 片段根就是目标元素名时不误匹配自身（/ 从子步起步，不是「含自身」）', () => {
    const frag = '<a id="root">自文本<span>子文本</span></a>'
    expect(evalFragment('/a/text()', frag).kind).toBe('miss')
    expect(texts(evalFragment('/text()', frag))).toEqual(['自文本'])
  })
  it(' 表格片段（壳被摘、顶层直接挂文档根）同样按片段根起步', () => {
    const raw = '<tr><td>甲</td></tr>'
    const $t = loadHtml(raw)
    const v = evalXPath({ kind: 'xpath', path: '/td/text()' }, $t, $t.root(), L, 'search', raw)
    expect(texts(v)).toEqual(['甲'])
  })
  it(' /text() 与 /@value 取片段根自身的直系文本 / 属性（目录行片段形态）', () => {
    const frag = '<li value="/c/1.html">第一章</li>'
    expect(texts(evalFragment('/text()', frag))).toEqual(['第一章'])
    expect(texts(evalFragment('/@value', frag))).toEqual(['/c/1.html'])
  })
  it(' 作者片段以 body/head 开头：那标签就是片段根元素（与元素面 fragmentElementOf 同一认法）', () => {
    // body 片段：根 = body 本身，/text() 取它自己的直系文本、/p 走 body 的子步
    expect(texts(evalFragment('/text()', '<body class="p">前言<p>正文</p></body>'))).toEqual(['前言'])
    expect(texts(evalFragment('/p/text()', '<body class="p">前言<p>正文</p></body>'))).toEqual(['正文'])
    // head 片段：根 = head，/title 是 head 的子步（不是「body 没有元素子节点 → 空集」）
    expect(texts(evalFragment('/title/text()', '<head><title>T</title></head>'))).toEqual(['T'])
  })
  it(' 引擎链首段接线：evaluator 把内容原文交给起点裁决，链路中段的单 / 仍从当前节点走子步', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const ctx = { html: HOT_SALE, baseUrl: 'https://x.test', source: 'https://x.test', vars: {} }
    const hit = await evaluate('/a/p[1]/text()', ctx, 'search', 'value')
    expect(hit.kind === 'value' ? hit.text : '').toBe('重生幼龙')
    // 链中段：cur 是 css 段选出的 a 节点，`/p[1]` 从 a 走子步（片段根裁决只给链首段）
    const mid = await evaluate('a@xpath:/p[1]/text()', ctx, 'search', 'value')
    expect(mid.kind === 'value' ? mid.text : '').toBe('重生幼龙')
  })
  it(' 整页 /html/… 保持「从 document 根」语义（单 / 在整页上仍是文档子步）', () => {
    expect(nodesOf(evalPage('/html/body'))).toHaveLength(1)
    expect(texts(evalPage('/html/body/meta[@property="og:title"]/@content'))).toEqual(['斗罗大陆'])
    // 整页不是片段：`/div` 不按片段根的子步去命中 body 里的 div
    expect(evalPage('/div').kind).toBe('miss')
  })
  it(' // 与 .// 在片段上下文不回归（传内容原文不改起始轴）', () => {
    expect(texts(evalFragment('//a/p[1]/text()', HOT_SALE))).toEqual(['重生幼龙'])
    expect(texts(evalFragment('.//a/p[1]/text()', HOT_SALE))).toEqual(['重生幼龙'])
  })
  it(' 嵌套 item 作用域（cur = 条目节点）维持既有口径：.// 不外溢、单 / 仍走该节点子步', () => {
    const item = evalX('//ul[@class="novel_list"]/li')
    expect(evalXPath({ kind: 'xpath', path: './/a/text()' }, $, nodesOf(item).eq(0), L, 'toc').kind).toBe('miss')
    const $f = load(HOT_SALE)
    const v = evalXPath({ kind: 'xpath', path: '/a/p[1]/text()' }, $f, $f('div.hot_sale'), L, 'search')
    expect(texts(v)).toEqual(['重生幼龙'])
  })
})

describe('相对路径存在性谓词（li[.//a] 一类，`ruleChapterList` 形态）', () => {
  const vols = "//ul[@class='vols']"
  it('.//a 命中「后代里有 a」的 li（直系谓词 [a] 命不中，差的就是这一层）', () => {
    const v = evalX(`${vols}/li[.//a]`)
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v).length).toBe(1)
    expect(nodesOf(v).text()).toContain('甲')
    expect(evalX(`${vols}/li[a]`).kind).toBe('miss')
  })
  it('谓词里的路径可以带属性步：[.//a/@href] = 后代里有带 href 的 a', () => {
    const v = evalX(`${vols}/li[.//a/@href]`)
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v).length).toBe(1)
  })
  it('与 and/@attr 组合照常走（谓词树递归复用同一求值）', () => {
    const v = evalX(`${vols}/li[.//a and @class]`)
    expect(nodesOf(v).length).toBe(1)
    expect(evalX(`${vols}/li[not(.//a)]`).kind).toBe('nodes')
  })
  it('谓词内 // 起步如实抛（文档根绝对轴不在本求值器的上下文里）', () => {
    expect(() => evalX(`${vols}/li[//a]`)).toThrow(/谓词路径起步不支持/)
  })
})

// ── 位置谓词的算术操作数：`last()±N` 参与比较 ─────────────────────────────
//
// 现库真书的正文 / 目录规则把末尾偏移写进比较的一侧：`p[position() < last()-1]`（取全部除最后
// 两段）、`p[position() >= 2 and position() < last()]`（首个之后、末个之前）。语义按 XPath 1.0：
// position() 是该步候选集（本仓按父分组，见既有「谓词按父分组」）内文档序 1 起的位置，last()
// 是该组大小；`last()-N` 是实数，不与位置钳位——单元素集上 `last()-1 = 0` 自然落空，不另立
// 「至少剩一条」的规则。

const ARITH_HTML = `<html><body>
<div id="nr_body"><p>段一</p><p>段二</p><p>段三</p><p>段四</p><p>段五</p></div>
<div id="chapterlist"><p>章一</p><p>章二</p><p>章三</p><p>章四</p></div>
<div id="lit"><p>position()</p></div>
<table><tr><td id="text"><p>甲段</p><p>乙段</p><p>丙段</p><p>丁段</p></td></tr></table>
<div id="solo"><p>唯一</p></div>
</body></html>`
const $arith = load(ARITH_HTML)
const evalArith = (path: string) => evalXPath({ kind: 'xpath', path }, $arith, $arith.root(), L, 'content')

describe('XPath 位置谓词：last()±N 算术操作数', () => {
  it(' p[position() < last()-1]/text() —— 取全部除最后两段（真源正文形态）', () => {
    expect(texts(evalArith('//div[@id="nr_body"]/p[position() < last()-1]/text()'))).toEqual(['段一', '段二', '段三'])
  })
  it(' p[position() >= 2 and position() < last()] —— 数字左界 + last() 右界（and 组合）', () => {
    expect(texts(evalArith('//div[@id="chapterlist"]/p[position() >= 2 and position() < last()]/text()'))).toEqual([
      '章二',
      '章三',
    ])
  })
  it(' 比较的左操作数同样可算术：last()-1 >= position()；偏移含 +N；比较符含 !=', () => {
    expect(texts(evalArith('//div[@id="chapterlist"]/p[last()-1 >= position()]/text()'))).toEqual([
      '章一',
      '章二',
      '章三',
    ])
    expect(texts(evalArith('//div[@id="chapterlist"]/p[position() != last()]/text()'))).toEqual([
      '章一',
      '章二',
      '章三',
    ])
    expect(texts(evalArith('//div[@id="nr_body"]/p[position() < last()+1]/text()'))).toEqual([
      '段一',
      '段二',
      '段三',
      '段四',
      '段五',
    ])
    // 与 not() 组合时沿用同一个谓词求值（组内位置/大小不变）
    expect(texts(evalArith('//div[@id="chapterlist"]/p[not(position() < last()-1)]/text()'))).toEqual(['章三', '章四'])
  })
  it(' position()=last() 既有语义零回归（按父分组取末个）', () => {
    expect(texts(evalArith('//div[@id="chapterlist"]/p[position()=last()]/text()'))).toEqual(['章四'])
    expect(texts(evalArith('//div[@id="nr_body"]/p[position()=last()]/text()'))).toEqual(['段五'])
  })
  it(' 单元素集上 last()-1 自然落空，不退化命中唯一元素', () => {
    expect(evalArith('//div[@id="solo"]/p[last()-1]').kind).toBe('miss')
    expect(evalArith('//div[@id="solo"]/p[position() < last()-1]').kind).toBe('miss')
    expect(evalArith('//div[@id="solo"]/p[position() < last()-1]/text()').kind).toBe('miss')
    // 偏移大于组大小时按实数落空（不是数组式回绕到末元素）
    expect(evalArith('//div[@id="nr_body"]/p[last()-10]').kind).toBe('miss')
    // 对照：单元素集上 position()=last() 仍命中
    expect(texts(evalArith('//div[@id="solo"]/p[position()=last()]/text()'))).toEqual(['唯一'])
  })
  it(' 既有裸位置谓词（数字 / last() / last()-1）语义不变', () => {
    expect(texts(evalArith('//div[@id="chapterlist"]/p[2]/text()'))).toEqual(['章二'])
    expect(texts(evalArith('//div[@id="chapterlist"]/p[last()-1]/text()'))).toEqual(['章三'])
    expect(texts(evalArith('//div[@id="chapterlist"]/p[last()]/text()'))).toEqual(['章四'])
  })
  it(' 乘除等其它算术形态仍如实抛 UnsupportedRuleError，文案指向操作数形态', () => {
    const paths = [
      '//div[@id="nr_body"]/p[position() < last()*2]',
      '//div[@id="nr_body"]/p[position() < last()/2]',
      '//div[@id="nr_body"]/p[position()*2 > 0]',
      '//div[@id="nr_body"]/p[2 * position() > 1]',
      '//div[@id="nr_body"]/p[position() < 3/2]',
    ]
    for (const path of paths) {
      expect(() => evalArith(path)).toThrow(UnsupportedRuleError)
      expect(() => evalArith(path)).toThrow(/谓词操作数形态不支持/)
    }
  })
  it(' 未知函数仍按「函数不支持」抛；位置谓词的报错文案不再说 position/last 不支持', () => {
    expect(() => evalArith('//div[@id="nr_body"]/p[count(p) > 0]')).toThrow(/XPath 函数不支持: count/)
    const arithmetic = thrownMessageOf(() => evalArith('//div[@id="nr_body"]/p[position() < last()*2]'))
    expect(arithmetic).toContain('谓词操作数形态不支持: position() < last()*2')
    expect(arithmetic).not.toContain('XPath 函数不支持')
    // 字面量里含 `position(` 字样的合法文本谓词照常求值（兜底判形只认引号外的位置函数调用）
    expect(texts(evalArith('//div[@id="lit"]/p[text()="position()"]/text()'))).toEqual(['position()'])
  })
  it(' 端到端：真源正文原串 //div[@id="nr_body"]/p[position() < last()-1]/text()', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const v = await evaluate(
      '//div[@id="nr_body"]/p[position() < last()-1]/text()',
      { html: ARITH_HTML },
      'content',
      'value',
    )
    expect(v.kind === 'list' ? v.items : v.kind === 'value' ? [v.text] : []).toEqual(['段一', '段二', '段三'])
  })
  it(' 端到端：真源目录原串 //div[@id="chapterlist"]/p[position() >= 2 and position() < last()]', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const v = await evaluate(
      '//div[@id="chapterlist"]/p[position() >= 2 and position() < last()]',
      { html: ARITH_HTML },
      'toc',
    )
    expect(nodesOf(v).length).toBe(2)
    expect(nodesOf(v).text()).toContain('章二')
    expect(nodesOf(v).text()).toContain('章三')
  })
  it(' 端到端：真源正文原串 //td[@id="text"]/p[position() < last()-1]', async () => {
    const { evaluate } = await import('@dsh-novel/engine/index.js')
    const v = await evaluate('//td[@id="text"]/p[position() < last()-1]', { html: ARITH_HTML }, 'content')
    expect(nodesOf(v).length).toBe(2)
    expect(nodesOf(v).text()).toContain('甲段')
    expect(nodesOf(v).text()).toContain('乙段')
  })
})
