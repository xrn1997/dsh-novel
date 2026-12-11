import { describe, expect, it } from 'vitest'
import { engineTierOf } from '../../../packages/client/src/tts/cast-tier.js'
import type { TtsSourceInfo, TtsSourceProfile } from '@dsh-novel/shared/wire.js'

/**
 * 演员表模式档位取**引擎能力档**：T2 引擎把模式降到 multi / single 后计划有效档会变成 T1 / T0，
 * 不能拿它当能力尺；清单没到手时先放行（服务端仍会钳位）。
 */

function profileOf(tier: TtsSourceProfile['tier']): TtsSourceProfile {
  return {
    tier,
    voiceCountSameLang: tier === 'T0' ? 0 : 2,
    instructionKind: tier === 'T2' ? 'free' : 'none',
    hasAudioTags: false,
    hasServerRate: false,
    hasVoiceDesign: false,
    profileFingerprint: `fp-${tier}`,
  }
}

function sourceOf(tier?: TtsSourceProfile['tier']): TtsSourceInfo {
  return { id: 'http:1', kind: 'http', ...(tier === undefined ? {} : { profile: profileOf(tier) }) }
}

describe('engineTierOf：模式档位取引擎能力，不取计划有效档', () => {
  it('T2 引擎：即便本章计划被用户模式钳成 T1 / T0，抽屉仍拿 T2', () => {
    expect(engineTierOf([sourceOf('T2')], 'http:1')).toBe('T2')
  })

  it('T1 / T0 引擎按画像收紧', () => {
    expect(engineTierOf([sourceOf('T1')], 'http:1')).toBe('T1')
    expect(engineTierOf([sourceOf('T0')], 'http:1')).toBe('T0')
  })

  it('清单还没取回：先放行（服务端会按真实档位钳位），不锁死升档入口', () => {
    expect(engineTierOf(null, 'http:1')).toBe('T2')
  })

  it('清单在但没有这个源 / 源没带画像：按仓约定未知 → T0', () => {
    expect(engineTierOf([], 'http:1')).toBe('T0')
    expect(engineTierOf([{ id: 'http:1', kind: 'http' }], 'http:1')).toBe('T0')
  })

  it('越界档位串（apiGet 不校验运行值）按未知 → T0，不按最宽档放行', () => {
    const rogue = {
      id: 'http:1',
      kind: 'http',
      profile: { ...profileOf('T2'), tier: 'T3' },
    } as unknown as TtsSourceInfo
    expect(engineTierOf([rogue], 'http:1')).toBe('T0')
  })
})
