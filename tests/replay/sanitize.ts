/** 采集与回放共用同一套替换。只保留复现请求需要的字段，录制入库前仍需人工核对。 */
const KEY = String.raw`(?:cookie|(?:access[_-]?|refresh[_-]?)?token|password|passwd|secret|authorization|api[_-]?key|session[_-]?id)`
const CREDENTIAL_KEY = new RegExp(`^(?:${KEY}|auth|cookies)$`, 'i')

// 密码框允许 value 写在 type 之前，也允许属性值不带引号。
const PASSWORD_INPUT =
  /(<input\b(?=[^>]*\stype\s*=\s*["']?password\b)[^>]*?\svalue\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/gi
// 只在当前行吞掉整段请求头。Cookie 可能含多个用分号分隔的值。
const HEADER = /^([ \t]*(?:(?:set-)?cookie|(?:proxy-)?authorization)[ \t]*:[ \t]*)[^\r\n<>]+/gim
// 值和起始引号配对，包含转义的引号也必须完整脱敏。
const QUOTED = new RegExp(String.raw`(\b${KEY}["']?\s*[:=]\s*)(["'])(?:\\[\s\S]|(?!\2)[^\\])*\2`, 'gi')
const BARE = new RegExp(String.raw`(\b${KEY}["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?)[A-Za-z0-9._~+/=-]+`, 'gi')
const JSON_SCALAR = new RegExp(
  String.raw`("${KEY}"\s*:\s*)(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)(?=\s*[,}])`,
  'gi',
)
// URL 选项里的 headers/body 可能本身又是一段 JSON 字符串。只解开这层转义，保留其余请求字节。
const NESTED_OPTION = /("(?:headers?|body)"\s*:\s*)("(?:\\[\s\S]|[^"\\])*")/gi
// 地址末端的 ,{...} 是下一段请求选项，不能随凭据一起吞掉。查询与表单使用不需再编码的占位值。
const FORM = new RegExp(String.raw`((?:^|[?&"'\s])${KEY}=)(?:(?!,\s*\{)[^&#\s"'<>])+`, 'gi')

export function sanitize(text: string): string {
  if (text.includes('\\"')) {
    text = text.replace(NESTED_OPTION, (match, prefix: string, literal: string) => {
      if (!literal.includes('\\"')) return match
      const value = JSON.parse(literal) as string
      const clean = sanitize(value)
      return clean === value ? match : prefix + JSON.stringify(clean)
    })
  }
  return text
    .replace(PASSWORD_INPUT, '$1"[REDACTED]"')
    .replace(HEADER, '$1[REDACTED]')
    .replace(QUOTED, '$1$2[REDACTED]$2')
    .replace(JSON_SCALAR, '$1"[REDACTED]"')
    .replace(BARE, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^/?#\s@"'<>]+@/gi, '$1')
    .replace(FORM, '$1REDACTED')
}

export function sourceSnapshot(source: unknown): string {
  return JSON.stringify(
    source,
    (key: string, value: unknown) => {
      if (CREDENTIAL_KEY.test(key)) return '[REDACTED]'
      return typeof value === 'string' ? sanitize(value) : value
    },
    2,
  )
}
