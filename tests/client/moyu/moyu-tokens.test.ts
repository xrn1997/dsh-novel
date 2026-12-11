import { describe, expect, it } from 'vitest'
import { moyuDraftSegments, moyuDraftTokens, scanMoyuPlainTokens } from '../../../packages/client/src/moyu/tokens.js'

const LEXICON = new Map<'/' | '@', readonly string[]>([
  ['/', ['plan', 'goal', 'model']],
  ['@', ['read']],
])

function tokens(draft: string, extra: { commandToken?: string; lexicon?: typeof LEXICON } = {}) {
  return moyuDraftTokens(draft, { lexicon: extra.lexicon ?? LEXICON, commandToken: extra.commandToken })
}

describe('草稿纯文本 token 扫描（宿主 scanTextRefs 口径）', () => {
  it('触发符在行首或空白之后才算，名字命中热词表', () => {
    expect(scanMoyuPlainTokens('/plan 写点东西', LEXICON)).toEqual([{ start: 0, end: 5, trigger: '/' }])
    expect(scanMoyuPlainTokens('先 /plan 再看', LEXICON)).toEqual([{ start: 2, end: 7, trigger: '/' }])
    // `x/plan` 是正文，不认
    expect(scanMoyuPlainTokens('x/plan 再看', LEXICON)).toEqual([])
  })

  it('/名称 必须由空白或草稿结尾收口：路径与句读都不算', () => {
    expect(scanMoyuPlainTokens('/plan/x', LEXICON)).toEqual([])
    expect(scanMoyuPlainTokens('/plan。', LEXICON)).toEqual([])
    expect(scanMoyuPlainTokens('/plan', LEXICON)).toEqual([{ start: 0, end: 5, trigger: '/' }])
  })

  it('名单外的 /名称 不变色（热词表是唯一判据）', () => {
    expect(scanMoyuPlainTokens('/nope 后面', LEXICON)).toEqual([])
    expect(scanMoyuPlainTokens('/nope 后面', new Map())).toEqual([])
  })

  it('热词表缺席只剩语法可认的 @路径（宿主拿空表同此）', () => {
    expect(scanMoyuPlainTokens('/plan 后面', undefined)).toEqual([])
    expect(scanMoyuPlainTokens('看 @notes/a.md 这段', undefined)).toEqual([{ start: 2, end: 13, trigger: '@' }])
  })

  it('@ 路径按带分隔符 / 扩展名认，句末标点丢弃', () => {
    expect(scanMoyuPlainTokens('看 @notes/a.md 这段', LEXICON)).toEqual([{ start: 2, end: 13, trigger: '@' }])
    // 句末标点不算路径（宿主 ui-reference 同一份口径）；标点之后的字仍算在同一枚 token 里
    expect(scanMoyuPlainTokens('看 @notes/a.md，', LEXICON)).toEqual([{ start: 2, end: 13, trigger: '@' }])
    // 没有分隔符也没有扩展名，且不在热词表里：正文
    expect(scanMoyuPlainTokens('@你好', LEXICON)).toEqual([])
    // 热词表点了名的 @名字 才认
    expect(scanMoyuPlainTokens('@read 这段', LEXICON)).toEqual([{ start: 0, end: 5, trigger: '@' }])
  })

  it('引号路径：闭合引号整段收口，开口引号收到最后一个 /', () => {
    expect(scanMoyuPlainTokens('@"我的 目录/a.ts" 后面', LEXICON)).toEqual([{ start: 0, end: 13, trigger: '@' }])
    expect(scanMoyuPlainTokens('@"目录/子目录/', LEXICON)).toEqual([{ start: 0, end: 9, trigger: '@' }])
  })
})

describe('草稿 token 区间与切段', () => {
  it('领头的激活命令压过同位置的纯文本引用', () => {
    expect(tokens('/goal 说点什么', { commandToken: '/goal ' })).toEqual([{ start: 0, end: 5, kind: 'command' }])
  })

  it('命令之后同名的 token 仍按引用着色', () => {
    expect(tokens('/goal 先 /goal 再', { commandToken: '/goal ' })).toEqual([
      { start: 0, end: 5, kind: 'command' },
      { start: 8, end: 13, kind: 'reference' },
    ])
  })

  it('宿主给的引用出现位与文本扫描重叠时只留一枚（出现位优先）', () => {
    expect(
      moyuDraftTokens('@notes/a.md 后面', {
        lexicon: LEXICON,
        occurrences: [{ offset: 0, length: 11 }],
      }),
    ).toEqual([{ start: 0, end: 11, kind: 'reference' }])
  })

  it('越界的出现位丢弃，不会切出负区间', () => {
    expect(
      moyuDraftTokens('短', {
        lexicon: LEXICON,
        occurrences: [
          { offset: 1, length: 9 },
          { offset: -1, length: 2 },
        ],
      }),
    ).toEqual([])
  })

  it('切段覆盖整份草稿，空草稿给空表', () => {
    expect(moyuDraftSegments('', [])).toEqual([])
    expect(moyuDraftSegments('看 /plan 这段', tokens('看 /plan 这段'))).toEqual([
      { text: '看 ', kind: 'plain' },
      { text: '/plan', kind: 'reference' },
      { text: ' 这段', kind: 'plain' },
    ])
    expect(moyuDraftSegments('没有 token', [])).toEqual([{ text: '没有 token', kind: 'plain' }])
  })
})
