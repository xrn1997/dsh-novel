import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * 探针状态写口的**单写者**门：
 * - 持久 `status` 的写口共三处，全部住 `probe.ts`：`beginProbe`（写 `probing`）、`abortProbe`（取消/中断回退）、
 *   `applyProbeResult`（verdict 落定）；注册表自身的 `SourceEdit.setStatus` 是唯一实现，其它模块不许直接调。
 * - verdict → status 的**算式**仍只在 `applyProbeResult` 里算一次（`decideProbe` 只有它一个调用方）。
 * 为什么要有机器门：任何新调用方（任务重试、工具面、将来的自动复检）都能悄悄写出第三处
 * `registry.edit(setStatus)`，而 detail 清空 / probedAt 盖章 / 复核排期的口径不会跟着改。
 * 门只认调用点：`setStatus(` 只许出现在 probe.ts 与注册表自己的实现里。
 */

const SRC = fileURLToPath(new URL('../../src', import.meta.url))
const PROBE = join(SRC, 'services', 'sources', 'probe.ts')

/** 允许出现 `setStatus(` 的两个文件（`src/` 相对路径、`/` 分隔）。 */
const OWNERS = new Set(['services/sources/probe.ts', 'services/sources/sources.ts'])

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return tsFiles(p)
    return e.name.endsWith('.ts') ? [p] : []
  })
}

/** 生产文件的 `src/` 相对路径（`/` 分隔），与 OWNERS 同形。 */
function relativeFiles(): string[] {
  return tsFiles(SRC).map((abs) => relative(SRC, abs).split(sep).join('/'))
}

describe('探针 verdict → status 单写者', () => {
  it('`setStatus(` 只出现在 probe.ts 的三个写口与注册表自身', () => {
    const stray = relativeFiles()
      .filter((rel) => !OWNERS.has(rel))
      .filter((rel) => readFileSync(join(SRC, rel), 'utf8').includes('setStatus('))
    expect(stray).toEqual([])
  })

  it('三个写口都还在（防空转门）', () => {
    // 写口被改名/删除时上一条会因全仓一次也不出现而假绿；这条让「门本身失效」也红。
    const probe = readFileSync(PROBE, 'utf8')
    for (const fn of ['beginProbe', 'abortProbe', 'applyProbeResult']) {
      expect(probe, `probe.ts 缺写口 ${fn}`).toContain(`export async function ${fn}(`)
    }
    expect(readFileSync(join(SRC, 'services', 'sources', 'sources.ts'), 'utf8')).toContain('private setStatus(')
  })

  it('verdict → status 的算式只在 applyProbeResult：decideProbe 一处定义 + 一处调用，且调用在 applyProbeResult 内', () => {
    // beginProbe / abortProbe 只做瞬态与回退，不许自己推 verdict→status；算式搬家会让单一判定点失效。
    const probe = readFileSync(PROBE, 'utf8')
    expect(probe.match(/decideProbe\(/g)).toHaveLength(2)          // 定义 + 唯一调用
    expect(probe.indexOf('export async function applyProbeResult(')).toBeLessThan(probe.lastIndexOf('decideProbe('))
  })
})
