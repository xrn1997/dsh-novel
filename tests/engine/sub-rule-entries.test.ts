import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/evaluate.js'
import { subRuleOf } from '@dsh-novel/engine/compiler.js'

const HTML = '<div class="a"><span>甲</span></div>'

describe('子规则求值体在三个入口同口径', () => {
  describe.each(['{$.id}', '{{$.id}}', 'js:java.getString("$.id")'])('子规则 %s', (tail) => {
    const ctx = { html: '{"id":2}', json: { id: 1, book: { id: 7 }, empty: {}, books: [{ id: 8 }, { id: 9 }] } }

    it('未起链时优先用整页显式 JSON', async () => {
      expect(await evaluate(tail, ctx, 'detail', 'value')).toEqual({ kind: 'value', text: '1' })
    })

    it('前段选出 JSON 对象后从当前对象取同名键', async () => {
      expect(await evaluate(`$.book@${tail}`, ctx, 'detail', 'value')).toEqual({ kind: 'value', text: '7' })
    })

    it('前段选出列表后从首项取单值', async () => {
      expect(await evaluate(`$.books[*]@${tail}`, ctx, 'detail', 'value')).toEqual({ kind: 'value', text: '8' })
    })

    it.each(['empty', 'absent'])('当前对象缺键或前一段未命中时不回读整页（%s）', async (key) => {
      expect(await evaluate(`$.${key}@${tail}`, ctx, 'detail', 'value')).toMatchObject({ kind: 'miss' })
    })
  })

  it.each(['$.id', '@json:$.id'])('@put 显式路径 %s 取前一段的值，裸键仍取原条目', async (path) => {
    const ctx = { json: { id: 1, book: { id: 7 } }, vars: {} }
    const value = await evaluate(`$.book@put:{x:"${path}",original:id}@get:x`, ctx, 'detail', 'value')
    expect(value).toEqual({ kind: 'value', text: '7' })
    expect(ctx.vars).toEqual({ x: '7', original: '1' })
  })

  it('@put 显式路径遇当前对象缺键时不写入外层同名值，遇空列表时保留空串', async () => {
    const ctx = { json: { id: 1, book: {}, books: [] }, vars: {} }
    await evaluate('$.book@put:{missing:"$.id"}', ctx, 'detail', 'value')
    await evaluate('$.books[*]@put:{empty:"$.id"}', ctx, 'detail', 'value')
    expect(ctx.vars).toEqual({ empty: '' })
  })

  it('java.getString 显式内容和 setContent 即使与整页原文相同也接管取值', async () => {
    const ctx = { html: '{"id":2}', json: { id: 1 } }
    const code =
      'const html = String(result); const x = java.getString("$.id", html); java.setContent(html); x + ":" + java.getString("$.id")'
    expect(await evaluate(`@js:${code}`, ctx, 'detail', 'value')).toEqual({ kind: 'value', text: '2:2' })
  })

  it('空列表在脚本里仍能分别用 getString 和 getStringList 读取', async () => {
    const ctx = { json: { id: 1, books: [] } }
    const code = 'java.getString("$.id") + java.getString("@css:.none@text") + ":" + java.getStringList("$.id").size()'
    expect(await evaluate(`$.books[*]@js:${code}`, ctx, 'detail', 'list')).toEqual({ kind: 'value', text: ':0' })
  })

  it.each(['{$.id}', '{{$.id}}', 'js:"{{$.id}}"'])('空列表经过 %s 仍然是空列表', async (tail) => {
    const ctx = { json: { id: 1, books: [] } }
    expect(await evaluate(`$.books[*]@${tail}`, ctx, 'detail', 'list')).toEqual({ kind: 'list', items: [] })
  })

  it.each(['$.books[*]', '$.absent'])('%s 无结果时，脚本子规则仍可读取变量并拒绝嵌套脚本', async (prefix) => {
    const ctx = { json: { books: [] }, vars: { fallback: '备用' } }
    expect(await evaluate(`${prefix}@js:java.getString("@get:fallback")`, ctx, 'detail', 'value')).toEqual({
      kind: 'value',
      text: '备用',
    })
    await expect(evaluate(`${prefix}@js:java.getString("@js: 1")`, ctx, 'detail', 'value')).rejects.toThrow(
      /不支持 js 段/,
    )
  })

  it('subRuleOf 把文本与已定用途绑在同一个值里', () => {
    expect(subRuleOf('div.a@text', 'search')).toEqual({ rule: 'div.a@text', usage: 'value' })
    expect(subRuleOf('div.a@text', 'search', 'list')).toEqual({ rule: 'div.a@text', usage: 'list' })
  })

  it('模板插值与 java 桥（evalRule → evaluateRef）对同一子规则取同一值', async () => {
    const template = await evaluate('{{@css:div.a@text}}', { html: HTML }, 'search')
    const bridge = await evaluate('<js>return java.getString("@css:div.a@text")</js>', { html: HTML }, 'search')
    expect(template).toEqual({ kind: 'value', text: '甲' })
    expect(bridge).toEqual(template)
  })

  it('列表入口把同一子规则的用途定成 list：取内容，不取 outerHTML', async () => {
    const list = await evaluate('<js>return java.getStringList("@css:div.a").join("|")</js>', { html: HTML }, 'search')
    expect(list).toEqual({ kind: 'value', text: '<span>甲</span>' })
  })

  it('@put 的值入口与模板/桥同口径：属性终端按 value 解析', async () => {
    const html = '<a onclick="go()">x</a>'
    const ctx = { html, vars: {} as Record<string, string> }
    await evaluate('@put:{x:tag.a@onclick}', ctx, 'search')
    const template = await evaluate('{{@tag.a@onclick}}', { html }, 'search')
    expect(ctx.vars.x).toBe('go()')
    expect(template).toEqual({ kind: 'value', text: ctx.vars.x })
  })
})
