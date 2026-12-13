import { lruEvictOldest, lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import type { SourceSession } from './session.js'
import type { EvalContext } from './types.js'

/** `downloadFile` 的进程级暂存表：条数上限 + 单文件字节上限 + 总常驻字节上限。 */

export interface FileStore {
  put(path: string, bytes: Uint8Array): void
  get(path: string): Uint8Array | undefined
}

const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024

export function createFileStore(opts: { entries: number; bytes: number; totalBytes?: number }): FileStore {
  const m = new Map<string, Uint8Array>()
  const totalLimit = opts.totalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  let totalBytes = 0
  return {
    put(path, bytes) {
      if (bytes.byteLength > opts.bytes) {
        throw new Error(`文件超过 ${opts.bytes / 1024 / 1024}MB 上限`)
      }
      const prev = m.get(path)
      if (prev !== undefined) {
        totalBytes -= prev.byteLength
        m.delete(path)
      }
      while (m.size >= opts.entries || (m.size > 0 && totalBytes + bytes.byteLength > totalLimit)) {
        const oldest = m.keys().next().value
        if (oldest === undefined) break
        const evicted = m.get(oldest)
        if (evicted !== undefined) totalBytes -= evicted.byteLength
        m.delete(oldest)
      }
      if (opts.entries > 0 && bytes.byteLength <= totalLimit) {
        lruInsert(m, path, bytes, opts.entries)
        totalBytes += bytes.byteLength
      }
    },
    get: (path) => lruTouch(m, path),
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
    } else {
      lruEvictOldest(this, this.maxKeys)
    }
    return super.set(key, value)
  }
}

export function createRuleVarStore(opts?: { maxScopes?: number; maxKeysPerScope?: number }): RuleVarStore {
  const maxScopes = opts?.maxScopes ?? 256
  const maxKeys = opts?.maxKeysPerScope ?? 64
  const scopes = new Map<string, BoundedVarMap>()

  return {
    ruleVars(scopeKey) {
      const existing = scopes.get(scopeKey)
      if (existing !== undefined) {
        lruTouch(scopes, scopeKey)
        return existing
      }
      const created = new BoundedVarMap(maxKeys)
      lruInsert(scopes, scopeKey, created, maxScopes)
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
