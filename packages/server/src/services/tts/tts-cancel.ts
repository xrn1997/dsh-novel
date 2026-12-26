import { TtsSynthesisError } from '../http/errors.js'
/**
 * 听书链的取消理由：**作废不是故障**，拒绝理由要原样交回调用方（`ADR-0082`）。
 *
 * `AbortSignal.reason` 是 `any`（规范允许任意值），而 Promise 的拒绝理由与本仓「原话借来看」
 * 都只认 `Error`：是 Error 就原样交回（调用方给的就是那个对象），不是也包成 `Error`——类型不泄、
 * 原话不丢。两支合成（HTTP 出站与宿主朗读服务）都从这一个出口取理由：三处各包一次的写法会让
 * 「取消时抛什么」长出第二个口径。
 */
export function abortReasonOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error(String(reason))
}

/** 每个异步边界重新读取取消位，始终以 Error 向调用方报告取消。 */
export function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReasonOf(signal)
}

/**
 * 语音服务支（`cordis:speechSynthesis` 与宿主 `cordis:textToSpeech`）一次合成的等待上限。
 * HTTP 支的耐心由 fetcher（`TTS_FETCH_TIMEOUT_MS`）收口；服务支没有出站请求，也就没有第二个人替它收口——
 * 服务方卡住时播放层会一直等。数上与出站缺省耐心对齐，但它是**服务支自己的常量**，不跟 `searchTimeoutMs` 走。导出给测试引。
 */
export const SERVICE_SYNTHESIS_TIMEOUT_MS = 15_000

/** 一次服务合成的守卫（由 `cordis:speechSynthesis` 与宿主 `cordis:textToSpeech` 共用）：
 *  调用方的取消位与本支死线**汇成一只信号**递给服务。只拒本地 Promise 等于「我们不等了」，
 *  而服务照样把整段念完并计费。拒绝理由：调用方取消 → 交回它的 `reason`；死线到点 → `TTS_UPSTREAM` 带毫秒数；
 *  服务自己的拒绝 → 是 Error 就借原话。 */
export async function guardSynthesis<T>(
  caller: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // 已取消的调用一个字节都不发：合成有副作用（上游计费），取消了还发等于说谎
  checkAborted(caller)
  const ctrl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortByCaller: (() => void) | undefined
  // 取消这条腿不依赖服务配合：认 signal 的服务自己终止上游；不认的也不能把我们吊到死线为止。
  const cancelled = new Promise<never>((_, reject) => {
    if (caller === undefined) return
    abortByCaller = (): void => {
      ctrl.abort(caller.reason)
      reject(abortReasonOf(caller))
    }
    caller.addEventListener('abort', abortByCaller, { once: true })
  })
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort()
      reject(new TtsSynthesisError('TTS_UPSTREAM', `朗读服务合成超时（${SERVICE_SYNTHESIS_TIMEOUT_MS}ms）`))
    }, SERVICE_SYNTHESIS_TIMEOUT_MS)
  })
  try {
    const work = run(ctrl.signal)
    // 死线或取消之后服务那一发仍可能迟到拒绝：这一份 promise 已经没人等了，给它一条静默的出路
    work.catch(() => undefined)
    return await Promise.race([work, cancelled, deadline])
  } catch (e) {
    checkAborted(caller)
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    // 三条腿都在 settle 时收干净：留下的监听器会让下一次取消拒绝一条已经没人等的 promise
    if (timer !== undefined) clearTimeout(timer)
    if (caller !== undefined && abortByCaller !== undefined) caller.removeEventListener('abort', abortByCaller)
  }
}

/** 配置在查缓存与合成间变化，按新身份重做计划。 */
export class SpeechConfigurationChanged extends Error {}
