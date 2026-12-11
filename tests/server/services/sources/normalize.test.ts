import { describe, expect, it } from 'vitest'
import * as normalizeModule from '@dsh-novel/server/services/sources/normalize.js'
import {
  flattenDialect,
  normalizeSource,
  rawExploreEnabled,
  rawExploreFields,
  rehydrateStoredSource,
} from '@dsh-novel/server/services/sources/normalize.js'
import type { NormalizeIssue } from '@dsh-novel/server/services/sources/normalize.js'
import { RULE_FIELD_SPECS, SPECIAL } from '@dsh-novel/server/services/sources/rule-fields.js'
import type { ExplicitPlacementField, RuleFieldSpec } from '@dsh-novel/server/services/sources/rule-fields.js'
import { must, pick } from '../../../support/fixture.js'

const realSource = {
  bookSourceName: '笔趣阁',
  bookSourceUrl: 'https://m.example.com',
  bookSourceGroup: '热门\\本地',
  enabled: false,
  header: '{"User-Agent":"UA"}',
  searchUrl: '/search?keyword={{key}}&page={{page}}',
  ruleBookList: '@css:.list@li',
  ruleBookName: 'tag.a@text',
  ruleAuthor: 'tag.span@text',
  ruleBookUrl: 'tag.a@href',
  ruleTocUrl: 'https://m.example.com/book/{{id}}/',
  ruleChapterName: 'tag.a@text',
  ruleChapterUrl: 'tag.a@href',
  ruleContent: '@css:#content@text',
  nextPageUrl: 'tag.a.next@href',
  unrelatedField: '原样保留不报错',
}

describe('normalizeSource 真实形态', () => {
  it('驼峰字段全映射，缺省补全，raw 原样保留', () => {
    const r = normalizeSource(realSource)
    expect(r.ok).toBe(true)
    expect(r.warnings).toHaveLength(0)
    expect(r.source).toMatchObject({
      name: '笔趣阁',
      baseUrl: 'https://m.example.com',
      enabled: false,
      groups: ['热门', '本地'],
    })
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBe('@css:.list@li')
    // searchUrl 的落位与形态警告同住 `normalizeSearchUrl`（矩阵行 `c-search-url` 的实现锚）
    expect(must(r.source, 'r 归一化后的 source').rules.searchUrl).toBe('/search?keyword={{key}}&page={{page}}')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleChapterUrl).toBe('tag.a@href')
    expect(must(r.source, 'r 归一化后的 source').rules.nextPageUrl).toBe('tag.a.next@href')
    expect(must(r.source, 'r 归一化后的 source').rules.header).toEqual({ 'User-Agent': 'UA' })
    expect(must(r.source, 'r 归一化后的 source').raw).toBe(realSource) // 引用同一对象，未 mutate
  })
  it('缺省：enabled=true、groups=[]、各规则 null', () => {
    const r = normalizeSource({ bookSourceName: 'A', bookSourceUrl: 'https://a', ruleContent: 'x' })
    expect(r.ok).toBe(true)
    expect(r.source).toMatchObject({ enabled: true, groups: [] })
    expect(must(r.source, 'r 归一化后的 source').rules.searchUrl).toBeNull()
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBeNull()
  })
})

describe('必填校验', () => {
  it('缺三项逐条列出', () => {
    const r = normalizeSource({})
    expect(r.ok).toBe(false)
    expect(r.missing.map((m) => m.field)).toEqual(['bookSourceName', 'bookSourceUrl', 'ruleContent'])
    expect(r.source).toBeUndefined()
  })
  it('非对象输入 ok:false 不炸', () => {
    expect(normalizeSource('nope').ok).toBe(false)
    expect(normalizeSource(null).ok).toBe(false)
  })
})

describe('warning 口径', () => {
  it('header JSON 解析失败 → warning + null，不阻塞导入', () => {
    const r = normalizeSource({ ...realSource, header: '{bad json' })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.header).toBeNull()
    expect(r.warnings.some((w) => w.field === 'header')).toBe(true)
  })
  it('searchUrl 对象形态 → warning + null（本仓只接字符串模板这一档）', () => {
    const r = normalizeSource({ ...realSource, searchUrl: { action: 'post' } })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.searchUrl).toBeNull()
    expect(r.warnings.some((w) => w.field === 'searchUrl')).toBe(true)
  })
})

// 嵌套对象方言：规则容器是对象不是字符串（容器集合由规则字段表投影，见下面「新容器」那条）。
// 子字段拍平到模型；搜索上下文（ruleSearch）与详情上下文（ruleBookInfo）分别落位——
// 同一源的两套规则可以完全不同，混用会把详情面拼成搜索面的垃圾标题，故两侧绝不互相污染。
const objectSource = {
  bookSourceName: '对象源',
  bookSourceUrl: 'https://o.com',
  searchUrl: 'https://o.com/s?wd={{key}}',
  ruleSearch: {
    bookList: '@css:.sl@li',
    name: 'tag.a@text',
    author: 'tag.span@text',
    bookUrl: 'tag.a@href',
    coverUrl: 'tag.img@src',
    intro: 'tag.p@text',
    lastChapter: 'tag.i@text',
    kind: '玄幻',
    wordCount: '100万字',
    checkKeyWord: '',
  },
  ruleBookInfo: {
    name: 'tag.h1@text',
    author: 'tag.a.author@text',
    coverUrl: 'meta.cover@content',
    intro: '@css:#intro@text',
    lastChapter: 'tag.a.last@text',
    tocUrl: 'tag.a.toc@href',
    canReName: '',
    init: '',
    downloadUrls: '',
  },
  ruleToc: {
    chapterList: '@css:#chs@li',
    chapterName: 'tag.a@text',
    chapterUrl: 'tag.a@href',
    nextTocUrl: 'tag.a.next@href',
    formatJs: '',
    isPay: '',
    isVip: '',
    isVolume: '',
    preUpdateJs: '',
    updateTime: '',
  },
  ruleContent: {
    content: '@css:#content@textNodes',
    nextContentUrl: 'a.next@href',
    replaceRegex: '广告\\S*',
    callBackJs: 'result;',
    imageDecode: '',
    imageStyle: '',
    payAction: '',
    sourceRegex: '',
    subContent: '',
    title: '',
    webJs: 'result;',
  },
  ruleExplore: {
    bookList: '@css:.e@li',
    name: 'tag.a@text',
    author: '',
    bookUrl: 'tag.a@href',
    coverUrl: '',
    intro: '',
    kind: '',
    lastChapter: '',
    wordCount: '',
  },
}

describe('对象形态方言（legado 嵌套导出）', () => {
  it('ruleSearch 子字段 → 搜索面字段；ruleBookInfo → ruleDetail* 详情面字段', () => {
    const r = normalizeSource(objectSource)
    expect(r.ok).toBe(true)
    const rules = must(r.source, 'r 归一化后的 source').rules
    expect(rules.ruleBookList).toBe('@css:.sl@li')
    expect(rules.ruleBookName).toBe('tag.a@text')
    expect(rules.ruleAuthor).toBe('tag.span@text')
    expect(rules.ruleBookUrl).toBe('tag.a@href')
    expect(rules.ruleCoverUrl).toBe('tag.img@src')
    expect(rules.ruleIntro).toBe('tag.p@text')
    expect(rules.ruleLastChapter).toBe('tag.i@text')
    // 详情面上下文独立落位——与搜索面各走一套规则，不许互相污染
    expect(rules.ruleDetailName).toBe('tag.h1@text')
    expect(rules.ruleDetailAuthor).toBe('tag.a.author@text')
    expect(rules.ruleDetailCoverUrl).toBe('meta.cover@content')
    expect(rules.ruleDetailIntro).toBe('@css:#intro@text')
    expect(rules.ruleDetailLastChapter).toBe('tag.a.last@text')
    expect(rules.ruleTocUrl).toBe('tag.a.toc@href')
  })
  it('ruleBookInfo.init → ruleDetailInit（详情上下文的初始化规则落进独立模型键）', () => {
    const r = normalizeSource({
      bookSourceName: 'A',
      bookSourceUrl: 'https://a',
      ruleContent: 'x',
      ruleBookInfo: { init: '$.data.bookInfo', name: '$.name' },
    })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleDetailInit).toBe('$.data.bookInfo')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleDetailName).toBe('$.name') // 同上下文其余字段照常映射
  })
  it('ruleToc → ruleChapterList/Name/Url + nextTocUrl；ruleContent → ruleContent/nextPageUrl', () => {
    const rules = must(normalizeSource(objectSource).source, '归一化结果里的 source').rules
    expect(rules.ruleChapterList).toBe('@css:#chs@li')
    expect(rules.ruleChapterName).toBe('tag.a@text')
    expect(rules.ruleChapterUrl).toBe('tag.a@href')
    expect(rules.nextTocUrl).toBe('tag.a.next@href')
    expect(must(rules.ruleContent, 'rules.ruleContent').startsWith('@css:#content@textNodes')).toBe(true) // 净化尾见下一用例
    expect(rules.nextPageUrl).toBe('a.next@href')
  })
  it('replaceRegex → 追加 ##净化## 尾（本仓口径：命中即替换为空串）', () => {
    const rules = must(normalizeSource(objectSource).source, '归一化结果里的 source').rules
    expect(rules.ruleContent).toBe('@css:#content@textNodes##广告\\S*##')
  })
  it('平铺字段优先：平铺与对象并存时对象不覆盖平铺', () => {
    const rules = must(
      normalizeSource({
        ...objectSource,
        ruleBookName: 'flat@text',
        ruleChapterList: '@css:.flat@li',
      }).source,
      '归一化结果里的 source',
    ).rules
    expect(rules.ruleBookName).toBe('flat@text')
    expect(rules.ruleChapterList).toBe('@css:.flat@li')
  })
  it('ruleContent 对象缺 content 字符串 → missing ruleContent（诚实拦截，不猜）', () => {
    const r = normalizeSource({ ...objectSource, ruleContent: { nextContentUrl: 'a@href', webJs: '' } })
    expect(r.ok).toBe(false)
    expect(r.missing.map((m) => m.field)).toContain('ruleContent')
  })
  it('不支持的子字段仍聚合 warning，而 ruleExplore 整套被消费、不在点名之列 → 不阻塞导入', () => {
    const r = normalizeSource(objectSource)
    expect(r.ok).toBe(true)
    const warn = r.warnings.map((w) => w.message).join(' ')
    expect(warn).toContain('ruleContent.webJs') // 未支持子字段点名
    expect(warn).toContain('ruleContent.callBackJs')
    // ruleExplore 整套被消费（对象形态直接落进模型键），故不进「未支持子字段」的点名清单
    expect(r.warnings.some((w) => w.field === 'ruleExplore')).toBe(false)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreList).toBe('@css:.e@li')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreName).toBe('tag.a@text')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreBookUrl).toBe('tag.a@href')
    // kind/wordCount 走 ruleKind/ruleWordCount，不属未支持字段
    expect(warn).not.toContain('ruleSearch.kind')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleKind).toBe('玄幻')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleWordCount).toBe('100万字')
  })
})

// Native（android-ebook 原生规则格式）：name/url 顶层、
// ruleSearch.list 三件套、ruleToc.list/name/url、ruleContent.nextPage/replaceRules[]、{{keyword}} 占位。
// 与书源字段体系不同——判别走 Native 映射，语义直通内部模型。
const nativeSource = {
  name: '笔趣阁',
  url: 'https://www.bqquge.com',
  headers: { 'User-Agent': 'UA' },
  searchUrl: '/so/{{keyword}}/{{page}}',
  ruleSearch: {
    list: '.item',
    name: '.itemtxt h3 a',
    author: ".itemtxt p a[href^='/zuozhe']",
    kind: '.itemtxt p span:last-child',
    lastChapter: '.itemtxt ul li:first-child a',
    coverUrl: 'img@src',
    bookUrl: '.itemtxt h3 a@href',
  },
  ruleBookInfo: {
    name: '.booktxt h1',
    author: ".booktxt p a[href^='/zuozhe']",
    coverUrl: '.bookdetail img@src',
    intro: '.des',
    kind: '.booktxt p:nth-child(2)',
    authorPrefix: '作者：',
  },
  ruleToc: { list: '#list ul li', name: 'a', url: 'a@href' },
  ruleContent: {
    content: '.con',
    nextPage: '.prenext span:last-child a@href',
    replaceRules: [
      { pattern: '天才一秒记住.*?地址' },
      { pattern: '请收藏本站.*?地址', replacement: '' },
      { pattern: '站名', replacement: '本书', enabled: false },
    ],
  },
  ruleFind: { url: '/{{kind}}/{{page}}', kinds: [{ title: '玄幻', url: 'xuanhuan' }] },
  ruleRank: { url: '/paihang' },
  charset: 'utf-8',
}

// ── 字符串化的规则容器（规则字段既可是对象，也可是 JSON 文本）────────
describe('规则容器的字符串化形态', () => {
  const strung = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    bookSourceName: 'S',
    bookSourceUrl: 'https://s.com',
    ruleContent: 'x',
    ruleSearch: JSON.stringify({ bookList: '.sl li', name: 'a@text', author: 'span@text' }),
    ...over,
  })
  it('ruleSearch 是 JSON 字符串 → 子字段照常展平（字符串容器不当非对象跳过，搜索面规则不丢）', () => {
    const r = normalizeSource(strung())
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBe('.sl li')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookName).toBe('a@text')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleAuthor).toBe('span@text')
  })
  it('字符串化的 ruleToc / ruleBookInfo 同样生效（所有规则容器共用一条解析口径）', () => {
    const rules = must(
      normalizeSource(
        strung({
          ruleToc: JSON.stringify({ chapterList: '#chs a', chapterName: 'a@text', chapterUrl: 'a@href' }),
          ruleBookInfo: JSON.stringify({ init: '$.data.bookInfo', name: '$.name' }),
        }),
      ).source,
      '归一化结果里的 source',
    ).rules
    expect(rules.ruleChapterList).toBe('#chs a')
    expect(rules.ruleDetailInit).toBe('$.data.bookInfo')
    expect(rules.ruleDetailName).toBe('$.name')
  })
  it('字符串化里的 replaceRegex → ##净化尾照样追加（解析后的对象与真对象走同一条路径）', () => {
    const rules = must(
      normalizeSource({
        bookSourceName: 'S',
        bookSourceUrl: 'https://s.com',
        ruleContent: JSON.stringify({ content: '@css:#c@textNodes', replaceRegex: '/广告/' }),
      }).source,
      '归一化结果里的 source',
    ).rules
    expect(rules.ruleContent).toBe('@css:#c@textNodes##/广告/##')
  })
  it('值是 "null" 字面量 → 按缺席处理，不产 warning', () => {
    const r = normalizeSource(strung({ ruleToc: 'null' }))
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleChapterList).toBeNull()
    expect(r.warnings.filter((w) => w.field === 'ruleToc')).toEqual([])
  })
  it('值不是合法 JSON → warning 点名并按缺席处理（不静默丢，也不让一块坏字符串炸掉整源导入）', () => {
    const r = normalizeSource(strung({ ruleSearch: '{"bookList":' }))
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBeNull()
    expect(r.warnings.some((w) => w.field === 'ruleSearch' && /不是合法 JSON/.test(w.message))).toBe(true)
  })
  it('读不出的 ruleContent 容器不许冒充规则串（键名本身就是规则位）', () => {
    // 读不出的容器必须清掉：留着会被当成正文规则一路带到求值期
    // （表现成「有规则但一读就炸」），而不是本仓要的缺席。清掉之后走的是既有的诚实拦截。
    const r = normalizeSource(strung({ ruleContent: '{"content":' }))
    expect(r.ok).toBe(false)
    expect(r.missing.map((m) => m.field)).toContain('ruleContent')
    expect(r.warnings.some((w) => w.field === 'ruleContent' && /不是合法 JSON/.test(w.message))).toBe(true)
  })
  it('读不出的非必填容器（ruleToc）→ 该位缺席，不影响整源导入', () => {
    const r = normalizeSource(strung({ ruleToc: '{"chapterList":' }))
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleChapterList).toBeNull()
  })
  it('解析出来是数组 → 按缺席处理且不 warning', () => {
    const r = normalizeSource(strung({ ruleSearch: '[1,2]' }))
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBeNull()
    expect(r.warnings.filter((w) => w.field === 'ruleSearch')).toEqual([])
  })
})

// 规则容器集合归表的投影：容器名不再是展平处的一份字面量清单，否则表接受的新行会对着
// 「映射里有、解析清单里没有」的容器 continue，字段静默读成 null（不告警、不编译错、测试也不红）。
describe('规则容器集合 = 字段表投影（新容器不被静默跳过）', () => {
  it('合成一行「新容器下的字段」能端到端展平：容器解析与子字段映射同从表行派生', () => {
    // 表里没有 ruleSynth 这个容器：合成一行 = 「表加一行」的同形输入（新容器 → 子字段 → 模型键）。
    const syntheticRow: RuleFieldSpec = {
      model: 'loginUrl',
      legadoObject: 'ruleSynth',
      legadoKey: 'loginUrl',
      rehydrate: 'none',
    }
    const raw = { ruleSynth: { loginUrl: 'https://synth.test/login' } }
    // 反证：这一行不在表里时该模型位根本读不到（raw 顶层的 ruleSynth 不会平铺成 loginUrl），
    // 所以下面那条「落了」只可能来自「容器解析 + 映射」这条派生链，而不是平铺直通。
    expect(flattenDialect(raw, []).loginUrl).toBeUndefined()
    const view = flattenDialect(raw, [], [...RULE_FIELD_SPECS, syntheticRow])
    expect(view.loginUrl).toBe('https://synth.test/login')
  })
})

describe('非平铺行的落位（表的 placement 列投影）', () => {
  /** 每行的落位输入：键集是表派生的（缺一行、多一行都 `tsc` 红）；运行时再与 `SPECIAL` 对一次数，
   *  单跑 vitest（不跑 tsc）也抓得住。值是该行落位分支认得的**最小 raw**——header 两形态共用同一个
   *  raw 键（同一 raw.header 二选一），故两行各给一种形态。 */
  const PLACEMENT_INPUTS: Record<ExplicitPlacementField, Record<string, unknown>> = {
    searchUrl: { searchUrl: '/s?q={{key}}' },
    exploreUrl: { exploreUrl: '玄幻::/xh' },
    header: { header: { 'User-Agent': 'UA' } },
    headerRule: { header: '@js:({})' },
    jsLib: { jsLib: 'var lib = 1' },
    ruleChapterIsVip: { ruleChapterIsVip: 'tag.i@text' },
    ruleChapterIsVolume: { ruleChapterIsVolume: 'tag.i@text' },
    ruleChapterIsPay: { ruleChapterIsPay: 'tag.i@text' },
    ruleChapterUpdateTime: { ruleChapterUpdateTime: 'tag.i@text' },
  }

  it('每个非平铺行都确有落位：按表遍历逐行喂 raw，模型位非 null', () => {
    // 遍历名单来自表（`SPECIAL` 是 placement 列的投影），不手抄第二份名单。
    expect(Object.keys(PLACEMENT_INPUTS).sort()).toEqual([...SPECIAL].sort())
    for (const model of SPECIAL) {
      const r = normalizeSource({
        bookSourceName: 'A',
        bookSourceUrl: 'https://a',
        ruleContent: 'x',
        ...PLACEMENT_INPUTS[model],
      })
      expect(r.ok, `${model} 的落位输入应当能导入`).toBe(true)
      expect(
        must(r.source, `${model} 归一化后的 source`).rules[model],
        `${model} 登记为非平铺却没有落位`,
      ).not.toBeNull()
    }
  })
})

describe('Native 格式（android-ebook 原生规则）', () => {
  it('判别与顶层映射：name/url → bookSource*；headers → header；group → groups', () => {
    const input = { ...nativeSource, group: '小说' }
    const r = normalizeSource(input)
    expect(r.ok).toBe(true)
    expect(r.source).toMatchObject({ name: '笔趣阁', baseUrl: 'https://www.bqquge.com', groups: ['小说'] })
    expect(must(r.source, 'r 归一化后的 source').rules.header).toEqual({ 'User-Agent': 'UA' })
    expect(must(r.source, 'r 归一化后的 source').raw).toBe(input) // raw 原样保留（引用同一对象）
  })
  it('searchUrl {{keyword}} → {{key}} 占位符改写；{{page}} 不动', () => {
    const rules = must(normalizeSource(nativeSource).source, '归一化结果里的 source').rules
    expect(rules.searchUrl).toBe('/so/{{key}}/{{page}}')
  })
  it('三个规则对象 list 三件套 → 搜索/详情/目录面字段；取值字段补隐式 @text 终端', () => {
    const rules = must(normalizeSource(nativeSource).source, '归一化结果里的 source').rules
    expect(rules.ruleBookList).toBe('.item') // list 字段保持节点集，不补终端
    expect(rules.ruleBookName).toBe('.itemtxt h3 a@text') // 裸选择器 = 取文本（Native 终端语义）
    expect(rules.ruleDetailName).toBe('.booktxt h1@text')
    expect(rules.ruleDetailCoverUrl).toBe('.bookdetail img@src') // 属性字段已有 @src，不动
    expect(rules.ruleChapterList).toBe('#list ul li')
    expect(rules.ruleChapterName).toBe('a@text')
    expect(rules.ruleChapterUrl).toBe('a@href')
  })
  it('authorPrefix → 详情面作者规则 ##^前缀## 净化尾（正则转义；@text 在链体、尾不动）', () => {
    const rules = must(normalizeSource(nativeSource).source, '归一化结果里的 source').rules
    expect(rules.ruleDetailAuthor).toBe(".booktxt p a[href^='/zuozhe']@text##^作者：##")
    // 前缀含正则元字符时转义
    const r2 = must(
      normalizeSource({
        ...nativeSource,
        ruleBookInfo: { ...nativeSource.ruleBookInfo, authorPrefix: '作者(a)：' },
      }).source,
      '归一化结果里的 source',
    ).rules
    expect(r2.ruleDetailAuthor).toBe(".booktxt p a[href^='/zuozhe']@text##^作者\\(a\\)：##")
  })
  it('ruleContent.nextPage → nextPageUrl；replaceRules[] → ##正则##替换## 尾（enabled:false 跳过）', () => {
    const rules = must(normalizeSource(nativeSource).source, '归一化结果里的 source').rules
    expect(rules.ruleContent).toBe('.con@text##天才一秒记住.*?地址####请收藏本站.*?地址##')
    expect(rules.nextPageUrl).toBe('.prenext span:last-child a@href') // URL 字段不补终端
  })
  it('隐式终端边界：legado 显式 @ 不重复补；|| 分支逐段补', () => {
    const rules = must(
      normalizeSource({
        name: 'A',
        url: 'https://a',
        ruleSearch: { name: 'tag.h1@text' },
        ruleBookInfo: { intro: '.left||.right' },
        ruleContent: { content: '@css:#c@textNodes' },
      }).source,
      '归一化结果里的 source',
    ).rules
    expect(rules.ruleBookName).toBe('tag.h1@text') // 已有 @ → 不动
    expect(rules.ruleDetailIntro).toBe('.left@text||.right@text') // 每个 || 分支各自补
    expect(rules.ruleContent).toBe('@css:#c@textNodes')
  })
  it('Native 的 kind/wordCount → 直通 ruleKind/ruleWordCount（隐式终端补 @text）', () => {
    const rules = must(normalizeSource(nativeSource).source, '归一化结果里的 source').rules
    expect(rules.ruleKind).toBe('.itemtxt p span:last-child@text')
    expect(rules.ruleDetailKind).toBe('.booktxt p:nth-child(2)@text')
    expect(rules.ruleWordCount).toBeNull() // 该 fixture 不带 wordCount
  })
  it('ruleRank/charset → 聚合 warning（宁吵不瞒），不阻塞导入；ruleFind 有真映射故不在其列', () => {
    const r = normalizeSource(nativeSource)
    expect(r.ok).toBe(true)
    const warn = r.warnings.map((w) => w.message).join(' ')
    expect(warn).not.toContain('kind') // kind 走 ruleKind，不属未支持字段
    expect(warn).not.toContain('ruleFind') // 发现面走真映射（url/kinds/ruleSearch）
    expect(warn).toContain('ruleRank')
    expect(warn).toContain('charset')
  })
  it('authorPrefix 不误报 unsupported（走专门映射，不算未支持字段）', () => {
    const warn = normalizeSource(nativeSource)
      .warnings.map((w) => w.message)
      .join(' ')
    expect(warn).not.toContain('authorPrefix')
  })
  it('最小形态：仅 name/url/ruleContent 对象 → ok，其余规则 null', () => {
    const r = normalizeSource({ name: 'A', url: 'https://a', ruleContent: { content: '#c' } })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleContent).toBe('#c@text')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleBookList).toBeNull()
  })
  it('ruleContent 对象缺 content → missing ruleContent（宁炸不猜，不替源猜正文规则）', () => {
    const r = normalizeSource({ name: 'A', url: 'https://a', ruleContent: { nextPage: 'x@href' } })
    expect(r.ok).toBe(false)
    expect(r.missing.map((m) => m.field)).toEqual(['ruleContent'])
  })
  it('不判 Native 的边界：缺 name 或 url → 按对象/平铺方言分支报三件套缺失', () => {
    const r = normalizeSource({ name: '只有name' })
    expect(r.ok).toBe(false)
    expect(r.missing.map((m) => m.field)).toEqual(['bookSourceName', 'bookSourceUrl', 'ruleContent'])
  })
  it('两形态字段并存 → legado 优先（bookSourceName 不被 Native 抢跑）', () => {
    const r = normalizeSource({
      bookSourceName: '标准',
      bookSourceUrl: 'https://legado.com',
      ruleContent: 'x',
      name: '别名',
      url: 'https://native.com',
    })
    expect(r.ok).toBe(true)
    expect(r.source).toMatchObject({ name: '标准', baseUrl: 'https://legado.com' })
  })
})

describe('原生方言的 ruleFind 映射（发现面数据面）', () => {
  const native = {
    name: '笔趣阁',
    url: 'https://www.bqquge.com',
    searchUrl: '/so/{{keyword}}/{{page}}',
    ruleSearch: { list: '.item', name: 'h3 a', bookUrl: 'h3 a@href' },
    ruleBookInfo: { name: '.booktxt h1' },
    ruleToc: { list: '#list li', name: 'a', url: 'a@href' },
    ruleContent: { content: '.con' },
    ruleFind: {
      url: '/{{kind}}/{{page}}',
      kinds: [
        { title: '玄幻', url: 'xuanhuan' },
        { title: '都市', url: 'dushi' },
      ],
    },
  }

  it('ruleFind.url 与 kinds 落进模型字段', () => {
    const r = normalizeSource(native)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreUrl).toBe('/{{kind}}/{{page}}')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([
      { title: '玄幻', url: 'xuanhuan' },
      { title: '都市', url: 'dushi' },
    ])
  })

  // 原生这扇门与两档解析（explore-url 的 parseTextKinds / parseJsonKinds）用的是同一把尺：
  // 标题与地址去空白后非空才算数、存的即去空白后的值——脏条目从哪一门都不许钻进来（口径的
  // 完整论述住 `explore-url.usableKind` 的头注）。
  it('kinds 条目的标题与地址去空白后非空才算数：空白条目不进模型', () => {
    const dirty = {
      ...native,
      ruleFind: {
        ...native.ruleFind,
        kinds: [
          { title: '   ', url: 'xuanhuan' },
          { title: ' 玄幻 ', url: ' xuanhuan ' },
        ],
      },
    }
    const r = normalizeSource(dirty)
    if (!r.ok) throw new Error('应能规范化')
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([{ title: '玄幻', url: 'xuanhuan' }])
  })

  it('ruleFind.ruleSearch 非空即整套覆盖；缺失则留 null（回落通用搜索规则）', () => {
    const withOwn = { ...native, ruleFind: { ...native.ruleFind, ruleSearch: { list: '.book', name: '.title' } } }
    const a = normalizeSource(withOwn)
    if (!a.ok) throw new Error('应能规范化')
    expect(must(a.source, 'a 归一化后的 source').rules.ruleExploreList).toBe('.book')
    expect(must(a.source, 'a 归一化后的 source').rules.ruleExploreName).toBe('.title@text') // Native 裸选择器 = 取文本（隐式 @text）
    // 未给的子字段仍是 null —— 提醒使用者「整套切换」而非逐字段回落。这条断言要挑**通用规则声明过**
    // 的字段：`ruleExploreBookUrl` 的通用侧（ruleBookUrl）是命得中的，逐字段回落会让它冒出通用那本书
    // 地址，于是这里正是「整套」与「逐字段」的分野；作者/分类两边都空，断言它们对实现无区分力。
    expect(must(a.source, 'a 归一化后的 source').rules.ruleExploreBookUrl).toBeNull()
    expect(must(a.source, 'a 归一化后的 source').rules.ruleExploreAuthor).toBeNull()

    const b = normalizeSource(native)
    if (!b.ok) throw new Error('应能规范化')
    expect(must(b.source, 'b 归一化后的 source').rules.ruleExploreList).toBeNull()
    expect(must(b.source, 'b 归一化后的 source').rules.ruleExploreName).toBeNull()
    expect(must(b.source, 'b 归一化后的 source').rules.ruleExploreUrl).toBe('/{{kind}}/{{page}}') // 不随 ruleSearch 缺席而消失
  })

  it('kinds 的 children 非空 → 如实进 warning（不递归二级分类）', () => {
    const nested = {
      ...native,
      ruleFind: {
        ...native.ruleFind,
        kinds: [{ title: '玄幻', url: 'xuanhuan', children: [{ title: '东方玄幻', url: 'df' }] }],
      },
    }
    const r = normalizeSource(nested)
    if (!r.ok) throw new Error('应能规范化')
    expect(r.warnings.some((w) => w.field === 'ruleFind.kinds' && w.message.includes('children'))).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([{ title: '玄幻', url: 'xuanhuan' }])
  })

  it('ruleRank 仍然是不支持字段（导入时点名进 warning）', () => {
    const r = normalizeSource({ ...native, ruleRank: { url: '/paihang' } })
    if (!r.ok) throw new Error('应能规范化')
    expect(r.warnings.some((w) => w.message.includes('ruleRank'))).toBe(true)
  })

  it('legado 方言同样落 ruleExploreKinds 键（恒为数组，消费者不必判空）', () => {
    const flat = normalizeSource({ bookSourceName: 'A', bookSourceUrl: 'https://a', ruleContent: 'x' })
    if (!flat.ok) throw new Error('应能规范化')
    expect(must(flat.source, 'flat 归一化后的 source').rules.ruleExploreKinds).toEqual([])
    expect(must(flat.source, 'flat 归一化后的 source').rules.ruleExploreUrl).toBeNull()
    const obj = normalizeSource(objectSource)
    if (!obj.ok) throw new Error('应能规范化')
    expect(must(obj.source, 'obj 归一化后的 source').rules.ruleExploreKinds).toEqual([])
  })
})

describe('rawExploreFields（存量按 raw 补推发现面的读口）', () => {
  const native = {
    name: '笔趣阁',
    url: 'https://www.bqquge.com',
    searchUrl: '/so/{{keyword}}/{{page}}',
    ruleSearch: { list: '.item', name: 'h3 a', bookUrl: 'h3 a@href' },
    ruleContent: { content: '.con' },
    ruleFind: {
      url: '/{{kind}}/{{page}}',
      kinds: [
        { title: '玄幻', url: 'xuanhuan' },
        { title: '都市', url: 'dushi' },
      ],
    },
  }
  const withOwn = {
    ...native,
    ruleFind: {
      ...native.ruleFind,
      ruleSearch: {
        list: '.book',
        name: '.title',
        author: '.au',
        bookUrl: 'a@href',
        coverUrl: 'img@src',
        intro: '.i',
        kind: '.k',
        lastChapter: '.lc',
        wordCount: '.wc',
      },
    },
  }

  it('原生 ruleFind 的子字段按导入侧同一份映射派生（取值字段补隐式 @text，list/url 三件套不补）', () => {
    const got = must(rawExploreFields(withOwn), 'rawExploreFields 的读口')
    expect(got.ruleExploreUrl).toBe('/{{kind}}/{{page}}')
    expect(got.ruleExploreKinds).toEqual([
      { title: '玄幻', url: 'xuanhuan' },
      { title: '都市', url: 'dushi' },
    ])
    expect(got.ruleExploreList).toBe('.book') // 节点集：不补终端
    expect(got.ruleExploreName).toBe('.title@text')
    expect(got.ruleExploreBookUrl).toBe('a@href')
    expect(got.ruleExploreWordCount).toBe('.wc@text')
  })

  it('ruleSearch 缺 list → 八字段整套不给（判据只看 list）；url 照旧派生', () => {
    const got = must(
      rawExploreFields({ ...native, ruleFind: { ...native.ruleFind, ruleSearch: { name: '.title' } } }),
      'rawExploreFields 的读口',
    )
    expect(got.ruleExploreUrl).toBe('/{{kind}}/{{page}}')
    const nine = [
      'ruleExploreList',
      'ruleExploreName',
      'ruleExploreAuthor',
      'ruleExploreBookUrl',
      'ruleExploreCoverUrl',
      'ruleExploreIntro',
      'ruleExploreKind',
      'ruleExploreLastChapter',
      'ruleExploreWordCount',
    ] as const
    for (const k of nine) expect(got[k]).toBeNull()
  })

  it('非原生方言（raw 里同名块也不认）/ 无 ruleFind：全 null + []；raw 非对象 → undefined 叫调用方别动', () => {
    const flat = must(
      rawExploreFields({
        bookSourceName: 'A',
        bookSourceUrl: 'https://a',
        ruleContent: 'x',
        ruleFind: native.ruleFind,
      }),
      'rawExploreFields 的读口',
    )
    expect(flat.ruleExploreUrl).toBeNull() // 方言判定复用 isNativeSource，不自己再写一份
    expect(flat.ruleExploreKinds).toEqual([])
    const bare = must(rawExploreFields({ ...native, ruleFind: undefined }), 'rawExploreFields 的读口')
    expect(bare.ruleExploreUrl).toBeNull()
    expect(bare.ruleExploreKinds).toEqual([])
    expect(rawExploreFields('not-an-object')).toBeUndefined()
  })

  it('与 flattenNative 共用同一份映射：逐键等于 normalizeSource 的 rules（分头写两份解释即在此分叉）', () => {
    const rules = must(normalizeSource(withOwn).source, '归一化结果里的 source').rules as unknown as Record<
      string,
      unknown
    >
    for (const [k, v] of Object.entries(must(rawExploreFields(withOwn), 'rawExploreFields 的读口')))
      expect(rules[k]).toEqual(v)
  })

  // legado 方言的存量收敛：库里已有的源，raw 里躺着 exploreUrl / ruleExplore 而模型键为空时按 raw 补推，
  // 否则书城对整个方言是空的。读口与导入侧共用那一次 flatten，方言差别（含隐式 @text 只归原生）不在这条路上分叉。
  const legadoRaw = {
    bookSourceName: '甲',
    bookSourceUrl: 'https://a.com',
    ruleContent: '@css:#c@text',
    exploreUrl: '玄幻::/xh/{{page}}',
    ruleExplore: { bookList: '.box', name: 'tag.a', wordCount: '.wc' },
  }
  it('legado 的 raw（顶层 exploreUrl + 嵌套 ruleExplore）同样推得出分类入口与条目规则', () => {
    const got = must(rawExploreFields(legadoRaw), 'rawExploreFields 的读口')
    expect(got.ruleExploreKinds).toEqual([{ title: '玄幻', url: '/xh/{{page}}' }])
    expect(got.ruleExploreList).toBe('.box')
    expect(got.ruleExploreName).toBe('tag.a') // 隐式 @text 是原生方言的终端语义，不套到 legado 上
    expect(got.ruleExploreWordCount).toBe('.wc')
    expect(got.ruleExploreAuthor).toBeNull() // 整套里没写的键如实为 null
  })

  it('平铺方言的 raw 也逐键等于 normalizeSource 的 rules：两个读口共用同一份解释，不是各写一份碰巧同值', () => {
    const rules = must(normalizeSource(legadoRaw).source, '归一化结果里的 source').rules as unknown as Record<
      string,
      unknown
    >
    for (const [k, v] of Object.entries(must(rawExploreFields(legadoRaw), 'rawExploreFields 的读口')))
      expect(rules[k], `键 ${k}`).toEqual(v)
  })
})

describe('rawExploreEnabled（发现开关的 raw 读口）', () => {
  it('只有显式 false 才算关：原生方言的 raw 没这个键，「没写」不等于「关掉」', () => {
    expect(rawExploreEnabled({ enabledExplore: false })).toBe(false)
    expect(rawExploreEnabled({ enabledExplore: true })).toBe(true)
    expect(rawExploreEnabled({})).toBe(true)
  })
  it('raw 不是对象 → true（读不动开关就不据此把源藏起来）', () => {
    expect(rawExploreEnabled(null)).toBe(true)
    expect(rawExploreEnabled('x')).toBe(true)
  })
})

describe('bookSourceType（内容形态）', () => {
  const base = { bookSourceName: 'A', bookSourceUrl: 'https://a', ruleContent: 'x' }
  it('缺省/0/-1 → text，零 warning', () => {
    for (const v of [undefined, 0, -1] as const) {
      const r = normalizeSource(v === undefined ? base : { ...base, bookSourceType: v })
      expect(r.ok).toBe(true)
      expect(must(r.source, 'r 归一化后的 source').type).toBe('text')
      expect(r.warnings).toHaveLength(0)
    }
  })
  it('1/2/3 → audio/image/file（这份输入的 bookSourceType 编码：1=音频、2=图片、3=文件），点名拒绝', () => {
    const msgOf = (v: number): string => {
      const r = normalizeSource({ ...base, bookSourceType: v })
      expect(r.ok).toBe(false)
      return r.missing.find((m) => m.field === 'bookSourceType')?.message ?? '(无)'
    }
    expect(msgOf(1)).toContain('音频')
    expect(msgOf(2)).toContain('图片')
    expect(msgOf(3)).toContain('文件')
  })
  it('非文本源即便带 ruleContent 也拒绝——不是缺不缺正文的问题，是规则体系不同', () => {
    expect(normalizeSource({ ...base, bookSourceType: 2 }).ok).toBe(false)
  })
  it('认不出的编码 → unknown 并拒绝：读不懂不等于文本', () => {
    for (const v of [4, 7] as const) {
      const r = normalizeSource({ ...base, bookSourceType: v })
      expect(r.ok).toBe(false)
      expect(r.missing.find((m) => m.field === 'bookSourceType')?.message).toContain('未知')
    }
  })
})
describe('分组拆分 splitGroups（这套导出用逗号分隔分组）', () => {
  it('splitGroups / CONTENT_KIND_OF 不对外开：消费者只有本模块', () => {
    // 两个符号只服务本模块的导入/存量收敛；矩阵的 impl 锚按符号名在剥注释后的代码里查，
    // 不依赖模块导出面。对外多开一格就是多一份可被误用的能力面。
    expect('splitGroups' in normalizeModule).toBe(false)
    expect('CONTENT_KIND_OF' in normalizeModule).toBe(false)
  })
  const groupsOf = (g: string): string[] => {
    const r = normalizeSource({ bookSourceName: 'A', bookSourceUrl: 'https://a', ruleContent: 'x', bookSourceGroup: g })
    expect(r.ok).toBe(true)
    return must(r.source, 'r 归一化后的 source').groups
  }
  it('半角逗号（这套导出的常见分隔）逐段拆开——多组源每组独立成段', () => {
    expect(groupsOf('快速书源 ⚡,通常书源 📂')).toEqual(['快速书源 ⚡', '通常书源 📂'])
    expect(groupsOf('漫画书源 🎨,特殊书源 🔞')).toEqual(['漫画书源 🎨', '特殊书源 🔞'])
  })
  it('反斜杠（书源里就这么分隔分组）与全角逗号兼容；混用亦可', () => {
    expect(groupsOf('热门\\本地')).toEqual(['热门', '本地'])
    expect(groupsOf('a，b')).toEqual(['a', 'b'])
    expect(groupsOf('a\\b,c')).toEqual(['a', 'b', 'c'])
  })
  it('trim、去空段、段内去重', () => {
    expect(groupsOf(' a , , b ')).toEqual(['a', 'b'])
    expect(groupsOf('热门,热门')).toEqual(['热门'])
  })
})
describe('名称前缀图标剥离', () => {
  const nameOf = (n: string): string => {
    const r = normalizeSource({ bookSourceName: n, bookSourceUrl: 'https://a', ruleContent: 'x' })
    expect(r.ok).toBe(true)
    return must(r.source, 'r 归一化后的 source').name
  }
  it('分组装饰前缀剥掉——图标即分组徽标，分组列已独立呈现', () => {
    expect(nameOf('⚡📂听小说APP')).toBe('听小说APP')
    expect(nameOf('🎬影视频道')).toBe('影视频道')
    expect(nameOf('  ⚡ 米读小说')).toBe('米读小说') // 前缀段含空格一并剥
  })
  it('无前缀不动；中部/尾部图标不动（保守口径：只剥前缀）', () => {
    expect(nameOf('笔趣阁')).toBe('笔趣阁')
    expect(nameOf('五一书城📖')).toBe('五一书城📖')
  })
  it('整名都是图标 → 保留原名（宁丑不空）；【】括号不剥（名字本体装饰）', () => {
    expect(nameOf('📂⚡')).toBe('📂⚡')
    expect(nameOf('【小说】书源网')).toBe('【小说】书源网')
  })
})

describe('legado 发现面（exploreUrl + ruleExplore）', () => {
  /** 发现面条目的九对「容器子字段 → 模型字段」（落位与平铺两张用例共用同一张表：逐键断言只写
   *  一处，映射表少一键、或某键落错位置都当场红）。 */
  const NINE = [
    ['bookList', 'ruleExploreList'],
    ['name', 'ruleExploreName'],
    ['author', 'ruleExploreAuthor'],
    ['bookUrl', 'ruleExploreBookUrl'],
    ['coverUrl', 'ruleExploreCoverUrl'],
    ['intro', 'ruleExploreIntro'],
    ['kind', 'ruleExploreKind'],
    ['lastChapter', 'ruleExploreLastChapter'],
    ['wordCount', 'ruleExploreWordCount'],
  ] as const
  /** 九键全非空的容器夹具（值按子字段可辨——两个不同子字段落进同一模型位也红）。 */
  const nineExplore: Record<string, string> = Object.fromEntries(NINE.map(([sub]) => [sub, `e.${sub}@text`]))
  const rulesOf = (raw: Record<string, unknown>): Record<string, string | null> => {
    const r = normalizeSource(raw)
    expect(r.ok).toBe(true)
    return must(r.source, 'r 归一化后的 source').rules as unknown as Record<string, string | null>
  }
  /** 「未支持子字段」那条聚合 warning 点名的清单（这类文案全仓只许有一条，第二条即抄本）。 */
  const unsupportedNames = (warnings: NormalizeIssue[]): string[] => {
    const aggregated = warnings.filter((w) => w.field === '(未支持子字段)')
    expect(aggregated, '未消费的子字段一条都没被点名').toHaveLength(1)
    return pick(aggregated, 0)
      .message.replace(/^已忽略不支持的子字段：/, '')
      .split('、')
  }
  const legado = {
    bookSourceName: '站点甲',
    bookSourceUrl: 'https://a.com',
    ruleContent: '@css:#c@text',
    searchUrl: '/s?q={{key}}',
    ruleBookList: '.n',
    ruleBookName: 'a@text',
    exploreUrl: '玄幻::/list/xh/{{page}}.html\n都市::/list/ds/{{page}}.html',
    ruleExplore: { bookList: '.box', name: '.t a@text', bookUrl: '.t a@href', coverUrl: '.img@src' },
  }
  it('exploreUrl 的文本档落进 ruleExploreKinds（标题与地址一起走，地址就是该类的模板）', () => {
    const r = normalizeSource(legado)
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([
      { title: '玄幻', url: '/list/xh/{{page}}.html' },
      { title: '都市', url: '/list/ds/{{page}}.html' },
    ])
    // 这一份夹具没写顶层 ruleExploreUrl：源级模板不是「解出分类入口」的副产品，得源自己声明
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreUrl).toBe(null)
  })
  it('ruleExplore 九键整套逐键落位（判据只看 bookList）', () => {
    const rules = rulesOf({ ...legado, ruleExplore: nineExplore })
    for (const [sub, field] of NINE) {
      expect(rules[field], `ruleExplore.${sub} → ${field}`).toBe(nineExplore[sub])
    }
  })
  it('整套里没写的键如实为 null（不逐字段拼半套）', () => {
    const given: Record<string, string> = { bookList: '.box', name: '.t a@text' }
    const rules = rulesOf({ ...legado, ruleExplore: given })
    for (const [sub, field] of NINE) {
      expect(rules[field], `ruleExplore.${sub} → ${field}`).toBe(given[sub] ?? null)
    }
  })
  it('平铺优先：九键共用同一把尺——平铺已占的位嵌套不覆盖，未占的位照填', () => {
    const flat: Record<string, string> = {
      ruleExploreList: 'flat.li@li',
      ruleExploreName: 'flat.name@text',
      ruleExploreKind: 'flat.kind@text',
    }
    const rules = rulesOf({ ...legado, ...flat, ruleExplore: nineExplore })
    for (const [sub, field] of NINE) {
      expect(rules[field], `ruleExplore.${sub} → ${field}`).toBe(flat[field] ?? nineExplore[sub])
    }
  })
  // 平铺优先这条尺对 `ruleExploreKinds` 同样成立：这一族里只有它是数组，故不走 `setIfVacant`，
  // 但**规则必须同一条**——无条件用派生值覆盖，等于「raw 顶层自己写了分类入口、
  // exploreUrl 却缺席或读不出」的平铺源被静默清空：书城入口当场消失，不留任何痕迹。
  it('平铺自带 ruleExploreKinds 而 exploreUrl 缺席 → 那个数组原样活着（平铺优先，九键同规则）', () => {
    const kinds = [
      { title: '玄幻', url: '/xh/{{page}}' },
      { title: '都市', url: '/ds/{{page}}' },
    ]
    const r = normalizeSource({
      bookSourceName: '平铺甲',
      bookSourceUrl: 'https://f.com',
      ruleContent: 'x',
      ruleExploreKinds: kinds,
    })
    expect(r.ok).toBe(true)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual(kinds)
  })
  it('平铺自带与 exploreUrl 派生并存 → 平铺胜（派生值只填空位，不改写在场的那一份）', () => {
    const kinds = [{ title: '平铺类', url: '/flat/{{page}}' }]
    const r = normalizeSource({ ...legado, ruleExploreKinds: kinds })
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual(kinds)
  })
  // 「在场」的尺判到**条目级**而不是只判容器：脏数组与「没写」在平铺优先这条尺上是同一种值——
  // 都不算在场，交派生值接管。只判容器就等于让 `[{}]` 这类东西进模型，而派生面读的是 `k.title`，
  // 于是一个空名分类在书城有个入口、点下去取不到任何东西（宁炸不猜：不许拿脏值冒充分类）。
  it('平铺自带的分类数组里有脏条目 → 不算在场，由 exploreUrl 派生值接管', () => {
    const r = normalizeSource({ ...legado, ruleExploreKinds: [{}, 42] })
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([
      { title: '玄幻', url: '/list/xh/{{page}}.html' },
      { title: '都市', url: '/list/ds/{{page}}.html' },
    ])
  })
  it('平铺自带脏分类而 exploreUrl 也不在 → 落空数组，脏条目一个都不进模型', () => {
    const r = normalizeSource({
      bookSourceName: '平铺乙',
      bookSourceUrl: 'https://f.com',
      ruleContent: 'x',
      ruleExploreKinds: [{}, 42, { title: '没地址的类', url: '' }, null],
    })
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([])
  })
  it('bookList 缺席即整套不用（条目规则走通用搜索面，见 bridge.hitRuleOf）', () => {
    const rules = rulesOf({ ...legado, ruleExplore: { name: '.t a@text', bookUrl: '.t a@href' } })
    for (const [sub, field] of NINE) {
      expect(rules[field], `ruleExplore.${sub} → ${field}`).toBe(null)
    }
  })
  it('ruleExplore 未消费的子字段并入既有的 unsupported 聚合点名（整套启用：映射表外那些）', () => {
    const r = normalizeSource({
      ...legado,
      ruleExplore: { bookList: '.box', name: '.t a@text', updateTime: 'x' },
    })
    expect(unsupportedNames(r.warnings)).toContain('ruleExplore.updateTime')
  })
  it('整套未启用时整块一条都不被消费——非空子字段逐条点名，空串与 false 不报', () => {
    const r = normalizeSource({
      ...legado,
      ruleExplore: { name: '.t a@text', bookUrl: '', checkKeyWord: false },
    })
    const names = unsupportedNames(r.warnings)
    expect(names).toContain('ruleExplore.name')
    expect(names).not.toContain('ruleExplore.bookUrl')
    expect(names).not.toContain('ruleExplore.checkKeyWord')
  })
  it('js 档不执行：入口如实为空并点名（宁吵不瞒，不静默当「这源没分类」）', () => {
    const r = normalizeSource({ ...legado, exploreUrl: '@js:\nresult' })
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([])
    expect(r.warnings.map((w) => w.field)).toContain('exploreUrl')
    expect(r.warnings.some((w) => w.message.includes('脚本'))).toBe(true)
  })
  it('认不出或一条都不读的 exploreUrl 形状点名，而不是当成空', () => {
    const broken = normalizeSource({ ...legado, exploreUrl: '[{坏 JSON' })
    expect(must(broken.source, 'broken 归一化后的 source').rules.ruleExploreKinds).toEqual([])
    expect(broken.warnings.some((w) => w.field === 'exploreUrl')).toBe(true)
    const unusable = normalizeSource({ ...legado, exploreUrl: '[{"title":"甲"}]' })
    expect(must(unusable.source, 'unusable 归一化后的 source').rules.ruleExploreKinds).toEqual([])
    expect(unusable.warnings.some((w) => w.field === 'exploreUrl')).toBe(true)
  })
  it('没有 exploreUrl 的源不产出任何 exploreUrl warning（搜索面源在书城只是不进城）', () => {
    const r = normalizeSource({ bookSourceName: 'B', bookSourceUrl: 'https://b.com', ruleContent: 'x' })
    expect(r.warnings.filter((w) => w.field === 'exploreUrl')).toHaveLength(0)
    expect(must(r.source, 'r 归一化后的 source').rules.ruleExploreKinds).toEqual([])
  })
})

describe('rehydrateStoredSource（存量收敛）', () => {
  it('按 raw 补推 ruleDetailInit / headerRule / bookUrlPattern，幂等', () => {
    const s = {
      ...must(
        normalizeSource({
          bookSourceName: 'A',
          bookSourceUrl: 'https://a.com',
          ruleContent: 'x',
          ruleBookInfo: { init: '@css:#ctx' },
          header: '@js:({Cookie:"x"})',
          bookUrlPattern: '/book/\\d+',
        }).source,
        '归一化结果里的 source',
      ),
      id: 's',
      status: 'unverified' as const,
      importedAt: 0,
    }
    delete (s.rules as unknown as Record<string, unknown>).ruleDetailInit
    delete (s.rules as unknown as Record<string, unknown>).headerRule
    delete (s.rules as unknown as Record<string, unknown>).bookUrlPattern
    expect(rehydrateStoredSource(s)).toBe(true)
    expect(s.rules.ruleDetailInit).toContain('#ctx')
    expect(s.rules.headerRule).toContain('Cookie')
    expect(s.rules.bookUrlPattern).toContain('/book/')
    expect(rehydrateStoredSource(s)).toBe(false)
  })

  it('大小写变体 @jS: 的 header 清空后按 raw 补回原文，幂等', () => {
    const s = {
      ...must(
        normalizeSource({
          bookSourceName: 'A',
          bookSourceUrl: 'https://a.com',
          ruleContent: 'x',
          header: '@jS:JSON.stringify({"A":"b"})',
        }).source,
        '归一化结果里的 source',
      ),
      id: 's',
      status: 'unverified' as const,
      importedAt: 0,
    }
    const rules = s.rules as unknown as Record<string, unknown>
    rules.headerRule = null
    rules.header = null
    expect(rehydrateStoredSource(s)).toBe(true)
    expect(s.rules.headerRule).toBe('@jS:JSON.stringify({"A":"b"})')
    expect(rehydrateStoredSource(s)).toBe(false)
  })

  it('kind/wordCount 只填缺席，不覆盖已有值', () => {
    const s = {
      ...must(
        normalizeSource({
          bookSourceName: 'A',
          bookSourceUrl: 'https://a.com',
          ruleContent: 'x',
          ruleSearch: { kind: '玄幻', wordCount: '1000' },
        }).source,
        '归一化结果里的 source',
      ),
      id: 's',
      status: 'unverified' as const,
      importedAt: 0,
    }
    const rules = s.rules as unknown as Record<string, unknown>
    rules.ruleKind = '已有值'
    delete rules.ruleWordCount
    rehydrateStoredSource(s)
    expect(s.rules.ruleKind).toBe('已有值')
    expect(s.rules.ruleWordCount).toBe('1000')
  })
})

// ── 对象 JSON 的宽松解析（头与 URL 选项共用）────────────────────────────
describe('parseObjectJson 的宽容边界', () => {
  it('无引号裸值：域名/版本号/标识符按字符串收（#126 UrlOption.headers 形态）', () => {
    const r = normalizeModule.parseObjectJson(
      '{packname:com.mfyueduqi.book,cnid:14001,version:5.6.0,vcode:98,platform:android,uid:90684954,appname:aks,oscode:28,channelId:14001}',
    )
    expect(r).toEqual({
      packname: 'com.mfyueduqi.book',
      cnid: 14001,
      version: '5.6.0',
      vcode: 98,
      platform: 'android',
      uid: 90684954,
      appname: 'aks',
      oscode: 28,
      channelId: 14001,
    })
  })
  it('裸值里的 true/false/null 与纯数字保留字面类型；嵌套对象/数组照常', () => {
    expect(normalizeModule.parseObjectJson('{a:true,b:false,c:null,d:1.5,e:01}')).toEqual({
      a: true,
      b: false,
      c: null,
      d: 1.5,
      e: '01',
    })
    expect(normalizeModule.parseObjectJson('{o:{ip:1.2.3.4},arr:[1,android,{{k}}]}')).toEqual({
      o: { ip: '1.2.3.4' },
      arr: [1, 'android', '{{k}}'],
    })
  })
  it('真正非法语法仍拒绝（不猜结构）：缺逗号、值缺失、引号截断', () => {
    expect(normalizeModule.parseObjectJson('{a:1 b:2}')).toBeUndefined()
    expect(normalizeModule.parseObjectJson('{a:}')).toBeUndefined()
    expect(normalizeModule.parseObjectJson('{a:"x}')).toBeUndefined()
    expect(normalizeModule.parseObjectJson('{a:1,,b:2}')).toBeUndefined()
  })
})
