import type { Facet, SegmentLoc } from './types.js'
import { UnsupportedRuleError } from './errors.js'
import { compileUserRegex } from './regex-guard.js'

// ── AST 定义 ──────────────────────────────────────────────────────────

type PathStep = { kind: 'prop'; name: string } | { kind: 'index'; value: number }

export type FilterValue =
  | { kind: 'literal'; value: unknown }
  | { kind: 'regex'; regex: RegExp }
  | { kind: 'path'; root: 'current' | 'document'; steps: PathStep[] }

export type CompareOp = '==' | '!=' | '===' | '!==' | '<' | '<=' | '>' | '>=' | '=~'

export type FilterExpr =
  | { kind: 'or'; left: FilterExpr; right: FilterExpr }
  | { kind: 'and'; left: FilterExpr; right: FilterExpr }
  | { kind: 'not'; expr: FilterExpr }
  | { kind: 'exists'; target: FilterValue }
  | { kind: 'compare'; op: CompareOp; left: FilterValue; right: FilterValue }

export const NAME_CHAR = /[\w$]/

/** 方括号属性与过滤器共用的引号串。反斜杠转义下一字符，end 指向闭引号之后。 */
export function readQuoted(src: string, start: number): { value: string; end: number } | null {
  const quote = src[start]
  if (quote !== '"' && quote !== "'") return null
  let value = ''
  for (let i = start + 1; i < src.length; i++) {
    const ch = src.charAt(i)
    if (ch === quote) return { value, end: i + 1 }
    value += ch === '\\' ? src.charAt(++i) : ch
  }
  return null
}

export function reject(path: string, loc: SegmentLoc, facet: Facet, reason: string): never {
  throw new UnsupportedRuleError(`JSONPath 子集不支持该语法：${reason}（路径: ${JSON.stringify(path)}）`, {
    ...loc,
    facet,
  })
}

// ── 过滤器表达式解析器 ────────────────────────────────────────────────

export class FilterParser {
  private pos = 0
  private readonly src: string
  private readonly fullPath: string
  private readonly loc: SegmentLoc
  private readonly facet: Facet

  constructor(src: string, fullPath: string, loc: SegmentLoc, facet: Facet) {
    this.src = src
    this.fullPath = fullPath
    this.loc = loc
    this.facet = facet
  }

  parse(): FilterExpr {
    this.skipWs()
    if (this.pos >= this.src.length) {
      reject(this.fullPath, this.loc, this.facet, '过滤器表达式为空')
    }
    const expr = this.parseOr()
    this.skipWs()
    if (this.pos < this.src.length) {
      reject(this.fullPath, this.loc, this.facet, `过滤器语法意外字符 ${JSON.stringify(this.src.slice(this.pos))}`)
    }
    return expr
  }

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/.test(this.src.charAt(this.pos))) this.pos++
  }

  private parseOr(): FilterExpr {
    let left = this.parseAnd()
    for (;;) {
      this.skipWs()
      if (!this.src.startsWith('||', this.pos)) return left
      this.pos += 2
      left = { kind: 'or', left, right: this.parseAnd() }
    }
  }

  private parseAnd(): FilterExpr {
    let left = this.parseNot()
    for (;;) {
      this.skipWs()
      if (!this.src.startsWith('&&', this.pos)) return left
      this.pos += 2
      left = { kind: 'and', left, right: this.parseNot() }
    }
  }

  private parseNot(): FilterExpr {
    this.skipWs()
    if (this.src[this.pos] === '!' && this.src[this.pos + 1] !== '=') {
      this.pos++
      return { kind: 'not', expr: this.parseNot() }
    }
    return this.parsePrimary()
  }

  private parsePrimary(): FilterExpr {
    this.skipWs()
    if (this.src[this.pos] === '(') {
      this.pos++
      const inner = this.parseOr()
      this.skipWs()
      if (this.src[this.pos] !== ')') {
        reject(this.fullPath, this.loc, this.facet, '过滤器括号未闭合')
      }
      this.pos++
      return inner
    }
    const left = this.parseValue()
    this.skipWs()
    const op = this.tryReadOp()
    if (op === null) return { kind: 'exists', target: left }
    this.skipWs()
    const right = op === '=~' ? this.parseRegexOrValue() : this.parseValue()
    return { kind: 'compare', op, left, right }
  }

  private tryReadOp(): CompareOp | null {
    const ops: readonly CompareOp[] = ['===', '!==', '==', '!=', '<=', '>=', '=~', '<', '>']
    for (const op of ops) {
      if (this.src.startsWith(op, this.pos)) {
        this.pos += op.length
        return op
      }
    }
    return null
  }

  private parseRegexOrValue(): FilterValue {
    this.skipWs()
    if (this.src[this.pos] === '/') return this.parseRegexLiteral()
    return this.parseValue()
  }

  private parseRegexLiteral(): FilterValue {
    this.pos++ // skip opening /
    let pattern = ''
    let closed = false
    let inClass = false
    while (this.pos < this.src.length) {
      const ch = this.src.charAt(this.pos)
      if (ch === '\\' && this.pos + 1 < this.src.length) {
        pattern += ch + this.src.charAt(this.pos + 1)
        this.pos += 2
        continue
      }
      if (ch === '[' && !inClass) {
        inClass = true
      } else if (ch === ']' && inClass) {
        inClass = false
      } else if (ch === '/' && !inClass) {
        this.pos++
        closed = true
        break
      }
      pattern += ch
      this.pos++
    }
    if (!closed) reject(this.fullPath, this.loc, this.facet, '过滤器正则字面量未闭合')
    let flags = ''
    while (this.pos < this.src.length && /[gimsuy]/.test(this.src.charAt(this.pos))) {
      flags += this.src.charAt(this.pos++)
    }
    try {
      return { kind: 'regex', regex: compileUserRegex(pattern, flags) }
    } catch (e) {
      reject(this.fullPath, this.loc, this.facet, `过滤器正则非法：${(e as Error).message}`)
    }
  }

  private parseValue(): FilterValue {
    this.skipWs()
    const ch = this.src[this.pos]
    if (ch === undefined) {
      reject(this.fullPath, this.loc, this.facet, '过滤器缺少操作数')
    }
    if (ch === '@' || ch === '$') {
      const root = ch === '@' ? 'current' : 'document'
      this.pos++
      const steps = this.parsePathSteps()
      return { kind: 'path', root, steps }
    }
    if (ch === '"' || ch === "'") {
      return { kind: 'literal', value: this.parseString() }
    }
    if (ch === '-' || /\d/.test(ch)) {
      const m = /^-?\d+(?:\.\d+)?/.exec(this.src.slice(this.pos))
      if (m !== null) {
        this.pos += m[0].length
        return { kind: 'literal', value: Number(m[0]) }
      }
    }
    const kw = /^(true|false|null|undefined)\b/.exec(this.src.slice(this.pos))
    if (kw !== null) {
      this.pos += kw[0].length
      const literalMap: Record<string, unknown> = { true: true, false: false, null: null, undefined: undefined }
      return { kind: 'literal', value: literalMap[kw[0]] }
    }
    reject(
      this.fullPath,
      this.loc,
      this.facet,
      `过滤器无法识别的值起点 ${JSON.stringify(this.src.slice(this.pos, this.pos + 16))}`,
    )
  }

  private parseString(): string {
    const token = readQuoted(this.src, this.pos)
    if (token === null) reject(this.fullPath, this.loc, this.facet, '过滤器字符串未闭合')
    this.pos = token.end
    return token.value
  }

  private parsePathSteps(): PathStep[] {
    const steps: PathStep[] = []
    while (this.pos < this.src.length) {
      if (this.src[this.pos] === '.') {
        this.pos++
        const start = this.pos
        while (this.pos < this.src.length && NAME_CHAR.test(this.src.charAt(this.pos))) this.pos++
        if (this.pos === start) {
          reject(this.fullPath, this.loc, this.facet, '过滤器路径点后缺少属性名')
        }
        steps.push({ kind: 'prop', name: this.src.slice(start, this.pos) })
        continue
      }
      if (this.src[this.pos] === '[') {
        this.pos++
        this.skipWs()
        const q = this.src[this.pos]
        if (q === '"' || q === "'") {
          const name = this.parseString()
          this.skipWs()
          if (this.src[this.pos] !== ']') reject(this.fullPath, this.loc, this.facet, '过滤器属性下标未闭合')
          this.pos++
          steps.push({ kind: 'prop', name })
          continue
        }
        const m = /^-?\d+/.exec(this.src.slice(this.pos))
        if (m !== null) {
          this.pos += m[0].length
          this.skipWs()
          if (this.src[this.pos] !== ']') reject(this.fullPath, this.loc, this.facet, '过滤器数字下标未闭合')
          this.pos++
          steps.push({ kind: 'index', value: Number(m[0]) })
          continue
        }
        reject(this.fullPath, this.loc, this.facet, '过滤器不支持该下标形态')
      }
      break
    }
    return steps
  }
}
