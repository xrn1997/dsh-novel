import vm from 'node:vm'
import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'

const DEFAULT_JSLIB_CACHE_SIZE = 64
const DEFAULT_SCRIPT_CACHE_SIZE = 256
const MAX_RHINO_REWRITE_PASSES = 16

const REDECLARED_IDENT_RE = /Identifier '([A-Za-z_$][\w$]*)' has already been declared/

export interface CompiledEntry {
  readonly code: string
  readonly script: vm.Script
}

/**
 * 沙箱脚本编译器与预编译缓存：
 * 1. 缓存 `bootstrap`、`jsLib` 与常用用户脚本的 `vm.Script`，消除大库每请求重解析开销；
 * 2. 提供 Rhino 兼容的 `let` 遮蔽形参重声明降级重写，解决 `function f(x){ let x = ... }` 在 V8 下的编译期冲突。
 */
export class ScriptCompiler {
  private readonly bootstrapCache = new Map<string, vm.Script>()
  private readonly jsLibCache = new Map<string, CompiledEntry>()
  private readonly scriptCache = new Map<string, CompiledEntry>()
  private readonly maxJsLib: number
  private readonly maxScripts: number

  constructor(maxJsLib = DEFAULT_JSLIB_CACHE_SIZE, maxScripts = DEFAULT_SCRIPT_CACHE_SIZE) {
    this.maxJsLib = Math.max(0, Math.floor(maxJsLib))
    this.maxScripts = Math.max(0, Math.floor(maxScripts))
  }

  compileBootstrap(bootstrap: string): vm.Script {
    let hit = this.bootstrapCache.get(bootstrap)
    if (hit === undefined) {
      hit = new vm.Script(bootstrap)
      if (this.bootstrapCache.size >= 4) this.bootstrapCache.clear()
      this.bootstrapCache.set(bootstrap, hit)
    }
    return hit
  }

  compileJsLib(jsLib: string): CompiledEntry {
    const hit = this.maxJsLib > 0 ? lruTouch(this.jsLibCache, jsLib) : undefined
    if (hit !== undefined) return hit
    const compiled = this.compileWithRhinoFallback(jsLib)
    if (this.maxJsLib > 0) lruInsert(this.jsLibCache, jsLib, compiled, this.maxJsLib)
    return compiled
  }

  compileUserScript(code: string): CompiledEntry {
    const hit = this.maxScripts > 0 ? lruTouch(this.scriptCache, code) : undefined
    if (hit !== undefined) return hit
    const compiled = this.compileWithRhinoFallback(code)
    if (this.maxScripts > 0) lruInsert(this.scriptCache, code, compiled, this.maxScripts)
    return compiled
  }

  /** 尝试编译；若遇 Rhino 风格的 `let/const` 遮蔽参数重声明 SyntaxError，则按词法重写后重编。 */
  compileWithRhinoFallback(code: string): CompiledEntry {
    try {
      return { code, script: new vm.Script(code) }
    } catch (e) {
      if (isSyntaxError(e) && REDECLARED_IDENT_RE.test(errorMessage(e))) {
        const rewritten = rewriteRhinoParamShadowLet(code)
        if (rewritten !== null) {
          return { code: rewritten, script: new vm.Script(rewritten) }
        }
      }
      throw e
    }
  }

  clear(): void {
    this.bootstrapCache.clear()
    this.jsLibCache.clear()
    this.scriptCache.clear()
  }
}

export const defaultScriptCompiler = new ScriptCompiler()

/** 判定编译期 SyntaxError（兼容跨 realm 错误对象）。 */
export function isSyntaxError(e: unknown): boolean {
  return (
    (e as { constructor?: { name?: string }; name?: string } | null)?.constructor?.name === 'SyntaxError' ||
    (e as { name?: string } | null)?.name === 'SyntaxError'
  )
}

function errorMessage(e: unknown): string {
  return e !== null && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string'
    ? (e as { message: string }).message
    : String(e)
}

/**
 * 词法级重写 Rhino 允许但 V8 拒绝的「形参同名 `let`/`const` 重声明」：
 * 如 `function f(a, key) { let key = ... }` → `function f(a, key) { var key = ... }`。
 * 跳过字符串、模板字面量与注释，仅对触发报错的标识符做定向降级；无法消除则交回 null 照原报错。
 */
export function rewriteRhinoParamShadowLet(code: string): string | null {
  let current = code
  for (let pass = 0; pass < MAX_RHINO_REWRITE_PASSES; pass++) {
    let errMsg: string
    try {
      new vm.Script(current)
      return pass === 0 ? null : current
    } catch (e) {
      if (!isSyntaxError(e)) return null
      errMsg = errorMessage(e)
    }
    const m = REDECLARED_IDENT_RE.exec(errMsg)
    const ident = m?.[1]
    if (ident === undefined) return null
    const next = replaceShadowDeclForIdent(current, ident)
    if (next === null || next === current) return null
    current = next
  }
  try {
    new vm.Script(current)
    return current
  } catch {
    return null
  }
}

interface LexToken {
  readonly kind: 'ident' | 'literal' | 'punct' | 'op'
  readonly text: string
  readonly start: number
  readonly end: number
}

function tokenizeJs(code: string): LexToken[] {
  const tokens: LexToken[] = []
  const n = code.length
  let i = 0
  const tplDepthStack: number[] = []
  let braceDepth = 0

  const skipQuoted = (quote: string): void => {
    i++
    while (i < n) {
      const ch = code.charAt(i)
      if (ch === '\\' && i + 1 < n) {
        i += 2
        continue
      }
      if (ch === quote) {
        i++
        return
      }
      i++
    }
  }

  const scanTemplateChunk = (): 'end' | 'expr' => {
    while (i < n) {
      const ch = code.charAt(i)
      if (ch === '\\' && i + 1 < n) {
        i += 2
        continue
      }
      if (ch === '`') {
        i++
        return 'end'
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2
        braceDepth++
        tplDepthStack.push(braceDepth)
        return 'expr'
      }
      i++
    }
    return 'end'
  }

  while (i < n) {
    const ch = code.charAt(i)
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i++
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i + 1 < n && !(code[i] === '*' && code[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }
    if (ch === '"' || ch === "'") {
      const start = i
      skipQuoted(ch)
      tokens.push({ kind: 'literal', text: code.slice(start, i), start, end: i })
      continue
    }
    if (ch === '`') {
      const start = i
      i++
      const state = scanTemplateChunk()
      tokens.push({ kind: state === 'expr' ? 'punct' : 'literal', text: code.slice(start, i), start, end: i })
      continue
    }
    // 正则字面量启发：前面刚经历运算符/关键字/开括号时才按正则跳过
    if (ch === '/' && isRegexPrefix(tokens[tokens.length - 1])) {
      const start = i
      i++
      let inClass = false
      while (i < n) {
        const c = code.charAt(i)
        if (c === '\\' && i + 1 < n) {
          i += 2
          continue
        }
        if (c === '[' && !inClass) {
          inClass = true
          i++
          continue
        }
        if (c === ']' && inClass) {
          inClass = false
          i++
          continue
        }
        if (c === '/' && !inClass) {
          i++
          break
        }
        if (c === '\n') break
        i++
      }
      while (i < n && /[a-zA-Z]/.test(code.charAt(i))) i++
      tokens.push({ kind: 'literal', text: code.slice(start, i), start, end: i })
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(code.charAt(i + 1)))) {
      const start = i
      if (ch === '0' && /[xXbBoO]/.test(code.charAt(i + 1))) {
        i += 2
        while (i < n && /[0-9a-fA-F_]/.test(code.charAt(i))) i++
      } else {
        while (i < n && /[0-9_.]/.test(code.charAt(i))) i++
        if (i < n && (code.charAt(i) === 'e' || code.charAt(i) === 'E')) {
          i++
          if (i < n && (code.charAt(i) === '+' || code.charAt(i) === '-')) i++
          while (i < n && /[0-9_]/.test(code.charAt(i))) i++
        }
      }
      if (i < n && code.charAt(i) === 'n') i++
      tokens.push({ kind: 'literal', text: code.slice(start, i), start, end: i })
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      i++
      while (i < n && /[\w$]/.test(code.charAt(i))) i++
      tokens.push({ kind: 'ident', text: code.slice(start, i), start, end: i })
      continue
    }
    if (ch === '{') {
      braceDepth++
      tokens.push({ kind: 'punct', text: '{', start: i, end: i + 1 })
      i++
      continue
    }
    if (ch === '}') {
      const resumeTpl = tplDepthStack.length > 0 && tplDepthStack[tplDepthStack.length - 1] === braceDepth
      if (braceDepth > 0) braceDepth--
      tokens.push({ kind: 'punct', text: '}', start: i, end: i + 1 })
      i++
      if (resumeTpl) {
        tplDepthStack.pop()
        const start = i
        const state = scanTemplateChunk()
        if (i > start || state === 'end') {
          tokens.push({ kind: state === 'expr' ? 'punct' : 'literal', text: code.slice(start, i), start, end: i })
        }
      }
      continue
    }
    if (/[()[\],;=:]/.test(ch)) {
      tokens.push({ kind: 'punct', text: ch, start: i, end: i + 1 })
      i++
      continue
    }
    if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
      tokens.push({ kind: 'op', text: code.slice(i, i + 2), start: i, end: i + 2 })
      i += 2
      continue
    }
    const start = i
    i++
    tokens.push({ kind: 'op', text: code.slice(start, i), start, end: i })
  }
  return tokens
}

function isRegexPrefix(prev: LexToken | undefined): boolean {
  if (prev === undefined) return true
  if (prev.kind === 'literal') return false
  if (prev.kind === 'punct') return prev.text !== ')' && prev.text !== ']' && prev.text !== '}'
  if (prev.kind === 'ident')
    return /^(?:return|throw|case|in|of|typeof|void|delete|new|else|do|yield|await)$/.test(prev.text)
  return prev.text !== '++' && prev.text !== '--'
}

/** 定位函数体首层对 `ident` 的 `let`/`const` 重声明，替换为 `var`；若仅在顶层重声明，降级顶层 `let`/`const`。 */
function replaceShadowDeclForIdent(code: string, ident: string): string | null {
  const tokens = tokenizeJs(code)
  const fnDepthStack: Array<{ depth: number; params: Set<string> }> = []
  let depth = 0
  let fallbackReplace: { start: number; end: number } | null = null

  const extractParams = (openIdx: number): { closeIdx: number; params: Set<string> } | null => {
    let paren = 0
    const params = new Set<string>()
    let k = openIdx
    while (k < tokens.length) {
      const t = tokens[k]
      if (t === undefined) break
      if (t.text === '(') paren++
      else if (t.text === ')') {
        paren--
        if (paren === 0) return { closeIdx: k, params }
      } else if (t.kind === 'ident') {
        params.add(t.text)
      }
      k++
    }
    return null
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === undefined) break

    if (t.kind === 'ident' && t.text === 'function') {
      let p = i + 1
      if (tokens[p]?.kind === 'ident') p++ // skip optional function name
      if (tokens[p]?.text === '(') {
        const parsed = extractParams(p)
        if (parsed !== null && tokens[parsed.closeIdx + 1]?.text === '{') {
          fnDepthStack.push({ depth: depth + 1, params: parsed.params })
        }
      }
    }

    if (t.text === '{') {
      depth++
      continue
    }
    if (t.text === '}') {
      while (fnDepthStack.length > 0 && (fnDepthStack[fnDepthStack.length - 1]?.depth ?? 0) >= depth) {
        fnDepthStack.pop()
      }
      if (depth > 0) depth--
      continue
    }

    if (t.kind === 'ident' && (t.text === 'let' || t.text === 'const')) {
      const next = tokens[i + 1]
      if (next?.kind === 'ident' && next.text === ident) {
        const currentFn = fnDepthStack[fnDepthStack.length - 1]
        if (currentFn !== undefined && currentFn.depth === depth && currentFn.params.has(ident)) {
          return `${code.slice(0, t.start)}var${code.slice(t.end)}`
        }
        if (depth === 0 && fallbackReplace === null) {
          fallbackReplace = { start: t.start, end: t.end }
        }
      }
    }
  }

  if (fallbackReplace !== null) {
    return `${code.slice(0, fallbackReplace.start)}var${code.slice(fallbackReplace.end)}`
  }
  return null
}
