import { describe, expect, it } from 'vitest'
import { evaluate } from '@dsh-novel/engine/index.js'

/**
 * **js 段代码文本里的 `{{…}}` 要先被替换，再交给脚本执行**。
 *
 * 段循环的顺序是先对**规则文本本身**做插值（把 `{{…}}` 替换掉），再按 mode 分发到脚本执行——
 * 所以对 js 段里的字符串字面量同样生效。脚本拼 URL 就靠这条：
 * 有源的 `ruleBookInfo.tocUrl` 与 `ruleToc.chapterUrl` 都是
 * `@js: "https://…/chapter_list/100/{{$.book_id}}.txt"`（try/catch 选主备域名）；
 * js 段里嵌 `{{…}}` 的需求方现量重算走 `DSH_PARSE_CENSUS=1`。
 *
 * js 段里的插值在进沙箱前做完：别把 js 段原样送进去，否则脚本返回**带字面花括号的残 URL**
 * 直接发出去（插值段没被替换就发出去的形状打到 404）。口径与模板字面段同一：
 * 插值段 Miss → 整段 Miss，不发残 URL。
 */

const CTX = { html: '', json: { book_id: '9g7', data: { id: 12 } }, baseUrl: 'https://x.com' }

describe('js 段代码里的 {{…}} 先插值再执行', () => {
  it('JSONPath 内嵌段被替换进字符串字面量', async () => {
    const v = await evaluate('@js:"https://x.com/l/{{$.book_id}}.txt"', CTX, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: 'https://x.com/l/9g7.txt' })
  })

  it('插值段取不到 → 整段 Miss：绝不把字面花括号交给网络', async () => {
    const v = await evaluate(
      '@js:"https://x.com/l/{{$.nope}}.txt"',
      { html: '', json: { a: 1 }, baseUrl: 'https://x.com' },
      'detail',
      'value',
    )
    expect(v.kind).toBe('miss')
  })

  it('js 表达式形态的插值段同样先算（{{book.name}}）', async () => {
    const v = await evaluate(
      '@js:"k={{book.name}}"',
      { html: '', json: {}, book: { name: '书甲' }, baseUrl: 'https://x.com' },
      'detail',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: 'k=书甲' })
  })

  it('没有内嵌段的 js 段行为不变（不被插值层碰过）', async () => {
    const v = await evaluate('@js:1+2', CTX, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: '3' })
  })
})

describe('js 段代码里的 JS 模板字面量不被当插值点（回归钉）', () => {
  it('${$.x} 由脚本自己求值，不当成单括号 JSONPath 撕走', async () => {
    // `ruleToc.chapterList` 里的形态：JSON.parse(result).list.map($=>{ … `${$.bookid}` … })
    // ——`$` 是回调参数。若把 `{$…}` 当内嵌 JSONPath，这段会整段 Miss，目录 0 章。
    const code = '[{x:7}].map(function($){ return "u=" + `${$.x}!` })[0]'
    const v = await evaluate(
      '@js:' + code,
      { html: '', json: { x: '不该被读到' }, baseUrl: 'https://x.com' },
      'toc',
      'value',
    )
    expect(v).toEqual({ kind: 'value', text: 'u=7!' })
  })

  it('同一条 js 代码里两种形态并存：双花括号插值、美元花括号留给脚本', async () => {
    const code = '"a={{$.book_id}}-" + [{x:"Z"}].map(function($){ return `${$.x}` })[0]'
    const v = await evaluate('@js:' + code, CTX, 'detail', 'value')
    expect(v).toEqual({ kind: 'value', text: 'a=9g7-Z' })
  })
})
