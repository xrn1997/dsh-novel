// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  cancelSearchRound,
  createSearchRoundReader,
  dismissSearchRound,
  refreshSearchSurface,
  resetSearchSurface,
  useSearchPolling,
  useSearchSurface,
} from '../../../packages/client/src/search/search-surface.js'
import type { SearchPollDeps, SearchRoundBrief } from '../../../packages/client/src/search/search-surface.js'
import type { apiGet, apiSend } from '../../../packages/client/src/app/api.js'
import type { SearchJobSnapshot } from '@dsh-novel/shared/wire.js'
import { queries, ROUTES } from '@dsh-novel/shared/wire.js'

/**
 * 搜索轮次的**全局镜像**（`search-surface.ts`）守卫。
 *
 * 病根形态：搜索一轮是 Node 半的后台任务，而读它的现场过去只活在搜索页里——退出搜索页之后，
 * 插件界面里再没有任何一处知道「还有一轮在跑」，于是既回不去也停不掉。修法不是给搜索页加钮，
 * 而是把这轮的读数升成**任何界面可读的镜像**：轮询单实例住常驻状态层（`shell.overlay`），
 * 视图环内的书架条只读镜像。
 *
 * 本文件钉的是**驱动行为**（挂载即读、抖动只置 stale、卸载停、立刻重读、关闭标记），
 * 与它住在哪个组件无关；消费端（常驻泳道、书架条）各在自己的文件里钉。
 */

const running = (done = 2): SearchRoundBrief => ({
  id: 'j1',
  keyword: '斗罗',
  phase: 'running',
  cancelled: false,
  done,
  total: 5,
})

function Harness({ deps }: { deps: SearchPollDeps }): ReactNode {
  useSearchPolling(deps)
  const { round, stale, dismissed } = useSearchSurface()
  return (
    <div>
      <span data-testid="state">
        {round === null ? '无轮次' : `${round.keyword} ${round.done}/${round.total} ${round.phase}`}
      </span>
      <span data-testid="stale">{stale ? '失联' : ''}</span>
      <span data-testid="dismissed">{dismissed ?? '（未关闭）'}</span>
      <button onClick={refreshSearchSurface}>刷新</button>
    </div>
  )
}

afterEach(() => {
  cleanup()
  resetSearchSurface()
  vi.useRealTimers()
})

describe('搜索轮次镜像：任何界面都能回答「有没有一轮在跑」', () => {
  it('挂载即读一次：在跑的一轮进镜像（关键词与 done/total 照着服务端说）', async () => {
    const readRound = vi.fn(async () => running(3))
    render(<Harness deps={{ readRound }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('斗罗 3/5 running'))
    expect(readRound).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('stale').textContent).toBe('')
  })

  it('服务端说没有这一轮（null）→ 镜像为空，不把「读不到」冒充成「有一轮」', async () => {
    render(<Harness deps={{ readRound: vi.fn(async () => null) }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('无轮次'))
  })

  it('读面抛错 → 保留上一帧但如实置 stale；恢复后清 stale（任务在服务端照跑）', async () => {
    let fail = false
    let n = 0
    const readRound = vi.fn(async () => {
      if (fail) throw new Error('网络抖动')
      return running(++n)
    })
    render(<Harness deps={{ readRound }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('斗罗 1/5 running'))

    fail = true
    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(screen.getByTestId('stale').textContent).toBe('失联'))
    expect(screen.getByTestId('state').textContent, '抖动不许把在跑的一轮读成没跑').toBe('斗罗 1/5 running')

    fail = false
    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('斗罗 2/5 running'))
    expect(screen.getByTestId('stale').textContent).toBe('')
  })

  it('轮询节拍可测（假时钟）：卸载后停止取数，不留孤儿轮询', async () => {
    vi.useFakeTimers()
    const readRound = vi.fn(async () => running(1))
    const { unmount } = render(<Harness deps={{ readRound, pollMs: 1000 }} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100)
    })
    expect(readRound).toHaveBeenCalledTimes(4) // 挂载 1 次 + 每秒 1 次 ×3
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(readRound).toHaveBeenCalledTimes(4)
  })

  it('空闲退避：无运行中轮次时按 idlePollMs 退避；新轮次经 refresh 立刻切回 1s 节拍', async () => {
    vi.useFakeTimers()
    let current: SearchRoundBrief | null = null
    const readRound = vi.fn(async () => current)
    render(<Harness deps={{ readRound, pollMs: 1000, idlePollMs: 10_000 }} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100)
    })
    expect(readRound, '空闲态 3.1s 内不按 1s 轮询').toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7500)
    })
    expect(readRound, '跨过 10s 退避档才发第 2 次').toHaveBeenCalledTimes(2)

    current = running(1)
    act(() => {
      refreshSearchSurface()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100)
    })
    expect(readRound, '切回 running 后恢复 1s 节拍').toHaveBeenCalledTimes(5)
  })
})

describe('cancelSearchRound：停止动作唯一客户端入口', () => {
  it('成功发 ROUTES.searchJobCancel 并刷镜像；失败只回错误文案且不刷镜像', async () => {
    const refresh = vi.fn()
    const okSend = vi.fn(async () => ({ cancelled: true })) as unknown as typeof apiSend
    await expect(cancelSearchRound({ apiSend: okSend, refresh }, 'source-round')).resolves.toEqual({
      ok: true,
      cancelled: true,
    })
    expect(okSend).toHaveBeenCalledWith(ROUTES.searchJobCancel, { jobId: 'source-round' })
    expect(refresh).toHaveBeenCalledTimes(1)

    const refreshOnFail = vi.fn()
    const failSend = vi.fn(async () => {
      throw new Error('boom')
    }) as unknown as typeof apiSend
    const res = await cancelSearchRound({ apiSend: failSend, refresh: refreshOnFail }, 'source-round')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.message).toContain('boom')
    expect(refreshOnFail).not.toHaveBeenCalled()
  })
})

describe('关闭标记：同一条提示按轮次 id 认，不按布尔位', () => {
  it('点过关闭 → 记下的是那一轮的 id（换一轮就重新出现）', async () => {
    render(<Harness deps={{ readRound: vi.fn(async () => running()) }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('斗罗 2/5 running'))
    expect(screen.getByTestId('dismissed').textContent).toBe('（未关闭）')
    act(() => {
      dismissSearchRound('j1')
    })
    expect(screen.getByTestId('dismissed').textContent).toBe('j1')
  })
})

/** 信封桩：`apiGet` 的泛化签名与桩不兼容，cast 收在本用例文件内（同 `fake-deps.ts` 的口径）。 */
const readerOf = (
  rounds: Array<SearchJobSnapshot | null>,
  paths: string[],
): ReturnType<typeof createSearchRoundReader> =>
  createSearchRoundReader({
    apiGet: (async (path: string) => {
      paths.push(path)
      return { job: rounds.length === 0 ? null : rounds.shift() }
    }) as unknown as typeof apiGet,
  })

const snapOf = (over: Partial<SearchJobSnapshot> = {}): SearchJobSnapshot => {
  const { phase = 'running', finishedAt, error, ...fields } = over
  return {
    id: 'j1',
    keyword: '斗罗',

    cancelled: false,
    total: 5,
    done: 3,
    added: [],
    next: 3,
    startedAt: 0,
    ...fields,
    ...(phase === 'running'
      ? { phase }
      : { phase, finishedAt: finishedAt ?? 2, ...(error === undefined ? {} : { error }) }),
  }
}

describe('读面：按游标取元数据（整轮分组不进镜像）', () => {
  it('首读带 since=0，之后带上一帧的 next；`null` 只回那一格，不把分组塞进镜像', async () => {
    const paths: string[] = []
    const read = readerOf([snapOf(), snapOf({ done: 4, next: 4 })], paths)
    expect(await read()).toEqual({
      id: 'j1',
      keyword: '斗罗',
      phase: 'running',
      cancelled: false,
      done: 3,
      total: 5,
    })
    await read()
    expect(paths).toEqual([queries.searchJobStatus(0), queries.searchJobStatus(3)])
  })

  it('服务端说没有这一轮（job=null / 信封回空）→ 返回 null 且不抛；下一次从 since=0 重来', async () => {
    const paths: string[] = []
    const read = readerOf([snapOf(), null, snapOf()], paths)
    await read()
    expect(await read()).toBeNull()
    await read()
    expect(paths).toEqual([queries.searchJobStatus(0), queries.searchJobStatus(3), queries.searchJobStatus(0)])
  })

  it('信封本身是 null（宿主代理回空）→ 当作没有这一轮，不在读取面抛', async () => {
    const read = createSearchRoundReader({
      apiGet: (async () => null) as unknown as typeof apiGet,
    })
    expect(await read()).toBeNull()
  })
})
