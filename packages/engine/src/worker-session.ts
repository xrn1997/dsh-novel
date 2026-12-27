import { Worker } from 'node:worker_threads'
import type { ResourceLimits } from 'node:worker_threads'
import { runInContextVm, sanitizeForPost } from './vm-body.js'

/**
 * 可复用的 JS 求值 worker：**协议与传输的唯一实现**（一次性 worker 与按源操作复用的监督者共用这一份）。
 *
 * 旧实现把 worker 源码、SAB 布局、超时映射全部写死在 `js-sandbox.ts` 的一次性路径里，导致
 * 「每 eval 起一枚 worker」。本模块把「一枚 worker 能连续执行多个 job」作为基本形状：
 * - 每次 job 新建 vm context（`runInContextVm` 内部完成），因此**不跨 job 泄漏全局**；
 * - bootstrap / jsLib 的**编译**按文本缓存在 worker 内部（执行仍每 job 一次，上下文是新的）；
 * - `java.ajax` 的同步语义不变：worker 侧 `Atomics.wait`，主线程经 `message` 唤醒后服务 SAB。
 *
 * 生命周期归调用方：per-source-operation 的帧在操作结束时 `dispose()`；一次性路径用完即弃。
 * 这里不做池化，也不跨源复用（`ADR-0170`/`ADR-0174` 的边界）。
 */

export interface RuntimeJob {
  bootstrap: string
  init: string
  code: string
  /** 函数体形态文本（主线程一次构造，worker 不再拼一份） */
  wrapped: string
  jsLib: string
  timeout: number
  scriptForm: boolean
  urlHook?: boolean
  /** worker 内 hostCall 的等待死线：必须严格晚于外层 race（timeout + 宽限 + RPC 余量） */
  rpcDeadlineMs: number
}

export type HostCall = (name: string, argsJson: string) => string | Promise<string>

/** 脚本层结果（ok:false 是脚本/编译错误，不是传输失败）。 */
export interface RuntimeResult {
  ok: boolean
  ret?: unknown
  message?: string
  stack?: string
  phase?: string
  timedOut?: boolean
}

/** 传输层超时：调度方据此翻成 `jsTimeoutErr`（错误分类仍是 `JsSandboxError`）。 */
export class RuntimeTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RuntimeTimeoutError'
  }
}

/** 传输层失败（worker 崩溃 / 提前退出 / 已关闭）：调度方据此翻成 `jsErr`。 */
export class RuntimeWorkerError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RuntimeWorkerError'
  }
}

const SAB_REQ_BYTES = 4 * 1024 * 1024
const SAB_RESP_BYTES = 16 * 1024 * 1024
/** worker 那条 race 的宽限：`vm` 的 timeout 管不住「await 一个永不 settle 的 promise」，这一条管。
 *  必须**晚于**调用方预算到，否则跑满预算的脚本会被自己判死；多出的那截留给宿主调用的往返。 */
const ASYNC_GRACE_MS = 5_000
/** worker 侧宿主往返死线必须严格晚于外层 race（预算 + 宽限），否则两个计时器同时响会产生第二错源。 */
const WORKER_RPC_MARGIN_MS = 5_000

const WORKER_LOOP_SRC = `
const { parentPort, workerData } = require('node:worker_threads')
const vm = require('node:vm')
const runInContextVm = ${runInContextVm.toString()}
const sanitizeForPost = ${sanitizeForPost.toString()}
const reqSab = workerData.reqSab, respSab = workerData.respSab
const reqFlag = new Int32Array(workerData.reqFlagSab)
const respFlag = new Int32Array(workerData.respFlagSab)
const reqView = new Uint8Array(reqSab), respView = new Uint8Array(respSab)
const td = new TextDecoder(), te = new TextEncoder()
let rpcDeadlineMs = 0
function hostCall(name, argsJson) {
  const payload = te.encode(JSON.stringify([name, argsJson]))
  if (payload.length + 4 > reqView.length) throw new Error('宿主调用参数超限（' + payload.length + ' 字节）')
  new DataView(reqSab).setInt32(0, payload.length, true)
  reqView.set(payload, 4)
  Atomics.store(reqFlag, 0, 1)
  parentPort.postMessage({ rpc: true })   // 唤醒主线程来服务（数据走 SAB，消息只做信号）
  Atomics.notify(reqFlag, 0)
  const deadline = Date.now() + rpcDeadlineMs
  while (Atomics.load(respFlag, 0) === 0) {
    if (Date.now() > deadline) throw new Error('宿主调用等待超时（' + Math.round(rpcDeadlineMs / 1000) + 's）')
    Atomics.wait(respFlag, 0, 0, 1000)
  }
  const len = new DataView(respSab).getInt32(0, true)
  if (len < 0 || len + 4 > respView.length) {
    Atomics.store(respFlag, 0, 0)
    throw new Error('宿主响应帧长度越界（' + len + '）')
  }
  const json = td.decode(respView.subarray(4, 4 + len))
  Atomics.store(respFlag, 0, 0)
  const env = JSON.parse(json)
  if (env === null || typeof env !== 'object' || env.ok !== true) {
    throw new Error(env && env.error ? String(env.error) : '宿主调用失败')
  }
  return env.raw
}
function postFail(id, e) {
  parentPort.postMessage({
    id,
    ok: false,
    message: e && e.message ? String(e.message) : String(e),
    stack: e && e.stack ? String(e.stack) : '',
    phase: e && e.phase,
    timedOut: e && e.timedOut,
  })
}
// 编译缓存按文本认：bootstrap / jsLib 一个 worker 内恒定；执行仍每 job 一次（新 context）。
const compiled = new Map()
function scriptOf(kind, text) {
  const key = kind + '\\u0000' + text
  let hit = compiled.get(key)
  if (hit === undefined) {
    hit = new vm.Script(text)
    if (compiled.size >= 8) compiled.clear()
    compiled.set(key, hit)
  }
  return hit
}
// 用户脚本按正文缓存编译结果：搜索 / 目录反复执行同一条 JS 规则不再每 job 重编译。
const compiledUserScripts = new Map()
function userScriptOf(text) {
  let hit = compiledUserScripts.get(text)
  if (hit === undefined) {
    hit = new vm.Script(text)
    if (compiledUserScripts.size >= 32) compiledUserScripts.clear()
    compiledUserScripts.set(text, hit)
  }
  return hit
}
function tagCompileError(e, phase) {
  if (e !== null && typeof e === 'object') {
    try {
      e.phase = phase
      return e
    } catch {
      return { message: e.message ? String(e.message) : String(e), stack: e.stack ? String(e.stack) : '', phase }
    }
  }
  return { message: String(e), stack: '', phase }
}
let configBootstrap = ''
let configBootstrapScript = undefined
let configBootstrapError = null
let configJsLib = ''
let configJsLibScript = undefined
let configJsLibError = null
parentPort.on('message', (job) => {
  if (job === null || typeof job !== 'object' || job.type !== 'run') return
  rpcDeadlineMs = job.rpcDeadlineMs
  // bootstrap / jsLib 每 worker 只在首次或变更时传：主线程按已发送值去重，省掉每 job 的整库结构化克隆。
  // 编译错误留在 worker 里按同一份配置反复上报并打上 phase 标（与 vm-body.ts 同口径）——
  // 绝不在 try 外裸抛：一条坏 jsLib 只该让本 job 编译失败，不许把 worker 线程崩掉。
  if (typeof job.bootstrap === 'string') {
    configBootstrap = job.bootstrap
    configBootstrapScript = undefined
    configBootstrapError = null
    try { configBootstrapScript = scriptOf('bootstrap', job.bootstrap) } catch (e) { configBootstrapError = tagCompileError(e, 'bootstrap') }
  }
  if (typeof job.jsLib === 'string') {
    configJsLib = job.jsLib
    configJsLibScript = undefined
    configJsLibError = null
    if (job.jsLib.trim() !== '') {
      try { configJsLibScript = scriptOf('jsLib', job.jsLib) } catch (e) { configJsLibError = tagCompileError(e, 'jsLib') }
    }
  }
  try {
    if (configBootstrapError !== null) throw configBootstrapError
    if (configJsLibError !== null) throw configJsLibError
    const started = runInContextVm(vm, {
      hostCall,
      bootstrap: configBootstrap,
      bootstrapScript: configBootstrapScript,
      init: job.init,
      jsLib: configJsLib,
      jsLibScript: configJsLibScript,
      code: job.code,
      wrapped: job.wrapped,
      compileScript: userScriptOf,
      timeout: job.timeout,
      scriptForm: job.scriptForm,
      urlHook: job.urlHook,
    })
    Promise.resolve(started).then(
      (ret) => parentPort.postMessage({ id: job.id, ok: true, ret: sanitizeForPost(ret) }),
      (e) => postFail(job.id, e))
  } catch (e) {
    postFail(job.id, e)
  }
})
`

interface Pending {
  resolve: (result: RuntimeResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RuntimeWorkerOptions {
  /** 源能力表的堆预算；缺省不设（宿主默认）。`resourceLimits` 只约束 V8 堆，不约束 ArrayBuffer。 */
  resourceLimits?: ResourceLimits
}

let nextJobId = 1

export class RuntimeWorker {
  private worker: Worker | null = null
  private pending: Pending | null = null
  private activeJobId: number | null = null
  private currentCall: HostCall | null = null
  private dead: Error | null = null
  private disposed = false
  private chain: Promise<unknown> = Promise.resolve()
  private reqSab: SharedArrayBuffer | null = null
  private respSab: SharedArrayBuffer | null = null
  private reqFlagSab: SharedArrayBuffer | null = null
  private respFlagSab: SharedArrayBuffer | null = null
  /** 已随 job 发进当前 worker 的 bootstrap / jsLib 文本：未变化时后续 job 省略这两格，避免重复结构化克隆。 */
  private sentBootstrap: string | null = null
  private sentJsLib: string | null = null
  /** SAB 视图与编解码器按 worker 生命周期复用：每次宿主调用重建只是白付分配。 */
  private reqView: DataView | null = null
  private reqBytes: Uint8Array | null = null
  private respView: DataView | null = null
  private respBytes: Uint8Array | null = null
  private respFlag: Int32Array | null = null
  private readonly decoder = new TextDecoder()
  private readonly encoder = new TextEncoder()
  private readonly opts: RuntimeWorkerOptions

  constructor(opts: RuntimeWorkerOptions = {}) {
    this.opts = opts
  }

  /** 同一 worker 上的 job 串行执行；并发调用排队，不并发进同一个 isolate。 */
  run(job: Omit<RuntimeJob, 'rpcDeadlineMs'>, call: HostCall): Promise<RuntimeResult> {
    const task = this.chain.then(() => this.dispatch(job, call))
    this.chain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const pending = this.pending
    this.pending = null
    this.activeJobId = null
    this.currentCall = null
    if (pending !== null) {
      clearTimeout(pending.timer)
      pending.reject(new RuntimeWorkerError('js worker 已关闭'))
    }
    const worker = this.worker
    this.worker = null
    if (worker !== null) void worker.terminate().catch(() => undefined)
    this.releaseBuffers()
  }

  /** 释放 20MB 堆外共享缓冲与视图闭包引用：worker 已停后它们不该再被本实例握着等 GC。 */
  private releaseBuffers(): void {
    this.reqSab = null
    this.respSab = null
    this.reqFlagSab = null
    this.respFlagSab = null
    this.reqView = null
    this.reqBytes = null
    this.respView = null
    this.respBytes = null
    this.respFlag = null
  }

  /** 超时/崩溃/已关闭：帧据此换一枚新 worker，不把一次失败连坐到同操作后续求值。 */
  isDead(): boolean {
    return this.disposed || this.dead !== null
  }

  private dispatch(job: Omit<RuntimeJob, 'rpcDeadlineMs'>, call: HostCall): Promise<RuntimeResult> {
    if (this.disposed) return Promise.reject(new RuntimeWorkerError('js worker 已关闭'))
    if (this.dead !== null) return Promise.reject(this.dead)
    const worker = this.ensureWorker()
    this.currentCall = call
    return new Promise<RuntimeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new RuntimeTimeoutError(`js worker 超时（${job.timeout}ms）`))
      }, job.timeout + ASYNC_GRACE_MS)
      timer.unref()
      const jobId = nextJobId++
      this.activeJobId = jobId
      this.pending = { resolve, reject, timer }
      const { bootstrap, jsLib, ...rest } = job
      const sendBootstrap = this.sentBootstrap !== bootstrap
      const sendJsLib = this.sentJsLib !== jsLib
      worker.postMessage({
        type: 'run',
        id: jobId,
        ...rest,
        ...(sendBootstrap ? { bootstrap } : {}),
        ...(sendJsLib ? { jsLib } : {}),
        rpcDeadlineMs: job.timeout + ASYNC_GRACE_MS + WORKER_RPC_MARGIN_MS,
      })
      this.sentBootstrap = bootstrap
      this.sentJsLib = jsLib
    })
  }

  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker
    // 新 worker 没有上一份配置：首 job 必须把 bootstrap / jsLib 一起带上。
    this.sentBootstrap = null
    this.sentJsLib = null
    // SAB 延迟到真正需要 worker 时分配：操作里没有 JS 的源不付这 20MB。
    this.reqSab ??= new SharedArrayBuffer(SAB_REQ_BYTES)
    this.respSab ??= new SharedArrayBuffer(SAB_RESP_BYTES)
    this.reqFlagSab ??= new SharedArrayBuffer(4)
    this.respFlagSab ??= new SharedArrayBuffer(4)
    this.reqView ??= new DataView(this.reqSab)
    this.reqBytes ??= new Uint8Array(this.reqSab)
    this.respView ??= new DataView(this.respSab)
    this.respBytes ??= new Uint8Array(this.respSab)
    this.respFlag ??= new Int32Array(this.respFlagSab)
    const worker = new Worker(
      // SAB 走 workerData（SharedArrayBuffer 可跨线程共享）；job 数据走 message，不重建 worker。
      WORKER_LOOP_SRC,
      {
        eval: true,
        workerData: {
          reqSab: this.reqSab,
          respSab: this.respSab,
          reqFlagSab: this.reqFlagSab,
          respFlagSab: this.respFlagSab,
        },
        ...(this.opts.resourceLimits === undefined ? {} : { resourceLimits: this.opts.resourceLimits }),
      },
    )
    worker.on('message', (m: unknown) => {
      this.onMessage(m)
    })
    worker.on('error', (e: unknown) => {
      this.fail(new RuntimeWorkerError(e instanceof Error ? e.message : String(e), { cause: e }))
    })
    worker.on('exit', (code) => {
      if (this.disposed) return
      this.fail(new RuntimeWorkerError(`js worker 提前退出（code ${String(code)}）`))
    })
    this.worker = worker
    return worker
  }

  private onMessage(message: unknown): void {
    if (message === null || typeof message !== 'object') return
    const m = message as { rpc?: boolean; id?: number } & Partial<RuntimeResult>
    if (m.rpc === true) {
      void this.serveRpc()
      return
    }
    const pending = this.pending
    if (pending === null || m.id !== this.activeJobId) return
    clearTimeout(pending.timer)
    this.pending = null
    this.activeJobId = null
    // 本轮已结算：不再让 worker 帧持有这次求值的宿主调用闭包（大页面正文随闭包一起滞留）
    this.currentCall = null
    pending.resolve({
      ok: m.ok === true,
      ...(m.ret === undefined ? {} : { ret: m.ret }),
      ...(m.message === undefined ? {} : { message: m.message }),
      ...(m.stack === undefined ? {} : { stack: m.stack }),
      ...(m.phase === undefined ? {} : { phase: m.phase }),
      ...(m.timedOut === undefined ? {} : { timedOut: m.timedOut }),
    })
  }

  /** 主线程服务 worker 的同步宿主调用：把结果写回响应 SAB 并唤醒对端。 */
  private async serveRpc(): Promise<void> {
    const reqSab = this.reqSab
    const respSab = this.respSab
    const reqView = this.reqView
    const reqBytes = this.reqBytes
    const respView = this.respView
    const respBytes = this.respBytes
    const respFlag = this.respFlag
    if (
      reqSab === null ||
      respSab === null ||
      reqView === null ||
      reqBytes === null ||
      respView === null ||
      respBytes === null ||
      respFlag === null
    ) {
      return
    }
    let out: string
    try {
      const len = reqView.getInt32(0, true)
      if (len < 0 || len + 4 > reqBytes.length) throw new Error(`js worker 请求帧长度越界（${len}）`)
      const [name, argsJson] = JSON.parse(this.decoder.decode(reqBytes.subarray(4, 4 + len))) as [string, string]
      const call = this.currentCall
      if (call === null) throw new Error('js worker 宿主调用没有服务方')
      const r = await call(name, argsJson)
      // 等待宿主调用期间 worker 已死 / 已关：不再往已释放的共享缓冲写回包。
      if (this.disposed || this.respView === null) return
      const raw = typeof r === 'string' ? r : JSON.stringify(r)
      out = JSON.stringify({ ok: true, raw })
    } catch (e) {
      // 畸形帧也必须回包：否则对端在 Atomics.wait 里挂到死线。
      out = JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })
    }
    let payload = this.encoder.encode(out)
    if (payload.length + 4 > respSab.byteLength) {
      payload = this.encoder.encode(JSON.stringify({ ok: false, error: `宿主响应超限（${payload.length} 字节）` }))
    }
    respView.setInt32(0, payload.length, true)
    respBytes.set(payload, 4)
    Atomics.store(respFlag, 0, 1)
    Atomics.notify(respFlag, 0)
  }

  private fail(error: Error): void {
    this.dead ??= error
    const pending = this.pending
    if (pending !== null) {
      clearTimeout(pending.timer)
      this.pending = null
      pending.reject(error)
    }
    this.activeJobId = null
    this.currentCall = null
    const worker = this.worker
    this.worker = null
    if (worker !== null) void worker.terminate().catch(() => undefined)
    this.releaseBuffers()
  }
}
