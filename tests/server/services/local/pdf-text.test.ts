import { describe, expect, it } from 'vitest'
import { orderPdfText, type PdfCharBox } from '@dsh-novel/server/services/local/pdf-text.js'

function lineChars(text: string, xStart: number, yTop: number, step = 8, height = 12): PdfCharBox[] {
  const out: PdfCharBox[] = []
  let x = xStart
  for (const ch of text) {
    const cp = ch.codePointAt(0)
    if (cp === undefined) continue
    out.push({
      codePoint: cp,
      x0: x,
      y0: yTop,
      x1: x + step * 0.85,
      y1: yTop + height,
      generated: false,
    })
    x += step
  }
  return out
}

describe('orderPdfText：多栏与表格几何重排', () => {
  it('稀疏表格的短列即使有空格也按同行对齐，数值不能移到表尾', () => {
    const chars = [
      ...lineChars('A', 60, 100),
      ...lineChars('1', 220, 100),
      ...lineChars('B', 60, 125),
      ...lineChars('C', 60, 150),
      ...lineChars('D', 60, 175),
      ...lineChars('4', 220, 175),
    ]
    expect(orderPdfText(chars, 600, 800)).toEqual({ text: 'A\t1\nB\nC\nD\t4', multiColumn: false })
  })

  it('竖排汉字按原文字层从右列读到左列，不按横排交错', () => {
    const chars = [
      ...lineChars('甲', 96, 100, 12),
      ...lineChars('乙', 96, 116, 12),
      ...lineChars('丙', 80, 100, 12),
      ...lineChars('丁', 80, 116, 12),
    ]
    expect(orderPdfText(chars, 600, 800)).toEqual({ text: '甲乙丙丁', multiColumn: false })
  })

  it('含从右到左文字的页面保留原文字层的逻辑顺序', () => {
    const chars = lineChars('שלום', 80, 100, -8)
    expect(orderPdfText(chars, 600, 800).text).toBe('שלום')
    expect(orderPdfText(lineChars('\u200f1-2', 80, 100, -8), 600, 800).text).toBe('\u200f1-2')
  })

  it('字符坐标损坏时按原文回退，不删掉坏坐标对应的字', () => {
    const chars = lineChars('ABC', 80, 100).map((c, i) => (i === 1 ? { ...c, x0: NaN } : c))
    expect(orderPdfText(chars, 600, 800)).toEqual({ text: 'ABC', multiColumn: false })
  })

  it('行交错写入的双栏正文带通栏标题与页脚时，按标题 → 左栏 → 右栏 → 页脚重排', () => {
    const chars = [
      ...lineChars('Annual Ferry Schedule and Route Overview for Harbor District', 40, 30, 8.5),
      // 模拟按行交错输出的 PDF 内容流：左1、右1、左2、右2、左3、右3
      ...lineChars('Left column paragraph one begins here', 40, 90, 6.2),
      ...lineChars('Right column continues after left ends', 320, 90, 6.2),
      ...lineChars('Left column second line keeps flowing', 40, 110, 6.2),
      ...lineChars('Right column second line follows cleanly', 320, 110, 6.2),
      ...lineChars('Left column second paragraph after gap', 40, 150, 6.2),
      ...lineChars('Right column second paragraph after gap', 320, 150, 6.2),
      ...lineChars('Footer note published across full width of the harbor bulletin', 40, 720, 8.5),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(true)
    expect(result.text.split('\n')).toEqual([
      'Annual Ferry Schedule and Route Overview for Harbor District',
      'Left column paragraph one begins here',
      'Left column second line keeps flowing',
      'Left column second paragraph after gap',
      'Right column continues after left ends',
      'Right column second line follows cleanly',
      'Right column second paragraph after gap',
      'Footer note published across full width of the harbor bulletin',
    ])
  })

  it('紧凑对齐的短格两列表保持按行制表符分列，不误拆成多栏', () => {
    const chars = [
      ...lineChars('渡次', 60, 100, 12),
      ...lineChars('时刻', 220, 100, 12),
      ...lineChars('甲船', 60, 125, 12),
      ...lineChars('06:15', 220, 125, 8),
      ...lineChars('乙船', 60, 150, 12),
      ...lineChars('07:30', 220, 150, 8),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(false)
    expect(result.text).toBe('渡次\t时刻\n甲船\t06:15\n乙船\t07:30')
  })

  it('三栏简报从左到右逐栏读完，不把相邻栏拼在同一行', () => {
    const chars = [
      ...lineChars('Column one first sentence', 20, 80, 6.5),
      ...lineChars('Column two first sentence', 210, 80, 6.5),
      ...lineChars('Column three first note', 400, 80, 6.5),
      ...lineChars('Column one second sentence', 20, 100, 6.5),
      ...lineChars('Column two second sentence', 210, 100, 6.5),
      ...lineChars('Column three second note', 400, 100, 6.5),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(true)
    expect(result.text.split('\n')).toEqual([
      'Column one first sentence',
      'Column one second sentence',
      'Column two first sentence',
      'Column two second sentence',
      'Column three first note',
      'Column three second note',
    ])
  })

  it('居中短标题与居中页码跨越中线时仍能识别下方双栏正文', () => {
    const chars = [
      ...lineChars('Harbor Notes', 250, 30, 8),
      ...lineChars('Left column opening sentence here', 40, 90, 6.2),
      ...lineChars('Right column opening sentence here', 320, 90, 6.2),
      ...lineChars('Left column closing sentence here', 40, 110, 6.2),
      ...lineChars('Right column closing sentence here', 320, 110, 6.2),
      ...lineChars('- 1 -', 280, 740, 8),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(true)
    expect(result.text.split('\n')).toEqual([
      'Harbor Notes',
      'Left column opening sentence here',
      'Left column closing sentence here',
      'Right column opening sentence here',
      'Right column closing sentence here',
      '- 1 -',
    ])
  })

  it('错开基线的双栏正文带通栏页眉与页脚时，仍能拆出主栏缝并逐栏重排', () => {
    const chars = [
      ...lineChars('Full Width Harbor Bulletin Overview Title Across Both Columns', 40, 30, 8.2),
      ...lineChars('Left column paragraph one first line', 40, 90, 6.2),
      ...lineChars('Right column paragraph one first line', 320, 100, 6.2),
      ...lineChars('Left column paragraph one second line', 40, 114, 6.2),
      ...lineChars('Right column paragraph one second line', 320, 124, 6.2),
      ...lineChars('Left column paragraph one third line', 40, 138, 6.2),
      ...lineChars('Right column paragraph one third line', 320, 148, 6.2),
      ...lineChars('Full Width Harbor Bulletin Footer Published Daily By Port', 40, 720, 8.2),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(true)
    expect(result.text.split('\n')).toEqual([
      'Full Width Harbor Bulletin Overview Title Across Both Columns',
      'Left column paragraph one first line',
      'Left column paragraph one second line',
      'Left column paragraph one third line',
      'Right column paragraph one first line',
      'Right column paragraph one second line',
      'Right column paragraph one third line',
      'Full Width Harbor Bulletin Footer Published Daily By Port',
    ])
  })

  it('中文紧排不插多余空格，英文词间保留单空格', () => {
    const chars = [
      ...lineChars('渡船靠岸', 40, 100, 12),
      ...lineChars('Morning', 40, 130, 7),
      ...lineChars('tide', 96, 130, 7),
    ]
    const result = orderPdfText(chars, 600, 800)
    expect(result.multiColumn).toBe(false)
    expect(result.text).toBe('渡船靠岸\nMorning tide')
  })
})
