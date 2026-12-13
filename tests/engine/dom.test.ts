import { describe, expect, it } from 'vitest'
import * as cheerio from 'cheerio'
import { loadHtml, rawTextOf } from '@dsh-novel/engine/dom.js'
import { must } from '../support/fixture.js'

describe('rawTextOf（判定用的子树文本口径）', () => {
  it('与 cheerio .text() 同口径：含脚本文本、排除注释、含全部后代', () => {
    const $ = cheerio.load(
      '<div id="r">甲<script>var x="乙"</script><span>丙</span><p>丁<b>戊</b></p><!--注释--></div>',
    )
    const root = must($('#r').get(0), '根元素')
    expect(rawTextOf(root)).toBe($('#r').text())
    expect(rawTextOf(root)).toBe('甲var x="乙"丙丁戊')
  })

  it('文本节点自身与文档根都按同一口径（谓词候选里两种形状都会出现）', () => {
    const $ = cheerio.load('<div id="r">甲<b>乙</b></div>')
    const doc = must($.root().get(0), '文档根')
    expect(rawTextOf(doc)).toBe($.root().text())
    const textNode = must($('#r').contents().get(0), '首个文本节点')
    expect(rawTextOf(textNode)).toBe('甲')
  })
})

describe('loadHtml 的表格作用域片段', () => {
  // 与 content-facet 那组同一条判据的 DOM 层读口：解析结果不能留下 table/tbody 包装（伪节点会改变
  // `tbody@tr` 这类规则的含义），但 tr/td 必须真的在树里。
  it('裸 <tr> 片段：td 在树里、无 table/tbody 伪节点、兄弟序保留', () => {
    const $ = loadHtml('<tr><td>甲</td><td>乙</td></tr><tr><td>丙</td></tr>')
    expect($('td').length).toBe(3)
    expect($('tr').length).toBe(2)
    expect($('table').length).toBe(0)
    expect($('tbody').length).toBe(0)
    expect($('tr + tr td').length).toBe(1)
  })

  it('裸 <td> / <col> 片段按各自的表格上下文解析', () => {
    expect(loadHtml('<td>甲</td>')('td').length).toBe(1)
    expect(loadHtml('<col span="2">')('col').length).toBe(1)
  })

  it('整页与 <table> 片段原样：tbody 仍由解析器补齐', () => {
    const $ = loadHtml('<html><body><table><tr><td>甲</td></tr></table></body></html>')
    expect($('table').length).toBe(1)
    expect($('tbody').length).toBe(1)
    expect($('td').length).toBe(1)
  })
})
