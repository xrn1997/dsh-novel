import { describe, expect, it } from 'vitest'
import * as cheerio from 'cheerio'
import { domHandleOf, evaluate } from '@dsh-novel/engine/index.js'
import type { DomHandle } from '@dsh-novel/engine/types.js'

/**
 * `EvalContext.dom` 的钉子：**懒解析 + 原文绑定**。
 *
 * 服务层用它把「同一条目 6 条字段规则」的解析从 6 次降到 1 次（`subEval` 装配缝）；引擎只在 `$()` 首次
 * 调用时解析，且只在句柄原文与 `html` 同串时复用——派生上下文换了片段就读新片段，失效率在 `$()` 一处，
 * 调用点不用记得清句柄。
 */
describe('EvalContext.dom：懒解析 + 原文绑定', () => {
  function countingHandle(html: string): { handle: DomHandle; calls: () => number } {
    let calls = 0
    const handle: DomHandle = {
      html,
      api: () => {
        calls += 1
        return cheerio.load(html)
      },
    }
    return { handle, calls: () => calls }
  }

  it('同串句柄：一次求值会话只取一次 DOM', async () => {
    const html = '<ul><li>A</li><li>B</li></ul>'
    const { handle, calls } = countingHandle(html)
    const v = await evaluate('tag.li@text', { html, dom: handle, baseUrl: 'https://a.com' }, 'rule', 'list')
    expect(v).toEqual({ kind: 'list', items: ['A', 'B'] })
    expect(calls()).toBe(1)
  })

  it('句柄自带原文：与 `html` 不同串时按 `html` 重解析，旧 DOM 不会被读', async () => {
    const v = await evaluate(
      'id.c@text',
      {
        html: '<div id="c">来自 html</div>',
        dom: domHandleOf('<div id="c">来自旧 DOM</div>'),
        baseUrl: 'https://a.com',
      },
      'rule',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: '来自 html' })
  })

  it('没有 dom 时行为不变（同一片段现解析）', async () => {
    const v = await evaluate(
      'tag.li@text',
      { html: '<ul><li>A</li><li>B</li></ul>', baseUrl: 'https://a.com' },
      'rule',
      'list',
    )
    expect(v).toEqual({ kind: 'list', items: ['A', 'B'] })
  })

  it('纯 JSONPath 规则根本不解析 DOM（懒：0 次）', async () => {
    const html = '{"name":"书一"}'
    const { handle, calls } = countingHandle(html)
    const v = await evaluate('$.name', { html, dom: handle, baseUrl: 'https://a.com' }, 'rule', 'value')
    expect(v).toEqual({ kind: 'value', text: '书一' })
    expect(calls()).toBe(0)
  })

  it('同柄内复用：`domHandleOf` 两次 `api()` 是同一棵树', () => {
    const handle = domHandleOf('<ul><li>A</li></ul>')
    expect(handle.api()).toBe(handle.api())
  })

  it('子规则换片段后不读外层句柄（`java.getString` 递归求值）', async () => {
    const html = '<div>OUTER</div><p class="x">INNER</p>'
    const dom = domHandleOf(html)
    // `tag.p@text` 把片段换成 `INNER`；递归求得在这份新片段上找 div，必须 Miss。句柄若不在换片段时
    // 失效，子规则会读外层 DOM 拿到 OUTER。
    const v = await evaluate(
      'tag.p@text@<js>java.getString("tag.div@text")</js>',
      { html, dom, baseUrl: 'https://a.com' },
      'rule',
      'value',
    )
    expect(v.kind).toBe('miss')
  })
})
