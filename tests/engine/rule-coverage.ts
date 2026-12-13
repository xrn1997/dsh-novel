import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EngineError } from '@dsh-novel/engine/errors.js'
import { analyze } from '@dsh-novel/engine/rule/semantic.js'
import { lex } from '@dsh-novel/engine/rule/lexer.js'
import { lower } from '@dsh-novel/engine/rule/lowering.js'
import { parseCst, type CstNode } from '@dsh-novel/engine/rule/parser.js'
import type { RuleUsage } from '@dsh-novel/engine/types.js'
import { messageSkeleton } from '../content-audit-classify.js'
import { isRecord } from '../legado-coverage/demand-keys.js'
import { roundOf, type RuleRound } from '../support/rule-round.js'

/**
 * **覆盖闭环读数（删旧三条件①的机器口径；纯函数 + 本机快照读取）**。
 *
 * 口径：分母 = 语料 A 普查面 A 的 **site 集**（`collectRules` 口径：
 * rule 容器全集 × 字段消费者白名单 × 数组展开 × 非空串），两指标分开报——
 *
 * - **解析覆盖** = CST **无 error 节点**：词法/语法层接得住这条规则（error 节点是解析期的具名拒收点）；
 * - **语义覆盖** = 新前端受理成 Plan（`analyze` + `lower` 是 `compileRulePlan` 的两步本体，对同一串
 *   重跑词法/语法层没有第二份信息，故直接用已解析的 CST）。
 *
 * 分开的理由：语义拒收（认不出的段类型等）不该倒扣解析覆盖；CST error 节点则两指标都不算覆盖
 * （语义分析必然也落拒收）。**不按「语法族/形态」分类**：设计没有这棵树，分桶只用于把拒收归并成
 * 可处置的桶（`name | messageSkeleton`，与内容审计同一套骨架）。
 *
 * **分母不许自证**：`readCorpusSnapshot` 同一份文件里也读出旧口径逐 site 结局（`legacyPlans` /
 * `legacyThrows`），报告用它做「分母 = 旧口径受理 + 旧口径拒收」对账——证明和已退役的全语料双跑门
 * （ADR-0159）同源，而不是拿新前端自己的覆盖数反推分母。
 *
 * **不兜底、不伪造**：`parseCst` / `analyze` / `lower` 抛非 `EngineError` = 前端 bug，记 `panics`、不折算
 * 成拒收（拒收桶必须是带段级定位的引擎错误）；panics 由门判红。快照缺失或形状坏了直接 throw，
 * 不静默 skip、不换 `sources.json` 另算一套分母。
 */

/** 规则站点：与 `collectRules` 同形、取自语料 A 快照 site 集（同串不同 usage 算两个站点）。 */
export interface CoverageSite {
  src: string
  where: string
  rule: string
  usage: RuleUsage
}

/** 一个拒收桶：键 = `name | messageSkeleton`，同族的定位差异（段号/原文）已被骨架吸收。 */
export interface CoverageReject {
  name: string
  message: string
  /** 桶内站点条数（不去重：同串多站点各算一条） */
  n: number
  /** 涉及源数（`src` 去重） */
  sources: number
  /** 首例规则原文（按快照遍历序的第一个；本机报告据此原样补 conformance 用例） */
  sample: string
}

export interface CoverageReading {
  /** 分母：快照 site 数（不许为 0） */
  denominator: number
  /** 解析覆盖：CST 无 error 节点的站点数 */
  parseCovered: number
  /** 语义覆盖：受理成 Plan 的站点数 */
  semanticCovered: number
  parseRatio: number
  semanticRatio: number
  /** 拒收桶（按条数降序、同条数按骨架码点序，确定性） */
  rejects: CoverageReject[]
  /** 非 `EngineError` 抛出物处数（前端 bug，不折算拒收） */
  panics: number
}

/** 语料 A 快照：site 集 + 数据源锚 + 旧口径结局分布（同源对账用）。 */
export interface CorpusSnapshot {
  /** 数据源（书源库文件）mtime：日期锚取数据源，不取跑门时刻 */
  asOf: string
  /** 条目（源）数；旧快照缺该字段时 null */
  sources: number | null
  /** 快照里编译入口受理的 site 数（分母对账的一半） */
  legacyPlans: number
  /** 快照里编译入口拒收的 site 数（分母对账的另一半） */
  legacyThrows: number
  sites: CoverageSite[]
}

/** 仓根：`tests/engine/` 往上两级（快照目录固定在仓根下的本机过程目录）。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 语料 A 快照（本机过程产物，不入库）；只认这一份，不换 `sources.json` 另算分母。 */
const SNAPSHOT = path.join(ROOT, '.superpowers', 'corpus', 'sites.json')

/** 单进程只解析一次：12 MB 级 JSON，且快照是只读产物（跑门期间不会变）。 */
let snapshotCache: CorpusSnapshot | undefined

/** 读语料 A 快照；缺失/不可解析/形状坏即 throw（不 skip）。 */
export function readCorpusSnapshot(): CorpusSnapshot {
  snapshotCache ??= readSnapshotFile()
  return snapshotCache
}

/** 只要 site 集时用这个（同一份缓存，不重复解析）。 */
export function readCorpusSites(): CoverageSite[] {
  return readCorpusSnapshot().sites
}

/**
 * 覆盖读数（纯函数，无 I/O）：对每个 site 先看 CST 有无 error 节点、再试受理成 Plan。
 * 空 site 集直接 throw：对着空集合报「覆盖 100%」是本仓判过的最危险假绿。
 */
export function coverageOf(sites: readonly CoverageSite[]): CoverageReading {
  if (sites.length === 0) throw new Error('覆盖读数的分母为 0：站点集为空，不许对着空集合报覆盖')

  let parseCovered = 0
  let semanticCovered = 0
  let panics = 0
  const buckets = new Map<string, { name: string; message: string; n: number; srcs: Set<string>; sample: string }>()

  for (const site of sites) {
    const cst = cstOf(site.rule)
    if (cst === undefined) {
      panics++
      continue
    }
    if (!hasErrorNode(cst)) parseCovered++

    const semantic = semanticOutcomeOf(cst, site.usage)
    if (semantic.kind === 'accepted') {
      semanticCovered++
      continue
    }
    if (semantic.kind === 'panic') {
      panics++
      continue
    }
    const message = messageSkeleton(semantic.error.message)
    const key = `${semantic.error.name} | ${message}`
    const hit = buckets.get(key)
    if (hit === undefined) {
      buckets.set(key, {
        name: semantic.error.name,
        message,
        n: 1,
        srcs: new Set<string>([site.src]),
        sample: site.rule,
      })
    } else {
      hit.n++
      hit.srcs.add(site.src)
    }
  }

  const denominator = sites.length
  return {
    denominator,
    parseCovered,
    semanticCovered,
    parseRatio: parseCovered / denominator,
    semanticRatio: semanticCovered / denominator,
    rejects: [...buckets.values()]
      .sort((a, b) => b.n - a.n || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0))
      .map((bucket) => ({
        name: bucket.name,
        message: bucket.message,
        n: bucket.n,
        sources: bucket.srcs.size,
        sample: bucket.sample,
      })),
    panics,
  }
}

/** 覆盖门逐次记账（本机 JSONL，不入库）的条目形状：轮次由控制器按代码状态点名。 */
export interface CoverageRunRecord {
  round: RuleRound
  runDay: string
  asOf: string
  denominator: number
  parseCovered: number
  semanticCovered: number
  parseRatio: number
  semanticRatio: number
  rejects: number
  panics: number
  legacyPlans: number
  legacyThrows: number
}

/** 记账条目的比值：四位小数（与报告口径一致，可复算）。 */
function roundedRatio(ratio: number): number {
  return Number(ratio.toFixed(4))
}

/**
 * 记账条目（报告与 JSONL 同用本函数点名的轮次）：轮次由控制器按代码状态点名，
 * 本门不读历史记账文件判连续性；非法轮次值经 `roundOf` 首用即抛。
 */
export function coverageRunRecordOf(
  reading: CoverageReading,
  snapshot: CorpusSnapshot,
  runDay: string,
  rawRound: string | undefined,
): CoverageRunRecord {
  return {
    round: roundOf(rawRound),
    runDay,
    asOf: snapshot.asOf,
    denominator: reading.denominator,
    parseCovered: reading.parseCovered,
    semanticCovered: reading.semanticCovered,
    parseRatio: roundedRatio(reading.parseRatio),
    semanticRatio: roundedRatio(reading.semanticRatio),
    rejects: reading.rejects.length,
    panics: reading.panics,
    legacyPlans: snapshot.legacyPlans,
    legacyThrows: snapshot.legacyThrows,
  }
}

/** 词法 + 语法层：抛错 = 前端 panic（不改写成「未覆盖」，那是另一种读数）。 */
function cstOf(rule: string): CstNode | undefined {
  try {
    return parseCst(lex(rule), 'rule')
  } catch {
    return undefined
  }
}

/** CST 里有没有 error 节点：`error` 是 parser 的具名拒收点（混用组合符 / 未闭合 `<js>` 等）。 */
function hasErrorNode(node: CstNode): boolean {
  return node.kind === 'error' || node.children.some((child) => hasErrorNode(child))
}

type SemanticOutcome = { kind: 'accepted' } | { kind: 'rejected'; error: EngineError } | { kind: 'panic' }

/** 语义层：`analyze` + `lower`（= `compileRulePlan` 的两步本体）；非 `EngineError` 是 panic。 */
function semanticOutcomeOf(cst: CstNode, usage: RuleUsage): SemanticOutcome {
  try {
    lower(analyze(cst, 'rule', usage).ir)
    return { kind: 'accepted' }
  } catch (error) {
    if (error instanceof EngineError) return { kind: 'rejected', error }
    return { kind: 'panic' }
  }
}

/** 快照形状判据：字段缺一即红，不把坏行当空规则放过去。 */
function siteOf(value: unknown, label: string): { site: CoverageSite; legacy: 'plan' | 'throw' } {
  if (!isRecord(value)) throw new Error(`语料 A 快照的 ${label} 不是对象，无法当 site 读`)
  const { src, where, rule, usage, outcome } = value
  if (typeof rule !== 'string' || rule.trim() === '') throw new Error(`语料 A 快照的 ${label}.rule 不是非空串`)
  if (!isUsage(usage)) throw new Error(`语料 A 快照的 ${label}.usage 不是 list/value：${String(usage)}`)
  if (!isRecord(outcome)) throw new Error(`语料 A 快照的 ${label}.outcome 缺失：无法做同源分母对账`)
  const legacy = outcome.kind
  if (legacy !== 'plan' && legacy !== 'throw') {
    throw new Error(`语料 A 快照的 ${label}.outcome.kind 不是 plan/throw：${String(legacy)}`)
  }
  return {
    site: {
      src: typeof src === 'string' ? src : '?',
      where: typeof where === 'string' ? where : label,
      rule,
      usage,
    },
    legacy,
  }
}

function isUsage(value: unknown): value is RuleUsage {
  return value === 'list' || value === 'value'
}

function readSnapshotFile(): CorpusSnapshot {
  if (!fs.existsSync(SNAPSHOT)) {
    throw new Error(
      `覆盖门读不到语料 A 快照：${SNAPSHOT} 不存在。\n` +
        '  它是在册判据，不做静默跳过、也不换用 sources.json 另算一套分母——' +
        '先跑 `DSH_RULE_CORPUS=1` 的快照门生成 corpus/sites.json。',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'))
  } catch (error) {
    throw new Error(`语料 A 快照不可解析（JSON 坏了）：${SNAPSHOT}`, { cause: error })
  }
  if (!isRecord(parsed)) throw new Error(`语料 A 快照根不是对象：${SNAPSHOT}`)
  const rawSites: unknown[] = Array.isArray(parsed.sites) ? (parsed.sites as unknown[]) : []
  if (rawSites.length === 0) throw new Error(`语料 A 快照的 sites 为空：${SNAPSHOT}`)
  const asOf = parsed.asOf
  if (typeof asOf !== 'string' || asOf === '') throw new Error(`语料 A 快照缺数据源 mtime 锚（asOf）：${SNAPSHOT}`)

  const sites: CoverageSite[] = []
  let legacyPlans = 0
  let legacyThrows = 0
  for (const [index, raw] of rawSites.entries()) {
    const { site, legacy } = siteOf(raw, `sites[${index}]`)
    sites.push(site)
    if (legacy === 'plan') legacyPlans++
    else legacyThrows++
  }
  return {
    asOf,
    sources: typeof parsed.sources === 'number' ? parsed.sources : null,
    legacyPlans,
    legacyThrows,
    sites,
  }
}
