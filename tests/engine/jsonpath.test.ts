import { describe, expect, it } from 'vitest'
import { evalJsonPath } from '@dsh-novel/engine/jsonpath.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'

const L = { segmentIndex: 0, segmentRaw: '$' }

describe('JSONPath 子集', () => {
  const data = { title: '凡人修仙传', info: { Datas: [{ n: '一' }, { n: '二' }] }, chapters: ['c1', 'c2', 'c3'] }

  it('点路径与标量 → Value', () => {
    expect(evalJsonPath('$.title', data, L, 'search')).toEqual({ kind: 'value', text: '凡人修仙传' })
  })

  it('下标与切片（半开区间，含负数从尾数）', () => {
    expect(evalJsonPath('$.chapters[0]', data, L, 'toc')).toEqual({ kind: 'value', text: 'c1' })
    expect(evalJsonPath('$.chapters[-1]', data, L, 'toc')).toEqual({ kind: 'value', text: 'c3' })
    expect(evalJsonPath('$.chapters[1:3]', data, L, 'toc')).toEqual({ kind: 'list', items: ['c2', 'c3'] })
    expect(evalJsonPath('$.chapters[-2:]', data, L, 'toc')).toEqual({ kind: 'list', items: ['c2', 'c3'] })
    expect(evalJsonPath('$.chapters[-2:-1]', data, L, 'toc')).toEqual({ kind: 'list', items: ['c2'] })
    expect(evalJsonPath('$.chapters[*]', data, L, 'toc')).toEqual({ kind: 'list', items: ['c1', 'c2', 'c3'] })
    // 取位失败 → Miss（与选择段 reducePicked 同口径）：切片裁空 / 下标越界（含负越界）
    expect(evalJsonPath('$.chapters[5:9]', data, L, 'toc').kind).toBe('miss')
    expect(evalJsonPath('$.chapters[9]', data, L, 'toc').kind).toBe('miss')
    expect(evalJsonPath('$.chapters[-9]', data, L, 'toc').kind).toBe('miss')
    // 对通配/切片打在非数组上 → 零命中 Miss
    expect(evalJsonPath('$.title[*]', data, L, 'toc').kind).toBe('miss')
  })

  it('数组对象元素 JSON.stringify', () => {
    expect(evalJsonPath('$.info.Datas', data, L, 'search')).toEqual({
      kind: 'list',
      items: ['{"n":"一"}', '{"n":"二"}'],
    })
  })

  it('递归下降 $..n 按序收集', () => {
    expect(evalJsonPath('$..n', data, L, 'search')).toEqual({ kind: 'list', items: ['一', '二'] })
  })

  it('递归过滤包含数组标量，每个候选只判一次，空数组仍是空列表', () => {
    const books = { titles: ['一', '二'], nested: [{ titles: [null, '三', 4, false] }] }
    const read = (path: string) => evalJsonPath(path, books, L, 'search')
    expect(read('$.titles[?(@ == "二")]')).toEqual({ kind: 'list', items: ['二'] })
    expect(read('$..[?(@ == "二")]')).toEqual({ kind: 'list', items: ['二'] })
    expect(read('$..[?(@ === "三" || @ === 4 || @ === false)]')).toEqual({ kind: 'list', items: ['三', '4', 'false'] })
    expect(read('$..[?(@.titles)]')).toEqual({
      kind: 'list',
      items: [JSON.stringify(books), JSON.stringify(books.nested[0])],
    })
    expect(evalJsonPath('$..[?(@ == "二")]', [], L, 'search')).toEqual({ kind: 'list', items: [] })
  })

  it('带引号和反斜杠的属性键在直接路径、过滤器和递归路径中同义', () => {
    const row = { "book's_title": '甲', 'a"b\\c': '乙' }
    const read = (path: string) => evalJsonPath(path, { rows: [row] }, L, 'search')
    expect(read(`$.rows[0]['book\\'s_title']`)).toEqual({ kind: 'value', text: '甲' })
    expect(read(`$.rows[?(@['book\\'s_title'] == "甲")]["a\\"b\\\\c"]`)).toEqual({ kind: 'value', text: '乙' })
    expect(read(`$..['book\\'s_title']`)).toEqual({ kind: 'value', text: '甲' })
    expect(() => read(`$.rows[0]['a','b']`)).toThrow(UnsupportedRuleError)
  })

  it('零命中 → Miss；空数组 → 空 list', () => {
    expect(evalJsonPath('$.nope', data, L, 'search').kind).toBe('miss')
    expect(evalJsonPath('$.emptyArr', { emptyArr: [] }, L, 'search')).toEqual({ kind: 'list', items: [] })
  })

  it('取到 null → Miss', () => {
    expect(evalJsonPath('$.title', { title: null }, L, 'search').kind).toBe('miss')
  })

  it('脚本表达式 → UnsupportedRuleError', () => {
    expect(() => evalJsonPath('$.chapters[(@.length-1)]', data, L, 'toc')).toThrow(UnsupportedRuleError)
  })

  it('过滤器 [?(…)]：存在性 / 比较 / 正则 / 布尔组合与嵌套下降', () => {
    const books = {
      data: {
        list: [
          { novelName: '诡秘之主', volume: false, score: 9.8, tag: '玄幻' },
          { novelName: '', volume: true, score: 6.0, tag: '都市' },
          { title: '无名书', volume: false, score: 8.5, tag: '科幻-硬核' },
        ],
        nested: { deep: [{ novelName: '深层书目', ok: true }] },
      },
    }
    expect(evalJsonPath('$.data.list[?(@.novelName)].novelName', books, L, 'search')).toEqual({
      kind: 'value',
      text: '诡秘之主',
    })
    expect(evalJsonPath('$.data.list[?(@.novelName)]', books, L, 'search')).toEqual({
      kind: 'list',
      items: [JSON.stringify({ novelName: '诡秘之主', volume: false, score: 9.8, tag: '玄幻' })],
    })
    expect(evalJsonPath('$.data.list[?(@.volume==false && @.score>=8.5)].tag', books, L, 'search')).toEqual({
      kind: 'list',
      items: ['玄幻', '科幻-硬核'],
    })
    expect(evalJsonPath('$.data.list[?(@.tag =~ /^科幻/ || !@.volume)].novelName', books, L, 'search')).toEqual({
      kind: 'value',
      text: '诡秘之主',
    })
    expect(evalJsonPath('$..[?(@.novelName)].novelName', books, L, 'search')).toEqual({
      kind: 'list',
      items: ['诡秘之主', '深层书目'],
    })
    expect(evalJsonPath("$['data']['list'][0]['novelName']", books, L, 'search')).toEqual({
      kind: 'value',
      text: '诡秘之主',
    })
    expect(evalJsonPath('$.data.nested..*', { data: { nested: { a: 1, b: [2, 3] } } }, L, 'search')).toEqual({
      kind: 'list',
      items: ['1', '[2,3]', '2', '3'],
    })
    expect(() =>
      evalJsonPath('$.items[?(@.tag =~ /(a+)+$/)]', { items: [{ tag: 'a'.repeat(32) + '!' }] }, L, 'search'),
    ).toThrow()
  })

  it('过滤器正则的 Java 行内标志经唯一构造口归一化（字面量与字符串两种操作数形态）', () => {
    const books = { data: { list: [{ tag: '科幻-硬核' }, { tag: 'SciFi' }, { tag: '玄幻' }] } }
    // 单条命中按既有取位口径给 Value（不是 List）
    expect(evalJsonPath('$.data.list[?(@.tag =~ /(?i)^scifi/)].tag', books, L, 'search')).toEqual({
      kind: 'value',
      text: 'SciFi',
    })
    expect(evalJsonPath('$.data.list[?(@.tag =~ "(?i)^科幻")].tag', books, L, 'search')).toEqual({
      kind: 'value',
      text: '科幻-硬核',
    })
    // 只剩行内标志组（归一化后为空）：如实报非法，不编译成空正则让过滤器全通过
    expect(() => evalJsonPath('$.data.list[?(@.tag =~ /(?i)/)]', books, L, 'search')).toThrow(UnsupportedRuleError)
  })

  it('@ / & 特殊符号 → UnsupportedRuleError', () => {
    expect(() => evalJsonPath('@.title', data, L, 'search')).toThrow(UnsupportedRuleError)
    expect(() => evalJsonPath('$.chapters.&', data, L, 'toc')).toThrow(UnsupportedRuleError)
  })

  it('无点下标与尾通配（冗余点 .[*]）', () => {
    expect(evalJsonPath('$.chapterInfo.chapters.[*]', { chapterInfo: { chapters: ['x'] } }, L, 'toc')).toEqual({
      kind: 'list',
      items: ['x'],
    }) // 允许 `.[*]` 的冗余点
  })

  it('属性通配 .*（$.data.* / $.comics.*——对象取全部值、数组取全部元素）', () => {
    expect(evalJsonPath('$.data.*', { data: { a: 'x', b: 'y' } }, L, 'search')).toEqual({
      kind: 'list',
      items: ['x', 'y'],
    })
    expect(evalJsonPath('$.comics.*', { comics: ['c1', 'c2'] }, L, 'search')).toEqual({
      kind: 'list',
      items: ['c1', 'c2'],
    })
    // 零命中（data 缺失）→ Miss，不误产
    expect(evalJsonPath('$.data.*', { other: 1 }, L, 'search').kind).toBe('miss')
  })

  it('裸 $ → 数据本身', () => {
    expect(evalJsonPath('$', 'plain', L, 'search')).toEqual({ kind: 'value', text: 'plain' })
    expect(evalJsonPath('$', ['a', 'b'], L, 'search')).toEqual({ kind: 'list', items: ['a', 'b'] })
  })

  it('裸路径按 $ 根归一（JSON 模式的有意放宽）', () => {
    expect(evalJsonPath('data[*]', { data: ['a', 'b'] }, L, 'search')).toEqual({ kind: 'list', items: ['a', 'b'] })
    expect(evalJsonPath('.data[*]', { data: ['a'] }, L, 'search')).toEqual({ kind: 'list', items: ['a'] })
    expect(evalJsonPath('data.name', { data: { name: 'A' } }, L, 'search')).toEqual({ kind: 'value', text: 'A' })
  })

  // Jayway 的归一：不以 `$`/`@` 开头的路径前缀 `"$."`，故 `.BookCard` = `$..BookCard`（递归下降），
  // `.data[*]` = `$..data[*]`。显式写 `$.` 的路径不受影响（`$.chapterInfo.chapters.[*]` 的尾通配照旧）。
  it('前导单点等同递归下降（Jayway 归一）：嵌套字段不再零命中', () => {
    expect(evalJsonPath('.data[*]', { nested: { data: ['WRONG'] }, data: ['RIGHT'] }, L, 'search')).toEqual({
      kind: 'list',
      items: ['WRONG', 'RIGHT'],
    })
    expect(evalJsonPath('.BookCard', { data: [{ BookCard: 'x' }] }, L, 'search')).toEqual({
      kind: 'list',
      items: ['x'],
    })
    expect(evalJsonPath('.[?(@.bookName)]', { data: [{ bookName: '书旗书' }] }, L, 'search')).toEqual({
      kind: 'list',
      items: [JSON.stringify({ bookName: '书旗书' })],
    })
    expect(evalJsonPath('$.data[*]', { nested: { data: ['WRONG'] }, data: ['RIGHT'] }, L, 'search')).toEqual({
      kind: 'list',
      items: ['RIGHT'],
    })
  })

  it('过滤器边界：g 标志不跨项串状态、字符类含 / 不截断、缺失/null 大小比较恒假、不读原型链', () => {
    const items = {
      list: [
        { name: 'a/book', score: 10 },
        { name: 'b/book', score: 3 },
        { name: 'c-other', score: null },
        { name: 'd/book' },
      ],
    }
    expect(evalJsonPath('$.list[?(@.name =~ /book/g)].name', items, L, 'search')).toEqual({
      kind: 'list',
      items: ['a/book', 'b/book', 'd/book'],
    })
    expect(evalJsonPath('$.list[?(@.name =~ /[/]book/)].name', items, L, 'search')).toEqual({
      kind: 'list',
      items: ['a/book', 'b/book', 'd/book'],
    })
    expect(evalJsonPath('$.list[?(@.score > 5)].name', items, L, 'search')).toEqual({ kind: 'value', text: 'a/book' })
    expect(evalJsonPath('$.list[?(@.score <= 999)].name', items, L, 'search')).toEqual({
      kind: 'list',
      items: ['a/book', 'b/book'],
    })
    expect(evalJsonPath('$.toString', items, L, 'search').kind).toBe('miss')
    expect(evalJsonPath('$.list[?(@.constructor)].name', items, L, 'search')).toEqual({ kind: 'list', items: [] })
  })
})
