import { describe, expect, it } from 'vitest'
import {
  imagePlaceholderOf,
  normalizeChapterInlineWhitespace,
  normalizeChapterText,
} from '@dsh-novel/shared/chapter-text.js'

/**
 * `normalizeChapterText` 的三条口径（`shared/chapter-text.ts` 的注释同此）：它塑造的是**每一章**的文字
 * 输出（正文/导出/工具三面同源），所以必须直接钉住，不能只靠 `getChapter` 间接走到。
 */
describe('normalizeChapterText（逐行 trim → 去首尾空行 → 相邻空行折叠一个）', () => {
  it('逐行 trim：行首行尾空白（含 CRLF 的 \\r）都去掉，行内空白保留', () => {
    expect(normalizeChapterText('  甲  \r\n\t乙\t\n丙')).toBe('甲\n乙\n丙')
    expect(normalizeChapterText('甲  乙')).toBe('甲  乙') // 行内空白不动
  })

  it('去首尾空行（纯空白行也算空）', () => {
    expect(normalizeChapterText('\n\n  \n甲\n乙\n \n\n')).toBe('甲\n乙')
  })

  it('长空行区只保留段间的一行，保留行内空白和末段首字', () => {
    const gap = '\t \r\n'.repeat(40_000)
    const raw = `${gap}第一行  保留\r\n${gap}  📚末段\n${gap}`
    expect(normalizeChapterText(raw)).toBe('第一行  保留\n\n📚末段')
  })

  it('相邻空行折叠成**一个**（段间空行保留，不是全删）', () => {
    expect(normalizeChapterText('甲\n\n\n\n乙')).toBe('甲\n\n乙')
    expect(normalizeChapterText('甲\n\n乙')).toBe('甲\n\n乙') // 本来就一个 → 不动
  })

  it('全空白 / 空串 → 空串（不吐换行残渣）', () => {
    expect(normalizeChapterText('')).toBe('')
    expect(normalizeChapterText('   \n\n\r\n  ')).toBe('')
  })

  it('幂等：再过一遍零改动（导出/TXT 链路会重复过手）', () => {
    const once = normalizeChapterText('\n 甲 \n\n\n 乙\t\n\n')
    expect(normalizeChapterText(once)).toBe(once)
  })
})

/**
 * `normalizeChapterInlineWhitespace` 的口径（`shared/chapter-text.ts` 同此）：行内空白折单空格，
 * 片段自身**不** trim——跨节点的真实空格留到拼行后由 `normalizeChapterText` 收口。
 */
describe('normalizeChapterInlineWhitespace（行内空白折单空格，片段不 trim）', () => {
  it('连续空白（含换行/制表）折成一个空格', () => {
    expect(normalizeChapterInlineWhitespace('甲  乙')).toBe('甲 乙')
    expect(normalizeChapterInlineWhitespace('甲\n乙\t丙')).toBe('甲 乙 丙')
  })

  it('不吞节点间空格：片段首尾空白折成单空格但不删（trim 归完整行那一层）', () => {
    expect(normalizeChapterInlineWhitespace(' 描述 ')).toBe(' 描述 ')
    expect(normalizeChapterInlineWhitespace('描述 ')).toBe('描述 ')
    expect(normalizeChapterInlineWhitespace('  ')).toBe(' ')
  })
})

/**
 * `imagePlaceholderOf` 是「这一行是图片」的唯一字面格式（摸鱼/导出/工具同源），判空与输出同一个 trim。
 */
describe('imagePlaceholderOf（图片占位字面）', () => {
  it('有替代文字：trim 后包进括号', () => {
    expect(imagePlaceholderOf('地图')).toBe('[图片：地图]')
    expect(imagePlaceholderOf(' 地图 ')).toBe('[图片：地图]')
  })

  it('空替代文字（含纯空白）：裸占位', () => {
    expect(imagePlaceholderOf('')).toBe('[图片]')
    expect(imagePlaceholderOf('   ')).toBe('[图片]')
  })
})
