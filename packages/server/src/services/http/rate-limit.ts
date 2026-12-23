export interface RateRule {
  /** 窗口内允许的请求数 */
  limit: number
  /** 窗口长度（毫秒） */
  intervalMs: number
}

/**
 * 源级 `concurrentRate` 解析：
 * - `a/b` → a 次 / b 毫秒；
 * - 裸数字 N → 1 次 / N 毫秒（裸数字读成**间隔**，不是并发数）；
 * - 空、非数字、非正数 → 不限速（null）。
 */
export function parseConcurrentRate(raw: unknown): RateRule | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const text = String(raw).trim()
  if (text === '') return null
  if (text.includes('/')) {
    const [a, b] = text.split('/')
    const intervalMs = Number(b)
    // 先取整再验：0.5/1000 的 limit 取整后是 0，按「非正数」拒绝，别交给限速器
    // 当成「窗口内 0 次」的退化规则（那会退化成不限速）。
    const limit = Math.floor(Number(a))
    if (!Number.isFinite(limit) || !Number.isFinite(intervalMs) || limit <= 0 || intervalMs <= 0) return null
    return { limit, intervalMs }
  }
  const intervalMs = Number(text)
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null
  return { limit: 1, intervalMs }
}

interface Clock {
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** 滑动窗口限速器：窗口内最多 limit 次；第 limit+1 次等到最早一次滑出窗口。
 *  **每次 acquire 先清过期头**：只在 sleep 分支里清会让空闲超过窗口后头部永久滞留，
 *  后续请求全部跳过等待（源级 concurrentRate 多数只是数字间隔，空闲头滞留会让限速形同虚设；
 *  现量见矩阵 `b-concurrent-rate`）。
 *  **acquire 串行入队**：并发调用若各自看到「窗口还有余量」就会同时放行，超过 limit；
 *  排队后第二个调用一定在第一个记账之后才看窗口。 */
export class RateLimiter {
  private readonly times: number[] = []
  private readonly rule: RateRule | null
  private readonly clock: Clock
  private tail: Promise<void> = Promise.resolve()

  constructor(rule: RateRule | null, clock: Clock = {}) {
    this.rule = rule
    this.clock = clock
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(abortReasonOf(signal))
    let granted = false
    const run = this.tail.then(() => this.tick(signal, () => (granted = true)))
    this.tail = run.catch(() => undefined)
    // 排队等前一个调用完成时也要立即响应取消：不能干等队头的整段限速休眠；
    // 队尾链仍保留 run（轮到它时因 signal.aborted 立即跳过），不破坏后续排队的串行性。
    return signal === undefined ? run : waitAbortable(run, signal, () => granted)
  }

  private async tick(signal?: AbortSignal, onGrant?: () => void): Promise<void> {
    signal?.throwIfAborted()
    const rule = this.rule
    if (rule === null) {
      onGrant?.()
      return
    }
    const now = (): number => this.clock.now?.() ?? Date.now()
    const sleep = (ms: number): Promise<void> => {
      if (this.clock.sleep !== undefined) {
        const wait = this.clock.sleep(ms)
        return signal === undefined ? wait : waitAbortable(wait, signal)
      }
      return sleepTimer(ms, signal)
    }

    for (;;) {
      const at = now()
      // 逐次取窗口头再判空：`times.length > 0` 只是循环条件，编译器不据此收窄索引；
      // 取不到即窗口已清空，退出。
      for (let head = this.times[0]; head !== undefined && at - head >= rule.intervalMs; head = this.times[0]) {
        this.times.shift()
      }
      if (this.times.length < rule.limit) {
        this.times.push(at)
        onGrant?.()
        return
      }
      const head = this.times[0]
      // 清窗之后窗口里至少留着 rule.limit 次（解析期已拒非正数，limit ≥ 1）：头取不到即内部状态坏了，
      // 不拿「不等待」冒充一次正常放行。
      if (head === undefined) throw new Error('限速器状态不一致：窗口内记了 limit 次却取不到最早一次')
      const waitMs = rule.intervalMs - (at - head)
      await sleep(waitMs)
      signal?.throwIfAborted()
    }
  }
}

/** 默认定时器休眠：取消时立即 clearTimeout，并 unref 避免短命进程被长限速窗口吊住。 */
function sleepTimer(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(abortReasonOf(signal))
  return new Promise<void>((resolve, reject) => {
    let onAbort: (() => void) | undefined
    const timer = setTimeout(() => {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref()
    if (signal !== undefined) {
      const scoped = signal
      onAbort = (): void => {
        clearTimeout(timer)
        reject(abortReasonOf(scoped))
      }
      scoped.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/** 限速排队期间的取消：已取消的请求立刻退队，不再占着槽位等到窗口滑出。
 *  `acquired` 一旦为真，槽位已经记入窗口，就不再允许取消把这一发改判失败（否则会留下幽灵占用）。 */
function waitAbortable(wait: Promise<void>, signal: AbortSignal, acquired?: () => boolean): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReasonOf(signal))
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      if (acquired?.() === true) return
      reject(abortReasonOf(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    wait.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

function abortReasonOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('请求已取消')
}
