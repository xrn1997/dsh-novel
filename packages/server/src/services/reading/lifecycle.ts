/** 共享卸载闸：一枚 AbortSignal 管住所有域的新任务入口；卸载起点同步置位。 */
export class ReadingLifecycle {
  private readonly ctrl = new AbortController()

  get signal(): AbortSignal {
    return this.ctrl.signal
  }

  abort(): void {
    if (!this.ctrl.signal.aborted) this.ctrl.abort(new Error('插件已卸载'))
  }
}

/** 新任务入口的统一判据：卸载后拒绝再启动后台任务或探针。 */
export function assertCanStart(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('插件已卸载，无法启动任务')
}
