import { describe, expect, it } from 'vitest'
import { parseConcurrentRate, RateLimiter } from '@dsh-novel/server/services/http/rate-limit.js'

describe('parseConcurrentRate', () => {
  it('parses a/b and bare numbers like upstream', () => {
    expect(parseConcurrentRate('3/1000')).toEqual({ limit: 3, intervalMs: 1000 })
    expect(parseConcurrentRate('1000')).toEqual({ limit: 1, intervalMs: 1000 })
    expect(parseConcurrentRate(' 50/60000 ')).toEqual({ limit: 50, intervalMs: 60000 })
  })

  it('treats empty/invalid/non-positive as unlimited', () => {
    expect(parseConcurrentRate('')).toBeNull()
    expect(parseConcurrentRate('abc')).toBeNull()
    expect(parseConcurrentRate('0')).toBeNull()
    expect(parseConcurrentRate('-1/100')).toBeNull()
    expect(parseConcurrentRate('0.5/1000')).toBeNull() // 取整后为 0，不能退化成不限速
    expect(parseConcurrentRate(undefined)).toBeNull()
  })
})

describe('RateLimiter', () => {
  it('waits until the oldest request leaves the window', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 2, intervalMs: 100 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    await limiter.acquire()
    await limiter.acquire()
    await limiter.acquire()
    expect(sleeps).toEqual([100])
  })

  it('keeps limiting after an idle gap longer than the window', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 100 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    await limiter.acquire()
    now = 1000 // 空闲 1s：过期的那笔必须清出窗口，留着会让此后永久放行
    await limiter.acquire()
    await limiter.acquire()
    expect(sleeps).toEqual([100])
  })

  it('serializes concurrent acquires (a burst cannot exceed the window)', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 100 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()])
    expect(sleeps).toEqual([100, 100])
  })

  it('rule 为 null 时一次都不等：不睡、不排队', async () => {
    const sleeps: number[] = []
    const limiter = new RateLimiter(null, {
      now: () => 0,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })
    await limiter.acquire()
    await limiter.acquire()
    expect(sleeps).toEqual([])
  })

  it('排队等待队头休眠期间取消立即退队，且不破坏队头与后续排队', async () => {
    let now = 0
    let releaseHead!: () => void
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 5_000 },
      {
        now: () => now,
        sleep: async (ms) => {
          await new Promise<void>((resolve) => {
            releaseHead = () => {
              now += ms
              resolve()
            }
          })
        },
      },
    )
    await limiter.acquire() // 占满窗口
    const head = limiter.acquire() // 队头进入 5000ms 休眠
    const ctrl = new AbortController()
    const queued = limiter.acquire(ctrl.signal) // 排在队头之后
    await Promise.resolve()
    ctrl.abort(new Error('排队取消'))
    // 队头仍在休眠，排队者必须立刻 reject 而非等到 releaseHead
    await expect(queued).rejects.toThrow('排队取消')
    releaseHead()
    await expect(head).resolves.toBeUndefined()
  })

  it('已获槽但等待方尚未回执时取消：按已获槽兑现，不留下被拒的空占位', async () => {
    let now = 0
    const sleeps: number[] = []
    const limiter = new RateLimiter(
      { limit: 1, intervalMs: 1_000 },
      {
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms)
          now += ms
        },
      },
    )
    const ctrl = new AbortController()
    const first = limiter.acquire(ctrl.signal)
    queueMicrotask(() => ctrl.abort(new Error('迟到取消')))
    await expect(first).resolves.toBeUndefined()
    await limiter.acquire()
    expect(sleeps).toEqual([1_000])
  })
})
