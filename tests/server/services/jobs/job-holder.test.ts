import { describe, expect, it, vi } from 'vitest'
import {
  ChangeSignal,
  expiredAfter,
  settleTerminal,
  snapshotProgress,
} from '@dsh-novel/server/services/jobs/job-holder.js'
import type { JobTerminalState } from '@dsh-novel/server/services/jobs/job-holder.js'

describe('settleTerminal（终态三格的唯一写法）', () => {
  it('completed → done；killed / failed → failed；error 只落给有 error 的终态', () => {
    const done: JobTerminalState = { phase: 'running' }
    settleTerminal(done, { status: 'completed' }, 10)
    expect(done).toStrictEqual({ phase: 'done', finishedAt: 10 }) // 不得多出 error: undefined

    const killed: JobTerminalState = { phase: 'running' }
    settleTerminal(killed, { status: 'killed', error: '任务已取消：用户停止' }, 20)
    expect(killed).toStrictEqual({ phase: 'failed', finishedAt: 20, error: '任务已取消：用户停止' })

    const failed: JobTerminalState = { phase: 'running' }
    settleTerminal(failed, { status: 'failed', error: 'boom' }, 30)
    expect(failed).toStrictEqual({ phase: 'failed', finishedAt: 30, error: 'boom' })
  })

  it('结算后通知一次；缺席 notify 是空操作', () => {
    const notify = vi.fn()
    settleTerminal({ phase: 'running' }, { status: 'completed' }, 1, notify)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(() => settleTerminal({ phase: 'running' }, { status: 'completed' }, 1)).not.toThrow()
  })

  it('保留期只对终态生效：running 永不过期；终态超过保留期才过期', () => {
    expect(expiredAfter({ phase: 'running' }, 100, 1000)).toBe(false)
    expect(expiredAfter({ phase: 'done', finishedAt: 900 }, 100, 1000)).toBe(false)
    expect(expiredAfter({ phase: 'done', finishedAt: 899 }, 100, 1000)).toBe(true)
  })

  it('快照进度：running 只出 phase；终态要求 finishedAt 且按需带 error', () => {
    expect(snapshotProgress({ phase: 'running' })).toStrictEqual({ phase: 'running' }) // 不得多出 error: undefined
    expect(snapshotProgress({ phase: 'failed', finishedAt: 5, error: 'x' })).toStrictEqual({
      phase: 'failed',
      finishedAt: 5,
      error: 'x',
    })
    expect(() => snapshotProgress({ phase: 'done' })).toThrow(/Missing job completion time/)
  })
})

describe('ChangeSignal（只发信号不发数据）', () => {
  it('退订口生效：退订后不再收信号，重复退订不炸', () => {
    const s = new ChangeSignal()
    const a = vi.fn()
    const off = s.subscribe(a)
    s.notify()
    off()
    off()
    s.notify()
    expect(a).toHaveBeenCalledTimes(1)
  })

  it('回调里退订别人，本轮其余订阅者不漏发（notify 先把监听者快照成数组）', () => {
    const s = new ChangeSignal()
    const order: string[] = []
    const offB = s.subscribe(() => {
      order.push('b')
      offC()
    })
    const offC = s.subscribe(() => {
      order.push('c')
    })
    s.notify()
    expect(order).toEqual(['b', 'c']) // b 跑的时候退掉了 c，本轮 c 照旧收到
    s.notify()
    expect(order).toEqual(['b', 'c', 'b']) // 只剩 b：c 的退订此后生效
    offB()
    s.notify()
    expect(order).toEqual(['b', 'c', 'b']) // 全部退订后不再有信号
  })

  it('没有订阅者时 notify 就是空操作', () => {
    const s = new ChangeSignal()
    expect(() => s.notify()).not.toThrow()
  })
})
