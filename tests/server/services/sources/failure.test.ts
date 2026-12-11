import { describe, expect, it } from 'vitest'
import { failureMessageOf, failureReceiptOf, searchErrorCodeOf } from '@dsh-novel/server/services/sources/failure.js'
import { UnsupportedRuleError } from '@dsh-novel/engine/errors.js'

describe('书源失败回执的唯一投影（ADR-0121）', () => {
  it('message 保留完整多行：截首行是显示层的事，数据层不丢段级定位', () => {
    const cause = new Error('段 ruleBookList：.b 选择器读不出\n第二行是调用栈级别的诊断')
    expect(failureMessageOf(cause)).toBe('段 ruleBookList：.b 选择器读不出\n第二行是调用栈级别的诊断')
    expect(failureReceiptOf(cause).message).toBe('段 ruleBookList：.b 选择器读不出\n第二行是调用栈级别的诊断')
  })

  it('非 Error 也投影成字符串（unknown 是唯一的入口形状）', () => {
    expect(failureMessageOf('上游拒绝')).toBe('上游拒绝')
    expect(failureReceiptOf('上游拒绝')).toEqual({ code: 'Error', message: '上游拒绝' })
  })

  it('码表只认已知类：规则错误按 e.name 出码，未知错误兜底 Error', () => {
    expect(
      searchErrorCodeOf(
        new UnsupportedRuleError('不认识的语法', { facet: 'search', segmentIndex: 0, segmentRaw: '?未知' }),
      ),
    ).toBe('UnsupportedRuleError')
    expect(searchErrorCodeOf(new Error('随便什么'))).toBe('Error')
  })
})
