import { describe, expect, it } from 'vitest'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import type { ParsedRule, Segment } from '@dsh-novel/engine/types.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { pick } from '../support/fixture.js'

// 解析产物必带支：没支就是夹具与解析脱节，越界即抛。不要退回 `?.`——那会让
// 「首支没解析出来」由下一条断言蒙成绿。
const branch0 = (rule: ParsedRule) => pick(rule.branches, 0)
const segAt = (rule: ParsedRule, branch: number, index: number) => pick(pick(rule.branches, branch).segments, index)
const seg = (rule: ParsedRule, index: number) => segAt(rule, 0, index)
/** 段变体收窄：形状不符即解析产物与断言脱节（与 `support/fixture` 的越界抛错同口径）。 */
function segKind<K extends Segment['kind']>(s: Segment, kind: K): Extract<Segment, { kind: K }> {
  if (s.kind !== kind) throw new Error(`期望 ${kind} 段，实际 ${s.kind}`)
  return s as Extract<Segment, { kind: K }>
}

describe('② ## 替换尾剥离', () => {
  it('净化形态：取值规则 + 两个替换步', () => {
    const p = compileRulePlan('@css:.articleDiv p@textNodes##搜索.*手机访问|##')
    expect(branch0(p).segments).toHaveLength(2)
    expect(p.replaces).toEqual([{ pattern: '搜索.*手机访问|', flags: '', replacement: '' }])
    expect(p.onlyOne).toBe(false)
  })
  it('OnlyOne 形态以 ### 结尾', () => {
    const p = compileRulePlan('##:author"[^"]+"([^"]*)##$1###')
    expect(p.onlyOne).toBe(true)
    expect(p.replaces).toEqual([{ pattern: ':author"[^"]+"([^"]*)', flags: '', replacement: '$1' }])
    // 以 ## 开头 → 前面没有取值规则，词法层记为「独立净化」（branches 为空，求值时对 all 结果替换）
    expect(p.branches).toHaveLength(0)
  })
  it('连续多个替换步', () => {
    const p = compileRulePlan('all##a##b##c##d')
    expect(p.replaces).toHaveLength(2)
  })
})

describe('③ - 反序前缀', () => {
  it('链首 - 剥为 reverse 标志，且不误伤负索引', () => {
    const p = compileRulePlan('-class.item@text')
    expect(p.reverse).toBe(true)
    expect(seg(p, 0)).toEqual({ kind: 'default', mode: 'class', arg: 'item', index: null })
    const p2 = compileRulePlan('class.item.-1@text') // 段内负索引不是反序
    expect(p2.reverse).toBe(false)
    expect(segKind(seg(p2, 0), 'default').index).toEqual({ kind: 'index', value: -1 })
  })
})

describe('④⑤ 分支与段切分', () => {
  it('|| 切分两分支', () => {
    const p = compileRulePlan('class.odd.0@tag.a.0@text||tag.dd.0@tag.h1@text')
    expect(p.combinator).toBe('first')
    expect(p.branches).toHaveLength(2)
    expect(segAt(p, 1, 0)).toEqual({ kind: 'default', mode: 'tag', arg: 'dd', index: { kind: 'index', value: 0 } })
  })
  it('&& → and，%% → zip', () => {
    // 组合符分支用白名单词（text）作操作数：白名单外的裸词会先按 CSS 选择器试解
    expect(compileRulePlan('text&&text').combinator).toBe('and')
    expect(compileRulePlan('text%%text').combinator).toBe('zip')
  })
  it('混用算符抛 UnsupportedRuleError', () => {
    expect(() => compileRulePlan('a||b&&c')).toThrow(UnsupportedRuleError)
  })
  it('@put 值区的 || 不是连接符（现库 init 形态）', () => {
    const p = compileRulePlan('@put:{n:"[property$=og:title]@content",l:"[a]@content||[b]@content"}', 'rule', 'value')
    expect(p.branches).toHaveLength(1)
    expect(seg(p, 0)).toMatchObject({ kind: 'put' })
  })
  it('受保护区不切 ## 替换尾：<js> 块 / {{…}} 区 / @put 值区（现库形态）', () => {
    // <js> 块内正则自带的 ## 不算替换尾（受保护区整块不切）
    const egg = compileRulePlan(
      "{{$.t}} • {{java.timeFormat(1)}}\n<js>result.replace(/\\s\\d+:\\d+/,'')</js>\n<js>##[\\(（【].*?[】）\\)]</js>",
      'rule',
      'value',
    )
    expect(egg.replaces).toEqual([])
    expect(branch0(egg).segments.map((s) => s.kind)).toEqual(['literal', 'js', 'js'])
    // {{}} 区内的 ## 属于内嵌子规则自己的替换尾（现库 intro 形态）
    const inb = compileRulePlan('封面：{{@@tr:nth-child(6) > td > img@src##.*?level(\\d+).*##$1}}', 'rule', 'value')
    expect(inb.replaces).toEqual([])
    expect(branch0(inb).segments).toHaveLength(1)
    // @put 值区同理（先剥 put，再处理 ##）
    expect(compileRulePlan('@put:{x:"a##b"}', 'rule', 'value').replaces).toEqual([])
  })
  it('模板态：纯文本段按字面、@ 不切段（现库 intro 形态）', () => {
    const p = compileRulePlan('最近更新：@get:{time}', 'rule', 'value')
    expect(branch0(p).segments).toHaveLength(1)
    expect(seg(p, 0)).toEqual({ kind: 'literal', raw: '最近更新：@get:{time}' })
    // 纯文本标签段与 {{…}} 混排同样是一段字面（插值在段内完成）
    const multi = compileRulePlan('出版社：{{@@td@text}}\n主角：{{@@td2@text}}', 'rule', 'value')
    expect(branch0(multi).segments).toHaveLength(1)
    expect(seg(multi, 0)).toMatchObject({ kind: 'literal' })
    // 无模板标记的分支不受影响：纯文本段照旧在解析期抛（宁炸不猜的 guard 面）
    expect(() => compileRulePlan('最近更新：文字', 'rule', 'value')).toThrow(UnsupportedRuleError)
  })
  it('行模板与模板态都只认受保护区**之外**的标记（现库 init 形态）', () => {
    // @put 值区里的 `$1` 是值内规则自己的替换尾——整支不该被折成行组模板，否则 js 不执行、put 不写
    // 变量、该源详情面所有 `@get:{…}` 静默取空（先剥 put 再扫 `$n` 就看不到它）
    const p = compileRulePlan('<js>var a = 1</js>\n@put:{z:"class.fix@p.4@text##.*：(.*)·##$1###"}', 'rule', 'value')
    expect(branch0(p).segments.map((s) => s.kind)).toEqual(['js', 'put'])
    // js 代码里的 `{{…}}` 不触发模板态（先抽 js 块，块内标记从不翻转模板态）：翻转了就把
    // `class.a@text` 整串当成 class 选择器的参数、零命中而不报错
    const q = compileRulePlan('class.a@text@js:result+"{{baseUrl}}"', 'rule', 'value')
    expect(branch0(q).segments.map((s) => s.kind)).toEqual(['default', 'default', 'js'])
  })
})

describe('⑥ 段识别', () => {
  it('default 选择与取值段', () => {
    const s = branch0(compileRulePlan('@css:.x@class.odd.2@text')).segments
    expect(s[1]).toEqual({ kind: 'default', mode: 'class', arg: 'odd', index: { kind: 'index', value: 2 } })
    expect(s[2]).toEqual({ kind: 'default', mode: 'text', arg: null, index: null })
  })
  it('位置后缀：all / 负索引 / 冒号索引列表（逐个收集索引，冒号不是区间符）', () => {
    const segs = branch0(compileRulePlan('tag.a.all@tag.a.-2@tag.a.1:5')).segments
    expect(segKind(pick(segs, 0), 'default').index).toEqual({ kind: 'all' })
    expect(segKind(pick(segs, 1), 'default').index).toEqual({ kind: 'index', value: -2 })
    expect(segKind(pick(segs, 2), 'default').index).toEqual({
      kind: 'multi',
      entries: [
        { kind: 'index', value: 1 },
        { kind: 'index', value: 5 },
      ],
    })
  })
  it('css / jsonpath / AllInOne 识别', () => {
    expect(seg(compileRulePlan('@css:li.clearfix'), 0).kind).toBe('css')
    expect(seg(compileRulePlan('$.info.Datas'), 0)).toEqual({ kind: 'jsonpath', path: '$.info.Datas' })
    expect(seg(compileRulePlan('$.chapter.body'), 0).kind).toBe('jsonpath')
    const a = segKind(seg(compileRulePlan(':href="(/read[^"]*html)">([^<]*)'), 0), 'allinone')
    expect(a.kind).toBe('allinone')
    expect(a.pattern).toBe('href="(/read[^"]*html)">([^<]*)')
  })
  it('put / getvar 识别', () => {
    expect(seg(compileRulePlan('@put:{bid:"123"}'), 0)).toEqual({ kind: 'put', pairsRaw: '{bid:"123"}' })
    // 体内 @ 不是段界（`@put:{…}` 在任何切分之前先整块剥离）——
    // 回归钉子：ruleBookInfo.init 的 @put 值区按一个段处理，不被撕成多段。
    const put = compileRulePlan('@put:{n:"[property$=book_name]@content", a:"[property$=author]@content"}@get:n')
    expect(seg(put, 0)).toEqual({
      kind: 'put',
      pairsRaw: '{n:"[property$=book_name]@content", a:"[property$=author]@content"}',
    })
    expect(seg(put, 1)).toEqual({ kind: 'getvar', name: 'n' })

    expect(seg(compileRulePlan('@get:bid'), 0)).toEqual({ kind: 'getvar', name: 'bid' })
    // 花括号形态（`@get:{…}` 也是合法写法——详情面整条规则就可以是 `@get:{n}`）
    expect(seg(compileRulePlan('@get:{n}'), 0)).toEqual({ kind: 'getvar', name: 'n' })
  })
  it('js 三种形态；@js: 吞链尾、<js> 块可非末位', () => {
    const s = branch0(compileRulePlan('@css:.x@text@js:result.replace(/a/,"b")')).segments
    expect(s[2]).toMatchObject({ kind: 'js', form: 'at-js' })
    const s2 = seg(compileRulePlan('<js>result + "!"</js>'), 0)
    expect(s2).toMatchObject({ kind: 'js', form: 'inline' })
    // @js: 在链首 → 吞掉整条链（代码里的 @ / || / && 是 JS 代码不是段界/连接符——这一形态）
    const s3 = branch0(compileRulePlan('@js:var k = key || "";\nreturn k + "@" + page;')).segments
    expect(s3).toHaveLength(1)
    expect(s3[0]).toMatchObject({ kind: 'js', form: 'at-js' })
    // <js> 块后接选择段（无 @ 分隔）→ 块独立成段，后续起新段（`<js>…</js>.card-body` 形态）
    const s4 = branch0(compileRulePlan('<js>result.replace(/x/,"")</js>.card-body')).segments
    expect(s4).toHaveLength(2)
    expect(s4[0]).toMatchObject({ kind: 'js', form: 'inline' })
    expect(s4[1]).toMatchObject({ kind: 'css', selector: '.card-body' })
  })
  it('不认识的段抛错且带段索引与原文（用构不成选择器的形态：含 `$`）', () => {
    try {
      compileRulePlan('@css:.x@frobnicate$.thing', 'toc')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(UnsupportedRuleError)
      expect((e as UnsupportedRuleError).segmentIndex).toBe(1)
      expect((e as UnsupportedRuleError).segmentRaw).toBe('frobnicate$.thing')
      expect((e as UnsupportedRuleError).facet).toBe('toc')
      expect((e as UnsupportedRuleError).message).toContain('frobnicate$.thing') // 消息嵌段原文（定位可回查）
    }
  })
  it('白名单外的段在**解析期**定性：构成选择器的即 css 段，构不成的仍当场抛（都不留到 eval 才炸）', () => {
    // 白名单外的段交 CSS 选择：`nonsense.x` 落到选择器上是
    // 「tag=nonsense + class=x」，不是认不出。改这里注意：别把这类段判成解析期错误——
    // 读得出的规则不该判死。
    const ok = compileRulePlan('nonsense.x', 'toc')
    expect(seg(ok, 0)).toMatchObject({ kind: 'css', selector: 'nonsense.x' })
    // 真认不出的（`$` 不是 CSS 标识符字符）依旧在解析期 UnsupportedRuleError——
    // 被否决的替代方案「裸词透传留到求值期」仍然成立：错误类与阶段都不能挪。
    try {
      compileRulePlan('nonsense$.x', 'toc')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(UnsupportedRuleError)
      expect((e as UnsupportedRuleError).segmentIndex).toBe(0)
      expect((e as UnsupportedRuleError).segmentRaw).toBe('nonsense$.x')
      expect((e as UnsupportedRuleError).facet).toBe('toc')
    }
  })
})

// ── 方言扩展（这些写法在现库里有声明，解析面须认得）──────────

describe('大小写不敏感特殊前缀（`@CSS:`/`@JS:` 大写形态）', () => {
  it('@CSS: / @Json: / @JS: 与小写同义', () => {
    expect(seg(compileRulePlan('@CSS:table.x tr'), 0).kind).toBe('css')
    expect(seg(compileRulePlan('@JSON:$.a.b'), 0).kind).toBe('jsonpath')
    expect(seg(compileRulePlan('@css:.x@JS:result+"!"'), 1)).toMatchObject({ kind: 'js', form: 'at-js' })
  })
})

describe('隐式 CSS 回落（class.x≡.x、id.x≡#x 简写；裸词按 tag 选择器）', () => {
  it('#id / .class 简写 → css 段', () => {
    expect(seg(compileRulePlan('#page@div[itemscope]'), 0)).toEqual({ kind: 'css', selector: '#page' })
    expect(seg(compileRulePlan('.txt-list@li'), 0)).toEqual({ kind: 'css', selector: '.txt-list' })
  })
  it('裸 tag 词（li/a/div）→ css 段（class.list@a ≡ .list a——59 条失败的根因）', () => {
    expect(seg(compileRulePlan('class.list@a'), 1)).toEqual({ kind: 'css', selector: 'a' })
    expect(seg(compileRulePlan('li'), 0)).toEqual({ kind: 'css', selector: 'li' })
  })
  it('tag+属性选择器 → css 段', () => {
    expect(seg(compileRulePlan('div[itemscope]@text'), 0)).toEqual({ kind: 'css', selector: 'div[itemscope]' })
  })
  it('tag.类 组合 → css 段（189 条真实规则；首词是合法 HTML 标签）', () => {
    expect(seg(compileRulePlan('li.chapter'), 0)).toEqual({ kind: 'css', selector: 'li.chapter' })
    expect(seg(compileRulePlan('div.ncp3li_title@text'), 0)).toEqual({ kind: 'css', selector: 'div.ncp3li_title' })
    expect(seg(compileRulePlan('a.list-group-item||a[href*=x]'), 0)).toEqual({
      kind: 'css',
      selector: 'a.list-group-item',
    })
  })
  it('tag+伪类/空白组合 → css 段（a:contains(x)、li:first-child a——Jsoup/legado 常用）', () => {
    expect(seg(compileRulePlan('a:contains(在线阅读)@href'), 0)).toEqual({
      kind: 'css',
      selector: 'a:contains(在线阅读)',
    })
    expect(seg(compileRulePlan('li:first-child a'), 0)).toEqual({ kind: 'css', selector: 'li:first-child a' })
    expect(seg(compileRulePlan('div:has(img)@text'), 0)).toEqual({ kind: 'css', selector: 'div:has(img)' })
  })
  it('词.词形态按兜底口径交 CSS（首词不是合法标签也算——`weirdsyntax.x`）', () => {
    expect(seg(compileRulePlan('weirdsyntax.x@text', 'content', 'value'), 0)).toMatchObject({
      kind: 'css',
      selector: 'weirdsyntax.x',
    })
  })
  it('非标签首词的伪类形态仍炸（nonsense:x——宁炸不猜边界不外扩）', () => {
    expect(() => compileRulePlan('nonsense:x@text')).toThrow(UnsupportedRuleError)
  })
})

describe('隐式 CSS 新形态（642 源重探归因驱动）', () => {
  it('选择器 + 位置后缀 → css 段带 index（a.0 = 选 a 再取第 0 个——16 条首条书名为空的根因）', () => {
    expect(seg(compileRulePlan('a.0@text'), 0)).toEqual({
      kind: 'css',
      selector: 'a',
      index: { kind: 'index', value: 0 },
    })
    expect(seg(compileRulePlan('class.odd.0@tag.a@text'), 0)).toEqual({
      kind: 'default',
      mode: 'class',
      arg: 'odd',
      index: { kind: 'index', value: 0 },
    })
    expect(seg(compileRulePlan('td.1:3'), 0)).toEqual({
      kind: 'css',
      selector: 'td',
      index: {
        kind: 'multi',
        entries: [
          { kind: 'index', value: 1 },
          { kind: 'index', value: 3 },
        ],
      },
    })
  })
  it('后代/子代组合链 → css 段（tbody>tr、dd>h3>a、li.chapter span——Jsoup 常用）', () => {
    expect(seg(compileRulePlan('tbody>tr@text'), 0)).toEqual({ kind: 'css', selector: 'tbody>tr' })
    expect(seg(compileRulePlan('dd>h3>a@text'), 0)).toEqual({ kind: 'css', selector: 'dd>h3>a' })
    expect(seg(compileRulePlan('li.chapter span'), 0)).toEqual({ kind: 'css', selector: 'li.chapter span' })
  })
  it('纯属性选择器 → css 段（[class="col-12 col-md-6"]）', () => {
    expect(seg(compileRulePlan('[class="col-12 col-md-6"]@text'), 0)).toEqual({
      kind: 'css',
      selector: '[class="col-12 col-md-6"]',
    })
  })
  it('选择器特征字符 → css 段（含 `#` `[` `>` `+` `~` `=` `,` 或 `*` 开头即交 css-select 求值）', () => {
    // 放宽的是「哪串字符像选择器」，不是「认不出也不报」：解析不了的形态在求值层如实
    // RuleEvalError（带段定位），不在解析期误报「无法识别的段类型」
    for (const raw of ['ul#ncp3_ul li', 'a[href*="_"]', 'li[style~=width:100%;]', '*[href]', 'div,span']) {
      expect(seg(compileRulePlan(`${raw}@text`), 0), raw).toEqual({ kind: 'css', selector: raw })
    }
  })
  it('放宽的边界：无选择器特征的未知串仍在解析期抛（宁炸不猜不外扩）', () => {
    expect(() => compileRulePlan('nonsense span@text')).toThrow(UnsupportedRuleError) // 空白组合但首词非标签
  })
  it('词.词形态（`tplData.books`）不再判死：交 select 兜底，命中与否交给文档', () => {
    expect(seg(compileRulePlan('tplData.books@text', 'content', 'value'), 0)).toMatchObject({
      kind: 'css',
      selector: 'tplData.books',
    })
  })
})

describe('! 排除语法（!是排除，序号用 : 隔开，-1 为倒数）', () => {
  it('li!0 → css li + 排除第 1 个', () => {
    expect(seg(compileRulePlan('.txt-list@li!0'), 1)).toEqual({ kind: 'css', selector: 'li', exclude: [0] })
  })
  it('class.x!0:2 多值排除 + 负数', () => {
    const s = segKind(seg(compileRulePlan('class.item!0:2@text'), 0), 'default')
    expect(s).toMatchObject({ mode: 'class', arg: 'item', exclude: [0, 2] })
    const s2 = segKind(seg(compileRulePlan('tag.a!-1'), 0), 'default')
    expect(s2.exclude).toEqual([-1])
  })
  it('li[!1:3] → 区间排除（闭区间条目；整数形态不变）', () => {
    expect(seg(compileRulePlan('li[!1:3]', 'rule', 'list'), 0)).toEqual({
      kind: 'css',
      selector: 'li',
      exclude: [{ kind: 'range', from: 1, to: 3 }],
    })
  })
  it('li[!0,2:4] → 整数与区间条目混写（写序保留）', () => {
    expect(seg(compileRulePlan('li[!0,2:4]', 'rule', 'list'), 0)).toEqual({
      kind: 'css',
      selector: 'li',
      exclude: [0, { kind: 'range', from: 2, to: 4 }],
    })
  })
  it('li[!a:b] 仍是隐式 CSS 整串（字母形态不是索引语法；上游同判）', () => {
    expect(seg(compileRulePlan('li[!a:b]', 'rule', 'list'), 0)).toEqual({ kind: 'css', selector: 'li[!a:b]' })
  })
})

describe('XPath 识别（// 开头与 @XPath:/@xpath: 前缀——274 条真实规则）', () => {
  it('// 路径 → xpath 段', () => {
    expect(seg(compileRulePlan('//div[@id="x"]/a/@href'), 0)).toEqual({ kind: 'xpath', path: '//div[@id="x"]/a/@href' })
  })
  it('@XPath: 前缀（大小写不敏感）→ xpath 段；.// 相对路径保留', () => {
    expect(seg(compileRulePlan('@XPath:.//a/text()'), 0)).toEqual({ kind: 'xpath', path: './/a/text()' })
    expect(seg(compileRulePlan('@xpath://dd[2]/text()'), 0)).toEqual({ kind: 'xpath', path: '//dd[2]/text()' })
  })
  it('xpath 段与 ## 替换尾组合（真实样本：…text()##作者：）', () => {
    const p = compileRulePlan('//span[@class="a"]/text()##作者：')
    expect(seg(p, 0).kind).toBe('xpath')
    expect(p.replaces).toEqual([{ pattern: '作者：', flags: '', replacement: '' }])
  })
})

describe('连接符与段界的区域感知（2026-09 全库普查 10/2360 残留里的两条）', () => {
  it('`{{…}}` 内的 `||` 不是连接符：整段留在模板里（英文小说 ruleContent 形态）', () => {
    const p = compileRulePlan('{{@css:.text-content1 .c-en@text||.text-content1@text}}', 'content')
    expect(p.branches).toHaveLength(1)
    expect(seg(p, 0).kind).toBe('literal')
  })
  it('`{{…}}` 内的 `&&` 同样不切（intro 规则里多个模板并存）', () => {
    const p = compileRulePlan('前{{a@text}}中{{b@text&&c@text}}后', 'content')
    expect(p.branches).toHaveLength(1)
  })
  it('`</js>` 与 ## 尾之间的孤立换行不成段（世界名著网 ruleBookUrl 实证形态）', () => {
    const p = compileRulePlan(
      'tag.a.0@href\n<js>java.ajax(result)</js>\n##window.location.replace\\("([^"]+)"\\);##$1###',
      'detail',
      'value',
    )
    expect(branch0(p).segments.map((s) => s.kind)).toEqual(['default', 'default', 'js'])
  })
  it('连接符切出的**空白分支**被丢弃（空规则取值即空列表，合并时不贡献）', () => {
    // 现库形态（`ruleBookInfo.kind`）：多行 && 串里夹了 `&&&&`
    const p = compileRulePlan(
      'class.info@class.small@tag.span.4@text&&\nclass.info@class.small@tag.span.1@text&&&&\nclass.info@class.small@tag.span.2@text##分类：|状态：|更新时间：',
      'detail',
      'value',
    )
    expect(p.combinator).toBe('and') // 组合符判定不受丢空影响
    expect(p.branches).toHaveLength(3) // 第四段（`&&&&` 之后到换行）是空白 → 丢
    expect(p.replaces).toHaveLength(1)
  })
  it("整条为空 / 全空白分支 → 与 `rest === ''` 同路：零分支，不炸", () => {
    for (const r of ['&&', '||', '  \n  ', '%%']) {
      const p = compileRulePlan(r, 'detail', 'value')
      expect(p.branches, r).toEqual([])
    }
  })
  it('`@html##re##`（空替换尾）不被空白段过滤吃掉——剥 HTML 注释的形态', () => {
    const p = compileRulePlan('.chapter-content@html##<!--[\\s\\S]*?-->##', 'content', 'value')
    const b = branch0(p)
    expect(b.segments.map((s) => s.kind)).toEqual(['css', 'default'])
    expect(p.replaces).toHaveLength(1)
    expect(p.replaces[0]).toMatchObject({ pattern: '<!--[\\s\\S]*?-->', replacement: '' })
  })
})

describe('XPath 主导链的裸 @ 终端（本仓此前整链吞进 path）', () => {
  it('`//a[@id="x"]/div[1]@html` → xpath 段 + html 终端段（谓词里的 @ 不算段界）', () => {
    const p = compileRulePlan('//a[@id="x"]/div[1]@html', 'content', 'value')
    const segs = branch0(p).segments
    expect(segs.map((s) => s.kind)).toEqual(['xpath', 'default'])
    expect(segKind(pick(segs, 0), 'xpath').path).toBe('//a[@id="x"]/div[1]')
  })
  it('斜杠属性步 `//a/@href` 仍整体留在 xpath 段内（求值层已有属性提取，切了反而多一段）', () => {
    const p = compileRulePlan('//a/@href', 'search', 'value')
    expect(branch0(p).segments.map((s) => s.kind)).toEqual(['xpath'])
  })
  it('`//text()@js:` 混链：js 段照旧切开（SEG_PREFIX 形态不受本条改动影响）', () => {
    const p = compileRulePlan('//div[text()="x"]/text()@js:result+"字"', 'detail', 'value')
    expect(branch0(p).segments.map((s) => s.kind)).toEqual(['xpath', 'js'])
  })
})

describe('覆盖矩阵补钉：既有抛错口径此前无标题级钉子', () => {
  it('位置索引与 ! 排除并存 → 解析期抛错', () => {
    expect(() => compileRulePlan('class.item.0!1')).toThrow(/位置索引与 ! 排除语法不并存/)
    expect(() => compileRulePlan('class.item.0:2!1')).toThrow(/位置索引与 ! 排除语法不并存/)
  })
  it('@@ 段内剥一个 @ 后按常规识别', () => {
    const p = compileRulePlan('@@css:.x')
    expect(seg(p, 0)).toEqual({ kind: 'css', selector: '.x' })
  })
})

describe('链尾 (…) 不是 js 形态', () => {
  /**
   * 两条依据：① 规则形态判定里 `ruleStr.startsWith("/")` 即整条按 XPath，并把 **原文**当 rule
   * （`/text()` 从头到尾没被再切）；② 分段找分隔符时括号是**平衡组**，跳过而非在 `(` 处切开。
   * Default 链的末尾段是属性读（取不到属性就是空）。
   * 改这里注意：别把「末元素以 ) 结尾」当 js 表达式形态——切开会把 `/text()` 拆成 `/text` + `()`，
   * `()` 当脚本编译当场 Unexpected token（`ruleToc.chapterName` 上出现过这一形态）。
   * 需要这条形态的源数走 `DSH_PARSE_CENSUS=1` 现算。
   */
  it('/text() 整条是一个 XPath 段，不产生 js 段', () => {
    const p = compileRulePlan('/text()', 'toc', 'value')
    expect(branch0(p).segments.length).toBe(1)
    expect(seg(p, 0).kind).toBe('xpath')
    expect(branch0(p).segments.some((s) => s.kind === 'js')).toBe(false)
  })

  it('带谓词的 XPath 链尾 text() 同样不切（//select/option/text()）', () => {
    const p = compileRulePlan('//select[@id="s"]/option/text()', 'toc', 'value')
    expect(branch0(p).segments.length).toBe(1)
    expect(seg(p, 0)).toMatchObject({ kind: 'xpath' })
  })

  it('@js: 自己带的 (…) 代码不受影响（整串仍是 js 段）', () => {
    const p = compileRulePlan('@js:(function(){return 1})()', 'detail', 'value')
    expect(branch0(p).segments.length).toBe(1)
    expect(seg(p, 0)).toMatchObject({ kind: 'js' })
  })
})

describe('单斜杠开头仍是 XPath', () => {
  /**
   * 两处判据各管一层，容易混：
   * - **顶层规则** `ruleStr.startsWith("/")` 即整条按 XPath——所以 `/text()`、`/p/text()` 这类
   *   单斜杠规则是 XPath，不是本仓多做的事。
   * - **`{{…}}` 内表达式**的规则/JS 二分只管那一层，那里才只认 `//`。
   * 本仓 classifyExpr 与之逐字对齐（`@` / `$.` / `$[` / `//`），单斜杠在插值里按 JS 走。
   * 现库量（重算走 `DSH_PARSE_CENSUS=1`）：以 `./` 或 `.//` 开头的顶层规则一条都没有（本仓额外
   * 接受 `.//` 是更宽的一侧，无源依赖）；以单斜杠开头的规则串 84 条，全部是 URL 形态
   * （`{{…}}` 或选项后缀已先行豁免）。
   */
  it('/p/text() 一条 XPath 段，不切成两段也不当默认方言', () => {
    const p = compileRulePlan('/p/text()', 'toc', 'value')
    expect(branch0(p).segments.length).toBe(1)
    expect(seg(p, 0)).toMatchObject({ kind: 'xpath', path: '/p/text()' })
  })

  it('.//a 作为顶层规则同样按 XPath 求值', () => {
    const p = compileRulePlan('.//a', 'toc', 'value')
    expect(seg(p, 0)).toMatchObject({ kind: 'xpath', path: './/a' })
  })
})

describe('兜底口径：白名单外的段交 CSS、裸索引段等于 children 索引', () => {
  it('`词.词` 首词不是合法标签 → 当 CSS 选择器，不再解析期抛（错字 `clasd.T-R-T-B2-Box1` 那一形态）', () => {
    const p = compileRulePlan('clasd.T-R-T-B2-Box1@text', 'detail', 'value')
    expect(branch0(p).segments.map((s) => s.kind)).toEqual(['css', 'default'])
  })
  it('纯数字段仍解析期抛（本仓故意不接 children 索引：`children` 根上下文另有分叉）', () => {
    // 见矩阵 a-bare-index-segment：等 children/根上下文修好再放行本形态，避免两个缺陷叠加
    expect(() => compileRulePlan('0', 'detail', 'value')).toThrow(UnsupportedRuleError)
  })
  it('`option@value||text下一页@href` 整条可解析：第二支按 tag 选择器求值，不再连坐炸掉能用的第一支', () => {
    const p = compileRulePlan('option@value||text下一页@href', 'toc', 'value')
    expect(p.branches).toHaveLength(2)
    expect(p.combinator).toBe('first')
  })
  it('构不成选择器语法的段仍然抛（放宽不等于全放过）', () => {
    expect(() => compileRulePlan('weird head.x@text', 'detail', 'value')).toThrow(UnsupportedRuleError)
    expect(() => compileRulePlan('nonsense$x@text', 'detail', 'value')).toThrow(UnsupportedRuleError)
  })
})

describe('编译入口 JSON mode hint', () => {
  it('turns a bare JSON list path into a jsonpath segment', () => {
    const parsed = compileRulePlan('data[*]', 'search', 'list', 'json')
    expect(parsed.branches).toHaveLength(1)
    expect(seg(parsed, 0)).toEqual({ kind: 'jsonpath', path: '$.data[*]' })
  })

  it('keeps || branches as separate JSONPath segments', () => {
    const parsed = compileRulePlan('data.list||data.items', 'search', 'list', 'json')
    expect(parsed.combinator).toBe('first')
    expect(parsed.branches.map((b) => b.segments[0])).toEqual([
      { kind: 'jsonpath', path: '$.data.list' },
      { kind: 'jsonpath', path: '$.data.items' },
    ])
  })

  it('value 用途下紧接尾随 js 段的非 HTML 标签属性/键名按 attr 解析，HTML 标签仍按 CSS 解析', () => {
    const on = compileRulePlan("@onclick@js:result.match(/\\('(.*?)', '', ''\\)/)[1]", 'search', 'value')
    expect(seg(on, 0)).toEqual({ kind: 'default', mode: 'attr', arg: 'onclick', index: null })

    const bid = compileRulePlan('bookId@js:"/b/" + result', 'search', 'value')
    expect(seg(bid, 0)).toEqual({ kind: 'default', mode: 'attr', arg: 'bookId', index: null })

    const tag = compileRulePlan('a@js:result.attr("href")', 'search', 'value')
    expect(seg(tag, 0)).toEqual({ kind: 'css', selector: 'a' })
  })
})

describe('AllInOne 用法门控（`:` 开头只属 list 用途）', () => {
  it('value 用途：前导伪类认成隐式 CSS 段，不再整链 AllInOne', () => {
    const p = compileRulePlan(':contains(下一页)@href', 'rule', 'value')
    expect(seg(p, 0)).toEqual({ kind: 'css', selector: ':contains(下一页)' })
    // 第二段是白名单取值段 `href`（不是未知词属性终端）——门控只改首段的识别路径，终端照旧
    expect(seg(p, 1)).toEqual({ kind: 'default', mode: 'href', arg: null, index: null })
  })
  it('list 用途：`:` 开头仍是整链 AllInOne 段（现状不动）', () => {
    expect(seg(compileRulePlan(':contains(下一页)@href', 'rule', 'list'), 0)).toEqual({
      kind: 'allinone',
      pattern: 'contains(下一页)@href',
      flags: '',
    })
  })
  it('list 用途：链中 `:伪类` 段仍解析期拒收（隐式 CSS 门控只属 value）', () => {
    // `a@:contains(…)` 的第二段不是链首，走段识别；value 用途下它是 CSS 候选，list 用途下仍是
    // 「无法识别的段类型」——判据带 usage，不能只按串形。钉子见 ADR-0149。
    expect(() => compileRulePlan('a@:contains(下一页)', 'rule', 'list')).toThrow(UnsupportedRuleError)
    expect(() => compileRulePlan('x@:eq(0)', 'rule', 'list')).toThrow(UnsupportedRuleError)
  })
})
