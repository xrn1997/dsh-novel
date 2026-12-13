import type { ListenState } from '@dsh-novel/shared/wire.js'
import type { TtsDefaults } from './tts-defaults.js'

/** 起播参数的显式入参：与 `ListenStartOptions` 的四个播放参数同形（都可缺）。 */
export interface ListenPrefsInput {
  engineId?: string | undefined
  voice?: string | null | undefined
  rate?: number | undefined
  volume?: number | undefined
}

export interface ResolvedListenPrefs {
  engineId: string
  voice: string | null
  rate: number
  volume: number
}

/**
 * 起播参数解析链的**唯一实现**：`显式入参 > 本书 listen 存档 > 生效缺省`，逐格独立。
 *
 * 播放层（`listen-session` 的 start）与摸鱼待机卡（`MoyuStage` 的草稿读数）必须同源：两处各写一份，
 * 屏上写的参数与点下起播真正用的参数就会分叉——那不是显示 bug，是「看到的不是会发生的」。
 *
 * 音色另有一条夹带规则：id 只对存它的那个引擎有效。显式给了 voice 恒胜；否则只在
 * 「没显式换引擎，或显式引擎与存档引擎同一个」时带出存档音色——换到别的引擎后旧 id 可能指向
 * 另一个音色甚至不存在，带过去就是静默错声。
 */
export function resolveListenPrefs(
  input: ListenPrefsInput,
  stored: Pick<ListenState, 'engineId' | 'voice' | 'rate' | 'volume'> | null,
  defaults: Pick<TtsDefaults, 'engineId' | 'rate' | 'volume'>,
): ResolvedListenPrefs {
  const engineId = input.engineId ?? stored?.engineId ?? defaults.engineId
  const voice =
    input.voice !== undefined
      ? input.voice
      : stored !== null && (input.engineId === undefined || input.engineId === stored.engineId)
        ? (stored.voice ?? null)
        : null
  const rate = input.rate ?? stored?.rate ?? defaults.rate
  const volume = input.volume ?? stored?.volume ?? defaults.volume
  return { engineId, voice, rate, volume }
}
