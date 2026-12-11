import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/index.js'
import { splitLiteral, isLiteralForm } from '@dsh-novel/engine/literal.js'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import { applyReplaces } from '@dsh-novel/engine/replace.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { loadHtml, nodePathOf } from '@dsh-novel/engine/dom.js'
import { pick } from '../support/fixture.js'

// 正文链路分类的引擎钉子：
// ① default 方言 `text.<串>` 选择语义（按文本选元素）
// ② 属性终端（链尾未知提取指令 = HTML 属性名）+ 取值用途
// ③ 模板字面段（URL 模板 / {{expr}} 插值 / {$.path} 内嵌）
// ④ `##` 尾 {{chapter.title}} 插值
// ⑤ 中链 jsonpath（JS 返回对象再取字段——链上有认得出的 JSON 就按 JSON 走）

const tocHtml = `<div id="wrap"><ul class="list">
  <li><a href="/b/1.html">第一章 起点</a></li>
  <li><a href="/b/2.html">第二章 转折</a></li>
</ul>
<div class="pages"><a href="/b/1.html?page=2">下一页</a></div>
<div class="card" onclick="window.open('/book/7')" data-src="/cover/7.jpg"></div>
</div>`

describe('① text.<串>：按文本选元素（legado 默认方言选择语义）', () => {
  it('text.下一页@href → 命中含该文本的元素取 href', async () => {
    const v = await evaluate('text.下一页@href', { html: tocHtml, baseUrl: 'https://x.com/b/1.html' }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '/b/1.html?page=2' })
  })
  it('text 无参数仍是取值终端（全部后代文本）', async () => {
    const v = await evaluate('class.list@tag.a@text', { html: tocHtml }, 'toc', 'value')
    expect(v).toEqual({ kind: 'list', items: ['第一章 起点', '第二章 转折'] })
  })
  it('文本不存在 → Miss（选择失败语义）', async () => {
    const v = await evaluate('text.不存在的文本@href', { html: tocHtml }, 'toc', 'value')
    expect(v.kind).toBe('miss')
  })
})

describe('① 取值终端 `html` / `all`：外层、剥 script/style、多元素在替换之后无分隔拼成单串', () => {
  it('@html 取值终端：外层、剥 script/style、多元素无分隔符单串', async () => {
    const html = '<div class="con"><script>bad()</script><p>正文</p></div>'
    expect(await evaluate('class.con@html', { html }, 'content', 'value')).toEqual({
      kind: 'value',
      text: '<div class="con"><p>正文</p></div>',
    })
    const html2 = '<div class="con"><p>甲</p></div><div class="con"><p>乙</p></div>'
    expect(await evaluate('class.con@all', { html: html2 }, 'content', 'value')).toEqual({
      kind: 'value',
      text: '<div class="con"><p>甲</p></div><div class="con"><p>乙</p></div>',
    })
  })
  // 取值用途才收成单串：列表用途保留 List（逐条目）。终端 extract 本身不分叉，分派在求值收口。
  it('list 用途保留 List（逐条目），不跟着收成单串', async () => {
    const html = '<div class="con"><p>甲</p></div><div class="con"><p>乙</p></div>'
    expect(await evaluate('class.con@html', { html }, 'content', 'list')).toEqual({
      kind: 'list',
      items: ['<div class="con"><p>甲</p></div>', '<div class="con"><p>乙</p></div>'],
    })
    expect(await evaluate('class.con@all', { html }, 'content', 'list')).toEqual({
      kind: 'list',
      items: ['<div class="con"><p>甲</p></div>', '<div class="con"><p>乙</p></div>'],
    })
  })
  // 事故钉：先 join 再替换会让跨元素 `.*` 尾把整串吃掉（两源正文整段为空）。
  it('事故钉：多元素 @html 的 `##` 尾逐条目替换，拼接发生在替换之后', async () => {
    const html = '<div class="con"><p>甲</p><p>乙 <a href="/x">链</a></p></div>'
    expect(await evaluate('class.con@tag.p@html##<p style.*|.*<a href.*', { html }, 'content', 'value')).toEqual({
      kind: 'value',
      text: '<p>甲</p>',
    })
  })
  // 无尾替换：拼接时机改了，但输出与「逐条目直接相接」完全一致（两条路径同值）。
  it('无尾替换：value 用途拼接结果 = 逐条目直接相接', async () => {
    const html = '<div class="con"><p>甲</p></div><div class="con"><p>乙</p></div>'
    const parts = ['<div class="con"><p>甲</p></div>', '<div class="con"><p>乙</p></div>']
    expect(await evaluate('class.con@html', { html }, 'content', 'value')).toEqual({
      kind: 'value',
      text: parts.join(''),
    })
    // 单元素仍走「唯一项 → value」，不经过拼接
    expect(await evaluate('class.con@html', { html: '<div class="con"><p>甲</p></div>' }, 'content', 'value')).toEqual({
      kind: 'value',
      text: '<div class="con"><p>甲</p></div>',
    })
  })
  // R72 钉子：反序前缀与多元素拼接的次序——先按索引反序列表，再逐条目拼接（拼接晚于替换的同一必要条件）。
  it('反序前缀对多元素 `@html`/`@all`：先反序再拼接', async () => {
    const html = '<div class="i"><p>A</p></div><div class="i"><p>B</p></div>'
    for (const terminal of ['all', 'html']) {
      const value = await evaluate(`-div.i@${terminal}`, { html }, 'rule', 'value')
      const text = value.kind === 'value' ? value.text : ''
      expect(text.indexOf('B'), `${terminal}：反序后 B 在前`).toBeLessThan(text.indexOf('A'))
    }
  })
  it('空态不折叠：html 剥到空（自身是 script）仍是合法空 List', async () => {
    expect(await evaluate('#s@html', { html: '<script id="s">bad()</script>' }, 'content', 'value')).toEqual({
      kind: 'list',
      items: [],
    })
  })
})

describe('② 属性终端与取值用途', () => {
  it('取值用途链尾未知词 = HTML 属性名（`onclick` 这一形态）', async () => {
    const v = await evaluate('class.card@onclick', { html: tocHtml }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: "window.open('/book/7')" })
  })
  it('属性终端空值丢弃 + 向下兜底（兜底走下一档，不折成缺席）', async () => {
    const v = await evaluate('class.card@data-src', { html: tocHtml }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: '/cover/7.jpg' })
  })
  // isAttrName 放行冒号（命名空间属性 xlink:href 等真实形态），故后代兜底不得走 CSS 属性
  // 选择器拼串——`[xlink:href]` 在 nwsapi 里必炸且炸成逃逸错误分类的裸 Error。
  it('属性终端：命名空间属性名向下兜底取到值', async () => {
    const html = '<div id="w"><p class="np"><span xlink:href="/a.svg">图</span></p></div>'
    const v = await evaluate('class.np@xlink:href', { html }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: '/a.svg' })
  })
  it('属性终端：命名空间属性名全树无该属性 → 空 List（不泄漏裸 Error）', async () => {
    const v = await evaluate('class.np@xlink:href', { html: '<p class="np">无属性</p>' }, 'search', 'value')
    expect(v).toEqual({ kind: 'list', items: [] })
  })
  it('列表用途链尾未知词仍是选择器（getElements 口径——ruleChapterList 形态）', async () => {
    const parsed = compileRulePlan('ul.list li', 'toc', 'list')
    expect(pick(pick(parsed.branches, 0).segments, 0)).toEqual({ kind: 'css', selector: 'ul.list li' })
  })
  // 词本身两义：`class.x`/`tag.li` 是选择段；**不带实参**的裸词在取值链尾没有可选语义，按属性名读。
  // 现库形态（2026-12-02）：`i svg@class`（ruleToc.isVip）此前抛「选择器无法解析：class.」。
  it('取值用途链尾裸选择词 = 属性名（`i svg@class` / `a@id`）', async () => {
    const html = '<ul><li><i><svg class="vip-icon"></svg></i><a id="c1" href="/1">第一章</a></li></ul>'
    expect(await evaluate('i svg@class', { html }, 'toc', 'value')).toEqual({ kind: 'value', text: 'vip-icon' })
    expect(await evaluate('tag.a@id', { html }, 'toc', 'value')).toEqual({ kind: 'value', text: 'c1' })
    expect(pick(pick(compileRulePlan('i svg@class', 'toc', 'value').branches, 0).segments, 1)).toEqual({
      kind: 'default',
      mode: 'attr',
      arg: 'class',
      index: null,
    })
  })
  it('紧邻尾随 js 段的裸选择词同样按属性读（`#pb_next@class` 后接 `@js:` 的真源形态）', async () => {
    const html = '<div id="pb_next" class="pb_next">下一章</div>'
    const v = await evaluate('#pb_next@class\n@js:result + "!"', { html }, 'content', 'value')
    expect(v).toEqual({ kind: 'value', text: 'pb_next!' })
    expect(
      pick(pick(compileRulePlan('#pb_next@class\n@js:result', 'content', 'value').branches, 0).segments, 1),
    ).toEqual({
      kind: 'default',
      mode: 'attr',
      arg: 'class',
      index: null,
    })
  })
  it('裸选择词只在取值链尾改读属性：中间段/列表用途不受影响', async () => {
    // 中间段带实参才是选择段；不带实参又不在链尾的形态无意义，保持原判（选择段 → 隐含空实参）
    expect(pick(pick(compileRulePlan('tag.a', 'toc', 'value').branches, 0).segments, 0)).toEqual({
      kind: 'default',
      mode: 'tag',
      arg: 'a',
      index: null,
    })
    expect(pick(pick(compileRulePlan('class.list@children', 'search', 'list').branches, 0).segments, 1)).toEqual({
      kind: 'default',
      mode: 'children',
      arg: null,
      index: null,
    })
  })
  it('词.词形态（nonsense.x）按兜底口径定性为 css 段；含非法字符的段仍解析期抛', () => {
    expect(pick(pick(compileRulePlan('nonsense.x', 'toc', 'value').branches, 0).segments, 0)).toMatchObject({
      kind: 'css',
      selector: 'nonsense.x',
    })
    try {
      compileRulePlan('nonsense$.x', 'toc', 'value')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(UnsupportedRuleError)
    }
  })
})

describe('③ 模板字面段', () => {
  it('isLiteralForm 判据：{{}} / http(s):// / {$.path}', () => {
    expect(isLiteralForm('http://api.wzyjxf.com/novel/{{$.novelId}}?isSearch=1')).toBe(true)
    expect(isLiteralForm('{{baseUrl}}catalog/')).toBe(true)
    expect(isLiteralForm('https://b.midukanshu.com/c/{$.bookId}_{$.chapterId}.txt')).toBe(true)
    expect(isLiteralForm('class.read-content@html')).toBe(false)
  })
  it('splitLiteral：js / rule / jsonpath / text / @get 混排 + 平衡括号', () => {
    expect(splitLiteral('https://x.com/novel/{{$.novelId}}?isSearch=1')).toEqual([
      { kind: 'text', text: 'https://x.com/novel/' },
      { kind: 'rule', text: '$.novelId' },
      { kind: 'text', text: '?isSearch=1' },
    ])
    // 平衡括号：JS 里带 { } 不截断
    const parts = splitLiteral('{{page*2}}p/{{(function(){return 1})()}}')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toEqual({ kind: 'js', text: 'page*2' })
    expect(parts[2]).toEqual({ kind: 'js', text: '(function(){return 1})()' })
    // 单括号 JSONPath 内嵌（现库真形态）
    expect(splitLiteral('https://b.com/{$.bookId}.txt')).toEqual([
      { kind: 'text', text: 'https://b.com/' },
      { kind: 'jsonpath', text: '$.bookId' },
      { kind: 'text', text: '.txt' },
    ])
  })
  it('evaluate：URL 模板 + JSONPath 插值（条目 JSON 上下文）', async () => {
    const item = JSON.stringify({ novelId: 421, title: '诡秘' })
    const v = await evaluate(
      'http://api.x.com/novel/{{$.novelId}}?isSearch=1',
      { html: item, baseUrl: 'https://x.com/' },
      'search',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: 'http://api.x.com/novel/421?isSearch=1' })
  })
  // 取值规约：Miss 与空值是两种值，绝不折叠。插值成空串会产出**语法合法的残 URL**
  // （`http://api.x.com/novel/?isSearch=1`），拿它去请求比报错更坏——可能命中另一本书。
  it('字面段插值命中 Miss → 整段 Miss（不把 Miss 洗成残 URL）', async () => {
    const v = await evaluate(
      'http://api.x.com/novel/{{$.novelId}}?isSearch=1',
      { html: JSON.stringify({ other: 1 }), baseUrl: 'https://x.com/' },
      'search',
      'value',
    )
    expect(v.kind).toBe('miss')
  })
  it('evaluate：{{baseUrl}} 与 {{result}}（链值引用）与 {{page-1}}', async () => {
    const v1 = await evaluate('{{baseUrl}}catalog/', { html: '', baseUrl: 'https://x.com/book/7' }, 'detail', 'value')
    expect(v1).toEqual({ kind: 'value', text: 'https://x.com/book/7catalog/' })
    const v2 = await evaluate(
      '$.id<js>1100000000+parseInt(result)</js>https://q.com/intro?bookid={{result}}',
      { html: JSON.stringify({ id: 5 }), baseUrl: 'https://x.com/' },
      'search',
      'value',
    )
    expect(v2).toEqual({ kind: 'value', text: 'https://q.com/intro?bookid=1100000005' })
    const v3 = await evaluate('https://x.com/list/{{page-1}}', { html: '' }, 'search', 'value')
    expect(v3).toEqual({ kind: 'value', text: 'https://x.com/list/0' }) // page 缺省 1
  })
  it('evaluate：链中模板段替换链值（$.path 后接 URL 模板的现库形态）', async () => {
    const item = JSON.stringify({ source_id: '9527' })
    const v = await evaluate(
      '$.source_id@js:"https://www.duokan.com/hs/v0/android/fiction/book/"+result',
      { html: item, baseUrl: 'https://x.com/' },
      'search',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: 'https://www.duokan.com/hs/v0/android/fiction/book/9527' })
  })
})

describe('④ ## 替换尾 {{chapter.title}} 插值', () => {
  it('净化 pattern 里的点路径按 bindings 插值（章标题行剔除形态）', async () => {
    const html = '<div id="c"><p>第3章 坏了</p><p>正文一</p><p>请记住本书首发域名</p></div>'
    const v = await evaluate(
      '#c@p@text##第3章 坏了|请记住.*|{{chapter.title}}##',
      { html, chapter: { title: '第3章 坏了' } },
      'content',
      'value',
    )
    // 替换结果为空串的项保留（替换净化不删条目——钉死口径）
    expect(v).toEqual({ kind: 'list', items: ['', '正文一', ''] })
  })
  it('bindings 查不到的 {{}} 保持字面（不猜不炸）', () => {
    const v = applyReplaces(
      { kind: 'value', text: '甲\n{{unknown.path}}' },
      [{ pattern: '{{unknown.path}}', flags: '', replacement: '' }],
      false,
      undefined,
      {
        baseUrl: 'https://x.com',
      },
    )
    expect(v).toEqual({ kind: 'value', text: '甲\n' })
  })
})

describe('⑤ 中链 jsonpath（JS 返回对象再取字段）', () => {
  it('list 上游逐项求值 + js 产出 JSON 后取字段', async () => {
    const page = JSON.stringify({ rows: [{ t: '甲' }, { t: '乙' }] })
    const v = await evaluate('$.rows[*]@$.t', { html: page }, 'toc', 'list')
    expect(v).toEqual({ kind: 'list', items: ['甲', '乙'] })
    // js 段产出 JSON 文本 → 中链 jsonpath 按 JSON 求值（链上有认得出的 JSON 就按 JSON 走）
    const v2 = await evaluate('<js>JSON.stringify({a:{b:7}})</js>$.a.b', { html: '' }, 'search', 'value')
    expect(v2).toEqual({ kind: 'value', text: '7' })
  })
})

describe('⑥ 二轮补齐（元素包装 / AllInOne 行内标志 / 方括号索引 / cache 垫片）', () => {
  it('result 元素包装：@js 首段对 html 上下文 result.select().attr()', async () => {
    const item = '<div class="card"><a href="/book/7" title="诡秘">诡秘</a></div>'
    const v = await evaluate(
      '@js:result.select("a").first().attr("href")',
      { html: item, baseUrl: 'https://x.com/' },
      'search',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: '/book/7' })
  })
  it('java.getElements 产物经 js 序列化后条目仍按 JSON 可取字段', async () => {
    const page = JSON.stringify({ data: { list: [{ chapterName: '第一章' }, { chapterName: '第二章' }] } })
    const v = await evaluate(
      '<js>java.getElements("$.data.list[*]")</js>$.chapterName',
      { html: page, baseUrl: 'https://x.com/' },
      'toc',
      'list',
    )
    expect(v).toEqual({ kind: 'list', items: ['第一章', '第二章'] })
  })
  it('AllInOne 行内标志 (?s) 剥离 → dotAll（toc 规则里带 `(?s)` 行内标志）', async () => {
    const page = 'a\nhref="/c/1.html">第一章'
    const v = await evaluate(':(?s)a\\nhref="([^"]*)"', { html: page }, 'toc')
    expect(v.kind).toBe('matches')
    expect((v as { rows: string[][] }).rows).toEqual([['a\nhref="/c/1.html"', '/c/1.html']])
  })
  it('方括号索引：[-1:0] 整表倒序；[n] 取位；[!n] 排除', async () => {
    const html = '<ul><li>一</li><li>二</li><li>三</li></ul>'
    expect(await evaluate('li[-1:0]@text', { html }, 'toc', 'list')).toEqual({
      kind: 'list',
      items: ['三', '二', '一'],
    })
    expect(await evaluate('li[1]@text', { html }, 'toc', 'value')).toEqual({ kind: 'value', text: '二' })
    expect(await evaluate('li[!0]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['二', '三'] })
  })
  it('li[!1:3] 区间排除：求值按闭区间过滤（! 是过滤，不是定位失败）', async () => {
    const html = '<ul><li>一</li><li>二</li><li>三</li><li>四</li><li>五</li></ul>'
    expect(await evaluate('li[!1:3]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['一', '五'] })
    expect(await evaluate('li[!-2:-1]@text', { html }, 'toc', 'list')).toEqual({
      kind: 'list',
      items: ['一', '二', '三'],
    })
    // 全部被排除 → Miss（选择失败语义），不折成空 List
    expect((await evaluate('li[!0:4]@text', { html }, 'toc', 'list')).kind).toBe('miss')
  })
  it('li[!0:4:2] 区间排除带显式 step：排除位置 0/2/4，保留位置 [1,3]', async () => {
    const html = '<ul><li>一</li><li>二</li><li>三</li><li>四</li><li>五</li></ul>'
    // parse 形状：区间条目连 step 一起收进 ExcludeSpec
    expect(compileRulePlan('li[!0:4:2]', 'rule', 'list').branches[0]?.segments[0]).toMatchObject({
      kind: 'css',
      selector: 'li',
      exclude: [{ kind: 'range', from: 0, to: 4, step: 2 }],
    })
    // 求值/排除：step 2 只命中位置 0/2/4，保留位置 [1,3]（`!` 是过滤，不是定位失败）
    expect(await evaluate('li[!0:4:2]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['二', '四'] })
  })
  it('li[!1:3:-1] 显式负 step：现行为排除空集（什么都不排除，已知近似）', async () => {
    const html = '<ul><li>一</li><li>二</li><li>三</li><li>四</li><li>五</li></ul>'
    // 已知近似，未与上游逐例对拍：`rangePositions` 仅按 start>end 自动取负方向，显式负 step 在
    // from<to 时第一步就越界 → 排除位置集为空，结果保持全集。
    expect(await evaluate('li[!1:3:-1]@text', { html }, 'toc', 'list')).toEqual({
      kind: 'list',
      items: ['一', '二', '三', '四', '五'],
    })
  })
  it('方括号多条目：并集按**写入序**、部分越界只留合法项、全越界 → Miss；[!0,2] 多值排除', async () => {
    // 条目收进 Set（越界的静默丢弃），取位时按**插入序**遍历，
    // 所以 `[3,1]` 出的是「第4个、第2个」，不是文档序。改这里注意别 sort 成文档序：
    // 写序影响结果才叫保真。
    const html = '<ul><li>一</li><li>二</li><li>三</li><li>四</li></ul>'
    expect(await evaluate('li[2,3]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['三', '四'] })
    expect(await evaluate('li[3,1]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['四', '二'] })
    expect(await evaluate('li[1,9]@text', { html }, 'toc', 'value')).toEqual({ kind: 'value', text: '二' }) // 只剩合法的一项（单子项结果的形状同 `li[1]`）
    expect((await evaluate('li[7,9]@text', { html }, 'toc', 'list')).kind).toBe('miss')
    expect(await evaluate('li[!0,2]@text', { html }, 'toc', 'list')).toEqual({ kind: 'list', items: ['二', '四'] })
    // 现库形态（ruleContent.content）：选择段多条目 + 下一段继续选
    expect(await evaluate('li[0,2]@text', { html }, 'content', 'value')).toEqual({ kind: 'list', items: ['一', '三'] })
  })

  it('cache 垫片：搜索面 put、目录面 get（同一份表按源隔离，跨面读写）', async () => {
    const { runScript, createSourceSession } = await import('@dsh-novel/engine/js-sandbox.js')
    const session = createSourceSession()
    const loc = { segmentIndex: 0, segmentRaw: 'x' }
    await runScript({ code: 'cache.put("k","V1"); "ok"', loc, facet: 'search', source: 'https://x.com', session })
    const v = await runScript({ code: 'cache.get("k") || "(空)"', loc, facet: 'toc', source: 'https://x.com', session })
    expect(v.value).toEqual({ kind: 'value', text: 'V1' })
    // 隔离：另一源读不到
    const v2 = await runScript({
      code: 'cache.get("k") || "(空)"',
      loc,
      facet: 'toc',
      source: 'https://y.com',
      session,
    })
    expect(v2.value).toEqual({ kind: 'value', text: '(空)' })
  })
})

describe('XPath 裸 @ 终端整链（现库 ruleContent 已有这一形态，读数见矩阵 a-xpath-bare-at-terminal）', () => {
  const HTML =
    '<div id="pager"><div class="tips">本章完，点击下一页</div><div class="bar"><div class="row"><div class="cell"><a href="/p/2">下一页</a></div></div></div></div>'
  it('`//a[text()="下一页"]/../../../preceding-sibling::div[1]@html` → 取到前序 div 的 html', async () => {
    const v = await evaluate(
      '//a[text()="下一页"]/../../../preceding-sibling::div[1]@html',
      { html: HTML },
      'content',
      'value',
    )
    expect(v.kind === 'value' && v.text.includes('本章完')).toBe(true)
  })
})

describe('`{{@@规则}}`：花括号区内的 @ 不是段界（现库 intro 有此形态，读数见矩阵 a-brace-region-atomic）', () => {
  const HTML =
    '<html><head><meta property="og:description" content="少年林动，一夜蜕变"></head><body><p class="sum">正文摘要</p></body></html>'
  it('整段字面 + 区内规则递归求值（@ 切分之前先做整段字面化）', async () => {
    const v = await evaluate('&nbsp;{{@@[property$=description]@content}}', { html: HTML }, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: '&nbsp;少年林动，一夜蜕变' })
  })
  it('多个 `{{@@…}}` 与字面文本混排（现库 intro 的混排形态）', async () => {
    const v = await evaluate('📜 {{@@p.sum@text}} · {{@@p.sum@html}}', { html: HTML }, 'detail', 'value')
    expect(v.kind === 'value' && v.text.startsWith('📜 正文摘要')).toBe(true)
  })
  it('模板段带 ## 替换尾 → 先展开后替换，不从页面另取根（「整段翻转为 Regex」那一档）', async () => {
    const v = await evaluate('{{@@[property$=description]@content}}##少年##青年', { html: HTML }, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: '青年林动，一夜蜕变' })
  })
  it('`@get:` 段带 ## 替换尾 → 同口径（变量值直接进替换，不回头取值）', async () => {
    const v = await evaluate('@put:{t:"p.sum@text"}@get:t##正文##简介', { html: HTML }, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: '简介摘要' })
  })
})

describe('JSON 条目上的裸词终端（现库 ruleChapterUrl: url / href 形态，读数见矩阵 a-json-context-terminal）', () => {
  // 按内容类型分派：条目是 JSON 时整条规则按 JSON 解析，
  // 所以裸词 `url` 在 JSON 条目上是**属性读**。改这里注意：JSON 条目上没有同名 DOM 属性，
  // 退回 DOM 查找则恒 0 命中 → 逐章回退目录页 → 「未取到任何章节地址」RuleEvalError。
  const ITEM = '{"url":"/c/123.html","href":"/c/124.html","name":"第十二章","id":7}'
  it('取值用途 + 链尾裸词 → 读 JSON 属性', async () => {
    const v = await evaluate('url', { html: ITEM }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '/c/123.html' })
  })
  it('href 终端同理（JSON 条目上是属性，不是 HTML 的 href 属性）', async () => {
    const v = await evaluate('href', { html: ITEM }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '/c/124.html' })
  })
  it('裸词 `id` 在 JSON 条目上按属性读（整条规则走 JSONPath）', async () => {
    const v = await evaluate('id', { html: ITEM }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '7' })
  })
  it('HTML 条目不受影响：裸词仍是属性终端（img@_src 形态，DOM 上有值）', async () => {
    const v = await evaluate('img@_src', { html: '<img _src="/lazy/1.jpg">' }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: '/lazy/1.jpg' })
  })
  it('HTML 条目上的 href 仍读 href 属性（不被 JSON 分支抢走）', async () => {
    const v = await evaluate('href', { html: '<a href="/r/9.html">读</a>' }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: '/r/9.html' })
  })
  it('取不到的属性仍如实 Miss（不静默成空串）', async () => {
    const v = await evaluate('nosuch', { html: ITEM }, 'toc', 'value')
    expect(v.kind).toBe('miss')
  })
})

describe('属性取值的去重（属性型终端按 contains 去重；漏去重会把 URL 拼成重复路径）', () => {
  // 现库形态：ruleBookList=class.block + ruleBookUrl=tag.a@href，条目里 4 个 <a> 同一个 href；
  // 我们收 4 份 → firstValue 以 \n 拼接 → new URL() 吃掉换行 → `/article/…/article/…`（书 URL 被复制）。
  const ITEM =
    '<div class="block"><div class="bi"><a href="/article/detail/id/6534.html"><img src="/t.png"></a></div>' +
    '<a href="/article/detail/id/6534.html">书名</a><a href="/article/detail/id/6534.html">作者</a></div>'
  it('href：同一值的多个元素只出一份', async () => {
    const v = await evaluate('tag.a@href', { html: ITEM }, 'search', 'value')
    expect(v).toEqual({ kind: 'list', items: ['/article/detail/id/6534.html'] })
  })
  it('text 不去重（文本口径没有 contains 判据；空文本条目按空值丢弃）', async () => {
    const v = await evaluate('tag.a@text', { html: ITEM }, 'toc', 'list')
    expect(v.kind === 'list' && v.items.length).toBe(2)
  })
  it('text 重复值照收（钉住「只有属性型终端去重」的边界）', async () => {
    const v = await evaluate('tag.a@text', { html: '<div><a>甲</a><a>甲</a></div>' }, 'toc', 'list')
    expect(v).toEqual({ kind: 'list', items: ['甲', '甲'] })
  })
})

describe('js 块的 ## 尾（js 文本同样切 ##；现库 lastChapter 形态）', () => {
  const HTML = '<p class="t">最新章 第1章 【求更】</p>'
  it('首段为空 + ## 尾：不求值，净化作用在链值上', async () => {
    const v = await evaluate('class.t@text\n<js>##[\\(（【].*?[】）\\)]</js>', { html: HTML }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '最新章 第1章 ' })
  })
  it('代码 + ## 尾：先求值再替换（##p##r 形态）', async () => {
    const v = await evaluate('class.t@text\n<js>String(result) + "AB"##AB##CD</js>', { html: HTML }, 'toc', 'value')
    expect(v).toEqual({ kind: 'value', text: '最新章 第1章 【求更】CD' })
  })
  // 替换走 replace.applyReplaces（与规则级 `##` 同一个家）——下面四条钉的是「不另写一份」会走偏的地方：
  // 「切出多于三段」时回的是**首个匹配段**、无匹配给空串，
  // 不是「原文里改第一处」；而 miss 与「取到空」绝不折叠。
  it('三段尾 = 只回首个匹配段；无匹配给空串（首匹配口径）', async () => {
    const src = { html: '<p class="t">xAyA z</p>' }
    expect(await evaluate('class.t@text\n<js>result##A##B##</js>', src, 'rule', 'value')).toEqual({
      kind: 'value',
      text: 'B',
    })
    expect(await evaluate('class.t@text\n<js>result##Q##B##</js>', src, 'rule', 'value')).toEqual({
      kind: 'value',
      text: '',
    })
    // 与规则级 `###`（同一判据的另一写法）逐字同值——不许两条路给出两个答案
    expect(await evaluate('class.t@text##A##B###', src, 'rule', 'value')).toEqual({ kind: 'value', text: 'B' })
  })
  it('尾不折叠 Miss、不压平 List（取值规约）', async () => {
    // 上游取位失败时净化尾作用在 miss 上仍是 miss——折成空串就把「没取到」写成「取到空」
    expect(
      await evaluate('class.none@text\n<js>##[x]</js>', { html: '<p class="t">甲</p>' }, 'rule', 'value'),
    ).toMatchObject({ kind: 'miss' })
    // 上游是 List 时逐项替换（对 List 逐元素替换），不 join 成一条
    expect(await evaluate('tag.p@text\n<js>result##A##B</js>', { html: '<p>aA</p><p>bA</p>' }, 'toc', 'list')).toEqual({
      kind: 'list',
      items: ['aB', 'bB'],
    })
  })
  // `##` 在 js 代码里是**数据**（字符串/模板/正则/注释内容），只有词法顶层的 `##` 才是替换尾：
  // 源脚本把子规则作为字符串交给宿主（`java.getString("@css:p@text##甲##")`）时，按裸 `##` 切会从
  // 字符串中间截断代码（表现是 Invalid token，或更坏的半截求值）。
  it('js 代码里的 ## 不是替换尾：引号串 / 模板 / 正则 / 注释四类区都跳过', async () => {
    const src = { html: '<p class="t">最新章 第1章</p>' }
    expect(await evaluate('<js>return java.getString("@css:p@text##最新章##")</js>', src, 'toc', 'value')).toEqual({
      kind: 'value',
      text: ' 第1章',
    })
    expect(await evaluate('<js>return `a##${1 + 1}`</js>', src, 'toc', 'value')).toEqual({
      kind: 'value',
      text: 'a##2',
    })
    expect(await evaluate('<js>return "x##y".replace(/##/g, "/")</js>', src, 'toc', 'value')).toEqual({
      kind: 'value',
      text: 'x/y',
    })
    expect(
      await evaluate('<js>// 注释里的 ## 不算\n/* 块注释 ## 也不算 */ return "ok"</js>', src, 'toc', 'value'),
    ).toEqual({ kind: 'value', text: 'ok' })
  })
  it('词法顶层的 ## 仍照旧切（引号串闭合后的替换尾不丢）', async () => {
    const src = { html: '<p class="t">最新章 第1章</p>' }
    expect(await evaluate('class.t@text\n<js>String(result) + "AB"##AB##CD</js>', src, 'toc', 'value')).toEqual({
      kind: 'value',
      text: '最新章 第1章CD',
    })
    // 模板串结束后紧跟的 ## 也是顶层：模板只保护自己区内的 ##
    expect(await evaluate('class.t@text\n<js>`${String(result)}##X`##X##Y</js>', src, 'toc', 'value')).toEqual({
      kind: 'value',
      text: '最新章 第1章##Y',
    })
  })
  it('尾正则非法 → RuleEvalError 带段定位（不抛裸 SyntaxError）', async () => {
    await expect(
      evaluate('class.t@text\n<js>result##[##B</js>', { html: '<p class="t">xAyA z</p>' }, 'rule', 'value'),
    ).rejects.toThrow(/## 替换正则非法/)
  })
})

describe('@webjs 规则段', () => {
  it('走 ctx.evalWebJs（真浏览器接线），返回字符串', async () => {
    const seen: Array<[string, string | undefined]> = []
    const v = await evaluate(
      '@webjs:return document.title',
      {
        baseUrl: 'https://a.test/x',
        evalWebJs: async (code, base) => {
          seen.push([code, base])
          return 'T'
        },
      },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: 'T' })
    expect(seen).toEqual([['return document.title', 'https://a.test/x']])
  })

  it('未接 evalWebJs → 点名（不静默退回普通请求）', async () => {
    await expect(evaluate('@webjs:return 1', {}, 'search')).rejects.toThrow(/@webjs 需要真浏览器 WebView/)
  })
})

describe('runtime JSON mode', () => {
  it('evaluates a bare JSON list path on JSON content', async () => {
    const v = await evaluate('data[*]', { json: { data: [{ name: 'A' }, { name: 'B' }] } }, 'search')
    expect(v.kind).toBe('list')
    if (v.kind === 'list') {
      expect(v.items).toHaveLength(2)
      expect(v.items[0]).toContain('A')
    }
  })

  it('evaluates a bare property terminal on JSON content', async () => {
    const v = await evaluate('name', { json: { name: 'A' } }, 'search', 'value')
    expect(v).toEqual({ kind: 'value', text: 'A' })
  })

  it('keeps @css: explicit even when the context is JSON', async () => {
    const v = await evaluate('@css:.item@text', { json: { data: [] }, html: '<div class="item">X</div>' }, 'search')
    expect(v).toEqual({ kind: 'value', text: 'X' })
  })

  it('keeps explicit segment prefixes even when the context is JSON', async () => {
    const ctx = { json: { a: 1 }, html: '<div class="item">X</div>' }
    expect(await evaluate('@json:$.a', ctx, 'search')).toEqual({ kind: 'value', text: '1' })
    expect(await evaluate('json:$.a', ctx, 'search')).toEqual({ kind: 'value', text: '1' })
    expect(await evaluate('js:1+1', ctx, 'search')).toEqual({ kind: 'value', text: '2' })
    expect(await evaluate('css:.item@text', ctx, 'search')).toEqual({ kind: 'value', text: 'X' })
  })

  it('keeps HTML selectors on HTML content', async () => {
    const v = await evaluate('class.item@text', { html: '<div class="item">X</div>' }, 'search')
    expect(v).toEqual({ kind: 'value', text: 'X' })
  })

  it('sub-evaluation clears the outer JSON context when the fragment is HTML', async () => {
    const v = await evaluate(
      '@js:java.getString("div.item")',
      {
        html: '<div class="item">X</div>',
        json: { data: [] },
      },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: 'X' })
  })

  it('sub-evaluation 的显式前缀无取值尾时仍读出元素内容，而不是 outerHTML', async () => {
    const v = await evaluate(
      '@js:java.getString("@css:div.item")',
      {
        html: '<div class="item">X</div>',
        json: { data: [] },
      },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: 'X' })
  })
})

describe('表格作用域的条目片段（裸 <tr> / <td> / <tbody>）', () => {
  // 条目在求值时是脱离文档的 outerHTML 片段。表格作用域标签（tr/td/th/…）在 body 上下文里会被解析器
  // 直接丢掉（parse5 的 foster 行为），于是 `td@text` 这类字段规则恒空命中——发现面整页 0 本、搜索面
  // 作者列静默为空。判据：片段按它天然所在的表格上下文解析，且包装节点不进入选择集。
  const ROW = '<tr><td><a href="/b/1">甲</a></td><td>乙</td><td>丙</td></tr>'

  it('裸 <tr> 条目片段里的 td 可被选中（不再是空命中）', async () => {
    const v = await evaluate('td@text', { html: ROW }, 'search')
    expect(v).toEqual({ kind: 'list', items: ['甲', '乙', '丙'] })
  })

  it('裸 <td> 条目片段同样按表格作用域解析', async () => {
    const v = await evaluate('tag.a@text', { html: '<td><a href="/b/1">甲</a></td>' }, 'search')
    expect(v).toEqual({ kind: 'value', text: '甲' })
  })

  it('裸 <tbody> 条目片段里的 tr 可被选中', async () => {
    const v = await evaluate('tr@tag.td@text', { html: '<tbody><tr><td>甲</td></tr></tbody>' }, 'toc')
    expect(v).toEqual({ kind: 'value', text: '甲' })
  })

  it('包装节点不进选择集：tbody / table 不会在裸 <tr> 片段上出伪命中', async () => {
    expect((await evaluate('tbody@tag.tr@text', { html: ROW }, 'search')).kind).toBe('miss')
    expect((await evaluate('table@text', { html: ROW }, 'search')).kind).toBe('miss')
  })

  it('真表格页面的结构不受影响（table 仍是 table，td 照常选）', async () => {
    const page = '<table class="mytable"><tbody><tr><td>甲</td></tr></tbody></table>'
    expect(await evaluate('class.mytable@tag.tbody@tag.tr@tag.td@text', { html: page }, 'search')).toEqual({
      kind: 'value',
      text: '甲',
    })
  })
})

describe('活节点上下文（条目在原文档里的位置）', () => {
  // 条目在求值时是脱离文档的片段，父与兄弟只能回原文档找：`live` = 那一页原文 + 节点路径。
  const doc =
    '<html><body><div class="row"><div class="cov"><img src="/c/1.jpg"></div>' +
    '<div class="info"><a href="/b/1">书名</a></div></div></body></html>'
  const listHtml = '<div class="info"><a href="/b/1">书名</a></div>'

  it('parent() / elementSiblingIndex() / children() 能回原文档取到兄弟封面', async () => {
    const $ = loadHtml(doc)
    const node = $('div.info').get(0)
    if (node === undefined) throw new Error('夹具应有 .info')
    const rule =
      '@js:(function(){var p=result.parent();var i=result.elementSiblingIndex();' +
      'var img=p.children().get(i-1).select("img").first();return String(img.attr("src"))})()'
    const v = await evaluate(
      rule,
      {
        html: listHtml,
        baseUrl: 'https://a.com',
        live: { docHtml: doc, path: nodePathOf(node) },
      },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: '/c/1.jpg' })
  })

  it('closest() 与 select 共用选择器入口：jsoup 文本伪类可匹配祖先', async () => {
    const $ = loadHtml(doc)
    const node = $('a').get(0)
    if (node === undefined) throw new Error('夹具应有 a')
    const v = await evaluate(
      '@js:String(result.closest("div:matches(^书名$)").attr("class"))',
      {
        html: '<a href="/b/1">书名</a>',
        baseUrl: 'https://a.com',
        live: { docHtml: doc, path: nodePathOf(node) },
      },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: 'info' })
  })

  it('没有活节点定位时导航如实抛错，不返回空（静默空集会被当成「页面上没有」）', async () => {
    await expect(
      evaluate('@js:result.parent()', { html: listHtml, baseUrl: 'https://a.com' }, 'search'),
    ).rejects.toThrow(/活节点上下文/)
  })
})

describe('AllInOne 用法门控：value 用途的前导伪类按隐式 CSS 读（ADR-0149）', () => {
  it('value 前导伪类 :contains 取 href（现库 ruleContent.nextContentUrl 形态）', async () => {
    const html = '<a href="/book/2.html">下一页</a>'
    // html/body 也含该文本、被 `:contains` 命中，但取 href 时包装节点不兜底、只有 <a> 出值；
    // applied.length !== 1 故不走单值捷径——List 一项，与现库「串化后即单串」的读法一致。
    expect(
      await evaluate(':contains(下一页)@href', { html, baseUrl: 'https://x.com/b/1.html' }, 'content', 'value'),
    ).toEqual({
      kind: 'list',
      items: ['/book/2.html'],
    })
  })
  it('value 前导伪类认不出（`:nonsense(…)`）→ 求值层如实报错，不静默空', async () => {
    await expect(evaluate(':nonsense(1)@text', { html: '<div>x</div>' }, 'content', 'value')).rejects.toThrow(
      /选择器无法解析/,
    )
  })
  it('真现状串端到端：`:contains(下一页)@href##(^.*_\\d+.*$|^)##$1###`（`##…###` 尾 + onlyOne）', async () => {
    // 现库 ruleContent.nextContentUrl 的可用形态（2026-12-05 解析面普查里唯一的 value `:` 规则）：
    // 前导伪类取 href（List 一项）→ `###` onlyOne 先截首个匹配、再在其内替换。页面 URL 含 `_<数字>`
    // 时第一支整串命中、`$1` 原样还原，故期望是原 href；期望取自实现现量，不改断言口径迁就实现。
    const rule = ':contains(下一页)@href##(^.*_\\d+.*$|^)##$1###'
    const html = '<a href="/book/2_1.html">下一页</a>'
    expect(await evaluate(rule, { html, baseUrl: 'https://x.com/b/1.html' }, 'content', 'value')).toEqual({
      kind: 'list',
      items: ['/book/2_1.html'],
    })
  })

  it('尾随 @put 之后仍按最后非 put 段识别 @html 整组拼接，且片级尾先替换再入 js', async () => {
    const html = '<div class="a"><p>甲</p></div><div class="a"><p>乙</p></div><div class="b">META</div>'
    const vars: Record<string, string> = {}
    const out = await evaluate('div.a@html@put:{k:p@text}', { html, vars }, 'content', 'value')
    expect(out).toEqual({ kind: 'value', text: '<div class="a"><p>甲</p></div><div class="a"><p>乙</p></div>' })
    // @put 的值以当前链值为基（这里是 div.a 的 outerHTML），页面级选择器不可见；List 值按行以 \n 拼合。
    expect(vars.k).toBe('甲\n乙')

    const subOut = await evaluate(
      "div.a@text##甲##丙<js>result + '!'</js>",
      { html: '<div class="a">甲乙</div>' },
      'content',
      'value',
    )
    expect(subOut).toEqual({ kind: 'value', text: '丙乙!' })
  })
})
