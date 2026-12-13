import { hasExplicitValueHead, hasListEntryMarker, parseTails } from './grammar.js'
import { lruInsert, lruTouch } from '@dsh-novel/shared/lru.js'
import { isValueTerminal } from './select.js'
import { analyze } from './rule/semantic.js'
import type { Dialect } from './rule/ir.js'
import { lex } from './rule/lexer.js'
import { lower } from './rule/lowering.js'
import { parseCst } from './rule/parser.js'
import { lowerExtended, parseExtended } from './rule/extended.js'
import type { ExtendedPlan } from './rule/extended.js'
import type { Facet, ParsedRule, RuleUsage, Segment } from './types.js'

/** 默认规则编译缓存上限：覆盖数百书源的常用规则且控制内存上界 */
const DEFAULT_COMPILER_CACHE_SIZE = 1024

/** 规则前端的输入方言：只登记规则子语言 provenance（`legado-text`；对象容器与选择器方言不进 IR，见 `ADR-0154`）。 */
const DIALECT: Dialect = 'legado-text'

/**
 * 前端产物形状版本：IR/`ParsedRule` 形状或语义口径变化时抬它——旧缓存键自然失效。
 * v5：extended 组合符前端的 Plan 形状进仓（extended 只经独立入口产出，不进缓存；此版只作产物族代际）。
 */
export const RULE_VERSION = 5

/**
 * 规则编译的**唯一公开入口**：lex → parseCst → analyze → lower（三层单向）。
 *
 * 也是覆盖门、conformance 回放的入口：同一串在别的调用点重拼这四步会慢慢长出第二份流水线，别绕开本函数。
 */
export function compileRulePlan(
  rule: string,
  facet: Facet = 'rule',
  usage: RuleUsage = 'list',
  modeHint?: 'json',
): ParsedRule {
  return lower(analyze(parseCst(lex(rule), facet), facet, usage, modeHint).ir)
}

/**
 * 这条规则是否**只设变量**（全链只有 `@put` 段，没有任何取值段）。`@put:{…}` 在切分之前就被整体
 * 剥掉，剥完为空 ⇒ 取不到新根，于是「纯 @put 的 init」= 只设变量、不换根；当「零命中」报错就是拿
 * 合法形状冒充规则失效（现量与名单只登记在矩阵 `c-rule-book-info-init`，注释不带数）。
 *
 * 多片规则按**全片**判定：根字段只取首片，只看首片会把「首片纯 @put、后续 js 片取值」误判成纯 @put
 * （js 片本身就是取值段）。空支（独立尾片）不贡献取值段，不破坏判定。
 */
export function isPutOnlyRule(rule: string, facet: Facet = 'rule'): boolean {
  const plan = compileRulePlan(rule, facet)
  const pieces = plan.pieces ?? [plan]
  const branches = pieces.flatMap((piece) => piece.branches)
  return branches.length > 0 && branches.every((branch) => branch.segments.every((segment) => segment.kind === 'put'))
}

/** 子规则的求值体：文本 + **已定的用途**。用途与文本绑成一个值，递归入口拿不到「只有文本、用途另配」
 *  的组合；否则新增入口漏判时，链尾未知词会从属性名静默翻成选择器。 */
export interface SubRule {
  readonly rule: string
  readonly usage: RuleUsage
}

/** 子规则求值体的唯一构造点。判据在 `usageOfChain`；最终解析由求值入口按 mode 做（JSON 页的 mode 依赖
 *  子上下文）。`forceUsage` 只收 `'list'`，且只给 getElements/getElement 这类「恒列表」的桥方法用。 */
export function subRuleOf(rule: string, facet: Facet, forceUsage?: Extract<RuleUsage, 'list'>): SubRule {
  if (forceUsage !== undefined) return { rule, usage: forceUsage }
  return { rule, usage: usageOfChain(rule, facet) }
}

/** 取分支里最后一个非 `@put` 段及非 put 段总数：`@put` 不产新值，其前一段才是取值尾。 */
export function lastNonPutSegment(segments: readonly Segment[]): { seg: Segment; nonPutCount: number } | null {
  let seg: Segment | null = null
  let nonPutCount = 0
  for (const s of segments) {
    if (s.kind === 'put') continue
    seg = s
    nonPutCount++
  }
  return seg === null ? null : { seg, nonPutCount }
}

/** 子规则求值的用途判据（getString* / 模板规则插值 / @put 的值共用）：只有**每条非空分支都以显式取值段
 *  收尾**时才用 value——纯选择分支必须留在 list，否则 `finalizePiece` 会把节点串成 outerHTML
 *  （`java.getString("div.item")` 读的是元素内容）。js / getvar / 字面段 / 行模板本身产出值，按 value。
 *  多片规则看最后一片有非 `@put` 段的片（片级尾如 `div.item##a##b<js>result</js>` 的末片是 js，按 value）。
 *  链首 `+` / `@` 两判归 `grammar.ts`（首片剥除经 `parseTails(rule).chain`）。
 *  代价如实：判据先把规则编译一遍（按 value）、求值入口再按定出的用途解析一次，纯词法、零 IO。 */
export function usageOfChain(chain: string, facet: Facet): RuleUsage {
  const headChain = parseTails(chain).chain
  // `+` 是列表入口的标记；value 解析不剥它，按 value 求值会把整条规则读错。
  if (hasListEntryMarker(headChain)) return 'list'
  let plan: ParsedRule
  try {
    plan = compileRulePlan(chain, facet, 'value')
  } catch {
    return 'list' // 解析错误由真正的求值入口带段级定位抛出，这里不重复判死
  }
  const pieces = plan.pieces ?? [plan]
  let targetPiece = pieces[0]
  for (let i = pieces.length - 1; i >= 0; i--) {
    const candidate = pieces[i]
    if (candidate !== undefined && candidate.branches.some((b) => lastNonPutSegment(b.segments) !== null)) {
      targetPiece = candidate
      break
    }
  }
  if (targetPiece === undefined) return 'list'
  const explicitPrefix = pieces.length === 1 && targetPiece.branches.length === 1 && hasExplicitValueHead(headChain)
  let saw = false
  for (const branch of targetPiece.branches) {
    const last = lastNonPutSegment(branch.segments)
    if (last === null) continue // 空分支或纯 @put：没有取值尾可判（与下面 saw 的判据同一条）
    saw = true
    if (!endsInExplicitValue(last.seg, last.nonPutCount, explicitPrefix)) {
      return 'list'
    }
  }
  return saw ? 'value' : 'list'
}

/** 取值尾必须是**显式**的：default 取值段只有在分支确实被 `@` 切成多段、或整条单分支规则以显式 `@`
 *  开头时才用 value；单段裸词（`b`）只是选择器的另一种读法。 */
function endsInExplicitValue(seg: Segment, rawCount: number, explicitPrefix: boolean): boolean {
  if (seg.kind === 'js' || seg.kind === 'getvar' || seg.kind === 'literal' || seg.kind === 'regexRow') return true
  return seg.kind === 'default' && (rawCount > 1 || explicitPrefix) && isValueTerminal(seg)
}

/**
 * **共享缓存键**（约定格式，不得塞其它维度）：
 * `${usage}:${modeHint ?? ''}:${DIALECT}:${RULE_VERSION}:${rule}`。
 *
 * 用途（value/list 链尾未知词语义不同）、模式提示（compat/json）、方言与产物版本都必须参与分键，
 * 否则同一串在不同语义下会互相顶掉。
 */
function sharedKeyOf(usage: RuleUsage, modeHint: 'json' | undefined, rule: string): string {
  return `${usage}:${modeHint ?? ''}:${DIALECT}:${RULE_VERSION}:${rule}`
}

/**
 * 规则编译器：将规则串编译为只读 `ParsedRule` AST，并持有有界 LRU 缓存。
 *
 * 产物只住共享键，**解析期错误不入缓存**：拒收不落键，每次按调用方 `facet` 如实抛出
 * （`UnsupportedRuleError` 不占 LRU 槽）。
 */
export class RuleCompiler {
  private readonly cache = new Map<string, ParsedRule>()
  private readonly maxEntries: number

  constructor(maxEntries = DEFAULT_COMPILER_CACHE_SIZE) {
    this.maxEntries = Math.max(0, Math.floor(maxEntries))
  }

  compile(rule: string, facet: Facet = 'rule', usage: RuleUsage = 'list', modeHint?: 'json'): ParsedRule {
    const key = sharedKeyOf(usage, modeHint, rule)
    const cached = this.lookup(key)
    if (cached !== undefined) return cached
    const parsed = compileRulePlan(rule, facet, usage, modeHint)
    this.remember(key, parsed)
    return parsed
  }

  clear(): void {
    this.cache.clear()
  }

  get size(): number {
    return this.cache.size
  }

  private lookup(key: string): ParsedRule | undefined {
    if (this.maxEntries <= 0) return undefined
    return lruTouch(this.cache, key)
  }

  private remember(key: string, parsed: ParsedRule): void {
    if (this.maxEntries <= 0) return
    lruInsert(this.cache, key, parsed, this.maxEntries)
  }
}

export const defaultRuleCompiler = new RuleCompiler()

/**
 * extended 组合符前端的**独立入口**（opt-in）：
 * `lex → parseCst(extended) → parseExtended → lowerExtended`。
 *
 * 三条硬边界：**不挂 `RuleCompiler` 方法**（缺省档只有唯一编译入口）、**不读档位开关**
 * （显式调用才启用）、**不接缓存**（extended 产物不写共享键，
 * 每次重建；拒收不占 LRU 槽）。compat 的 `compile` 逐字节不变。
 */
export function compileExtendedRule(rule: string, facet: Facet = 'rule', usage: RuleUsage = 'list'): ExtendedPlan {
  return lowerExtended(parseExtended(rule, facet, usage))
}
