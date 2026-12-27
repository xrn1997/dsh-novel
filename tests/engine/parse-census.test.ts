import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compileRulePlan } from '@dsh-novel/engine/compiler.js'
import { domHandleOf } from '@dsh-novel/engine/dom.js'
import { isEngineError, UnsupportedRuleError } from '@dsh-novel/engine/errors.js'
import { evaluate } from '@dsh-novel/engine/evaluate.js'
import type { EngineValue, ParsedRule } from '@dsh-novel/engine/types.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { probeJavaSurface } from '../java-surface.js'
import { messageSkeleton } from '../content-audit-classify.js'
import { BRIDGE_GAP_NAMES } from '../legado-coverage/bridge-gaps.js'
import { DEMAND_KEYS, KITCHEN_SINK, allStrings, isRecord } from '../legado-coverage/demand-keys.js'
import { COVERAGE } from '../legado-coverage/matrix.js'
import { collectRules, rawOf, sourceNameOf, type RuleSite } from '../support/rule-sites.js'
import { must } from '../support/fixture.js'

/**
 * **解析面全库普查（`DSH_PARSE_CENSUS=1` 才跑；离线、秒级）**——「书源里写下的规则形态，本插件
 * 都能正确解析」这条目标的**进度读数口**：
 * - **面 A · 规则语法**：每条规则串过 `compileRulePlan`。静态选择器在固定输入上实际求值，另报执行期
 *   才拒收的语法。匹配预期只数有独立样本答案的规则，空命中或求值未抛错均不能证明真实页面取对了。
 * - **面 B · js 宿主调用**：静态抽 `java.<m>(` / `Packages.<a.b.C>` 调用名比对桥表。静态抽名连注释、
 *   死分支也采到，所以**读数给数量与样例、由人判**，断言只对「抽到且不在已知集合」的形态开火。
 * - **面 D · 需求读数表**：登记册那些「N 源带值」的复数入口一条命令全出，判据跟着数字印。**读数本身
 *   不判红**（分母随增删漂，钉死等于每次改库改测试；要防的是复数只能靠不入库的手写脚本）。判红三件
 *   与分母无关的事：表短了/整表全 0（空转）、矩阵行上的需求绑定落空、零读数判据在合成样品上也为 0。
 *
 * 桥面自证（名册 vs 沙箱挂载面、协议表 vs 桩）住默认门 `tests/legado-coverage/bridge-surface.test.ts`；
 * 本门只负责「问现库才算得出」那一半。
 *
 * 判断言：未知形态必须为 0——本仓拒绝过的语法、脚本调过的缺失桥方法，要么实现了，要么在在册集合里
 * 点名并写明去处，**新形态冒出来即红**。字段面的覆盖不再另设冻结分母：本门的调用读数与矩阵
 * 行就是现量；数据源缺失即红不静默 skip；取值语义等价性归
 * `DSH_CONTENT_AUDIT` 真链路，URL 与请求侧形态在覆盖矩阵 B 组在册。
 *
 * **为什么不设「扫代码注释里的现量」这道门**：那样一条子串扫描必然吃进大量假命中（UI 空态、
 * 文件大小、审计分母、正则切词），做对就得养四类豁免表——正是本仓拒绝的宽判据形状。
 * 注释里的数靠两件事管：本表那条命令（能被引用的数必须有键）+ AGENTS「引用前先重数」。
 */
const ON = process.env.DSH_PARSE_CENSUS === '1'

type Rejects = Map<string, { n: number; srcs: Set<string>; sample: string }>

/** 同一份微型 HTML / JSON 用于验证选择器能否执行。期望按用途和原串登记，不从执行结果反推。 */
const VALUE_EXPECTATIONS = new Map<string, EngineValue>([
  ['$.name', { kind: 'value', text: '样书' }],
  ['$.books[0]', { kind: 'value', text: '第一章' }],
  ['tag.a@href', { kind: 'value', text: '/1' }],
  ['//a/text()', { kind: 'value', text: '第一章' }],
])

async function measureRules(sites: RuleSite[]) {
  const html = '<div><a href="/1">第一章</a></div>'
  const ctx = { html, dom: domHandleOf(html), json: { name: '样书', books: ['第一章', '第二章'] } }
  const ruleRejects: Rejects = new Map()
  const evalRejects: Rejects = new Map()
  const unsupported = new Set<string>()
  const mismatches: string[] = []
  const counts = { discovered: sites.length, compiled: 0, executed: 0, completed: 0, expected: 0, matched: 0 }
  const reject = (bucket: Rejects, s: RuleSite, error: unknown) => {
    if (!isEngineError(error)) throw error
    const key = `${error.name} | ${messageSkeleton(error.message)}`
    const hit = bucket.get(key) ?? { n: 0, srcs: new Set<string>(), sample: `${s.where} ← ${s.rule.slice(0, 160)}` }
    hit.n++
    hit.srcs.add(s.src)
    bucket.set(key, hit)
    // 静态样本缺上下文也会引起 RuleEvalError。只把明确的语法拒收计入未知形态。
    if (bucket === ruleRejects || error instanceof UnsupportedRuleError) unsupported.add(key)
  }
  for (const site of sites) {
    const expected = site.usage === 'value' ? VALUE_EXPECTATIONS.get(site.rule) : undefined
    if (expected !== undefined) counts.expected++
    let plan: ParsedRule
    try {
      plan = compileRulePlan(site.rule, 'rule', site.usage)
      counts.compiled++
    } catch (error) {
      reject(ruleRejects, site, error)
      continue
    }
    // 只跑纯选择器链，不执行来源不定的 js、模板、变量读写、正则或替换尾。
    if (
      !(plan.pieces ?? [plan]).every(
        (p) =>
          p.replaces.length === 0 &&
          p.branches.every((b) => b.segments.every((s) => ['default', 'css', 'xpath', 'jsonpath'].includes(s.kind))),
      )
    )
      continue
    counts.executed++
    try {
      const value = await evaluate(plan, ctx, 'rule', site.usage)
      counts.completed++
      if (expected !== undefined) {
        if (isDeepStrictEqual(value, expected)) counts.matched++
        else mismatches.push(`${site.where} ← ${site.rule}`)
      }
    } catch (error) {
      reject(evalRejects, site, error)
    }
  }
  return { ...counts, ruleRejects, evalRejects, unsupported, mismatches }
}

describe('规则站点采集', () => {
  const source = { bookSourceName: '样本', bookSourceUrl: 'https://example.org', searchUrl: '/q={{key}}' }

  it('小书源库也可核对全部零读数，互斥形态各有独立样本', () => {
    expect(DEMAND_KEYS.filter((d) => !KITCHEN_SINK.some(d.test)).map((d) => d.key)).toEqual([])
  })

  it('平铺与对象方言的有效规则同分母，字符串容器和三个逐章标记均进入求值', () => {
    const flat = {
      ruleBookList: '@css:.book',
      ruleBookName: 'tag.a@text',
      ruleDetailInit: '@css:.detail',
      ruleChapterList: 'tag.a',
      ruleChapterName: '@text',
      ruleChapterUrl: '@href',
      ruleChapterIsVip: 'tag.i@text',
      ruleChapterIsVolume: 'tag.h1@text',
      ruleChapterIsPay: '@data-paid',
      ruleContent: '@css:#content@text',
    }
    const object = {
      ruleSearch: { bookList: flat.ruleBookList, name: flat.ruleBookName, checkKeyWord: '测试关键词' },
      ruleBookInfo: { init: flat.ruleDetailInit, tocUrl: '/toc' },
      ruleToc: JSON.stringify({
        chapterList: flat.ruleChapterList,
        chapterName: flat.ruleChapterName,
        chapterUrl: flat.ruleChapterUrl,
        isVip: flat.ruleChapterIsVip,
        isVolume: flat.ruleChapterIsVolume,
        isPay: flat.ruleChapterIsPay,
      }),
      ruleContent: { content: flat.ruleContent, webJs: 'result' },
    }
    const entries = [flat, object, { ...object, ruleBookList: flat.ruleBookList }].map((fields) =>
      must(normalizeSource({ ...source, ...fields }).source, '书源导入'),
    )
    for (const entry of entries) {
      const rules = collectRules(entry)
      expect(rules.map((site) => site.rule).sort()).toEqual(Object.values(flat).sort())
      expect(
        rules
          .filter((site) => site.usage === 'list')
          .map((site) => site.rule)
          .sort(),
      ).toEqual([flat.ruleBookList, flat.ruleDetailInit, flat.ruleChapterList].sort())
    }
  })

  it('Native 取展平后的隐式终端和发现面，未映射的数组仍逐个收集', () => {
    const sites = collectRules({
      name: 'Native',
      url: 'https://example.org',
      ruleContent: 'div.body',
      ruleFind: { url: '/find', ruleSearch: { list: '.items', name: '.name' } },
      ruleSearch: { relatedBooks: ['.a', '', null, '.b'] },
    })
    expect(sites.map(({ rule, usage }) => [rule, usage])).toEqual([
      ['div.body@text', 'value'],
      ['.items', 'list'],
      ['.name@text', 'value'],
      ['.a', 'list'],
      ['.b', 'list'],
    ])
  })

  it('编译、静态规则求值与命中预期分开计数，惰性语法拒收带字段定位，动态规则不执行', async () => {
    const sites = collectRules({
      ruleBookList: '$.books[(@.length-1)]',
      ruleBookName: '$.name',
      ruleAuthor: '//a[unknown()]/text()',
      ruleContent: '@js:throw new Error("不得执行")',
      ruleChapterName: 'tag.li[1,]@text',
      ruleChapterUrl: 'tag.a@href',
      ruleIntro: '$.missing',
    })
    const result = await measureRules(sites)
    expect(result).toMatchObject({ discovered: 7, compiled: 6, executed: 5, completed: 3, expected: 2, matched: 2 })
    expect([...result.ruleRejects.values()].map((r) => r.sample)).toEqual(['rules.ruleChapterName ← tag.li[1,]@text'])
    expect([...result.evalRejects.values()].map((r) => r.sample)).toEqual([
      'rules.ruleBookList ← $.books[(@.length-1)]',
      'rules.ruleAuthor ← //a[unknown()]/text()',
    ])
  })
})

/**
 * 在册已知形态（**按族**登记，不是按整条骨架——骨架被 messageSkeleton 归一成长度类，逐条登记会把门
 * 变成天天改的白名单）。代价如实：**同族内的新样例不报红**，所以每次跑要看「N× M源」读数变化，
 * 别只盯红/绿。
 * 表只为让**新**形态冒出来即红：加条目必须先有矩阵行 id，实现了就删条目——留着当墓碑会被误读成裁决。
 */
const KNOWN_RULE_SHAPES: Record<string, string> = {
  '无法识别的段类型（default 段白名单之外）（规则片段: "#"':
    '无 `@` 单段（`kind: "0"` 等）——取值路径 = `attr(整串)` → 也取空；矩阵 `a-bare-index-segment` 记为不适用（guard 族），非欠账',
  '一条规则混用了多个连接符（|| / && / %%）':
    '刻意分歧（解析期拒）：混用真正走得通的只剩「首个 `||` 命中即停、其后换符残片直抛」这半条路（2026-10-16 现算）——矩阵 `a-combining-mixed`',
  '无法识别的段类型（default 段白名单之外）（规则片段: "…"':
    '语法级不可解析、本仓解析期拒的段：`{baseUrl}` / `java.refreshBookUrl()` / `category_tag.*.*` 解析直抛；`href\\n书名h4` 可解析但零命中——双侧盲区非欠账；矩阵 `a-reject-double-blind`',
  '无法识别的段类型（default 段白名单之外）（规则片段: "<"':
    '`<<js>` 双尖括号笔误：同样解析期直抛——矩阵 `a-reject-double-blind`',
  '无法识别的段类型（default 段白名单之外）（规则片段: "text："':
    '`.author.1@text：` 尾部误写中文全角冒号：语法不可解析，解析期直抛——矩阵 `a-reject-double-blind`',
}

/** 本仓 `java` 挂载面：**问沙箱本体**，探针单点在 `tests/java-surface.ts`；为什么只能问沙箱本体
 * 写在那个文件头上。 */

describe.skipIf(!ON)('解析面全库普查（DSH_PARSE_CENSUS=1）', () => {
  const sj =
    process.env.DSH_PARSE_CENSUS_FILE ??
    path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'novel', 'sources.json')

  it('现库全部规则串过编译入口 + 全部脚本的桥调用名比对桥表', async () => {
    if (!fs.existsSync(sj)) {
      throw new Error(
        `解析面普查读不到书源库：${sj}\n` +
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
    expect(entries.length, '普查分母为空').toBeGreaterThan(0)

    // ── 面 A：规则语法 ──────────────────────────────────────────────
    const sites = entries.flatMap(collectRules)
    const readings = await measureRules(sites)

    // ── 面 B：js 宿主调用 ───────────────────────────────────────────
    const { names: mounted } = await probeJavaSurface()
    const javaCalls = new Map<string, { n: number; srcs: Set<string> }>()
    const packages = new Map<string, { n: number; srcs: Set<string> }>()
    entries.forEach((e, i) => {
      for (const text of allStrings(rawOf(e))) {
        for (const m of text.matchAll(/\bjava\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
          // 正则唯一捕获组匹配成功时必在场；缺席即提取逻辑脱节，当场抛。
          const name = must(m[1], 'java.<方法名> 捕获组')
          const hit = javaCalls.get(name) ?? { n: 0, srcs: new Set<string>() }
          hit.n++
          hit.srcs.add(sourceNameOf(e, `#${i}`))
          javaCalls.set(name, hit)
        }
        for (const m of text.matchAll(/\bPackages\.((?:[A-Za-z_][A-Za-z0-9_]*\.)*(?:[A-Z][A-Za-z0-9_]*))/g)) {
          const name = must(m[1], 'Packages.<类路径> 捕获组')
          const hit = packages.get(name) ?? { n: 0, srcs: new Set<string>() }
          hit.n++
          hit.srcs.add(sourceNameOf(e, `#${i}`))
          packages.set(name, hit)
        }
      }
    })
    // 不再有外部方法名册：所有「脚本调了、本仓没挂」的名字都进缺口面。名字可能是源脚本写错、
    // 扩展名或真缺口——已裁决的缺席项在桥缺口名册逐条点名，新名字在下面判红。
    const bridgeGaps = [...javaCalls.entries()].filter(([n]) => !mounted.has(n))

    // ── 读数（报告，不是通过率）─────────────────────────────────────
    const fmt = (m: Map<string, { n: number; srcs: Set<string> }>) =>
      [...m.entries()]
        .sort((a, b) => b[1].n - a[1].n)
        .map(([k, v]) => `    ${String(v.n).padStart(4)}×  ${v.srcs.size}源  ${k}`)
        .join('\n')
    console.log(
      `\n[parse-census] 分母 ${entries.length} 源 / 规则串 ${sites.length} 条 / ` +
        `java.* 调用名 ${javaCalls.size} 种（未挂 ${bridgeGaps.length} 种）/ Packages 引用 ${packages.size} 种`,
    )
    console.log(
      `[parse-census] 已发现 ${readings.discovered} / 编译通过 ${readings.compiled} / 合成样本实际执行 ${readings.executed}` +
        `（求值完成 ${readings.completed}，含零命中；仅执行纯选择器链）/ 符合预期 ${readings.matched} 条（有预期 ${readings.expected} 条）`,
    )
    for (const [label, rejects] of [
      ['编译拒收', readings.ruleRejects],
      ['合成样本求值出错', readings.evalRejects],
    ] as const) {
      if (rejects.size === 0) continue
      console.log(`[parse-census] ${label} ${rejects.size} 种：`)
      for (const [sk, v] of [...rejects.entries()].sort((a, b) => b[1].n - a[1].n)) {
        console.log(`    ${String(v.n).padStart(4)}×  ${v.srcs.size}源  ${sk}\n             例: ${v.sample}`)
      }
    }
    if (bridgeGaps.length) {
      console.log(`[parse-census] 脚本调了、本仓没挂的 java.* 方法 ${bridgeGaps.length} 种：`)
      console.log(fmt(new Map(bridgeGaps)))
      // 在册那几条**只报不红**（登记过的缺席）；未在册的在下面的断言里判红。
      const rostered = bridgeGaps.filter(([n]) => BRIDGE_GAP_NAMES.has(n)).map(([n]) => n)
      const unlisted = bridgeGaps.filter(([n]) => !BRIDGE_GAP_NAMES.has(n)).map(([n]) => n)
      console.log(`    在册只报：${rostered.join(' / ') || '无'} ｜ 未在册即红：${unlisted.join(' / ') || '无'}`)
    }
    if (packages.size) {
      console.log('[parse-census] Packages 引用（按包名聚合，含本仓已挂的 org.jsoup/jsoup 元素桥）：')
      console.log(fmt(packages))
    }

    // ── 面 D：需求读数表（登记册那些「N 源带值」的复数入口）────────────
    const demand = DEMAND_KEYS.map((d) => ({
      key: d.key,
      label: d.label,
      test: d.test,
      hits: entries.filter((e) => d.test(rawOf(e))).length,
    }))
    // 当下数出 0 的判据，必须在反空转样品上数得出东西来——否则那个 0 分不清「没人用」与「判据坏了」。
    const silentZero = demand.filter((d) => d.hits === 0 && !KITCHEN_SINK.some(d.test)).map((d) => d.key)
    console.log(`[parse-census] 需求读数（分母 ${entries.length} 源；括号内是判据，不是键名——同一个键常有两种数法）：`)
    for (const d of demand) console.log(`    ${String(d.hits).padStart(4)} 源  ${d.label}`)
    // `##` 这条**故意标注分母**：本表只数「过规则引擎的字段」，矩阵 a-replace-tail-* 是「raw 全容器扫」，
    // 两边数字本就该不同——在这里另写一条更弱的判据就是给同一个量造第二份抄本。
    console.log(
      `    ${String(sites.filter((s) => s.rule.includes('##')).length).padStart(4)} 条  含 ## 的规则串（判据=过规则引擎的字段集，窄于矩阵行的 raw 全容器口径）`,
    )

    // ── 面 D 对账：矩阵行上的需求读数绑到可复算的来源 ──────────────────────
    // 键取自本表 hits 与**面 B 已算好的调用名集**（`java.<名>` 走后者，不另立判据）。断言只有一条
    // 硬的：绑的键必须算得出；**数不一致只打印漂移不判红**——那是某天的现量，增删源后必然不等，
    // 判红等于把门变成天天改的白名单。
    const hitsByKey = new Map<string, number>(demand.map((d) => [d.key, d.hits]))
    const demandRows = COVERAGE.filter((row) => row.demand !== undefined)
    // `java.<名>` 一类键：先按矩阵行绑的键铺 0（没人调就是 0，正是绑定要回答的），再用面 B
    // 现读覆盖——只从 javaCalls 起步会让「零调用」的键算不出来，而零恰恰是绑定要能表达的值。
    for (const row of demandRows) {
      for (const binding of row.demand ?? []) {
        if (binding.key.startsWith('java.')) hitsByKey.set(binding.key, 0)
      }
    }
    for (const [name, v] of javaCalls) hitsByKey.set('java.' + name, v.srcs.size)
    const badBinding: string[] = []
    const drift: string[] = []
    for (const row of demandRows) {
      for (const b of row.demand ?? []) {
        const live = hitsByKey.get(b.key)
        if (live === undefined) {
          badBinding.push(`${row.id} 绑的键「${b.key}」面 D 与面 B 都算不出来`)
          continue
        }
        if (live !== b.n) drift.push(`${row.id} · ${b.key}：记的 ${b.n}（截至 ${b.asOf}）→ 现算 ${live}`)
      }
    }
    console.log(
      drift.length
        ? `[parse-census] 需求读数漂移 ${drift.length} 处（只提示，不判红）：\n  ${drift.join('\n  ')}`
        : `[parse-census] 需求读数对账：${demandRows.length} 行的读数与现算一致`,
    )
    expect(badBinding, `读数绑定指向了不存在的东西：\n  ${badBinding.join('\n  ')}`).toEqual([])

    // ── 断言：未知形态为 0 ─────────────────────────────────────────
    // 读数不判红，判据的**形状**判红：表短了、整表全 0、或零读数判据在合成样品上也数不出。
    expect(demand.length, '需求读数表条目过少，判据在空转').toBeGreaterThan(15)
    expect(
      demand.some((d) => d.hits > 0),
      '需求读数表整表为 0：键名或判据错了',
    ).toBe(true)
    // 逐条零读数防空转：现库数出 0 的判据必须在合成样品上数出非 0——「0 需求方」那几行的裁决
    // 整条架在「0 是真 0」上，而判据接不上东西时也会报 0。
    expect(
      silentZero,
      `这些判据当下为 0、在反空转样品上也为 0（分不清「没人用」与「判据坏了」）：${silentZero.join(', ')}`,
    ).toEqual([])
    const knownFamilies = Object.keys(KNOWN_RULE_SHAPES)
    expect(readings.matched, `合成样本与预期不符：${readings.mismatches.join(', ')}`).toBe(readings.expected)
    const unknownShapes = [...readings.unsupported].filter((s) => !knownFamilies.some((k) => s.includes(k)))
    const unknownBridge = bridgeGaps.map(([n]) => n).filter((n) => !BRIDGE_GAP_NAMES.has(n))
    expect(
      { unknownShapes, unknownBridge },
      `出现未在册的新形态。\n  规则语法：${unknownShapes.join(' || ') || '无'}\n` +
        `  js 桥：${unknownBridge.join(' / ') || '无'}\n` +
        '  处理：能实现就实现并删掉在册条目；要排队就补矩阵行 + 写进 KNOWN_* 并注明去处。',
    ).toEqual({ unknownShapes: [], unknownBridge: [] })
  })
})
