/**
 * **文本伪类：`:contains(…)` 忽略大小写、`:containsOwn(…)` 只看元素自己的文本。**
 * 这两条形状登记在矩阵 `a-css-jsoup-text-pseudos`：
 * - `:contains` 不分大小写（cheerio 原生分大小写，这里放宽为不分）——这条有真实需求方
 *   （现量重算走 `DSH_PARSE_CENSUS=1`）；
 * - `:containsOwn` cheerio 根本不认识（如实 RuleEvalError），本仓与 `:contains` 同一条截流点实现：只比元素直接文本节点。
 *
 * 同族的正则形态 `:matches(…)` / `:matchesOwn(…)` 在文件末尾单独一组：文本按**正则**比（部分匹配），
 * 后者只看自身直接文本；同一处截流、同一档错误。
 *
 * 放宽的代价：同一选择器可能多命中、取位（`.0`）随之变——所以「改选择语义要连带重跑引擎全测 +
 * 一轮真链路审计」（README 那条门的口径）。
 */
import { describe, expect, it } from 'vitest'
import { isTag } from 'domhandler'
import { evaluate } from '@dsh-novel/engine/evaluate.js'
import { evalCss } from '@dsh-novel/engine/css.js'
import { RuleEvalError } from '@dsh-novel/engine/errors.js'
import { elemHostOp } from '@dsh-novel/engine/host-surface-elem.js'
import { loadHtml } from '@dsh-novel/engine/dom.js'
import { valueTextOf } from './value.js'

const HTML =
  '<div class="wrap"><ul>' +
  '<li>第一章 Abc</li><li>第二章 xyz</li><li>第三章</li>' +
  '</ul><span class="tag">标题 <b>藏在子节点</b></span></div>'

const hitTags = async (rule: string, html = HTML): Promise<string[]> => {
  const v = await evaluate(rule, { html }, 'toc')
  return v.kind === 'nodes' ? v.nodes.toArray().map((e) => (isTag(e) ? e.tagName : '')) : []
}

const hitCount = async (rule: string, html = HTML): Promise<number> => {
  const v = await evaluate(rule, { html }, 'toc')
  return v.kind === 'nodes' ? v.nodes.length : -1
}

describe('文本伪类（:contains 不敏感 / :containsOwn 只看自身文本）', () => {
  it(':contains 忽略大小写——同一个词的大写与小写命中同一批元素', async () => {
    expect(await hitCount('.wrap li:contains(Abc)')).toBe(1)
    // 这一条钉住「大小写放宽」确实在生效：没有放宽时这行会零命中 → Miss
    expect(await hitCount('.wrap li:contains(abc)')).toBe(1)
  })

  it(':contains 的引号形态与无引号形态同解', async () => {
    expect(await hitCount('.wrap li:contains("abc")')).toBe(1)
  })

  it(':containsOwn 只看元素自己的文本，子节点里的字不算', async () => {
    // 「藏在子节点」在 <b> 里：查 .tag 的 containsOwn 不该命中，查 b 才命中
    expect(await hitCount('.tag:containsOwn(藏在子节点)')).toBe(-1) // -1 = 非 nodes（Miss）
    expect(await hitCount('.tag b:containsOwn(藏在子节点)')).toBe(1)
    // 自身直接文本才作数
    expect(await hitCount('.tag:containsOwn(标题)')).toBe(1)
    // 取到的必须是 .tag 自己（不是它的某个后代）：条数一样时只有标签名能暴露"选错了元素"。
    expect(await hitTags('.tag:containsOwn(标题)')).toEqual(['span'])
  })

  it(':contains 穿透子节点（与 containsOwn 相对），且命中的是父元素本身', async () => {
    expect(await hitCount('.tag:contains(藏在子节点)')).toBe(1)
    expect(await hitTags('.tag:contains(藏在子节点)')).toEqual(['span'])
  })

  it('零命中仍是 Miss，不静默给空集合冒充成功', async () => {
    expect(await hitCount('.wrap li:contains(没有这个词)')).toBe(-1)
  })

  it('正则式特殊字符按字面比（文本包含，不是正则）', async () => {
    // `:contains` 比的是**字面**包含；把 `(` 当正则会把这条读成非法/零命中
    const html = '<div class="wrap"><p>价 (议价) 元</p><p>别</p></div>'
    expect(await hitCount('p:contains("(议价)")', html)).toBe(1)
  })
})

/**
 * 正则文本伪类：`:matches(regex)` 对元素文本（自身 + 后代）做**部分匹配**（文本里出现即命中，不是全串
 * 匹配）；`:matchesOwn(regex)` 只看元素的直接文本节点。两者与上一族在同一处截流（cheerio 不认识），
 * 正则非法 / 参数为空都在截流点如实抛 RuleEvalError，绝不静默零命中。
 *
 * 两处口径要在用例里钉死：
 * - 匹配前文本按**归一空白**取——源码里的换行与连续空白不会把 `^` / `$` / 空白模式拆岔；
 * - 大小写不自动放宽：正则大小写由模式自己决定（与 `:contains` 的字面包含不同）。
 */
const RHTML =
  '<div class="wrap"><ul>' +
  '<li class="chapter hot">第一章 Abc</li>' +
  '<li class="chapter">第二章 xyz</li>' +
  '<li class="skip chapter">第三章 abc</li>' +
  '</ul>' +
  '<span class="tag">标题 <b>藏在子节点 甲</b></span>' +
  '<span class="empty"></span>' +
  '<p class="ws">甲   乙\n丙</p>' +
  '</div>'

describe('正则文本伪类（:matches 部分匹配 / :matchesOwn 只看自身文本）', () => {
  it(':matches 按部分匹配（find）语义：整段文本里出现即命中，不是全串匹配', async () => {
    // 「一章」只是文本中段：换成全串匹配（整串必须贴合）这条会零命中
    expect(await hitCount('li:matches(一章)', RHTML)).toBe(1)
    // 正则自身带分组（括号可嵌套）：截参时不能被内层 `)` 提前截断
    expect(await hitCount('li:matches(第[一二三]章 (?:Abc|xyz))', RHTML)).toBe(2)
  })

  it(':matches 命中/不命中：文本任意位置命中，没有这个词就 Miss', async () => {
    expect(await hitCount('li:matches(xyz)', RHTML)).toBe(1)
    expect(await hitCount('li:matches(没有这个词)', RHTML)).toBe(-1)
  })

  it(':matches 不自动放宽大小写（成对断言：谁放宽，两条就双双拿到 2 个）', async () => {
    expect(await hitCount('li:matches(Abc)', RHTML)).toBe(1)
    expect(await hitCount('li:matches(abc)', RHTML)).toBe(1)
  })

  it(':matches 匹配前按归一空白文本（源码换行与连续空白不拆匹配）', async () => {
    // 原始文本是「甲   乙\n丙」；不归一空白时 `^甲 乙 丙$` 零命中
    expect(await hitCount('p.ws:matches(^甲 乙 丙$)', RHTML)).toBe(1)
  })

  it(':matches 穿透子节点（与 :matchesOwn 相对），命中的是父元素本身', async () => {
    expect(await hitCount('.tag:matches(藏在子节点)', RHTML)).toBe(1)
    expect(await hitTags('.tag:matches(藏在子节点)', RHTML)).toEqual(['span'])
  })

  it(':matchesOwn 只看直接文本，子节点里的字不算；空自身文本可被 ^$ 命中', async () => {
    expect(await hitCount('.tag:matchesOwn(藏在子节点)', RHTML)).toBe(-1) // -1 = 非 nodes（Miss）
    expect(await hitCount('.tag b:matchesOwn(藏在子节点)', RHTML)).toBe(1)
    expect(await hitCount('.tag:matchesOwn(标题)', RHTML)).toBe(1)
    expect(await hitTags('.tag:matchesOwn(标题)', RHTML)).toEqual(['span'])
    expect(await hitCount('.empty:matchesOwn(^$)', RHTML)).toBe(1)
  })

  it('与后代组合器连用：前缀限定候选范围，文本判据只筛这些候选', async () => {
    expect(await hitCount('div.wrap li:matches(章)', RHTML)).toBe(3)
    expect(await hitCount('div.wrap .tag:matches(甲)', RHTML)).toBe(1)
  })

  it('与 :not() 连用：文本判据与排除判据各自生效（两种书写顺序同解）', async () => {
    expect(await hitCount('li:matches(章):not(.skip)', RHTML)).toBe(2)
    expect(await hitCount('li:not(.skip):matches(章)', RHTML)).toBe(2)
  })

  it('真规则形态：a.c_next:matches(下一页)@href 只取文本命中的那条链接', async () => {
    const html = '<div><a class="c_next" href="/prev">上一页</a><a class="c_next" href="/next">下一页</a></div>'
    expect(valueTextOf(await evaluate('a.c_next:matches(下一页)@href', { html }, 'toc'))).toBe('/next')
  })

  it('正则非法如实抛 RuleEvalError（带选择器与段级定位），不静默零命中', async () => {
    let caught: unknown
    try {
      await evaluate('@css:li:matches((?q)甲)@text', { html: RHTML }, 'toc')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(RuleEvalError)
    const err = caught as RuleEvalError
    expect(err.message).toContain('正则非法')
    expect(err.message).toContain('li:matches((?q)甲)')
    expect(err.facet).toBe('toc')
    expect(err.segmentIndex).toBe(0)
    expect(err.hits).toBe(0)
  })

  it('归一化后为空的模式如实抛错（不编译成空正则把候选全命中）', async () => {
    await expect(evaluate('@css:li:matches((?i))', { html: RHTML }, 'toc')).rejects.toThrow(/归一化后为空/)
    await expect(evaluate('@css:li[href~=(?i)]', { html: RHTML }, 'toc')).rejects.toThrow(/归一化后为空/)
  })

  it('括号不配对如实点名（正则自身带括号也不能吞掉后半段选择器）', async () => {
    await expect(evaluate('@css:li:matches((?:第)章', { html: RHTML }, 'toc')).rejects.toThrow(/缺右括号/)
  })

  it('空参数如实抛错（:matches / :matchesOwn 都不许静默零命中）', async () => {
    await expect(evaluate('@css:li:matches()', { html: RHTML }, 'toc')).rejects.toThrow(/参数为空/)
    await expect(evaluate('@css:li:matchesOwn(   )', { html: RHTML }, 'toc')).rejects.toThrow(/参数为空/)
  })

  it('正则死线：灾难回溯只废掉这条选择器，转成带定位的 RuleEvalError', async () => {
    const html = `<p class="boom">${'a'.repeat(40)}b</p>`
    let caught: unknown
    try {
      await evaluate('@css:p.boom:matches(^(?:a+)+$)@text', { html }, 'content')
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(RuleEvalError)
    const err = caught as RuleEvalError
    expect(err.message).toContain('超时')
    expect(err.hits).toBe(0)
  })
})

/**
 * 对拍：同一个 jsoup 选择器在**规则面**（`@css:` 求值）与**沙箱元素面**（元素包装对象的 `.select()`）
 * 必须命中同一批元素。两面共用 `packages/engine/src/css.ts` 的同一个入口，这条用例防的是「沙箱侧又退回裸
 * cheerio」（现库言情小说吧两源与就去看网在 `src.select(...)` 上报 Unknown pseudo-class 的形态）。
 */
const PARITY_HTML =
  '<div id="w" class="wrap"><ul>' +
  '<li class="chapter hot">第一章 Abc</li>' +
  '<li class="chapter">第二章 xyz</li>' +
  '<li class="skip chapter">第三章 abc</li>' +
  '<a class="page" href="/book/2/page2">下一页</a>' +
  '</ul>' +
  '<span class="tag">标题 <b>藏在子节点 甲</b></span>' +
  '<p class="ws">甲   乙\n丙</p>' +
  '<div class="list"><a href="javascript:void(0)">全文目录</a><a href="javascript:void(0)">最新章节</a></div>' +
  '</div>'

/** 言情小说吧 `ruleTocUrl` 的现库真串（原样；沙箱侧正是这一条抛错）。 */
const REAL_TOC_RULE = ':matchesOwn(^$)>a[href^=javascript:]:matches(全文|章[節节]|目[錄录]):not(:matches(最新))'

/** 规则面命中元素的 outerHTML（Miss → 空表，与元素面的空集同形）。 */
const ruleSideHits = async (rule: string, html: string): Promise<string[]> => {
  const v = await evaluate(`@css:${rule}`, { html }, 'toc')
  const api = loadHtml(html)
  return v.kind === 'nodes' ? v.nodes.toArray().map((n) => api.html(n)) : []
}

/** 沙箱元素面命中元素的 outerHTML：走 `__elem.select` 的宿主分派。 */
const elemSideHits = (rule: string, html: string): string[] => {
  const out = elemHostOp('select', { html, rule })
  if (!Array.isArray(out)) throw new Error(`元素面 select 回包不是数组：${String(out)}`)
  return out.map((item) => String(item))
}

describe('规则面与沙箱元素面共用同一份 jsoup 选择器实现（对拍）', () => {
  it('真串在两面命中同一批元素（不是抛错，也不是吞成空集合）', async () => {
    const ruleHits = await ruleSideHits(REAL_TOC_RULE, PARITY_HTML)
    expect(ruleHits).toEqual(['<a href="javascript:void(0)">全文目录</a>'])
    expect(elemSideHits(REAL_TOC_RULE, PARITY_HTML)).toEqual(ruleHits)
  })

  it('终端位与组合器前的文本伪类、多参 :not、属性正则：两面逐条同解', async () => {
    const rules = [
      'li:matches(章):not(.skip)',
      'div.wrap .tag:matches(甲)',
      'span:matchesOwn(标题)',
      'p:matches(^甲 乙 丙$)',
      'li:not(:matches(xyz))',
      'a:not(:contains(最新))',
      'div:has(> a:matches(全文))',
      'a[href~=^/book/[0-9]+/page[0-9]+$]',
      'a[href~=[^a-z]page[^a-z]]',
      'a[href~=(?i)^/BOOK]',
      '.wrap > ul li:nth-child(2)',
      '#w',
      '[href]',
    ]
    for (const rule of rules) {
      const ruleHits = await ruleSideHits(rule, PARITY_HTML)
      expect(ruleHits.length, rule).toBeGreaterThan(0)
      expect(elemSideHits(rule, PARITY_HTML), rule).toEqual(ruleHits)
    }
  })

  it('整页形态的 :not(a,b) 两面同解（就去看网详情脚本形态）', async () => {
    const doc =
      '<html><head><meta charset="utf-8"><title>T</title><style>.c{}</style></head><body><p>正文</p></body></html>'
    const ruleHits = await ruleSideHits('head>:not(meta,title)', doc)
    expect(ruleHits).toEqual(['<style>.c{}</style>'])
    expect(elemSideHits('head>:not(meta,title)', doc)).toEqual(ruleHits)
  })
})

/**
 * 取参与标记机制的**词法边界**：字符类里的括号不是分组（`:matches([)])` / `:matches(^[^)]+$)` 的
 * 参数不能被内层 `)` 截断）；页面自带同名标记属性时既不冒充命中、求值后也按原值留下。两条都是
 * 「实现细节的边界」，不是选择语义的放宽。
 */
const CLASS_HTML = '<div class="wrap"><p class="a">甲)乙</p><p class="b">丙(丁</p><p class="c">无括号</p></div>'

describe('正则取参与标记的边界（字符类括号 / 页面同名属性）', () => {
  it(':matches 参数里的字符类不参与括号计数（[)] / [(] / [^)] 都取得到完整参数）', async () => {
    expect(await hitCount('p:matches([)])', CLASS_HTML)).toBe(1)
    expect(await hitCount('p:matches([(])', CLASS_HTML)).toBe(1)
    // 对照：字符类里带 ')' 的取反组——截断会报「正则非法」，正确取参命中不含右括号的两段
    expect(await hitCount('p:matches(^[^)]+$)', CLASS_HTML)).toBe(2)
    expect(await hitCount('p:matches(^[^()]+$)', CLASS_HTML)).toBe(1)
  })

  it('页面自带同名标记属性：不冒充命中，求值后原属性原值留下', async () => {
    const html = '<div><p data-dsh-jsoup-t-0="page-owned">甲</p><p>乙</p></div>'
    // 冒充命中的话这里会拿到 2 个 p（页面属性那条 + 真正命中的那条）
    expect(await hitCount('p:matches(乙)', html)).toBe(1)
    const $ = loadHtml(html)
    evalCss(
      { kind: 'css', selector: 'p:matches(乙)' },
      $,
      $('*'),
      { segmentIndex: 0, segmentRaw: 'p:matches(乙)' },
      'toc',
      true,
    )
    const first = $('p').get(0)
    if (first === undefined) throw new Error('夹具缺 p 元素')
    expect(isTag(first) && first.attribs['data-dsh-jsoup-t-0']).toBe('page-owned')
  })

  it('与集合取位伪类连用按 jsoup 的左到右语义（先文本判据、再 :eq 取位）', async () => {
    const $ = loadHtml('<div class="wrap"><ul><li>甲</li><li>章二</li><li>章三</li></ul></div>')
    // 链步口径（非链首）：改前的「先取位后过滤」会先取首个 li（甲）再比文本 → 空；改后先文本判据再取位 → 章二
    const v = evalCss(
      { kind: 'css', selector: 'li:matches(章):eq(0)' },
      $,
      $('div.wrap'),
      { segmentIndex: 0, segmentRaw: 'li:matches(章):eq(0)' },
      'toc',
    )
    expect(v.kind).toBe('nodes')
    if (v.kind !== 'nodes') return
    expect(v.nodes.text()).toBe('章二')
  })
})
