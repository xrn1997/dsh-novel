import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EngineError } from '@dsh-novel/engine/errors.js'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import type { Facet, ParsedRule } from '@dsh-novel/engine/types.js'
import { messageSkeleton } from '../content-audit-classify.js'
import { isRecord } from '../legado-coverage/demand-keys.js'
import {
  collectRules,
  corpusReadings,
  errMessageOf,
  errNameOf,
  type CorpusReadings,
  type RuleSite,
} from '../support/rule-sites.js'
import { CASES } from './rule-conformance/cases.js'

/**
 * **语料 A 快照与记分板 v0（`DSH_RULE_CORPUS=1` 才跑；离线、秒级）**——把本机用户书源库的每个规则站点
 * 过一遍编译入口，把产物与四读数落进本机过程目录（不入库），供三处消费：
 * - oracle 差分工具只读 JSON（不 import 仓内 TS）拿「现状受理/拒收」的基线；
 * - 已退役的全语料双跑门（ADR-0159）曾拿同一份 site 清单作归档基线；
 * - 语料 C 也同批落成 JSON，给差分工具回放 conformance 折子。
 *
 * **口径**：规则站点 = `collectRules`（`tests/support/rule-sites.ts`，与解析面普查同一份单点）——rule 容器
 * 全集 × FIELD_CONSUMERS 白名单 × 数组展开 × 非空串；`outcome` 是真跑 `compileRulePlan(rule, 'rule', usage)`
 * 的产物，不是读代码推的。四读数的锚带日期，**同口径现算与锚的差异只打印漂移、不判红**（分母随用户增删源
 * 漂，钉死等于天天改测试）；硬断言只有「分母 > 0」与「`rules ≥ uniqueRuleUsage ≥ uniqueRules`」——后一个
 * 不等式的方向由口径决定：`(rule+usage)` 是 rule 的细分（同串两种用途算两个站点），不是被细分。
 *
 * **非引擎抛出物不是拒收**：编译入口的契约是「认不出的语法抛带段级定位的 `UnsupportedRuleError`」，
 * 抛别的形状是解析器 bug。那种情况本门**当场红**（带 where 与规则片段），绝不兜底成伪造的
 * `facet: 'rule'` / `segmentIndex: 0` 拒收——否则差分会把「旧前端崩了」误归因成「新前端行为不同」。
 *
 * **确定性**：site 顺序 = 条目顺序 × 容器顺序 × 字段录入顺序 × 数组元素顺序；`asOf` 取数据源文件 mtime
 * 而不是跑门时刻。同一个库两次跑，产物逐字节相同——差分工具才能把「变的是新前端」与「变的是源库」分开。
 *
 * 数据源缺失即红、不静默跳过（照解析面普查先例）：本门是「问现库才算得出的读数」那一半。
 */

/** 四读数的锚：口径与设计裁定同一批（库 mtime 即 asOf），不是本机此刻的读数。 */
const ANCHOR = {
  asOf: '2026-12-04T01:56Z',
  sources: 540,
  rules: 11_022,
  uniqueRules: 5_603,
  uniqueRuleUsage: 5_612,
} as const

/** 读数在漂移报告里的固定顺序（别用对象键序碰运气）。 */
const READING_KEYS = ['sources', 'rules', 'uniqueRules', 'uniqueRuleUsage'] as const

/** 仓根：`tests/engine/` 往上两级——产物目录固定在仓根下的本机过程目录。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 拒收骨架分桶：`name | messageSkeleton` → 条数、涉及源数、首例定位。 */
interface RejectBucket {
  n: number
  srcs: Set<string>
  sample: string
}

/** 现状产物：受理记整份计划，拒收记错误类名与段级定位（差分要的是「抛不抛、抛什么」）。 */
type SiteSnapshotOutcome =
  | { kind: 'plan'; plan: ParsedRule }
  | { kind: 'throw'; name: string; facet: Facet; segmentIndex: number }

interface SiteOutcome {
  outcome: SiteSnapshotOutcome
  /** 拒收骨架；受理为空串。 */
  rejectSkeleton: string
}

/**
 * 跑一次编译入口收产物。拒收读 `EngineError` 的 `facet` / `segmentIndex`（段级定位是差分口径的
 * 一部分）。**非引擎抛出物直接 rethrow**：那是解析器 bug，不是「拒收」，不许兜底成伪造的段级定位——
 * 伪造的 `rule#0` 会被差分成当真的拒收去对标新前端，把「旧前端崩了」误归因成「新前端行为不同」。
 */
function outcomeOf(site: RuleSite): SiteOutcome {
  try {
    return { outcome: { kind: 'plan', plan: compileRulePlan(site.rule, 'rule', site.usage) }, rejectSkeleton: '' }
  } catch (e) {
    if (!(e instanceof EngineError)) {
      throw new Error(
        `语料 A：解析期抛出物不是 EngineError（${errNameOf(e)}），是解析器 bug 而不是拒收；` +
          `不兜底成伪造段级定位。site ${site.where}（${site.src}）· 规则片段: ${JSON.stringify(site.rule.slice(0, 160))}`,
        { cause: e },
      )
    }
    return {
      outcome: { kind: 'throw', name: e.name, facet: e.facet, segmentIndex: e.segmentIndex },
      rejectSkeleton: `${errNameOf(e)} | ${messageSkeleton(errMessageOf(e))}`,
    }
  }
}

/** 读数与锚的差异（只打印，不判红）：锚的那批是某天的现量，源库增删后必然不等。 */
function driftOf(live: CorpusReadings): string[] {
  return READING_KEYS.filter((key) => live[key] !== ANCHOR[key]).map(
    (key) => `${key}: 锚（${ANCHOR.asOf}）${ANCHOR[key]} → 现算 ${live[key]}`,
  )
}

/** 分桶按条数降序、同条数按骨架码点序——Map 迭代顺序不参与产物字节。 */
function sortedBuckets(buckets: ReadonlyMap<string, RejectBucket>): Array<[string, RejectBucket]> {
  return [...buckets.entries()].sort((a, b) => b[1].n - a[1].n || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

/** 一行化：规则串可能带换行，日志与表格里都必须先压平。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/** Markdown 表格单元格：压平换行之外还要转义竖线，否则骨架里的 `|` 与规则里的 `||` 会把列撑开。 */
function mdCell(text: string): string {
  return oneLine(text).replaceAll('|', '\\|')
}

describe.skipIf(process.env.DSH_RULE_CORPUS !== '1')('语料 A 快照与记分板 v0（DSH_RULE_CORPUS=1）', () => {
  const sj =
    process.env.DSH_PARSE_CENSUS_FILE ??
    path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'novel', 'sources.json')
  const outDir = path.join(ROOT, '.superpowers', 'corpus')

  it('现库每个规则站点跑编译入口、落 sites.json + cases.json + readings.md，四读数只打印漂移', () => {
    if (!fs.existsSync(sj)) {
      throw new Error(
        `语料 A 读不到书源库：${sj}\n` +
          '  它是在册判据，不做静默跳过——设 DSH_PARSE_CENSUS_FILE 指到 sources.json，' +
          '或导入书源后再跑。',
      )
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(sj, 'utf8'))
    const entries: unknown[] = Array.isArray(parsed)
      ? (parsed as unknown[])
      : isRecord(parsed) && Array.isArray(parsed.sources)
        ? (parsed.sources as unknown[])
        : []
    expect(entries.length, '语料 A 分母为空：书源库读到了 0 个条目').toBeGreaterThan(0)

    const readings = corpusReadings(entries)
    expect(readings.rules, '规则串读数为 0：collectRules 口径没接上数据').toBeGreaterThan(0)
    // 硬断言只有关系自洽：三个面逐级收窄，关系破了说明读数各自用了不同口径。
    // 方向注意：(rule+usage) 是 rule 的细分——同一条串两种用途算两个站点，故 pairs ≥ rule 去重
    // （锚读数 5603 → 5612 就是这个方向），不是反过来。
    expect(
      readings.rules >= readings.uniqueRuleUsage && readings.uniqueRuleUsage >= readings.uniqueRules,
      `四读数关系不自洽：rules ${readings.rules} / uniqueRules ${readings.uniqueRules} / uniqueRuleUsage ${readings.uniqueRuleUsage}`,
    ).toBe(true)

    // ── 逐 site 收现状产物（顺序由 collectRules 的遍历次序决定，产物因此可复算）──────
    const sites = entries.flatMap(collectRules)
    // 快照遍历与四读数必须指向同一份站点集合：口径演进时若只改一边，这里当场红，不许悄悄分叉。
    expect(sites.length, '快照 site 数与四读数 rules 分叉：corpusReadings 口径与快照遍历不是同一次收集').toBe(
      readings.rules,
    )
    const buckets = new Map<string, RejectBucket>()
    let rejected = 0
    const snapshot = sites.map((site) => {
      const { outcome, rejectSkeleton } = outcomeOf(site)
      if (outcome.kind === 'throw') rejected++
      if (rejectSkeleton !== '') {
        const hit = buckets.get(rejectSkeleton) ?? {
          n: 0,
          srcs: new Set<string>(),
          sample: `${site.where} ← ${site.rule.slice(0, 160)}`,
        }
        hit.n++
        hit.srcs.add(site.src)
        buckets.set(rejectSkeleton, hit)
      }
      return { src: site.src, where: site.where, rule: site.rule, usage: site.usage, outcome }
    })

    // ── 落盘：同一批写 sites.json / cases.json，另写人读的 readings.md ────────────────
    const asOf = fs.statSync(sj).mtime.toISOString()
    // `sources` = 条目数（= 四读数分母）；源名集合由 sites[].src 派生，不另列源名表（消费方别再猜）。
    const payload = { asOf, sources: entries.length, sites: snapshot }
    fs.mkdirSync(outDir, { recursive: true })
    fs.writeFileSync(path.join(outDir, 'sites.json'), `${JSON.stringify(payload, null, 2)}\n`)
    fs.writeFileSync(path.join(outDir, 'cases.json'), `${JSON.stringify(CASES, null, 2)}\n`)

    const drift = driftOf(readings)
    const bucketRows = sortedBuckets(buckets)
    const md = [
      '# 语料 A 记分板 v0',
      '',
      '> 本机过程产物（不入库），由 `DSH_RULE_CORPUS=1` 门生成。同一个书源库两次跑，本文件与 `sites.json` / `cases.json` 逐字节相同：',
      '> `asOf` 取数据源文件 mtime，不取跑门时刻。三份产物同批生成，勿拆开引用。',
      '',
      `- 数据源 asOf（库文件 mtime）：${asOf}`,
      `- 条目（源）数：${entries.length}`,
      `- site 数：${sites.length}（受理 ${sites.length - rejected} / 拒收 ${rejected}）`,
      `- 语料 C 条数：${CASES.length}`,
      '',
      '## 四读数（口径 = `collectRules`：rule 容器全集 × FIELD_CONSUMERS 白名单 × 数组展开 × 非空串）',
      '',
      '| 读数 | 现算 | 锚 |',
      '| --- | ---: | ---: |',
      ...READING_KEYS.map((key) => `| ${key} | ${liveOf(readings, key)} | ${ANCHOR[key]} |`),
      '',
      `锚 asOf：${ANCHOR.asOf}。漂移只打印、不判红（分母随用户增删源漂，钉死等于天天改测试）。`,
      '',
      '## 四读数与锚的漂移',
      '',
      ...(drift.length === 0
        ? ['四读数与锚一致。']
        : [
            ...drift.map((line) => `- ${line}`),
            '',
            `> 锚取自另一批数据（库 mtime ${asOf} 与锚 asOf ${ANCHOR.asOf} 不同批）：漂移只说明两批源库不同，` +
              '不代表本门或解析行为的回归。',
          ]),
      '',
      '## 拒收骨架分桶（`name | messageSkeleton`）',
      '',
      ...(bucketRows.length === 0
        ? ['无拒收：现库全部规则站点都被编译入口受理。']
        : [
            '| 条数 | 涉及源数 | 骨架 | 首例 |',
            '| ---: | ---: | --- | --- |',
            ...bucketRows.map(
              ([skeleton, bucket]) =>
                `| ${bucket.n} | ${bucket.srcs.size} | ${mdCell(skeleton)} | ${mdCell(bucket.sample)} |`,
            ),
          ]),
      '',
      '## 非引擎抛出物',
      '',
      '不落盘、不伪造段级定位：编译入口抛的不是 `EngineError` 即解析器 bug，本门当场判红（当次无此读数）。',
      '',
    ]
    fs.writeFileSync(path.join(outDir, 'readings.md'), `${md.join('\n')}\n`)

    // ── 读数（报告，不是通过率）─────────────────────────────────────────────
    console.log(
      `[rule-corpus] 分母 ${entries.length} 源 / 规则串 ${readings.rules} 条 / ` +
        `rule 去重 ${readings.uniqueRules} / (rule+usage) 去重 ${readings.uniqueRuleUsage}`,
    )
    console.log(
      drift.length
        ? `[rule-corpus] 四读数与锚（${ANCHOR.asOf}）漂移 ${drift.length} 处（只提示，不判红）：\n  ${drift.join('\n  ')}`
        : `[rule-corpus] 四读数与锚（${ANCHOR.asOf}）一致`,
    )
    if (bucketRows.length > 0) {
      console.log(`[rule-corpus] 拒收骨架 ${bucketRows.length} 种（判据=受理/拒收对齐，不是通过率）：`)
      for (const [skeleton, bucket] of bucketRows) {
        console.log(
          `    ${String(bucket.n).padStart(5)}×  ${bucket.srcs.size}源  ${oneLine(skeleton)}\n             例: ${oneLine(bucket.sample)}`,
        )
      }
    }
    console.log(
      `[rule-corpus] 落盘：sites ${snapshot.length} 条（受理 ${snapshot.length - rejected} / 拒收 ${rejected}）+ ` +
        `cases ${CASES.length} 条 → 本机过程目录（不入库）`,
    )
  })
})

/** 读数取值（键集固定，避免给四读数另写第二份「哪些键算读数」的定义）。 */
function liveOf(readings: CorpusReadings, key: (typeof READING_KEYS)[number]): number {
  return readings[key]
}
