import { AsyncLocalStorage } from 'node:async_hooks'
import { RuntimeWorker, RuntimeWorkerError } from './worker-session.js'
import type { HostCall, RuntimeResult } from './worker-session.js'

export { RuntimeTimeoutError, RuntimeWorkerError } from './worker-session.js'

/**
 * 源操作作用域（per-source-operation）：一次 search / probe / explore / 详情 / 目录 / 正文 / 登录
 * 共用**同一枚** worker 与同一个 isolate；操作结束（或超时/崩溃）立即 terminate。
 *
 * 为什么是 AsyncLocalStorage 而不是显式参数：`evalJs` 处在规则求值链的最深处，且 `java.ajax` 的
 * 宿主回调会重入求值（动态头 / loginCheck / `java.getString*`）。把帧挂在异步上下文上，能让
 * 同一次操作里的所有 `evalJs` 自动复用，而重入调用能按 `depth` 识别出来改走主线程/一次性 worker
 * （worker 此刻正阻塞在 `Atomics.wait`，不能自己再执行一段）。
 *
 * **不跨源、不跨操作复用**：帧随操作结束销毁，下一轮搜索重新起 worker（`ADR-0174`）。
 * 并发容量由调用方（ReadingService 的 searchParallel）决定，本模块不 import services/config。
 */

export interface SourceRuntimeOptions {
  /** 独立操作可比发起它的调用活得更久（例如多方合并的目录请求），不能借用发起方的帧。 */
  independent?: boolean
  /** 源能力表的 V8 堆预算（MB）；缺省不设，交宿主默认。只约束堆，不约束 ArrayBuffer。 */
  memoryMb?: number
}

export class SourceRuntimeFrame {
  /** >0 表示正在服务 worker 的宿主调用：此时不能再把求值派回同一枚 worker（会死锁）。 */
  depth = 0
  private worker: RuntimeWorker | null = null
  private disposed = false
  private readonly memoryMb: number | undefined

  constructor(memoryMb: number | undefined) {
    this.memoryMb = memoryMb
  }

  /** 与 `RuntimeWorker.run` 同形；第一段求值才真正起 worker（没有 JS 的源不付启动成本）。 */
  run(job: Parameters<RuntimeWorker['run']>[0], call: HostCall): Promise<RuntimeResult> {
    // 帧随操作结束销毁；迟到/并发续体若还持有本帧，直接拒绝——重建 worker 已无人负责 terminate。
    if (this.disposed) return Promise.reject(new RuntimeWorkerError('源运行时帧已结束'))
    // 超时/崩溃后换新 worker：一次求值失败只废它自己，不连坐同操作后续字段（与原一次性路径的半径一致）。
    if (this.worker !== null && this.worker.isDead()) {
      this.worker.dispose()
      this.worker = null
    }
    if (this.worker === null) {
      createdWorkers += 1
      this.worker = new RuntimeWorker(
        this.memoryMb === undefined ? {} : { resourceLimits: { maxOldGenerationSizeMb: this.memoryMb } },
      )
    }
    return this.worker.run(job, call)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const worker = this.worker
    this.worker = null
    if (worker !== null) worker.dispose()
  }
}

const storage = new AsyncLocalStorage<SourceRuntimeFrame>()

let createdWorkers = 0

/** 读数口（门与测试用）：进程内一共起过多少枚源运行时 worker。 */
export function sourceRuntimeStats(): { workersCreated: number } {
  return { workersCreated: createdWorkers }
}

/** 测试用：清零计数。 */
export function resetSourceRuntimeStats(): void {
  createdWorkers = 0
}

/** 当前操作的帧；不在操作内（单测 / 工具直调 / 主线程回溯路径）返回 null。 */
export function currentSourceRuntime(): SourceRuntimeFrame | null {
  return storage.getStore() ?? null
}

/**
 * 在源操作作用域内跑 `fn`。已有帧且不在宿主回调重入中 → 直接复用（嵌套动词不新起 worker）；
 * 重入中 → 开新帧（新的 worker 不会和外层争同一枚阻塞中的 worker）。
 */
export function withSourceRuntime<T>(fn: () => Promise<T>, opts: SourceRuntimeOptions = {}): Promise<T> {
  const existing = storage.getStore()
  if (existing !== undefined && existing.depth === 0 && opts.independent !== true) return fn()
  const frame = new SourceRuntimeFrame(opts.memoryMb)
  return storage.run(frame, async () => {
    try {
      return await fn()
    } finally {
      frame.dispose()
    }
  })
}

/**
 * 标记一段宿主调用：调用期间 `currentSourceRuntime().depth > 0`。异步结果结算后才恢复——
 * 宿主调用里 `await` 出来的嵌套求值必须看到 depth，不能提前归零。
 */
export function nestHostCall<T>(fn: () => T): T {
  const frame = storage.getStore()
  if (frame === undefined) return fn()
  frame.depth += 1
  let settled = false
  const done = (): void => {
    if (settled) return
    settled = true
    frame.depth -= 1
  }
  try {
    const result = fn()
    if (result instanceof Promise) return result.finally(done) as T
    done()
    return result
  } catch (e) {
    done()
    throw e
  }
}
