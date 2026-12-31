import type { SynthesisRequest, TtsChapterPlan, TtsPlanFragment } from '@dsh-novel/shared/wire.js'
import type { BranchMode, PlaybackBranch } from './output-contract.js'
import type { ListenPlatform, TtsPlayerState } from './listen-session-types.js'

/** 从当前阅读段找起播片：取第一个落在该段或之后的片；本章没有更后的片则回第一片。 */
export function fragmentIndexAtParagraph(fragments: readonly TtsPlanFragment[], paragraphIndex: number): number {
  const found = fragments.findIndex((fragment) => fragment.paragraphIndex >= paragraphIndex)
  return found >= 0 ? found : 0
}

/** 计划里可交给分片图的那一份：T0 计划（引擎只有单声或用户选了单声）没有可播放的分片，
 *  只用来恢复档位 / 模式读数；播放退回整段。 */
export function playableFragmentsOf(plan: TtsChapterPlan | null): readonly TtsPlanFragment[] | null {
  if (plan === null || plan.effectiveTier === 'T0' || plan.fragments.length === 0) return null
  return plan.fragments
}

export function sameUnits(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function clampIndex(value: number, max: number): number {
  if (max < 0) return 0
  const integer = Number.isFinite(value) ? Math.trunc(value) : 0
  return Math.min(Math.max(0, integer), max)
}

export function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

export function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error(String(reason))
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortErrorOf(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** 段文本的唯一读口：空章返回空串；非空章的越界索引只可能是状态机 bug，先按空段收口。 */
export function unitTextOf(units: readonly string[], index: number): string {
  return units[index] ?? ''
}

/** 当前模式那条分支的策略实现：唯一一次模式分流，会话与协作者都从这里取分支。 */
export function branchOf(platform: Pick<ListenPlatform, 'branches'>, mode: BranchMode): PlaybackBranch {
  return platform.branches.branch(mode)
}

/** 合成参数键：引擎 / 音色 / 语速同参的回执可复用。 */
export function paramsKeyOf(st: Pick<TtsPlayerState, 'engineId' | 'voice' | 'rate'>): string {
  return JSON.stringify([st.engineId, st.voice, st.rate])
}

/** 一段的合成请求：角色音色优先于旁白，角色音色与旁白不同时带 fallbackVoice。 */
export function synthesisRequestOf(st: TtsPlayerState, text: string, fragment?: TtsPlanFragment): SynthesisRequest {
  const voice = fragment?.voiceId ?? st.voice
  const fallbackVoice = fragment !== undefined && voice !== st.voice ? st.voice : null
  return {
    engineId: st.engineId,
    text,
    rate: st.rate,
    ...(voice === null ? {} : { voice }),
    ...(fragment?.instruction === undefined ? {} : { instruction: fragment.instruction }),
    ...(fallbackVoice === null ? {} : { fallbackVoice }),
    ...(fragment === undefined ? {} : { speakerId: fragment.speakerId }),
  }
}
