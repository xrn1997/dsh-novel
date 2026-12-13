import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CASES, type ConformanceCase } from './rule-conformance/cases.js'
import {
  coverageOf,
  coverageRunRecordOf,
  readCorpusSites,
  readCorpusSnapshot,
  type CoverageSite,
} from './rule-coverage.js'
import { roundOf } from '../support/rule-round.js'

/**
 * **覆盖闭环口径（删旧三条件之一）**：分母 = 语料 A 普查面 A 的 site 集
 * （`collectRules` 口径，与已退役的全语料双跑门（ADR-0159）同源）；两个指标分开报——
 *
 * - 解析覆盖 = CST **无 error 节点**（词法/语法层接得住这条规则）；
 * - 语义覆盖 = 新前端（`compileRulePlan` 同一条流水线）**受理成 Plan**。
 *
 * 阈值各 `>= 0.99`。两个指标分开的理由：语义拒收（例如认不出的段类型）不该倒扣解析覆盖；
 * CST error 节点则两指标都不算覆盖（分析必然也落拒收）。
 *
 * 前半是纯函数用例（零网络、零文件），后半是 `DSH_RULE_COVERAGE=1` 的本机覆盖门：门读本机过程目录的
 * `corpus/sites.json`（不入库），缺失即红、不 skip、不换 `sources.json` 另算分母——否则换一台机器
 * 会在另一个语料基准上宣告覆盖达标。
 *
 * 分母不许自证：快照同时记着旧口径的逐 site 结局，报告用「分母 = 旧口径受理 + 旧口径拒收」对账，
 * 证明与已退役的全语料双跑门（ADR-0159）同源（现量 11,025 = 11,005 + 20），而不是拿新前端自己的分母绕回来。
 */

const THRESHOLD = 0.99

const site = (rule: string, usage: 'list' | 'value' = 'list'): CoverageSite => ({ src: 's', where: 'w', rule, usage })

function caseOf(id: string): ConformanceCase {
  const found = CASES.find((c) => c.id === id)
  if (found === undefined) throw new Error(`语料 C 缺 id：${id}`)
  return found
}

describe('覆盖读数（纯函数）', () => {
  it('分母为 0 即红（不许对着空集合报绿）', () => {
    expect(() => coverageOf([])).toThrow(/分母为 0/)
  })

  it('解析覆盖看 CST error 节点：混用组合符两指标都不算覆盖', () => {
    const r = coverageOf([site(caseOf('b-mixed-reject').rule)])
    expect([r.parseCovered, r.semanticCovered]).toEqual([0, 0])
    expect(r.denominator).toBe(1)
    expect(r.panics).toBe(0)
  })

  it('语义拒收不减解析覆盖；拒收桶按 name|骨架归并（条数/源数/sample 取原文）', () => {
    const c = caseOf('d-index-exclude-conflict')
    const r = coverageOf([site('div.a@text'), site(c.rule, c.usage ?? 'list'), site(c.rule)])
    expect([r.parseCovered, r.semanticCovered]).toEqual([3, 1])
    expect(r.rejects).toHaveLength(1)
    expect(r.rejects[0]).toMatchObject({ n: 2, sources: 1, sample: c.rule })
  })
})

describe('轮次旋钮', () => {
  it('缺省 = 0/3（机制就位冒烟，不计入连续 3 轮判据）', () => {
    expect(roundOf(undefined)).toBe('0/3')
  })

  it('合法轮次 0/3–3/3 逐字回传', () => {
    for (const round of ['0/3', '1/3', '2/3', '3/3']) expect(roundOf(round)).toBe(round)
  })

  it('非法轮次首用即抛，不静默回落', () => {
    expect(() => roundOf('4/3')).toThrow(/DSH_RULE_ROUND/)
    expect(() => roundOf(' 2/3')).toThrow(/DSH_RULE_ROUND/)
  })
})

describe.skipIf(process.env.DSH_RULE_COVERAGE !== '1')('语料 A 覆盖门（DSH_RULE_COVERAGE=1）', () => {
  it('分母 = 快照 site 数；两比值各 ≥ 0.99；panic = 0；报告落 oracle/coverage-p4.md', () => {
    const snapshot = readCorpusSnapshot()
    const sites = readCorpusSites()
    const r = coverageOf(sites)

    // ── 分母与同源对账：分母来自快照全量 site 集，不是新前端收敛出来的子集 ──────────
    expect(r.denominator).toBe(sites.length)
    expect(r.denominator).toBeGreaterThan(0)
    expect(
      snapshot.legacyPlans + snapshot.legacyThrows,
      `快照旧口径结局之和（${snapshot.legacyPlans} + ${snapshot.legacyThrows}）与分母（${r.denominator}）不一致：` +
        'sites.json 形状坏了，或换了一份不属于语料 A 快照 site 集的语料',
    ).toBe(r.denominator)

    // ── 两项判据（阈值与分母无关；漂移只重跑，不钉死某一批的条数）─────────────────
    expect(r.panics, `panic（非 EngineError 抛出物）${r.panics} 处：解析器/语义层 bug 不是拒收`).toBe(0)
    expect(r.parseRatio).toBeGreaterThanOrEqual(THRESHOLD)
    expect(r.semanticRatio).toBeGreaterThanOrEqual(THRESHOLD)

    // ── 报告 + 逐次记账（本机过程产物，不入库）────────────────────────────────
    const oracleDir = path.join(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'),
      '.superpowers',
      'oracle',
    )
    fs.mkdirSync(oracleDir, { recursive: true })
    const runDay = runDayAnchor()
    const record = coverageRunRecordOf(r, snapshot, runDay, process.env.DSH_RULE_ROUND)
    fs.appendFileSync(path.join(oracleDir, 'coverage-runs.jsonl'), `${JSON.stringify(record)}\n`)

    const usageCounts = countBy(sites, (item) => item.usage)
    const containerCounts = countBy(sites, (item) => item.where.split('.')[0] ?? '?')
    const families = casesByFamily()
    const md = [
      '# 语料 A 覆盖闭环报告（P4 删旧前置条件①）',
      '',
      '> 本机过程产物（不入库），由 `DSH_RULE_COVERAGE=1` 门写盘。口径可复算：分母 = 本机语料 A 快照的',
      '> site 集（`collectRules` 口径：rule 容器全集 × 字段消费者白名单 × 数组展开 × 非空串）——与已退役的',
      '> 全语料双跑门（ADR-0159）同源：同一份 `corpus/sites.json`；两项指标各 ≥ 0.99 才算达标。',
      '',
      `- 跑日锚：${runDay}`,
      `- 本轮 = 第 ${record.round} 轮（轮次由控制器按代码状态点名，本门不读历史记账判连续性）`,
      `- 数据源 asOf（书源库文件 mtime，取自快照）：${snapshot.asOf}`,
      ...(snapshot.sources === null ? [] : [`- 源（条目）数：${snapshot.sources}`]),
      `- 分母（site 数 = 快照 sites 数组长度）：${r.denominator}`,
      `- 同源对账（快照旧口径结局）：分母 = 受理 ${snapshot.legacyPlans} + 拒收 ${snapshot.legacyThrows}`,
      `- 解析覆盖（CST 无 error 节点）：${r.parseCovered} / ${r.denominator} = ${ratioText(r.parseRatio)}`,
      `- 语义覆盖（受理成 Plan）：${r.semanticCovered} / ${r.denominator} = ${ratioText(r.semanticRatio)}`,
      `- 阈值：两项各 ≥ ${THRESHOLD}`,
      `- panics（非 EngineError 抛出物，不折算拒收）：${r.panics}`,
      `- 结论：${r.parseRatio >= THRESHOLD && r.semanticRatio >= THRESHOLD && r.panics === 0 ? '**两项覆盖与 panic 判据均达标**' : '**未达标**'}`,
      '',
      '## 拒收桶（`name | messageSkeleton`，逐桶处置见矩阵行 `a-frontend-coverage-closure`）',
      '',
      ...(r.rejects.length === 0
        ? ['无拒收：全部 site 都被新前端受理成 Plan。']
        : [
            '| 条数 | 涉及源数 | 骨架 | 首例（规则原文） |',
            '| ---: | ---: | --- | --- |',
            ...r.rejects.map(
              (reject) =>
                `| ${reject.n} | ${reject.sources} | ${mdCell(`${reject.name} | ${reject.message}`)} | ${mdCell(reject.sample)} |`,
            ),
          ]),
      '',
      '## 分布读数（只报告，不判红）',
      '',
      '> 覆盖口径不按语法形态分类（设计无此物）：下面只报语料构成、拒收桶与既有语料 C 的分族读数，',
      '> 不参与任何断言，也不把 site 归入「族」。',
      '',
      '### 站点用途分布',
      '',
      '| usage | site 数 | 占比 |',
      '| --- | ---: | ---: |',
      ...sortedEntries(usageCounts).map(([usage, n]) => `| ${usage} | ${n} | ${ratioText(n / r.denominator)} |`),
      '',
      '### 站点容器分布（`where` 首段）',
      '',
      '| 容器 | site 数 | 占比 |',
      '| --- | ---: | ---: |',
      ...sortedEntries(containerCounts).map(
        ([container, n]) => `| ${container} | ${n} | ${ratioText(n / r.denominator)} |`,
      ),
      '',
      '### 语料 C 分族分布（A–L 是 P1 冻结基线的 12 族；M / N 是 P3 增补；P4 是本次按语料 A 拒收桶补取）',
      '',
      '| 族 | 条数 | 用例 id |',
      '| --- | ---: | --- |',
      ...families.map(([family, ids]) => `| ${family} | ${ids.length} | ${ids.join(', ')} |`),
      '',
    ]
    fs.writeFileSync(path.join(oracleDir, 'coverage-p4.md'), `${md.join('\n')}\n`)

    console.log(
      `[rule-coverage] 分母 ${r.denominator} site / 解析覆盖 ${r.parseCovered}（${ratioText(r.parseRatio)}）/ ` +
        `语义覆盖 ${r.semanticCovered}（${ratioText(r.semanticRatio)}）/ 拒收桶 ${r.rejects.length} / panic ${r.panics} → ` +
        '本机过程目录 oracle/coverage-p4.md',
    )
  }, 120_000)
})

/** 跑日锚：按本地日期取（日期锚取跑日，不写死某一批数据的 asOf）。 */
function runDayAnchor(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** 比值读数：四位小数（报告要可复算，别只给百分比）。 */
function ratioText(ratio: number): string {
  return ratio.toFixed(4)
}

function countBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const item of items) {
    const key = keyOf(item)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function sortedEntries(counts: ReadonlyMap<string, number>): Array<[string, number]> {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

/**
 * 语料 C 的既有分族读数（只进报告，不参与判据）：族号与 `cases.ts` 的分族注释一致；
 * `rf2/rf3/rf4` 与两条 `e-`/`a-` 用例按注释归 J/K/I/N，其余取 id 首字母的族。
 */
function familyOfCase(id: string): string {
  if (id.startsWith('p4-coverage-')) return 'P4'
  if (id.startsWith('rf2-')) return 'I'
  if (id.startsWith('rf3-')) return 'J'
  if (id.startsWith('rf4-')) return 'K'
  if (id.startsWith('json-mode-')) return 'L'
  if (id === 'e-value-leading-pseudo' || id === 'e-allinone-list-multistage') return 'M'
  if (id === 'a-js-at-inline-replace-tail' || id === 'a-js-at-inline-after-tail') return 'N'
  return id.charAt(0).toUpperCase()
}

function casesByFamily(): Array<[string, string[]]> {
  const families = new Map<string, string[]>()
  for (const c of CASES) {
    const family = familyOfCase(c.id)
    const ids = families.get(family) ?? []
    ids.push(c.id)
    families.set(family, ids)
  }
  return [...families.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

/** 一行化：规则串可能带换行，报告表格里必须先压平。 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/** Markdown 表格单元格：压平换行之外转义竖线，否则骨架里的 `|` 与规则里的 `||` 会撑开列。 */
function mdCell(text: string): string {
  return oneLine(text).replaceAll('|', '\\|')
}
