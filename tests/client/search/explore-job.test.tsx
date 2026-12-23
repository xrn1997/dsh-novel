// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import { ApiClientError } from '../../../packages/client/src/app/api.js'
import { toRound, useExploreJob } from '../../../packages/client/src/search/explore-job.js'
import { ROUTES } from '@dsh-novel/shared/wire.js'
import type { ExploreBook, ExploreSnapshot } from '@dsh-novel/shared/wire.js'
import { makeCoreDeps } from '../fake-deps.js'
import type { DepsOverrides } from '../fake-deps.js'
import { pick } from '../../support/fixture.js'

afterEach(cleanup)

/** 单源的一轮快照：两个点名（源身份 + 类）就在形状里；形状里没有跨源读数，
 *  跨源那种账归聚合面，不在这一份快照里留第二住址。 */
const snap = (over: Partial<ExploreSnapshot> = {}): ExploreSnapshot => {
  const { phase = 'running', finishedAt, error, ...fields } = over
  return {
    id: 'j1',
    batch: 1,
    sourceId: 's9',
    sourceName: '站点甲',
    kind: '玄幻',

    cancelled: false,
    page: 1,
    hasMore: false,
    books: [],
    startedAt: 1,
    ...fields,
    ...(phase === 'running'
      ? { phase }
      : { phase, finishedAt: finishedAt ?? 2, ...(error === undefined ? {} : { error }) }),
  }
}

const book = (name: string, over: Partial<ExploreBook> = {}): ExploreBook => ({
  name,
  author: '青衫客',
  bookUrl: `https://a/${name}`,
  coverUrl: null,
  kind: null,
  lastChapter: null,
  intro: null,
  wordCount: null,
  ...over,
})

/** 探针：把钩子的返回值暴露给断言（钩子只能活在组件里） */
let seen: ReturnType<typeof useExploreJob> | null = null
function Probe({ deps }: { deps: ReturnType<typeof makeCoreDeps> }): null {
  seen = useExploreJob(deps)
  return null
}

/** 假依赖：读面按用例给的序列逐次吐快照；SSE 缺省（`makeCoreDeps` 的「立刻结束、一帧不发」）
 *  = 服务端没有推送可用 ⇒ 强制走轮询兜底那条地基。`over` 供续页那组覆写写面。 */
const depsOf = (jobs: Array<ExploreSnapshot | null>, over: DepsOverrides = {}) =>
  makeCoreDeps({
    apiGet: vi.fn(async () => ({ job: jobs.shift() ?? null })),
    apiSend: vi.fn(async () => ({ jobId: 'j1' })),
    ...over,
  })

describe('useExploreJob', () => {
  it('全量替换：同一轮的第二帧整体覆盖第一帧（不是累加）', async () => {
    // 节拍由用例注入（远快于缺省）：既不拿墙钟干等，又留够 `waitFor` 间隔看得见第一帧的余量
    const deps = depsOf(
      [snap({ page: 1, books: [book('A')] }), snap({ page: 2, hasMore: true, books: [book('A'), book('B')] })],
      { jobPollMs: 250 },
    )
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.books.map((b) => b.name)).toEqual(['A'])
    })
    await waitFor(
      () => {
        expect(seen?.round?.books.map((b) => b.name)).toEqual(['A', 'B'])
      },
      { timeout: 2000 },
    )
    expect(seen?.round?.page).toBe(2) // 整轮读数跟着这一帧一起换，不留在第一帧上
    expect(seen?.round?.hasMore).toBe(true)
  })

  it('身份闸：快照换了 id 即整帧换掉，旧轮的条目不留', async () => {
    const deps = depsOf([
      snap({ id: 'j1', books: [book('A')] }),
      snap({ id: 'j2', sourceId: 's8', sourceName: '站点乙', kind: '都市', books: [] }),
    ])
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.id).toBe('j2')
    })
    expect(seen?.round?.kind).toBe('都市')
    expect(seen?.round?.sourceName).toBe('站点乙') // 「这一轮逛的是谁」也随整帧换掉
    expect(seen?.round?.books).toEqual([])
  })

  it('取消不是完成：快照说 cancelled 时视图态照实带出（服务端取消到得了这里，UI 才分得开两件事）', async () => {
    const deps = depsOf([snap({ phase: 'failed', cancelled: true })])
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.cancelled).toBe(true)
    })
    expect(seen?.round?.running).toBe(false)
  })

  it('一条错误泳道：快照的 error 原样进视图态；在跑与被停止都不报红', async () => {
    const deps = depsOf([snap({ phase: 'failed', error: '站点甲：这一页没回来（FetchError）—— 超时' })])
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.error).toContain('这一页没回来')
    })
    cleanup()

    // 「这一页没问到」与「这一类真的没货」不许折成同一帧，也不许在还没答完时冒充此刻的结论
    const running = depsOf([snap({ error: '上一批的残留' })])
    render(<Probe deps={running} />)
    await waitFor(() => {
      expect(seen?.round?.running).toBe(true)
    })
    expect(seen?.error).toBeNull()
    cleanup()

    const stopped = depsOf([snap({ phase: 'failed', cancelled: true, error: '任务已取消' })])
    render(<Probe deps={stopped} />)
    await waitFor(() => {
      expect(seen?.round?.cancelled).toBe(true)
    })
    expect(seen?.error).toBeNull()
  })

  it('恢复闸：恢复读落地（无论读到轮次、读到没有、还是读失败）都要落下，且落地前是真 false', async () => {
    // 读到「没有一轮」也算定：不落闸，调用方会一直等一个永远不来的答案
    const empty = depsOf([null])
    render(<Probe deps={empty} />)
    expect(seen?.restored).toBe(false) // 首帧：还没问过服务端
    await waitFor(() => {
      expect(seen?.restored).toBe(true)
    })
    cleanup()

    const failed = makeCoreDeps({
      apiGet: vi.fn(async () => {
        throw new Error('读面不可用')
      }),
    })
    render(<Probe deps={failed} />)
    await waitFor(() => {
      expect(seen?.restored).toBe(true)
    })
  })

  it('submit 带 sourceId：POST 的 body 是 { sourceId, kind } 两个字段', async () => {
    const calls: Array<{ path: string; body: unknown }> = []
    const deps = makeCoreDeps({
      apiSend: vi.fn(async (target: { path: string }, body: unknown) => {
        calls.push({ path: target.path, body })
        return { jobId: 'j1' }
      }),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    act(() => result.current.submit('s9', '玄幻'))
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(pick(calls, 0).path).toBe('explore/list')
    expect(pick(calls, 0).body).toEqual({ sourceId: 's9', kind: '玄幻' })
  })

  it('提交落地即关闸：空帧带着这一轮的点名，源名留给服务端那一帧（客户端不编名字）', async () => {
    const deps = depsOf([null], { apiSend: vi.fn(async () => ({ jobId: 'j7' })) })
    const { result } = renderHook(() => useExploreJob(deps))
    act(() => result.current.submit('s9', '玄幻'))
    await waitFor(() => {
      expect(result.current.round?.id).toBe('j7')
    })
    expect(result.current.round).toMatchObject({
      sourceId: 's9',
      sourceName: '',
      kind: '玄幻',
      running: true,
      page: 1,
      hasMore: false,
    })
  })

  it('通道代际：切源时在途的那一发轮询读后到，不许拿旧轮整帧盖掉刚落地的新轮', async () => {
    // `submitted` 那枚闸只管得到挂载恢复，管不到已经飞出去的 apiGet：clearTimeout 撤不回在途的一发，
    // abort 只断流不断回包。这一条钉的是另一半——迟到帧要靠通道代际认出自己已被撤掉。
    const stale = snap({ id: 'j-old', sourceName: '站点甲', kind: '穿越重生', books: [book('旧轮的书')] })
    const held = snap({ id: 'j2', sourceId: 's8', sourceName: '站点乙', kind: '都市' })
    const gate = { open: (): void => {} }
    let reads = 0
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => {
        reads += 1
        if (reads === 1) return { job: stale } // 挂载恢复：服务端正拿着旧轮
        if (reads === 2) {
          // 轮询那一发卡在闸上
          await new Promise<void>((res) => {
            gate.open = res
          })
          return { job: stale }
        }
        return { job: held } // 新通道起，读到的都是新轮
      }),
      apiSend: vi.fn(async () => ({ jobId: 'j2' })),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => {
      expect(result.current.round?.id).toBe('j-old')
    })
    // 盲等 JOB_POLL_MS 会假绿：机器稍慢时轮询还没起飞，submit 已接管，放行的是空气
    await waitFor(
      () => {
        expect(reads).toBe(2)
      },
      { timeout: 2000 },
    ) // 轮询已起飞，卡在闸上
    act(() => {
      result.current.submit('s8', '都市')
    })
    await waitFor(() => {
      expect(result.current.round?.id).toBe('j2')
    })

    act(() => {
      gate.open()
    }) // 放行迟到的旧轮帧
    // 这一格短于 JOB_POLL_MS：此刻唯一还能动这轮读数的就是那发迟到的旧帧
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.round?.id).toBe('j2')
    expect(result.current.round?.kind).toBe('都市')
    expect(result.current.round?.books).toEqual([]) // 「旧轮的书」没被当成本轮的结果
    expect(result.current.error).toBeNull() // 旧通道也没顺手抹一道红
  })

  it('通道代际：迟到的那一发轮询**报错**时，也不许把新轮刷成红条', async () => {
    // 盖帧之外更狠的一条臂：旧通道断线的那句「分类结果读取失败」落在新轮身上就是假故障
    const stale = snap({ id: 'j-old', kind: '穿越重生', books: [book('旧轮的书')] })
    const gate = { open: (): void => {} }
    let reads = 0
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => {
        reads += 1
        if (reads === 1) return { job: stale }
        await new Promise<void>((res) => {
          gate.open = res
        })
        throw new Error('旧通道断线') // 迟到的那一发以失败收场
      }),
      apiSend: vi.fn(async () => ({ jobId: 'j2' })),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(
      () => {
        expect(reads).toBe(2)
      },
      { timeout: 2000 },
    )
    act(() => {
      result.current.submit('s8', '都市')
    })
    await waitFor(() => {
      expect(result.current.round?.id).toBe('j2')
    })
    act(() => {
      gate.open()
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.error).toBeNull() // 旧通道的失败不占这一轮的错误泳道
    expect(result.current.round?.running).toBe(true) // 也不把新轮按成「跑完了」
  })

  it('watch 接管通道：新流起来时旧轮询的定时一并撤掉，不留两条通道并行', async () => {
    // 旧通道「没有推送可用」→ 排好了一发轮询；新通道推送可用（这条流挂住不结束）→ 自己不该再轮。
    // 于是提交之后再过一整个 JOB_POLL_MS，读面次数必须还停在恢复那一次：多出来的一发就是双通道。
    let reads = 0
    let streams = 0
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => {
        reads += 1
        return { job: snap({ id: 'j-old' }) }
      }),
      apiSend: vi.fn(async () => ({ jobId: 'j2' })),
      apiEventStream: vi.fn(async () => {
        streams += 1
        if (streams === 2) await new Promise(() => {}) // 第二条流常开：新通道不回落轮询
      }),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => {
      expect(reads).toBe(1)
    })
    act(() => {
      result.current.submit('s8', '都市')
    })
    await waitFor(() => {
      expect(result.current.round?.id).toBe('j2')
    })
    await new Promise((r) => setTimeout(r, 700))
    expect(reads).toBe(1) // 旧那条排好的轮询没落地
  })

  it('toRound 是快照到视图态的唯一投影：源身份原样带出，跨源读数不在形状里', () => {
    const job: ExploreSnapshot = {
      id: 'j1',
      batch: 3,
      sourceId: 's9',
      sourceName: '站点甲',
      kind: '玄幻',
      phase: 'failed',
      finishedAt: 2,
      cancelled: false,
      page: 1,
      hasMore: false,
      books: [],
      startedAt: 1,
      error: '超时',
    }
    const round = toRound(job)
    expect(round).toMatchObject({ batch: 3, sourceId: 's9', sourceName: '站点甲', running: false, hasMore: false })
    expect(Object.keys(round).filter((k) => ['total', 'done', 'failures'].includes(k))).toEqual([])
  })

  it('toRound：旧 Node 半的快照缺 batch 键时按 null（不给停止入口），不编批次号', () => {
    const legacy = { ...snap({ phase: 'done' }), batch: undefined } as unknown as ExploreSnapshot
    expect(toRound(legacy).batch).toBeNull()
  })
})

describe('useExploreJob · 续页（loadMore）', () => {
  it('一次续页 = 一次 POST explore/list/more，且本轮回到 running（钮据此禁用、防重复发）', async () => {
    const deps = depsOf([snap({ phase: 'done', page: 1, hasMore: true })])
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.hasMore).toBe(true)
    })
    act(() => {
      seen?.loadMore()
    })
    await waitFor(() => {
      expect(seen?.round?.running).toBe(true)
    })
    expect(deps.apiSend).toHaveBeenCalledTimes(1)
    expect(deps.apiSend).toHaveBeenCalledWith(ROUTES.exploreListMore, { jobId: 'j1' })
    // 页码归服务端的下一个快照：本地自己加一，就是把「已 N 页」提前念成还没发生的事
    expect(seen?.round?.page).toBe(1)
    // 乐观态里批次号置空：停止钮要等新批的批次号从快照回来才亮
    expect(seen?.round?.running).toBe(true)
    expect(seen?.round?.batch).toBeNull()
  })

  it('409 = 「现在没得可加载」：把钮收掉，但不报红（没得加载不是故障）', async () => {
    const deps = depsOf([snap({ phase: 'done', page: 2, hasMore: true })], {
      apiSend: vi.fn(async () => {
        throw new ApiClientError('Conflict', 409, '没有更多了')
      }),
    })
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.hasMore).toBe(true)
    })
    act(() => {
      seen?.loadMore()
    })
    await waitFor(() => {
      expect(seen?.round?.hasMore).toBe(false)
    })
    expect(seen?.error).toBeNull() // 红条只留给真故障
    expect(seen?.round?.running).toBe(false) // 也没起新批：服务端手上那轮已经到底了
  })

  it('真失败（不是 409）如实报错，且钮留着（重试是用户的事，不是我们收回）', async () => {
    const deps = depsOf([snap({ phase: 'done', page: 1, hasMore: true })], {
      apiSend: vi.fn(async () => {
        throw new Error('网络请求失败')
      }),
    })
    render(<Probe deps={deps} />)
    await waitFor(() => {
      expect(seen?.round?.hasMore).toBe(true)
    })
    act(() => {
      seen?.loadMore()
    })
    await waitFor(() => {
      expect(seen?.error).toContain('续页失败')
    })
    expect(seen?.round?.hasMore).toBe(true) // 既没成功也没「没得加载」：不许替用户把路堵上
    expect(seen?.round?.batch).toBe(1) // 失败回滚还原点击前的批次号（停止入口随之回来）
  })

  it('换轮后迟到的续页 409：不把新分类的 running / hasMore 改掉，也不挂红条', async () => {
    let rejectMore: ((e: Error) => void) | null = null
    let roundId = 'j1'
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({
        job:
          roundId === 'j1'
            ? snap({ id: 'j1', phase: 'done', page: 1, hasMore: true })
            : snap({ id: 'j2', sourceId: 's8', sourceName: '站点乙', kind: '都市', phase: 'running' }),
      })),
      apiSend: vi.fn((target: { path: string }) => {
        if (target.path === ROUTES.exploreListMore.path) {
          return new Promise<never>((_res, rej) => {
            rejectMore = rej
          })
        }
        roundId = 'j2'
        return Promise.resolve({ jobId: 'j2' })
      }),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round?.hasMore).toBe(true))
    act(() => result.current.loadMore())
    act(() => result.current.submit('s8', '都市'))
    await waitFor(() => expect(result.current.round?.id).toBe('j2'))
    act(() => {
      rejectMore?.(new ApiClientError('Conflict', 409, '没有更多了'))
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.round).toMatchObject({ id: 'j2', running: true })
    expect(result.current.error).toBeNull()
  })
})

describe('useExploreJob · 停止', () => {
  it('cancel：向指定轮次发 explore/list/job-cancel，成功后刷新到终态 cancelled', async () => {
    let stopped = false
    const apiGet = vi.fn(async () => ({
      job: stopped
        ? snap({ phase: 'failed', cancelled: true, error: '任务已取消：用户停止了分类浏览' })
        : snap({ phase: 'running' }),
    }))
    const apiSend = vi.fn(async () => {
      stopped = true
      return { cancelled: true }
    })
    const deps = makeCoreDeps({ apiGet, apiSend })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round?.running).toBe(true))
    act(() => result.current.cancel())
    await waitFor(() => expect(apiSend).toHaveBeenCalledWith(ROUTES.exploreListCancel, { jobId: 'j1', batch: 1 }))
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j1', running: false, cancelled: true }))
    expect(result.current.error).toBeNull()
  })

  it('cancel：批次号未知（旧 Node 快照）时不发停止请求', async () => {
    const legacy = { ...snap({ phase: 'running' }), batch: undefined } as unknown as ExploreSnapshot
    const deps = depsOf([legacy])
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round?.running).toBe(true))
    expect(result.current.round?.batch).toBeNull()
    act(() => result.current.cancel())
    await new Promise((r) => setTimeout(r, 20))
    expect(deps.apiSend).not.toHaveBeenCalled()
  })

  it('cancel：同轮重试换了批次后，旧批次的迟到停止回执作废，不动新批的通道与错误泳道', async () => {
    let pushFrame: ((data: string) => void) | null = null
    let rejectOldCancel: ((e: Error) => void) | null = null
    const apiEventStream = vi.fn(async (_path: string, onFrame: (data: string) => void, signal: AbortSignal) => {
      pushFrame = onFrame
      await new Promise<void>((r) => {
        if (signal.aborted) r()
        else signal.addEventListener('abort', () => r(), { once: true })
      })
    })
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({ job: snap({ id: 'j1', batch: 1, phase: 'running' }) })),
      apiEventStream,
      apiSend: vi.fn((target: { path: string }) =>
        target.path === ROUTES.exploreListCancel.path
          ? new Promise<never>((_res, rej) => {
              rejectOldCancel = rej
            })
          : Promise.resolve({ jobId: 'j1' }),
      ),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j1', batch: 1, running: true }))
    act(() => result.current.cancel())
    // 同轮重试：新一批（batch 3）已在跑，SSE 推来新帧
    act(() => {
      pushFrame?.(JSON.stringify({ job: snap({ id: 'j1', batch: 3, phase: 'running' }) }))
    })
    await waitFor(() => expect(result.current.round?.batch).toBe(3))
    const streamsBefore = apiEventStream.mock.calls.length
    act(() => {
      rejectOldCancel?.(new Error('network down'))
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.round).toMatchObject({ id: 'j1', batch: 3, running: true })
    expect(result.current.error).toBeNull()
    expect(apiEventStream).toHaveBeenCalledTimes(streamsBefore)
  })

  it('submit：两次提交重叠时只认最后一次点击的回执，先发后到的旧回执作废', async () => {
    let resolveFirst: ((v: { jobId: string }) => void) | null = null
    const apiSend = vi.fn((target: { path: string }) =>
      target.path === ROUTES.exploreList.path
        ? new Promise<{ jobId: string }>((res) => {
            if (resolveFirst === null) resolveFirst = res
            else res({ jobId: 'j2' })
          })
        : Promise.resolve({ jobId: 'j2' }),
    )
    const deps = makeCoreDeps({
      apiSend,
      apiGet: vi.fn(async () => ({ job: snap({ id: 'j2', kind: '都市', phase: 'running' }) })),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    act(() => result.current.submit('s9', '玄幻'))
    act(() => result.current.submit('s9', '都市'))
    await waitFor(() => expect(result.current.round?.id).toBe('j2'))
    act(() => resolveFirst?.({ jobId: 'j-old' }))
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.round?.id).toBe('j2') // 旧提交的回执不再盖掉新轮
    expect(result.current.round?.kind).toBe('都市')
  })

  it('cancel：SSE 已先推来终态后，迟到的取消回执不再重开观察流', async () => {
    let pushFrame: ((data: string) => void) | null = null
    let resolveCancel: ((v: { cancelled: boolean }) => void) | null = null
    const apiEventStream = vi.fn(async (_path: string, onFrame: (data: string) => void, signal: AbortSignal) => {
      pushFrame = onFrame
      await new Promise<void>((r) => {
        if (signal.aborted) r()
        else signal.addEventListener('abort', () => r(), { once: true })
      })
    })
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({ job: snap({ phase: 'running' }) })),
      apiEventStream,
      apiSend: vi.fn(
        () =>
          new Promise<{ cancelled: boolean }>((r) => {
            resolveCancel = r
          }),
      ),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(apiEventStream).toHaveBeenCalledTimes(1))
    act(() => result.current.cancel())
    act(() => {
      pushFrame?.(JSON.stringify({ job: snap({ phase: 'failed', cancelled: true }) }))
    })
    await waitFor(() => expect(result.current.round).toMatchObject({ running: false, cancelled: true }))
    act(() => {
      resolveCancel?.({ cancelled: true })
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(apiEventStream).toHaveBeenCalledTimes(1)
  })

  it('cancel：换轮后旧轮的取消失败或成功回执不污染新轮，也不打断新轮通道', async () => {
    let rejectOldCancel: ((e: Error) => void) | null = null
    let resolveOldCancel: ((v: { cancelled: boolean }) => void) | null = null
    let pushFrame: ((data: string) => void) | null = null
    const apiEventStream = vi.fn(async (_path: string, onFrame: (data: string) => void, signal: AbortSignal) => {
      pushFrame = onFrame
      await new Promise<void>((r) => {
        if (signal.aborted) r()
        else signal.addEventListener('abort', () => r(), { once: true })
      })
    })
    let cancelCalls = 0
    const apiSend = vi.fn(async (target: { path: string }) => {
      if (target.path === ROUTES.exploreListCancel.path) {
        cancelCalls += 1
        if (cancelCalls === 1) {
          return new Promise<{ cancelled: boolean }>((_res, rej) => {
            rejectOldCancel = rej
          })
        }
        return new Promise<{ cancelled: boolean }>((res) => {
          resolveOldCancel = res
        })
      }
      return { jobId: cancelCalls === 1 ? 'j2' : 'j3' }
    })
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({ job: snap({ id: 'j1', batch: 1, phase: 'running' }) })),
      apiEventStream,
      apiSend,
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j1', batch: 1, running: true }))

    // 1) 旧轮 j1 取消在途时切到 j2；旧轮取消失败不得污染 j2 的错误泳道
    act(() => result.current.cancel())
    act(() => result.current.submit('s9', '都市'))
    await waitFor(() => expect(result.current.round?.id).toBe('j2'))
    act(() => {
      pushFrame?.(JSON.stringify({ job: snap({ id: 'j2', batch: 1, phase: 'running' }) }))
    })
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j2', batch: 1, running: true }))
    const streamsAfterJ2 = apiEventStream.mock.calls.length
    act(() => {
      rejectOldCancel?.(new Error('network down'))
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.round).toMatchObject({ id: 'j2', running: true })
    expect(result.current.error).toBeNull()
    expect(apiEventStream).toHaveBeenCalledTimes(streamsAfterJ2)

    // 2) j2 取消在途时切到 j3；旧轮取消成功不得重开 j3 的 SSE
    act(() => result.current.cancel())
    act(() => result.current.submit('s9', '科幻'))
    await waitFor(() => expect(result.current.round?.id).toBe('j3'))
    act(() => {
      pushFrame?.(JSON.stringify({ job: snap({ id: 'j3', batch: 1, phase: 'running' }) }))
    })
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j3', batch: 1, running: true }))
    const streamsAfterJ3 = apiEventStream.mock.calls.length
    act(() => {
      resolveOldCancel?.({ cancelled: false })
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.round).toMatchObject({ id: 'j3', running: true })
    expect(apiEventStream).toHaveBeenCalledTimes(streamsAfterJ3)
  })

  it('cancel 失败只报停止失败，不清掉在跑的这一轮', async () => {
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({ job: snap({ phase: 'running' }) })),
      apiSend: vi.fn(async () => {
        throw new Error('boom')
      }),
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round?.running).toBe(true))
    act(() => result.current.cancel())
    await waitFor(() => expect(result.current.error).toContain('停止分类浏览失败'))
    expect(result.current.round?.running).toBe(true)
  })

  it('loadMore：运行中重入被忽略，不发重复请求也不清空当前批次号', async () => {
    const apiSend = vi.fn(async () => ({ jobId: 'j1' }))
    const deps = makeCoreDeps({
      apiGet: vi.fn(async () => ({ job: snap({ id: 'j1', batch: 3, phase: 'running' }) })),
      apiSend,
    })
    const { result } = renderHook(() => useExploreJob(deps))
    await waitFor(() => expect(result.current.round).toMatchObject({ id: 'j1', batch: 3, running: true }))
    act(() => result.current.loadMore())
    expect(apiSend).not.toHaveBeenCalled()
    expect(result.current.round?.batch).toBe(3)
  })
})
