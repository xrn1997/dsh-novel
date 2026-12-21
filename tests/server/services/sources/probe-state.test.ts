import { describe, expect, it } from 'vitest'
import {
  abortProbe,
  applyProbeResult,
  beginProbe,
  REVIEW_BACKOFF_MS,
  REVIEW_MAX_ROUNDS,
  reviewDueOf,
} from '@dsh-novel/server/services/sources/probe.js'
import type { ProbeOutcome } from '@dsh-novel/server/services/sources/probe.js'
import { SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import { normalizeSource } from '@dsh-novel/server/services/sources/normalize.js'
import { makeTempDir } from '../../../temp-dir.js'
import { must } from '../../../support/fixture.js'
import type { ProbeResult } from '@dsh-novel/shared/wire.js'

const MIN_10 = REVIEW_BACKOFF_MS[0]
const HOUR = REVIEW_BACKOFF_MS[1]
const ok = (t: number): ProbeResult => ({ ok: true, itemCount: 2, firstTitle: '斗罗', probedAt: t })
const netFail = (t: number): ProbeResult => ({
  ok: false,
  itemCount: 0,
  firstTitle: null,
  probedAt: t,
  error: { code: 'FetchError', message: '请求失败 503' },
})
const ruleFail = (t: number): ProbeResult => ({
  ok: false,
  itemCount: 0,
  firstTitle: null,
  probedAt: t,
  error: { code: 'RuleEvalError', message: '[search#段0] 取不到' },
})

async function fresh(): Promise<{ registry: SourceRegistry; id: string }> {
  const dir = await makeTempDir('novel-source-state-')
  const registry = await SourceRegistry.load(dir)
  await registry.edit((tx) =>
    tx.add(normalizeSource({ bookSourceName: 'S', bookSourceUrl: 'https://s.com', ruleContent: '@css:#c@text' })),
  )
  return { registry, id: must(registry.list()[0], 'registry 首条').id }
}

/** **真实写回链**（与 import-job / reading 两条生产调用链同序）：`beginProbe` 拿启动快照 → 探针 verdict →
 *  `applyProbeResult` 带快照写回。不传快照的分档在真实链上读不到「上次状态」，本文件所有矩阵用例都必须走这条。 */
async function probeOnce(registry: SourceRegistry, id: string, r: ProbeResult): Promise<ProbeOutcome> {
  const prev = await beginProbe(registry, id)
  return await applyProbeResult(registry, id, r, prev)
}

describe('源状态机：verdict → status 分档（真实写回链 beginProbe → applyProbeResult）', () => {
  it('未验证 + 网络类失败 → review（首次失败 attempts=0，10 分钟后首轮复核）', async () => {
    const { registry, id } = await fresh()
    const out = await probeOnce(registry, id, netFail(1000))
    expect(out.status).toBe('review')
    expect(registry.get(id)).toMatchObject({
      status: 'review',
      lastProbedAt: 1000,
      probeReview: { attempts: 0, nextAt: 1000 + MIN_10 },
    })
    expect(registry.get(id)?.statusDetail).toContain('待复核')
    expect(registry.get(id)?.statusDetail).toContain('FetchError')
    // 排期只住 sources.json：wire 投影不许多出这一格
    expect(registry.toPublic(must(registry.get(id), 'registry 该条'))).not.toHaveProperty('probeReview')
  })
  it('review + 网络类失败 → 第 1/2 轮未成，退避 60 分钟', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, netFail(1000))
    const out = await probeOnce(registry, id, netFail(2000))
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: 1, nextAt: 2000 + HOUR })
    expect(registry.get(id)?.statusDetail).toContain('复核第 1/2 轮未成')
    expect(registry.get(id)?.statusDetail).toContain('FetchError')
  })
  it('复核第 2 轮再失败 → attempts 上限后 nextAt=null 停自动排期并留痕', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, netFail(1000))
    await probeOnce(registry, id, netFail(2000))
    const out = await probeOnce(registry, id, netFail(3000))
    expect(out.status).toBe('review')
    expect(REVIEW_MAX_ROUNDS).toBe(REVIEW_BACKOFF_MS.length) // 上限随退避档数派生，不是另一处字面量
    expect(registry.get(id)?.probeReview).toEqual({ attempts: REVIEW_MAX_ROUNDS, nextAt: null })
    expect(registry.get(id)?.statusDetail).toContain('复核两轮未成')
  })
  it('review + 探针通过 → verified，detail 与复核排期一并清除', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, netFail(1000))
    const out = await probeOnce(registry, id, ok(2000))
    expect(out.status).toBe('verified')
    expect(registry.get(id)).toMatchObject({ status: 'verified', lastProbedAt: 2000 })
    expect(registry.get(id)?.statusDetail).toBeUndefined()
    expect(registry.get(id)?.probeReview).toBeUndefined()
  })
  it('verified + 网络类失败 → 结论保留 verified，detail 留痕（真实链可达）', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    const out = await probeOnce(registry, id, netFail(2000))
    expect(out.status).toBe('verified')
    expect(registry.get(id)?.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toContain('沿用上次可用结论')
    expect(registry.get(id)?.probeReview).toBeUndefined()
  })
  it('verified + 规则类失败 → broken（新判据可覆盖可用结论）', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    expect((await probeOnce(registry, id, ruleFail(2000))).status).toBe('broken')
  })
  it('未验证 + 规则类失败 → broken（RuleMissing 同档）', async () => {
    const { registry, id } = await fresh()
    const out = await probeOnce(registry, id, {
      ok: false,
      itemCount: 0,
      firstTitle: null,
      probedAt: 1,
      error: { code: 'RuleMissing', message: '源未声明 ruleBookName' },
    })
    expect(out.status).toBe('broken')
    expect(registry.get(id)?.statusDetail).toBe('源未声明 ruleBookName')
  })
  it('未知类 Error → review（分类兜底不许把源永久判坏）', async () => {
    const { registry, id } = await fresh()
    const out = await probeOnce(registry, id, {
      ok: false,
      itemCount: 0,
      firstTitle: null,
      probedAt: 1,
      error: { code: 'Error', message: '意外' },
    })
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: 0, nextAt: 1 + MIN_10 })
  })
  it('broken 行：规则类维持 broken；探针通过转 verified', async () => {
    const { registry, id } = await fresh()
    expect((await probeOnce(registry, id, ruleFail(1000))).status).toBe('broken')
    expect((await probeOnce(registry, id, ruleFail(2000))).status).toBe('broken')
    expect((await probeOnce(registry, id, ok(3000))).status).toBe('verified')
  })
  it('broken + 网络类失败 → review（逐格断言；不靠共用分支兜）', async () => {
    const { registry, id } = await fresh()
    await registry.edit((tx) => tx.setStatus(id, 'broken', '旧规则坏了', 1000))
    const out = await probeOnce(registry, id, netFail(2000))
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: 0, nextAt: 2000 + MIN_10 })
    expect(registry.get(id)?.statusDetail).toContain('待复核')
  })
  it('beginProbe 写 probing 并保留旧 detail', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ruleFail(1000))
    await beginProbe(registry, id, 2000)
    expect(registry.get(id)).toMatchObject({
      status: 'probing',
      statusDetail: '[search#段0] 取不到',
      lastProbedAt: 2000,
    })
  })
  it('beginProbe 未知 id → null（与 setStatus 的 no-op 同语义）；abortProbe(null) 不写', async () => {
    const { registry } = await fresh()
    expect(await beginProbe(registry, 'ghost')).toBeNull()
    await expect(abortProbe(registry, 'ghost', null)).resolves.toBeUndefined()
    expect(registry.list()).toHaveLength(1)
  })
  it('取消/中断：abortProbe 退回上次结论，不把源留在 probing', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    const prev = await beginProbe(registry, id, 2000)
    expect(registry.get(id)?.status).toBe('probing')
    await abortProbe(registry, id, prev)
    expect(registry.get(id)?.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toBeUndefined()
  })
  it('同源交错：A begin → B begin → A 落定 → B abort，B 的旧快照不许覆盖 A 的结论', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    const prevA = await beginProbe(registry, id, 2000)
    const prevB = await beginProbe(registry, id, 2001)
    const outA = await applyProbeResult(registry, id, ok(3000), prevA)
    expect(outA.status).toBe('verified')
    await abortProbe(registry, id, prevB)
    expect(registry.get(id)?.status).toBe('verified') // 不是 probing，也不是 prevB.status(probing)
    expect(registry.get(id)?.lastProbedAt).toBe(3000) // A 的落定不被 B 的取消回退
  })
  it('复核是否到期：未来 / 已到 / null / 缺键 / 非 review 五档', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, netFail(1000))
    const s = must(registry.get(id), 'registry 该条')
    expect(reviewDueOf(s, 1000 + MIN_10 - 1)).toBe(false)
    expect(reviewDueOf(s, 1000 + MIN_10)).toBe(true)
    expect(reviewDueOf({ status: 'review', probeReview: { attempts: REVIEW_MAX_ROUNDS, nextAt: null } }, 9e12)).toBe(
      false,
    )
    expect(reviewDueOf({ status: 'review' }, 0)).toBe(true)
    expect(reviewDueOf({ status: 'verified' }, 0)).toBe(true)
  })
  it('并发两次写回：同源末写胜，无字段混写', async () => {
    const { registry, id } = await fresh()
    const prevA = await beginProbe(registry, id, 1500)
    const prevB = await beginProbe(registry, id, 1501)
    await Promise.all([
      applyProbeResult(registry, id, ruleFail(1000), prevA),
      applyProbeResult(registry, id, ok(2000), prevB),
    ])
    expect(registry.get(id)).toMatchObject({ status: 'verified', lastProbedAt: 2000 })
    expect(registry.get(id)?.statusDetail).toBeUndefined()
  })
  it('探针在途源被同 id 新规则替换：旧快照的 verdict 不写到新源上（代次守卫）', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    // 代次用 importedAt 判定；把它拉开到确定不同的值（替身时间戳可能同毫秒）
    must(registry.get(id), 'registry 该条').importedAt = 1
    const prev = must(await beginProbe(registry, id, 2000), 'beginProbe 快照')
    // 同址重导入走 tx.replace：复用旧 id、status 复位、importedAt 刷新（探针在途时新规则已入库）
    const replaced = await registry.edit((tx) =>
      tx.replace(
        id,
        normalizeSource({
          bookSourceName: 'S2',
          bookSourceUrl: 'https://s.com',
          ruleContent: '@css:#c@text',
        }),
      ),
    )
    expect(replaced.importedAt).not.toBe(prev.importedAt)
    const out = await applyProbeResult(registry, id, netFail(3000), prev)
    // 这一发不适用：不写状态、交回可观测 outcome
    expect(out).toEqual({ result: netFail(3000), status: null, skipped: 'source-replaced' })
    expect(registry.get(id)).toMatchObject({ name: 'S2', status: 'unverified' }) // 新源维持刚导入的状态
    expect(registry.get(id)?.statusDetail).toBeUndefined()
    expect(registry.get(id)?.probeReview).toBeUndefined()
  })
  it('同 id 替换后，上一代的取消回退不撤新一代的 probing', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    must(registry.get(id), 'registry 该条').importedAt = 1
    const prevOld = await beginProbe(registry, id, 2000)
    await registry.edit((tx) =>
      tx.replace(
        id,
        normalizeSource({
          bookSourceName: 'S2',
          bookSourceUrl: 'https://s.com',
          ruleContent: '@css:#c@text',
        }),
      ),
    )
    const prevNew = await beginProbe(registry, id, 3000)
    expect(registry.get(id)?.status).toBe('probing')
    await abortProbe(registry, id, prevOld) // 旧代回退：不适用，no-op
    expect(registry.get(id)?.status).toBe('probing') // 新一代的瞬态不被上一代撤掉
    await abortProbe(registry, id, prevNew) // 自己这代照常回退
    expect(registry.get(id)?.status).toBe('unverified')
  })
  it('同源并发 beginProbe 继承首个基准快照，不把瞬态 probing 当上次结论', async () => {
    const { registry, id } = await fresh()
    await probeOnce(registry, id, ok(1000))
    const prevA = await beginProbe(registry, id, 2000)
    const prevB = await beginProbe(registry, id, 2001)
    expect(prevA?.status).toBe('verified')
    expect(prevB?.status).toBe('verified')

    // A 先取消不该把 B 还在跑的 probing 撤回；B 收到网络失败仍沿用 verified
    await abortProbe(registry, id, prevA)
    expect(registry.get(id)?.status).toBe('probing')
    const outB = await applyProbeResult(registry, id, netFail(3000), prevB)
    expect(outB.status).toBe('verified')
    expect(registry.get(id)?.status).toBe('verified')

    // review 源并发探针失败也应从原 attempts=0 累计到 1，而不是重置回 0
    const { registry: reg2, id: id2 } = await fresh()
    await probeOnce(reg2, id2, netFail(1000))
    const rA = await beginProbe(reg2, id2, 2000)
    const rB = await beginProbe(reg2, id2, 2001)
    expect(rA?.status).toBe('review')
    expect(rB?.status).toBe('review')
    const outR = await applyProbeResult(reg2, id2, netFail(3000), rB)
    expect(outR.status).toBe('review')
    expect(reg2.get(id2)?.probeReview?.attempts).toBe(1)
  })
  it('并发旧探针滞后回包：不把已落定的 verified 降成 review', async () => {
    const { registry, id } = await fresh()
    const prevA = await beginProbe(registry, id, 1500)
    const prevB = await beginProbe(registry, id, 1501)
    // 较新的 B 先以成功落定 verified；较旧的 A 才带着网络失败迟到。
    const outB = await applyProbeResult(registry, id, ok(2000), prevB)
    expect(outB.status).toBe('verified')
    const outA = await applyProbeResult(registry, id, netFail(3000), prevA)
    expect(outA.status).toBe('verified')
    expect(registry.get(id)).toMatchObject({ status: 'verified', lastProbedAt: 3000 })
  })
  it('同毫秒内 replace() 保证 importedAt 单调递增', async () => {
    const { registry, id } = await fresh()
    const first = must(registry.get(id), 'registry 首条')
    first.importedAt = Date.now() + 10_000
    const replaced = await registry.edit((tx) =>
      tx.replace(
        id,
        normalizeSource({
          bookSourceName: 'S2',
          bookSourceUrl: 'https://s.com',
          ruleContent: '@css:#c@text',
        }),
      ),
    )
    expect(replaced.importedAt).toBeGreaterThan(first.importedAt)
  })
})
