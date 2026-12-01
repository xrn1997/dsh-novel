import type { Facet, ParsedRule, RuleUsage } from './types.js'
import { parseRule } from './parse.js'

/** 默认规则编译缓存上限：覆盖数百书源的常用规则且控制内存上界 */
const DEFAULT_COMPILER_CACHE_SIZE = 1024

/**
 * 规则编译器：将规则串编译为只读 `ParsedRule` AST，并持有有界 LRU 缓存。
 * 解析期错误（`UnsupportedRuleError`）不入缓存，每次按调用方 `facet` 如实抛出。
 */
export class RuleCompiler {
  private readonly cache = new Map<string, ParsedRule>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_COMPILER_CACHE_SIZE) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries))
  }

  compile(
    rule: string,
    facet: Facet = 'rule',
    usage: RuleUsage = 'list',
    modeHint?: 'json',
  ): ParsedRule {
    const key = `${usage}:${modeHint ?? ''}:${rule}`
    if (this.maxEntries > 0) {
      const hit = this.cache.get(key)
      if (hit !== undefined) {
        this.cache.delete(key)
        this.cache.set(key, hit)
        return hit
      }
    }
    const parsed = parseRule(rule, facet, usage, modeHint)
    if (this.maxEntries > 0) {
      if (this.cache.size >= this.maxEntries) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
      this.cache.set(key, parsed)
    }
    return parsed
  }

  clear(): void {
    this.cache.clear()
  }

  get size(): number {
    return this.cache.size
  }
}

export const defaultRuleCompiler = new RuleCompiler()
