import type { TtsEngineTier, TtsSourceInfo } from '@dsh-novel/shared/wire.js'

/** 最近一次取回的引擎清单快照（面板取数时写入）：播放层判「该不该拉章计划」只读这一份。 */
let latestSources: readonly TtsSourceInfo[] | null = null

/** 引擎清单取了新的一份（或取失败置 null）：只更新判档快照，不触发重渲。 */
export function noteTtsSources(sources: readonly TtsSourceInfo[] | null): void {
  latestSources = sources
}

/** 清单里的档位；清单还没到手 / 没有这个源 / 画像缺席一律 null（= 无法证明是 T0）。 */
export function knownTierOf(engineId: string): TtsEngineTier | null {
  const tier = latestSources?.find((source) => source.id === engineId)?.profile?.tier
  return tier === 'T0' || tier === 'T1' || tier === 'T2' ? tier : null
}

/**
 * 演员表里「哪些朗读模式可选」的档位尺：取**引擎能力档**（`GET /tts/sources` 的 `profile.tier`），
 * 不取本章计划的有效档。
 *
 * 计划档位会被用户当前模式钳低（T2 引擎选「多声」后计划就是 T1，「单声」后就是 T0）；拿它当
 * 能力尺，降一档就再也点不回高档，而写模式的入口又只有这张表。清单还没到手时按最宽档放行——
 * 服务端仍会按真实能力钳位，点高超档只是被钳回，不会发出引擎做不到的请求。
 */
export function engineTierOf(sources: readonly TtsSourceInfo[] | null, engineId: string): TtsEngineTier {
  // 清单还没取回：不是「这个源未知」，而是「还不知道有哪些源」——先放行，别把可升档的入口锁死。
  if (sources === null) return 'T2'
  const source = sources.find((candidate) => candidate.id === engineId)
  // 清单已到手却没有这个源 / 源未带画像：按仓约定「未知 → T0」收紧，不替它承诺多声能力。
  // 越界串（`apiGet` 不校验运行值，例如 `T3`）同样按未知处理，绝不让它按最宽档放行。
  const tier = source?.profile?.tier
  return tier === 'T0' || tier === 'T1' || tier === 'T2' ? tier : 'T0'
}
