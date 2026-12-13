import { describe, expect, it } from 'vitest'
import { firstLineOf } from '@dsh-novel/shared/message.js'

describe('firstLineOf', () => {
  it('单行原样返回；多行只取第一行（LF / CRLF 同口径）', () => {
    expect(firstLineOf('网络错误')).toBe('网络错误')
    expect(firstLineOf('段 ruleBookList: .b\n第二行')).toBe('段 ruleBookList: .b')
    expect(firstLineOf('抓取失败\r\n堆栈')).toBe('抓取失败')
    expect(firstLineOf('')).toBe('')
  })
})
