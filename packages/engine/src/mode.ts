import type { EvalContext } from './types.js'

/**
 * 整条规则是否按 JSONPath 取值：显式段前缀各有自己的取值器，**整条规则模式不接管**——接管会把
 * `@json:$.a` 的前缀原样交给 tokenizer（`@` 被拒）或在 `json:$.a` 前补出 `$.json:$.a`。模板、链段与 URL
 * 不是一条整段 JSONPath；`$.` / `$[` 起头走 JSONPath，其余由内容决定。只回答「整条规则走不走
 * JSONPath」，段内语法归编译入口的段判定。这是**求值期**模式提示（要页面上下文），不是前端文法模式。
 */
export function isJsonRule(raw: string, ctx: EvalContext): boolean {
  const rule = raw.trim()
  if (rule === '') return false
  if (/^(?:@?(?:json|js|css|xpath|put|get):|@@|<js>|@webjs:)/i.test(rule)) return false
  if (rule.includes('{{') || rule.includes('{$.') || hasTopLevelAt(rule) || /<js>/i.test(rule)) return false
  if (rule.startsWith('/') || rule.includes('://')) return false
  if (rule.startsWith('$.') || rule.startsWith('$[') || rule.startsWith('.[') || rule.startsWith('$..')) return true
  return isJsonContent(ctx)
}

/** 仅识别深度 0 处的段界 `@`（跳过 `(...)` / `[...]` / `{...}` 与引号内的 `@` 如 `[?(@.bookName)]`）。 */
function hasTopLevelAt(rule: string): boolean {
  let depth = 0
  let quote = ''
  for (let i = 0; i < rule.length; i++) {
    const ch = rule.charAt(i)
    if (quote !== '') {
      if (ch === '\\' && i + 1 < rule.length) {
        i++
        continue
      }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      depth++
      continue
    }
    if (ch === ']' || ch === ')' || ch === '}') {
      if (depth > 0) depth--
      continue
    }
    if (ch === '@' && depth === 0) return true
  }
  return false
}

export function isJsonContent(ctx: EvalContext): boolean {
  if (ctx.json !== undefined) return true
  const text = ctx.html?.trimStart() ?? ''
  return text.startsWith('{') || text.startsWith('[')
}
