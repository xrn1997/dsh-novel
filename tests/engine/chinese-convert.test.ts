import { describe, expect, it } from 'vitest'
import { defaultChineseConverter } from '@dsh-novel/engine/chinese-convert.js'
import { evalJs } from '@dsh-novel/engine/js-sandbox.js'

const L = { segmentIndex: 0, segmentRaw: '@js:test' }

describe('繁简转换（ChineseConverter / java.t2s / java.s2t）', () => {
  it('ChineseConverter 支持 t2s 与 s2t，空串快速返回', () => {
    expect(defaultChineseConverter.t2s('')).toBe('')
    expect(defaultChineseConverter.s2t('')).toBe('')
    expect(defaultChineseConverter.t2s('繁體中文測試：凡人修仙傳')).toBe('繁体中文测试：凡人修仙传')
    expect(defaultChineseConverter.s2t('简体中文测试：凡人修仙传')).toBe('簡體中文測試：凡人修仙傳')
  })

  it('沙箱内 java.t2s / java.s2t 可达，空/非串输入稳健处理', async () => {
    const run = (code: string) =>
      evalJs({
        code,
        host: { result: '', baseUrl: 'https://x.test', source: 'https://x.test' },
        ctx: { baseUrl: 'https://x.test', source: 'https://x.test', vars: {} },
        loc: L,
        facet: 'content',
      })
    expect((await run('return java.t2s("繁體中文測試")')).value).toEqual({ kind: 'value', text: '繁体中文测试' })
    expect((await run('return java.s2t("简体中文测试")')).value).toEqual({ kind: 'value', text: '簡體中文測試' })
    expect((await run('return java.t2s("")')).value.kind).toBe('miss')
    expect((await run('return java.t2s(12345)')).value).toEqual({ kind: 'value', text: '12345' })
  })
})
