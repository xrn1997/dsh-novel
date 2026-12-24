import { readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { tsFiles } from '../../support/repo-files.js'

/**
 * 探针状态写口的**单写者**门：
 * - 持久 `status` 的写口共三处，全部住 `probe.ts` 的 `SourceProber`：私有 `begin`（写 `probing`）、`abort`（取消/中断回退）、
 *   `apply`（verdict 落定）；注册表自身的 `SourceEdit.setStatus` 是唯一实现，其它模块不许直接调。
 * - verdict → status 的**算式**仍只在 `SourceProber` 的 `apply` 里算一次（`decideProbe` 只有它一个调用方）。
 * 为什么要有机器门：任何新调用方（任务重试、工具面、将来的自动复检）都能悄悄写出第三处
 * `registry.edit(setStatus)`，而 detail 清空 / probedAt 盖章 / 复核排期的口径不会跟着改。
 * 门只认调用点：`setStatus(` 只许出现在 probe.ts 与注册表自己的实现里。
 */

const SRC = fileURLToPath(new URL('../../../packages/server/src', import.meta.url))
const PROBE = join(SRC, 'services', 'sources', 'probe.ts')

/** 允许出现 `setStatus(` 的两个文件（`packages/server/src/` 相对路径、`/` 分隔）。 */
const OWNERS = new Set(['services/sources/probe.ts', 'services/sources/sources.ts'])

/** 生产文件的 `packages/server/src/` 相对路径（`/` 分隔），与 OWNERS 同形。 */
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

  it('托管写口都还在（防空转门）', () => {
    // 写口被改名/删除时上一条会因全仓一次也不出现而假绿；这条让「门本身失效」也红。
    const probe = readFileSync(PROBE, 'utf8')
    expect(probe, 'probe.ts 缺托管探针类').toContain('export class SourceProber')
    expect(probe, 'probe.ts 缺托管入口').toContain('async probe(')
    for (const fn of ['private async begin(', 'private async abort(', 'private async apply(']) {
      expect(probe, `SourceProber 缺写口 ${fn}`).toContain(fn)
    }
    expect(readFileSync(join(SRC, 'services', 'sources', 'sources.ts'), 'utf8')).toContain('private setStatus(')
  })

  it('verdict → status 的算式只在 apply：decideProbe 一处定义 + 一处调用，且调用在 apply 内', () => {
    // begin / abort 只做瞬态与回退，不许自己推 verdict→status；算式搬家会让单一判定点失效。
    const probe = readFileSync(PROBE, 'utf8')
    expect(probe.match(/decideProbe\(/g)).toHaveLength(2) // 定义 + 唯一调用
    expect(probe.indexOf('private async apply(')).toBeLessThan(probe.lastIndexOf('decideProbe('))
  })
})
