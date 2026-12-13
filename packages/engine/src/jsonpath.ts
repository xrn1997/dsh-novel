import type { EngineValue, Facet, SegmentLoc } from './types.js'
import { RuleEvalError, UnsupportedRuleError } from './errors.js'
import { compileUserRegex, guardedTest } from './regex-guard.js'

/**
 * JSONPath 引擎（零依赖 OOP 实现：词法解析 + AST 缓存 + `[?(…)]` 过滤器 + 求值器）。
 *
 * 支持：`$`、`.name`、`..name`、`..[...]`、`['name']`、`[n]`（负数从尾数）、`[a:b]`（半开切片 [a,b)）、
 * `[*]` / `[]` / `.*` / `.[*]`、`[?(expr)]` 过滤器（`==`/`!=`/`===`/`!==`/`<`/`<=`/`>``/`>=`/`=~`、
 * `&&`/`||`/`!`、括号分组、存在性测试 `@.prop`）。
 * 拒绝脚本表达式 `[(…)]`、`@`/`&` 特殊符号与非法语法（解析期 `UnsupportedRuleError`，段级定位）。
 *
 * 结果映射（与 `select.reducePicked` 同口径）：取位失败 → Miss；空数组通配 / 过滤器零命中 → 空 List；
 * 非空集合型末段（`[*]` / `[a:b]` / `..name` / `[?(…)]`）恒产 List。
 */

/** `json:`/裸路径归一（Jayway `PathCompiler.compile` 口径）：不以 `$`/`@` 开头的路径统一前缀 `"$."`，
 *  于是 `.BookCard` → `$..BookCard`、`.[?(@.bookName)]` → `$..[?(@.bookName)]`（前导单点 = 递归下降）；
 *  `@` 开头保持原样，由解析器如实拒绝。显式 `$` 起始的路径一字不动（`$.a.b.[*]` 的尾通配仍按根相对）。 */
export function normalizeJsonPath(path: string): string {
  const p = path.trim()
  if (p.startsWith('$') || p.startsWith('@')) return p
  return `$.${p}`
}

// ── AST 定义 ──────────────────────────────────────────────────────────

type PathStep = { kind: 'prop'; name: string } | { kind: 'index'; value: number }

type FilterValue =
  | { kind: 'literal'; value: unknown }
  | { kind: 'regex'; regex: RegExp }
  | { kind: 'path'; root: 'current' | 'document'; steps: PathStep[] }

type CompareOp = '==' | '!=' | '===' | '!==' | '<' | '<=' | '>' | '>=' | '=~'

type FilterExpr =
  | { kind: 'or'; left: FilterExpr; right: FilterExpr }
  | { kind: 'and'; left: FilterExpr; right: FilterExpr }
  | { kind: 'not'; expr: FilterExpr }
  | { kind: 'exists'; target: FilterValue }
  | { kind: 'compare'; op: CompareOp; left: FilterValue; right: FilterValue }

type Token =
  | { kind: 'child'; name: string }
  | { kind: 'descend'; name: string }
  | { kind: 'descendAll' }
  | { kind: 'index'; value: number }
  | { kind: 'slice'; from: number | null; to: number | null }
  | { kind: 'wildcard' }
  | { kind: 'filter'; expr: FilterExpr }

const NAME_CHAR = /[\w$]/
const DEFAULT_PARSER_CACHE_SIZE = 512

function reject(path: string, loc: SegmentLoc, facet: Facet, reason: string): never {
  throw new UnsupportedRuleError(`JSONPath 子集不支持该语法：${reason}（路径: ${JSON.stringify(path)}）`, {
    ...loc,
    facet,
  })
}

function isObjectLike(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

// ── 过滤器表达式解析器 ────────────────────────────────────────────────

class FilterParser {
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
      return { kind: 'literal', value: this.parseString(ch) }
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

  private parseString(quote: string): string {
    this.pos++
    let out = ''
    while (this.pos < this.src.length) {
      const ch = this.src.charAt(this.pos)
      if (ch === '\\' && this.pos + 1 < this.src.length) {
        out += this.src.charAt(this.pos + 1)
        this.pos += 2
        continue
      }
      if (ch === quote) {
        this.pos++
        return out
      }
      out += ch
      this.pos++
    }
    reject(this.fullPath, this.loc, this.facet, '过滤器字符串未闭合')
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
          const name = this.parseString(q)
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

// ── JSONPath 词法解析器（含 AST 缓存）─────────────────────────────────

export class JsonPathParser {
  private readonly cache = new Map<string, readonly Token[]>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_PARSER_CACHE_SIZE) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries))
  }

  parse(rawPath: string, loc: SegmentLoc, facet: Facet): readonly Token[] {
    const path = normalizeJsonPath(rawPath)
    if (path === '') reject(path, loc, facet, '空路径')
    if (path[0] === '@') reject(path, loc, facet, '@ 特殊符号')
    if (path[0] !== '$') reject(path, loc, facet, '路径必须以 $ 开头')

    if (this.maxEntries > 0) {
      const hit = this.cache.get(path)
      if (hit !== undefined) {
        this.cache.delete(path)
        this.cache.set(path, hit)
        return hit
      }
    }

    const tokens = this.tokenize(path, loc, facet)
    if (this.maxEntries > 0) {
      if (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
      this.cache.set(path, tokens)
    }
    return tokens
  }

  clear(): void {
    this.cache.clear()
  }

  private tokenize(path: string, loc: SegmentLoc, facet: Facet): Token[] {
    const tokens: Token[] = []
    let i = 1
    while (i < path.length) {
      const c = path[i]
      if (c === '.') {
        if (path[i + 1] === '.') {
          // `..name` 递归下降或 `..[...]` / `..*` 递归全扫描
          i += 2
          if (path[i] === '[') {
            tokens.push({ kind: 'descendAll' })
            continue
          }
          if (path[i] === '*') {
            i++
            tokens.push({ kind: 'descendAll' }, { kind: 'wildcard' })
            continue
          }
          const start = i
          while (i < path.length && NAME_CHAR.test(path.charAt(i))) i++
          if (i === start) reject(path, loc, facet, `递归下降缺少属性名（位置 ${start}）`)
          tokens.push({ kind: 'descend', name: path.slice(start, i) })
          continue
        }
        i++
        if (path[i] === '[') continue // 冗余点：`.[` —— 吃掉点，下轮走括号分支
        if (path[i] === '*') {
          // `.*` 属性通配
          i++
          tokens.push({ kind: 'wildcard' })
          continue
        }
        const start = i
        while (i < path.length && NAME_CHAR.test(path.charAt(i))) i++
        if (i === start) reject(path, loc, facet, `点后缺少属性名（位置 ${start}）`)
        tokens.push({ kind: 'child', name: path.slice(start, i) })
        continue
      }
      if (c === '[') {
        const end = this.findClosingBracket(path, i)
        if (end === -1) reject(path, loc, facet, `方括号未闭合（位置 ${i}）`)
        const inner = path.slice(i + 1, end).trim()
        i = end + 1
        if (inner === '*' || inner === '') {
          tokens.push({ kind: 'wildcard' })
          continue
        }
        if (inner.startsWith('?')) {
          const rest = inner.slice(1).trim()
          if (!rest.startsWith('(') || !rest.endsWith(')')) {
            reject(path, loc, facet, `过滤器语法错误：${JSON.stringify(inner)}`)
          }
          const expr = new FilterParser(rest.slice(1, -1), path, loc, facet).parse()
          tokens.push({ kind: 'filter', expr })
          continue
        }
        if (inner.startsWith('(') || inner.includes('(')) reject(path, loc, facet, '脚本表达式 [()] 不支持')
        if (/^-?\d+$/.test(inner)) {
          tokens.push({ kind: 'index', value: Number(inner) })
          continue
        }
        if (/^(-?\d+)?:(-?\d+)?$/.test(inner)) {
          const sides = inner.split(':')
          const a = sides[0]
          const b = sides[1]
          if (a === undefined || b === undefined) reject(path, loc, facet, `下标内容不合法：${JSON.stringify(inner)}`)
          tokens.push({ kind: 'slice', from: a === '' ? null : Number(a), to: b === '' ? null : Number(b) })
          continue
        }
        if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
          tokens.push({ kind: 'child', name: inner.slice(1, -1) })
          continue
        }
        reject(path, loc, facet, `下标内容不合法：${JSON.stringify(inner)}`)
      }
      if (c === '@') reject(path, loc, facet, '@ 特殊符号')
      if (c === '&') reject(path, loc, facet, '& 特殊符号')
      reject(path, loc, facet, `意外字符 ${JSON.stringify(c)}（位置 ${i}）`)
    }
    return tokens
  }

  /** 引号与正则字面量感知的平衡 `[...]` 扫描，防止过滤器字符串里的 `]` 提前截断。 */
  private findClosingBracket(path: string, openIndex: number): number {
    let depth = 1
    let quote: string | null = null
    let i = openIndex + 1
    while (i < path.length) {
      const ch = path.charAt(i)
      if (quote !== null) {
        if (ch === '\\' && i + 1 < path.length) {
          i += 2
          continue
        }
        if (ch === quote) quote = null
        i++
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i++
        continue
      }
      if (ch === '/' && this.looksLikeRegexStart(path, i)) {
        i = this.skipRegex(path, i)
        continue
      }
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) return i
      }
      i++
    }
    return -1
  }

  private looksLikeRegexStart(path: string, slashAt: number): boolean {
    let j = slashAt - 1
    while (j >= 0 && /\s/.test(path.charAt(j))) j--
    return j >= 1 && path[j - 1] === '=' && path[j] === '~'
  }

  private skipRegex(path: string, slashAt: number): number {
    let i = slashAt + 1
    let inClass = false
    while (i < path.length) {
      const ch = path.charAt(i)
      if (ch === '\\' && i + 1 < path.length) {
        i += 2
        continue
      }
      if (ch === '[' && !inClass) {
        inClass = true
        i++
        continue
      }
      if (ch === ']' && inClass) {
        inClass = false
        i++
        continue
      }
      if (ch === '/' && !inClass) return i + 1
      i++
    }
    return path.length
  }
}

// ── JSONPath 求值器 ───────────────────────────────────────────────────

export class JsonPathEvaluator {
  evaluate(path: string, tokens: readonly Token[], data: unknown, loc: SegmentLoc, facet: Facet): EngineValue {
    let cur: unknown[] = [data]
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx]
      if (tok === undefined) continue
      const prev = cur
      const nextTok = tokens[idx + 1]
      cur = this.applyToken(cur, tok, nextTok, data, loc, facet)
      // 取位失败 → Miss；空数组通配 / 过滤器零命中 → 空 List（与 select.reducePicked 同口径）
      if (cur.length === 0) {
        if (tok.kind === 'slice' && prev.some(Array.isArray)) {
          return { kind: 'miss', detail: `JSONPath 切片裁空：${path}` }
        }
        if (tok.kind === 'wildcard' && prev.some(Array.isArray)) {
          return { kind: 'list', items: [] }
        }
        if (tok.kind === 'filter' && prev.some((v) => Array.isArray(v) || isObjectLike(v))) {
          return { kind: 'list', items: [] }
        }
      }
    }
    if (cur.length === 0) return { kind: 'miss', detail: `JSONPath 零命中：${path}` }
    const last = tokens[tokens.length - 1]
    const collection =
      last !== undefined &&
      (last.kind === 'wildcard' || last.kind === 'slice' || last.kind === 'descend' || last.kind === 'filter')
    if (collection || cur.length > 1) return { kind: 'list', items: cur.map(stringifyElement) }
    return toValue(cur[0])
  }

  private applyToken(
    cur: unknown[],
    tok: Token,
    nextTok: Token | undefined,
    rootData: unknown,
    loc: SegmentLoc,
    facet: Facet,
  ): unknown[] {
    const out: unknown[] = []
    for (const v of cur) {
      switch (tok.kind) {
        case 'child': {
          if (!isObjectLike(v)) break
          if (!Object.hasOwn(v, tok.name)) break
          const got = v[tok.name]
          if (got !== null && got !== undefined) out.push(got)
          break
        }
        case 'descend':
          descend(v, tok.name, out)
          break
        case 'descendAll':
          descendAll(v, nextTok?.kind === 'filter', out)
          break
        case 'index': {
          if (!Array.isArray(v)) break
          const i = tok.value < 0 ? v.length + tok.value : tok.value
          if (i < 0 || i >= v.length) break
          const got: unknown = v[i]
          if (got !== null && got !== undefined) out.push(got)
          break
        }
        case 'slice': {
          if (!Array.isArray(v)) break
          const from0 = tok.from === null ? 0 : tok.from
          const to0 = tok.to === null ? v.length : tok.to
          const from = from0 < 0 ? v.length + from0 : from0
          const to = to0 < 0 ? v.length + to0 : to0
          for (const el of v.slice(Math.max(from, 0), Math.max(to, 0))) {
            if (el !== null && el !== undefined) out.push(el)
          }
          break
        }
        case 'wildcard': {
          if (Array.isArray(v)) {
            for (const el of v) if (el !== null && el !== undefined) out.push(el)
            break
          }
          if (isObjectLike(v)) {
            for (const el of Object.values(v)) if (el !== null && el !== undefined) out.push(el)
          }
          break
        }
        case 'filter': {
          if (Array.isArray(v)) {
            for (const el of v) {
              if (el !== null && el !== undefined && this.evalFilter(tok.expr, el, rootData, loc, facet)) {
                out.push(el)
              }
            }
            break
          }
          if (isObjectLike(v)) {
            if (this.evalFilter(tok.expr, v, rootData, loc, facet)) out.push(v)
          }
          break
        }
      }
    }
    return out
  }

  private evalFilter(expr: FilterExpr, current: unknown, rootData: unknown, loc: SegmentLoc, facet: Facet): boolean {
    switch (expr.kind) {
      case 'or':
        return (
          this.evalFilter(expr.left, current, rootData, loc, facet) ||
          this.evalFilter(expr.right, current, rootData, loc, facet)
        )
      case 'and':
        return (
          this.evalFilter(expr.left, current, rootData, loc, facet) &&
          this.evalFilter(expr.right, current, rootData, loc, facet)
        )
      case 'not':
        return !this.evalFilter(expr.expr, current, rootData, loc, facet)
      case 'exists': {
        const val = resolveFilterValue(expr.target, current, rootData)
        return val !== undefined && val !== null && val !== false && val !== ''
      }
      case 'compare': {
        const leftVal = resolveFilterValue(expr.left, current, rootData)
        if (expr.op === '=~') {
          if (leftVal === undefined || leftVal === null) return false
          const text =
            typeof leftVal === 'string' || typeof leftVal === 'number' || typeof leftVal === 'boolean'
              ? String(leftVal)
              : JSON.stringify(leftVal)
          const re =
            expr.right.kind === 'regex'
              ? expr.right.regex
              : compileFilterRegex(resolveFilterValue(expr.right, current, rootData), loc, facet)
          if (re === null) return false
          try {
            re.lastIndex = 0
            return guardedTest(re, text)
          } catch (e) {
            throw new RuleEvalError(e instanceof Error ? e.message : String(e), { ...loc, facet, hits: 0 })
          }
        }
        const rightVal = resolveFilterValue(expr.right, current, rootData)
        return compareValues(expr.op, leftVal, rightVal)
      }
    }
  }
}

function compileFilterRegex(raw: unknown, loc: SegmentLoc, facet: Facet): RegExp | null {
  if (typeof raw !== 'string') return null
  try {
    return compileUserRegex(raw, '')
  } catch (e) {
    throw new UnsupportedRuleError(`过滤器正则非法：${(e as Error).message}`, { ...loc, facet })
  }
}

function resolveFilterValue(node: FilterValue, current: unknown, rootData: unknown): unknown {
  if (node.kind === 'literal') return node.value
  if (node.kind === 'regex') return node.regex
  let cur: unknown = node.root === 'current' ? current : rootData
  for (const step of node.steps) {
    if (cur === null || cur === undefined) return undefined
    if (step.kind === 'prop') {
      if ((typeof cur === 'string' || Array.isArray(cur)) && step.name === 'length') {
        cur = cur.length
        continue
      }
      if (typeof cur !== 'object') return undefined
      if (!Object.hasOwn(cur, step.name)) return undefined
      cur = (cur as Record<string, unknown>)[step.name]
    } else {
      if (!Array.isArray(cur)) return undefined
      const idx = step.value < 0 ? cur.length + step.value : step.value
      cur = cur[idx]
    }
  }
  return cur
}

function compareValues(op: Exclude<CompareOp, '=~'>, left: unknown, right: unknown): boolean {
  switch (op) {
    case '===':
      return left === right
    case '!==':
      return left !== right
    case '==':
      return left == right
    case '!=':
      return left != right
    case '<':
      return orderCompare(left, right) < 0
    case '<=':
      return orderCompare(left, right) <= 0
    case '>':
      return orderCompare(left, right) > 0
    case '>=':
      return orderCompare(left, right) >= 0
  }
}

function orderCompare(left: unknown, right: unknown): number {
  if (left === null || left === undefined || right === null || right === undefined) return Number.NaN
  if (typeof left === 'number' && typeof right === 'number') {
    if (Number.isNaN(left) || Number.isNaN(right)) return Number.NaN
    return left < right ? -1 : left > right ? 1 : 0
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0
  }
  const ln = toFiniteNumber(left)
  const rn = toFiniteNumber(right)
  if (ln !== null && rn !== null) return ln < rn ? -1 : ln > rn ? 1 : 0
  return Number.NaN
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const t = v.trim()
    if (t === '') return null
    const n = Number(t)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function descend(node: unknown, name: string, out: unknown[]): void {
  if (Array.isArray(node)) {
    for (const el of node) descend(el, name, out)
    return
  }
  if (!isObjectLike(node)) return
  for (const [k, v] of Object.entries(node)) {
    if (k === name && v !== null && v !== undefined) out.push(v)
    descend(v, name, out)
  }
}

/** 递归全节点遍历：接过滤器时只产出非数组节点（避免同一元素被所在数组与自身各测一次），其余接法保留数组与对象。 */
function descendAll(node: unknown, filterNext: boolean, out: unknown[]): void {
  if (Array.isArray(node)) {
    if (!filterNext) out.push(node)
    for (const el of node) {
      if (el !== null && el !== undefined) descendAll(el, filterNext, out)
    }
    return
  }
  if (isObjectLike(node)) {
    out.push(node)
    for (const v of Object.values(node)) {
      if (v !== null && v !== undefined) descendAll(v, filterNext, out)
    }
    return
  }
  if (filterNext) out.push(node)
}

function stringifyElement(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

function toValue(v: unknown): EngineValue {
  if (v === null || v === undefined) return { kind: 'miss', detail: 'JSONPath 解析到 null' }
  if (Array.isArray(v)) return { kind: 'list', items: v.map(stringifyElement) }
  if (isObjectLike(v)) return { kind: 'value', text: JSON.stringify(v) }
  return { kind: 'value', text: stringifyElement(v) }
}

/**
 * 组合式 JSONPath 引擎：将解析器（AST 缓存）与求值器解耦组合。
 */
export class JsonPathEngine {
  private readonly parser: JsonPathParser
  private readonly evaluator: JsonPathEvaluator

  constructor(parser: JsonPathParser = new JsonPathParser(), evaluator: JsonPathEvaluator = new JsonPathEvaluator()) {
    this.parser = parser
    this.evaluator = evaluator
  }

  evaluate(path: string, data: unknown, loc: SegmentLoc, facet: Facet): EngineValue {
    const tokens = this.parser.parse(path, loc, facet)
    return this.evaluator.evaluate(normalizeJsonPath(path), tokens, data, loc, facet)
  }
}

export const defaultJsonPathEngine = new JsonPathEngine()

/** 求值一条 JSONPath 子集路径：`$` 起始，逐 token 走数据。空态口径见文件头。 */
export function evalJsonPath(path: string, data: unknown, loc: SegmentLoc, facet: Facet): EngineValue {
  return defaultJsonPathEngine.evaluate(path, data, loc, facet)
}
