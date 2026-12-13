import { describe, expect, it } from 'vitest'
import * as cheerio from 'cheerio'
import type { Cheerio } from 'cheerio'
import type { AnyNode } from 'domhandler'
import { evalDefault, selectStepWithSelf } from '@dsh-novel/engine/select.js'
import type { EngineValue, IndexSpec } from '@dsh-novel/engine/types.js'
import { must } from '../support/fixture.js'
import { elementOf, itemsOf, nodesOf } from './value.js'

const html = `<div id="wrap"><ul class="list">
  <li class="item"><a href="/b/1">第一章 起点</a><span class="date">2024-01-01</span></li>
  <li class="item"><a href="/b/2">第二章 转折</a><span class="date">2024-01-02</span></li>
  <li class="item odd"><a href="/b/3">第三章 高潮</a><span class="date">2024-01-03</span></li>
</ul><div id="meta"><p>作者：甲</p><p>字数：10万</p></div></div>`

// 修正说明：evalDefault 的第 2 个参数是 $（CheerioAPI），
// 供函数内部重建节点集 / 逐节点取值。
const $ = cheerio.load(html)
const root = () => $('#wrap')
const loc = (i: number, raw: string) => ({ segmentIndex: i, segmentRaw: raw })

/** 「命中集」定义的对照实现（逐元素 is + find、自身在前、整体去重）：差分测试唯一基准。
 *  生产路径里的批量命中考的就是它——不拿生产实现自己当对照，否则等价性退化成同义反复。 */
function referenceSelect($: cheerio.CheerioAPI, cur: cheerio.Cheerio<AnyNode>, selector: string): AnyNode[] {
  const out: AnyNode[] = []
  const seen = new Set<AnyNode>()
  const add = (n: AnyNode): void => {
    if (!seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  for (const el of cur.toArray()) {
    const $el = $(el)
    if ($el.is(selector)) add(el)
    for (const d of $el.find(selector).toArray()) add(d)
  }
  return out
}

describe('链首裸取值终端的上下文（`ruleToc.chapterName = "text"`）', () => {
  it('整篇取一次文本，不是逐祖先各出一份', async () => {
    const { evaluate } = await import('@dsh-novel/engine/evaluate.js')
    const v = await evaluate('text', { html: '<div id="c"><a href="/1.html">第1章 蜕变</a></div>' }, 'toc')
    const items = v.kind === 'list' ? v.items : v.kind === 'value' ? [v.text] : []
    expect(items).toEqual(['第1章 蜕变'])
  })
})

describe('点号位置后缀 = 索引列表（每个数字各成一个索引）', () => {
  // `.` / `:` / `!` 分隔的**每个数字都收成一个索引**（`tag.div.-1:10:2` = 倒数第一、第十、第二），
  // 冒号不是区间符：按半开切片读，`.0:2` 在四项上取 A、B（应为 A、C），
  // 落在目录/列表规则上就是**少一章、错一章**的静默错值。
  const FOUR = '<ul><li>A</li><li>B</li><li>C</li><li>D</li></ul>'
  const at = (rule: string) =>
    import('@dsh-novel/engine/evaluate.js').then(({ evaluate }) =>
      evaluate(rule, { html: FOUR, baseUrl: 'https://a.com' }, 'toc', 'value'),
    )

  it('tag.li.0:2@text → 索引 0 与 2（写入序），不是 [0,2) 切片', async () => {
    expect(await at('tag.li.0:2@text')).toEqual({ kind: 'list', items: ['A', 'C'] })
  })
  it('负数从尾数、越界者逐个丢弃（越界只丢那一项，不折成整串失败）', async () => {
    expect(await at('tag.li.-1:10:2@text')).toEqual({ kind: 'list', items: ['D', 'C'] })
  })
  it('全部越界 → Miss（不回退全集）', async () => {
    expect((await at('tag.li.7:9@text')).kind).toBe('miss')
  })
})

describe('列表规则链首 `+` 前缀（列表入口剥除）', () => {
  // **列表入口**先剥 `-`（置 reverse）再剥 `+`（不做事），剥完照常求值后续规则——
  // 所以 `+tag.li` 出的是整个列表，不是「认不出」。改这里注意：前缀必须在链首剥离——
  // 落到链尾按 CSS/属性段处理就恒 Miss，搜索列表与目录**一条都不出**（矩阵 a-plus-prefix）。
  const html = '<ul><li>A</li><li>B</li></ul>'
  const run = (rule: string, usage: 'list' | 'value') =>
    import('@dsh-novel/engine/evaluate.js').then(({ evaluate }) =>
      evaluate(rule, { html, baseUrl: 'https://a.com' }, 'toc', usage),
    )

  it('列表用途下 `+tag.li@text` 出全部条目（与不带 + 的同一条规则同形）', async () => {
    expect(await run('+tag.li@text', 'list')).toEqual(await run('tag.li@text', 'list'))
    expect(itemsOf(await run('+tag.li@text', 'list'))).toEqual(['A', 'B'])
  })
  it('`-` 与 `+` 同时在前时按既有次序：先剥 - 反序、再剥 +', async () => {
    expect(itemsOf(await run('-+tag.li@text', 'list'))).toEqual(['B', 'A'])
  })
  it('取值用途不在剥除点上（只列表入口剥 +），本仓不扩大豁免', async () => {
    expect((await run('+tag.li@text', 'value')).kind).not.toBe('list')
  })
})

describe('default 选择段', () => {
  it('class / tag / id / child / children', () => {
    const v = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: null },
      $,
      root(),
      loc(0, 'class.item'),
      'toc',
    )
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(3)
    const v2 = evalDefault(
      { kind: 'default', mode: 'id', arg: 'meta', index: null },
      $,
      root(),
      loc(1, 'id.meta'),
      'toc',
    )
    expect(nodesOf(v2)).toHaveLength(1)
    const v3 = evalDefault(
      { kind: 'default', mode: 'child', arg: 'ul', index: null },
      $,
      root(),
      loc(2, 'child.ul'),
      'toc',
    )
    expect(nodesOf(v3)).toHaveLength(1)
    const v4 = evalDefault({ kind: 'default', mode: 'tag', arg: 'li', index: null }, $, root(), loc(3, 'tag.li'), 'toc')
    expect(nodesOf(v4)).toHaveLength(3)
    const v5 = evalDefault(
      { kind: 'default', mode: 'children', arg: null, index: null },
      $,
      root(),
      loc(4, 'children'),
      'toc',
    )
    expect(nodesOf(v5)).toHaveLength(2)
  })
  it('`class.a b` = 同时含两个类（不是后代选择器，也不是把整串当一个类名）', () => {
    // 三种读法里只有一种能读出这一形态：把整串当成一个类名比对（`getElementsByClass`）时，
    // 带空格的类名在按空白分词比对 class 属性时不可能命中；直译成 `.x y`（后代选择器）也恒零命中
    // ——两个类在同一元素上时，后代里没有满足 `.x y` 的东西。本仓解成 `.a.b`（同时含所有类），
    // 这就是这一形态赖以读出的语义。
    // 红检：把 `case 'class'` 改成 `.x y` 的直译即红（同一元素两个类 → 后代选择器零命中）。
    const H = cheerio.load('<div id="w"><div class="col-12 col-md-6 x"><span>甲</span></div></div>')
    const hit = evalDefault(
      { kind: 'default', mode: 'class', arg: 'col-12 col-md-6', index: null },
      H,
      H('#w'),
      loc(0, 'class.col-12 col-md-6'),
      'toc',
    )
    expect(hit.kind).toBe('nodes')
    expect(nodesOf(hit)).toHaveLength(1)
    // 只含其中一个类 → 不命中（是「同时含」，不是「含任一」）
    const miss = evalDefault(
      { kind: 'default', mode: 'class', arg: 'col-12 col-lg-3', index: null },
      H,
      H('#w'),
      loc(1, 'class.col-12 col-lg-3'),
      'toc',
    )
    expect(miss.kind).toBe('miss')
  })
  it('零命中选择 → Miss', () => {
    const v = evalDefault(
      { kind: 'default', mode: 'class', arg: 'nope', index: null },
      $,
      root(),
      loc(0, 'class.nope'),
      'toc',
    )
    expect(v.kind).toBe('miss')
  })
  it('位置索引：正/负/越界', () => {
    const at = (index: IndexSpec) =>
      evalDefault({ kind: 'default', mode: 'class', arg: 'item', index }, $, root(), loc(0, 'x'), 'toc')
    expect(nodesOf(at({ kind: 'index', value: 0 }))).toHaveLength(1)
    expect(
      must(
        nodesOf(at({ kind: 'index', value: -1 }))
          .eq(0)
          .attr('class'),
        '第一个 li 的 class',
      ),
    ).toContain('odd')
    expect(at({ kind: 'index', value: 5 }).kind).toBe('miss') // 越界不抛 → Miss
    expect(at({ kind: 'index', value: -9 }).kind).toBe('miss') // 负数越界同样 → Miss
  })
  it('多索引取位：写入序、越界者逐个丢弃、全越界 → Miss', () => {
    const multi = (...v: number[]): IndexSpec => ({
      kind: 'multi',
      entries: v.map((x) => ({ kind: 'index', value: x })),
    })
    const at = (index: IndexSpec) =>
      evalDefault({ kind: 'default', mode: 'class', arg: 'item', index }, $, root(), loc(0, 'x'), 'toc')
    // 取位按**插入序**（不是文档序）：写 [2,0] 出的是「第3个、第1个」
    expect(
      nodesOf(at(multi(2, 0)))
        .toArray()
        .map((n) => elementOf(n).attribs['class']),
    ).toEqual(['item odd', 'item'])
    expect(nodesOf(at(multi(1, 99)))).toHaveLength(1) // 越界的 99 静默丢弃
    expect(at(multi(5, 9)).kind).toBe('miss') // 全越界 → 选择失败
  })
})

/**
 * default 选择段含当前元素自身（裁决见 `ADR-0029`，读数在矩阵行
 * `a-default-step-self-inclusion`）。
 *
 * 为什么钉这一条：class / tag / id / CSS 四种选择步的命中集
 * **含当前元素自身**，且自身排在全部后代之前。cheerio 的
 * `find()` 只给后代，于是「类名和标签在同一个元素上」这类写法（`class.page-link@tag.a@href`）
 * 我们读空、按含自身那一档读得出——症状出在目录翻页规则整条链读空后，脚本把 `undefined` 拼成下一页地址。
 */
describe('default 选择段含当前元素自身（class / id / tag），children 与 child 不含', () => {
  // 现库形态：目录页的分页导航——class 就长在 <a> 自己身上
  const SELF_HTML =
    '<div id="pg"><ul class="pages">' +
    '<li class="pi"><a class="page-link" href="/107/107609/index_1.html">1</a></li>' +
    '<li class="pi"><a class="page-link" href="/107/107609/index_2.html">2</a></li>' +
    '</ul><div class="box" id="outer">外<div class="box" id="inner">内</div></div></div>'
  const $$ = cheerio.load(SELF_HTML)
  const links = () => $$('.page-link')
  const outer = () => $$('#outer')
  const at = (mode: string, arg: string | null, cur: Cheerio<AnyNode>, index: IndexSpec | null = null) =>
    evalDefault({ kind: 'default', mode, arg, index }, $$, cur, loc(0, `${mode}.${arg ?? ''}`), 'toc')

  it('tag 步：当前元素自己就是该标签 → 入选（容器即目标的写法读得出）', () => {
    const v = at('tag', 'a', links())
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(2)
  })
  it('class 步：当前元素自己带该类 → 入选', () => {
    const v = at('class', 'page-link', links())
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(2)
  })
  it('id 步：当前元素自己就是该 id → 入选', () => {
    const v = at('id', 'inner', $$('#inner'))
    expect(v.kind).toBe('nodes')
    expect(nodesOf(v)).toHaveLength(1)
  })
  it('children 步不含自身（这条维持子节点语义）', () => {
    // #outer 自己带 class="box"：含自身的步会出 2（outer+inner），children 只能出 1（inner）
    expect(nodesOf(at('children', null, outer()))).toHaveLength(1)
    expect(nodesOf(at('child', 'div', outer()))).toHaveLength(1)
  })
  it('自身排在全部后代之前：`.0` 取到的是容器自己', () => {
    const idx = { kind: 'index' as const, value: 0 }
    const v = at('class', 'box', outer(), idx)
    expect(v.kind).toBe('nodes')
    const nodes = nodesOf(v)
    expect(nodes).toHaveLength(1)
    expect(nodes.attr('id')).toBe('outer')
  })
  it('自身不匹配时，后代读数与文档序不变（不因为含自身而多捞、也不打乱顺序）', () => {
    const nodes = nodesOf(at('class', 'box', $$('#pg')))
    expect(nodes).toHaveLength(2)
    expect(nodes.toArray().map((n) => elementOf(n).attribs['id'])).toEqual(['outer', 'inner'])
  })
})

describe('default 取值段', () => {
  it('单节点 href → Value；多节点 → List', () => {
    const lis = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: { kind: 'index', value: 0 } },
      $,
      root(),
      loc(0, 'class.item.0'),
      'toc',
    )
    const href = evalDefault(
      { kind: 'default', mode: 'href', arg: null, index: null },
      $,
      nodesOf(lis),
      loc(1, 'href'),
      'toc',
    )
    expect(href).toEqual({ kind: 'value', text: '/b/1' }) // 原样属性值，引擎不拼绝对 URL
    // 链首 $('*') 上下文（片段求值的 @href 裸规则）：html/body 包装元素不向下兜底——
    // 否则三份同值 → \n 拼接 → URL 解析剥换行拼成 /x.html/x.html/x.html 事故（回归）
    const $frag = cheerio.load('<a href="/read/49/45792/1.html">内容简介</a>')
    const fragAll = $frag('*')
    const fragHref = evalDefault(
      { kind: 'default', mode: 'href', arg: null, index: null },
      $frag,
      fragAll,
      loc(1, 'href'),
      'toc',
    )
    expect(fragHref).toEqual({ kind: 'list', items: ['/read/49/45792/1.html'] }) // 单值，无包装元素重复
    // li 上 @href → 内层 a 的兜底语义保留（钉死）
    const $li = cheerio.load('<li><a href="/x/2">章</a></li>')
    const liOnly = $li('li')
    const liHref = evalDefault(
      { kind: 'default', mode: 'href', arg: null, index: null },
      $li,
      liOnly,
      loc(1, 'href'),
      'toc',
    )
    expect(liHref).toEqual({ kind: 'value', text: '/x/2' })
    const all = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: null },
      $,
      root(),
      loc(0, 'class.item'),
      'toc',
    )
    // 章节名在 <a> 内：显式 select 到 tag.a 再取 text（推荐写法，源里也这么写）
    const as = evalDefault(
      { kind: 'default', mode: 'tag', arg: 'a', index: null },
      $,
      nodesOf(all),
      loc(1, 'tag.a'),
      'toc',
    )
    const texts = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: null },
      $,
      nodesOf(as),
      loc(2, 'text'),
      'toc',
    )
    expect(texts).toEqual({ kind: 'list', items: ['第一章 起点', '第二章 转折', '第三章 高潮'] })
    // 直接对 li 取 text：口径 = 全部后代文本，故 <a> 与 <span> 的文本都在（粘连：
    // 只在块级元素间补空格，行内元素之间不补——想要纯章名就 select 到 a）
    const liText = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: null },
      $,
      nodesOf(all),
      loc(1, 'text'),
      'toc',
    )
    expect(liText).toEqual({
      kind: 'list',
      items: ['第一章 起点2024-01-01', '第二章 转折2024-01-02', '第三章 高潮2024-01-03'],
    })
  })
  it('零节点取值 → Miss', () => {
    const none = $('.nope')
    const v = evalDefault({ kind: 'default', mode: 'text', arg: null, index: null }, $, none, loc(0, 'text'), 'toc')
    expect(v.kind).toBe('miss')
  })
  it('取值段位置索引越界 → Miss（不回退全集）', () => {
    const all = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: null },
      $,
      root(),
      loc(0, 'class.item'),
      'toc',
    )
    const v = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: { kind: 'index', value: 9 } },
      $,
      nodesOf(all),
      loc(1, 'text'),
      'toc',
    )
    expect(v.kind).toBe('miss')
  })
  it('取值段索引全越界 → Miss（与选择段同口径；此前分叉给空 List）', () => {
    const all = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: null },
      $,
      root(),
      loc(0, 'class.item'),
      'toc',
    )
    const v = evalDefault(
      {
        kind: 'default',
        mode: 'text',
        arg: null,
        index: {
          kind: 'multi',
          entries: [
            { kind: 'index', value: 5 },
            { kind: 'index', value: 9 },
          ],
        },
      },
      $,
      nodesOf(all),
      loc(1, 'text'),
      'toc',
    )
    expect(v.kind).toBe('miss')
  })
  it('text 清洗：全角空格与连续空白', () => {
    const $p = cheerio.load('<p>你　好\n\n  世界</p>')
    const v = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: null },
      $p,
      $p('p'),
      loc(0, 'text'),
      'content',
    )
    expect(v).toEqual({ kind: 'value', text: '你 好 世界' })
  })
  it('html=外层且剥 script/style、all=外层不剥、多元素回 List（拼接在求值收口）', () => {
    const $s = cheerio.load(
      '<div id="c"><script>bad()</script><style>.x{}</style><p>正文</p></div><div id="d"><p>副</p></div>',
    )
    const loc0 = loc(0, 'html')
    const h = evalDefault({ kind: 'default', mode: 'html', arg: null, index: null }, $s, $s('#c'), loc0, 'content')
    expect(h).toEqual({ kind: 'value', text: '<div id="c"><p>正文</p></div>' })
    const a = evalDefault(
      { kind: 'default', mode: 'all', arg: null, index: null },
      $s,
      $s('#c'),
      loc(1, 'all'),
      'content',
    )
    expect(a).toEqual({ kind: 'value', text: '<div id="c"><script>bad()</script><style>.x{}</style><p>正文</p></div>' })
    // 不复制上游「就地删 script/style」的副作用：一次求值内同棵树会被多分支/多字段共用
    expect($s('#c script'), '就地删了 script').toHaveLength(1)
    expect($s('#c style'), '就地删了 style').toHaveLength(1)
    // 多元素 → List（逐条目）：拼接必须留到 `##` 替换之后，故选择层不再 join；
    // 单元素（上一组）仍走「唯一项 → value」的既有分支。
    const both = $s('#c, #d')
    expect(
      evalDefault({ kind: 'default', mode: 'html', arg: null, index: null }, $s, both, loc(2, 'html'), 'content'),
    ).toEqual({
      kind: 'list',
      items: ['<div id="c"><p>正文</p></div>', '<div id="d"><p>副</p></div>'],
    })
    expect(
      evalDefault({ kind: 'default', mode: 'all', arg: null, index: null }, $s, both, loc(3, 'all'), 'content'),
    ).toEqual({
      kind: 'list',
      items: ['<div id="c"><script>bad()</script><style>.x{}</style><p>正文</p></div>', '<div id="d"><p>副</p></div>'],
    })
    // content 仍是属性原样（不受本行影响）
    const $m = cheerio.load('<meta name="d" content="C1">')
    expect(
      evalDefault(
        { kind: 'default', mode: 'content', arg: null, index: null },
        $m,
        $m('meta'),
        loc(4, 'content'),
        'detail',
      ),
    ).toEqual({
      kind: 'value',
      text: 'C1',
    })
  })
  it('被选元素自身就是 script/style：html 剥自身 → 空 List（取到空仍合法空 List）；all 不剥', () => {
    const $s = cheerio.load('<script id="s">bad()</script><style id="y">.x{}</style>')
    // html 的剥除覆盖「自身」，不只是后代：否则 `<script>@html` 会把脚本原文当正文交出去
    expect(
      evalDefault({ kind: 'default', mode: 'html', arg: null, index: null }, $s, $s('#s'), loc(0, 'html'), 'content'),
    ).toEqual({ kind: 'list', items: [] })
    expect(
      evalDefault({ kind: 'default', mode: 'html', arg: null, index: null }, $s, $s('#y'), loc(1, 'html'), 'content'),
    ).toEqual({ kind: 'list', items: [] })
    // all 原样外层（不剥，自身也与后代同口径）
    expect(
      evalDefault({ kind: 'default', mode: 'all', arg: null, index: null }, $s, $s('#s'), loc(2, 'all'), 'content'),
    ).toEqual({
      kind: 'value',
      text: '<script id="s">bad()</script>',
    })
  })
  it('属性缺失取到空 → List{[]}（合法空，区别于 Miss）', () => {
    const span = $('#wrap .date')
    const v = evalDefault({ kind: 'default', mode: 'src', arg: null, index: null }, $, span, loc(0, 'src'), 'toc')
    expect(v).toEqual({ kind: 'list', items: [] })
  })
  it('text 取后代文本（li 内的 <a> 也算）；ownText 严格直系 → List{[]}', () => {
    // 口径：text 含全部后代；ownText 才是直系。
    // （按「text 亦直系」读打不动正文规则：`.con@text`，而 .con 里全是 <p>）
    const all = evalDefault(
      { kind: 'default', mode: 'class', arg: 'item', index: null },
      $,
      root(),
      loc(0, 'class.item'),
      'toc',
    )
    const t = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: null },
      $,
      nodesOf(all),
      loc(1, 'text'),
      'toc',
    )
    expect(t).toEqual({
      kind: 'list',
      items: ['第一章 起点2024-01-01', '第二章 转折2024-01-02', '第三章 高潮2024-01-03'],
    })
    const own = evalDefault(
      { kind: 'default', mode: 'ownText', arg: null, index: null },
      $,
      nodesOf(all),
      loc(2, 'ownText'),
      'toc',
    )
    expect(own).toEqual({ kind: 'list', items: [] })
  })
  it('对 Value 套选择段 → RuleEvalError', () => {
    // 故意喂一个非节点集：`evalDefault` 的守卫按 isNodeValue 的鸭子判定拒收。
    const val: EngineValue = { kind: 'value', text: 'x' }
    expect(() =>
      evalDefault({ kind: 'default', mode: 'class', arg: 'a', index: null }, $, val as never, loc(0, 'class.a'), 'toc'),
    ).toThrow(/不是节点集/)
  })
})

// 第 4 组断言：text / textAll / textNodes / ownText 四者差别
describe('text / textAll / textNodes / ownText 区分', () => {
  const $p = cheerio.load('<p>外<b>内</b>尾</p>')
  const p = () => $p('p')
  const get = (mode: string) =>
    evalDefault({ kind: 'default', mode, arg: null, index: null }, $p, p(), loc(0, mode), 'content')

  it('text 取全部后代文本（legado/Jsoup element.text() 口径）', () => {
    expect(get('text')).toEqual({ kind: 'value', text: '外内尾' })
  })
  it('ownText 只取直系文本节点（排除 <b> 内文本）', () => {
    expect(get('ownText')).toEqual({ kind: 'value', text: '外尾' })
  })
  it('textAll 取全部后代文本（归一为单行，与 text 只差分段）', () => {
    expect(get('textAll')).toEqual({ kind: 'value', text: '外内尾' })
  })
  it('textNodes 取全部文本节点的文本列表', () => {
    expect(get('textNodes')).toEqual({ kind: 'list', items: ['外', '内', '尾'] })
  })
  it('text 块级边界落成换行（正文按 \\n 分段；cheerio .text() 会拼成一整行）', () => {
    const $c = cheerio.load(
      '<div class="con"><h1>第2章 斗气大陆</h1><p>月如银盘，漫天繁星。</p><p>山崖之颠。</p></div>',
    )
    const v = evalDefault(
      { kind: 'default', mode: 'text', arg: null, index: null },
      $c,
      $c('.con'),
      loc(0, 'text'),
      'content',
    )
    // 现库真实形态：.con 里全是 <p> —— 直系文本为空，只有后代文本有内容
    expect(v).toEqual({ kind: 'value', text: '第2章 斗气大陆\n月如银盘，漫天繁星。\n山崖之颠。' })
  })
})

/**
 * 链首直达：cur 就是全文档 `$('*')` 时，常规选择器的逐元素 `is + find` 并集等于一次全文档选择。
 * 这条不是性能微调——逐元素子树查找在长页面上是 O(n²)，详情页一条规则就能吃掉几十毫秒；
 * 本组钉住「链首不遍历 cur，且结果与逐元素并集一致」，防止优化把自身命中语义改掉。
 */
describe('链首 default 选择段直达', () => {
  const NESTED = '<div id="w"><div class="item"><span class="item">内</span></div><div class="item">外</div></div>'
  const $n = cheerio.load(NESTED)
  const htmlOf = (v: EngineValue): string[] => (v.kind === 'nodes' ? v.nodes.toArray().map((n) => $n.html(n)) : [])

  it('class/id/tag 在链首不遍历当前全集，且与逐元素并集同结果', () => {
    for (const [mode, arg] of [
      ['class', 'item'],
      ['tag', 'div'],
      ['id', 'w'],
    ] as const) {
      let walked = false
      const cur = {
        length: 0,
        text: () => '',
        toArray: () => {
          walked = true
          return $n('*').toArray()
        },
      } as never
      const fast = evalDefault(
        { kind: 'default', mode, arg, index: null },
        $n,
        cur,
        loc(0, `${mode}.${arg}`),
        'toc',
        true,
      )
      expect(walked).toBe(false)
      const slow = evalDefault(
        { kind: 'default', mode, arg, index: null },
        $n,
        $n('*'),
        loc(0, `${mode}.${arg}`),
        'toc',
      )
      expect(htmlOf(fast)).toEqual(htmlOf(slow))
      expect(htmlOf(fast).length).toBeGreaterThan(0)
    }
  })
})

/**
 * 链首直达的**差分**钉子：规则里出现的 selector 形状逐个走一遍两条路，命中集与顺序必须
 * 逐元素相同。例外表（SET_SCOPED_PSEUDO / RELATIVE_SELECTOR）是正则写的，上面那组样品钉不住
 * 「该放行的没放行」——这里按形状铺开，误分类当场红。祖先与后代长同一个类名是最容易把
 * 顺序改岔的形状，故样品里留了一处 `.item` 套 `.item`。
 */
describe('链首直达与逐元素并集等价（按形状差分）', () => {
  const $d = cheerio.load(`<div id="wrap"><table><tbody>
      <tr class="even"><td><a href="/b/1">第一章 起点</a></td><td class="date">2024-01-01</td></tr>
      <tr class="odd"><td><a href="/b/2">第二章 转折</a><span class="tag">新</span></td><td class="date">2024-01-02</td></tr>
    </tbody></table>
    <ul class="list"><li class="item"><div class="item"><span>嵌套同类</span></div><a href="/b/3">第三章</a></li>
      <li class="item odd"><a href="/b/4">第四章</a></li></ul>
    <div id="meta"><p>作者：甲</p><p class="last">字数：10万</p></div></div>`)
  const SELECTORS = [
    '.item',
    '#meta',
    'li',
    'td',
    'a',
    'p',
    '.odd',
    '.even',
    'tr:nth-of-type(2)',
    'td:nth-of-type(1) a',
    'li.item:nth-child(odd)',
    'p:first-child',
    'span:last-child',
    'div > ul > li',
    'ul > li > a',
    'li a',
    '#wrap p',
    '.list, #meta',
    'a, span',
    'a[href^="/b/"]',
    '[class]',
    'li:not(.odd) a',
    ':not(p)',
    'div.item',
    '.item div.item',
  ]
  for (const selector of SELECTORS) {
    it(`${selector}：同集同序`, () => {
      const fast = selectStepWithSelf($d, $d('*'), selector, true)
      const slow = referenceSelect($d, $d('*'), selector)
      expect(fast).toHaveLength(slow.length)
      for (let i = 0; i < slow.length; i++) expect(fast[i]).toBe(slow[i])
    })
  }
})

/**
 * 链中段批量命中的差分钉子：同一批 selector 在「多根 + 嵌套根」的当前集上，批量路径必须与对照实现
 * 同集同序。嵌套根（祖先与后代同时出现在 cur 里）是最容易把去重/顺序改岔的形状；简单复合选择器走
 * 批量路径，其余形状必须继续落回慢路径——两条路的输出都要等于对照实现。
 */
describe('链中段批量命中与逐元素并集等价（按形状差分）', () => {
  const $d = cheerio.load(`<div id="wrap"><ul class="list">
      <li class="item"><div class="item"><span class="item">嵌套同类</span></div><a href="/b/3">第三章</a></li>
      <li class="item odd"><a class="item-link" href="/b/4">第四章</a></li>
      <li class="item"><a href="/b/5">第五章</a></li>
    </ul>
    <div id="meta"><p class="item">作者：甲</p><p class="last">字数：10万</p></div>
    <div id="Meta"><p>大小写</p></div></div>`)
  const roots = (): cheerio.Cheerio<AnyNode> => $d('#wrap, .list, .item, #meta, p')
  const SELECTORS = [
    'li',
    'a',
    'p',
    'span',
    'div',
    '.item',
    '.item.odd',
    '.item-link',
    '#meta',
    'DIV',
    'LI',
    '#Meta',
    '.ITEM',
    'div.item',
    'span.item',
    'p.item',
    'p.last',
    'a.item-link',
    'li.item',
    'div p',
    'ul > li',
    'li a',
    'a[href]',
    ':not(p)',
    '.item, p',
  ]
  for (const selector of SELECTORS) {
    it(`${selector}：同集同序`, () => {
      const fast = selectStepWithSelf($d, roots(), selector)
      const slow = referenceSelect($d, roots(), selector)
      expect(fast).toHaveLength(slow.length)
      for (let i = 0; i < slow.length; i++) expect(fast[i]).toBe(slow[i])
    })
  }

  it('类的判定是整词匹配，不是子串', () => {
    expect(selectStepWithSelf($d, $d('#wrap'), '.item')).toHaveLength(referenceSelect($d, $d('#wrap'), '.item').length)
    expect(selectStepWithSelf($d, $d('#wrap'), '.ite')).toHaveLength(0)
    expect(selectStepWithSelf($d, $d('#wrap'), '.tem')).toHaveLength(0)
  })
})

/**
 * 两条「DOM 树与 cheerio 后代语义不同」的边界：
 *   ① 外来元素（SVG / MathML）保留 camelCase，cheerio 的标签选择对它大小写都选不到——批量路径若把
 *      元素名小写化就会多命中；
 *   ② `<template>` 的内容挂在一枚 root 节点下，cheerio 的后代选择（`find` 从元素子节点起）不进它——
 *      批量路径若按 DOM 树下钻就会多命中。
 * 两条都要求批量路径与对照实现同集同序；锁的是「只换怎么找、不换找什么」。
 */
describe('链中段批量命中：外来元素名与 template 内容（与 cheerio 同集）', () => {
  const $d = cheerio.load(`<div id="wrap">
      <svg><linearGradient class="g" id="lg"></linearGradient><foreignObject class="fo"></foreignObject></svg>
      <template><p class="item" id="in-template">模板里</p></template>
      <p class="item" id="in-body">正文</p>
    </div>`)
  const roots = (): cheerio.Cheerio<AnyNode> => $d('#wrap, p, svg')
  const SELECTORS = [
    'linearGradient',
    'lineargradient',
    'linearGradient.g',
    '.g',
    '#lg',
    'foreignObject',
    'foreignobject',
    '.fo',
    '.item',
    'p.item',
    '#in-template',
    '#in-body',
    'template',
  ]
  for (const selector of SELECTORS) {
    it(`${selector}：同集同序`, () => {
      const fast = selectStepWithSelf($d, roots(), selector)
      const slow = referenceSelect($d, roots(), selector)
      expect(fast).toHaveLength(slow.length)
      for (let i = 0; i < slow.length; i++) expect(fast[i]).toBe(slow[i])
    })
  }

  it('template 内容与外来元素都不因批量路径而多出命中', () => {
    expect(selectStepWithSelf($d, $d('#wrap'), '.item').map((n) => $d(n).attr('id'))).toEqual(['in-body'])
    expect(selectStepWithSelf($d, $d('#wrap'), 'lineargradient')).toHaveLength(0)
  })

  it('根没有作用域时（`html` / 文档根）template 内容照常命中，与 `find` 同集', () => {
    // css-select 的 `hasContext`：上下文元素自身有元素父才加 `:scope`。`html` 的父是文档根、
    // `loadHtml(...).root()` 本身就是根节点——这两种姿态下 cheerio 的 `find` 会进模板内容，
    // 批量路径不能跳过 root 节点（值段后接选择段的 `requireNodes` 就是后者）。
    for (const pool of [$d('html'), $d.root()]) {
      const fast = selectStepWithSelf($d, pool, 'p.item')
      const slow = referenceSelect($d, pool, 'p.item')
      expect(fast.length).toBeGreaterThan(0)
      expect(fast).toHaveLength(slow.length)
      for (let i = 0; i < slow.length; i++) expect(fast[i]).toBe(slow[i])
    }
  })
})
