import { describe, expect, it } from 'vitest'
import { SearchJobs } from '@dsh-novel/server/services/sources/search-job.js'
import type { SearchJobRun } from '@dsh-novel/server/services/sources/search-job.js'
import { SEARCH_HITS_CAP_PER_SOURCE, SEARCH_JOB_RETENTION_MS } from '@dsh-novel/shared/wire.js'
import type { SearchGroup, SearchHit } from '@dsh-novel/shared/wire.js'
import { DEFAULT_JOB_OUTPUT_BYTES } from '@dsh-novel/server/services/jobs/job-tail.js'
import { tick } from '../../../support/async.js'
import { must, pick } from '../../../support/fixture.js'
import { jobHostDouble } from '../../../support/job-host.js'

/** 搜索后台任务的持有者：整轮结果住服务端，读面给游标增量。为什么必须在服务端——
 *  浏览器半自持在途循环时，切界面即丢结果。 */

const hit = (i: number): SearchHit => ({
  title: `t${i}`,
  author: null,
  url: `https://x/${i}`,
  coverUrl: null,
  intro: null,
  lastChapterName: null,
  kind: null,
  wordCount: null,
})
const group = (src: string, hits: number): SearchGroup => ({
  sourceId: src,
  sourceName: src,
  status: 'verified',
  hits: Array.from({ length: hits }, (_, i) => hit(i)),
})

/** 可控运行器：测试自己决定何时 emit、何时收手、何时结束 */
function manualRun(): {
  run: SearchJobRun
  emit: (g: SearchGroup) => void
  finish: () => void
  stopping: () => boolean
} {
  let emit: (g: SearchGroup) => void = () => {}
  let stop = false
  let finish: () => void = () => {}
  const run: SearchJobRun = (e, shouldStop) => {
    emit = e
    return new Promise<void>((res) => {
      finish = () => {
        stop = shouldStop()
        res()
      }
    })
  }
  return { run, emit: (g) => emit(g), finish: () => finish(), stopping: () => stop }
}

describe('SearchJobs 读面快照', () => {
  it('running 中读增量：added/next 跟着游标走，游标超前只给空增量不报错', async () => {
    const m = manualRun()
    const jobs = new SearchJobs({ uuid: () => 'sj1' })
    jobs.start('斗罗', 3, m.run)
    const first = jobs.snapshot(0)
    expect(first).toMatchObject({ id: 'sj1', keyword: '斗罗', phase: 'running', total: 3, done: 0, next: 0 })
    expect(first?.added).toEqual([])
    m.emit(group('a', 1))
    m.emit(group('b', 2))
    const second = jobs.snapshot(must(first, '第一轮快照').next)
    expect(second?.added.map((g) => g.sourceId)).toEqual(['a', 'b']) // 完成序累积
    expect(second).toMatchObject({ done: 2, next: 2, phase: 'running' })
    expect(jobs.snapshot(99)?.added).toEqual([]) // 超前游标：不抛，只给空增量
    expect(jobs.snapshot(99)?.next).toBe(2)
    m.finish()
    await tick(5)
    expect(jobs.snapshot(2)).toMatchObject({ phase: 'done', done: 2 })
    expect(typeof jobs.snapshot(0)?.finishedAt).toBe('number')
  })

  it('每源命中截断到上限（内存上限要有主），done 计数不受截断影响', async () => {
    const m = manualRun()
    const jobs = new SearchJobs()
    jobs.start('x', 1, m.run)
    m.emit(group('big', SEARCH_HITS_CAP_PER_SOURCE + 30))
    m.finish()
    await tick(5)
    const snap = must(jobs.snapshot(0), '搜索轮次快照')
    expect(pick(snap.added, 0).hits).toHaveLength(SEARCH_HITS_CAP_PER_SOURCE)
    expect(snap.done).toBe(1)
  })

  it('只留最近一轮：新提交即替换，旧任务读不出来', async () => {
    let n = 0
    const jobs = new SearchJobs({ uuid: () => `sj${++n}` })
    jobs.start('旧', 1, async () => {})
    await tick(5)
    jobs.start('新', 1, async () => {})
    expect(jobs.snapshot(0)).toMatchObject({ keyword: '新', id: 'sj2' })
  })

  it('结束后过保留期 → 读作「无任务」（null），不伪装成「搜了没命中」', async () => {
    let t = 1000
    const jobs = new SearchJobs({ now: () => t })
    jobs.start('x', 0, async () => {})
    await tick(5)
    expect(jobs.snapshot(0)?.phase).toBe('done')
    t += SEARCH_JOB_RETENTION_MS + 1
    expect(jobs.snapshot(0)).toBeNull()
  })

  it('换轮后旧页面和旧宿主句柄都不能停止新轮，同轮停止只结算一次且保留分组', async () => {
    const h = jobHostDouble()
    const jobs = new SearchJobs({ host: h.host })
    const first = jobs.start('同词', 1, manualRun().run)
    const old = h.last()
    const second = manualRun()
    const current = jobs.start('同词', 2, second.run)
    second.emit(group('命中', 1))
    old.cancel('旧宿主迟到')
    expect(jobs.snapshot()).toMatchObject({ id: current.jobId, phase: 'running' })
    expect(jobs.cancelRound(first.jobId)).toBe(false)
    expect(jobs.snapshot()?.cancelled).toBe(false)
    expect(jobs.cancelRound(current.jobId)).toBe(true)
    expect(jobs.cancelRound(current.jobId)).toBe(false)
    expect(jobs.snapshot()).toMatchObject({ id: current.jobId, cancelled: true, added: [{ sourceId: '命中' }] })
  })

  it('停止（cancel）：标 cancelled、已 emit 的分组照旧可读、宿主仍结算 killed', async () => {
    const h = jobHostDouble()
    const jobs = new SearchJobs({ host: h.host })
    const m = manualRun()
    jobs.start('斗罗', 3, m.run)
    m.emit(group('a', 1))
    expect(jobs.cancel('用户停止了搜索')).toBe(true)
    const s = jobs.snapshot()
    expect(s?.cancelled).toBe(true)
    expect(s?.phase).toBe('failed')
    expect(s?.error).toContain('用户停止了搜索')
    expect(s?.added.map((g) => g.sourceId)).toEqual(['a']) // 停止 ≠ 放弃：已经搜出来的还在
    await tick(5)
    expect(h.settled).toEqual(['killed']) // 宿主侧口径不变
    expect(jobs.cancel()).toBe(false) // 再点一次是空操作，不是第二次终态
  })

  it('cancel 立协作式旗：运行器下次取条目即收手，任务落 failed 且 error 说清被取消', async () => {
    let shouldStop: () => boolean = () => false
    let finish: () => void = () => {}
    const jobs = new SearchJobs()
    jobs.start('x', 5, (_emit, ss) => {
      shouldStop = ss
      return new Promise<void>((res) => {
        finish = res
      })
    })
    expect(shouldStop()).toBe(false)
    expect(jobs.cancel('用户取消')).toBe(true)
    expect(shouldStop()).toBe(true)
    finish()
    await tick(5)
    expect(jobs.snapshot(0)).toMatchObject({ phase: 'failed' })
    expect(jobs.snapshot(0)?.error).toContain('已取消')
    expect(jobs.snapshot(0)?.error).toContain('用户取消')
    expect(jobs.cancel()).toBe(false) // 已结束再取消 = no-op
  })
})

describe('SearchJobs 登记给宿主 ctx.jobs（与写任务同一口径）', () => {
  it('kind novel-search、label 带关键词；自然收尾 completed、被取消 killed', async () => {
    const h = jobHostDouble()
    const jobs = new SearchJobs({ host: h.host })
    const m = manualRun()
    jobs.start('斗罗', 1, m.run)
    expect(h.kinds).toEqual(['novel-search'])
    expect(h.labels[0]).toContain('斗罗')
    expect(jobs.snapshot()?.cancelled).toBe(false) // 没停过就是 false：字段恒在，不靠缺键表达「否」
    m.emit(group('a', 1))
    m.finish()
    await tick(5)
    expect(h.settled).toEqual(['completed'])
    const never: SearchJobRun = () => new Promise<void>(() => {}) // 只能被取消收手
    jobs.start('斗罗2', 1, never)
    expect(jobs.cancel('换关键词了')).toBe(true)
    await tick(5)
    expect(h.settled).toEqual(['completed', 'killed'])
  })

  it('每源答话一行留在 output 拉源里，偏移游标不重复交付', async () => {
    const h = jobHostDouble()
    const m = manualRun()
    const jobs = new SearchJobs({ uuid: () => 'sj-readout', host: h.host })
    jobs.start('斗罗', 3, m.run)
    m.emit(group('a', 1))
    m.finish()
    expect(h.last().read()).toContain('a')
    expect(h.last().read()).toBe('') // 游标已推进：只给增量
    expect(must(h.last().spec, '任务 spec').outputLimitBytes).toBe(DEFAULT_JOB_OUTPUT_BYTES)
  })

  it('过程行把源状态与截断分轴：条数用 cap 后值，截断时附原始数', () => {
    const h = jobHostDouble()
    const m = manualRun()
    const jobs = new SearchJobs({ uuid: () => 'sj-readout-cap', host: h.host })
    jobs.start('斗罗', 1, m.run)
    const raw = SEARCH_HITS_CAP_PER_SOURCE + 5
    m.emit({ ...group('a', raw), status: 'unverified' })
    m.emit({ ...group('b', 0), error: { code: 'Timeout', message: '慢' } })
    m.finish()
    const out = h.last().read()
    expect(out).toContain(`${SEARCH_HITS_CAP_PER_SOURCE} 条`)
    expect(out).toContain(`原始 ${raw}`)
    expect(out).toContain('源 unverified')
    expect(out).toContain('b：失败（Timeout）')
  })
})

/** SSE 通道（`GET search/job-stream`）的地基：持有者只发「变了」信号，游标归每条连接。
 *  信号不带数据是刻意的——多观察者各带各的游标读同一份持有物，谁都不替别人决定进度。 */
describe('SearchJobs.subscribe（推送加速器的事件口）', () => {
  it('新一轮 / 每次 emit / 终态各响一次；退订后静默', async () => {
    const jobs = new SearchJobs()
    const m = manualRun()
    const seen: Array<number | 'new'> = []
    let lastId = ''
    const off = jobs.signal.subscribe((): void => {
      const s = jobs.snapshot()
      if (s !== null && s.id !== lastId) {
        lastId = s.id
        seen.push('new')
      }
      seen.push(s?.done ?? -1)
    })
    jobs.start('斗罗', 2, m.run)
    expect(seen).toEqual(['new', 0])
    m.emit(group('a', 1))
    m.emit(group('b', 1))
    expect(seen).toEqual(['new', 0, 1, 2])
    m.finish()
    await tick(5)
    expect(seen).toEqual(['new', 0, 1, 2, 2]) // 终态那一次必须响：SSE 据此收尾关流
    off()
    jobs.start('斗罗2', 1, manualRun().run)
    expect(seen).toHaveLength(5) // 退订口真的退掉了
  })
})
