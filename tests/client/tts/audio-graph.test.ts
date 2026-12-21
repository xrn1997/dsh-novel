import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { ttsAudioUrl } from '@dsh-novel/shared/wire.js'
import { AudioGraphOutput, AudioGraphPlayer, replacePendingTail } from '../../../packages/client/src/tts/audio-graph.js'
import { AUDIO_DECODE_TIMEOUT_MS, AUDIO_LOAD_TIMEOUT_MS } from '../../../packages/client/src/tts/audio-graph.js'
import type {
  AudioBufferLike,
  AudioContextLike,
  AudioGraphDeps,
  AudioGraphHandlers,
  GraphAudioElement,
  FragmentSchedule,
} from '../../../packages/client/src/tts/audio-graph.js'
import type { FragmentPlaybackHandlers, FragmentSynthesizer } from '../../../packages/client/src/tts/output-contract.js'
import type { SynthesisReceipt, TtsPlanFragment } from '@dsh-novel/shared/wire.js'

/**
 * WebAudio 音频图：片间精确排期、单段解码失败原地降级 `<audio>`、内存暂停续播与代际防叠音。
 * 上下文/时钟/取字节全部注入，测试不碰真 AudioContext，也不出网。
 */

class FakeParam {
  value = 1
}

class FakeGain {
  readonly gain = new FakeParam()
  readonly connected: FakeGain[] = []
  connect(dest: FakeGain): void {
    this.connected.push(dest)
  }
}

class FakeSource {
  buffer: AudioBufferLike | null = null
  readonly playbackRate = new FakeParam()
  onended: (() => void) | null = null
  readonly starts: Array<{ when: number | undefined; offset: number | undefined }> = []
  stopped = false
  connect(): void {
    /* 目标不影响本用例判据 */
  }
  start(when?: number, offset?: number): void {
    this.starts.push({ when, offset })
  }
  stop(): void {
    this.stopped = true
  }
}

class FakeAudioElement implements GraphAudioElement {
  src = ''
  volume = 1
  playbackRate = 1
  currentTime = 0
  duration = 0
  paused = true
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  readonly played: string[] = []
  play(): void {
    this.paused = false
    this.played.push(this.src)
  }
  pause(): void {
    this.paused = true
  }
  removeAttribute(): void {
    this.src = ''
  }
  load(): void {
    /* 无需真实加载 */
  }
}

class FakeContext implements AudioContextLike {
  currentTime = 10
  state = 'running'
  readonly destination = new FakeGain()
  readonly sources: FakeSource[] = []
  readonly gains: FakeGain[] = []
  readonly decoder = new TextDecoder()
  durationOf: (key: string) => number = () => 2
  failKey: string | null = null
  resumes = 0

  async resume(): Promise<void> {
    this.resumes += 1
    this.state = 'running'
  }

  createGain(): FakeGain {
    const gain = new FakeGain()
    this.gains.push(gain)
    return gain
  }

  createBufferSource(): FakeSource {
    const source = new FakeSource()
    this.sources.push(source)
    return source
  }

  async decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    const key = this.decoder.decode(data)
    if (key === this.failKey) throw new Error(`decode failed: ${key}`)
    return { duration: this.durationOf(key) }
  }

  async close(): Promise<void> {
    this.state = 'closed'
  }
}

class FakeClock {
  now = 0
  private timers: Array<{ at: number; cb: () => void; cancelled: boolean }> = []

  after = (ms: number, cb: () => void): (() => void) => {
    const entry = { at: this.now + ms, cb, cancelled: false }
    this.timers.push(entry)
    return () => {
      entry.cancelled = true
    }
  }

  advance(ms: number): void {
    this.now += ms
    for (;;) {
      const due = this.timers.filter((timer) => !timer.cancelled && timer.at <= this.now).sort((a, b) => a.at - b.at)[0]
      if (due === undefined) break
      this.timers = this.timers.filter((timer) => timer !== due)
      due.cb()
    }
  }
}

function schedule(patch: Partial<FragmentSchedule> = {}): FragmentSchedule {
  return {
    key: 'k1',
    fragmentIndex: 0,
    paragraphIndex: 0,
    pauseBeforeMs: 0,
    pauseAfterMs: 0,
    ...patch,
  }
}

function graphOf(clock: FakeClock): {
  graph: AudioGraphOutput
  context: FakeContext
  elements: FakeAudioElement[]
  events: string[]
} {
  const context = new FakeContext()
  const elements: FakeAudioElement[] = []
  const events: string[] = []
  const handlers: AudioGraphHandlers = {
    onFragmentActive: (fragmentIndex, paragraphIndex) => {
      events.push(`active:${fragmentIndex}:${paragraphIndex}`)
    },
    onProgress: (position, duration) => {
      events.push(`progress:${position}:${duration}`)
    },
    onEnded: () => {
      events.push('ended')
    },
    onError: (fragmentIndex) => {
      events.push(`error:${fragmentIndex}`)
    },
  }
  const graph = new AudioGraphOutput(
    {
      context: () => context,
      loadAudio: async (key) => new TextEncoder().encode(key).buffer,
      createAudioElement: () => {
        const element = new FakeAudioElement()
        elements.push(element)
        return element
      },
      after: clock.after,
    },
    handlers,
  )
  return { graph, context, elements, events }
}

describe('AudioGraphOutput：无缝排期', () => {
  it('两片连续排期：片 2 startTime === 片 1 结束 + 两片静音间隙', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 2
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0, paragraphIndex: 0, pauseAfterMs: 100 }))
    await graph.scheduleFragment(
      schedule({
        key: 'k2',
        fragmentIndex: 1,
        paragraphIndex: 1,
        pauseBeforeMs: 200,
        pauseAfterMs: 0,
      }),
    )
    const first = context.sources[0]
    const second = context.sources[1]
    expect(first?.starts[0]).toEqual({ when: 10, offset: 0 })
    expect(second?.starts[0]?.when).toBeCloseTo(12.3) // 10 + 2 + (0.1 + 0.2)
    expect(second?.starts[0]?.offset).toBe(0)
  })

  it('主音量与播放倍率落到活节点与后续排期', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    graph.setVolume(0.35)
    graph.setPlaybackRate(1.5)
    await graph.scheduleFragment(schedule({ key: 'k1' }))
    expect(context.gains[0]?.gain.value).toBe(0.35)
    expect(context.sources[0]?.playbackRate.value).toBe(1.5)
    // 倍率影响片长：2s 的字节在 1.5x 下占 1.333s，下一片从 10 + 2/1.5 起
    await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1, paragraphIndex: 1 }))
    expect(context.sources[1]?.starts[0]?.when).toBeCloseTo(10 + 2 / 1.5)
  })
})

describe('AudioGraphOutput：播放中改倍率重排', () => {
  it('连续调速按每段实际倍率累计播放位置，并据此重排下一片', async () => {
    const { graph, context } = graphOf(new FakeClock())
    context.durationOf = () => 10
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0, playbackRate: 2 }))
    await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1 }))
    context.currentTime = 11
    graph.setPlaybackRate(0.5)
    expect(context.sources.at(-1)?.starts[0]?.when).toBeCloseTo(19)
    context.currentTime = 13
    graph.setPlaybackRate(1.5)
    expect(context.sources.at(-1)?.starts[0]?.when).toBeCloseTo(15)
    context.currentTime = 14
    expect(graph.pause()).toEqual({ fragmentIndex: 0, offsetSec: 7 })
  })

  it('调慢：未起播片按当前片的新结束时刻重建，不与变长的当前片叠音', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 2
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0 }))
    await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1, paragraphIndex: 1 }))
    expect(context.sources[1]?.starts[0]?.when).toBeCloseTo(12)

    context.currentTime = 11 // 当前片已播 1s
    graph.setPlaybackRate(0.5)
    expect(context.sources[0]?.playbackRate.value).toBe(0.5)
    expect(context.sources[1]?.stopped, '旧时刻的排期被撤掉').toBe(true)
    const rebuilt = context.sources[2]
    // 剩 1s 媒材在新倍率下占 2s → 当前片 13 结束，第二片从 13 起
    expect(rebuilt?.starts[0]).toEqual({ when: 13, offset: 0 })
    expect(rebuilt?.playbackRate.value).toBe(0.5)
  })

  it('调快：未起播片的起播时刻按新倍率收紧，不留静音缝', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 2
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0 }))
    await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1, paragraphIndex: 1 }))

    context.currentTime = 11
    graph.setPlaybackRate(2)
    const rebuilt = context.sources[2]
    // 剩 1s 媒材在 2x 下占 0.5s → 11.5 结束，第二片紧接
    expect(rebuilt?.starts[0]?.when).toBeCloseTo(11.5)
    expect(rebuilt?.playbackRate.value).toBe(2)
  })

  it('解码缓冲被 LRU 挤掉的未起播片：用节点自带的 buffer 按新游标重建，不丢片也不叠音', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 2
    // 34 枚让最早几片的解码缓冲被 32 枚 LRU 淘汰：k0 是正在响的 keeper，k1 未起播且不在 decoded
    for (let i = 0; i < 34; i += 1) {
      await graph.scheduleFragment(schedule({ key: `k${i}`, fragmentIndex: i, paragraphIndex: i }))
    }
    const lost = context.sources[1]
    expect(lost?.stopped).toBe(false)

    graph.setPlaybackRate(0.5)
    expect(lost?.stopped, '旧节点被停掉，按新游标重建').toBe(true)
    // keeper 在 10s 起播、剩 2s，新倍率 0.5 → 14s 结束；重建片从 14s 起，不叠在 keeper 的新尾巴上
    const rebuilt = context.sources[34]
    expect(rebuilt?.playbackRate.value).toBe(0.5)
    expect(rebuilt?.starts[0]?.when).toBeCloseTo(14)
    // 后续 33 片也都重建了，说明没有哪一片被静默丢掉
    expect(context.sources.length).toBe(34 + 33)
  })
})

describe('AudioGraphOutput：悬挂请求与超时', () => {
  it('stop 中止在途取字节并清零悬挂计数：旧请求永挂也不挡新 run 的章末推进', async () => {
    vi.useFakeTimers()
    try {
      const clock = new FakeClock()
      const context = new FakeContext()
      const events: string[] = []
      let signal: AbortSignal | undefined
      const graph = new AudioGraphOutput(
        {
          context: () => context,
          loadAudio: (key, s) => {
            if (key === 'hang') {
              signal = s
              // 永不落地：模拟无超时、也不理会 abort 的黑洞请求
              return new Promise<ArrayBuffer>(() => {
                /* noop */
              })
            }
            return Promise.resolve(new TextEncoder().encode(key).buffer)
          },
          after: clock.after,
        },
        { onEnded: () => events.push('ended') },
      )

      const pending = graph.scheduleFragment(schedule({ key: 'hang', fragmentIndex: 0 }))
      graph.stop()
      expect(signal?.aborted).toBe(true)

      await expect(
        graph.scheduleFragment(
          schedule({
            key: 'ok',
            fragmentIndex: 1,
            paragraphIndex: 1,
          }),
        ),
      ).resolves.toBe(true)
      context.sources[0]?.onended?.()
      expect(events, '悬挂计数已归零，章末仍能推进').toContain('ended')

      // 让旧请求的超时计时器烧掉，不把 15s 真等待带出测试
      await vi.advanceTimersByTimeAsync(AUDIO_LOAD_TIMEOUT_MS + 1)
      await expect(pending).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('pause 中止在途取字节：暂停前的悬挂 loadAudio 不再堵住排期链', async () => {
    const clock = new FakeClock()
    const context = new FakeContext()
    let signal: AbortSignal | undefined
    const graph = new AudioGraphOutput(
      {
        context: () => context,
        loadAudio: (key, s) => {
          if (key !== 'hang') return Promise.resolve(new TextEncoder().encode(key).buffer)
          signal = s
          return new Promise<ArrayBuffer>((_resolve, reject) => {
            s?.addEventListener('abort', () => {
              reject(new Error('aborted'))
            })
          })
        },
        after: clock.after,
      },
      {},
    )
    const pending = graph.scheduleFragment(schedule({ key: 'hang', fragmentIndex: 0 }))
    graph.pause()
    expect(signal?.aborted, 'pause 中止在途取字节').toBe(true)
    await expect(pending).resolves.toBe(false)
    await expect(graph.scheduleFragment(schedule({ key: 'ok', fragmentIndex: 1, paragraphIndex: 1 }))).resolves.toBe(
      true,
    )
  })

  it('分片播完即释放解码缓冲：同一 key 再次排期重新解码', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    const decodeSpy = vi.spyOn(context, 'decodeAudioData')
    await graph.scheduleFragment(schedule({ key: 'once' }))
    expect(decodeSpy).toHaveBeenCalledTimes(1)
    context.sources[0]?.onended?.()
    await graph.scheduleFragment(schedule({ key: 'once', fragmentIndex: 1, paragraphIndex: 1 }))
    expect(decodeSpy).toHaveBeenCalledTimes(2)
  })

  it('解码中 pause 后迟到的旧解码不占悬挂计数：续播后章末仍能推进', async () => {
    const clock = new FakeClock()
    const context = new FakeContext()
    const events: string[] = []
    let release: ((buffer: AudioBufferLike) => void) | undefined
    context.decodeAudioData = () =>
      new Promise<AudioBufferLike>((resolve) => {
        release = resolve
      })
    const graph = new AudioGraphOutput(
      {
        context: () => context,
        loadAudio: async (key) => new TextEncoder().encode(key).buffer,
        after: clock.after,
      },
      { onEnded: () => events.push('ended') },
    )

    const pending = graph.scheduleFragment(schedule({ key: 'slow', fragmentIndex: 0 }))
    await vi.waitFor(() => expect(release).toBeDefined())
    graph.pause()
    release?.({ duration: 1 })
    await expect(pending).resolves.toBe(false)

    context.decodeAudioData = async () => ({ duration: 1 })
    await expect(
      graph.scheduleFragment(
        schedule({
          key: 'next',
          fragmentIndex: 1,
          paragraphIndex: 1,
        }),
      ),
    ).resolves.toBe(true)
    context.sources.at(-1)?.onended?.()
    expect(events, '旧代解码迟到后悬挂计数已归零').toContain('ended')
  })

  it('解码悬挂到超时：该片交兜底 <audio>，不把整章排期链卡死', async () => {
    vi.useFakeTimers()
    try {
      const clock = new FakeClock()
      const context = new FakeContext()
      context.decodeAudioData = () =>
        new Promise<AudioBufferLike>(() => {
          /* 永不落地 */
        })
      const elements: FakeAudioElement[] = []
      const graph = new AudioGraphOutput({
        context: () => context,
        loadAudio: async () => new ArrayBuffer(8),
        createAudioElement: () => {
          const element = new FakeAudioElement()
          elements.push(element)
          return element
        },
        after: clock.after,
      })

      const pending = graph.scheduleFragment(schedule({ key: 'k1' }))
      await vi.advanceTimersByTimeAsync(AUDIO_DECODE_TIMEOUT_MS + 1)
      await expect(pending).resolves.toBe(true)
      expect(elements, '超时后按解码失败处理').toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('AudioGraphOutput：单段解码失败原地降级 <audio>', () => {
  it('片 2 解码失败 → 该片交 HTMLAudioElement；片 3 仍走 WebAudio（不炸整章）', async () => {
    const clock = new FakeClock()
    const { graph, context, elements } = graphOf(clock)
    context.failKey = 'bad'
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0 }))
    await graph.scheduleFragment(schedule({ key: 'bad', fragmentIndex: 1, paragraphIndex: 1 }))
    await graph.scheduleFragment(schedule({ key: 'k3', fragmentIndex: 2, paragraphIndex: 2 }))
    expect(
      context.sources.map((source) => source.starts.length),
      '片 1 与片 3 走 WebAudio',
    ).toEqual([1, 1])
    expect(elements).toHaveLength(1)
    expect(elements[0]?.src).toBe(ttsAudioUrl('bad'))
    // 兜底片有自己的起播时刻（片 1 结束后），到点才真的开口，不在预取期与前一片叠音。
    expect(elements[0]?.played, '还没到它的时刻').toEqual([])
    clock.advance(2_500)
    expect(elements[0]?.played).toEqual([ttsAudioUrl('bad')])
  })
})

describe('AudioGraphOutput：内存暂停续播与代际防叠音', () => {
  it('pause 记 (fragmentIndex, offsetSec)，resume 从精确偏移重新起播', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 4
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 3, paragraphIndex: 2 }))
    context.currentTime = 12 // 片长 4s，播了 2s
    expect(graph.pause()).toEqual({ fragmentIndex: 3, offsetSec: 2 })
    expect(context.sources[0]?.stopped).toBe(true)

    context.currentTime = 20
    await expect(graph.resume()).resolves.toBe(true)
    expect(context.sources[1]?.starts[0]).toEqual({ when: 20, offset: 2 })
  })

  it('dispose 停掉已排期节点并关闭上下文，不把定时器与音频源留在后台', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    await graph.scheduleFragment(schedule({ key: 'k1' }))
    graph.dispose()
    expect(context.sources[0]?.stopped).toBe(true)
    expect(graph.scheduledCount).toBe(0)
    expect(context.state).toBe('closed')
  })

  it('两片之间的空档暂停：记下一枚已排期片的游标，续播不重念上一句', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.durationOf = () => 2
    await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0, pauseAfterMs: 1_000 }))
    await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1, paragraphIndex: 1 }))
    context.sources[0]?.onended?.() // 片 1 已播完（真浏览器里的 ended 事件）
    context.currentTime = 12.5 // 空档里：片 2 要到 13 才开口
    expect(graph.pause()).toEqual({ fragmentIndex: 1, offsetSec: 0 })
  })

  it('stop 递增代际：迟到的解码结果被丢弃，不再起播', async () => {
    const clock = new FakeClock()
    const { graph, context, events } = graphOf(clock)
    const gate: { release: ((data: ArrayBuffer) => void) | null } = { release: null }
    // 用一只可挂起的上下文替换解码：排期在途时 stop，之后才放行
    const original = context.decodeAudioData.bind(context)
    context.decodeAudioData = () =>
      new Promise<AudioBufferLike>((resolve, reject) => {
        gate.release = (next) => {
          void original(next).then(resolve, reject)
        }
      })
    const pending = graph.scheduleFragment(schedule({ key: 'late', fragmentIndex: 0 }))
    await vi.waitFor(() => {
      expect(gate.release).not.toBeNull()
    })
    graph.stop()
    const release = gate.release
    if (release === null) throw new Error('解码闸未就绪')
    release(new TextEncoder().encode('late').buffer)
    await pending
    expect(context.sources, '代际作废后不再创建源').toHaveLength(0)
    expect(
      events.some((event) => event.startsWith('active:')),
      '迟到的现场不宣称已排期',
    ).toBe(false)
  })
})

describe('导演渐进修补：只换未发起合成的尾部', () => {
  function fragment(index: number, text: string): TtsPlanFragment {
    return {
      id: `ch0:p${index}:f0`,
      paragraphIndex: index,
      fragmentIndex: index,
      charStart: 0,
      charEnd: text.length,
      text,
      kind: 'dialogue',
      speakerId: 's1',
      speakerName: '林三',
      emotionTag: 'neutral',
      pauseBeforeMs: 0,
      pauseAfterMs: 100,
      confidence: 0.5,
      isLowConfidence: true,
    }
  }

  it('from 之前的片保持原对象（已排期/在途不重合成），from 之后换新补丁', () => {
    const current = [fragment(0, 'A'), fragment(1, 'B'), fragment(2, 'C'), fragment(3, 'D')]
    const incoming = [fragment(0, 'A2'), fragment(1, 'B2'), fragment(2, 'C2'), fragment(3, 'D2')]
    const merged = replacePendingTail(current, incoming, 2)
    expect(merged === null).toBe(false)
    expect(merged?.[0]).toBe(current[0])
    expect(merged?.[1]).toBe(current[1])
    expect(merged?.[2]).toBe(incoming[2])
    expect(merged?.[3]).toBe(incoming[3])
  })

  it('长度不一致（服务端重切片单）或游标越界时拒绝，整章刷新才该走另一条路', () => {
    const current = [fragment(0, 'A'), fragment(1, 'B')]
    expect(replacePendingTail(current, [fragment(0, 'A2')], 1)).toBeNull()
    expect(replacePendingTail(current, [fragment(0, 'A2'), fragment(1, 'B2')], 2)).toEqual(current)
  })
})

// ── 生产适配器 `AudioGraphPlayer`：暂停闸 / 串行排期 / 兜底不叠音 ─────────────

const tick = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

function plannedFragment(index: number): TtsPlanFragment {
  return {
    id: `ch0:p${index}:f0`,
    paragraphIndex: index,
    fragmentIndex: index,
    charStart: 0,
    charEnd: 4,
    text: `第${index + 1}段。`,
    kind: 'narration',
    speakerId: '__narrator__',
    speakerName: 'narrator',
    emotionTag: 'neutral',
    pauseBeforeMs: 0,
    pauseAfterMs: 0,
    confidence: 1,
  }
}

describe('AudioGraphPlayer：暂停闸（在途回执与已排期尾片都不得丢）', () => {
  it('暂停时已排期但还没开口的尾片不丢：续播按原缓存键重排', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    h.start([plannedFragment(0), plannedFragment(1)])
    await tick()
    h.resolveReceipt(0, 'k0')
    h.resolveReceipt(1, 'k1')
    await tick()
    expect(h.context.sources, '两片都已交给图').toHaveLength(2)

    h.player.pause()
    h.player.resume()
    await tick()
    await tick()
    // 续播：重放暂停中的片 1 + 把被 `pause` 停掉的片 2 重新排上。
    expect(h.context.sources).toHaveLength(4)
    expect(h.context.sources[2]?.starts[0]?.when).toBe(10)
    expect(h.context.sources[3]?.starts[0]?.when).toBeCloseTo(12)
  })

  it('暂停后在途合成回执只记账、不再排期；续播后才接着出声', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    h.start([plannedFragment(0), plannedFragment(1)])
    await tick()
    h.resolveReceipt(0, 'k0')
    await tick()
    expect(h.context.sources, '第一片已排期').toHaveLength(1)
    expect(h.events.filter((event) => event.startsWith('active:'))).toEqual(['active:0:0'])

    h.player.pause()
    h.resolveReceipt(1, 'k1')
    await tick()
    expect(h.context.sources, '暂停期间不得因在途回执再开口').toHaveLength(1)
    expect(h.events.filter((event) => event.startsWith('active:'))).toEqual(['active:0:0'])

    h.player.resume()
    await tick()
    // 续播重放当前片（第 2 枚源）+ 排上了暂停期间记账的下一片（第 3 枚源）。
    expect(h.context.sources).toHaveLength(3)
    clock.advance(3_000)
    expect(h.events).toContain('active:1:1')
  })
})

describe('AudioGraphPlayer：合成请求的身份是计划数组下标', () => {
  it('每段只有 f0（段内片序全 0）时也按数组下标逐片请求，不折成同一片', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    const second = { ...plannedFragment(1), fragmentIndex: 0 }
    h.start([plannedFragment(0), second])
    await tick()
    expect(h.synthCalls).toEqual([
      { index: 0, text: '第1段。' },
      { index: 1, text: '第2段。' },
    ])
    h.player.stop()
  })
})

describe('AudioGraphPlayer：排期按片序串行（后完成的解码不许抢前一片的时间轴）', () => {
  it('长片排期抛错后释放缓冲额度，后续片仍会请求合成', async () => {
    const h = playerOf(new FakeClock())
    vi.spyOn(h.context, 'createBufferSource').mockImplementationOnce(() => {
      throw new Error('无法创建音频节点')
    })
    h.start([{ ...plannedFragment(0), text: '长'.repeat(10000) }, plannedFragment(1), plannedFragment(2)])
    await tick()
    h.resolveReceipt(0, 'k0')
    await tick()
    expect(h.events).toContain('error:0')
    expect(h.synthCalls.map((call) => call.index)).toEqual([0, 1, 2])
    h.player.stop()
  })

  it('两片并发解码、先片 2 后片 1 完成：起播顺序仍是片 1 → 片 2', async () => {
    const clock = new FakeClock()
    const gate: { release: (() => void) | null } = { release: null }
    const h = playerOf(clock, async (key) => {
      if (key === 'k0') {
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
      }
      return new TextEncoder().encode(key).buffer
    })
    h.start([plannedFragment(0), plannedFragment(1)])
    await tick()
    h.resolveReceipt(1, 'k1')
    h.resolveReceipt(0, 'k0')
    await tick()
    expect(h.context.sources, '片 1 的字节还卡着，片 2 不许先排').toHaveLength(0)

    gate.release?.()
    await tick()
    await tick()
    expect(h.context.sources).toHaveLength(2)
    expect(h.context.sources[0]?.starts[0]?.when).toBe(10)
    expect(h.context.sources[1]?.starts[0]?.when, '片 2 接在片 1 之后，而不是抢到 now').toBeCloseTo(12)
  })
})

describe('AudioGraphPlayer：<audio> 兜底与后续 WebAudio 片不叠音', () => {
  it('片 2 解码失败交 <audio>：后续 WebAudio 片等兜底收口才排，绝不同时出声', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    h.context.failKey = 'bad'
    h.start([plannedFragment(0), plannedFragment(1), plannedFragment(2)])
    await tick()
    h.resolveReceipt(0, 'k0')
    h.resolveReceipt(1, 'bad')
    await tick()
    h.resolveReceipt(2, 'k2')
    await tick()

    expect(h.context.sources, '只有片 1 走 WebAudio').toHaveLength(1)
    expect(h.elements).toHaveLength(1)
    expect(h.elements[0]?.played, '兜底片要到自己的时刻才开口').toEqual([])
    clock.advance(2_500)
    expect(h.elements[0]?.played, '前一片结束后兜底才出声').toEqual([ttsAudioUrl('bad')])
    expect(
      h.events.some((event) => event === 'active:2:2'),
      '兜底还响着，片 3 不许开口',
    ).toBe(false)

    h.elements[0]?.onended?.()
    await tick()
    await tick()
    expect(h.context.sources, '兜底收口后片 3 才排上').toHaveLength(2)
    clock.advance(3_000)
    expect(h.events).toContain('active:2:2')
  })

  it('末片解码失败：兜底还在响时整章不许报 ended', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    h.context.failKey = 'bad'
    h.start([plannedFragment(0)])
    await tick()
    h.resolveReceipt(0, 'bad')
    await tick()
    expect(h.elements).toHaveLength(1)
    expect(h.events, '兜底占着声音，章节还没完').not.toContain('ended')

    h.elements[0]?.onended?.()
    await tick()
    expect(h.events).toContain('ended')
  })
})
function playerOf(
  clock: FakeClock,
  loadAudio?: AudioGraphDeps['loadAudio'],
): {
  player: AudioGraphPlayer
  context: FakeContext
  elements: FakeAudioElement[]
  events: string[]
  synthCalls: Array<{ index: number; text: string }>
  start: (fragments: readonly TtsPlanFragment[]) => void
  resolveReceipt: (fragmentIndex: number, key: string) => void
} {
  const context = new FakeContext()
  const elements: FakeAudioElement[] = []
  const events: string[] = []
  const synthCalls: Array<{ index: number; text: string }> = []
  const handlers: FragmentPlaybackHandlers = {
    onFragmentActive: (fragmentIndex, paragraphIndex) => {
      events.push(`active:${fragmentIndex}:${paragraphIndex}`)
    },
    onProgress: (position) => {
      events.push(`progress:${position}`)
    },
    onDegraded: (fragmentIndex) => {
      events.push(`degraded:${fragmentIndex}`)
    },
    onEnded: () => {
      events.push('ended')
    },
    onError: (fragmentIndex) => {
      events.push(`error:${fragmentIndex}`)
    },
  }
  const player = new AudioGraphPlayer({
    context: () => context,
    loadAudio: loadAudio ?? (async (key) => new TextEncoder().encode(key).buffer),
    createAudioElement: () => {
      const element = new FakeAudioElement()
      elements.push(element)
      return element
    },
    after: clock.after,
  })
  const resolvers = new Map<number, (receipt: SynthesisReceipt) => void>()
  const synth: FragmentSynthesizer = (fragment, fragmentIndex) => {
    synthCalls.push({ index: fragmentIndex, text: fragment.text })
    return new Promise<SynthesisReceipt>((resolve) => {
      resolvers.set(fragmentIndex, resolve)
    })
  }
  return {
    player,
    context,
    elements,
    events,
    synthCalls,
    start: (fragments) => {
      player.play(fragments, 0, synth, handlers, { volume: 1, playbackRate: 1 })
    },
    resolveReceipt: (fragmentIndex, key) => {
      resolvers.get(fragmentIndex)?.({ key, playbackRate: 1 })
    },
  }
}

describe('AudioGraph 回归：倍率防平方 / suspended 恢复 / stop 清解码缓存 / 解码中暂停续播', () => {
  it('单片 receipt.playbackRate 只算一次（options.playbackRate=1 + setPlaybackRate 实时缩放）', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    graph.setPlaybackRate(1)
    await graph.scheduleFragment(schedule({ key: 'r1', playbackRate: 1.5 }))
    expect(context.sources[0]?.playbackRate.value).toBe(1.5)
    graph.setPlaybackRate(1.2)
    expect(context.sources[0]?.playbackRate.value).toBeCloseTo(1.8, 5)
  })

  it('context.state 为 suspended 时 scheduleFragment 与 resume 会主动调用 context.resume()', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    context.state = 'suspended'

    await graph.scheduleFragment(schedule({ key: 's1' }))
    expect(context.resumes).toBe(1)
    expect(context.state).toBe('running')

    graph.pause()
    context.state = 'suspended'
    await expect(graph.resume()).resolves.toBe(true)
    expect(context.resumes).toBe(2)
  })

  it('stop() 清空 decoded 缓存，下一轮播放同一 key 重新解码而不留死引用', async () => {
    const clock = new FakeClock()
    const { graph, context } = graphOf(clock)
    const decodeSpy = vi.spyOn(context, 'decodeAudioData')
    await graph.scheduleFragment(schedule({ key: 'same-key' }))
    expect(decodeSpy).toHaveBeenCalledTimes(1)
    graph.stop()
    await graph.scheduleFragment(schedule({ key: 'same-key' }))
    expect(decodeSpy).toHaveBeenCalledTimes(2)
  })

  it('pause → async 解码完成 → resume 不会吞掉当前分片（未真正排期不推进 nextSchedule）', async () => {
    const clock = new FakeClock()
    const h = playerOf(clock)
    const decodeGate: { release: (buf: AudioBufferLike) => void } = { release: () => undefined }
    h.context.decodeAudioData = () =>
      new Promise<AudioBufferLike>((resolve) => {
        decodeGate.release = resolve
      })
    h.start([
      {
        id: 'ch0:p0:f0',
        paragraphIndex: 0,
        fragmentIndex: 0,
        charStart: 0,
        charEnd: 2,
        text: '甲。',
        kind: 'narration',
        speakerId: '__narrator__',
        speakerName: 'narrator',
        emotionTag: 'neutral',
        pauseBeforeMs: 0,
        pauseAfterMs: 0,
        confidence: 1,
      },
    ])
    h.resolveReceipt(0, 'k0')
    await Promise.resolve()
    h.player.pause()
    decodeGate.release({ duration: 1 })
    await Promise.resolve()
    await Promise.resolve()

    // resume 后重排 f0（decodeAudioData 允许立即返回），必须成功触发 active:0:0
    h.context.decodeAudioData = async () => ({ duration: 1 })
    h.player.resume()
    await vi.waitFor(() => expect(h.events).toContain('active:0:0'))
  })
})

describe('音频时间轴的分段积分', () => {
  it('多次调速后排期不重叠，暂停和续播使用相同的媒体位置', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 12 })), {
          minLength: 2,
          maxLength: 12,
        }),
        async (changes) => {
          const { graph, context } = graphOf(new FakeClock())
          context.durationOf = () => 100
          await graph.scheduleFragment(schedule({ key: 'k1', fragmentIndex: 0 }))
          await graph.scheduleFragment(schedule({ key: 'k2', fragmentIndex: 1 }))
          let position = 0
          let rate = 1
          for (const [step, next] of changes) {
            context.currentTime += step / 8
            position += (step / 8) * rate
            rate = next / 4
            graph.setPlaybackRate(rate)
            expect(context.sources.at(-1)?.starts[0]?.when).toBeCloseTo(context.currentTime + (100 - position) / rate)
          }
          expect(graph.pause()?.offsetSec).toBeCloseTo(position)
          context.currentTime += 2
          await graph.resume()
          expect(context.sources.at(-1)?.starts[0]?.offset).toBeCloseTo(position)
          graph.dispose()
        },
      ),
      { seed: 20261213, numRuns: 40 },
    )
  })
})
