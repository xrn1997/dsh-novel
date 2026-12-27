/**
 * 沙箱执行通道与结果/错误映射：worker 一次性路径与按源操作复用路径共用同一套
 * 「结果 → EngineValue」与「失败 → JsSandboxError 前缀 / 超时判据」，避免两条通道各养一份。
 * 主线程内联执行器仍住 `js-sandbox.ts`（它持 TIMEOUT 哨兵与 vm），这里只放两条通道共读的判据。
 */
import { JsSandboxError } from './errors.js'
import { messageOf, textOf } from './js-utils.js'
import type { EngineValue, Facet, SegmentLoc } from './types.js'
import { RuntimeTimeoutError } from './source-runtime.js'
import type { SourceRuntimeFrame } from './source-runtime.js'
import { SYNC_AJAX_SENTINEL } from './js-protocol.js'
import { RuntimeWorker } from './worker-session.js'
import type { RuntimeJob, RuntimeResult } from './worker-session.js'
/* 结果类型只借 shape：定义仍住公开面 `js-sandbox.ts`（`import type` 不构成值环）。 */
import type { JsOutcome } from './js-sandbox.js'

interface WorkerRunArgs {
  bootstrap: string
  init: string
  code: string
  /** 函数体形态文本（wrappedFormOf 的产物）：主线程一次构造，worker 不在字符串里再拼一份 */
  wrapped: string
  jsLib: string
  timeout: number
  memoryMb?: number
  scriptForm: boolean
  urlHook: boolean
  call: (name: string, argsJson: string) => string | Promise<string>
  logs: string[]
  loc: SegmentLoc
  facet: Facet
}

/** worker 结果 → 沙箱错误分类的**唯一映射**：一次性路径与按源操作复用路径共用，避免两套前缀/超时判据。 */
function outcomeOfWorker(result: RuntimeResult, a: WorkerRunArgs): JsOutcome {
  if (result.ok) return { value: toEngineValue(result.ret), logs: a.logs }
  // 超时：优先共享体打的 timedOut 标（bootstrap/jsLib/compile 三段同步超时），无标再按
  // message 正则兜底（超时 code 留在对端 realm，只有 message 过得来）。两路必须报同一种错。
  if (result.timedOut === true || /Script execution timed out/i.test(result.message ?? '')) {
    throw jsTimeoutErr(a.timeout, a.code, a.loc, a.facet)
  }
  // 前缀按共享体的 phase 标从同一张表选——无标（异步完成值抛错）落「脚本执行抛错」。
  throw jsErr({ message: result.message, stack: result.stack }, a.code, a.loc, a.facet, prefixOfPhase(result.phase))
}

/** 传输层失败（worker 崩溃/超时/已关闭）→ 与原一次性路径同一种 `JsSandboxError`。 */
function workerError(e: unknown, a: WorkerRunArgs): Error {
  if (e instanceof RuntimeTimeoutError) return jsTimeoutErr(a.timeout, a.code, a.loc, a.facet)
  if (e instanceof JsSandboxError) return e
  return jsErr(e, a.code, a.loc, a.facet, prefixOfPhase(undefined))
}

function jobOf(a: WorkerRunArgs): Omit<RuntimeJob, 'rpcDeadlineMs'> {
  return {
    bootstrap: a.bootstrap,
    init: a.init,
    code: a.code,
    wrapped: a.wrapped,
    jsLib: a.jsLib,
    timeout: a.timeout,
    scriptForm: a.scriptForm,
    urlHook: a.urlHook,
  }
}

/** 按源操作复用：同一个 worker 连续执行本次操作里的多段脚本（每次新 vm context）。 */
export async function evalJsInRuntime(runtime: SourceRuntimeFrame, a: WorkerRunArgs): Promise<JsOutcome> {
  try {
    return outcomeOfWorker(await runtime.run(jobOf(a), a.call), a)
  } catch (e) {
    throw workerError(e, a)
  }
}

/** 一次性路径（帧外单测 / 工具直调 / `resultHost` 的活宿主对象 / 重入兜底）。 */
const DEFAULT_WORKER_MEMORY_MB = 256

export async function evalJsInWorker(a: WorkerRunArgs): Promise<JsOutcome> {
  const memoryMb = a.memoryMb ?? DEFAULT_WORKER_MEMORY_MB
  const worker = new RuntimeWorker({ resourceLimits: { maxOldGenerationSizeMb: memoryMb } })
  try {
    return outcomeOfWorker(await worker.run(jobOf(a), a.call), a)
  } catch (e) {
    throw workerError(e, a)
  } finally {
    worker.dispose()
  }
}

export function toEngineValue(ret: unknown): EngineValue {
  if (ret === null || ret === undefined || ret === '') return { kind: 'miss', detail: 'js 返回空' }
  // 元素包装对象（String 对象——脚本 `return result` 形态）按原文产出，不走 JSON.stringify 加引号
  if (Object.prototype.toString.call(ret) === '[object String]') {
    const s = textOf(ret)
    return s === '' ? { kind: 'miss', detail: 'js 返回空' } : { kind: 'value', text: s }
  }
  if (Array.isArray(ret)) return { kind: 'list', items: ret.map(serializeJsElement) }
  if (typeof ret === 'object') return { kind: 'value', text: JSON.stringify(ret) }
  return { kind: 'value', text: textOf(ret) }
}

/** js 数组产物的元素字符串化：字符串原样；带 html 字段的元素取 inner html；其余对象
 *  JSON.stringify（与 jsonpath 元素口径一致，后继 `$.x` 规则能对条目 JSON 求值） */
function serializeJsElement(x: unknown): string {
  if (typeof x === 'string') return x
  if (Object.prototype.toString.call(x) === '[object String]') return textOf(x)
  if (x !== null && typeof x === 'object') {
    const html = (x as { html?: unknown }).html
    if (typeof html === 'string') return html
    return JSON.stringify(x)
  }
  return textOf(x)
}

export function jsErr(e: unknown, code: string, loc: SegmentLoc, facet: Facet, prefix: string): JsSandboxError {
  const msg = messageOf(e)
  const frame = e !== null && typeof e === 'object' ? (e as { stack?: unknown }).stack : undefined
  const line = parseLineFromStack(typeof frame === 'string' ? frame : '')
  // 行号缺席就整键不建（errors.ts 按「有没有这个键」决定消息里带不带「第 N 行」；`line ?` 对 undefined
  // 与缺席同判）
  return new JsSandboxError(`${prefix}：${msg}`, {
    ...loc,
    facet,
    script: code,
    ...(line === undefined ? {} : { line }),
  })
}

/** 共享体错误标 → 错误前缀（两处共读一份）。只有「脚本超时」进 `tests/content-audit-classify.ts` 的
 *  `CODE_ANCHORS`。 */
export function prefixOfPhase(phase: string | undefined): string {
  if (phase === 'bootstrap') return '沙箱初始化失败'
  if (phase === 'jsLib') return 'jsLib 执行失败'
  if (phase === 'compile') return '脚本编译/同步执行失败'
  return '脚本执行抛错'
}

export function jsTimeoutErr(timeout: number, code: string, loc: SegmentLoc, facet: Facet): JsSandboxError {
  return new JsSandboxError(`脚本超时（>${timeout}ms）`, { ...loc, facet, script: code })
}

export function isVmTimeout(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | undefined)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
}

/** 主线程那臂的哨兵值住 js-protocol（抛它的那几段由 `asyncBridgeSource` 生成），这里只认它。内层 catch
 *  会把它包成 JsSandboxError，但 jsErr 是 `${prefix}：${msg}` 拼接、原文仍在 message 里，故按子串判定。 */
export function needsSyncBridge(e: unknown, token?: string): boolean {
  const message = e !== null && typeof e === 'object' ? (e as { message?: unknown }).message : undefined
  const expected = token === undefined ? SYNC_AJAX_SENTINEL : `${SYNC_AJAX_SENTINEL}:${token}`
  return textOf(message ?? '').includes(expected)
}

function parseLineFromStack(stack: string): number | undefined {
  // wrapper 首行偏移 1：从 <anonymous>:N:M 提取 N
  const withCol = stack.match(/<anonymous>:(\d+):\d+/)
  if (withCol) return Math.max(1, Number(withCol[1]) - 1)
  const noCol = stack.match(/<anonymous>:(\d+)\b/)
  if (noCol) return Math.max(1, Number(noCol[1]) - 1)
  // 无行号信息 → undefined。不要兜底成 1：那会**谎报「第 1 行」**（errors 侧 `loc.line ?` 据此省略）。
  return undefined
}
