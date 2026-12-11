/** 对象方言的 JSON 解析与 header 形态判别。 */

export function parseObjectJson(v: unknown): Record<string, unknown> | undefined {
  const tryParse = (t: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(t) as unknown
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (t === '') return undefined
  const strict = tryParse(t)
  if (strict !== undefined) return strict
  const normalized = normalizeRelaxedJsonObject(t)
  if (normalized !== null) {
    const relaxed = tryParse(normalized)
    if (relaxed !== undefined) return relaxed
  }
  return undefined
}

/**
 * 词法级宽松 JSON 对象规整器：处理单引号（含内部未转义双引号与换行）、无引号对象键名（含连字符如 `User-Agent`）、
 * **无引号裸值**（Gson lenient 的实源形态：`com.mfyueduqi.book` / `android` / `5.6.0`；见矩阵行 `b-opt-headers`）、
 * 对象/数组尾随逗号与未加引号的 `{{…}}` 模板占位；对真实语法错误返回 null（不猜测结构，更不走 eval）。
 * 裸值按**整个 token** 分类：恰好 true/false/null 与合法数字保留字面类型，其余按字符串——不做部分匹配。
 */
function normalizeRelaxedJsonObject(text: string): string | null {
  const n = text.length
  let i = 0
  const skipWs = (): void => {
    while (i < n && /\s/.test(text.charAt(i))) i++
  }
  skipWs()
  if (i >= n || text[i] !== '{') return null

  const scanString = (quote: '"' | "'"): string | null => {
    i++ // skip opening quote
    let body = ''
    while (i < n) {
      const ch = text.charAt(i)
      if (ch === '\\') {
        if (i + 1 >= n) return null
        const next = text.charAt(i + 1)
        if (quote === "'" && next === "'") {
          body += "'"
          i += 2
          continue
        }
        if (quote === "'" && next === '"') {
          body += '\\"'
          i += 2
          continue
        }
        body += `\\${next}`
        i += 2
        continue
      }
      if (ch === quote) {
        i++
        return `"${body}"`
      }
      if (ch === '\n') {
        body += '\\n'
        i++
        continue
      }
      if (ch === '\r') {
        body += '\\r'
        i++
        continue
      }
      if (ch === '\t') {
        body += '\\t'
        i++
        continue
      }
      if (ch.charCodeAt(0) < 0x20) {
        body += `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
        i++
        continue
      }
      if (quote === "'" && ch === '"') {
        body += '\\"'
        i++
        continue
      }
      body += ch
      i++
    }
    return null
  }

  const scanTemplatePlaceholder = (): string | null => {
    const start = i
    i += 2 // skip {{
    let depth = 1
    let quote = ''
    while (i < n) {
      const ch = text.charAt(i)
      if (quote !== '') {
        if (ch === '\\' && i + 1 < n) {
          i += 2
          continue
        }
        if (ch === quote) quote = ''
        i++
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch
        i++
        continue
      }
      if (text.startsWith('{{', i)) {
        depth++
        i += 2
        continue
      }
      if (text.startsWith('}}', i)) {
        depth--
        i += 2
        if (depth === 0) return JSON.stringify(text.slice(start, i))
        continue
      }
      i++
    }
    return null
  }

  const out: string[] = ['{']
  i++
  const stack: Array<'object' | 'array'> = ['object']
  let expect: 'key_or_end' | 'colon' | 'value_or_end' | 'comma_or_end' = 'key_or_end'

  while (stack.length > 0) {
    skipWs()
    if (i >= n) return null
    const ch = text.charAt(i)

    if (expect === 'key_or_end') {
      if (ch === '}' && stack[stack.length - 1] === 'object') {
        stack.pop()
        out.push('}')
        i++
        expect = 'comma_or_end'
        continue
      }
      if (ch === '"' || ch === "'") {
        const s = scanString(ch)
        if (s === null) return null
        out.push(s)
        expect = 'colon'
        continue
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const start = i
        i++
        while (i < n && /[\w$-]/.test(text.charAt(i))) i++
        out.push(JSON.stringify(text.slice(start, i)))
        expect = 'colon'
        continue
      }
      return null
    }

    if (expect === 'colon') {
      if (ch !== ':') return null
      out.push(':')
      i++
      expect = 'value_or_end'
      continue
    }

    if (expect === 'value_or_end') {
      if (ch === '}' && stack[stack.length - 1] === 'object') {
        stack.pop()
        out.push('}')
        i++
        expect = 'comma_or_end'
        continue
      }
      if (ch === ']' && stack[stack.length - 1] === 'array') {
        stack.pop()
        out.push(']')
        i++
        expect = 'comma_or_end'
        continue
      }
      if (text.startsWith('{{', i)) {
        const tpl = scanTemplatePlaceholder()
        if (tpl === null) return null
        out.push(tpl)
        expect = 'comma_or_end'
        continue
      }
      if (ch === '{') {
        stack.push('object')
        out.push('{')
        i++
        expect = 'key_or_end'
        continue
      }
      if (ch === '[') {
        stack.push('array')
        out.push('[')
        i++
        expect = 'value_or_end'
        continue
      }
      if (ch === '"' || ch === "'") {
        const s = scanString(ch)
        if (s === null) return null
        out.push(s)
        expect = 'comma_or_end'
        continue
      }
      // 无引号裸值（Gson lenient 的实源形态）：`com.mfyueduqi.book` / `android` / `5.6.0` / `1.2.3.4:8080`。
      // 先把**整个 token** 读到分隔符，再分类：恰好 true/false/null → 字面量；恰好合法数字 → 数字；
      // 其余 → 字符串。按 token 判而不是先跑数字正则，才不会把 `5.6.0` 切成 `5.6` 后卡在第二个点。
      const bare = /^-?[A-Za-z0-9_$][A-Za-z0-9_$.:%+\-/]*/.exec(text.slice(i))
      if (bare !== null) {
        const token = bare[0]
        const isNumber = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)
        out.push(token === 'true' || token === 'false' || token === 'null' || isNumber ? token : JSON.stringify(token))
        i += token.length
        expect = 'comma_or_end'
        continue
      }
      return null
    }

    // expect === 'comma_or_end'
    const top = stack[stack.length - 1]
    if (ch === '}') {
      if (top !== 'object') return null
      stack.pop()
      out.push('}')
      i++
      expect = 'comma_or_end'
      continue
    }
    if (ch === ']') {
      if (top !== 'array') return null
      stack.pop()
      out.push(']')
      i++
      expect = 'comma_or_end'
      continue
    }
    if (ch === ',') {
      i++
      skipWs()
      if (i < n && ((top === 'object' && text[i] === '}') || (top === 'array' && text[i] === ']'))) {
        expect = 'comma_or_end'
        continue
      }
      out.push(',')
      expect = top === 'object' ? 'key_or_end' : 'value_or_end'
      continue
    }
    return null
  }

  skipWs()
  return i === n ? out.join('') : null
}

/** 对象 → 字符串表（标量收、null/对象/数组丢）——「哪些头条目活着」的唯一筛子：`normalizeHeader`、
 *  `rawHeaderFields` 与 `request.ts` 的选项内嵌 headers 共用这一份，值类型口径改一处即三处同改。
 *  HTTP 头值语义是字符串，`{cnid:14001}` 这类裸数字按宿主 `entry.value.toString()` 口径收成 "14001"；
 *  null/嵌套结构没有字符串形态，丢掉而不是猜一个串。 */
export function stringTableOf(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string') out[k] = val
    else if (typeof val === 'number' || typeof val === 'boolean') out[k] = String(val)
  }
  return out
}

/** 存量补推用：按 raw 现读静态头表（规则形态与 `normalizeHeaderRule` 同一把尺）；undefined = 别动这一格。 */
export function rawHeaderFields(raw: unknown): Record<string, string> | undefined {
  const v = (raw as { header?: unknown } | null | undefined)?.header
  if (jsHeaderCodeOf(v) !== null) return undefined
  const obj = parseObjectJson(v)
  if (obj === undefined) return undefined
  return stringTableOf(obj)
}

/** header 值是不是 js 规则形态；是 → 剥掉前缀后的脚本体，否 → null。判据 trim + 大小写不敏感，只有
 *  `@js:` 与 `<js>…</js>` 两种。**刻意不认裸 `js:`**：URL 模板侧的 `grammar.isJsForm` 认它，header 侧不认——
 *  宽窄差是两条语义，不是漂移。判别与剥前缀同住一处：判据放宽而剥法没跟，就成了「判了规则但求值必炸」。 */
export function jsHeaderCodeOf(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  if (/^@js:/i.test(t)) return t.slice(4)
  if (/^<js>/i.test(t)) {
    const close = t.lastIndexOf('<')
    return close > 4 ? t.slice(4, close) : t.slice(4)
  }
  return null
}

/** 动态请求头规则判别（**合并视图版**）：`jsHeaderCodeOf` 认得的形态 → 规则原文（前导空白原样存）；否则 null。 */
export function normalizeHeaderRule(v: unknown): string | null {
  return typeof v === 'string' && jsHeaderCodeOf(v) !== null ? v : null
}

/** 动态请求头规则判别（**raw 源版**，存量重推）：raw.header 是规则字符串 → 原文；在场但非规则 → null；
 *  raw 不是对象 → undefined（别动）。规则形态不是「非法 JSON」——当坏 JSON 丢弃会让动态头不生效。 */
export function rawHeaderRule(raw: unknown): string | null | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  return normalizeHeaderRule((raw as Record<string, unknown>).header)
}
