import type { ProbeErrorCode } from '../../shared/wire.js'
import { classify } from '../http/errors.js'
import type { ErrorCategory } from '../http/errors.js'

/**
 * 书源失败回执的**唯一投影**：`unknown` → 错误码 + 完整 message。搜索面、发现面与探针共用这一份；
 * 数据层不截消息（段级定位与脚本堆栈是诊断信息），显示层需要一行时用 `shared/message.ts` 的 `firstLineOf`
 * 自己截。码表放在本 module 而不是搜索面：消费它的三个面里有两个不认识搜索。
 */

/** 类目 → ProbeErrorCode 的表在此一处。引擎三类与抓取两类用类名；缺规则用 'RuleMissing'；其余 → 'Error' 兜底（出现即分类漏了）。
 *  码 → 归因（rule / network）的投影**不在这里**：单一出处是 wire 的 `PROBE_ERROR_KINDS`，状态分档只读那一份——
 *  本表管「哪个类目给哪个码」，那张表管「哪个码算哪档失败」，两段拼接成完整归因，没有第二份 verdict→status。 */
const PROBE_CODE_OF: Record<ErrorCategory, ProbeErrorCode | ''> = {
  'rule-eval': '',                    // e.name（UnsupportedRuleError/RuleEvalError/JsSandboxError）
  'rule-missing': 'RuleMissing',
  fetch: '',                          // e.name（FetchError/DecodeError）
  'not-found': 'Error',               // 搜索面不会抛缺席错——出现即意外，兜底如实
  'bad-request': 'Error',             // 值域错是写口的事（搜索面只读）——出现即意外，兜底如实
  'local-import': 'Error',            // 以下类目只属于本地书面/任务面/听书面，搜索面不见——兜底如实
  'local-too-large': 'Error',
  unavailable: 'Error',
  'job-running': 'Error',
  'tts-engine-missing': 'Error',
  'tts-engine-unavailable': 'Error',
  'tts-upstream': 'Error',
  'tts-bad-response': 'Error',
  other: 'Error',
}

export function searchErrorCodeOf(e: unknown): ProbeErrorCode {
  const code = PROBE_CODE_OF[classify(e)]
  return (code === '' ? (e instanceof Error ? e.name : 'Error') : code) as ProbeErrorCode
}

/** 回执里的 message：保留全文（含换行与段级定位），不在数据层截断。 */
export function failureMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 一次失败的回执形状：`SearchGroup.error` / `ProbeResult.error` 共用。不导出：
 *  `failureReceiptOf` 是唯一的投影出口，消费方拿返回值就够，形状由它带着走。 */
interface FailureReceipt {
  code: ProbeErrorCode
  message: string
}

export function failureReceiptOf(e: unknown): FailureReceipt {
  return { code: searchErrorCodeOf(e), message: failureMessageOf(e) }
}
