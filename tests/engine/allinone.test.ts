import { describe, expect, it } from 'vitest'
import { evalAllInOne } from '@dsh-novel/engine/allinone.js'
import { engineValueToString, engineValueToStrings } from '@dsh-novel/engine/js-utils.js'
import { RuleEvalError } from '@dsh-novel/engine/errors.js'
import { pick } from '../support/fixture.js'
import { rowsOf } from './value.js'

const L = { segmentIndex: 0, segmentRaw: ':pattern' }

const tocHtml = `<a href="/read/30394_20940996.html">第一章 初入江湖</a>
<a href="/read/30394_20940997.html">第二章 风云再起</a>`

describe('AllInOne 整页正则（二维产物不压平）', () => {
  it('二维捕获：条目×(group 0 + 组 1..n)，不压平', () => {
    const v = evalAllInOne(
      { kind: 'allinone', pattern: 'href="(/read[^"]*html)">([^<]*)', flags: '' },
      tocHtml,
      L,
      'toc',
    )
    expect(v).toEqual({
      kind: 'matches',
      rows: [
        ['href="/read/30394_20940996.html">第一章 初入江湖', '/read/30394_20940996.html', '第一章 初入江湖'],
        ['href="/read/30394_20940997.html">第二章 风云再起', '/read/30394_20940997.html', '第二章 风云再起'],
      ],
    })
  })

  it('未参与的捕获组落空串（不是 undefined）——`$n` 绑定要拿到可拼接的串', () => {
    // 可选组 `(isvip)?` 第二行不参与：不参与时给空串是另一种口径，本仓 JS 求值给 undefined——
    // 行绑定统一收成空串，`$n` 拿到的才是可拼接的串。
    const v = evalAllInOne(
      { kind: 'allinone', pattern: '(\\d+)" class="(isvip)?[^"]*name[^>]*>([^<]*)', flags: '' },
      '7" class="isvip name">第一章< 8" class=" name">第二章<',
      L,
      'toc',
    )
    expect(rowsOf(v)).toEqual([
      ['7" class="isvip name">第一章', '7', 'isvip', '第一章'],
      ['8" class=" name">第二章', '8', '', '第二章'],
    ])
  })

  it('零匹配 → 空 list（不是 miss）', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: 'href="(/zzz[^"]*)">([^<]*)', flags: '' }, tocHtml, L, 'toc')
    expect(v).toEqual({ kind: 'list', items: [] })
  })

  // 正则必须用 \d+_\d+ 才拿到完整 id：\d{4}_\d+ 只匹配到 '0394_20940996'（前半截断）
  // 本用例保留原意（无捕获组 → 单元素行 [full]）
  it('无捕获组 → 单元素行', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: '\\d+_\\d+', flags: '' }, tocHtml, L, 'toc')
    expect(rowsOf(v)).toEqual([['30394_20940996'], ['30394_20940997']])
  })

  it('AllInOne 值走 js 宿主面：整段（group 0）排在每行最前——第三读侧的现状钉子', () => {
    // 行含 group 0 之后，沙箱的串化读侧会把整段一起序列化；服务面的条目取值走 rowParts 剥掉
    // （`tests/server/services/reading/toc-allinone.test.ts` 钉着那一半）。两侧不同形是有意的：整段只供字段规则
    // 的 `$n` 绑定。**这条只钉本仓现状**——js 面该不该剥尚无定论，改它之前先核对 `getAll`
    // 返回值形状（口径住矩阵行 a-allinone-group-zero）。
    const v = evalAllInOne(
      { kind: 'allinone', pattern: 'href="(/read[^"]*html)">([^<]*)', flags: '' },
      tocHtml,
      L,
      'toc',
    )
    expect(engineValueToString(v)).toBe(
      [
        'href="/read/30394_20940996.html">第一章 初入江湖\t/read/30394_20940996.html\t第一章 初入江湖',
        'href="/read/30394_20940997.html">第二章 风云再起\t/read/30394_20940997.html\t第二章 风云再起',
      ].join('\n'),
    )
    const lines = engineValueToStrings(v)
    expect(lines).toHaveLength(2)
    expect(pick(lines, 0).startsWith('href="'), '整段没排在最前——读侧形状变了，先回矩阵行改口径再动代码').toBe(true)
  })

  it('零长度匹配强制前进，不死循环', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: 'x*', flags: '' }, 'axb', L, 'content')
    expect(rowsOf(v)).toEqual([[''], ['x'], [''], ['']])
  })

  it('非法正则 → RuleEvalError（hits=0，段级定位，消息含坏 pattern）', () => {
    expect(() => evalAllInOne({ kind: 'allinone', pattern: '(', flags: '' }, tocHtml, L, 'toc')).toThrow(RuleEvalError)
    try {
      evalAllInOne({ kind: 'allinone', pattern: '(', flags: '' }, tocHtml, L, 'toc')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(RuleEvalError)
      expect((e as RuleEvalError).hits).toBe(0)
      expect((e as Error).message).toContain('(')
    }
  })

  it('多阶段 &&：非末段把该阶段 group(0) 顺序拼接后递归到下一段（末段每匹配一行）', () => {
    const page =
      '<dt>正文卷</dt><dl><dd><a href ="/read/1.html">第一章</a></dd><dd><a href ="/read/2.html">第二章</a></dd></dl>'
    const v = evalAllInOne(
      { kind: 'allinone', pattern: '正文卷[\\s\\S]*?/dl&&href ="([^"]+)">([^<]+)', flags: '' },
      page,
      L,
      'toc',
    )
    expect(rowsOf(v)).toEqual([
      ['href ="/read/1.html">第一章', '/read/1.html', '第一章'],
      ['href ="/read/2.html">第二章', '/read/2.html', '第二章'],
    ])
  })

  it('多阶段 &&：非末段多匹配按文档序拼接后进下一段，末段行序与行数不变', () => {
    // 首段命中两处（两个「正文卷」区块）：`rows.map(r => r[0] ?? '').join('')` 的拼接序若反了，
    // 末段行序会倒；若漏掉其中一段，行数会少——这条钉住「多匹配拼接」而不是只有单匹配的既有用例。
    const page =
      '<dt>正文卷</dt><dl><dd><a href ="/read/1.html">第一章</a></dd></dl>' +
      '<dt>正文卷</dt><dl><dd><a href ="/read/2.html">第二章</a></dd></dl>'
    const v = evalAllInOne(
      { kind: 'allinone', pattern: '正文卷[\\s\\S]*?/dl&&href ="([^"]+)">([^<]+)', flags: '' },
      page,
      L,
      'toc',
    )
    expect(rowsOf(v)).toEqual([
      ['href ="/read/1.html">第一章', '/read/1.html', '第一章'],
      ['href ="/read/2.html">第二章', '/read/2.html', '第二章'],
    ])
  })

  it('阶段链短路：非末段零匹配 → 空 list（不把空串喂给下一段正则）', () => {
    const v = evalAllInOne({ kind: 'allinone', pattern: '不存在[\\s\\S]*&&href', flags: '' }, 'x', L, 'toc')
    expect(v).toEqual({ kind: 'list', items: [] })
  })

  it('裸切后零阶段（pattern 只是 `&&`）→ RuleEvalError，不静默空 List', () => {
    // 「宁炸不猜」：阶段链一次都没跑时给空 List 等于把「规则写坏」写成「没有条目」。现库同类规则 0 条
    // （2026-12-05 解析面普查），升级不误伤既有形态。
    const err = (() => {
      try {
        evalAllInOne({ kind: 'allinone', pattern: '&&', flags: '' }, tocHtml, L, 'toc')
      } catch (e) {
        return e
      }
      return null
    })()
    expect(err).toBeInstanceOf(RuleEvalError)
    expect((err as RuleEvalError).hits).toBe(0)
    expect((err as RuleEvalError).segmentIndex).toBe(0)
    expect((err as Error).message).toContain('没有可执行阶段')
  })

  it('阶段切分是裸切：`&&` 一律分段（不做字符类/引号保护）', () => {
    // 词法感知的切分会把整串当一个正则并命中页面的「甲&&乙」；裸切时阶段1在阶段0的 group0（"甲"）上搜不到「乙」
    const v = evalAllInOne({ kind: 'allinone', pattern: '甲&&乙', flags: '' }, '甲&&乙', L, 'toc')
    expect(v).toEqual({ kind: 'list', items: [] })
  })
})

describe('AllInOne 死线（灾难回溯）', () => {
  it('合法但病态的整页正则 → RuleEvalError（不再钉住主线程）', () => {
    const err = (() => {
      try {
        evalAllInOne({ kind: 'allinone', pattern: '^(?:a+)+$', flags: '' }, `${'a'.repeat(40)}b`, L, 'toc')
      } catch (e) {
        return e
      }
      return null
    })()
    expect(err).toBeInstanceOf(RuleEvalError)
    expect((err as RuleEvalError).message).toContain('求值超时')
  })
})
