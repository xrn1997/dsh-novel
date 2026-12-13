import { describe, expect, it } from 'vitest'
import { evaluate, evaluateWithTrace } from '@dsh-novel/engine/evaluate.js'
import { pick } from '../support/fixture.js'

/**
 * 同步环路真实覆盖：「evaluate → evalJs → java.getString → evaluateRef(真身)
 * → runParsedSync」整环经真 evaluateRef 走通（js-sandbox.test.ts 注入假回调，到不了这里）。
 * 本文件用 evaluate() 直接跑真环路，钉住同步 runner 的语义，改 runner 时以此为准。
 */
const HTML =
  '<html><body><h1>标题甲</h1><p>段一</p><p>段二</p><div class="c"><a href="/1.html">章壹</a></div></body></html>'

describe('getStringList 的 ArrayList 助手（宿主集合面）', () => {
  const PAGE = '<div class="n"><a href="/1">一</a><a href="/2">二</a></div>'
  it('size()/get(i)/isEmpty() 可用，且仍是真数组（Array.isArray 与长度口径不变）', async () => {
    // 宿主返回 ArrayList；现库正文脚本 r=java.getStringList(...); if(r.size()...) 直接调助手
    const v = await evaluate(
      '<js>var r = java.getStringList("@css:a@href");' +
        'return r.size() + "|" + r.get(1) + "|" + r.isEmpty() + "|" + Array.isArray(r) + "|" + r.length</js>',
      { html: PAGE, baseUrl: 'https://x.com' },
      'content',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: '2|/2|false|true|2' })
    const loop = await evaluate(
      '<js>var r = java.getStringList("@css:a@href"); var o = "";' +
        'for (var i = 0; i < r.size(); i++) o += r.get(i); return o</js>',
      { html: PAGE, baseUrl: 'https://x.com' },
      'content',
      'value',
    )
    expect(loop).toEqual({ kind: 'value', text: '/1/2' })
  })
})

describe('java.getString 真实环路（沙箱宿主桥 → evaluateRef 真身 → 同步 runner）', () => {
  it('getString：子规则在真实 DOM 上同步求值并回传脚本', async () => {
    const v = await evaluate(
      '<js>return java.getString("@css:h1@text")</js>',
      { html: HTML, baseUrl: 'https://a.com' },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: '标题甲' })
  })

  it('getStringList：子规则多值回传（列表语义穿宿主桥）', async () => {
    const v = await evaluate(
      '<js>return java.getStringList("@css:p@text").join("|")</js>',
      { html: HTML, baseUrl: '' },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: '段一|段二' })
  })

  it('getStringList：裸选择子规则留在 list 口径（取内容，不取 outerHTML）', async () => {
    const v = await evaluate(
      '<js>return java.getStringList("@css:h1").join("|")</js>',
      { html: HTML, baseUrl: '' },
      'search',
    )
    expect(v).toEqual({ kind: 'value', text: '标题甲' })
  })

  it('子规则链式求值（选择→取值两段链）经真身跑通', async () => {
    const v = await evaluate('<js>return java.getString(".c a@text")</js>', { html: HTML, baseUrl: '' }, 'toc')
    expect(v).toEqual({ kind: 'value', text: '章壹' })
  })

  it('子规则零命中 → getString 空串（Miss 序列化为 ""，与 bridge 口径一致）', async () => {
    const v = await evaluate('<js>return java.getString("@css:.none@text")</js>', { html: HTML, baseUrl: '' }, 'search')
    expect(v.kind).toBe('miss')
  })

  it('{{规则}} 按取值用途解析链尾未知词（属性终端）', async () => {
    const v = await evaluate('{{@tag.a@onclick}}', {
      html: '<a onclick="go()">x</a>',
      baseUrl: 'https://a.com',
    })
    expect(v).toEqual({ kind: 'value', text: 'go()' })
  })

  it('@put 的值按取值用途解析（属性终端）', async () => {
    const ctx = { html: '<a onclick="go()">x</a>', baseUrl: 'https://a.com', vars: {} as Record<string, string> }
    await evaluate('@put:{x:tag.a@onclick}', ctx)
    expect(ctx.vars.x).toBe('go()')
  })

  it('@put 与模板的裸选择保持 inner 内容（与 getString 同口径）', async () => {
    const ctx = { html: HTML, baseUrl: '', vars: {} as Record<string, string> }
    await evaluate('@put:{x://div}', ctx)
    expect(ctx.vars.x).toContain('章壹')
    expect(ctx.vars.x).not.toContain('<div')
    const v = await evaluate('{{//div}}', { html: HTML, baseUrl: '' })
    expect(v.kind).toBe('value')
    if (v.kind === 'value') {
      expect(v.text).toContain('章壹')
      expect(v.text).not.toContain('<div')
    }
  })

  it('子规则内含 js 段 → 宁炸不猜（同步宿主桥不支持递归 await）', async () => {
    await expect(
      evaluate('<js>return java.getString("@js: 1")</js>', { html: HTML, baseUrl: '' }, 'search'),
    ).rejects.toThrow(/不支持 js 段/)
  })

  it('trace 形态走同一环路（collect 与同步 runner 无耦合）', async () => {
    const r = await evaluateWithTrace(
      '<js>return java.getString("@css:h1@text")</js>',
      { html: HTML, baseUrl: '' },
      'search',
    )
    expect(r.value).toEqual({ kind: 'value', text: '标题甲' })
    expect(r.steps).toHaveLength(1)
    expect(pick(r.steps, 0).segmentKind).toBe('js')
  })
})
