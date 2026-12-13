import { describe, expect, it } from 'vitest'
import * as cheerio from 'cheerio'
import type { Element } from 'domhandler'
import { combine, reverseList } from '@dsh-novel/engine/combine.js'
import type { EngineValue } from '@dsh-novel/engine/types.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'

describe('|| 首个非空', () => {
  it('miss 跳过，空 list 跳过', () => {
    expect(
      combine(
        [
          { kind: 'miss', detail: 'x' },
          { kind: 'value', text: '乙' },
        ],
        'first',
      ),
    ).toEqual({ kind: 'value', text: '乙' })
    expect(
      combine(
        [
          { kind: 'list', items: [] },
          { kind: 'value', text: '乙' },
        ],
        'first',
      ),
    ).toEqual({ kind: 'value', text: '乙' })
  })
  it('全 miss → miss', () => {
    expect(
      combine(
        [
          { kind: 'miss', detail: 'a' },
          { kind: 'miss', detail: 'b' },
        ],
        'first',
      ).kind,
    ).toBe('miss')
  })
  it('全空 list（无 miss）→ 空 list，不折叠成 miss', () => {
    expect(
      combine(
        [
          { kind: 'list', items: [] },
          { kind: 'list', items: [] },
        ],
        'first',
      ),
    ).toEqual({ kind: 'list', items: [] })
  })
  it('matches 透传', () => {
    const m: EngineValue = { kind: 'matches', rows: [['a', 'b']] }
    expect(combine([{ kind: 'miss', detail: 'x' }, m], 'first')).toEqual(m)
  })
})

describe('&& 合并', () => {
  it('全 value → \\n 连接的 value', () => {
    expect(
      combine(
        [
          { kind: 'value', text: '甲' },
          { kind: 'value', text: '乙' },
        ],
        'and',
      ),
    ).toEqual({ kind: 'value', text: '甲\n乙' })
  })
  it('混合 → 摊平 list；miss 分支静默跳过（&& 是多规则取并集，非全命中）', () => {
    expect(
      combine(
        [
          { kind: 'value', text: '甲' },
          { kind: 'list', items: ['乙', '丙'] },
        ],
        'and',
      ),
    ).toEqual({ kind: 'list', items: ['甲', '乙', '丙'] })
    // miss 分支不参与合并（空结果不入合并集）
    expect(
      combine(
        [
          { kind: 'value', text: '甲' },
          { kind: 'miss', detail: 'x' },
        ],
        'and',
      ),
    ).toEqual({ kind: 'value', text: '甲' })
  })
  it('全 miss/空 → miss', () => {
    expect(
      combine(
        [
          { kind: 'miss', detail: 'a' },
          { kind: 'list', items: [] },
        ],
        'and',
      ).kind,
    ).toBe('miss')
  })
  it('matches 透传（不摊平、不丢弃）', () => {
    const m: EngineValue = { kind: 'matches', rows: [['a', 'b']] }
    expect(combine([m], 'and')).toEqual(m)
  })
  it('多分支混合 matches → UnsupportedRuleError（宁炸不猜，不得用 Miss 冒充失败）', () => {
    const m: EngineValue = { kind: 'matches', rows: [['a', 'b']] }
    expect(() => combine([m, m], 'and')).toThrow(UnsupportedRuleError)
  })
  it('&& 列表用途合并节点集，不再把节点丢成空列表', () => {
    // 列表用途下每个分支产出节点集，`&&` 是**并集** —— 节点是**在场的数据**。
    // 节点分支与 value/list 同为在场数据，合并里必须各计一份。
    // 回归钉子：漏算节点分支时，`tag.li&&tag.ul`（3 个 li + 1 个 ul）合并成空 List
    // ⇒ 目录整块消失，且不带任何错误。
    const $ = cheerio.load('<ul><li>A</li><li>B</li><li>C</li></ul>')
    const a: EngineValue = { kind: 'nodes', nodes: $('li') }
    const b: EngineValue = { kind: 'nodes', nodes: $('ul') }
    const v = combine([a, b], 'and', { usage: 'list' })
    expect(v.kind).toBe('nodes')
    if (v.kind !== 'nodes') return
    expect(v.nodes.toArray().map((n) => (n as Element).name)).toEqual(['li', 'li', 'li', 'ul'])
  })
  it('&& 列表用途混节点与字符串 → UnsupportedRuleError（宁炸，不静默丢其中一侧）', () => {
    const $ = cheerio.load('<ul><li>A</li></ul>')
    expect(() =>
      combine(
        [
          { kind: 'nodes', nodes: $('li') },
          { kind: 'value', text: '乙' },
        ],
        'and',
        { usage: 'list' },
      ),
    ).toThrow(UnsupportedRuleError)
  })
})

describe('%% 交叉合并', () => {
  it('驱动长度 = **首个参与分支**的长度，更长分支的尾项不产出', () => {
    // 改这里注意：驱动长度只看第一支，别按最长支循环（那会把 b2x 也带出来）。
    // 尾项**被丢弃**——交叉合并的产物长度由第一支决定，这是规则作者用来对齐条数的机制。
    const v = combine(
      [
        { kind: 'list', items: ['a1', 'a2'] },
        { kind: 'list', items: ['b1', 'b2', 'b2x'] },
        { kind: 'list', items: ['c1'] },
      ],
      'zip',
    )
    expect(v).toEqual({ kind: 'list', items: ['a1', 'b1', 'c1', 'a2', 'b2'] })
  })
  it('首支为空时由下一个非空支驱动（取值路径 results 只收非空分支）', () => {
    expect(
      combine(
        [
          { kind: 'list', items: [] },
          { kind: 'list', items: ['b1', 'b2'] },
          { kind: 'value', text: 'c1' },
        ],
        'zip',
      ),
    ).toEqual({ kind: 'list', items: ['b1', 'c1', 'b2'] })
  })
  it('列表用途：节点集交叉合并后仍是节点集；首支为空 ⇒ 整体为空', () => {
    const $ = cheerio.load(
      '<ul><li class="a">A1</li><li class="a">A2</li><li class="b">B1</li><li class="b">B2</li></ul>',
    )
    const v = combine(
      [
        { kind: 'nodes', nodes: $('li.a') },
        { kind: 'nodes', nodes: $('li.b') },
      ],
      'zip',
      { usage: 'list' },
    )
    expect(v.kind).toBe('nodes')
    if (v.kind !== 'nodes') return
    expect(v.nodes.toArray().map((n) => $(n).text())).toEqual(['A1', 'B1', 'A2', 'B2'])
    // 列表用途把**每个**分支结果都收进集（空的也收），驱动长度取首支
    const emptyFirst = combine(
      [
        { kind: 'nodes', nodes: $('li.nope') },
        { kind: 'nodes', nodes: $('li.b') },
      ],
      'zip',
      { usage: 'list' },
    )
    expect(emptyFirst.kind).toBe('miss')
  })
  it('miss 分支静默跳过（只有非空分支参与交叉）', () => {
    expect(
      combine(
        [
          { kind: 'list', items: ['a'] },
          { kind: 'miss', detail: 'x' },
        ],
        'zip',
      ),
    ).toEqual({ kind: 'list', items: ['a'] })
  })
  it('全 miss → miss', () => {
    expect(
      combine(
        [
          { kind: 'miss', detail: 'a' },
          { kind: 'miss', detail: 'b' },
        ],
        'zip',
      ).kind,
    ).toBe('miss')
  })
  it('zip 遇 matches（AllInOne 2-D）→ UnsupportedRuleError（宁炸不猜）', () => {
    expect(() =>
      combine(
        [
          { kind: 'list', items: ['a'] },
          { kind: 'matches', rows: [['x']] },
        ],
        'zip',
      ),
    ).toThrow(UnsupportedRuleError)
  })
})

describe('反序', () => {
  it('list 反序，value 不动', () => {
    expect(reverseList({ kind: 'list', items: ['a', 'b', 'c'] })).toEqual({ kind: 'list', items: ['c', 'b', 'a'] })
    expect(reverseList({ kind: 'value', text: 'x' })).toEqual({ kind: 'value', text: 'x' })
  })
  it('matches 行反序，miss 原样', () => {
    expect(reverseList({ kind: 'matches', rows: [['a'], ['b']] })).toEqual({ kind: 'matches', rows: [['b'], ['a']] })
    expect(reverseList({ kind: 'miss', detail: 'x' })).toEqual({ kind: 'miss', detail: 'x' })
  })
  it('nodes 节点集反序', () => {
    const $ = cheerio.load('<ul><li id="a">一</li><li id="b">二</li><li id="c">三</li></ul>')
    const v = reverseList({ kind: 'nodes', nodes: $('li') })
    expect(v.kind).toBe('nodes')
    if (v.kind !== 'nodes') return
    expect(v.nodes.toArray().map((n) => (n as Element).attribs.id)).toEqual(['c', 'b', 'a'])
  })
})
