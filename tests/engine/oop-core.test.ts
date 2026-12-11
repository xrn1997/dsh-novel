import { describe, expect, it } from 'vitest'
import { RuleCompiler } from '@dsh-novel/engine/compiler.js'
import { RuleEvaluator, SegmentRegistry, type SegmentEvaluator } from '@dsh-novel/engine/evaluator.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { scanTemplateSegments } from '@dsh-novel/engine/template.js'

describe('OOP 引擎内核：RuleCompiler / SegmentRegistry / RuleEvaluator', () => {
  it('RuleCompiler：LRU 缓存命中返回同一 AST、淘汰最久未使用、非法规则不入缓存', () => {
    const compiler = new RuleCompiler(2)
    const a1 = compiler.compile('div.a@text', 'search', 'value')
    const a2 = compiler.compile('div.a@text', 'search', 'value')
    expect(a2).toBe(a1)
    expect(compiler.size).toBe(1)

    compiler.compile('div.b@text', 'search', 'value')
    // 再次命中 a，把 b 挤成最久未用
    expect(compiler.compile('div.a@text', 'search', 'value')).toBe(a1)
    compiler.compile('div.c@text', 'search', 'value')
    expect(compiler.size).toBe(2)
    // a 仍在缓存、b 已被淘汰
    expect(compiler.compile('div.a@text', 'search', 'value')).toBe(a1)

    expect(() => compiler.compile('bad:unknown:rule', 'toc', 'list')).toThrow(UnsupportedRuleError)
    expect(compiler.size).toBe(2)
  })

  it('SegmentRegistry：可注册自定义 SegmentEvaluator 扩展或覆盖段求值行为', async () => {
    const customGetVar: SegmentEvaluator<'getvar'> = {
      kind: 'getvar',
      evaluate(seg) {
        return { kind: 'value', text: `custom:${seg.name}` }
      },
    }
    const registry = SegmentRegistry.createDefault().register(customGetVar)
    const evaluator = new RuleEvaluator(new RuleCompiler(), registry)
    const out = await evaluator.evaluate('@get:{token}', { baseUrl: 'https://x.test' }, 'rule', 'value')
    expect(out).toEqual({ kind: 'value', text: 'custom:token' })
  })

  it('编译入口：JSON 条目 name@put:{nid:nid} 与过滤器内部 &&', async () => {
    const evaluator = new RuleEvaluator()
    const vars: Record<string, string> = {}
    const out = await evaluator.evaluate(
      'name@put:{nid:nid}',
      { html: JSON.stringify({ name: '书甲', nid: '42' }), baseUrl: 'https://x.test', vars },
      'search',
      'value',
    )
    expect(out).toEqual({ kind: 'value', text: '书甲' })
    expect(vars.nid).toBe('42')

    const filtered = await evaluator.evaluate(
      '$.items[?(@.ok && @.score>5)].name',
      {
        json: {
          items: [
            { ok: true, score: 8, name: '命中' },
            { ok: true, score: 2, name: '落选' },
          ],
        },
        baseUrl: 'https://x.test',
      },
      'search',
      'list',
    )
    expect(filtered).toEqual({ kind: 'value', text: '命中' })
  })

  it('scanTemplateSegments：正确扫描多行含 ${…} 模板字面量的 {{…}} URL 模板', () => {
    const tpl = 'https://api.example.com/s?x={{\nconst a = 1;\n`${a}-${key}`\n}}&p={{page}}'
    const segs = scanTemplateSegments(tpl)
    const exprs = segs
      .filter((s): s is Extract<typeof s, { kind: 'expr' }> => s.kind === 'expr')
      .map((s) => s.expr.trim())
    expect(exprs).toEqual(['const a = 1;\n`${a}-${key}`', 'page'])
  })

  it('隐式 JSONPath 与 JSON 裸词：.[?(…)]、<js>…</js>\\nlist[*] 与 id<js>…</js>', async () => {
    const evaluator = new RuleEvaluator()
    expect(
      await evaluator.evaluate(
        '.[?(@.bookName)]||.[?(@.title)]',
        { html: JSON.stringify([{ bookName: '书旗书' }]), baseUrl: 'https://x.test' },
        'search',
        'list',
      ),
    ).toEqual({
      kind: 'list',
      items: [JSON.stringify({ bookName: '书旗书' })],
    })

    expect(
      await evaluator.evaluate(
        '<js>JSON.stringify({ list: [{ n: "a" }, { n: "b" }] })</js>\nlist[*]',
        { html: '{}', baseUrl: 'https://x.test' },
        'search',
        'list',
      ),
    ).toEqual({
      kind: 'list',
      items: ['{"n":"a"}', '{"n":"b"}'],
    })

    expect(
      await evaluator.evaluate(
        'id<js>"u/" + result</js>',
        { html: JSON.stringify({ id: 9 }), baseUrl: 'https://x.test' },
        'search',
        'value',
      ),
    ).toEqual({
      kind: 'value',
      text: 'u/9',
    })

    expect(
      await evaluator.evaluate(
        "@onclick@js:result.match(/\\('(.*?)', '', ''\\)/)[1]",
        {
          html: "<div class=\"v-list-item flex\" onclick=\"newWebView('/b/234569.html', '', '')\">x</div>",
          baseUrl: 'https://x.test',
        },
        'search',
        'value',
      ),
    ).toEqual({ kind: 'value', text: '/b/234569.html' })

    expect(
      await evaluator.evaluate(
        'bookId@js:"https://x/" + result',
        { html: JSON.stringify({ bookId: 42 }), baseUrl: 'https://x.test' },
        'search',
        'value',
      ),
    ).toEqual({
      kind: 'value',
      text: 'https://x/42',
    })

    expect(
      await evaluator.evaluate(
        'a@js:result.attr("href")',
        { html: '<div><a href="/x">t</a></div>', baseUrl: 'https://x.test' },
        'search',
        'value',
      ),
    ).toEqual({ kind: 'value', text: '/x' })
  })
})
