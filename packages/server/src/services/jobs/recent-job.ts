import { randomUUID } from 'node:crypto'
import { ChangeSignal, settleTerminal } from './job-holder.js'
import type { JobOutcomeStatus } from './job-holder.js'

/** 只留最近一轮的持有者共有的那几格：终态、取消位与变更信号。 */
export interface RecentHeld {
  id: string
  phase: 'running' | 'done' | 'failed'
  /** 用户主动停止（终态但仍有读数）；被新一轮替换不算取消。 */
  cancelled: boolean
}

/**
 * 最近一轮持有者的公共骨架：`current` / 变更信号 / 依赖缝 / 终态单点 / 取消。
 * 子类只负责「新一轮怎么开始」与「轮次特有的读数」；终态结算走 `job-holder` 的 `settleTerminal`。
 */
export class RecentJob<H extends RecentHeld> {
  protected current: H | null = null
  readonly signal = new ChangeSignal()
  protected readonly deps: { now?: () => number; uuid?: () => string }

  constructor(deps: { now?: () => number; uuid?: () => string } = {}) {
    this.deps = deps
  }

  protected now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  protected newId(): string {
    return (this.deps.uuid ?? randomUUID)()
  }

  /** 终态单点：只有 running 能结算；`before` 给子类收自己那格在途状态（例如 explore 的批次代际）。 */
  protected settleEnd(h: H, status: JobOutcomeStatus, error?: string, before?: (held: H) => void): void {
    if (h.phase !== 'running') return
    before?.(h)
    settleTerminal(h, { status, ...(error === undefined ? {} : { error }) }, this.now(), () => this.signal.notify())
  }

  cancel(reason?: string, fallback = '已取消'): boolean {
    const h = this.current
    if (h === null || h.phase !== 'running') return false
    h.cancelled = true
    const why = reason ?? fallback
    this.settleEnd(h, 'killed', `任务已取消：${why}`)
    return true
  }
}
