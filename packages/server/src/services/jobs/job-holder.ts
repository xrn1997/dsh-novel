import { assertNever } from '@dsh-novel/shared/assert-never.js'
import type { JobProgress } from '@dsh-novel/shared/wire.js'

/**
 * 本仓任务持有者共用的终态 / 信号 / 保留期机械（`SourceJobs` / `SearchJobs` / `ExploreJobs`）。
 * 任务不登记宿主 `ctx.jobs`：它们由浏览器 HTTP 或插件面板触发，没有会话归属；宿主对无主任务的
 * 语义是「任何调用者可见、留到服务卸载」，登记会把每个页面的分类轮次都挂进所有会话的任务面板。
 */

/** 任务终态词汇（持有者与测试共读这一份联合类型） */
export type JobOutcomeStatus = 'completed' | 'killed' | 'failed'

/** 三个持有者的任务状态共有的终态三格；快照形状与槽政策仍各归各的 module。 */
export interface JobTerminalState {
  phase: 'running' | 'done' | 'failed'
  finishedAt?: number | undefined
  error?: string | undefined
}

/** 终态结算的唯一实现：phase / finishedAt / error 三件事同处写。三个持有者各抄一遍时，漏掉一格只表现为
 *  界面说结束了、状态还挂着 running；`notify` 由要发信号的持有者交（导入面没有观察流）。 */
export function settleTerminal(
  state: JobTerminalState,
  outcome: { status: JobOutcomeStatus; error?: string | undefined },
  now: number,
  notify?: () => void,
): void {
  state.phase = outcome.status === 'completed' ? 'done' : 'failed'
  if (outcome.error !== undefined) state.error = outcome.error
  state.finishedAt = now
  notify?.()
}

/** 结束后的保留期判据（读面据此把整轮读作「无任务」）：搜索与发现共用这一份。 */
export function expiredAfter(state: JobTerminalState, retentionMs: number, now: number): boolean {
  return state.phase !== 'running' && state.finishedAt !== undefined && now - state.finishedAt > retentionMs
}

/** 一条「状态变了」信号：观察者各持自己的游标，持有者只发信号不发数据。搜索面与发现面两条 SSE 必须共用这一份；各写一份 `Set` +
 *  快照成数组，漏掉「快照成数组」就会变成「回调里再 subscribe/unsubscribe 会让本轮漏发给别人」。 */
export class ChangeSignal {
  private readonly listeners = new Set<() => void>()

  /** 订阅。返回退订口（连接关闭、组件卸载都必须用它，否则监听器长驻持有者）。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  notify(): void {
    // 快照成数组：回调里再 subscribe/unsubscribe 不该让本轮漏发给别人
    for (const listener of [...this.listeners]) listener()
  }
}

/** 发现页的局部失败可以和 done 共存。 */
export function snapshotProgress({ phase, finishedAt, error }: JobTerminalState): JobProgress {
  switch (phase) {
    case 'running':
      return { phase }
    case 'done':
    case 'failed':
      if (finishedAt === undefined) throw new Error('Missing job completion time')
      return { phase, finishedAt, ...(error === undefined ? {} : { error }) }
    default:
      return assertNever(phase)
  }
}
