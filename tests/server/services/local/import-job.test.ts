import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { PERSIST_EVERY, SourceRegistry } from '@dsh-novel/server/services/sources/sources.js'
import type { ProbeResult } from '@dsh-novel/server/services/sources/probe.js'
import { REVIEW_MAX_ROUNDS } from '@dsh-novel/server/services/sources/probe.js'
import type { NovelSource } from '@dsh-novel/server/services/types.js'
import { JobRunningError, SourceJobs } from '@dsh-novel/server/services/local/import-job.js'
import type { JobState } from '@dsh-novel/server/services/local/import-job.js'
import { SourceIntake } from '@dsh-novel/server/services/sources/intake.js'
import { makeTempDir } from '../../../temp-dir.js'
import { must, pick } from '../../../support/fixture.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const raw = (n: string, url: string) => ({
  bookSourceName: n,
  bookSourceUrl: url,
  ruleContent: '@css:#c@text',
})
const okProbe: ProbeResult = { ok: true, itemCount: 1, firstTitle: 'x', probedAt: 0 }
const netFailProbe: ProbeResult = {
  ok: false,
  itemCount: 0,
  firstTitle: null,
  probedAt: 0,
  error: { code: 'FetchError', message: '请求失败' },
}

async function mkJobs(
  probe: (source: NovelSource) => Promise<ProbeResult> = async () => okProbe,
): Promise<{ jobs: SourceJobs; registry: SourceRegistry }> {
  const dir = await makeTempDir('novel-job-')
  const registry = await SourceRegistry.load(dir)
  return { jobs: new SourceJobs({ registry, probe, uuid: () => `job-${Math.random()}` }), registry }
}

/** 轮询等任务收尾（与 API 测试同款口径） */
async function waitDone(jobs: SourceJobs): Promise<JobState> {
  for (let i = 0; i < 400; i++) {
    const j = jobs.status()
    if (j !== null && j.phase !== 'running') return j
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('任务未在限时内结束')
}

describe('SourceJobs 单任务槽', () => {
  it('启动导入 → status 立即可见 running；结束后 phase done 且结果保留', async () => {
    const { jobs } = await mkJobs()
    const { jobId } = jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    const j0 = jobs.status()
    expect(j0).toMatchObject({ id: jobId, kind: 'import', phase: 'running' })
    const j = await waitDone(jobs)
    expect(j.phase).toBe('done')
    expect(j.total).toBe(1)
    expect(j.done).toBe(1)
    expect(typeof j.finishedAt).toBe('number')
    expect(jobs.status()).toBe(j) // done 后结果保留（重开 UI 可查）
  })
  it('running 中再提交（任何 kind）→ JobRunningError；收尾后可再开', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const { jobs } = await mkJobs(async () => {
      await gate
      return okProbe
    })
    jobs.startBatchProbe(['x']) // 探针挂起 → running 持续
    expect(() => jobs.startImport([{ name: 'a', text: '{}' }])).toThrow(JobRunningError)
    expect(() => jobs.startBatchProbe(['y'])).toThrow(JobRunningError)
    release()
    await waitDone(jobs)
    expect(jobs.startImport([{ name: 'a.json', text: JSON.stringify(raw('A', 'https://a.com')) }]).jobId).toBeTypeOf(
      'string',
    )
  })
  it('issues 超 200 截断（内存不膨胀），计数不受影响', async () => {
    const { jobs } = await mkJobs()
    const items = Array.from({ length: 250 }, (_, i) => ({ nope: i })) // 全部 normalize 失败
    jobs.startImport([{ name: 'a.json', text: JSON.stringify(items) }])
    const j = await waitDone(jobs)
    expect(j.counts.failed).toBe(250)
    expect(j.issues).toHaveLength(200)
  })
  it('从未启动任务的实例：status null', async () => {
    const { jobs } = await mkJobs()
    expect(jobs.status()).toBe(null)
  })
})

describe('导入流水线 + 去重', () => {
  it('短批量新增合并整表写入，任务完成后新实例能直接读到全部书源', async () => {
    const dir = await makeTempDir('novel-job-coalesced-')
    const registry = await SourceRegistry.load(dir)
    const jobs = new SourceJobs({ registry })
    // 固定耗时，慢速 CI 与本机都只测同一防抖窗口内的整批写入量。
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const file = path.join(dir, 'sources.json')
    const rename = fs.rename
    let bytes = 0
    vi.spyOn(fs, 'rename').mockImplementation(async (tmp, dest) => {
      if (dest === file) bytes += (await fs.stat(tmp)).size
      await rename(tmp, dest)
    })
    const count = 801
    jobs.startImport(filesOf(count))
    const state = await waitDone(jobs)
    expect(state).toMatchObject({ phase: 'done', counts: { ok: count } })
    const snapshot = await fs.stat(file)
    expect(bytes).toBeGreaterThanOrEqual(snapshot.size)
    expect(bytes).toBeLessThanOrEqual(2 * snapshot.size)
    expect((await SourceRegistry.load(dir)).list()).toHaveLength(count)
  })

  it('坏文件不拖垮任务：其余文件照常导入，fileErrors 点名；导入不探针（unverified 钉死）', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([
      { name: 'bad.json', text: 'not json' },
      { name: 'good.json', text: JSON.stringify([raw('A', 'https://a.com')]) },
    ])
    const j = await waitDone(jobs)
    expect(j.fileErrors).toEqual([{ file: 'bad.json', error: 'JSON 解析失败' }])
    expect(j.counts.ok).toBe(1)
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).status).toBe('unverified')
  })
  it('BOM 剥离 + 对象/数组混拼', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([
      { name: 'a.json', text: '\uFEFF' + JSON.stringify(raw('A', 'https://a.com')) },
      { name: 'b.json', text: JSON.stringify([raw('B', 'https://b.com'), raw('C', 'https://c.com')]) },
    ])
    const j = await waitDone(jobs)
    expect(j.counts.ok).toBe(3)
    expect(
      registry
        .list()
        .map((s) => s.name)
        .sort(),
    ).toEqual(['A', 'B', 'C'])
  })
  it('批内重复：留第一条，其余 dupSkipped + issues 点名（尾斜杠归一后仍判重）', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([
      {
        name: 'a.json',
        text: JSON.stringify([
          raw('First', 'https://dup.com'),
          raw('Second', 'https://dup.com/'),
          raw('Third', 'https://dup.com'),
        ]),
      },
    ])
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ ok: 1, dupSkipped: 2 })
    expect(j.issues.filter((i) => i.kind === 'dup')).toHaveLength(2)
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).name).toBe('First')
  })
  it('与已有 verified 重复 → 保留已有跳过新条（以可用的为主）', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([{ name: 'seed.json', text: JSON.stringify(raw('Old', 'https://dup.com')) }])
    await waitDone(jobs)
    await registry.edit((tx) => tx.setStatus(pick(registry.list(), 0).id, 'verified'))
    jobs.startImport([{ name: 'new.json', text: JSON.stringify(raw('New', 'https://dup.com')) }])
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ dupSkipped: 1, ok: 0 })
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0).name).toBe('Old')
  })
  it('与已有 broken/unverified 重复 → 新条替换旧条，复用旧 id，status 复位', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([{ name: 'seed.json', text: JSON.stringify(raw('Old', 'https://dup.com')) }])
    await waitDone(jobs)
    const oldId = pick(registry.list(), 0).id
    await registry.edit((tx) => tx.setStatus(oldId, 'broken', 'x'))
    jobs.startImport([{ name: 'new.json', text: JSON.stringify(raw('New', 'https://dup.com')) }])
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ replaced: 1, ok: 0 })
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0)).toMatchObject({ id: oldId, name: 'New', status: 'unverified' })
  })
  it('同库历史多同键：替换时收敛为一条', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([{ name: 'seed.json', text: JSON.stringify(raw('H1', 'https://dup.com')) }])
    await waitDone(jobs)
    jobs.startImport([{ name: 'seed2.json', text: JSON.stringify(raw('H3', 'https://dup.com/')) }])
    await waitDone(jobs)
    expect(registry.list().map((s) => s.name)).toEqual(['H3'])
  })
  it('缺字段条目：failed 计数 + 点名缺什么，后续好条目不受连坐', async () => {
    const { jobs } = await mkJobs()
    jobs.startImport([
      { name: 'a.json', text: JSON.stringify([{ bookSourceName: 'NoUrl' }, raw('Good', 'https://good.com')]) },
    ])
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ ok: 1, failed: 1 })
    const issue = pick(j.issues, 0)
    expect(issue).toMatchObject({ kind: 'failed', name: 'NoUrl' })
    expect(issue.detail).toContain('bookSourceUrl')
  })
})

describe('批量验证任务', () => {
  it('并发探针：全部 verified，setStatus 生效', async () => {
    const { jobs, registry } = await mkJobs()
    jobs.startImport([
      {
        name: 'a.json',
        text: JSON.stringify([raw('A', 'https://a.com'), raw('B', 'https://b.com'), raw('C', 'https://c.com')]),
      },
    ])
    await waitDone(jobs)
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j).toMatchObject({ kind: 'batch-probe', total: 3 })
    expect(j.counts.ok).toBe(3)
    expect(registry.list().every((s) => s.status === 'verified')).toBe(true)
  })
  it('单条探针炸 → failed 计数 + issue 点名，其余不中断', async () => {
    let n = 0
    const { jobs, registry } = await mkJobs(async () => {
      n++
      if (n === 2) throw new Error('boom')
      return okProbe
    })
    jobs.startImport([
      {
        name: 'a.json',
        text: JSON.stringify([raw('A', 'https://a.com'), raw('B', 'https://b.com'), raw('C', 'https://c.com')]),
      },
    ])
    await waitDone(jobs)
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ ok: 2, failed: 1 })
    expect(j.issues.some((i) => i.kind === 'failed' && i.detail.includes('boom'))).toBe(true)
    expect(j.phase).toBe('done') // 单条异常不炸整任务
    expect(registry.list().every((s) => s.status !== 'probing')).toBe(true) // 抛错路径 abort 已退回，不留瞬态
  })
  it('状态落盘失败不折进站点判据：counts 全由探针答复决定，磁盘侧另记一条 warning', async () => {
    // 探针先被 gate 挂起：等 SourceProber.begin 全部落定后，按**实测**消费掉的 edit 数补 prime，把第 PERSIST_EVERY 次
    // 变更对齐到某家 SourceProber.probe 那次写——不写死源数/begin 数（探针路径每源一枚 begin edit 是实测出来的）。
    const gates: Array<() => void> = []
    const { jobs, registry } = await mkJobs(async () => {
      await new Promise<void>((r) => gates.push(r))
      return okProbe
    })
    jobs.startImport([
      {
        name: 'a.json',
        text: JSON.stringify([raw('A', 'https://a.com'), raw('B', 'https://b.com'), raw('C', 'https://c.com')]),
      },
    ])
    const imported = await waitDone(jobs)
    await registry.flush() // 排到静默：挂起写归零；阈值计数按 ADR-0011 跨写累计
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    // 探针被调用 = 该源的 SourceProber.begin 已落定；等 3 路到齐，实际 begin edit 数 = gates.length。
    for (let i = 0; i < 200 && gates.length < 3; i++) await new Promise((r) => setTimeout(r, 5))
    expect(gates).toHaveLength(3)
    const firstId = pick(registry.list(), 0).id
    const consumed = imported.counts.ok + imported.counts.replaced + gates.length
    for (let i = 0; i < PERSIST_EVERY - 1 - consumed; i++)
      await registry.edit((tx) => tx.setStatus(firstId, 'unverified'))
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
    for (const release of gates) release()
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ ok: 3, failed: 0 }) // 三家都答了话，一家也没被记成 broken
    const warn = j.issues.find((i) => i.kind === 'warning')
    expect(j.issues.filter((i) => i.kind === 'warning')).toHaveLength(1)
    expect(warn?.detail).toContain('EACCES')
    expect(j.phase).toBe('done') // 后续写落地，任务不把一次写失败说成站点坏了
    expect(registry.list().every((s) => s.status === 'verified')).toBe(true)
  })
  it('唯一的写回失败留给收尾 flush：任务失败，站点计数仍不被污染', async () => {
    const gates: Array<() => void> = []
    const { jobs, registry } = await mkJobs(async () => {
      await new Promise<void>((r) => gates.push(r))
      return okProbe
    })
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    const imported = await waitDone(jobs)
    await registry.flush()
    jobs.startBatchProbe([must(registry.list()[0], 'registry 首条').id])
    for (let i = 0; i < 200 && gates.length < 1; i++) await new Promise((r) => setTimeout(r, 5))
    expect(gates).toHaveLength(1)
    const id = must(registry.list()[0], 'registry 首条').id
    const consumed = imported.counts.ok + imported.counts.replaced + gates.length
    for (let i = 0; i < PERSIST_EVERY - 1 - consumed; i++) await registry.edit((tx) => tx.setStatus(id, 'unverified'))
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    for (const release of gates) release()
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ ok: 1, failed: 0 }) // 站点判据仍只看探针答复
    expect(j.issues.some((i) => i.kind === 'warning' && i.detail.includes('EACCES'))).toBe(true)
    expect(j.phase).toBe('failed') // 磁盘失败走自己的道：收尾 flush 如实抛
    expect(j.error).toContain('EACCES')
  })
  it('探针返回规则类失败 → 记 failed 并置 broken（网络类另走待复核，见后条）', async () => {
    const { jobs, registry } = await mkJobs(async () => ({
      ok: false,
      itemCount: 0,
      firstTitle: null,
      error: { code: 'RuleEvalError', message: '连接拒绝' },
      probedAt: 0,
    }))
    jobs.startImport([{ name: 'a.json', text: JSON.stringify(raw('A', 'https://a.com')) }])
    await waitDone(jobs)
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ failed: 1, ok: 0 })
    expect(pick(registry.list(), 0).status).toBe('broken')
    expect(registry.list().every((s) => s.status !== 'probing')).toBe(true)
  })
  it('网络类失败 → review 记 warning（不算 failed），并排出首轮 10 分钟复核', async () => {
    const { jobs, registry } = await mkJobs(async () => netFailProbe)
    jobs.startImport([{ name: 'a.json', text: JSON.stringify(raw('A', 'https://a.com')) }])
    await waitDone(jobs)
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j.counts).toMatchObject({ failed: 0, ok: 0, review: 1 }) // 待复核不是失败，但必须计数
    expect(pick(j.issues, 0)).toMatchObject({ kind: 'warning' })
    expect(pick(j.issues, 0).detail).toContain('待复核')
    expect(pick(registry.list(), 0).status).toBe('review')
    // netFailProbe.probedAt = 0 ⇒ 首轮排期 = 10 分钟后（非 review 源首次失败 attempts=0）
    expect(pick(registry.list(), 0).probeReview).toEqual({ attempts: 0, nextAt: 10 * 60_000 })
  })
  it('批量验证尊重复核退避：未到期的 review 源跳过并记 warning，不写状态', async () => {
    const probe = vi.fn(async () => netFailProbe)
    const { jobs, registry } = await mkJobs(probe)
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    await waitDone(jobs)
    const id = must(registry.list()[0], 'registry 首条').id
    await registry.edit((tx) => tx.setStatus(id, 'review', '待复核', 1, { attempts: 1, nextAt: Date.now() + 60_000 }))
    jobs.startBatchProbe([id])
    const j = await waitDone(jobs)
    expect(probe).not.toHaveBeenCalled()
    expect(pick(j.issues, 0)).toMatchObject({ kind: 'warning' })
    expect(pick(j.issues, 0).detail).toContain('复核退避未到')
    expect(j.counts.failed).toBe(0) // 跳过不计失败
    expect(j.counts.review).toBe(1) // 跳过那格也进 review 槽（done=ok+failed+review+余量）
    expect(registry.get(id)?.status).toBe('review')
  })
  it('退避已停排期（nextAt=null）→ 跳过并提示用显式单源探针恢复', async () => {
    const probe = vi.fn(async () => netFailProbe)
    const { jobs, registry } = await mkJobs(probe)
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    await waitDone(jobs)
    const id = must(registry.list()[0], 'registry 首条').id
    await registry.edit((tx) => tx.setStatus(id, 'review', '待复核', 1, { attempts: REVIEW_MAX_ROUNDS, nextAt: null }))
    jobs.startBatchProbe([id])
    const j = await waitDone(jobs)
    expect(probe).not.toHaveBeenCalled()
    expect(pick(j.issues, 0)).toMatchObject({ kind: 'warning' })
    expect(pick(j.issues, 0).detail).toContain('已停自动排期')
    expect(registry.get(id)?.status).toBe('review')
    expect(j.counts.review).toBe(1) // 已停排期而跳过，同样进 review 槽
  })
  it('批量验证反序完成：每源状态只由自己的 verdict 与上次结论决定（无跨源串味）', async () => {
    const held: Array<() => void> = []
    // B/C 未验证 + 网络类失败 → review；D 已 verified + 网络类失败 → 保留结论；A/E 探针通过。
    const probe = (s: NovelSource): Promise<ProbeResult> =>
      new Promise((resolve) => {
        held.push(() => resolve(s.name === 'B' || s.name === 'C' || s.name === 'D' ? netFailProbe : okProbe))
      })
    const { jobs, registry } = await mkJobs(probe)
    jobs.startImport([
      {
        name: 'a.json',
        text: JSON.stringify([
          raw('A', 'https://a.com'),
          raw('B', 'https://b.com'),
          raw('C', 'https://c.com'),
          raw('D', 'https://d.com'),
          raw('E', 'https://e.com'),
        ]),
      },
    ])
    await waitDone(jobs)
    const idOf = (name: string): string =>
      must(
        registry.list().find((s) => s.name === name),
        `${name} 源`,
      ).id
    await registry.edit((tx) => {
      tx.setStatus(idOf('D'), 'verified')
      tx.setStatus(idOf('E'), 'broken', '旧规则坏了')
    })
    const ids = registry.list().map((s) => ({ id: s.id, name: s.name }))
    jobs.startBatchProbe(ids.map((s) => s.id))
    // 先等 5 路探针都发出（SourceProber.begin 是 async，探测到 held 满再反序释放）
    for (let i = 0; i < 200 && held.length < ids.length; i++) await new Promise((r) => setTimeout(r, 5))
    expect(held).toHaveLength(ids.length)
    // 反序释放：最后被释放的先结束
    while (held.length > 0) {
      const release = held.pop()
      if (release === undefined) break
      release()
    }
    const j = await waitDone(jobs)
    expect(registry.get(idOf('A'))?.status).toBe('verified')
    expect(registry.get(idOf('B'))?.status).toBe('review')
    expect(registry.get(idOf('C'))?.status).toBe('review')
    // 已 verified 遇网络类失败：结论保留、detail 留痕（批量真实链上可达，不是单测绕过 begin 的假绿）
    expect(registry.get(idOf('D'))?.status).toBe('verified')
    expect(registry.get(idOf('D'))?.statusDetail).toContain('沿用上次可用结论')
    // 已 broken 遇探针通过：新判据覆盖坏源
    expect(registry.get(idOf('E'))?.status).toBe('verified')
    expect(registry.list().every((s) => s.status !== 'probing')).toBe(true)
    expect(j.counts).toMatchObject({ ok: 2, failed: 0, review: 2 }) // D=verified 沿用结论不进 review（留余量）
  })
  it('未知 id：issues 点名「源不存在」，total 只计有效 id', async () => {
    const { jobs } = await mkJobs()
    jobs.startBatchProbe(['ghost-1'])
    const j = await waitDone(jobs)
    expect(j.total).toBe(0)
    expect(j.issues.some((i) => i.detail.includes('源不存在'))).toBe(true)
  })
  it('探针在途同址重导入替换源：旧 verdict 不改写新规则状态，只记 warning 不计数', async () => {
    const gates: Array<() => void> = []
    const { jobs, registry } = await mkJobs(async () => {
      await new Promise<void>((r) => gates.push(r))
      return netFailProbe
    })
    jobs.startImport([{ name: 'a.json', text: JSON.stringify(raw('Old', 'https://dup.com')) }])
    await waitDone(jobs)
    const oldId = pick(registry.list(), 0).id
    jobs.startBatchProbe([oldId])
    // 探针被调用 = SourceProber.begin 已把旧源写成 probing；此刻同步导入同址新条（`ReadingService.importSource`
    // 与任务导入共用 `SourceIntake`）→ 复用旧 id 替换，刷新一代 `importedAt`
    for (let i = 0; i < 200 && gates.length < 1; i++) await new Promise((r) => setTimeout(r, 5))
    expect(gates).toHaveLength(1)
    const d = await new SourceIntake(registry).intake(raw('New', 'https://dup.com/'))
    expect(d.kind).toBe('replaced')
    for (const release of gates) release()
    const j = await waitDone(jobs)
    // 旧 verdict（网络类失败）不许落到新规则上：新源维持导入态、不排复核、不写失败原因
    expect(registry.list()).toHaveLength(1)
    expect(pick(registry.list(), 0)).toMatchObject({ id: oldId, name: 'New', status: 'unverified' })
    expect(registry.get(oldId)?.probeReview).toBeUndefined()
    expect(registry.get(oldId)?.statusDetail).toBeUndefined()
    // 任务只留一条可观测 warning：这一发不适用，不计 ok / failed，也不算漏跑
    expect(j.counts).toMatchObject({ ok: 0, failed: 0 })
    expect(j.issues.some((i) => i.kind === 'warning' && i.detail.includes('源已被替换'))).toBe(true)
    expect(j.done).toBe(1)
    expect(j.phase).toBe('done')
  })
  it('并发上限 5：同时在飞 ≤5 且确实并发', async () => {
    let flying = 0,
      peak = 0
    const { jobs, registry } = await mkJobs(async () => {
      flying++
      peak = Math.max(peak, flying)
      await new Promise((r) => setTimeout(r, 2))
      flying--
      return okProbe
    })
    jobs.startImport([
      { name: 'a.json', text: JSON.stringify(Array.from({ length: 12 }, (_, i) => raw(`S${i}`, `https://s${i}.com`))) },
    ])
    await waitDone(jobs)
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    await waitDone(jobs)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(5)
  })
  it('运行中删源：worker 重查不到 → 记「运行中被删除」跳过，不计失败', async () => {
    // 6 源 > PROBE_CONCURRENCY(5)：探针前还有一次 SourceProber.begin 的 await（写 probing），首发的删除落地时
    // 第 6 源还没被任何 worker 重查过——这才构造得出「重查不到」那一格；<=5 源时全员已过重查。
    let n = 0
    let victimId = ''
    const { jobs, registry } = await mkJobs(async () => {
      n++
      if (n === 1) void registry.edit((tx) => tx.remove(victimId)) // 第一发探针期间把末源删掉（edit 同步生效）
      await new Promise((r) => setTimeout(r, 5))
      return okProbe
    })
    jobs.startImport([
      { name: 'a.json', text: JSON.stringify(Array.from({ length: 6 }, (_, i) => raw(`S${i}`, `https://s${i}.com`))) },
    ])
    await waitDone(jobs)
    victimId = pick(registry.list(), 5).id
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j.phase).toBe('done')
    expect(j.issues.some((i) => i.detail.includes('运行中被删除'))).toBe(true)
    expect(j.issues.some((i) => i.detail.includes('undefined') || i.detail.includes('TypeError'))).toBe(false)
  })
  it('探针在途删掉被探源（最窄交错窗口）：setStatus 打在已删除 id 上 = 优雅 no-op，任务照常收尾、无幽灵源', async () => {
    // 口径（用户拍板）：验证在途允许删除，前提 = 无并发安全问题。本用例钉最窄的窗口——
    // worker 已通过重查、探针请求在途，此刻删除落在**被探源自己**头上；探针 resolve 后
    // worker 才写回 setStatus(已删除 id)。安全依据：sources.ts setStatus 首行
    // `if (!s) return false`（查不到即 no-op，不抛、不复活），edit recipe 同步执行原子。
    let n = 0
    let victimId = ''
    const { jobs, registry } = await mkJobs(async () => {
      n++
      if (n === 1) {
        // 第一发探针（源 A 自己）在途期间删掉 A
        void registry.edit((tx) => tx.remove(victimId)) // edit recipe 同步生效（与上面「运行中删源」那条用例同款手法）
        await new Promise((r) => setTimeout(r, 5))
      }
      return okProbe
    })
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com'), raw('B', 'https://b.com')]) }])
    await waitDone(jobs)
    victimId = pick(registry.list(), 0).id
    jobs.startBatchProbe(registry.list().map((s) => s.id))
    const j = await waitDone(jobs)
    expect(j.phase).toBe('done') // 单条交错不炸整任务
    expect(registry.list().map((s) => s.id)).not.toContain(victimId) // no-op ≠ 复活：被删源保持删除
    expect(registry.list().some((s) => s.id !== victimId && s.status === 'verified')).toBe(true) // B 不受牵连
    expect(j.issues.some((i) => i.detail.includes('TypeError'))).toBe(false)
  })
})
// ── 任务生命周期：插件内持有者自己取消，不登记宿主 ctx.jobs ──

const filesOf = (n: number) => [
  {
    name: 'x.json',
    text: JSON.stringify(Array.from({ length: n }, (_, i) => raw(`S${i}`, `https://s${i}.com`))),
  },
]

describe('任务生命周期（插件内持有者 + 协作式取消）', () => {
  it('导入任务在插件内完成，不依赖宿主任务注册表', async () => {
    const { jobs } = await mkJobs()
    jobs.startImport(filesOf(1))
    expect((await waitDone(jobs)).phase).toBe('done')
  })

  it('批量验证：cancelRound 后在取下一条前收手，跑过的不抹除', async () => {
    const dir = await makeTempDir('novel-job-h2-')
    const registry = await SourceRegistry.load(dir)
    const seeder = new SourceJobs({ registry, probe: async () => okProbe })
    seeder.startImport(filesOf(8)) // 8 源 > PROBE_CONCURRENCY 5
    await waitDone(seeder)
    const ids = registry.list().map((s) => s.id)
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const jobs = new SourceJobs({
      registry,
      probe: async () => {
        await gate
        return okProbe
      },
    })
    const { jobId } = jobs.startBatchProbe(ids)
    await new Promise((r) => setTimeout(r, 5))
    expect(jobs.cancelRound('another-job')).toBe(false) // 别的任务 id 不停这一轮
    expect(jobs.status()).toMatchObject({ stopRequested: false, cancelled: false })
    expect(jobs.cancelRound(jobId, '用户取消')).toBe(true) // 在途 5 发探针不打断，只拦后续取条目
    expect(jobs.status()?.stopRequested).toBe(true) // 已受理停止：运行卡据此说「正在停止」
    expect(jobs.cancelRound(jobId, '重复原因')).toBe(false) // 重复停止幂等且不覆盖首次原因
    release()
    const j = await waitDone(jobs)
    expect(j.phase).toBe('failed')
    expect(j.cancelled).toBe(true) // 停止不是失败：界面据 cancelled 说「已停止」而非「导入中断」
    expect(j.error ?? '').toContain('已取消')
    expect(j.error ?? '').toContain('用户取消')
    expect(j.error ?? '').not.toContain('重复原因')
    expect(j.done).toBeLessThan(j.total) // 确实没跑完全部
    expect(registry.list().some((s) => s.status === 'verified')).toBe(true) // 跑过的那批保留
  })

  it('停止时落盘失败：终态落为真实失败（带原因），不冒充已停止', async () => {
    const dir = await makeTempDir('novel-job-cancel-flush-fail-')
    const registry = await SourceRegistry.load(dir)
    const seeder = new SourceJobs({ registry, probe: async () => okProbe })
    seeder.startImport(filesOf(6))
    await waitDone(seeder)
    const ids = registry.list().map((s) => s.id)
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const jobs = new SourceJobs({
      registry,
      probe: async () => {
        await gate
        return okProbe
      },
    })
    const { jobId } = jobs.startBatchProbe(ids)
    await new Promise((r) => setTimeout(r, 5))
    expect(jobs.cancelRound(jobId, '用户取消')).toBe(true)
    vi.spyOn(registry, 'flush').mockRejectedValueOnce(new Error('磁盘写失败'))
    release()
    const j = await waitDone(jobs)
    expect(j.phase).toBe('failed')
    expect(j.cancelled).toBe(false) // 真实失败，不是已停止
    expect(j.error).toContain('磁盘写失败')
  })

  it('导入任务：cancelRound 协作式收手保留已入库源；末条/flush 期间取消仍落为取消态', async () => {
    const dir = await makeTempDir('novel-job-import-cancel-')
    const registry = await SourceRegistry.load(dir)
    const origEdit = registry.edit.bind(registry)
    let releaseFirst: () => void = () => {}
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let edits = 0
    vi.spyOn(registry, 'edit').mockImplementation(async (recipe) => {
      edits += 1
      if (edits === 1) await firstGate
      return origEdit(recipe)
    })
    const jobs = new SourceJobs({ registry, probe: async () => okProbe })
    const { jobId } = jobs.startImport(filesOf(3))
    await new Promise((r) => setTimeout(r, 5))
    expect(jobs.cancelRound(jobId, '停止导入')).toBe(true)
    expect(jobs.cancelRound(jobId, '二次停止')).toBe(false)
    releaseFirst()
    const mid = await waitDone(jobs)
    expect(mid.phase).toBe('failed')
    expect(mid.cancelled).toBe(true)
    expect(mid.error).toBe('任务已取消：停止导入')
    expect(mid.done).toBe(1) // 首条已入库保留，后两条未继续
    expect(registry.list()).toHaveLength(1)
    expect((await SourceRegistry.load(dir)).list()).toMatchObject([{ name: 'S0' }])

    // 末条完成进入 flush 期间收到取消：回执为 true，终态同样是取消而非 done
    vi.restoreAllMocks()
    const origFlush = registry.flush.bind(registry)
    let releaseFlush: () => void = () => {}
    const flushGate = new Promise<void>((r) => {
      releaseFlush = r
    })
    vi.spyOn(registry, 'flush').mockImplementation(async () => {
      await flushGate
      return origFlush()
    })
    const second = jobs.startImport([{ name: 'tail.json', text: JSON.stringify([raw('Tail', 'https://tail.com')]) }])
    await new Promise((r) => setTimeout(r, 5))
    expect(jobs.cancelRound(second.jobId, '落盘前取消')).toBe(true)
    releaseFlush()
    const tail = await waitDone(jobs)
    expect(tail.phase).toBe('failed')
    expect(tail.cancelled).toBe(true)
    expect(tail.error).toBe('任务已取消：落盘前取消')
  })

  it('cancel()（卸载路径）：不看 id 停止当前在跑任务，空闲或重复调用返回 false', async () => {
    const dir = await makeTempDir('novel-job-unload-')
    const registry = await SourceRegistry.load(dir)
    const seeder = new SourceJobs({ registry, probe: async () => okProbe })
    seeder.startImport(filesOf(6))
    await waitDone(seeder)
    const ids = registry.list().map((s) => s.id)
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const jobs = new SourceJobs({
      registry,
      probe: async () => {
        await gate
        return okProbe
      },
    })
    expect(jobs.cancel('插件已卸载')).toBe(false) // 空闲无任务
    jobs.startBatchProbe(ids)
    await new Promise((r) => setTimeout(r, 5))
    expect(jobs.cancel('插件已卸载')).toBe(true)
    expect(jobs.cancel('重复卸载')).toBe(false)
    release()
    const j = await waitDone(jobs)
    expect(j.phase).toBe('failed')
    expect(j.cancelled).toBe(true)
    expect(j.error).toBe('任务已取消：插件已卸载')
  })

  it('drain：等在途任务收尾（含落盘）后才 resolve；空闲立即完成', async () => {
    const { jobs, registry } = await mkJobs()
    await jobs.drain() // 空闲：立即完成
    const seeder = new SourceJobs({ registry, probe: async () => okProbe })
    seeder.startImport(filesOf(1))
    await waitDone(seeder)
    const id = must(registry.list()[0], '种子源').id
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const gated = new SourceJobs({
      registry,
      probe: async () => {
        await gate
        return okProbe
      },
    })
    gated.startBatchProbe([id])
    let drained = false
    const waiting = gated.drain().then(() => {
      drained = true
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(drained).toBe(false) // 任务还在跑（探针挂在闸上）
    release()
    await waiting
    expect(drained).toBe(true)
    expect(gated.status()?.phase).not.toBe('running')
  })

  it('取消只作用于当前任务：换任务后的迟到 jobId 不误伤新任务', async () => {
    const { jobs } = await mkJobs()
    const first = jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    await waitDone(jobs)
    const second = jobs.startImport([{ name: 'b.json', text: JSON.stringify([raw('B', 'https://b.com')]) }])
    expect(jobs.cancelRound(first.jobId)).toBe(false)
    expect(jobs.status()?.id).toBe(second.jobId)
    await waitDone(jobs)
  })

  it('探针抛错时源退回上次结论', async () => {
    const dir = await makeTempDir('novel-job-readout-throw-')
    const registry = await SourceRegistry.load(dir)
    const seeder = new SourceJobs({ registry, probe: async () => okProbe })
    seeder.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    await waitDone(seeder)
    const id = pick(registry.list(), 0).id
    const boom = new Error('boom') as Error & { code?: string }
    boom.code = 'ECONNRESET'
    const jobs = new SourceJobs({
      registry,
      probe: async () => {
        throw boom
      },
      uuid: () => 'probe',
    })
    jobs.startBatchProbe([id])
    await waitDone(jobs)
    expect(registry.get(id)?.status).toBe('unverified')
  })

  it('startBatchProbe 自动去重重复源 id（不会并发重入同一源）', async () => {
    const probe = vi.fn(async () => okProbe)
    const { jobs, registry } = await mkJobs(probe)
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    await waitDone(jobs)
    const id = pick(registry.list(), 0).id
    jobs.startBatchProbe([id, id, id])
    const j = await waitDone(jobs)
    expect(j.total).toBe(1)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('探针落盘失败且源在途被删（回退为 unverified）时，不误报「沿用上次可用结论」', async () => {
    const gates: Array<() => void> = []
    const { jobs, registry } = await mkJobs(async () => {
      await new Promise<void>((r) => gates.push(r))
      return netFailProbe
    })
    jobs.startImport([{ name: 'a.json', text: JSON.stringify([raw('A', 'https://a.com')]) }])
    const imported = await waitDone(jobs)
    await registry.flush()
    const id = pick(registry.list(), 0).id
    jobs.startBatchProbe([id])
    for (let i = 0; i < 200 && gates.length < 1; i++) await new Promise((r) => setTimeout(r, 5))
    expect(gates).toHaveLength(1)
    const consumed = imported.counts.ok + imported.counts.replaced + gates.length
    for (let i = 0; i < PERSIST_EVERY - 2 - consumed; i++) await registry.edit((tx) => tx.setStatus(id, 'unverified'))
    await registry.edit((tx) => tx.remove(id))
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }))
    for (const release of gates) release()
    const j = await waitDone(jobs)
    expect(j.issues.some((i) => i.detail.includes('沿用上次可用结论'))).toBe(false)
    expect(j.issues.some((i) => i.detail.includes('探针未落定'))).toBe(true)
  })
})
