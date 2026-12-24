import { describe, expect, it } from 'vitest'
import { BytesBranch } from '../../../packages/client/src/tts/playback-branches.js'
import type {
  BranchHost,
  BytesListenOutput,
  BytesSegment,
  OutputHandlers,
  PlaybackBranch,
} from '../../../packages/client/src/tts/output-contract.js'
import type { TtsDegradedReceipt } from '@dsh-novel/shared/wire.js'

/**
 * 单片降级的客户端半径（不变量 7）：BytesBranch 拿到带 `degraded` 的回执时照常起播，
 * 把黄标交给会话，不算一次失败——绝不递增连续失败计数。
 */

function output(): BytesListenOutput & { starts: BytesSegment[] } {
  const starts: BytesSegment[] = []
  return {
    starts,
    start(seg) {
      starts.push(seg)
    },
    pause() {
      /* 无介质 */
    },
    stop() {
      /* 无介质 */
    },
    release() {
      /* 无介质 */
    },
    setVolume() {
      /* 无介质 */
    },
    preload() {
      /* 无预载 */
    },
    dropPreload() {
      /* 无预载 */
    },
    holds() {
      return true
    },
    invalidate() {
      /* 无槽 */
    },
  }
}

function peer(): PlaybackBranch {
  return {
    pause: () => undefined,
    ready: () => true,
    start: () => 'started',
    resume: () => false,
    yieldForLoad: () => undefined,
    stop: () => undefined,
    release: () => undefined,
    setVolume: () => undefined,
    invalidate: () => undefined,
    preload: () => undefined,
    dropPreload: () => undefined,
    held: () => false,
    capabilities: {
      segmentProgress: true,
      prefetch: false,
      receiptResume: false,
      selfHeal: false,
      voiceTable: 'engine',
    },
  }
}

describe('BytesBranch：degraded 回执正常出声 + 黄标，不是失败', () => {
  it('回执带 degraded 时：先交黄标，再照常把键交给介质；不算失败', async () => {
    const bytes = output()
    const branch = new BytesBranch(bytes, () => peer())
    const degraded: TtsDegradedReceipt[] = []
    let failed = 0
    const handlers: OutputHandlers = {
      done: () => undefined,
      fail: () => {
        failed += 1
      },
      degraded: (d) => {
        degraded.push(d)
      },
    }
    const host: BranchHost = {
      receipt: async () => ({
        key: 'k1',
        playbackRate: 1,
        degraded: { reason: 'HTTP 400: invalid voice', fellBackToNarrator: true, usedVoice: 'narrator' },
      }),
      voice: () => ({ voice: 'character', rate: 1, volume: 0.6 }),
    }
    const outcome = await branch.start(
      { index: 0, text: '“别走。”', signal: new AbortController().signal },
      handlers,
      host,
    )
    expect(outcome).toBe('started')
    expect(degraded).toEqual([{ reason: 'HTTP 400: invalid voice', fellBackToNarrator: true, usedVoice: 'narrator' }])
    expect(bytes.starts, '降级不是失败，字节仍交给介质').toEqual([
      { key: 'k1', volume: 0.6, playbackRate: 1, resume: false },
    ])
    expect(failed, '降级绝不计入段失败').toBe(0)
  })

  it('回执没有 degraded：不凭空发黄标（正常路径不受影响）', async () => {
    const bytes = output()
    const branch = new BytesBranch(bytes, () => peer())
    let degradedCount = 0
    const outcome = await branch.start(
      { index: 0, text: '普通一段', signal: new AbortController().signal },
      {
        done: () => undefined,
        fail: () => undefined,
        degraded: () => {
          degradedCount += 1
        },
      },
      { receipt: async () => ({ key: 'k2', playbackRate: 1 }), voice: () => ({ voice: null, rate: 1, volume: 1 }) },
    )
    expect(outcome).toBe('started')
    expect(degradedCount).toBe(0)
    expect(bytes.starts).toHaveLength(1)
  })
})

describe('BytesBranch × 分片图：音量与释放归分支统一收口', () => {
  it('setVolume 同时落到逐段介质与分片图；release 只 dispose 一次', () => {
    const bytes = output()
    let bytesVolume = -1
    bytes.setVolume = (volume) => {
      bytesVolume = volume
    }
    const fragmentVolumes: number[] = []
    let disposes = 0
    const branch = new BytesBranch(bytes, () => peer(), {
      play: () => undefined,
      pause: () => false,
      resume: () => undefined,
      stop: () => undefined,
      dispose: () => {
        disposes += 1
      },
      setVolume: (volume) => {
        fragmentVolumes.push(volume)
      },
      setPlaybackRate: () => undefined,
    })
    branch.setVolume(0.7)
    expect(bytesVolume).toBe(0.7)
    expect(fragmentVolumes).toEqual([0.7])
    branch.release()
    expect(disposes).toBe(1)
  })
})
