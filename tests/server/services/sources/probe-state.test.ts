import { describe, expect, it } from 'vitest'
import {
  REVIEW_BACKOFF_MS,
  REVIEW_MAX_ROUNDS,
  SourceProber,
  reviewDueOf,
} from '@dsh-novel/server/services/sources/probe.js'
import type { ProbeOutcome, SourceProbeRun } from '@dsh-novel/server/services/sources/probe.js'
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

interface StartHandle {
  done: Promise<SourceProbeRun | null>
  release: (r: ProbeResult) => void
  fail: (e: unknown) => void
}

/**
 * 托管探针测试架：真实写回链（begin → execute → apply / abort 回退）都走 `SourceProber.probe`；
 * 测试只控制适配器返回哪一份 verdict（闸 / 拒绝 / 取消信号），不再手搓 begin/abort/apply 胶水。
 */
function harnessOf(registry: SourceRegistry) {
  const state = { now: 1000, queue: [] as Array<() => Promise<ProbeResult>> }
  const prober = new SourceProber({
    registry,
    now: () => state.now,
    execute: (_, opts) => {
      const next = state.queue.shift()
      if (next === undefined) return Promise.reject(new Error('测试未排队探针结果'))
      const pending = next()
      const signal = opts.signal
      if (signal === undefined) return pending
      const abortError = (reason: unknown): Error => (reason instanceof Error ? reason : new Error(String(reason)))
      return new Promise<ProbeResult>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError(signal.reason))
          return
        }
        const onAbort = (): void => reject(abortError(signal.reason))
        signal.addEventListener('abort', onAbort, { once: true })
        pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
      })
    },
  })
  const once = async (id: string, r: ProbeResult, now?: number): Promise<ProbeOutcome> => {
    if (now !== undefined) state.now = now
    state.queue.push(async () => r)
    const run = await prober.probe(id)
    if (run === null) throw new Error(`probeOnce: 源不存在 ${id}`)
    return run.outcome
  }
  const start = (id: string, opts: { signal?: AbortSignal } = {}): StartHandle => {
    let release: (r: ProbeResult) => void = () => undefined
    let fail: (e: unknown) => void = () => undefined
    const gate = new Promise<ProbeResult>((resolve, reject) => {
      release = resolve
      fail = reject
    })
    state.queue.push(() => gate)
    return {
      done: prober.probe(id, opts),
      release: (r) => release(r),
      fail: (e) => fail(e),
    }
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
  const setNow = (now: number): void => {
    state.now = now
  }
  return { prober, once, start, tick, setNow }
}

describe('源状态机：verdict → status 分档（托管探针 SourceProber）', () => {
  it('未验证 + 网络类失败 → review（首次失败 attempts=0，10 分钟后首轮复核）', async () => {
    const { registry, id } = await fresh()
    const out = await harnessOf(registry).once(id, netFail(1000))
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
    const h = harnessOf(registry)
    await h.once(id, netFail(1000))
    const out = await h.once(id, netFail(2000))
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: 1, nextAt: 2000 + HOUR })
    expect(registry.get(id)?.statusDetail).toContain('复核第 1/2 轮未成')
    expect(registry.get(id)?.statusDetail).toContain('FetchError')
  })
  it('复核第 2 轮再失败 → attempts 上限后 nextAt=null 停自动排期并留痕', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, netFail(1000))
    await h.once(id, netFail(2000))
    const out = await h.once(id, netFail(3000))
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: REVIEW_MAX_ROUNDS, nextAt: null })
    expect(registry.get(id)?.statusDetail).toContain('复核两轮未成')
    expect(registry.get(id)?.statusDetail).toContain('FetchError')
  })
  it('review + 探针通过 → verified，detail 与复核排期一并清除', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, netFail(1000))
    const out = await h.once(id, ok(2000))
    expect(out.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toBeUndefined()
    expect(registry.get(id)?.probeReview).toBeUndefined()
  })
  it('verified + 网络类失败 → 结论保留 verified，detail 留痕（真实链可达）', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    const out = await h.once(id, netFail(2000))
    expect(out.status).toBe('verified')
    expect(registry.get(id)?.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toContain('沿用上次可用结论')
    expect(registry.get(id)?.statusDetail).toContain('FetchError')
  })
  it('verified + 规则类失败 → broken（新判据可覆盖可用结论）', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    const out = await h.once(id, ruleFail(2000))
    expect(out.status).toBe('broken')
    expect(registry.get(id)).toMatchObject({ status: 'broken', statusDetail: '[search#段0] 取不到' })
  })
  it('未验证 + 规则类失败 → broken（RuleMissing 同档）', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    const out = await h.once(id, {
      ok: false,
      itemCount: 0,
      firstTitle: null,
      probedAt: 1000,
      error: { code: 'RuleMissing', message: '源未声明 ruleBookName' },
    })
    expect(out.status).toBe('broken')
    expect(registry.get(id)?.statusDetail).toContain('ruleBookName')
  })
  it('未知类 Error → review（分类兜底不许把源永久判坏；statusDetail 不塞字面 undefined）', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    const out = await h.once(id, {
      ok: false,
      itemCount: 0,
      firstTitle: null,
      probedAt: 1000,
      error: { code: 'TotallyUnknown' as never, message: '神秘 failure' },
    })
    expect(out.status).toBe('review')
    expect(registry.get(id)?.statusDetail).toContain('TotallyUnknown')
    expect(registry.get(id)?.statusDetail).toContain('神秘 failure')
    expect(registry.get(id)?.statusDetail).not.toContain('undefined')
  })
  it('broken 行：规则类维持 broken；探针通过转 verified', async () => {
    const { registry, id } = await fresh()
    await registry.edit((tx) => tx.setStatus(id, 'broken', '旧规则坏了', 1000))
    const h = harnessOf(registry)
    const out = await h.once(id, ruleFail(1500))
    expect(out.status).toBe('broken')
    expect(registry.get(id)?.status).toBe('broken')
    const out2 = await h.once(id, ok(3000))
    expect(out2.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toBeUndefined()
  })
  it('broken + 网络类失败 → review（逐格断言；不靠共用分支兜）', async () => {
    const { registry, id } = await fresh()
    await registry.edit((tx) => tx.setStatus(id, 'broken', '旧规则坏了', 1000))
    const out = await harnessOf(registry).once(id, netFail(2000))
    expect(out.status).toBe('review')
    expect(registry.get(id)?.probeReview).toEqual({ attempts: 0, nextAt: 2000 + MIN_10 })
    expect(registry.get(id)?.statusDetail).toContain('待复核')
  })
  it('探针启动写 probing 并保留旧 detail', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ruleFail(1000))
    h.setNow(2000)
    const started = h.start(id)
    await h.tick()
    expect(registry.get(id)).toMatchObject({
      status: 'probing',
      statusDetail: '[search#段0] 取不到',
      lastProbedAt: 2000,
    })
    started.release(ok(2100))
    await started.done
  })
  it('探针未知 id → null（与 setStatus 的 no-op 同语义），不写任何状态', async () => {
    const { registry } = await fresh()
    expect(await harnessOf(registry).prober.probe('ghost')).toBeNull()
    expect(registry.list()).toHaveLength(1)
  })
  it('取消 / 中断：探针失败并拒绝，回退上次结论，不把源留在 probing', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    h.setNow(2000)
    const ac = new AbortController()
    const started = h.start(id, { signal: ac.signal })
    await h.tick()
    expect(registry.get(id)?.status).toBe('probing')
    ac.abort(new Error('canceled'))
    await expect(started.done).rejects.toThrow('canceled')
    expect(registry.get(id)?.status).toBe('verified')
    expect(registry.get(id)?.statusDetail).toBeUndefined()
  })
  it('同源交错：A 落定 → B 取消，B 的旧快照不许覆盖 A 的结论', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    h.setNow(2000)
    const a = h.start(id)
    const b = h.start(id)
    await h.tick()
    a.release(ok(3000))
    await a.done
    expect(registry.get(id)?.status).toBe('verified')
    b.fail(new Error('canceled-b'))
    await expect(b.done).rejects.toThrow('canceled-b')
    expect(registry.get(id)?.status).toBe('verified')
    expect(registry.get(id)?.lastProbedAt).toBe(3000)
  })
  it('复核是否到期：未来 / 已到 / null / 缺键 / 非 review 五档', async () => {
    const { registry, id } = await fresh()
    await harnessOf(registry).once(id, netFail(1000))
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
    const h = harnessOf(registry)
    h.setNow(1500)
    const a = h.start(id)
    h.setNow(1501)
    const b = h.start(id)
    await h.tick()
    a.release(ruleFail(1000))
    b.release(ok(2000))
    await Promise.all([a.done, b.done])
    expect(registry.get(id)).toMatchObject({ status: 'verified', lastProbedAt: 2000 })
    expect(registry.get(id)?.statusDetail).toBeUndefined()
  })
  it('探针在途源被同 id 新规则替换：旧快照的 verdict 不写到新源上（代次守卫）', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    must(registry.get(id), 'registry 该条').importedAt = 1
    h.setNow(2000)
    const started = h.start(id)
    await h.tick()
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
    started.release(netFail(3000))
    const run = await started.done
    expect(run?.outcome).toEqual({ result: netFail(3000), status: null, skipped: 'source-replaced' })
    expect(replaced.importedAt).not.toBe(1)
    expect(registry.get(id)).toMatchObject({ name: 'S2', status: 'unverified' })
    expect(registry.get(id)?.statusDetail).toBeUndefined()
    expect(registry.get(id)?.probeReview).toBeUndefined()
  })
  it('同 id 替换后，上一代的取消回退不撤新一代的 probing', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    must(registry.get(id), 'registry 该条').importedAt = 1
    h.setNow(2000)
    const acOld = new AbortController()
    const old = h.start(id, { signal: acOld.signal })
    await h.tick()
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
    h.setNow(3000)
    const acNew = new AbortController()
    const next = h.start(id, { signal: acNew.signal })
    await h.tick()
    expect(registry.get(id)?.status).toBe('probing')
    acOld.abort(new Error('old-gen'))
    await expect(old.done).rejects.toThrow('old-gen')
    expect(registry.get(id)?.status).toBe('probing')
    acNew.abort(new Error('new-gen'))
    await expect(next.done).rejects.toThrow('new-gen')
    expect(registry.get(id)?.status).toBe('unverified')
  })
  it('同源并发探针继承首个基准快照，不把瞬态 probing 当上次结论', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    await h.once(id, ok(1000))
    h.setNow(2000)
    const acA = new AbortController()
    const a = h.start(id, { signal: acA.signal })
    const b = h.start(id)
    await h.tick()
    // A 先取消不该把 B 还在跑的 probing 撤回；B 收到网络失败仍沿用 verified
    acA.abort(new Error('cancel-a'))
    await expect(a.done).rejects.toThrow('cancel-a')
    expect(registry.get(id)?.status).toBe('probing')
    b.release(netFail(3000))
    const outB = await b.done
    expect(outB?.outcome.status).toBe('verified')
    expect(registry.get(id)?.status).toBe('verified')

    // review 源并发探针失败也应从原 attempts=0 累计到 1，而不是重置回 0
    const { registry: reg2, id: id2 } = await fresh()
    const h2 = harnessOf(reg2)
    await h2.once(id2, netFail(1000))
    h2.setNow(2000)
    const acA2 = new AbortController()
    const rA = h2.start(id2, { signal: acA2.signal })
    const rB = h2.start(id2)
    await h2.tick()
    rB.release(netFail(3000))
    const outR = await rB.done
    expect(outR?.outcome.status).toBe('review')
    expect(reg2.get(id2)?.probeReview?.attempts).toBe(1)
    acA2.abort(new Error('cancel-a2'))
    await expect(rA.done).rejects.toThrow('cancel-a2')
  })
  it('并发旧探针滞后回包：不把已落定的 verified 降成 review', async () => {
    const { registry, id } = await fresh()
    const h = harnessOf(registry)
    h.setNow(1500)
    const a = h.start(id)
    h.setNow(1501)
    const b = h.start(id)
    await h.tick()
    // 较新的 B 先以成功落定 verified；较旧的 A 才带着网络失败迟到。
    b.release(ok(2000))
    const outB = await b.done
    expect(outB?.outcome.status).toBe('verified')
    a.release(netFail(3000))
    const outA = await a.done
    expect(outA?.outcome.status).toBe('verified')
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
