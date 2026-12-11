import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  ANCHOR_FREE_TEXT,
  CODE_ANCHORS,
  attributeError,
  classifyAudits,
  isEngineKind,
  searchFaceStageOf,
} from './content-audit-classify.js'

/**
 * 归因器的两条钉子：
 *  1. 每种成因各判各的（消息取自真机审计报告原文）；
 *  2. 凡是**本仓自己写下的**抛错锚点，必须在源码树里真实存在——锚点失配会让归因静默跑偏，
 *     把本仓缺口读成站点侧，等于给自己放水。
 */

const realMessages = {
  hostGapMissingMethod: {
    name: 'JsSandboxError',
    message: '[content#段0] 脚本编译/同步执行失败：result.select(...).remove is not a function（第2行）',
  },
  hostGapSegment: {
    name: 'UnsupportedRuleError',
    message: '[toc#段2] 无法识别的段类型（default 段白名单之外）（规则片段: "text下一页"）',
  },
  guardTocFallback: {
    name: 'RuleEvalError',
    message: '[toc#段0] 目录 URL 规则未取到任何章节地址（段 ruleChapterUrl: href；1 条全部回退目录页 https://x.com/a）',
  },
  guardAndroid: {
    name: 'JsSandboxError',
    message: '[detail#段2] 脚本编译/同步执行失败：java.webView 不支持：需要安卓宿主环境（第297行）',
  },
  hostGapWebviewUnwired: {
    name: 'JsSandboxError',
    message:
      '[search#段0] 脚本编译/同步执行失败：java.startBrowserAwait 需要真浏览器 WebView（ctx.webView 未接线）（第39行）',
  },
  hostGapWebviewMissing: {
    name: 'JsSandboxError',
    message: '[search#段0] 脚本编译/同步执行失败：该源未提供 WebView 能力（fetcher.webview 缺失）（第39行）',
  },
  hostGapWebviewUnavailable: {
    name: 'JsSandboxError',
    message: '[search#段0] 脚本编译/同步执行失败：WebView 不可用：未找到可启动的 Edge/Chrome（第39行）',
  },
  guardRegexDeadline: {
    name: 'RuleEvalError',
    message: '[content#段3] AllInOne 正则求值超时（疑似灾难性回溯）：^(?:a+)+$（命中 0 个）（规则片段: "…"）',
  },
  siteSideNullMatch: {
    name: 'JsSandboxError',
    message: "[toc#段0] 脚本编译/同步执行失败：Cannot read properties of null (reading '1')（第2行）",
  },
  siteSideZeroHit: {
    name: 'RuleEvalError',
    message: '[content#段0] 正文规则没取到内容（命中 0 个）（规则片段: ".reader-contents@html"）',
  },
  // 探针在搜索面的自述形态（`probe.ts` 的 fail('RuleEvalError', …)）：关键词全试完仍 0 条目行 /
  // 有行但装配不成书。两者都是站点当次响应的问题，不是引擎读法差异。
  siteSideProbeZeroHit: {
    name: 'RuleEvalError',
    message: '搜索列表 0 命中（关键词「书」「小说」「的」均无结果；段 ruleBookList: $.data）',
  },
  siteSideProbeAssembleFail: {
    name: 'RuleEvalError',
    message: '搜索列表有条目行但一行都装配不成书（关键词「书」「小说」「的」均未装配出书目；段 ruleBookName: null）',
  },
  networkInScript: {
    name: 'JsSandboxError',
    message: '[search#段-1] 脚本执行抛错：网络错误: https://x.com（TypeError: fetch failed）（第25行）',
  },
  plainFetch: { name: 'FetchError', message: '请求失败 400: https://x.com/api' },
  unclassified: { name: 'RuleEvalError', message: '[toc#段1] 从来没见过的措辞形态' },
}

describe('审计失败归因', () => {
  it('本仓宿主面/语法缺口 → host-gap', () => {
    expect(attributeError(realMessages.hostGapMissingMethod)).toBe('host-gap')
    expect(attributeError(realMessages.hostGapSegment)).toBe('host-gap')
    // 浏览器能力未接线是宿主缺能力（本仓缺口栏），不是「站点坏」——这一栏非零才有下一步可做
    expect(attributeError(realMessages.hostGapWebviewUnwired)).toBe('host-gap')
    // 真实审计链路的两条消息（source-eval / http-webview），不是 ctx 未接线的夹具形态
    expect(attributeError(realMessages.hostGapWebviewMissing)).toBe('host-gap')
    expect(attributeError(realMessages.hostGapWebviewUnavailable)).toBe('host-gap')
  })

  it('刻意闸口（静默跳过 vs 明确失败）→ guard', () => {
    expect(attributeError(realMessages.guardTocFallback)).toBe('guard')
    expect(attributeError(realMessages.guardAndroid)).toBe('guard')
    // 用户正则的死线：这一栏非零就是要人判「大而合法被误杀」，不能被算成站点坏
    expect(attributeError(realMessages.guardRegexDeadline)).toBe('guard')
  })

  it('站点与脚本侧 → site-side', () => {
    expect(attributeError(realMessages.siteSideNullMatch)).toBe('site-side')
    expect(attributeError(realMessages.siteSideZeroHit)).toBe('site-side')
    // 探针的「搜索列表 0 命中 / 装配不成书」是站点侧自述：0 命中不是引擎读法差异，下一步查列表规则与站点
    expect(attributeError(realMessages.siteSideProbeZeroHit)).toBe('site-side')
    expect(attributeError(realMessages.siteSideProbeAssembleFail)).toBe('site-side')
  })

  it('网络侧优先于脚本错（java.ajax 打不通不是本仓缺口）→ network', () => {
    expect(attributeError(realMessages.networkInScript)).toBe('network')
    expect(attributeError(realMessages.plainFetch)).toBe('network')
  })

  it('对不上任何锚点 → unattributed（不许静默归到轻松的那栏）', () => {
    expect(attributeError(realMessages.unclassified)).toBe('unattributed')
    // 没有错误对象可判也走这一栏；默认 site-side 等于把「没东西可归因」静默算成站点侧
    expect(attributeError(undefined)).toBe('unattributed')
  })

  it('residual 只算 host-gap + unattributed，且只统计引擎类 error name', () => {
    const r = classifyAudits([
      { name: 'A', stage: 'content-error', error: realMessages.hostGapMissingMethod },
      { name: 'B', stage: 'toc', error: realMessages.guardAndroid },
      { name: 'C', stage: 'toc', error: realMessages.siteSideZeroHit },
      { name: 'D', stage: 'toc', error: realMessages.plainFetch },
      { name: 'E', stage: 'ok' },
    ])
    expect(r.byAttribution).toEqual({
      'host-gap': 1,
      guard: 1,
      'site-side': 1,
      network: 0,
      unattributed: 0,
    })
    expect(r.residual).toBe(1)
    // 明细只收引擎类：非引擎类（这里是 FetchError）不进清单，否则「目录 0 章」这类会混进 residual 视图
    expect(r.items.map((i) => i.name)).toEqual(['A', 'B', 'C'])
    expect(isEngineKind(realMessages.plainFetch)).toBe(false)
    expect(isEngineKind(realMessages.hostGapSegment)).toBe(true)
  })

  it('搜索面「没有带地址的条目」按条目数分家（桶名不算归因）', () => {
    // 0 条 = 列表规则零命中，条目的根就没有（站点/列表规则侧）；
    // 有条目 = 书名都出来了、只是地址全 null（bookUrl 规则侧）。两件事的下一步动作不同。
    expect(searchFaceStageOf(0)).toBe('search-no-hit')
    expect(searchFaceStageOf(3)).toBe('no-book-url')
  })

  it('本仓抛错锚点逐条在 src/ 里真实存在（锚点失配＝归因静默跑偏）', () => {
    // 锚点来源横跨根包与已拆出的 workspace 包（engine / shared）。
    const roots = ['packages'].map((p) => path.resolve(process.cwd(), p))
    const texts: string[] = []
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(p)
          continue
        }
        if (p.endsWith('.ts')) texts.push(fs.readFileSync(p, 'utf8'))
      }
    }
    for (const root of roots) walk(root)
    const all = texts.join('\n')
    const dead: string[] = []
    for (const anchors of Object.values(CODE_ANCHORS)) {
      for (const a of anchors) {
        if (ANCHOR_FREE_TEXT.some((skip) => a.startsWith(skip))) continue
        if (!all.includes(a)) dead.push(a)
      }
    }
    expect(dead, `这些锚点在源码树里找不到，归因会把对应失败读成别的成因：${dead.join(' / ')}`).toEqual([])
  })
})
