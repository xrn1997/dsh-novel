import type { SourceSession } from './session.js'
import type { EvalContext } from './types.js'

/** `downloadFile` 的进程级暂存表：条数上限 + 单文件字节上限。上限与淘汰顺序必须住在可单测的构造器里，
 *  不能埋在 js-protocol 的模块级 Map 与 interface 之外。生产仍是模块级单例（只有一处 adapter）。
 *
 *  边界如实：两道闸限的是**条目数与单文件大小**，不是总常驻字节——上限相乘的最坏情况仍达 4GB；要收总
 *  盘子得再加一道字节计数淘汰，当前没加（输入里下载的是 KB 级密钥图）。 */

export interface FileStore {
  put(path: string, bytes: Uint8Array): void
  get(path: string): Uint8Array | undefined
}

export function createFileStore(opts: { entries: number; bytes: number }): FileStore {
  const m = new Map<string, Uint8Array>()
  return {
    put(path, bytes) {
      // 淘汰次序钉死：先判单文件字节上限（超了不入表），再在条数满时淘汰最旧，最后写入。覆盖已有键也照此
      // 次序——「哪一条被挤掉」的可观测结果绑在这条次序上，换序即换行为。
      if (bytes.byteLength > opts.bytes) {
        throw new Error(`文件超过 ${opts.bytes / 1024 / 1024}MB 上限`)
      }
      if (m.size >= opts.entries) {
        const oldest = m.keys().next().value
        if (oldest !== undefined) m.delete(oldest)
      }
      m.set(path, bytes)
    },
    get: (path) => m.get(path),
  }
}

/** 作用域链（ruleData / book / chapter）的跨调用内存缓存：只住进程内存、不落盘，
 *  外层按作用域 LRU 淘汰（默认 256 个），内层单作用域键数设限（默认 64 个）。 */
export interface RuleVarStore {
  ruleVars(scopeKey: string): Map<string, string>
  peekRuleVars(scopeKey: string): Map<string, string> | undefined
  forgetSource(sourceKey: string): void
}

/** 构造跨调用作用域键：读链 chapter → book → source ruleData；写口落当前最窄激活层。 */
export function ruleScopeKeys(
  sourceKey: string,
  bookUrl?: string,
  chapterUrl?: string,
): { readOrder: string[]; writeKey: string } {
  const srcKey = `src\0${sourceKey}\0`
  const bkKey = bookUrl !== undefined && bookUrl !== '' ? `bk\0${sourceKey}\0${bookUrl}` : undefined
  const chKey = chapterUrl !== undefined && chapterUrl !== '' ? `ch\0${sourceKey}\0${chapterUrl}` : undefined
  const readOrder: string[] = []
  if (chKey !== undefined) readOrder.push(chKey)
  if (bkKey !== undefined) readOrder.push(bkKey)
  readOrder.push(srcKey)
  return { readOrder, writeKey: chKey ?? bkKey ?? srcKey }
}

class BoundedVarMap extends Map<string, string> {
  private readonly maxKeys: number

  constructor(maxKeys: number) {
    super()
    this.maxKeys = maxKeys
  }

  override set(key: string, value: string): this {
    if (this.has(key)) {
      this.delete(key)
    } else if (this.size >= this.maxKeys) {
      const oldest = this.keys().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return super.set(key, value)
  }
}

export function createRuleVarStore(opts?: { maxScopes?: number; maxKeysPerScope?: number }): RuleVarStore {
  const maxScopes = opts?.maxScopes ?? 256
  const maxKeys = opts?.maxKeysPerScope ?? 64
  const scopes = new Map<string, BoundedVarMap>()

  const touch = (scopeKey: string, map: BoundedVarMap): void => {
    scopes.delete(scopeKey)
    scopes.set(scopeKey, map)
  }

  return {
    ruleVars(scopeKey) {
      const existing = scopes.get(scopeKey)
      if (existing !== undefined) {
        touch(scopeKey, existing)
        return existing
      }
      if (scopes.size >= maxScopes) {
        const oldest = scopes.keys().next().value
        if (oldest !== undefined) scopes.delete(oldest)
      }
      const created = new BoundedVarMap(maxKeys)
      scopes.set(scopeKey, created)
      return created
    },
    peekRuleVars(scopeKey) {
      return scopes.get(scopeKey)
    },
    forgetSource(sourceKey) {
      const prefixes = [`src\0${sourceKey}\0`, `bk\0${sourceKey}\0`, `ch\0${sourceKey}\0`]
      for (const k of [...scopes.keys()]) {
        if (prefixes.some((p) => k === p || k.startsWith(p))) scopes.delete(k)
      }
    },
  }
}

/** 把会话的变量读/写口挂到 EvalContext（不覆盖调用方已显式提供的钩子）。 */
export function wireSessionVars(ctx: EvalContext, session: SourceSession): void {
  const varKey = ctx.source ?? ctx.baseUrl ?? ''
  if (ctx.sourceVar === undefined) {
    ctx.sourceVar = (k: string): string | undefined => session.peekSourceVars(varKey)?.get(k)
  }
  const bookUrl = typeof ctx.book?.bookUrl === 'string' ? ctx.book.bookUrl : undefined
  const chapterUrl = typeof ctx.chapter?.url === 'string' ? ctx.chapter.url : undefined
  const { readOrder, writeKey } = ruleScopeKeys(varKey, bookUrl, chapterUrl)
  if (ctx.ruleVar === undefined && session.peekRuleVars !== undefined) {
    const peek = session.peekRuleVars.bind(session)
    ctx.ruleVar = (k: string): string | undefined => {
      for (const scopeKey of readOrder) {
        const hit = peek(scopeKey)?.get(k)
        if (hit !== undefined && hit !== '') return hit
      }
      return undefined
    }
  }
  if (ctx.putRuleVar === undefined && session.ruleVars !== undefined) {
    const getMap = session.ruleVars.bind(session)
    ctx.putRuleVar = (k: string, v: string): void => {
      getMap(writeKey).set(k, v)
    }
  }
}
