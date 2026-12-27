import { describe, expect, it } from 'vitest'
import { sanitize, sourceSnapshot } from './sanitize.js'

describe('compat 录制脱敏', () => {
  it('嵌套的 JSON 请求头、正文和本地登录态不进入书源快照，数字凭据脱敏后仍是合法 JSON', () => {
    const headers = JSON.stringify({ Authorization: 'Bearer Q12' })
    const body = JSON.stringify({ password: 'Q12', chapter: 3 })
    const searchUrl = 'https://books.example/q,' + JSON.stringify({ method: 'POST', headers, body })
    const snapshot = sourceSnapshot({ searchUrl, auth: { cookies: { sid: 'Q12' }, headers: { 'X-Site': 'Q12' } } })
    expect(snapshot).not.toContain('Q12')
    const options = JSON.parse((JSON.parse(snapshot) as { searchUrl: string }).searchUrl.split(/,(?=\{)/)[1] ?? '') as {
      headers: string
      body: string
    }
    expect(JSON.parse(options.headers)).toEqual({ Authorization: '[REDACTED]' })
    expect(JSON.parse(options.body)).toEqual({ password: '[REDACTED]', chapter: 3 })
    expect(JSON.parse(sanitize('{"token":123,"chapter":3}'))).toEqual({ token: '[REDACTED]', chapter: 3 })
  })

  it('书源地址和嵌入式 POST 选项中的短凭据不落盘，保留后续选项和非敏感表单项', () => {
    const source = {
      searchUrl: 'https://books.example/q?token=abc123,{"method":"POST","body":"password=short&chapter=2"}',
      header: '{"Authorization":"abc123"}',
    }
    const snapshot = sourceSnapshot(source)
    expect(snapshot).not.toContain('abc123')
    expect(snapshot).not.toContain('short')
    expect(JSON.parse(snapshot) as unknown).toMatchObject({
      searchUrl: 'https://books.example/q?token=REDACTED,{"method":"POST","body":"password=REDACTED&chapter=2"}',
    })
  })
  it('响应里的短凭据、引号转义和两种密码表单都脱敏，普通链接和正文保持原样', () => {
    const data = JSON.stringify({ token: 'Q12', api_key: 'a"Q12', password: "it's Q12", title: '第一章' })
    expect(JSON.parse(sanitize(data)) as unknown).toEqual({
      token: '[REDACTED]',
      api_key: '[REDACTED]',
      password: '[REDACTED]',
      title: '第一章',
    })
    const page = [
      '<a href="/read?token=Q12&chapter=1">第一章</a>',
      '<input type="password" name="pw" value="Q12">',
      '<input value=Q12 type=password>',
      '<input value="公开" type=text>',
      'Authorization: Bearer Q12',
      'Cookie: sid=Q12; id=Q12',
      'token=Q12',
      "token: 'Q12'",
    ].join('\n')
    const clean = sanitize(page)
    expect(clean).not.toContain('Q12')
    expect(clean).toContain('&chapter=1">第一章</a>')
    expect(clean).toContain('name="pw"')
    expect(clean).toContain('value="公开"')
    expect(sanitize(clean)).toBe(clean)
  })

  it('负向：正文里提到「token」但没有像凭据的值，不动它（不无差别乱改）', () => {
    const html = '<p>本章的 token 一词出现两次，token 只是术语。</p>'
    expect(sanitize(html)).toBe(html)
  })
})
