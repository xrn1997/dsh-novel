// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import {
  getLastImportJob,
  refreshJob,
  resetJobSurface,
  useJobPolling,
  useJobSurface,
} from '../../../packages/client/src/app/jobs.js'
import type { JobStatusDeps } from '../../../packages/client/src/app/jobs.js'
import type { JobState } from '@dsh-novel/shared/wire.js'

/**
 * 任务轮询驱动的接线测试：取数走注入 deps（`SettingsDeps.fetchJobStatus` 不是假 seam），
 * 挂载即拉一次、`refreshJob()` 触发重拉、卸载后轮询终止，三条时序全部可测。
 * 驱动是 `useJobPolling` + `jobSurface` 模块镜像——轮询单实例住 shell.overlay 的常驻层，
 * 视图环内的消费者只读镜像。本文件钉的是**驱动行为**（节拍 / 卸载停 / stale），与住在哪个
 * 组件无关，改动驱动时先跑这里。
 */

const probeJob = (done: number): JobState => ({
  id: `j${done}`,
  kind: 'batch-probe',
  phase: 'running',
  total: 10,
  done,
  stopRequested: false,
  cancelled: false,
  counts: { ok: done, failed: 0, dupSkipped: 0, replaced: 0, review: 0 },
  issues: [],
  fileErrors: [],
  startedAt: 0,
})

function Harness({ deps }: { deps: JobStatusDeps }): ReactNode {
  useJobPolling(deps)
  const { job, stale } = useJobSurface()
  return (
    <div>
      <span data-testid="state">{job === null ? '无任务' : `${job.done}/${job.total}`}</span>
      <span data-testid="stale">{stale ? '连接异常' : ''}</span>
      <button onClick={refreshJob}>刷新</button>
    </div>
  )
}

afterEach(() => {
  cleanup()
  resetJobSurface()
  vi.useRealTimers()
})

describe('任务轮询驱动 useJobPolling（deps seam 驱动，结果进 jobSurface）', () => {
  it('挂载即拉一次：假 fetchJobStatus 的首轮结果进状态', async () => {
    const fetchJobStatus = vi.fn(async () => probeJob(3))
    render(<Harness deps={{ fetchJobStatus }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('3/10'))
    expect(fetchJobStatus).toHaveBeenCalledTimes(1)
  })

  it('refresh 触发重拉（不等下个 1s 轮询拍）', async () => {
    let n = 0
    const fetchJobStatus = vi.fn(async () => probeJob(++n))
    render(<Harness deps={{ fetchJobStatus }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('1/10'))

    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('2/10'))
    expect(fetchJobStatus).toHaveBeenCalledTimes(2)
  })

  it('取数抛错 → 保留旧值但如实置 stale；恢复后清 stale（「连接异常，重试中」）', async () => {
    let fail = true
    let n = 0
    const fetchJobStatus = vi.fn(async () => {
      if (fail) throw new Error('网络抖动')
      return probeJob(++n)
    })
    render(<Harness deps={{ fetchJobStatus }} />)
    await waitFor(() => expect(screen.getByTestId('stale').textContent).toBe('连接异常'))
    fail = false
    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('1/10'))
    expect(screen.getByTestId('stale').textContent).toBe('')
  })

  it('1s 轮询节拍可测（假时钟）：卸载后停止取数与 setState', async () => {
    vi.useFakeTimers()
    const fetchJobStatus = vi.fn(async () => probeJob(1))
    const { unmount } = render(<Harness deps={{ fetchJobStatus }} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100)
    })
    expect(fetchJobStatus).toHaveBeenCalledTimes(4) // 挂载 1 次 + 每秒 1 次 ×3

    unmount() // 卸载即清 timer（不许孤儿轮询）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(fetchJobStatus).toHaveBeenCalledTimes(4) // 卸载后零新增
  })

  it('空闲退避：前 4 拍 1s，之后翻倍，封顶 30s', async () => {
    vi.useFakeTimers()
    const fetchJobStatus = vi.fn(async () => null)
    render(<Harness deps={{ fetchJobStatus }} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3100)
    })
    expect(fetchJobStatus).toHaveBeenCalledTimes(4) // 挂载 + 1s/2s/3s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000) // 5s/9s/17s/33s
    })
    expect(fetchJobStatus).toHaveBeenCalledTimes(8)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000) // 63s：已在 30s 上限
    })
    expect(fetchJobStatus).toHaveBeenCalledTimes(9)
  })

  it('页面隐藏时降到 30s；恢复可见立即重拉', async () => {
    vi.useFakeTimers()
    const desc = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      const fetchJobStatus = vi.fn(async () => null)
      render(<Harness deps={{ fetchJobStatus }} />)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(fetchJobStatus).toHaveBeenCalledTimes(1) // 隐藏后不再按 1s 空转

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(fetchJobStatus).toHaveBeenCalledTimes(2)
    } finally {
      if (desc === undefined) Reflect.deleteProperty(document, 'visibilityState')
      else Object.defineProperty(document, 'visibilityState', desc)
    }
  })

  it('导入历史缓存只留已结束的导入：运行帧不进 lastImportJob，终态落地才记', async () => {
    const runningImport: JobState = {
      id: 'imp-r',
      kind: 'import',
      phase: 'running',
      total: 2,
      done: 1,
      stopRequested: false,
      cancelled: false,
      counts: { ok: 1, failed: 0, dupSkipped: 0, replaced: 0, review: 0 },
      issues: [],
      fileErrors: [],
      startedAt: 0,
    }
    const fetchJobStatus = vi.fn<() => Promise<JobState | null>>(async () => runningImport)
    render(<Harness deps={{ fetchJobStatus }} />)
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('1/2'))
    expect(getLastImportJob(), '运行帧不得进历史缓存（否则陈旧的运行卡会堵在导入区）').toBeNull()

    const done: JobState = { ...runningImport, id: 'imp-d', phase: 'done', finishedAt: 2, done: 2 }
    fetchJobStatus.mockImplementation(async () => done)
    fireEvent.click(screen.getByText('刷新'))
    await waitFor(() => expect(getLastImportJob()?.id).toBe('imp-d'))
  })
})
