// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSearchJob } from '../../../packages/client/src/search/search-job.js'
import {
  useSearchPolling,
  resetSearchSurface,
  searchSurface,
} from '../../../packages/client/src/search/search-surface.js'
import { SearchJobs } from '@dsh-novel/server/services/sources/search-job.js'
import type { SearchGroup } from '@dsh-novel/shared/wire.js'
import { makeCoreDeps } from '../fake-deps.js'
import type { DepsOverrides } from '../fake-deps.js'
import { pick } from '../../support/fixture.js'
import { deferred } from '../../support/async.js'

/**
 * 搜索观察 module 的**轮次身份**测试（身份与游标不可分开）。
 * Seam：`useSearchJob` 一个观察 interface 驱动两种传输 adapter（SSE 帧 / 快照查询），「服务端」
 * 是真实的 `SearchJobs` 持有者（单槽：新提交即替换旧轮），假的只有传输。
 * 缺陷形态：甲看 A 轮、乙启动 B 轮，甲带 A 的旧游标读到 B 的切片，观察者只验累积不验 `job.id`
 * → B-first 被吃掉、A/B 混排。修复口径：换轮在观察 module 内收尾（丢旧累积、从 `since=0` 恢复
 * 新轮基线、重连观察），既不「只改 id 继续追加」也不「只丢帧等旧任务」。
 */

afterEach(cleanup)

/** 最小分组桩：身份即 sourceId（断言只看轮次归属与完整度，不看命中内容） */
const group = (sourceId: string): SearchGroup => ({ sourceId, sourceName: sourceId, status: 'verified', hits: [] })

/** 起一轮永不自行收尾的搜索：换轮由下一次 start()（另一观察者提交）触发 */
const startRound = (jobs: SearchJobs, keyword: string, emitIds: string[]): void => {
  jobs.start(keyword, emitIds.length, (emit) => {
    for (const id of emitIds) emit(group(id))
    return new Promise(() => {})
  })
}

/** 身份序列确定性的持有者：第一轮 A、第二轮 B */
const makeJobs = (): SearchJobs => {
  let seq = 0
  return new SearchJobs({ uuid: () => pick(['A', 'B'], seq++) })
}

/** 查询串里的 since（缺省 0）——模拟「服务端只认当前槽 + 数字游标」的读面 */
const sinceOf = (path: string): number => Number(new URLSearchParams(path.split('?')[1] ?? '').get('since') ?? '0')

/** 真读面假传输：apiGet 直通 SearchJobs.snapshot(since)；apiEventStream 由各用例覆写 */
const serverDeps = (jobs: SearchJobs, over: DepsOverrides = {}): ReturnType<typeof makeCoreDeps> =>
  makeCoreDeps({
    apiGet: vi.fn(async (path: string) => ({ job: jobs.snapshot(sinceOf(path)) })),
    ...over,
  })

/** SSE 假 adapter：帧由用例喂；abort 即关流（记录关流与否，换轮不许留双流） */
interface OpenStream {
  onFrame: (data: string) => void
  signal: AbortSignal
}
const captureStreams = (): { streams: OpenStream[]; apiEventStream: unknown } => {
  const streams: OpenStream[] = []
  const apiEventStream = vi.fn(async (_p: string, onFrame: (data: string) => void, signal: AbortSignal) => {
    streams.push({ onFrame, signal })
    await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
  })
  return { streams, apiEventStream }
}

const groupIds = (hook: { result: { current: ReturnType<typeof useSearchJob> } }): string[] | undefined =>
  hook.result.current.round?.groups.map((g) => g.sourceId)

describe('搜索观察 module：轮次身份与游标不可分开（换轮 = 丢旧累积 + 恢复新基线）', () => {
  it('换轮帧尚未送到：停止只针对看到的旧轮，刷新后才能停止新轮', async () => {
    const jobs = makeJobs()
    startRound(jobs, '同词', ['A-only'])
    const { streams, apiEventStream } = captureStreams()
    const apiSend = vi.fn(async (_route: unknown, body: { jobId: string }) => ({
      cancelled: jobs.cancelRound(body.jobId),
    }))
    const deps = serverDeps(jobs, { apiEventStream, apiSend })
    const hook = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(groupIds(hook)).toEqual(['A-only']))
    startRound(jobs, '同词', ['B-first', 'B-second'])
    await act(async () => hook.result.current.cancel())
    expect(apiSend.mock.calls[0]?.[1]).toEqual({ jobId: 'A' })
    expect(jobs.snapshot()).toMatchObject({ id: 'B', phase: 'running', cancelled: false })
    await waitFor(() => expect(groupIds(hook)).toEqual(['B-first', 'B-second']))
    expect(pick(streams, 0).signal.aborted).toBe(true)
    expect(streams.filter((s) => !s.signal.aborted)).toHaveLength(1)
    await act(async () => hook.result.current.cancel())
    expect(apiSend.mock.calls[1]?.[1]).toEqual({ jobId: 'B' })
    expect(jobs.snapshot()).toMatchObject({ id: 'B', cancelled: true, done: 2 })
  })

  it('另一观察者换轮（SSE 帧）：旧连接收到新轮切片 → 不混轮不缺组，从 since=0 恢复乙轮完整基线', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A-result'])
    const { streams, apiEventStream } = captureStreams()
    const deps = serverDeps(jobs, { apiEventStream })
    const hook = renderHook(() => useSearchJob(deps))

    await waitFor(() => expect(hook.result.current.round?.id).toBe('A')) // 挂载恢复：甲轮基线
    await waitFor(() => expect(streams.length).toBe(1))

    // 页面乙提交 B 轮：服务端单槽替换；甲的连接从此泵出 B 的快照（按甲的旧游标切片，
    // B-first 已被 since 吃掉）——这就是「旧 since 读新任务」在推送侧的形态
    startRound(jobs, '乙词', ['B-first', 'B-second'])
    expect(jobs.snapshot(1)?.added.map((g) => g.sourceId)).toEqual(['B-second'])
    await act(async () => {
      pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(1) }))
    })

    await waitFor(() => expect(groupIds(hook)).toEqual(['B-first', 'B-second']))
    const round = hook.result.current.round
    expect(round?.id).toBe('B')
    expect(round?.keyword).toBe('乙词')
    expect(round?.done).toBe(2)
    // 旧连接不留下：换轮后被 abort，且为新轮重开了一条观察
    await waitFor(() => expect(streams.length).toBe(2))
    expect(pick(streams, 0).signal.aborted).toBe(true)
  })

  it('旧 since 读新任务（快照轮询）：轮询带旧游标读到新轮切片 → 收敛到乙轮完整基线，B-first 不丢', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A-result'])
    const deps = serverDeps(jobs) // apiEventStream 缺省：立刻结束 → 走轮询地基
    const hook = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(hook.result.current.round?.id).toBe('A'))

    // 轮询节拍之间页面乙换轮；下一次轮询仍带旧游标（服务端只认当前槽 + 数字游标）
    startRound(jobs, '乙词', ['B-first', 'B-second'])
    await waitFor(
      () => {
        expect(hook.result.current.round?.id).toBe('B')
        expect(groupIds(hook)).toEqual(['B-first', 'B-second'])
      },
      { timeout: 4000 },
    )
    expect(hook.result.current.round?.keyword).toBe('乙词')
    // 基线是显式 since=0 重读出来的，不是把切片硬接在旧累积后面
    const apiGet = deps.apiGet as ReturnType<typeof vi.fn>
    expect(apiGet.mock.calls.some((c) => String(c[0]).includes('since=0'))).toBe(true)
  })

  it('基线与连接之间换轮：恢复读到甲轮、连接泵出的首帧已是乙轮切片 → 首帧即换轮，收敛乙轮完整基线', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A-result'])
    const snapshotA = jobs.snapshot(0) // 恢复基线在换轮前读到的那份
    const { streams, apiEventStream } = captureStreams()
    let reads = 0
    const apiGet = vi.fn(async (path: string) => {
      reads++
      // 首读 = 换轮前的甲轮快照；此后 = 服务端当前槽的真实读数（乙轮）
      return { job: reads === 1 ? snapshotA : jobs.snapshot(sinceOf(path)) }
    })
    const deps = makeCoreDeps({ apiGet, apiEventStream })
    const hook = renderHook(() => useSearchJob(deps))

    await waitFor(() => expect(hook.result.current.round?.id).toBe('A'))
    await waitFor(() => expect(streams.length).toBe(1))

    startRound(jobs, '乙词', ['B-first', 'B-second'])
    await act(async () => {
      pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(1) }))
    })

    await waitFor(() => expect(groupIds(hook)).toEqual(['B-first', 'B-second']))
    expect(hook.result.current.round?.id).toBe('B')
    // 恢复走显式基线重读（挂载一次 + 换轮一次），不是把首帧切片当基线
    expect(apiGet.mock.calls.filter((c) => c[0].includes('since=0')).length).toBeGreaterThanOrEqual(2)
    expect(pick(streams, 0).signal.aborted).toBe(true)
  })

  it('主动停止的同一轮，从实时帧到重挂载都保留命中和已停止状态，不恢复成错误', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A-only'])
    const { streams, apiEventStream } = captureStreams()
    const deps = serverDeps(jobs, { apiEventStream })
    const first = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(streams).toHaveLength(1))
    jobs.cancel('停止')
    await act(async () => pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(1) })))
    expect(first.result.current.error).toBeNull()
    expect(first.result.current.round?.cancelled).toBe(true)
    const stopped = first.result.current.round
    first.unmount()
    const second = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(second.result.current.round).toEqual(stopped))
    expect(second.result.current.error).toBeNull()
    expect(streams.filter((s) => !s.signal.aborted)).toHaveLength(0)
  })

  it('恢复另一轮已停止的基线时不报中断，保留全部分组且无需重连', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A'])
    const { streams, apiEventStream } = captureStreams()
    const deps = serverDeps(jobs, { apiEventStream })
    const hook = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(streams).toHaveLength(1))
    startRound(jobs, '乙词', ['B1', 'B2'])
    jobs.cancel('停止')
    await act(async () => pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(1) })))
    await waitFor(() => expect(groupIds(hook)).toEqual(['B1', 'B2']))
    expect(hook.result.current.round).toMatchObject({ id: 'B', running: false, cancelled: true })
    expect(hook.result.current.error).toBeNull()
    expect(streams.filter((s) => !s.signal.aborted)).toHaveLength(0)
  })

  it('同轮停止请求迟到的失败不覆盖已经收到的终态', async () => {
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A'])
    const cancel = deferred<never>()
    const { streams, apiEventStream } = captureStreams()
    const deps = serverDeps(jobs, { apiEventStream, apiSend: vi.fn(() => cancel.promise) })
    const hook = renderHook(() => useSearchJob(deps))
    await waitFor(() => expect(streams).toHaveLength(1))
    act(() => hook.result.current.cancel())
    jobs.cancel('停止')
    await act(async () => pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(1) })))
    await act(async () => cancel.reject(new Error('回执丢失')))
    expect(hook.result.current.round).toMatchObject({ running: false, cancelled: true })
    expect(hook.result.current.error).toBeNull()
  })

  it('提交回执晚于卸载：全局任务面立即恢复，离场的观察者不再开流或查询', async () => {
    const jobs = makeJobs()
    resetSearchSurface()
    const readRound = vi.fn(async () => jobs.snapshot())
    const global = renderHook(() => useSearchPolling({ readRound, idlePollMs: 60_000 }))
    const receipt = deferred<{ jobId: string }>()
    const { streams, apiEventStream } = captureStreams()
    const deps = serverDeps(jobs, {
      apiEventStream,
      apiSend: vi.fn(async () => {
        startRound(jobs, '甲词', ['A'])
        return receipt.promise
      }),
    })
    const hook = renderHook(() => useSearchJob(deps))
    await act(async () => {})
    const result = hook.result.current.submit('甲词')
    hook.unmount()
    await act(async () => {
      receipt.resolve({ jobId: 'A' })
      expect(await result).toBeNull()
    })
    expect(streams).toHaveLength(0)
    expect(deps.apiGet).toHaveBeenCalledTimes(1)
    expect(jobs.snapshot()).toMatchObject({ id: 'A', phase: 'running', cancelled: false })
    expect(searchSurface.get().round).toMatchObject({ id: 'A', phase: 'running' })
    global.unmount()
    resetSearchSurface()
  })

  it('resume:false：快照读照做，但不开观察通道；自己提交后观察照常', async () => {
    // 浮层只认自己 POST 回来的 ownId——恢复读到的那轮一条都展示不了，为它开流/轮询纯属白占连接。
    const jobs = makeJobs()
    startRound(jobs, '甲词', ['A-result'])
    const { streams, apiEventStream } = captureStreams()
    const apiSend = vi.fn(async () => {
      startRound(jobs, '乙词', ['B-first']) // POST 起乙轮（服务端单槽替换）
      return { jobId: 'B' }
    })
    const deps = serverDeps(jobs, { apiEventStream, apiSend })
    const hook = renderHook(() => useSearchJob(deps, undefined, { resume: false }))
    await waitFor(() => expect(hook.result.current.round?.id).toBe('A')) // 恢复快照照读
    expect(streams).toHaveLength(0) // 但不为它开流

    await act(async () => {
      await hook.result.current.submit('乙词')
    })
    await waitFor(() => expect(streams.length).toBe(1)) // 自己提交后才开观察
    await act(async () => {
      pick(streams, 0).onFrame(JSON.stringify({ job: jobs.snapshot(0) }))
    })
    await waitFor(() => expect(hook.result.current.round?.id).toBe('B'))
    expect(hook.result.current.round?.groups.map((g) => g.sourceId)).toEqual(['B-first'])
  })
})
