/**
 * 去 span 投影：前端镜像 / 规范打印的深等判据只看形状，不看源区间。
 * 语料与打印测试共用这一份，别在用例文件里各抄一份递归。
 */
export function stripSpans(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSpans)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'span') continue
      out[key] = stripSpans(inner)
    }
    return out
  }
  return value
}
